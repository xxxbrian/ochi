import type { DecisionOutcome, RunDecision, RunStatus, WaitingInput } from "./contracts";
import { toolLabelKey } from "./conversation/tools";
import type { ProcessMessageKey } from "./i18n/process";
import { parseApproval } from "./botMessages";

// Settled Bot waits (approval, unknown outcome, Computer permission, question) as both clients
// present them: the action in the interface language and the one-line receipt of its outcome.

const BOT_ACTIONS = {
  bot_manage_routine: "bot.actionManageRoutine",
  bot_manage_profile: "bot.actionProfile",
  bot_message_send: "bot.actionMessageBot",
  bot_memory_save: "bot.actionSaveMemory",
} as const;

/** Keys the action and receipt wording needs; every client dictionary defines them. */
export type DecisionMessageKey =
  | (typeof BOT_ACTIONS)[keyof typeof BOT_ACTIONS]
  | ProcessMessageKey
  | "bot.actionService"
  | "bot.actionTool"
  | "bot.approved"
  | "bot.approvedAction"
  | "bot.denied"
  | "bot.allowedOnce"
  | "bot.allowedChat"
  | "bot.continued"
  | "bot.stoppedRun"
  | "bot.answered"
  | "bot.expired";
export type DecisionTranslator = (key: DecisionMessageKey, params?: Record<string, string>) => string;

/**
 * The action an approval or unknown-outcome wait concerns, in the interface language: `label` for
 * headings and receipts ("Generate image", "Gmail · Send message", "Change a routine") and `phrase`
 * completing "{Bot} wants to …". Ochi's own tools use the process tool names; MCP tools keep the
 * service's own words. Questions and Computer permission have no action.
 */
export function waitingAction(waiting: Pick<WaitingInput, "kind" | "question">, translate: DecisionTranslator, locale: string): { label: string; phrase: string } {
  if (waiting.kind !== "approval" && waiting.kind !== "uncertain") return { label: "", phrase: "" };
  const request = parseApproval(waiting.question);
  const english = locale.startsWith("en");
  const lower = (text: string) => (english ? text.charAt(0).toLowerCase() + text.slice(1) : text);
  const upper = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
  if (Object.prototype.hasOwnProperty.call(BOT_ACTIONS, request.tool)) {
    const text = translate(BOT_ACTIONS[request.tool as keyof typeof BOT_ACTIONS]);
    return { label: upper(text), phrase: text };
  }
  const known = toolLabelKey(request.tool);
  if (known) {
    const text = translate(known);
    return { label: text, phrase: lower(text) };
  }
  if (request.service) {
    return { label: `${request.service} · ${request.action}`, phrase: translate("bot.actionService", { service: request.service, action: request.action }) };
  }
  return { label: request.action, phrase: translate("bot.actionTool", { action: request.action }) };
}

/** The outcome an answer gives a wait of this kind; the server records the same mapping. */
export function decisionOutcome(kind: WaitingInput["kind"], answer: string): DecisionOutcome {
  switch (kind) {
    case "approval":
      return answer === "approve" ? "approved" : "denied";
    case "computer_permission":
      return answer === "allow_once" ? "allowed_once" : answer === "allow_session" ? "allowed_chat" : "denied";
    case "uncertain":
      return answer === "verified" ? "continued" : "stopped";
    default:
      return "answered";
  }
}

/** The one-line receipt of a settled wait: "Approved · Generate image", "已拒绝 · 修改例程", "Expired". */
export function decisionReceipt(decision: Pick<RunDecision, "kind" | "question" | "outcome" | "answer">, translate: DecisionTranslator, locale: string): string {
  const { label: action } = waitingAction(decision, translate, locale);
  const withAction = (text: string) => (action ? `${text} · ${action}` : text);
  switch (decision.outcome) {
    case "approved":
      return action ? translate("bot.approvedAction", { action }) : translate("bot.approved");
    case "denied":
      return withAction(translate("bot.denied"));
    case "allowed_once":
      return translate("bot.allowedOnce");
    case "allowed_chat":
      return translate("bot.allowedChat");
    case "continued":
      return withAction(translate("bot.continued"));
    case "stopped":
      return withAction(translate("bot.stoppedRun"));
    case "expired":
      return withAction(translate("bot.expired"));
    default: {
      const answer = decision.answer ?? "";
      return translate("bot.answered", { answer: answer.length > 80 ? `${answer.slice(0, 79)}…` : answer });
    }
  }
}

/**
 * Decisions a run settled, by checkpoint: the server's record first, then answers this view sent
 * that the server has not reported back yet. Nothing is derived from the run's status.
 */
export function mergeDecisions(recorded: readonly RunDecision[] | undefined, local: readonly RunDecision[] | undefined): RunDecision[] {
  const out = [...(recorded ?? [])];
  for (const item of local ?? []) {
    if (!out.some((known) => known.id && known.id === item.id)) out.push(item);
  }
  return out;
}

/** How a run ended, as the reader sees it: a run status, or "expired" for a wait nobody answered in time. */
export type RunEnd = RunStatus | "expired";

/**
 * "expired" when the run was cancelled because its parked wait expired, otherwise its status. The
 * lifecycle stays `cancelled`; only the server's last recorded decision says the wait expired, so a
 * person's Stop, with or without a settled wait, still reads as stopped.
 */
export function runEnd(status: RunStatus | undefined, decisions: readonly Pick<RunDecision, "outcome">[] | undefined): RunEnd | undefined {
  return status === "cancelled" && decisions?.[decisions.length - 1]?.outcome === "expired" ? "expired" : status;
}
