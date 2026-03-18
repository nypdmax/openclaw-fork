import { createSubsystemLogger } from "../logging/subsystem.js";

const log = createSubsystemLogger("phase");

export type PhaseProgressEvent = {
  phase: PhaseState;
  command: string;
  sessionKey: string;
  timestamp: number;
};

// ---------------------------------------------------------------------------
// Phase state machine types
// ---------------------------------------------------------------------------

export type PhaseState = "RECON" | "COMPUTE" | "MUTATE_PENDING" | "MUTATE";

export type PhaseGateResult =
  | { allowed: true; phase: PhaseState; delegateToPlanEnforcement?: false }
  | { allowed: true; phase: "MUTATE"; delegateToPlanEnforcement: true }
  | { allowed: false; phase: PhaseState; reason: string };

type PhaseSession = {
  currentPhase: PhaseState;
  phaseStartedAt: number;
};

// ---------------------------------------------------------------------------
// BINS whitelists — read-only and compute-only commands
// ---------------------------------------------------------------------------

/**
 * RECON_BINS: commands that perform read-only filesystem/VCS operations.
 * Single-token entries match the first argv token; two-token entries (e.g. "git log")
 * match `argv[0] argv[1]`.
 */
const RECON_BINS: ReadonlySet<string> = new Set([
  // filesystem read
  "ls",
  "cat",
  "head",
  "tail",
  "wc",
  "file",
  "stat",
  "find",
  "fd",
  "tree",
  "du",
  "df",
  // text search
  "grep",
  "rg",
  "ag",
  "ack",
  // VCS read
  "git log",
  "git diff",
  "git status",
  "git show",
  "git branch",
  "git tag",
  "git remote",
  "git rev-parse",
  "git ls-files",
  "git blame",
  "git shortlog",
  "git stash list",
  // system read
  "which",
  "whoami",
  "uname",
  "hostname",
  "env",
  "printenv",
  "echo",
  "printf",
  "date",
  "id",
  "pwd",
  // process read
  "ps",
  "top",
]);

/**
 * COMPUTE_BINS: commands for computation/analysis. Only read-only subcommands
 * of script runtimes are included; generic `node script.js` is NOT allowed.
 */
const COMPUTE_BINS: ReadonlySet<string> = new Set([
  // script runtimes — read-only subcommands only
  "node --check",
  "node -c",
  "node -e",
  "node -p",
  "python -m py_compile",
  "python -c",
  "python3 -m py_compile",
  "python3 -c",
  "ruby -c",
  "ruby -e",
  "perl -c",
  "deno check",
  "bun run --dry-run",
  // data processing
  "jq",
  "yq",
  "sort",
  "uniq",
  "cut",
  "tr",
  "awk",
  "sed",
  "diff",
  "comm",
  "paste",
  "column",
  // package manager read-only
  "npm list",
  "npm ls",
  "npm view",
  "pip list",
  "pip show",
  // build/test (read-only output)
  "tsc --noEmit",
  "eslint",
  "prettier --check",
]);

/**
 * Maximum token count for multi-token bin matching.
 * We check up to 3 tokens (e.g. "bun run --dry-run").
 */
const MAX_BIN_TOKENS = 3;

// ---------------------------------------------------------------------------
// PhaseManager
// ---------------------------------------------------------------------------

export class PhaseManager {
  private readonly sessions = new Map<string, PhaseSession>();
  private readonly nowMs: () => number;
  private onProgress: ((event: PhaseProgressEvent) => void) | null = null;

  constructor(options?: { nowMs?: () => number }) {
    this.nowMs = options?.nowMs ?? Date.now;
  }

  /** Set a callback that fires whenever a RECON/COMPUTE command is allowed. */
  setOnProgress(callback: ((event: PhaseProgressEvent) => void) | null): void {
    this.onProgress = callback;
  }

  getCurrentPhase(sessionKey: string): PhaseState {
    return this.getOrCreateSession(sessionKey).currentPhase;
  }

  /**
   * Evaluate a command against the current phase. Returns whether the command
   * is allowed, and whether plan enforcement should be consulted.
   */
  evaluateCommand(sessionKey: string, command: string): PhaseGateResult {
    const phase = this.getCurrentPhase(sessionKey);

    // MUTATE_PENDING: nothing executes until plan is approved
    if (phase === "MUTATE_PENDING") {
      return {
        allowed: false,
        phase,
        reason:
          "exec denied: plan approval pending. Wait for plan approval before executing commands.",
      };
    }

    // MUTATE: delegate to planEnforcement gate
    if (phase === "MUTATE") {
      return { allowed: true, phase: "MUTATE", delegateToPlanEnforcement: true };
    }

    // RECON / COMPUTE phases
    const bin = this.extractBin(command);

    // Check RECON bins first
    if (this.isReconBin(bin)) {
      this.emitProgress("RECON" as PhaseState, command, sessionKey);
      return { allowed: true, phase };
    }

    // Check COMPUTE bins
    if (this.isComputeBin(bin)) {
      // sed mutation flag detection
      if (this.extractBaseBin(bin) === "sed" && this.sedHasInPlaceFlag(command)) {
        return {
          allowed: false,
          phase,
          reason:
            "exec denied: `sed -i` (in-place modification) is a mutation operation. " +
            "Call sys_declare_plan with your planned commands first, then wait for approval.",
        };
      }

      // Auto-upgrade to COMPUTE if still in RECON
      if (phase === "RECON") {
        this.transitionTo(sessionKey, "COMPUTE");
      }
      this.emitProgress(this.getCurrentPhase(sessionKey), command, sessionKey);
      return { allowed: true, phase: this.getCurrentPhase(sessionKey) };
    }

    // Not in any whitelist → hard error
    return {
      allowed: false,
      phase,
      reason:
        "exec denied: this command is not allowed in the current exploration phase. " +
        "Call sys_declare_plan with your planned commands first, then wait for approval.",
    };
  }

