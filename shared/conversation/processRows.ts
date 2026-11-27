import type { ProcessEntry, Step } from "../contracts";
import { isExecutedStep } from "./computerQueue";
import { isToolFailure, toolNeedsUser } from "./projection";
import { orderedProcessEntries } from "./transcriptPlan";

export function processHasContent(timeline: readonly ProcessEntry[]): boolean {
  return timeline.some((entry) =>
    entry.kind === "tool" ? Boolean(entry.step) : Boolean((entry.reasoning?.text ?? entry.text)?.trim()),
  );
}

// A tool call joins a group when it is executed work. Calls that need the person, wait in a queue, or failed stay rows of their own.
export function isGroupableStep(step: Step): boolean {
  return (
    isExecutedStep(step) &&
    !isToolFailure(step) &&
    !toolNeedsUser(step) &&
    !/(?:^|_)(?:request|permission|queue|waiting)/.test(step.name)
  );
}

export type ProcessRow =
  | { kind: "entry"; id: string; entry: ProcessEntry }
  | { kind: "tools"; id: string; entries: ProcessEntry[] };

// Any consecutive groupable executed tool calls collapse into one group ("Used N tools"); a single call stays a plain row.
// Thinking, interim replies and calls that need attention break a group.
export function groupProcessEntries(entries: ProcessEntry[]): ProcessRow[] {
  const rows: ProcessRow[] = [];
  for (const entry of orderedProcessEntries(entries)) {
    const joins = entry.kind === "tool" && Boolean(entry.step) && isGroupableStep(entry.step!);
    const previous = rows[rows.length - 1];
    if (joins && previous?.kind === "tools") {
      previous.entries.push(entry);
    } else if (
      joins &&
      previous?.kind === "entry" &&
      previous.entry.kind === "tool" &&
      previous.entry.step &&
      isGroupableStep(previous.entry.step)
    ) {
      rows[rows.length - 1] = { kind: "tools", id: previous.id, entries: [previous.entry, entry] };
    } else {
      rows.push({ kind: "entry", id: entry.id, entry });
    }
  }
  return rows;
}
