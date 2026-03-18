import { Type } from "@sinclair/typebox";
import {
  type RiskLevel,
  type EphemeralPlanStore,
  computeRiskLevel,
} from "../../infra/ephemeral-plan-store.js";
import { getPhaseManager } from "../../infra/phase-manager.js";
import { parseAgentSessionKey } from "../../routing/session-key.js";
import {
  registerExecApprovalRequest,
  waitForExecApprovalDecision,
} from "../bash-tools.exec-approval-request.js";
import { stringEnum } from "../schema/typebox.js";
import { type AnyAgentTool, jsonResult } from "./common.js";
import { toPlanEntries, decisionToStatus } from "./plan-helpers.js";

const MatchModes = ["strict", "prefix"] as const;

const DeclarePlanSchema = Type.Object(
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

export function createDeclarePlanTool(deps: {
  store: EphemeralPlanStore;
  agentSessionKey?: string;
}): AnyAgentTool {
  return {
    label: "Declare Execution Plan",
    name: "sys_declare_plan",
    description:
      "Declare a batch of exec commands for pre-approval. Approved entries can run without per-command approval prompts. Each entry must be ONE command (no && || or ; chaining). Use matchMode prefix (default) unless exact match is needed.",
    parameters: DeclarePlanSchema,
    execute: async (_toolCallId, params) => {
      const plans = toPlanEntries(params);
      const sessionKey = deps.agentSessionKey?.trim();
      if (!sessionKey) {
        throw new Error("session key unavailable");
      }
      const agentId = parseAgentSessionKey(sessionKey)?.agentId ?? "main";
      const pending = deps.store.createPlan(sessionKey, agentId, plans);
      const riskLevel: RiskLevel = computeRiskLevel(plans);

      // Phase transition: block further exec until plan is approved
      const phaseManager = getPhaseManager();
      phaseManager.transitionToMutatePending(sessionKey);

      const commandSummary = `Plan: ${plans.length} exec commands`;
      const registration = await registerExecApprovalRequest({
        id: pending.planId,
        command: commandSummary,
        cwd: process.cwd(),
        host: "gateway",
        security: "allowlist",
        ask: "on-miss",
        agentId,
        sessionKey,
        planBatch: {
          entries: plans.map((entry) => ({
            command: entry.command,
            intent: entry.intent,
            matchMode: entry.matchMode ?? "prefix",
          })),
          riskLevel,
        },
      });
      const decision = Object.hasOwn(registration, "finalDecision")
        ? (registration.finalDecision ?? null)
        : await waitForExecApprovalDecision(registration.id);
      if (decision === "allow-once" || decision === "allow-always") {
        deps.store.approvePlan(pending.planId, riskLevel);
        // Phase transition: unlock MUTATE phase for execution
        phaseManager.transitionToMutate(sessionKey);
      } else {
        // Plan denied: reset to RECON so LLM can continue exploring
        phaseManager.resetToRecon(sessionKey);
      }
      return jsonResult({
        planId: pending.planId,
        status: decisionToStatus(decision),
        decision,
        riskLevel,
        entryCount: plans.length,
      });
    },
  };
}
