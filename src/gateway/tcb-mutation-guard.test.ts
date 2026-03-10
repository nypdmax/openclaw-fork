import { describe, expect, it } from "vitest";
import { guardTcbMutation, isTcbMutationalMethod } from "./tcb-mutation-guard.js";

describe("tcb mutation guard", () => {
  it("detects mutational methods", () => {
    expect(isTcbMutationalMethod("agents.create")).toBe(true);
    expect(isTcbMutationalMethod("health")).toBe(false);
  });

  it("allows non-mutational methods", async () => {
    const result = await guardTcbMutation({
      methodName: "health",
      sessionKey: "agent:main:main",
    });
    expect(result).toEqual({ allowed: true, reason: "not-mutational" });
  });

  it("requires approval when mutational method is not plan-covered", async () => {
    const store = {
      matchCommand: () => ({ matched: false }),
    };
    const result = await guardTcbMutation({
      methodName: "agents.create",
      sessionKey: "agent:main:main",
      // oxlint-disable-next-line typescript/no-explicit-any
      ephemeralPlanStore: store as any,
    });
    expect(result).toEqual({ allowed: false, reason: "requires-approval" });
  });

  it("allows mutational method when plan-covered", async () => {
    const store = {
      matchCommand: () => ({ matched: true }),
    };
    const result = await guardTcbMutation({
      methodName: "agents.create",
      sessionKey: "agent:main:main",
      // oxlint-disable-next-line typescript/no-explicit-any
      ephemeralPlanStore: store as any,
    });
    expect(result).toEqual({ allowed: true, reason: "plan-covered" });
  });

  it("fail-open: allows mutational method when store unavailable", async () => {
    const result = await guardTcbMutation({
      methodName: "agents.create",
      sessionKey: "agent:main:main",
    });
    expect(result).toEqual({ allowed: true, reason: "store-unavailable" });
  });

  it("fail-open: allows mutational method when session key missing", async () => {
    const store = {
      matchCommand: () => ({ matched: false }),
    };
    const result = await guardTcbMutation({
      methodName: "agents.create",
      // oxlint-disable-next-line typescript/no-explicit-any
      ephemeralPlanStore: store as any,
    });
    expect(result).toEqual({ allowed: true, reason: "missing-session-key" });
  });
});
