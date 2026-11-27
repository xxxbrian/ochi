import type { Step } from "../contracts";

export type PermissionDecision = "once" | "conversation" | "denied";

/**
 * The permission tool returns fixed server sentences; the resolved choice is the
 * only structured fact in them. Returns null while the question is unanswered.
 */
export function permissionDecision(step: Step): PermissionDecision | null {
  if (step.status === "running") return null;
  const output = step.output ?? "";
  if (step.status === "failed" || /^Computer access denied/i.test(output)) return "denied";
  if (/this turn only/i.test(output)) return "once";
  return "conversation";
}

export function permissionAnswerDecision(answer: string): PermissionDecision {
  return answer === "allow_once" ? "once" : answer === "allow_session" ? "conversation" : "denied";
}
