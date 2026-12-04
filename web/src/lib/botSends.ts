import { useEffect, useMemo, useState } from "react";
import type { Message, Snapshot } from "../../../shared/contracts";
import { parsePeerReply } from "../../../shared/botMessages";
import { isLiveRunStatus } from "../../../shared/conversation/events";
import { api } from "./api";

export type PeerSend = { key: string; recipientId: string; text: string; ids: string[] };

// Settled runs never change, so their detail is read once per page load and shared by every view.
const settled = new Map<string, PeerSend[]>();
const details = new Map<string, Snapshot>();
const inflight = new Set<string>();
const listeners = new Set<() => void>();
/** A settled run's process detail when this page has already read it. */
export const settledDetail = (runId: string) => details.get(runId) ?? null;
const MAX_RUNS = 40;

function parseOutput(output?: string): string[] {
  try {
    const value = JSON.parse(output ?? "") as { id?: unknown; run_id?: unknown };
    return [value.id, value.run_id].filter((item): item is string => typeof item === "string" && item.length > 0);
  } catch {
    return [];
  }
}

/** The peer requests a run actually sent (executed bot_message_send steps). */
export function sendsOf(snapshot: Snapshot): PeerSend[] {
  return snapshot.items.flatMap((item) => {
    const step = item.kind === "tool" ? item.step : undefined;
    if (!step || step.name !== "bot_message_send" || step.status !== "completed" || step.outcome === "not_executed" || step.outcome === "failure") return [];
    const args = (step.arguments ?? {}) as { bot_id?: unknown; message?: unknown };
    if (typeof args.bot_id !== "string") return [];
    // "Result for request <id>" names the sending run; the delivery and recipient run ids also match.
    return [{ key: step.id, recipientId: args.bot_id, text: typeof args.message === "string" ? args.message : "", ids: [snapshot.run_id, ...parseOutput(step.output)] }];
  });
}

/**
 * Reads the process detail of settled runs once per page load (three at a time) and re-renders the
 * caller as each arrives; `settledDetail` then returns it. Live runs are never cached.
 */
export function useSettledDetails(runIds: readonly string[]) {
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    const listener = () => setRevision((value) => value + 1);
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  }, []);
  const key = runIds.join(",");
  useEffect(() => {
    const missing = runIds.filter((id) => !details.has(id) && !inflight.has(id));
    if (!missing.length) return;
    const queue = [...missing];
    const worker = async () => {
      while (queue.length) {
        const id = queue.shift()!;
        inflight.add(id);
        try {
          const snapshot = await api.run(id);
          if (!isLiveRunStatus(snapshot.status)) { settled.set(id, sendsOf(snapshot)); details.set(id, snapshot); }
        } catch {
          // A missing detail keeps the compact summary; nothing else depends on it.
        } finally {
          inflight.delete(id);
        }
        listeners.forEach((listener) => listener());
      }
    };
    void Promise.all([worker(), worker(), worker()]);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  return revision;
}

/**
 * Outgoing peer requests per run, read from process detail. Shown only when the detail is
 * available; there is no placeholder while it loads.
 */
export function usePeerSends(messages: Message[], live: Snapshot | null, enabled: boolean) {
  const candidates = useMemo(() => enabled ? messages
    .filter((message) => message.role === "assistant" && message.run_id && ((message.step_count ?? 0) > 0 || message.has_process)
      && message.run_status && !isLiveRunStatus(message.run_status))
    .slice(-MAX_RUNS).map((message) => message.run_id!) : [], [messages, enabled]);
  const revision = useSettledDetails(candidates);
  return useMemo(() => {
    const byRun = new Map<string, PeerSend[]>();
    for (const id of candidates) { const sends = settled.get(id); if (sends?.length) byRun.set(id, sends); }
    if (enabled && live) { const sends = sendsOf(live); if (sends.length) byRun.set(live.run_id, sends); }
    const answered = new Set<string>();
    for (const message of messages) {
      if (message.origin !== "peer_reply") continue;
      const reply = parsePeerReply(message.content);
      if (reply) answered.add(reply.requestRunId);
      if (message.origin_id) answered.add(message.origin_id);
    }
    return { byRun, revision, isAnswered: (send: PeerSend) => send.ids.some((id) => answered.has(id)) };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [candidates, live, messages, enabled, revision]);
}
