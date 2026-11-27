import { useEffect, useRef, useState } from "react";
import { api } from "./api";
import type { Session } from "./types";

export function compareSessionOrder(next: Session, current: Session) {
  if (Boolean(next.pinned_at) !== Boolean(current.pinned_at)) return next.pinned_at ? -1 : 1;
  const nextTime = next.pinned_at ?? next.updated_at;
  const currentTime = current.pinned_at ?? current.updated_at;
  const milliseconds = Date.parse(currentTime) - Date.parse(nextTime);
  if (milliseconds) return milliseconds;
  const fraction = (value: string) => (value.match(/\.(\d+)/)?.[1] ?? "").padEnd(9, "0");
  return fraction(currentTime).localeCompare(fraction(nextTime)) || current.id.localeCompare(next.id);
}

type PendingPin = { token: object; pinnedAt: string | null };

export function usePinnedSessions(userId: string, sessions: Session[], selected: Session | null) {
  const owner = useRef(userId);
  const pendingRef = useRef(new Map<string, PendingPin>());
  const [, setVersion] = useState(0);
  if (owner.current !== userId) {
    owner.current = userId;
    pendingRef.current = new Map();
  }
  useEffect(() => {
    const map = pendingRef.current;
    return () => map.clear();
  }, [userId]);

  const withPending = (session: Session) => {
    const entry = pendingRef.current.get(session.id);
    return entry ? { ...session, pinned_at: entry.pinnedAt } : session;
  };
  const visibleSessions = pendingRef.current.size ? sessions.map(withPending) : sessions;

  async function toggle(session: Session, save: (updated: Session) => void | Promise<void>) {
    if (!userId || pendingRef.current.has(session.id)) return false;
    const token = {};
    const pinned = !session.pinned_at;
    const pinnedAt = pinned ? new Date().toISOString() : null;
    pendingRef.current.set(session.id, { token, pinnedAt });
    setVersion((value) => value + 1);
    try {
      const updated = await api.updateSession(session.id, { pinned });
      if (pendingRef.current.get(session.id)?.token !== token) return false;
      await save(updated);
      return true;
    } catch (error) {
      if (pendingRef.current.get(session.id)?.token === token) throw error;
      return false;
    } finally {
      if (pendingRef.current.get(session.id)?.token === token) {
        pendingRef.current.delete(session.id);
        setVersion((value) => value + 1);
      }
    }
  }

  return {
    sessions: visibleSessions,
    selected: selected ? withPending(sessions.find((session) => session.id === selected.id) ?? selected) : null,
    toggle,
  };
}
