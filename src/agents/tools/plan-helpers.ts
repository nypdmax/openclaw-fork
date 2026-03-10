import type { PlanEntry } from "../../infra/ephemeral-plan-store.js";
import { ToolInputError } from "./common.js";

const CHAIN_OPERATORS = /\s*(?:&&|\|\||;)\s*/;

export function toPlanEntries(value: unknown): PlanEntry[] {
  if (!value || typeof value !== "object") {
    throw new ToolInputError("plans required");
  }
  const raw = (value as { plans?: unknown }).plans;
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new ToolInputError("plans required");
  }
  return raw.map((item) => {
    if (!item || typeof item !== "object") {
      throw new ToolInputError("invalid plan entry");
    }
    const entry = item as {
      tool?: unknown;
      command?: unknown;
      intent?: unknown;
      matchMode?: unknown;
    };
    if (entry.tool !== "exec") {
      throw new ToolInputError('Phase 1 only supports tool="exec"');
    }
    const command = typeof entry.command === "string" ? entry.command.trim() : "";
    if (!command) {
      throw new ToolInputError("command is required");
    }
    if (CHAIN_OPERATORS.test(command)) {
      throw new ToolInputError(
        `Each plan entry must be a single command. Do not chain with && || or ;. Split "${command}" into separate plan entries.`,
      );
    }
    return {
      tool: "exec" as const,
      command,
      intent: typeof entry.intent === "string" ? entry.intent.trim() || undefined : undefined,
      matchMode: entry.matchMode === "strict" ? "strict" : "prefix",
    };
  });
}

export function decisionToStatus(decision: string | null): "approved" | "denied" | "expired" {
  if (decision === "allow-once" || decision === "allow-always") {
    return "approved";
  }
  if (decision === "deny") {
    return "denied";
  }
  return "expired";
}
