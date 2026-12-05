import { useSyncExternalStore } from "react";
import type { RunDecision, WaitingInput } from "../../../../shared/contracts";
import { decisionOutcome, mergeDecisions } from "../../../../shared/botDecisions";

/**
 * Settled waits of a run. The server records each decision (answer, Stop, expiry) and reports it on
 * the run's message, snapshot or group entry. An answer sent from this app process is shown at once
 * and only until the server reports that checkpoint; nothing is inferred from a run's status.
 */
const sent = new Map<string, RunDecision[]>();
const listeners = new Set<() => void>();
let version = 0;

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** The optimistic receipt of an answer the server accepted. */
export function recordAnswer(runId: string, waiting: WaitingInput, answer: string) {
  const decision: RunDecision = { ...waiting, answer, outcome: decisionOutcome(waiting.kind, answer), at: new Date().toISOString() };
  sent.set(runId, [...(sent.get(runId) ?? []).filter((item) => !waiting.id || item.id !== waiting.id), decision]);
  version += 1;
  listeners.forEach((listener) => listener());
}

/**
 * The run's decisions: the most complete server record among its sources (a live snapshot and the
 * message row report the same append-only list, one may lag), then local answers not yet reported.
 */
export function runDecisions(runId: string | undefined, ...recorded: (readonly RunDecision[] | undefined)[]): RunDecision[] {
  const server = recorded.reduce<readonly RunDecision[] | undefined>((best, list) => (list?.length ?? 0) > (best?.length ?? 0) ? list : best, undefined);
  return mergeDecisions(server, runId ? sent.get(runId) : undefined);
}

/** Re-render when an answer is sent from this process. */
export function useDecisionVersion() {
  return useSyncExternalStore(subscribe, () => version, () => version);
}
