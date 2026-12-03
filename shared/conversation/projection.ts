import type { Message, ProcessEntry, RunItem, RunStatus, Snapshot, Step } from "../contracts";
import { isLiveRunStatus, isStreamableStatus } from "./events";
import { isExecutedStep } from "./computerQueue";
import {
  orderedProcessEntries,
  planTranscript,
  stabiliseTranscript,
  transcriptRows,
  transcriptSummary,
  type BlockRole,
  type TranscriptItem,
  type TranscriptPlan,
  type TranscriptRow,
  type TranscriptSummary,
} from "./transcriptPlan";

export {
  orderedProcessEntries,
  planTranscript,
  stabiliseTranscript,
  transcriptRows,
  transcriptSummary,
  type BlockRole,
  type TranscriptItem,
  type TranscriptPlan,
  type TranscriptRow,
  type TranscriptSummary,
};

const entryCache = new WeakMap<RunItem, ProcessEntry>();
export function processEntry(item: RunItem): ProcessEntry {
  const cached = entryCache.get(item);
  if (cached) return cached;
  const base = { id: item.id, seq: item.seq, source_id: item.source_id, round_id: item.round_id };
  const entry: ProcessEntry = item.kind === "text"
    ? { ...base, kind: "progress", text: item.text, pending: item.phase === "pending", final: item.phase === "final" }
    : item.kind === "reasoning"
      ? { ...base, kind: "reasoning", reasoning: { id: item.id, kind: item.reasoning_kind ?? "reasoning",
          text: item.text ?? "", done: item.state !== "streaming" } }
      : { ...base, kind: "tool", step: item.step };
  entryCache.set(item, entry);
  return entry;
}

export function transcriptPlan(entries: ProcessEntry[], status?: RunStatus): TranscriptSummary {
  return transcriptSummary(entries, status);
}

function joinText(items: RunItem[]) {
  const blocks: { source: string; round: string; text: string }[] = [];
  for (const item of items) {
    if (item.kind !== "text" || !item.text) continue;
    const last = blocks.at(-1);
    if (last && last.source === item.source_id && last.round === item.round_id) last.text += item.text;
    else blocks.push({ source: item.source_id, round: item.round_id, text: item.text });
  }
  return blocks.filter((block) => block.text.trim()).map((block) => block.text).join("\n\n");
}

export function publicReply(snapshot: Pick<Snapshot, "items" | "status">) {
  const text = snapshot.items.filter((item) => item.kind === "text");
  const finals = text.filter((item) => item.phase === "final");
  return joinText(snapshot.status === "completed" && finals.some((item) => item.text?.trim()) ? finals : text);
}

export function projectRun(snapshot: Pick<Snapshot, "items" | "status">) {
  const entries = snapshot.items.map(processEntry);
  const plan = transcriptPlan(entries, snapshot.status);
  return {
    entries, plan, text: publicReply(snapshot),
    steps: snapshot.items.flatMap((item) => item.step ? [item.step] : []),
    reasoning: snapshot.items.filter((item) => item.kind === "reasoning").map(processEntry).flatMap((entry) => entry.reasoning ? [entry.reasoning] : []),
    finalEntries: entries.filter((entry) => plan.finalIds.has(entry.id)),
    hasPublicText: entries.some((entry) => entry.kind === "progress" && Boolean(entry.text?.trim())),
    active: isStreamableStatus(snapshot.status),
  };
}

export function chatMessageKey(message: Message) {
  return message.role === "assistant" && message.run_id ? `assistant-${message.run_id}` : message.id;
}

export function projectChatMessages(messages: Message[], snapshot: Snapshot | null): Message[] {
  if (!snapshot || messages.some((message) => message.role === "assistant" && message.run_id === snapshot.run_id)) return messages;
  return [...messages, {
    id: `run-${snapshot.run_id}`, run_id: snapshot.run_id, run_status: snapshot.status,
    run_error: snapshot.error, run_error_code: snapshot.error_code,
    role: "assistant", content: publicReply(snapshot), attachments: snapshot.artifacts,
    model_id: snapshot.model_id, model_name: snapshot.model_name, effort: snapshot.effort,
    created_at: snapshot.created_at,
  }];
}

export function messagePresentation(message: Message, snapshot: Snapshot | null) {
  const needsTerminal = Boolean(snapshot && isLiveRunStatus(snapshot.status) && message.run_status && !isLiveRunStatus(message.run_status));
  const recovering = snapshot && needsTerminal ? {
    ...snapshot, status: message.run_status!, error: message.run_error || snapshot.error,
    error_code: message.run_error_code || snapshot.error_code,
    created_at: message.run_created_at ?? snapshot.created_at, updated_at: message.run_updated_at ?? snapshot.updated_at,
    artifacts: message.attachments ?? snapshot.artifacts, waiting_input: undefined,
    items: snapshot.items.filter((item) => item.kind !== "text"),
  } : snapshot;
  return {
    needsTerminal,
    snapshot: recovering,
    fallback: !snapshot || needsTerminal ? message.content : "",
    copyText: needsTerminal || !snapshot ? message.content : publicReply(snapshot),
  };
}

export function isToolFailure(step: Step) { return step.status === "failed" || step.outcome === "failure"; }
export function toolNeedsUser(step: Step) { return step.outcome === "needs_user"; }

/**
 * @deprecated Legacy same-family grouping helper; prefer `groupProcessEntries` and
 * `isGroupableStep` from `shared/conversation/processRows.ts`.
 */
export function toolGroupFamily(step: Step): "commands" | "files" | "browser" | "computer" | "integration" | null {
  if (!isExecutedStep(step) || isToolFailure(step) || toolNeedsUser(step) || /(?:^|_)request|permission|waiting/.test(step.name)) return null;
  if (step.name === "exec") return "commands";
  if (step.name.startsWith("files_") || step.name === "publish_file") return "files";
  if (step.name.startsWith("browser_")) return "browser";
  if (step.name.startsWith("computer_")) return "computer";
  if (step.name.startsWith("mcp_")) return "integration";
  return null;
}

export function formatReasoningText(content: string) {
  const value = content.trim();
  return /^(?:\*\*[^*\r\n]+\*\*\s*){2,}$/.test(value)
    ? [...value.matchAll(/\*\*[^*\r\n]+\*\*/g)].map((match) => match[0]).join("\n\n") : content;
}
