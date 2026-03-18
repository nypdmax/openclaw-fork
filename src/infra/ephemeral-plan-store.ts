import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { getPhaseManager } from "./phase-manager.js";

const log = createSubsystemLogger("plan");

export type RiskLevel = "low" | "medium" | "high";
export type PlanStatus = "pending" | "approved" | "partial" | "revoked" | "expired" | "superseded";

export type PlanEntry = {
  tool: "exec";
  command: string;
  intent?: string;
  matchMode?: "strict" | "prefix";
};

export type ApprovedEntry = {
  command: string;
  matchMode: "strict" | "prefix";
  hitCount: number;
  lastHitAt: number | null;
  intent?: string;
};

export type EphemeralPlan = {
  planId: string;
  sessionKey: string;
  agentId: string;
  status: PlanStatus;
  entries: ApprovedEntry[];
  createdAt: number;
  approvedAt: number | null;
  lastActivityAt: number;
  absoluteExpiresAt: number;
  idleTtlMs: number;
  amendmentCount: number;
  riskLevel: RiskLevel;
};

export type PlanMatchResult = {
  matched: boolean;
  matchedEntry?: ApprovedEntry;
  matchMode?: "strict" | "prefix";
  planId?: string;
  reason?: string;
};

type PlanStoreOptions = {
  nowMs?: () => number;
  cleanupIntervalMs?: number;
  maxEntries?: number;
  maxAmendments?: number;
  workspaceRoot?: string;
  safePipeBins?: string[];
  ttlByRisk?: Record<RiskLevel, { idleMs: number; absoluteMs: number }>;
};

const DEFAULT_TTL_BY_RISK: Record<RiskLevel, { idleMs: number; absoluteMs: number }> = {
  low: { idleMs: 15 * 60_000, absoluteMs: 60 * 60_000 },
  medium: { idleMs: 10 * 60_000, absoluteMs: 30 * 60_000 },
  high: { idleMs: 5 * 60_000, absoluteMs: 15 * 60_000 },
};

const DEFAULT_SAFE_PIPE_BINS = new Set([
  "tee",
  "head",
  "tail",
  "less",
  "more",
  "cat",
  "grep",
  "sort",
  "uniq",
  "wc",
  "tr",
  "cut",
]);

const HARD_BLOCK_TOKENS = ["&&", "||", ";", "`", "$(", "<<<"];

function cloneEntries(entries: ApprovedEntry[]): ApprovedEntry[] {
  return entries.map((entry) => ({ ...entry }));
}

function normalizeCommand(command: string): string {
  return command.trim().replace(/\s+/g, " ");
}

function parseFirstPipeCommand(pipeSegment: string): string | null {
  const trimmed = pipeSegment.trim();
  if (!trimmed) {
    return null;
  }
  const first = trimmed.split(/\s+/)[0]?.trim();
  return first && first.length > 0 ? first : null;
}

function isLikelyPathToken(token: string): boolean {
  return token.includes("/") || token.startsWith(".") || token.startsWith("~");
}

function resolvePathForPolicy(rawPath: string, workspaceRoot: string): string {
  const expanded = rawPath.startsWith("~")
    ? path.join(process.env.HOME ?? "", rawPath.slice(1))
    : rawPath;
  const absolute = path.isAbsolute(expanded) ? expanded : path.resolve(workspaceRoot, expanded);
  try {
    return fs.realpathSync(absolute);
  } catch {
    return path.resolve(absolute);
  }
}

function isPathInsideWorkspace(candidate: string, workspaceRoot: string): boolean {
  const root = resolvePathForPolicy(workspaceRoot, workspaceRoot);
  const target = resolvePathForPolicy(candidate, workspaceRoot);
  if (target === root) {
    return true;
  }
  const withSep = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
  return target.startsWith(withSep);
}

