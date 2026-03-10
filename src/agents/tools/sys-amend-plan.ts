import { Type } from "@sinclair/typebox";
import { type EphemeralPlanStore, computeRiskLevel } from "../../infra/ephemeral-plan-store.js";
import { parseAgentSessionKey } from "../../routing/session-key.js";
import {
  registerExecApprovalRequest,
  waitForExecApprovalDecision,
} from "../bash-tools.exec-approval-request.js";
import { stringEnum } from "../schema/typebox.js";
import { type AnyAgentTool, jsonResult } from "./common.js";
import { toPlanEntries, decisionToStatus } from "./plan-helpers.js";

const MatchModes = ["strict", "prefix"] as const;

const AmendPlanSchema = Type.Object(
  {
    plans: Type.Array(
      Type.Object(
        {
          tool: stringEnum(["exec"] as const),
          command: Type.String({ minLength: 1 }),
          intent: Type.Optional(Type.String()),
          matchMode: Type.Optional(stringEnum(MatchModes)),
        },
        { additionalProperties: false },
      ),
      { minItems: 1, maxItems: 20 },
    ),
  },
  { additionalProperties: false },
);

export function createAmendPlanTool(deps: {
  store: EphemeralPlanStore;
  agentSessionKey?: string;
}): AnyAgentTool {
  return {
    label: "Amend Execution Plan",
    name: "sys_amend_plan",
    description: "Append new exec commands to the active plan and request incremental approval.",
    parameters: AmendPlanSchema,
    execute: async (_toolCallId, params) => {
      const additions = toPlanEntries(params);
      const sessionKey = deps.agentSessionKey?.trim();
      if (!sessionKey) {
        throw new Error("session key unavailable");
      }
      const activePlan = deps.store.getActivePlan(sessionKey);
      if (!activePlan) {
        throw new Error("no active plan to amend");
      }
      const amended = deps.store.amendPlan(activePlan.planId, additions);
      const agentId = parseAgentSessionKey(sessionKey)?.agentId ?? "main";
      const riskLevel = computeRiskLevel(
        amended.entries.map((entry) => ({
          tool: "exec" as const,
          command: entry.command,
          intent: entry.intent,
          matchMode: entry.matchMode,
        })),
      );
      const registration = await registerExecApprovalRequest({
        id: amended.planId,
        command: `Plan amendment: +${additions.length} exec commands`,
        cwd: process.cwd(),
        host: "gateway",
        security: "allowlist",
        ask: "on-miss",
        agentId,
        sessionKey,
        planBatch: {
          entries: amended.entries.map((entry) => ({
            command: entry.command,
            intent: entry.intent,
            matchMode: entry.matchMode,
          })),
          riskLevel,
        },
      });
      const decision = Object.hasOwn(registration, "finalDecision")
        ? (registration.finalDecision ?? null)
        : await waitForExecApprovalDecision(registration.id);
      if (decision === "allow-once" || decision === "allow-always") {
        deps.store.approvePlan(amended.planId, riskLevel);
      }
      return jsonResult({
        planId: amended.planId,
        status: decisionToStatus(decision),
        decision,
        addedCount: additions.length,
        totalCount: amended.entries.length,
      });
    },
  };
}
