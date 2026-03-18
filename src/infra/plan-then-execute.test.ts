import { describe, expect, it } from "vitest";
import { EphemeralPlanStore } from "./ephemeral-plan-store.js";
import { normalizeSafeBins } from "./exec-approvals-allowlist.js";
import { evaluateShellAllowlist, requiresExecApproval } from "./exec-approvals.js";

/**
 * Simulates the plan-gate logic from processGatewayAllowlist: when the plan store
 * is active, commands not covered by an approved plan require per-command approval
 * regardless of allowlist/safeBins.
 */
function computeRequiresAsk(params: {
  store?: EphemeralPlanStore;
  sessionKey?: string;
  command: string;
  allowlistSatisfied: boolean;
  analysisOk: boolean;
  security?: "allowlist" | "full" | "deny";
  ask?: "on-miss" | "always" | "off";
}): boolean {
  const planStoreActive = Boolean(params.store && params.sessionKey);
  const planMatch = planStoreActive
    ? params.store!.matchCommand(params.sessionKey!, params.command)
    : null;
  if (planMatch?.matched) {
    return false;
  }
  const planGateRequired = planStoreActive;
  return (
    requiresExecApproval({
      ask: params.ask ?? "on-miss",
      security: params.security ?? "allowlist",
      analysisOk: params.analysisOk,
      allowlistSatisfied: params.allowlistSatisfied,
    }) || planGateRequired
  );
}

describe("plan-then-execute integration", () => {
  it("happy path: approved plan satisfies allowlist checks", () => {
    const store = new EphemeralPlanStore();
    const sessionKey = "agent:main:main";
    const plan = store.createPlan(sessionKey, "main", [{ tool: "exec", command: "npm run build" }]);
    store.approvePlan(plan.planId, "low");
    const result = evaluateShellAllowlist({
      command: "npm run build",
      allowlist: [],
      safeBins: normalizeSafeBins([]),
      cwd: process.cwd(),
      ephemeralPlanStore: store,
      sessionKey,
    });
    expect(result.allowlistSatisfied).toBe(true);
    expect(result.segmentSatisfiedBy).toEqual(["plan"]);
    store.destroy();
  });

  it("degradation path: no plan falls back to per-command approval", () => {
    const result = evaluateShellAllowlist({
      command: "npm run build",
      allowlist: [],
      safeBins: normalizeSafeBins([]),
      cwd: process.cwd(),
      sessionKey: "agent:main:main",
    });
    expect(result.allowlistSatisfied).toBe(false);
    expect(
      requiresExecApproval({
        ask: "on-miss",
        security: "allowlist",
        analysisOk: true,
        allowlistSatisfied: result.allowlistSatisfied,
      }),
    ).toBe(true);
  });

  it("revoke path: revoked plan no longer satisfies command", () => {
    const store = new EphemeralPlanStore();
    const sessionKey = "agent:main:main";
    const plan = store.createPlan(sessionKey, "main", [{ tool: "exec", command: "npm run build" }]);
    store.approvePlan(plan.planId, "low");
    store.revokePlan(sessionKey);
    const result = evaluateShellAllowlist({
      command: "npm run build",
      allowlist: [],
      safeBins: normalizeSafeBins([]),
      cwd: process.cwd(),
      ephemeralPlanStore: store,
      sessionKey,
    });
    expect(result.allowlistSatisfied).toBe(false);
    store.destroy();
  });

  describe("plan gate enforcement", () => {
    it("plan store active, no plan declared → requires approval even with empty allowlist", () => {
      const store = new EphemeralPlanStore();
      const sessionKey = "agent:main:main";
      const needs = computeRequiresAsk({
        store,
        sessionKey,
        command: "ls ~/Projects",
        allowlistSatisfied: false,
        analysisOk: true,
      });
      expect(needs).toBe(true);
      store.destroy();
    });

    it("plan store active, command NOT in approved plan → requires approval even when allowlist satisfied", () => {
      const store = new EphemeralPlanStore();
      const sessionKey = "agent:main:main";
      const plan = store.createPlan(sessionKey, "main", [
        { tool: "exec", command: "npm run build" },
      ]);
      store.approvePlan(plan.planId, "low");
      const needs = computeRequiresAsk({
        store,
        sessionKey,
        command: "git status",
        allowlistSatisfied: true,
        analysisOk: true,
      });
      expect(needs).toBe(true);
      store.destroy();
    });

    it("plan store active, command IN approved plan → does not require approval", () => {
      const store = new EphemeralPlanStore();
      const sessionKey = "agent:main:main";
      const plan = store.createPlan(sessionKey, "main", [
        { tool: "exec", command: "npm run build" },
      ]);
      store.approvePlan(plan.planId, "low");
      const needs = computeRequiresAsk({
        store,
        sessionKey,
        command: "npm run build",
        allowlistSatisfied: false,
        analysisOk: true,
      });
      expect(needs).toBe(false);
      store.destroy();
    });

    it("no plan store → falls back to normal approval logic (allowlist satisfied = no ask)", () => {
      const needs = computeRequiresAsk({
        command: "ls",
        allowlistSatisfied: true,
        analysisOk: true,
      });
      expect(needs).toBe(false);
    });

    it("no plan store → falls back to normal approval logic (allowlist miss = ask)", () => {
      const needs = computeRequiresAsk({
        command: "ls",
        allowlistSatisfied: false,
        analysisOk: true,
      });
      expect(needs).toBe(true);
    });

    it("plan store active, pending plan → requires approval (plan not yet approved)", () => {
      const store = new EphemeralPlanStore();
      const sessionKey = "agent:main:main";
      store.createPlan(sessionKey, "main", [{ tool: "exec", command: "npm run build" }]);
      const needs = computeRequiresAsk({
        store,
        sessionKey,
        command: "npm run build",
        allowlistSatisfied: true,
        analysisOk: true,
      });
      expect(needs).toBe(true);
      store.destroy();
    });
  });
});

