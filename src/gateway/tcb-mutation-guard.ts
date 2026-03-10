import type { EphemeralPlanStore } from "../infra/ephemeral-plan-store.js";

export const TCB_MUTATIONAL_METHODS = new Set([
  "agents.create",
  "agents.update",
  "agents.delete",
  "secrets.reload",
  "sessions.patch",
  "sessions.reset",
  "sessions.delete",
  "skills.install",
  "skills.update",
  "cron.add",
  "cron.update",
  "cron.remove",
  "cron.run",
]);

export function isTcbMutationalMethod(methodName: string): boolean {
  return TCB_MUTATIONAL_METHODS.has(methodName);
}

// Fail-open by design during transition: when the plan store is unavailable or the
// caller has no session key, TCB mutations are allowed so that existing non-plan
// code paths (direct operator calls, wizard, etc.) keep working.  Phase 2 should
// tighten this to require explicit approval for uncovered TCB mutations.
export async function guardTcbMutation(params: {
  methodName: string;
  sessionKey?: string | null;
  ephemeralPlanStore?: EphemeralPlanStore;
}): Promise<{ allowed: boolean; reason: string }> {
  if (!isTcbMutationalMethod(params.methodName)) {
    return { allowed: true, reason: "not-mutational" };
  }
  if (!params.ephemeralPlanStore) {
    return { allowed: true, reason: "store-unavailable" };
  }
  const sessionKey = params.sessionKey?.trim();
  if (!sessionKey) {
    return { allowed: true, reason: "missing-session-key" };
  }
  // Plans currently only contain exec commands, so TCB method names will never
  // match.  The check is kept for forward-compatibility (Phase 2 may allow
  // declaring TCB mutations in plans).  Until then, every TCB mutation with a
  // valid session+store reaches "requires-approval".
  const planMatch = params.ephemeralPlanStore.matchCommand(sessionKey, params.methodName);
  if (planMatch.matched) {
    return { allowed: true, reason: "plan-covered" };
  }
  return { allowed: false, reason: "requires-approval" };
}
