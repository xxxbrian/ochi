import { useRef } from "react";
import {
  blockTimeRange,
  createEntryClock,
  updateEntryClock,
  type EntryClock,
  type EntryTime,
} from "../../../shared/conversation/entryClock";
import type { ProcessEntry } from "./types";

export { blockTimeRange, createEntryClock, updateEntryClock, type EntryClock, type EntryTime };

export function useEntryClock(timeline: ProcessEntry[]): EntryClock {
  const clock = useRef<EntryClock | null>(null);
  clock.current ??= createEntryClock(timeline);
  return updateEntryClock(clock.current, timeline);
}