import { PhaseManager, getPhaseManager, resetPhaseManagerForTest } from "./phase-manager.js";

const sk = "agent:main:default";

/**
 * Phased dynamic planning integration tests.
 * Verifies that PhaseManager + EphemeralPlanStore + planEnforcement work together
 * in the phased execution model (RECON → COMPUTE → MUTATE).
 */
describe("phased dynamic planning integration", () => {
  it("RECON commands are allowed even with planEnforcement=true and no plan", () => {
    const pm = new PhaseManager();
    const result = pm.evaluateCommand(sk, "ls -la");
    expect(result.allowed).toBe(true);
    expect(result.phase).toBe("RECON");
    // Should NOT delegate to planEnforcement
    if (result.allowed) {
      expect(result.delegateToPlanEnforcement).toBeFalsy();
    }
  });

  it("COMPUTE commands are allowed with no plan (auto-upgrade from RECON)", () => {
    const pm = new PhaseManager();
    const result = pm.evaluateCommand(sk, "jq '.name' package.json");
    expect(result.allowed).toBe(true);
    expect(pm.getCurrentPhase(sk)).toBe("COMPUTE");
  });

  it("non-whitelist commands are blocked in RECON phase", () => {
    const pm = new PhaseManager();
    const result = pm.evaluateCommand(sk, "rm -rf /tmp/foo");
    expect(result.allowed).toBe(false);
    expect((result as { reason: string }).reason).toContain("exec denied");
  });

  it("full lifecycle: RECON → plan → MUTATE_PENDING → approve → MUTATE → expire → RECON", () => {
    resetPhaseManagerForTest();
    const pm = getPhaseManager();
    const nowMs = { value: 1000 };
    // PhaseManager doesn't take nowMs via getPhaseManager, so we create a fresh
    // local instance and set it as global for this test.
    // We need the store + pm to share the same global singleton.
    // Approach: use local PhaseManager for phase transitions, but plan expiry
    // calls the global singleton. So re-create global singleton for this test.
    // Actually, let's just test the pieces separately — plan expiry resets the
    // global singleton, so we verify that separately.
    const store = new EphemeralPlanStore({ nowMs: () => nowMs.value });

    // Phase 0: RECON — explore freely
    expect(pm.getCurrentPhase(sk)).toBe("RECON");
    expect(pm.evaluateCommand(sk, "ls -la").allowed).toBe(true);
    expect(pm.evaluateCommand(sk, "grep -r 'foo' src/").allowed).toBe(true);
    expect(pm.evaluateCommand(sk, "git log --oneline -5").allowed).toBe(true);

    // Phase 1: COMPUTE — auto-upgrade
    expect(pm.evaluateCommand(sk, "jq '.version' package.json").allowed).toBe(true);
    expect(pm.getCurrentPhase(sk)).toBe("COMPUTE");

    // Non-whitelist blocked
    expect(pm.evaluateCommand(sk, "npm install express").allowed).toBe(false);

    // LLM calls sys_declare_plan → MUTATE_PENDING
    const plan = store.createPlan(sk, "main", [{ tool: "exec", command: "npm install express" }]);
    pm.transitionToMutatePending(sk);
    expect(pm.getCurrentPhase(sk)).toBe("MUTATE_PENDING");

    // All commands blocked in MUTATE_PENDING
    expect(pm.evaluateCommand(sk, "ls").allowed).toBe(false);

    // User approves → MUTATE
    store.approvePlan(plan.planId, "low");
    pm.transitionToMutate(sk);
    expect(pm.getCurrentPhase(sk)).toBe("MUTATE");

    // MUTATE delegates to planEnforcement
    const mutateResult = pm.evaluateCommand(sk, "npm install express");
    expect(mutateResult.allowed).toBe(true);
    if (mutateResult.allowed) {
      expect(mutateResult.delegateToPlanEnforcement).toBe(true);
    }

    // Plan covers command
    const planMatch = store.matchCommand(sk, "npm install express");
    expect(planMatch.matched).toBe(true);

    // Simulate plan expiry
    nowMs.value += 20 * 60 * 1000; // 20 minutes — past idle TTL
    store.cleanupExpired();

    // PhaseManager should auto-reset to RECON via expireIfNeeded → resetToRecon
    expect(pm.getCurrentPhase(sk)).toBe("RECON");

    store.destroy();
    resetPhaseManagerForTest();
  });

  it("plan revoke resets phase to RECON", () => {
    resetPhaseManagerForTest();
    const pm = getPhaseManager();
    const store = new EphemeralPlanStore();

    // Create and approve plan
    const plan = store.createPlan(sk, "main", [{ tool: "exec", command: "rm old-file.txt" }]);
    pm.transitionToMutatePending(sk);
    store.approvePlan(plan.planId, "low");
    pm.transitionToMutate(sk);
    expect(pm.getCurrentPhase(sk)).toBe("MUTATE");

    // User revokes → RECON (store.revokePlan calls getPhaseManager().resetToRecon)
    store.revokePlan(sk);
    expect(pm.getCurrentPhase(sk)).toBe("RECON");

    // RECON commands work again
    expect(pm.evaluateCommand(sk, "ls -la").allowed).toBe(true);

    store.destroy();
    resetPhaseManagerForTest();
  });

  it("sed -i is blocked but sed without -i is allowed in COMPUTE", () => {
    const pm = new PhaseManager();
    // sed without -i → allowed (COMPUTE)
    expect(pm.evaluateCommand(sk, "sed 's/old/new/' file.txt").allowed).toBe(true);
    // sed -i → blocked (mutation)
    expect(pm.evaluateCommand(sk, "sed -i 's/old/new/' file.txt").allowed).toBe(false);
  });

  it("multiple sessions have independent phase lifecycles", () => {
    const pm = new PhaseManager();
    const store = new EphemeralPlanStore();
    const sk2 = "agent:main:session2";

    // Session 1 in MUTATE
    const plan = store.createPlan(sk, "main", [{ tool: "exec", command: "npm install" }]);
    pm.transitionToMutatePending(sk);
    store.approvePlan(plan.planId, "low");
    pm.transitionToMutate(sk);

    // Session 2 still in RECON
    expect(pm.getCurrentPhase(sk)).toBe("MUTATE");
    expect(pm.getCurrentPhase(sk2)).toBe("RECON");
    expect(pm.evaluateCommand(sk2, "ls").allowed).toBe(true);

    store.destroy();
  });
});
