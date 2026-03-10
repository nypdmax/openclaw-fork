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
