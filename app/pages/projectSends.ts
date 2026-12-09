import { signal, untracked } from "nsh";

/**
 * A Project's first turn that the server has not answered yet. It outlives the composer that
 * sent it, so a composer opened meanwhile can wait for the answer. Kept in memory only.
 */
export interface PendingProjectSend {
  /** The composer text that was submitted. */
  draft: string;
  /** Calls `done` with whether the server took the turn; returns the unsubscribe. */
  onSettled: (done: (accepted: boolean) => void) => () => void;
}

const pending = signal<Readonly<Record<string, PendingProjectSend>>>({});

export const pendingProjectSend = (key: string): PendingProjectSend | undefined => pending()[key];

/** Marks `key` as sending until the returned function reports the answer. Only its first call counts. */
export function beginProjectSend(key: string, draft: string): (accepted: boolean) => void {
  const listeners = new Set<(accepted: boolean) => void>();
  const send: PendingProjectSend = {
    draft,
    onSettled: (done) => {
      listeners.add(done);
      return () => {
        listeners.delete(done);
      };
    },
  };
  pending.update((all) => ({ ...all, [key]: send }));
  return (accepted) => {
    if (untracked(pending)[key] !== send) return;
    // Taken before the update, which makes subscribed composers unsubscribe.
    const waiting = [...listeners];
    pending.update(({ [key]: _, ...rest }) => rest);
    for (const done of waiting) done(accepted);
  };
}
