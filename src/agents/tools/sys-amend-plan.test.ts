import { beforeEach, describe, expect, it, vi } from "vitest";
import { createAmendPlanTool } from "./sys-amend-plan.js";

const registerExecApprovalRequest = vi.fn();
const waitForExecApprovalDecision = vi.fn();

vi.mock("../bash-tools.exec-approval-request.js", () => ({
  registerExecApprovalRequest: (...args: unknown[]) => registerExecApprovalRequest(...args),
  waitForExecApprovalDecision: (...args: unknown[]) => waitForExecApprovalDecision(...args),
}));

describe("sys_amend_plan tool", () => {
  beforeEach(() => {
    registerExecApprovalRequest.mockReset();
    waitForExecApprovalDecision.mockReset();
  });

  it("amends active plan and approves on allow", async () => {
    const amendPlan = vi.fn(() => ({
      planId: "plan-2",
      entries: [
        { command: "npm i", matchMode: "prefix" as const },
        { command: "npm run build", matchMode: "prefix" as const },
      ],
    }));
    const approvePlan = vi.fn();
    registerExecApprovalRequest.mockResolvedValue({
      id: "plan-2",
      expiresAtMs: Date.now() + 60_000,
      finalDecision: "allow-once",
    });
    const tool = createAmendPlanTool({
      // oxlint-disable-next-line typescript/no-explicit-any
      store: { getActivePlan: () => ({ planId: "plan-1" }), amendPlan, approvePlan } as any,
      agentSessionKey: "agent:main:main",
    });
    const result = await tool.execute("call-1", {
      plans: [{ tool: "exec", command: "npm run build" }],
    });
    expect(amendPlan).toHaveBeenCalledTimes(1);
    expect(approvePlan).toHaveBeenCalledWith("plan-2", expect.any(String));
    expect(result.details).toMatchObject({
      planId: "plan-2",
      status: "approved",
      addedCount: 1,
    });
  });

  it("throws when no active plan exists", async () => {
    const tool = createAmendPlanTool({
      // oxlint-disable-next-line typescript/no-explicit-any
      store: { getActivePlan: () => null } as any,
      agentSessionKey: "agent:main:main",
    });
    await expect(
      tool.execute("call-2", { plans: [{ tool: "exec", command: "npm i" }] }),
    ).rejects.toThrow(/no active plan/i);
  });

  it("throws when session key is missing", async () => {
    const tool = createAmendPlanTool({
      // oxlint-disable-next-line typescript/no-explicit-any
      store: { getActivePlan: vi.fn() } as any,
    });
    await expect(
      tool.execute("call-3", { plans: [{ tool: "exec", command: "npm i" }] }),
    ).rejects.toThrow(/session key/i);
  });

  it("does not approve on deny decision", async () => {
    const amendPlan = vi.fn(() => ({
      planId: "plan-3",
      entries: [{ command: "npm i", matchMode: "prefix" as const }],
    }));
    const approvePlan = vi.fn();
    registerExecApprovalRequest.mockResolvedValue({
      id: "plan-3",
      expiresAtMs: Date.now() + 60_000,
      finalDecision: "deny",
    });
    const tool = createAmendPlanTool({
      // oxlint-disable-next-line typescript/no-explicit-any
      store: { getActivePlan: () => ({ planId: "plan-1" }), amendPlan, approvePlan } as any,
      agentSessionKey: "agent:main:main",
    });
    const result = await tool.execute("call-4", {
      plans: [{ tool: "exec", command: "npm i" }],
    });
    expect(approvePlan).not.toHaveBeenCalled();
    expect(result.details).toMatchObject({ status: "denied" });
  });
});
