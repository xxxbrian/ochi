import type { ProcessEntry } from "../contracts";

// Entries present when a timeline first mounts are history: they neither animate in nor get a clock.
// Entries that arrive afterwards are timed locally, because the API does not persist reasoning time.
export type EntryTime = { t0: number; t1?: number };
export type EntryClock = { initial: Set<string>; times: Map<string, EntryTime> };

export function createEntryClock(initialEntries: readonly ProcessEntry[] = []): EntryClock {
  return { initial: new Set(initialEntries.map((entry) => entry.id)), times: new Map() };
}

export function updateEntryClock(clock: EntryClock, timeline: readonly ProcessEntry[], now = Date.now()): EntryClock {
  const { initial, times } = clock;
  for (const entry of timeline) {
    if (initial.has(entry.id)) continue;
    const record = times.get(entry.id) ?? { t0: now };
    times.set(entry.id, record);
    const done = entry.kind === "reasoning" ? Boolean(entry.reasoning?.done) : entry.step ? entry.step.status !== "running" : false;
    if (done && record.t1 === undefined) record.t1 = now;
  }
  return clock;
}

export function blockTimeRange(entries: readonly ProcessEntry[], clock: EntryClock): { createdAt?: string; updatedAt?: string } {
  let from = Infinity;
  let to = 0;
  for (const entry of entries) {
    const time = clock.times.get(entry.id);
    if (!time) return {};
    from = Math.min(from, time.t0);
    to = Math.max(to, time.t1 ?? time.t0);
  }
  return entries.length ? { createdAt: new Date(from).toISOString(), updatedAt: new Date(to).toISOString() } : {};
}
