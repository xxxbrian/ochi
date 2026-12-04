import { useCallback, useEffect, useRef, useState } from "react";
import type { Bot, BotGroup } from "../../../shared/contracts";
import { botsApi } from "./api";

/** `processVisible` is the administrator's Bot policy; hidden until the server says otherwise. */
type Directory = { owner: string; bots: Bot[]; groups: BotGroup[]; processVisible: boolean; loaded: boolean };
const empty: Directory = { owner: "", bots: [], groups: [], processVisible: false, loaded: false };

/** Active Bots, group chats and the Bot presentation policy for the signed-in account: the sidebar, chats and panels share one copy. */
export function useBotDirectory(owner: string) {
  const [state, setState] = useState<Directory>(empty);
  const ownerRef = useRef(owner);
  ownerRef.current = owner;
  const refresh = useCallback(async (signal?: AbortSignal) => {
    const account = ownerRef.current;
    if (!account) return;
    const [bots, groups, policy] = await Promise.all([botsApi.list(false, signal), botsApi.groups(signal), botsApi.policy(signal)]);
    if (signal?.aborted || ownerRef.current !== account) return;
    setState({ owner: account, bots, groups, processVisible: policy.process_visible === true, loaded: true });
  }, []);
  useEffect(() => {
    if (!owner) return;
    const request = new AbortController();
    const load = () => { if (document.visibilityState !== "hidden") void refresh(request.signal).catch(() => undefined); };
    load();
    const timer = window.setInterval(load, 15000);
    document.addEventListener("visibilitychange", load);
    return () => { request.abort(); window.clearInterval(timer); document.removeEventListener("visibilitychange", load); };
  }, [owner, refresh]);
  const current = state.owner === owner ? state : empty;
  const upsertBot = useCallback((bot: Bot) => setState((value) => value.owner !== ownerRef.current ? value : {
    ...value,
    bots: bot.archived_at ? value.bots.filter((item) => item.id !== bot.id)
      : value.bots.some((item) => item.id === bot.id) ? value.bots.map((item) => item.id === bot.id ? { ...item, ...bot } : item) : [...value.bots, bot],
  }), []);
  const upsertGroup = useCallback((group: BotGroup) => setState((value) => value.owner !== ownerRef.current ? value : {
    ...value,
    groups: value.groups.some((item) => item.id === group.id) ? value.groups.map((item) => item.id === group.id ? { ...item, ...group } : item) : [...value.groups, group],
  }), []);
  const removeGroup = useCallback((id: string) => setState((value) => ({ ...value, groups: value.groups.filter((item) => item.id !== id) })), []);
  return { bots: current.bots, groups: current.groups, processVisible: current.processVisible, loaded: current.loaded, refresh, upsertBot, upsertGroup, removeGroup };
}
export type BotDirectory = ReturnType<typeof useBotDirectory>;

/** Bots and groups in one list, most recent activity first (Rakazo chat list). */
export function chatEntries(bots: Bot[], groups: BotGroup[]) {
  const entries = [
    ...bots.map((bot) => ({ kind: "bot" as const, id: bot.id, bot, at: bot.last_activity_at })),
    ...groups.map((group) => ({ kind: "group" as const, id: group.id, group, at: group.last_activity_at })),
  ];
  const stamp = (value?: string) => { const time = Date.parse(value ?? ""); return Number.isFinite(time) && time > 0 ? time : 0; };
  return entries.sort((a, b) => stamp(b.at) - stamp(a.at) || (a.kind === "bot" ? a.bot.name : a.group.name).localeCompare(b.kind === "bot" ? b.bot.name : b.group.name));
}
export type ChatEntry = ReturnType<typeof chatEntries>[number];
