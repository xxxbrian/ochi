import type { ProcessEntry, RunStatus } from "../contracts";
import { isLiveRunStatus } from "./events";

export function orderedProcessEntries(entries: ProcessEntry[]): ProcessEntry[] {
  return entries.some((entry, index) => index > 0 && entry.seq < entries[index - 1]!.seq)
    ? [...entries].sort((a, b) => a.seq - b.seq)
    : entries;
}

export type TranscriptRow =
  | { kind: "public"; id: string; entry: ProcessEntry }
  | { kind: "process"; id: string; entries: ProcessEntry[] };

export function transcriptRows(entries: ProcessEntry[]): TranscriptRow[] {
  const rows: TranscriptRow[] = [];
  for (const entry of orderedProcessEntries(entries)) {
    if (entry.kind === "progress") {
      if (entry.text?.trim()) rows.push({ kind: "public", id: entry.id, entry });
    } else if (entry.step || entry.reasoning?.text.trim()) {
      const last = rows.at(-1);
      if (last?.kind === "process") last.entries.push(entry);
      else rows.push({ kind: "process", id: `process:${entry.id}`, entries: [entry] });
    }
  }
  return rows;
}

// How a process block relates to the run: the block still working, one that an interim reply closed,
// the single block a finished run folds everything into, or the bare live status after an interim reply.
export type BlockRole = "live" | "settled" | "folded" | "tail";

export type TranscriptItem =
  | { key: string; kind: "prose"; entry: ProcessEntry; streaming: boolean }
  | { key: string; kind: "process"; role: BlockRole; entries: ProcessEntry[] };

export type TranscriptSummary = {
  rows: TranscriptRow[];
  finalIds: Set<string>;
  hasWork: boolean;
  canRollUp: boolean;
};

export type TranscriptPlan = TranscriptSummary & {
  items: TranscriptItem[];
  folded: boolean;
  ordered: ProcessEntry[];
  fallback: string;
  last: ProcessEntry | undefined;
  work: ProcessEntry[];
  answers: ProcessEntry[];
  answerIds: Set<string>;
  rail: ProcessEntry[];
};

const hasText = (entry: ProcessEntry): boolean => entry.kind === "progress" && Boolean(entry.text?.trim());
const isWork = (entry: ProcessEntry): boolean =>
  entry.kind === "tool" ? Boolean(entry.step) : entry.kind === "reasoning" && Boolean(entry.reasoning?.text.trim());

/** Lightweight row/rollup summary used by `projectRun` without building full layout items. */
export function transcriptSummary(entries: ProcessEntry[], status?: RunStatus): TranscriptSummary {
  const ordered = orderedProcessEntries(entries);
  const rows = transcriptRows(ordered);
  const finalIds = new Set(ordered.filter((entry) => entry.final && entry.text?.trim()).map((entry) => entry.id));
  const hasWork = rows.some((row) => row.kind === "process" || !finalIds.has(row.id));
  const canRollUp = status === "completed" && finalIds.size > 0 && hasWork;
  return { rows, finalIds, hasWork, canRollUp };
}

/**
 * Canonical transcript layout and fold plan for one run.
 * While working (and for failed/stopped/interrupted runs) interim replies render as plain prose and
 * every stretch of thinking and tool calls between them is its own process block. A completed run
 * with an actual answer folds all earlier work and interim prose into one block above the answer.
 */
export function planTranscript(entries: ProcessEntry[], status?: RunStatus, output = ""): TranscriptPlan {
  const ordered = orderedProcessEntries(entries);
  const progress = ordered.filter(hasText);
  const terminalProse = status === "failed" || status === "interrupted" || status === "cancelled";
  const marked = progress.some((entry) => entry.final || entry.pending);
  let lastWork = -1;
  ordered.forEach((entry, index) => {
    if (entry.kind !== "progress") lastWork = index;
  });
  const answers = terminalProse
    ? []
    : marked
      ? progress.filter((entry) => entry.final || entry.pending)
      : ordered.slice(lastWork + 1).filter(hasText);
  const answerIds = new Set(answers.map((entry) => entry.id));
  const finalIds = new Set(ordered.filter((entry) => entry.final && entry.text?.trim()).map((entry) => entry.id));
  const rail = ordered.filter((entry) => entry.kind !== "progress" || (hasText(entry) && !answerIds.has(entry.id)));
  const rows = transcriptRows(ordered);
  const last = ordered.at(-1);
  const fallback = progress.length ? "" : output;
  const prose = (entry: ProcessEntry): TranscriptItem => ({
    key: entry.id,
    kind: "prose",
    entry,
    streaming: status === "running" && entry === last,
  });
  const work = ordered.filter(isWork);
  const folded = status === "completed" && answers.length > 0 && rail.some(isWork);
  const hasWork = rows.some((row) => row.kind === "process" || !finalIds.has(row.id));
  const canRollUp = status === "completed" && finalIds.size > 0 && hasWork;

  let items: TranscriptItem[];
  if (folded) {
    const first = rows.find((row) => row.kind === "process");
    items = [{ key: first?.id ?? "process:fold", kind: "process", role: "folded", entries: rail }, ...answers.map(prose)];
  } else {
    items = rows.map((row, index): TranscriptItem =>
      row.kind === "public"
        ? prose(row.entry)
        : { key: row.id, kind: "process", role: index === rows.length - 1 ? "live" : "settled", entries: row.entries },
    );
    if (isLiveRunStatus(status) && items.at(-1)?.kind !== "process") {
      items.push({ key: "process:tail", kind: "process", role: "tail", entries: [] });
    }
  }
  return { items, folded, ordered, fallback, last, work, rows, answers, answerIds, finalIds, rail, hasWork, canRollUp };
}

/** Keeps settled process block identities stable across streaming updates so memoised blocks do not rerender. */
export function stabiliseTranscript(items: TranscriptItem[], previous: Map<string, TranscriptItem>): TranscriptItem[] {
  return items.map((item) => {
    const before = previous.get(item.key);
    if (item.kind !== "process" || before?.kind !== "process") return item;
    const same =
      before.role === item.role &&
      before.entries.length === item.entries.length &&
      before.entries.every((entry, index) => entry === item.entries[index]);
    return same ? before : item;
  });
}
