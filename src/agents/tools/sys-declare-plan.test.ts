import { beforeEach, describe, expect, it, vi } from "vitest";
import { createDeclarePlanTool } from "./sys-declare-plan.js";

const registerExecApprovalRequest = vi.fn();
const waitForExecApprovalDecision = vi.fn();

vi.mock("../bash-tools.exec-approval-request.js", () => ({
  registerExecApprovalRequest: (...args: unknown[]) => registerExecApprovalRequest(...args),
  waitForExecApprovalDecision: (...args: unknown[]) => waitForExecApprovalDecision(...args),
}));

describe("sys_declare_plan tool", () => {
  beforeEach(() => {
    registerExecApprovalRequest.mockReset();
    waitForExecApprovalDecision.mockReset();
  });

  it("creates and approves a plan after allow decision", async () => {
    const createPlan = vi.fn(() => ({ planId: "plan-1" }));
    const approvePlan = vi.fn();
    registerExecApprovalRequest.mockResolvedValue({
      id: "plan-1",
      expiresAtMs: Date.now() + 60_000,
      finalDecision: "allow-once",
    });
    const tool = createDeclarePlanTool({
      // oxlint-disable-next-line typescript/no-explicit-any
      store: { createPlan, approvePlan } as any,
      agentSessionKey: "agent:main:main",
    });
    const result = await tool.execute("call-1", {
      plans: [{ tool: "exec", command: "npm run build" }],
    });
    expect(createPlan).toHaveBeenCalledTimes(1);
    expect(approvePlan).toHaveBeenCalledWith("plan-1", expect.any(String));
    expect(result.details).toMatchObject({
      planId: "plan-1",
      status: "approved",
    });
  });

  it("does not approve plan on deny decision", async () => {
    const createPlan = vi.fn(() => ({ planId: "plan-2" }));
    const approvePlan = vi.fn();
    registerExecApprovalRequest.mockResolvedValue({
      id: "plan-2",
      expiresAtMs: Date.now() + 60_000,
      finalDecision: "deny",
    });
    const tool = createDeclarePlanTool({
      // oxlint-disable-next-line typescript/no-explicit-any
      store: { createPlan, approvePlan } as any,
      agentSessionKey: "agent:main:main",
    });
    const result = await tool.execute("call-2", {
      plans: [{ tool: "exec", command: "rm -rf /" }],
    });
    expect(approvePlan).not.toHaveBeenCalled();
    expect(result.details).toMatchObject({
      planId: "plan-2",
      status: "denied",
    });
  });

  it("reports expired when decision times out", async () => {
    const createPlan = vi.fn(() => ({ planId: "plan-3" }));
    const approvePlan = vi.fn();
    registerExecApprovalRequest.mockResolvedValue({
      id: "plan-3",
      expiresAtMs: Date.now() + 60_000,
    });
    waitForExecApprovalDecision.mockResolvedValue(null);
    const tool = createDeclarePlanTool({
      // oxlint-disable-next-line typescript/no-explicit-any
      store: { createPlan, approvePlan } as any,
      agentSessionKey: "agent:main:main",
    });
    const result = await tool.execute("call-3", {
      plans: [{ tool: "exec", command: "npm i" }],
    });
    expect(approvePlan).not.toHaveBeenCalled();
    expect(result.details).toMatchObject({
      status: "expired",
    });
  });

  it("throws when session key is missing", async () => {
    const tool = createDeclarePlanTool({
      // oxlint-disable-next-line typescript/no-explicit-any
      store: { createPlan: vi.fn(), approvePlan: vi.fn() } as any,
    });
    await expect(
      tool.execute("call-4", { plans: [{ tool: "exec", command: "npm i" }] }),
    ).rejects.toThrow(/session key/i);
  });

  it("throws on invalid input", async () => {
    const tool = createDeclarePlanTool({
      // oxlint-disable-next-line typescript/no-explicit-any
      store: { createPlan: vi.fn(), approvePlan: vi.fn() } as any,
      agentSessionKey: "agent:main:main",
    });
    await expect(tool.execute("call-5", { plans: [] })).rejects.toThrow(/plans required/i);
    await expect(
      tool.execute("call-6", { plans: [{ tool: "file", command: "write" }] }),
    ).rejects.toThrow(/Phase 1/i);
  });
});
