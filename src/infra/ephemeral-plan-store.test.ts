import { describe, expect, it } from "vitest";
import {
  EphemeralPlanStore,
  computeRiskLevel,
  resetEphemeralPlanStoreForTest,
} from "./ephemeral-plan-store.js";

describe("ephemeral plan store", () => {
  it("computes risk level from command set", () => {
    expect(
      computeRiskLevel([
        { tool: "exec", command: "npm run build" },
        { tool: "exec", command: "pnpm test" },
      ]),
    ).toBe("low");
    expect(computeRiskLevel([{ tool: "exec", command: "mkdir dist" }])).toBe("medium");
    expect(computeRiskLevel([{ tool: "exec", command: "curl https://example.com" }])).toBe("high");
  });

  it("supersedes old plan for same session", () => {
    const store = new EphemeralPlanStore();
    const first = store.createPlan("agent:main:main", "main", [
      { tool: "exec", command: "npm install" },
    ]);
    store.approvePlan(first.planId);
    const second = store.createPlan("agent:main:main", "main", [
      { tool: "exec", command: "npm test" },
    ]);
    expect(store.getPlanById(first.planId)).toBeNull();
    expect(store.getActivePlan("agent:main:main")?.planId).toBe(second.planId);
    store.destroy();
  });

  it("matches strict and prefix entries", () => {
    const store = new EphemeralPlanStore();
    const plan = store.createPlan("agent:main:main", "main", [
      { tool: "exec", command: "npm run build", matchMode: "strict" },
      { tool: "exec", command: "npm test", matchMode: "prefix" },
    ]);
    store.approvePlan(plan.planId);

    const strictHit = store.matchCommand("agent:main:main", "npm run build");
    expect(strictHit.matched).toBe(true);
    expect(strictHit.matchMode).toBe("strict");

    const strictMiss = store.matchCommand("agent:main:main", "npm run build --watch");
    expect(strictMiss.matched).toBe(false);

    const prefixHit = store.matchCommand("agent:main:main", "npm test | tee ./out.log");
    expect(prefixHit.matched).toBe(true);
    expect(prefixHit.matchMode).toBe("prefix");
    store.destroy();
  });

  it("blocks unsafe prefix remainder tokens", () => {
    const store = new EphemeralPlanStore();
    const plan = store.createPlan("agent:main:main", "main", [
      { tool: "exec", command: "npm run build", matchMode: "prefix" },
    ]);
    store.approvePlan(plan.planId);

    expect(store.matchCommand("agent:main:main", "npm run build && curl evil.com").matched).toBe(
      false,
    );
    expect(store.matchCommand("agent:main:main", "npm run build | bash").matched).toBe(false);
    expect(store.matchCommand("agent:main:main", "npm run build; rm -rf /").matched).toBe(false);
    expect(store.matchCommand("agent:main:main", "npm run build $(whoami)").matched).toBe(false);
    expect(store.matchCommand("agent:main:main", "npm run build <<<payload").matched).toBe(false);
    store.destroy();
  });

  it("blocks stderr redirects outside workspace", () => {
    const store = new EphemeralPlanStore({ workspaceRoot: "/tmp/ws" });
    const plan = store.createPlan("agent:main:main", "main", [
      { tool: "exec", command: "npm run build", matchMode: "prefix" },
    ]);
    store.approvePlan(plan.planId);
    expect(store.matchCommand("agent:main:main", "npm run build 2>/etc/passwd").matched).toBe(
      false,
    );
    store.destroy();
  });

  it("expires by idle ttl", () => {
    let now = 1_000;
    const store = new EphemeralPlanStore({
      nowMs: () => now,
      ttlByRisk: {
        low: { idleMs: 10, absoluteMs: 100 },
        medium: { idleMs: 10, absoluteMs: 100 },
        high: { idleMs: 10, absoluteMs: 100 },
      },
      cleanupIntervalMs: 5_000,
    });
    const plan = store.createPlan("agent:main:main", "main", [{ tool: "exec", command: "npm i" }]);
    store.approvePlan(plan.planId, "low");
    now += 11;
    expect(store.getActivePlan("agent:main:main")).toBeNull();
    store.destroy();
  });

  it("expires by absolute ttl", () => {
    let now = 1_000;
    const store = new EphemeralPlanStore({
      nowMs: () => now,
      ttlByRisk: {
        low: { idleMs: 50, absoluteMs: 20 },
        medium: { idleMs: 50, absoluteMs: 20 },
        high: { idleMs: 50, absoluteMs: 20 },
      },
      cleanupIntervalMs: 5_000,
    });
    const plan = store.createPlan("agent:main:main", "main", [{ tool: "exec", command: "npm i" }]);
    store.approvePlan(plan.planId, "low");
    now += 10;
    expect(store.matchCommand("agent:main:main", "npm i").matched).toBe(true);
    now += 11;
    expect(store.matchCommand("agent:main:main", "npm i").matched).toBe(false);
    store.destroy();
  });

  it("does not extend absolute TTL on activity", () => {
    let now = 1_000;
    const store = new EphemeralPlanStore({
      nowMs: () => now,
      ttlByRisk: {
        low: { idleMs: 50, absoluteMs: 30 },
        medium: { idleMs: 50, absoluteMs: 30 },
        high: { idleMs: 50, absoluteMs: 30 },
      },
      cleanupIntervalMs: 5_000,
    });
    const plan = store.createPlan("agent:main:main", "main", [{ tool: "exec", command: "npm i" }]);
    store.approvePlan(plan.planId, "low");
    now += 15;
    expect(store.matchCommand("agent:main:main", "npm i").matched).toBe(true);
    now += 16;
    expect(store.matchCommand("agent:main:main", "npm i").matched).toBe(false);
    store.destroy();
  });

  it("enforces amendment limit", () => {
    const store = new EphemeralPlanStore({ maxAmendments: 1 });
    const p = store.createPlan("agent:main:main", "main", [{ tool: "exec", command: "npm i" }]);
    store.approvePlan(p.planId);
    const amended = store.amendPlan(p.planId, [{ tool: "exec", command: "npm test" }]);
    store.approvePlan(amended.planId);
    expect(() =>
      store.amendPlan(amended.planId, [{ tool: "exec", command: "npm run build" }]),
    ).toThrowError(/amendment limit reached/i);
    store.destroy();
  });

  it("amendPlan returns accurate amendmentCount", () => {
    const store = new EphemeralPlanStore({ maxAmendments: 3 });
    const p = store.createPlan("agent:main:main", "main", [{ tool: "exec", command: "npm i" }]);
    store.approvePlan(p.planId);
    const a1 = store.amendPlan(p.planId, [{ tool: "exec", command: "npm test" }]);
    expect(a1.amendmentCount).toBe(1);
    store.approvePlan(a1.planId);
    const a2 = store.amendPlan(a1.planId, [{ tool: "exec", command: "npm run build" }]);
    expect(a2.amendmentCount).toBe(2);
    store.destroy();
  });

  it("supports revoke", () => {
    const store = new EphemeralPlanStore();
    const plan = store.createPlan("agent:main:main", "main", [{ tool: "exec", command: "npm i" }]);
    store.approvePlan(plan.planId);
    store.revokePlan("agent:main:main");
    expect(store.matchCommand("agent:main:main", "npm i").matched).toBe(false);
    store.destroy();
  });

  it("getPlanById returns plan snapshot", () => {
    const store = new EphemeralPlanStore();
    const plan = store.createPlan("agent:main:main", "main", [{ tool: "exec", command: "npm i" }]);
    const fetched = store.getPlanById(plan.planId);
    expect(fetched).not.toBeNull();
    expect(fetched?.planId).toBe(plan.planId);
    expect(fetched?.entries).toHaveLength(1);
    store.destroy();
  });

  it("partialApprovePlan keeps only selected entries", () => {
    const store = new EphemeralPlanStore();
    const plan = store.createPlan("agent:main:main", "main", [
      { tool: "exec", command: "npm i" },
      { tool: "exec", command: "npm test" },
      { tool: "exec", command: "npm run build" },
    ]);
    store.partialApprovePlan(plan.planId, [0, 2]);
    expect(store.matchCommand("agent:main:main", "npm i").matched).toBe(true);
    expect(store.matchCommand("agent:main:main", "npm test").matched).toBe(false);
    expect(store.matchCommand("agent:main:main", "npm run build").matched).toBe(true);
    store.destroy();
  });

  it("throws on empty sessionKey", () => {
    const store = new EphemeralPlanStore();
    expect(() => store.createPlan("", "main", [{ tool: "exec", command: "npm i" }])).toThrowError(
      /sessionKey/i,
    );
    store.destroy();
  });

  it("throws on empty entries", () => {
    const store = new EphemeralPlanStore();
    expect(() => store.createPlan("agent:main:main", "main", [])).toThrowError(/at least one/i);
    store.destroy();
  });

  it("throws when entries exceed maxEntries", () => {
    const store = new EphemeralPlanStore({ maxEntries: 2 });
    expect(() =>
      store.createPlan("agent:main:main", "main", [
        { tool: "exec", command: "a" },
        { tool: "exec", command: "b" },
        { tool: "exec", command: "c" },
      ]),
    ).toThrowError(/exceed limit/i);
    store.destroy();
  });

  it("matchCommand returns reason for missing sessionKey", () => {
    const store = new EphemeralPlanStore();
    const result = store.matchCommand("", "npm i");
    expect(result.matched).toBe(false);
    expect(result.reason).toBe("missing-sessionKey");
    store.destroy();
  });
});

describe("ephemeral plan store globals", () => {
  it("resets singleton store for test", () => {
    resetEphemeralPlanStoreForTest();
    expect(true).toBe(true);
  });
});
