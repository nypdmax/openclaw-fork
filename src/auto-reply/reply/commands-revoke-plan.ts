import { logVerbose } from "../../globals.js";
import { getEphemeralPlanStore } from "../../infra/ephemeral-plan-store.js";
import { requireGatewayClientScopeForInternalChannel } from "./command-gates.js";
import type { CommandHandler } from "./commands-types.js";

const COMMAND = "/revoke-plan";

export const handleRevokePlanCommand: CommandHandler = async (params, allowTextCommands) => {
  if (!allowTextCommands) {
    return null;
  }
  const normalized = params.command.commandBodyNormalized.trim().toLowerCase();
  if (normalized !== COMMAND) {
    return null;
  }
  if (!params.command.isAuthorizedSender) {
    logVerbose(
      `Ignoring /revoke-plan from unauthorized sender: ${params.command.senderId || "<unknown>"}`,
    );
    return { shouldContinue: false };
  }
  const missingScope = requireGatewayClientScopeForInternalChannel(params, {
    label: "/revoke-plan",
    allowedScopes: ["operator.approvals", "operator.admin"],
    missingText: "❌ /revoke-plan requires operator.approvals for gateway clients.",
  });
  if (missingScope) {
    return missingScope;
  }
  const store = getEphemeralPlanStore();
  const active = store.getActivePlan(params.sessionKey);
  if (!active) {
    return {
      shouldContinue: false,
      reply: { text: "ℹ️ No active plan to revoke." },
    };
  }
  store.revokePlan(params.sessionKey);
  return {
    shouldContinue: false,
    reply: { text: `✅ Revoked active plan ${active.planId}.` },
  };
};