  /** Transition to MUTATE_PENDING when sys_declare_plan is called. */
  transitionToMutatePending(sessionKey: string): void {
    this.transitionTo(sessionKey, "MUTATE_PENDING");
  }

  /** Transition to MUTATE after plan approval. */
  transitionToMutate(sessionKey: string): void {
    const session = this.getOrCreateSession(sessionKey);
    if (session.currentPhase !== "MUTATE_PENDING") {
      log.info(
        JSON.stringify({
          event: "phase_transition_unexpected",
          sessionKey,
          expected: "MUTATE_PENDING",
          actual: session.currentPhase,
        }),
      );
    }
    this.transitionTo(sessionKey, "MUTATE");
  }

  /** Reset to RECON phase (plan expired / revoked / completed). */
  resetToRecon(sessionKey: string): void {
    const session = this.sessions.get(sessionKey);
    if (!session || session.currentPhase === "RECON") {
      return;
    }
    this.transitionTo(sessionKey, "RECON");
  }

  /** Remove session state entirely. */
  removeSession(sessionKey: string): void {
    this.sessions.delete(sessionKey);
  }

  // -------------------------------------------------------------------------
  // Private helpers
  // -------------------------------------------------------------------------

  /**
   * Extract the bin identifier from a command string. Tries multi-token
   * matches (up to MAX_BIN_TOKENS) in descending order, then falls back
   * to single-token.
   */
  private extractBin(command: string): string {
    const tokens = command.trim().split(/\s+/);
    // Try longest match first (3 tokens, 2 tokens, then 1)
    for (let count = Math.min(MAX_BIN_TOKENS, tokens.length); count >= 2; count--) {
      const candidate = tokens.slice(0, count).join(" ");
      if (this.isReconBin(candidate) || this.isComputeBin(candidate)) {
        return candidate;
      }
    }
    return tokens[0] ?? "";
  }

  /** Extract the base binary name (first token) for special-case checks. */
  private extractBaseBin(bin: string): string {
    return bin.split(/\s+/)[0] ?? "";
  }

  /**
   * Argv-level detection for sed in-place modification.
   * Covers: -i, -i'', -i.bak, -ni, -nEi, --in-place, --in-place=SUFFIX
   */
  private sedHasInPlaceFlag(command: string): boolean {
    const args = this.splitShellArgs(command);
    for (const arg of args.slice(1)) {
      // Long form: --in-place or --in-place=SUFFIX
      if (arg === "--in-place" || arg.startsWith("--in-place=")) {
        return true;
      }
      // Short form: -i, -i'', -i.bak, or combined like -ni, -nEi
      if (arg.startsWith("-") && !arg.startsWith("--")) {
        const flags = arg.slice(1);
        if (flags.includes("i")) {
          return true;
        }
      }
    }
    return false;
  }

  /**
   * Simple shell argument splitter. Splits on whitespace while respecting
   * single/double quotes. Does NOT handle escape sequences — sufficient
   * for bin + flag detection.
   */
  private splitShellArgs(command: string): string[] {
    const args: string[] = [];
    let current = "";
    let inSingle = false;
    let inDouble = false;

    for (const ch of command) {
      if (ch === "'" && !inDouble) {
        inSingle = !inSingle;
        current += ch;
      } else if (ch === '"' && !inSingle) {
        inDouble = !inDouble;
        current += ch;
      } else if (/\s/.test(ch) && !inSingle && !inDouble) {
        if (current.length > 0) {
          args.push(current);
          current = "";
        }
      } else {
        current += ch;
      }
    }
    if (current.length > 0) {
      args.push(current);
    }
    return args;
  }

  private isReconBin(bin: string): boolean {
    return RECON_BINS.has(bin);
  }

  private isComputeBin(bin: string): boolean {
    return COMPUTE_BINS.has(bin);
  }

  private transitionTo(sessionKey: string, phase: PhaseState): void {
    const session = this.getOrCreateSession(sessionKey);
    const oldPhase = session.currentPhase;
    session.currentPhase = phase;
    session.phaseStartedAt = this.nowMs();
    log.info(
      JSON.stringify({
        event: "phase_transition",
        sessionKey,
        from: oldPhase,
        to: phase,
      }),
    );
  }

  private getOrCreateSession(sessionKey: string): PhaseSession {
    let session = this.sessions.get(sessionKey);
    if (!session) {
      session = {
        currentPhase: "RECON",
        phaseStartedAt: this.nowMs(),
      };
      this.sessions.set(sessionKey, session);
    }
    return session;
  }

  private emitProgress(phase: PhaseState, command: string, sessionKey: string): void {
    if (this.onProgress) {
      this.onProgress({ phase, command, sessionKey, timestamp: this.nowMs() });
    }
  }
}

// ---------------------------------------------------------------------------
// Global singleton (mirrors EphemeralPlanStore pattern)
// ---------------------------------------------------------------------------

let globalPhaseManager: PhaseManager | null = null;

export function getPhaseManager(): PhaseManager {
  if (!globalPhaseManager) {
    globalPhaseManager = new PhaseManager();
  }
  return globalPhaseManager;
}

export function resetPhaseManagerForTest(): void {
  globalPhaseManager = null;
}