function evaluatePrefixRemainderSecurity(params: {
  remainder: string;
  workspaceRoot: string;
  safePipeBins: ReadonlySet<string>;
}): { ok: true } | { ok: false; reason: string } {
  const remainder = params.remainder.trim();
  if (!remainder) {
    return { ok: true };
  }
  for (const token of HARD_BLOCK_TOKENS) {
    if (remainder.includes(token)) {
      return { ok: false, reason: `hard-block-token:${token}` };
    }
  }

  const pipeParts = remainder.split("|");
  if (pipeParts.length > 1) {
    for (let i = 1; i < pipeParts.length; i += 1) {
      const firstCmd = parseFirstPipeCommand(pipeParts[i] ?? "");
      if (!firstCmd) {
        return { ok: false, reason: "pipe-empty-command" };
      }
      if (!params.safePipeBins.has(firstCmd.toLowerCase())) {
        return { ok: false, reason: `unsafe-pipe-bin:${firstCmd}` };
      }
    }
  }

  // Match stdout/stderr redirects: >, >>, <, 2>, 2>>, &>, &>>
  const redirectRegex = /(?:\d+|&)?(?:>>?|<)\s*([^\s|]+)/g;
  let match: RegExpExecArray | null = redirectRegex.exec(remainder);
  while (match) {
    const target = (match[1] ?? "").replace(/^['"]|['"]$/g, "");
    if (!target) {
      return { ok: false, reason: `redirect-missing-path:${match[0]}` };
    }
    if (!isLikelyPathToken(target)) {
      return { ok: false, reason: `redirect-non-path:${target}` };
    }
    if (!isPathInsideWorkspace(target, params.workspaceRoot)) {
      return { ok: false, reason: `redirect-outside-workspace:${target}` };
    }
    match = redirectRegex.exec(remainder);
  }

  return { ok: true };
}

export function computeRiskLevel(entries: readonly PlanEntry[]): RiskLevel {
  let current: RiskLevel = "low";
  for (const entry of entries) {
    const command = normalizeCommand(entry.command).toLowerCase();
    const isHigh = /(curl|wget|sudo|chmod|chown|osascript|powershell)\b/.test(command);
    if (isHigh) {
      return "high";
    }
    const isMedium = /\b(cp|mv|rm|mkdir|rmdir|touch)\b/.test(command);
    if (isMedium) {
      current = "medium";
    }
  }
  return current;
}

function toApprovedEntries(entries: readonly PlanEntry[]): ApprovedEntry[] {
  return entries.map((entry) => ({
    command: normalizeCommand(entry.command),
    matchMode: entry.matchMode === "strict" ? "strict" : "prefix",
    hitCount: 0,
    lastHitAt: null,
    intent: entry.intent?.trim() || undefined,
  }));
}

export class EphemeralPlanStore {
  private readonly plansBySession = new Map<string, EphemeralPlan>();
  private readonly planToSession = new Map<string, string>();
  private readonly nowMs: () => number;
  private readonly cleanupTimer: NodeJS.Timeout;
  private readonly maxEntries: number;
  private readonly maxAmendments: number;
  private readonly workspaceRoot: string;
  private readonly safePipeBins: ReadonlySet<string>;
  private readonly ttlByRisk: Record<RiskLevel, { idleMs: number; absoluteMs: number }>;

  constructor(options: PlanStoreOptions = {}) {
    this.nowMs = options.nowMs ?? Date.now;
    this.maxEntries = Math.max(1, options.maxEntries ?? 20);
    this.maxAmendments = Math.max(1, options.maxAmendments ?? 5);
    this.workspaceRoot = options.workspaceRoot
      ? path.resolve(options.workspaceRoot)
      : process.cwd();
    this.safePipeBins = new Set(
      (options.safePipeBins ?? Array.from(DEFAULT_SAFE_PIPE_BINS)).map((item) =>
        item.trim().toLowerCase(),
      ),
    );
    this.ttlByRisk = options.ttlByRisk ?? DEFAULT_TTL_BY_RISK;
    const interval = Math.max(5_000, options.cleanupIntervalMs ?? 60_000);
    this.cleanupTimer = setInterval(() => this.cleanupExpired(), interval);
    this.cleanupTimer.unref?.();
  }

  createPlan(sessionKey: string, agentId: string, entries: PlanEntry[]): EphemeralPlan {
    const cleanSessionKey = sessionKey.trim();
    const cleanAgentId = agentId.trim() || "main";
    if (!cleanSessionKey) {
      throw new Error("sessionKey is required");
    }
    if (!Array.isArray(entries) || entries.length === 0) {
      throw new Error("at least one plan entry is required");
    }
    if (entries.length > this.maxEntries) {
      throw new Error(`plan entries exceed limit (${this.maxEntries})`);
    }
    const now = this.nowMs();
    const oldPlan = this.plansBySession.get(cleanSessionKey);
    if (oldPlan) {
      const oldStatus = oldPlan.status;
      oldPlan.status = oldStatus === "pending" ? "expired" : "superseded";
      this.logEvent("plan_superseded", {
        planId: oldPlan.planId,
        newPlanId: "pending",
        sessionKey: cleanSessionKey,
        remainingEntries: oldPlan.entries.map((entry) => entry.command),
      });
      this.removeByPlanId(oldPlan.planId);
    }

    const planId = crypto.randomUUID();
    const riskLevel = computeRiskLevel(entries);
    const ttl = this.ttlByRisk[riskLevel];
    const plan: EphemeralPlan = {
      planId,
      sessionKey: cleanSessionKey,
      agentId: cleanAgentId,
      status: "pending",
      entries: toApprovedEntries(entries),
      createdAt: now,
      approvedAt: null,
      lastActivityAt: now,
      absoluteExpiresAt: now + ttl.absoluteMs,
      idleTtlMs: ttl.idleMs,
      amendmentCount: 0,
      riskLevel,
    };
    this.plansBySession.set(cleanSessionKey, plan);
    this.planToSession.set(planId, cleanSessionKey);
    this.logEvent("plan_created", {
      planId,
      sessionKey: cleanSessionKey,
      agentId: cleanAgentId,
      entryCount: plan.entries.length,
      commands: plan.entries.map((entry) => entry.command),
    });
    return { ...plan, entries: cloneEntries(plan.entries) };
  }

  approvePlan(planId: string, riskLevel?: RiskLevel): void {
    const plan = this.getMutablePlan(planId);
    if (!plan) {
      throw new Error("plan not found");
    }
    const now = this.nowMs();
    const effectiveRisk = riskLevel ?? plan.riskLevel;
    const ttl = this.ttlByRisk[effectiveRisk];
    plan.riskLevel = effectiveRisk;
    plan.status = "approved";
    plan.approvedAt = now;
    plan.lastActivityAt = now;
    plan.idleTtlMs = ttl.idleMs;
    plan.absoluteExpiresAt = now + ttl.absoluteMs;
    this.logEvent("plan_approved", {
      planId,
      riskLevel: plan.riskLevel,
      ttlMs: plan.idleTtlMs,
      absoluteExpiresAt: plan.absoluteExpiresAt,
    });
  }

  partialApprovePlan(planId: string, approvedIndices: number[]): void {
    const plan = this.getMutablePlan(planId);
    if (!plan) {
      throw new Error("plan not found");
    }
    const idxSet = new Set(approvedIndices.filter((idx) => Number.isInteger(idx) && idx >= 0));
    const approved = plan.entries.filter((_, idx) => idxSet.has(idx));
    if (approved.length === 0) {
      throw new Error("no approved entries");
    }
    plan.entries = approved;
    plan.status = "partial";
    const now = this.nowMs();
    plan.approvedAt = now;
    plan.lastActivityAt = now;
    const ttl = this.ttlByRisk[plan.riskLevel];
    plan.idleTtlMs = ttl.idleMs;
    plan.absoluteExpiresAt = now + ttl.absoluteMs;
    this.logEvent("plan_partial_approved", {
      planId,
      approvedCount: approved.length,
      rejectedCount: Math.max(0, idxSet.size - approved.length),
    });
  }

  amendPlan(planId: string, newEntries: PlanEntry[]): EphemeralPlan {
    const plan = this.getMutablePlan(planId);
    if (!plan) {
      throw new Error("plan not found");
    }
    if (plan.amendmentCount >= this.maxAmendments) {
      this.logEvent("plan_amendment_limit", {
        planId,
        amendmentCount: plan.amendmentCount,
      });
      throw new Error(`amendment limit reached (${this.maxAmendments})`);
    }
    const combined: PlanEntry[] = [
      ...plan.entries.map((entry) => ({
        tool: "exec" as const,
        command: entry.command,
        matchMode: entry.matchMode,
        intent: entry.intent,
      })),
      ...newEntries,
    ];
    if (combined.length > this.maxEntries) {
      throw new Error(`plan entries exceed limit (${this.maxEntries})`);
    }
    const oldRisk = plan.riskLevel;
    const next = this.createPlan(plan.sessionKey, plan.agentId, combined);
    const created = this.getMutablePlan(next.planId);
    if (!created) {
      return next;
    }
    created.amendmentCount = plan.amendmentCount + 1;
    if (created.riskLevel !== oldRisk) {
      this.logEvent("plan_risk_escalation", {
        planId: created.planId,
        oldRisk,
        newRisk: created.riskLevel,
      });
    }
    this.logEvent("plan_amended", {
      planId: created.planId,
      newEntryCount: newEntries.length,
      totalEntryCount: created.entries.length,
      amendmentCount: created.amendmentCount,
    });
    return { ...created, entries: cloneEntries(created.entries) };
  }

  matchCommand(sessionKey: string, command: string): PlanMatchResult {
    const cleanSessionKey = sessionKey.trim();
    if (!cleanSessionKey) {
      return { matched: false, reason: "missing-sessionKey" };
    }
    const plan = this.plansBySession.get(cleanSessionKey);
    if (!plan) {
      return { matched: false, reason: "no-plan" };
    }
    this.expireIfNeeded(plan);
    if (!(plan.status === "approved" || plan.status === "partial")) {
      this.logEvent("plan_miss", {
        planId: plan.planId,
        sessionKey: cleanSessionKey,
        command,
        reason: `plan-status:${plan.status}`,
      });
      return { matched: false, reason: `plan-status:${plan.status}` };
    }
    const normalizedCommand = normalizeCommand(command);
    for (const entry of plan.entries) {
      if (entry.matchMode === "strict") {
        if (normalizedCommand !== entry.command) {
          continue;
        }
        this.markHit(plan, entry, normalizedCommand, "strict");
        return {
          matched: true,
          matchedEntry: { ...entry },
          matchMode: "strict",
          planId: plan.planId,
        };
      }

      if (!normalizedCommand.startsWith(entry.command)) {
        continue;
      }
      const remainder = normalizedCommand.slice(entry.command.length);
      const remainderCheck = evaluatePrefixRemainderSecurity({
        remainder,
        workspaceRoot: this.workspaceRoot,
        safePipeBins: this.safePipeBins,
      });
      if (!remainderCheck.ok) {
        continue;
      }
      this.markHit(plan, entry, normalizedCommand, "prefix");
      return {
        matched: true,
        matchedEntry: { ...entry },
        matchMode: "prefix",
        planId: plan.planId,
      };
    }
    this.logEvent("plan_miss", {
      planId: plan.planId,
      sessionKey: cleanSessionKey,
      command: normalizedCommand,
      reason: "no-entry-match",
    });
    return { matched: false, reason: "no-entry-match", planId: plan.planId };
  }

  revokePlan(sessionKey: string): void {
    const cleanSessionKey = sessionKey.trim();
    const plan = this.plansBySession.get(cleanSessionKey);
    if (!plan) {
      return;
    }
    plan.status = "revoked";
    this.logEvent("plan_revoked", {
      planId: plan.planId,
      sessionKey: cleanSessionKey,
      revokedBy: "user",
    });
    this.removeByPlanId(plan.planId);
    // Phase degradation: reset to RECON so LLM returns to exploration mode
    getPhaseManager().resetToRecon(cleanSessionKey);
  }

  getActivePlan(sessionKey: string): EphemeralPlan | null {
    const plan = this.plansBySession.get(sessionKey.trim());
    if (!plan) {
      return null;
    }
    this.expireIfNeeded(plan);
    if (plan.status === "pending" || plan.status === "approved" || plan.status === "partial") {
      return { ...plan, entries: cloneEntries(plan.entries) };
    }
    return null;
  }

  getPlanById(planId: string): EphemeralPlan | null {
    const plan = this.getMutablePlan(planId);
    if (!plan) {
      return null;
    }
    this.expireIfNeeded(plan);
    return { ...plan, entries: cloneEntries(plan.entries) };
  }

  cleanupExpired(): void {
    for (const plan of this.plansBySession.values()) {
      this.expireIfNeeded(plan);
    }
  }

  destroy(): void {
    clearInterval(this.cleanupTimer);
  }

  private markHit(
    plan: EphemeralPlan,
    entry: ApprovedEntry,
    command: string,
    mode: "strict" | "prefix",
  ) {
    const now = this.nowMs();
    plan.lastActivityAt = now;
    entry.hitCount += 1;
    entry.lastHitAt = now;
    // Idle TTL refresh: only update lastActivityAt (already done above).
    // absoluteExpiresAt is an immutable hard cap set at approval time and must never be extended.
    this.logEvent("plan_hit", {
      planId: plan.planId,
      sessionKey: plan.sessionKey,
      command,
      matchedEntry: entry.command,
      matchMode: mode,
    });
  }

  private expireIfNeeded(plan: EphemeralPlan): void {
    if (!(plan.status === "approved" || plan.status === "partial")) {
      return;
    }
    const now = this.nowMs();
    const idleExpiredAt = plan.lastActivityAt + plan.idleTtlMs;
    if (now >= plan.absoluteExpiresAt) {
      plan.status = "expired";
      this.logEvent("plan_expired", {
        planId: plan.planId,
        sessionKey: plan.sessionKey,
        reason: "absolute",
      });
      this.removeByPlanId(plan.planId);
      // Phase degradation: reset to RECON on plan expiry
      getPhaseManager().resetToRecon(plan.sessionKey);
      return;
    }
    if (now >= idleExpiredAt) {
      plan.status = "expired";
      this.logEvent("plan_expired", {
        planId: plan.planId,
        sessionKey: plan.sessionKey,
        reason: "idle",
      });
      this.removeByPlanId(plan.planId);
      // Phase degradation: reset to RECON on plan expiry
      getPhaseManager().resetToRecon(plan.sessionKey);
    }
  }

  private getMutablePlan(planId: string): EphemeralPlan | null {
    const key = this.planToSession.get(planId);
    if (!key) {
      return null;
    }
    const plan = this.plansBySession.get(key);
    if (!plan || plan.planId !== planId) {
      return null;
    }
    return plan;
  }

  private removeByPlanId(planId: string): void {
    const sessionKey = this.planToSession.get(planId);
    if (!sessionKey) {
      return;
    }
    this.planToSession.delete(planId);
    const existing = this.plansBySession.get(sessionKey);
    if (existing?.planId === planId) {
      this.plansBySession.delete(sessionKey);
    }
  }

  private logEvent(event: string, payload: Record<string, unknown>) {
    log.info(JSON.stringify({ event, ...payload }));
  }
}

let globalStore: EphemeralPlanStore | null = null;

export function getEphemeralPlanStore(options?: PlanStoreOptions): EphemeralPlanStore {
  if (!globalStore) {
    globalStore = new EphemeralPlanStore(options);
  }
  return globalStore;
}

export function resetEphemeralPlanStoreForTest() {
  if (globalStore) {
    globalStore.destroy();
  }
  globalStore = null;
}
