import { signal } from "nsh";
import type { ConversationEngine } from "ochi/core";
import type { ProcessRowView } from "../ui/ProcessView";
import { transport } from "./state";

export interface RunDetail {
  rows: ProcessRowView[];
  loading: boolean;
  failed: boolean;
}

export function createRunDetails(engine: ConversationEngine) {
  const details = signal<Record<string, RunDetail>>({});
  const requests = new Map<string, AbortController>();

  const save = (runId: string, detail: RunDetail) => {
    details.update((previous) => ({ ...previous, [runId]: detail }));
  };

  const load = async (runId: string) => {
    const current = details()[runId];
    if (current && !current.failed) return;
    const request = new AbortController();
    requests.set(runId, request);
    save(runId, { rows: [], loading: true, failed: false });
    try {
      const { text } = await transport.requestRaw("GET", `/api/v1/runs/${runId}`, { signal: request.signal });
      if (request.signal.aborted) return;
      const rawRows = engine.historicalProcessRows(runId, text);
      if (!rawRows) throw new Error("Run detail unavailable");
      save(runId, { rows: JSON.parse(rawRows) as ProcessRowView[], loading: false, failed: false });
    } catch {
      if (!request.signal.aborted) save(runId, { rows: [], loading: false, failed: true });
    } finally {
      if (requests.get(runId) === request) requests.delete(runId);
    }
  };

  const reset = () => {
    for (const request of requests.values()) request.abort();
    requests.clear();
    details.set({});
  };

  return { details, load, reset };
}
