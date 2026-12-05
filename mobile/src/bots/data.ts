import { useCallback, useEffect, useSyncExternalStore } from "react";
import type { Bot, BotGroup, RunStatus, WaitingInput } from "../../../shared/contracts";
import type { BotSettings } from "../../../shared/bots";
import { botsApi, getAPIBaseURL, request } from "../lib/api";
import { errorForDisplay, type DisplayError } from "../lib/errors";

/**
 * Bot and group list rows, plus the server's activity fields. The activity fields are optional so the
 * client keeps working against a server that does not send them yet.
 */
export type BotListing = Bot & {
  avatar?: string | null;
  last_activity_at?: string;
  excerpt?: string;
  run_status?: RunStatus | string;
  waiting?: boolean;
  waiting_kind?: WaitingKind;
};
export type GroupListing = BotGroup & {
  last_activity_at?: string;
  excerpt?: string;
  excerpt_bot_name?: string;
  run_status?: RunStatus | string;
  waiting?: boolean;
  waiting_kind?: WaitingKind;
};
export type WaitingKind = NonNullable<WaitingInput["kind"]>;
export type BotProfile = BotSettings & { avatar?: string | null };

/** `shared/bots` does not carry the avatar yet; the profile save sends it alongside the other fields. */
export function saveBotProfile({ id, name, description, instructions, archived, version, avatar }: BotProfile) {
  return request<BotListing>(id ? `/api/bots/${encodeURIComponent(id)}` : "/api/bots", {
    method: id ? "PATCH" : "POST",
    body: JSON.stringify({ name, description, instructions, archived, version, ...(avatar ? { avatar } : {}) }),
  });
}

type DirectoryState = {
  owner: string;
  bots: BotListing[];
  groups: GroupListing[];
  /** Administrator Bot policy (`/api/bot-settings`); steps stay hidden until the server allows them. */
  processVisible: boolean;
  loaded: boolean;
  error: DisplayError;
};

let state: DirectoryState = { owner: "", bots: [], groups: [], processVisible: false, loaded: false, error: "" };
const listeners = new Set<() => void>();
let inflight: { owner: string; promise: Promise<void> } | null = null;

function emit(next: Partial<DirectoryState>) {
  state = { ...state, ...next };
  listeners.forEach((listener) => listener());
}

function ownerKey(account?: string) {
  return account ? JSON.stringify([getAPIBaseURL(), account]) : "";
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

const snapshot = () => state;

export function refreshBotDirectory(account?: string): Promise<void> {
  const owner = ownerKey(account);
  if (!owner) return Promise.resolve();
  if (state.owner !== owner) emit({ owner, bots: [], groups: [], processVisible: false, loaded: false, error: "" });
  if (inflight?.owner === owner) return inflight.promise;
  const promise = Promise.all([botsApi.list(true), botsApi.groups(), botsApi.policy()])
    .then(([bots, groups, policy]) => {
      if (state.owner !== owner) return;
      emit({ bots: bots as BotListing[], groups: groups as GroupListing[], processVisible: policy.process_visible === true, loaded: true, error: "" });
    })
    .catch((reason) => {
      if (state.owner === owner) emit({ loaded: true, error: errorForDisplay(reason, "error.load") });
    })
    .finally(() => {
      if (inflight?.promise === promise) inflight = null;
    });
  inflight = { owner, promise };
  return promise;
}

/** Applies a saved bot or group without waiting for the next list refresh. */
export function patchBotDirectory(change: { bot?: BotListing; group?: GroupListing; removeGroup?: string }) {
  if (!state.owner) return;
  let { bots, groups } = state;
  if (change.bot) {
    const saved = change.bot;
    const existing = bots.find((item) => item.id === saved.id);
    bots = existing ? bots.map((item) => item.id === saved.id ? { ...item, ...saved } : item) : [...bots, saved];
  }
  if (change.group) {
    const saved = change.group;
    groups = groups.some((item) => item.id === saved.id)
      ? groups.map((item) => item.id === saved.id ? { ...item, ...saved } : item)
      : [saved, ...groups];
  }
  if (change.removeGroup) groups = groups.filter((item) => item.id !== change.removeGroup);
  emit({ bots, groups });
}

export function activityTime(value: { last_activity_at?: string }) {
  const time = Date.parse(value.last_activity_at ?? "");
  return Number.isFinite(time) ? time : 0;
}

/**
 * The shared Bot directory for the signed-in account: active bots, archived bots, groups and the Bot
 * presentation policy. Lists and
 * headers read one store; `poll` refreshes it while the caller is mounted and active.
 */
export function useBotDirectory(account: string | undefined, poll?: number | false) {
  const current = useSyncExternalStore(subscribe, snapshot, snapshot);
  const owner = ownerKey(account);
  const mine = current.owner === owner ? current : null;
  const refresh = useCallback(() => refreshBotDirectory(account), [account]);
  useEffect(() => {
    if (!account || poll === false) return;
    void refreshBotDirectory(account);
    if (!poll) return;
    const timer = setInterval(() => void refreshBotDirectory(account), poll);
    return () => clearInterval(timer);
  }, [account, poll]);
  const bots = mine?.bots ?? [];
  return {
    bots: bots.filter((item) => !item.archived_at),
    archived: bots.filter((item) => item.archived_at),
    groups: mine?.groups ?? [],
    all: bots,
    processVisible: Boolean(mine?.processVisible),
    loaded: Boolean(mine?.loaded),
    error: mine?.error ?? "",
    refresh,
  };
}

/** Bots and groups in one list, newest activity first (name order when the server sends no activity). */
export function recentConversations(bots: readonly BotListing[], groups: readonly GroupListing[]) {
  const rows = [
    ...bots.map((bot) => ({ kind: "bot" as const, id: bot.id, bot, time: activityTime(bot), name: bot.name })),
    ...groups.map((group) => ({ kind: "group" as const, id: group.id, group, time: activityTime(group), name: group.name })),
  ];
  return rows.sort((a, b) => b.time - a.time || a.name.localeCompare(b.name));
}
export type RecentConversation = ReturnType<typeof recentConversations>[number];
