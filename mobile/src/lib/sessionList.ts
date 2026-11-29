import { errorForDisplay, type DisplayError } from "./errors";
import { t } from "./i18n";
import type { Session, SessionPage } from './types';

export type SessionListSnapshot = {
  page: SessionPage | null;
  refreshing: boolean;
  error: DisplayError;
};

export function createSessionListCache(load: (signal: AbortSignal) => Promise<SessionPage>) {
  let snapshot: SessionListSnapshot = { page: null, refreshing: false, error: '' };
  let generation = 0;
  let pending: { controller: AbortController; promise: Promise<SessionPage | null> } | null = null;
  const listeners = new Set<() => void>();
  const publish = (value: SessionListSnapshot) => {
    snapshot = value;
    listeners.forEach((listener) => listener());
  };

  function cancel() {
    generation += 1;
    pending?.controller.abort();
    pending = null;
    if (snapshot.refreshing) publish({ ...snapshot, refreshing: false });
  }

  function refresh() {
    if (pending) return pending.promise;
    const owner = ++generation;
    const controller = new AbortController();
    const promise = Promise.resolve().then(() => owner === generation ? load(controller.signal) : null).then((page) => {
      if (!page || owner !== generation) return null;
      const previous = snapshot.page;
      const items = stableSessionItems(previous?.items ?? [], page.items ?? []);
      const unchanged = previous && previous.next_cursor === page.next_cursor &&
        previous.items.length === items.length && items.every((item, index) => item === previous.items[index]);
      const next = unchanged ? previous : { ...page, items };
      publish({ page: next, refreshing: false, error: '' });
      return next;
    }).catch((reason: unknown) => {
      if (owner === generation) publish({ ...snapshot, refreshing: false, error: errorForDisplay(reason, "error.load") });
      return null;
    }).finally(() => {
      if (owner === generation) pending = null;
    });
    pending = { controller, promise };
    publish({ ...snapshot, refreshing: true });
    return promise;
  }

  return {
    getSnapshot: () => snapshot,
    subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    refresh,
    cancel,
    updateSession: (session: Session) => {
      const existing = snapshot.page?.items.find((item) => item.id === session.id);
      const nextPinned = session.pinned_at ?? null;
      const prevPinned = existing?.pinned_at ?? null;
      if (
        existing &&
        existing.title === session.title &&
        existing.title_source === session.title_source &&
        existing.updated_at === session.updated_at &&
        prevPinned === nextPinned
      ) return;
      cancel();
      if (!snapshot.page || !existing) return;
      const updated = snapshot.page.items.map((item) => item.id === session.id ? {
        ...item,
        title: session.title,
        title_source: session.title_source,
        updated_at: session.updated_at,
        pinned_at: session.pinned_at,
      } : item);
      if (prevPinned !== nextPinned) updated.sort(compareSessions);
      publish({ ...snapshot, page: { ...snapshot.page, items: updated } });
    },
    removeSession: (id: string) => {
      cancel();
      if (snapshot.page?.items.some((item) => item.id === id)) publish({ ...snapshot, page: { ...snapshot.page, items: snapshot.page.items.filter((item) => item.id !== id) } });
    },
  };
}

export type SessionListCache = ReturnType<typeof createSessionListCache>;
export type DrawerSessionList = { items: Session[]; cursor?: string; paged: boolean };

function stableSessionItems(previous: Session[], next: Session[]) {
  const existing = new Map(previous.map((item) => [item.id, item]));
  return next.map((item) => {
    const retained = existing.get(item.id);
    return retained && JSON.stringify(retained) === JSON.stringify(item) ? retained : item;
  });
}

function timeKey(value: string) {
  // Match PostgreSQL's nanosecond timestamp ordering without losing fractions in Date.parse.
  return value.replace(/(?:\.(\d+))?Z$/, (_match, fraction: string | undefined) => `.${(fraction ?? '').padEnd(9, '0')}Z`);
}

/** Matches server SQL order: `(pinned_at IS NOT NULL) DESC, COALESCE(pinned_at, updated_at) DESC, id DESC`. */
export function compareSessions(a: Session, b: Session): number {
  const aPinned = Boolean(a.pinned_at);
  const bPinned = Boolean(b.pinned_at);
  if (aPinned !== bPinned) return aPinned ? -1 : 1;
  const aTime = timeKey(a.pinned_at || a.updated_at);
  const bTime = timeKey(b.pinned_at || b.updated_at);
  if (aTime !== bTime) return aTime > bTime ? -1 : 1;
  if (a.id !== b.id) return a.id > b.id ? -1 : 1;
  return 0;
}

function isOlder(item: Session, boundary: Session) {
  return compareSessions(item, boundary) > 0;
}

export function mergeFirstSessionPage(current: DrawerSessionList, page: SessionPage): DrawerSessionList {
  const items = stableSessionItems(current.items, page.items ?? []);
  const boundary = items.at(-1);
  if (!current.paged || !page.next_cursor || !boundary) return { items, cursor: page.next_cursor, paged: false };
  const ids = new Set(items.map((item) => item.id));
  // Keep already loaded older pages and displaced boundary rows, not deleted rows in the new first page.
  const tail = current.items.filter((item) => !ids.has(item.id) && isOlder(item, boundary));
  return { items: [...items, ...tail], cursor: current.cursor, paged: true };
}

export function appendSessionPage(current: DrawerSessionList, page: SessionPage): DrawerSessionList {
  const ids = new Set(current.items.map((item) => item.id));
  return { items: [...current.items, ...(page.items ?? []).filter((item) => !ids.has(item.id))], cursor: page.next_cursor, paged: true };
}

export function sessionActivity(session: Session): { label: string; spinning: boolean } | null {
  switch (session.run_status ?? session.latest_run?.status) {
    case 'running': return { label: t("status.running"), spinning: true };
    case 'cancelling': return { label: t("status.stopping"), spinning: true };
    case 'waiting_user': return { label: t("status.waitingReply"), spinning: false };
    case 'waiting_resource': return { label: t("status.waitingResource"), spinning: false };
    case 'queued': return { label: t("status.queued"), spinning: false };
    default: return session.queued_count ? { label: t("chat.queuedCount", { count: session.queued_count }), spinning: false } : null;
  }
}
