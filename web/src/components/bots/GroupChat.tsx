import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { ContextMenu } from "@base-ui/react/context-menu";
import { ArrowDown, Copy, ListTree, PanelRight, Reply, X } from "lucide-react";
import type { Bot, BotGroup, BotGroupMessage, Model, RunDecision } from "../../../../shared/contracts";
import { chronologicalGroupEntries } from "../../../../shared/botMessages";
import { needsDateSeparator } from "../../../../shared/conversation/messageTime";
import { mergeDecisions } from "../../../../shared/botDecisions";
import { botAvatar } from "../../../../shared/botIdentity";
import { api, botsApi, isActiveStatus } from "../../lib/api";
import { t, useI18n } from "../../lib/i18n";
import { statusLabel } from "../../lib/router";
import { MobileMenuButton } from "../Sidebar";
import { Composer } from "../Composer";
import { UserMessage } from "../UserMessage";
import { MarkdownMessage } from "../MarkdownMessage";
import { FileCards } from "../FileCards";
import { SettledDecision, WaitingInputCard } from "../WaitingInputCard";
import { HistoryProcess } from "../HistoryProcess";
import { settledDetail, useSettledDetails } from "../../lib/botSends";
import { isLiveRunStatus } from "../../../../shared/conversation/events";
import { BotAvatar, GroupAvatar } from "./BotAvatar";
import { ChatPill } from "./ChatPill";
import { DateSeparator, Sentence } from "./Receipts";
import { GroupPanel } from "./GroupPanel";
import type { PanelMode } from "./BotPanel";
import { groupMembers } from "./SidebarBots";
import "../thread.css";
import "./receipts.css";
import "./bots.css";

type Run = { kind: "user"; item: BotGroupMessage } | { kind: "bot"; bot?: Bot; items: BotGroupMessage[] };

/** Bot names take the body colour in Quiet and ink in Mono (the same switch that tints user bubbles). */
export function nameColor(bot: { id: string; avatar?: string | null }): CSSProperties {
  const { color } = botAvatar(bot);
  return { "--bot-bubble": color === "white" ? "var(--bot-white-bubble)" : `var(--bot-${color})` } as CSSProperties;
}

function runsOf(messages: BotGroupMessage[], bots: Bot[]) {
  const runs: Run[] = [];
  for (const item of chronologicalGroupEntries(messages)) {
    if (!item.bot_id) { runs.push({ kind: "user", item }); continue; }
    const last = runs.at(-1);
    if (last?.kind === "bot" && last.items[0].bot_id === item.bot_id && !needsDateSeparator(last.items.at(-1)!.created_at, item.created_at)) last.items.push(item);
    else runs.push({ kind: "bot", bot: bots.find((bot) => bot.id === item.bot_id), items: [item] });
  }
  return runs;
}

function BotEntry({ item, bot, onReply, fresh, processVisible, processOpen, onProcessOpen }: {
  item: BotGroupMessage;
  bot?: Bot;
  onReply: () => void;
  fresh: boolean;
  /** The administrator's Bot process policy; off shows replies, waits, files and receipts only. */
  processVisible: boolean;
  processOpen: boolean;
  onProcessOpen: (open: boolean) => void;
}) {
  useI18n();
  const active = isActiveStatus(item.status) && item.status !== "waiting_user";
  const copy = () => { void navigator.clipboard?.writeText(item.body).catch(() => undefined); };
  const bubble = (text: string) => <div className="bubble-in"><MarkdownMessage message={{ id: item.id, role: "assistant", content: text, created_at: item.created_at, attachments: item.attachments }} /></div>;
  const typing = <div className="bubble-in gc-typing" role="status" aria-label={t("bot.working")}><i /><i /><i /></div>;
  // With the policy on, a reply reads its run's recorded process exactly as a direct Bot chat does.
  const process = processVisible && item.run_id ? <HistoryProcess runId={item.run_id} stepCount={item.step_count ?? 0}
    hasReasoning={item.has_reasoning} hasProcess={item.has_process || active} status={item.status} output={item.body}
    snapshot={settledDetail(item.run_id)} decisions={item.decisions}
    hasArtifacts={Boolean(item.attachments?.length)} createdAt={item.created_at} expanded={processOpen} onExpandedChange={onProcessOpen}
    renderBody={(text) => bubble(text)} /> : null;
  return <div className={`gc-entry${fresh ? " gc-new" : ""}`}>
    <ContextMenu.Root>
      <ContextMenu.Trigger className="gc-bubble-row">
        {process ? <div className="gc-process">{process}{active && !item.body.trim() ? typing : null}</div>
          : item.body.trim() ? bubble(item.body)
          : active ? typing
          : item.status && item.status !== "completed" ? <div className="gc-state" data-status={item.status}>{statusLabel(item.status)}</div> : null}
        {item.run_id && <button type="button" className="icon-btn sm gc-reply" onClick={onReply} aria-label={t("bot.groupReply", { name: bot?.name ?? item.bot_name ?? "" })}
          title={t("bot.reply")}><Reply className="ic" /></button>}
      </ContextMenu.Trigger>
      <ContextMenu.Portal>
        <ContextMenu.Positioner className="pop-positioner" sideOffset={6} collisionPadding={8}>
          <ContextMenu.Popup className="pop"><div className="menu">
            {item.run_id && <ContextMenu.Item className="menu-item" onClick={onReply}><Reply className="ic" />{t("bot.reply")}</ContextMenu.Item>}
            {process && <ContextMenu.Item className="menu-item" onClick={() => onProcessOpen(!processOpen)}><ListTree className="ic" />{t(processOpen ? "bot.hideProcess" : "bot.showProcess")}</ContextMenu.Item>}
            {item.body && <ContextMenu.Item className="menu-item" onClick={copy}><Copy className="ic" />{t("common.copy")}</ContextMenu.Item>}
          </div></ContextMenu.Popup>
        </ContextMenu.Positioner>
      </ContextMenu.Portal>
    </ContextMenu.Root>
    <FileCards files={item.attachments} />
  </div>;
}

export default function GroupChat({ group, bots, panelMode, panelOpen, onPanel, onMenu, onSaved, onDeleted, onOpenBot, models, processVisible }: {
  group: BotGroup;
  bots: Bot[];
  panelMode: PanelMode;
  panelOpen: boolean;
  onPanel: (open: boolean) => void;
  onMenu: () => void;
  onSaved: (group: BotGroup) => void;
  onDeleted: () => void;
  onOpenBot: (id: string) => void;
  models: Model[];
  processVisible: boolean;
}) {
  useI18n();
  const [messages, setMessages] = useState<BotGroupMessage[] | null>(null);
  const [reply, setReply] = useState<BotGroupMessage | null>(null);
  // Answers sent here until the next poll returns the server's record of them.
  const [decisions, setDecisions] = useState<Record<string, RunDecision[]>>({});
  const [processOpen, setProcessOpen] = useState<Record<string, boolean>>({});
  const [error, setError] = useState("");
  const [showJump, setShowJump] = useState(false);
  const scroll = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const known = useRef<Set<string> | null>(null);
  const members = useMemo(() => groupMembers(group, bots), [group, bots]);
  const id = group.id;
  const load = useCallback(async (signal?: AbortSignal) => {
    const items = await botsApi.groupMessages(id, signal);
    if (!signal?.aborted) setMessages(items);
  }, [id]);
  const active = messages?.some((item) => isActiveStatus(item.status)) ?? false;
  useEffect(() => {
    const request = new AbortController();
    known.current = null;
    setMessages(null);
    setReply(null);
    stick.current = true;
    void load(request.signal).catch((reason) => { if (!request.signal.aborted) setError(reason instanceof Error ? reason.message : t("error.load")); });
    return () => request.abort();
  }, [load]);
  useEffect(() => {
    const request = new AbortController();
    const timer = window.setInterval(() => {
      if (document.visibilityState !== "hidden") void load(request.signal).catch(() => undefined);
    }, active ? 2000 : 8000);
    return () => { request.abort(); window.clearInterval(timer); };
  }, [load, active]);
  useLayoutEffect(() => {
    if (stick.current && scroll.current) scroll.current.scrollTop = scroll.current.scrollHeight;
  }, [messages]);
  useEffect(() => {
    if (messages && !known.current) known.current = new Set(messages.map((item) => item.id));
  }, [messages]);
  const send = useCallback(async (text: string) => {
    setError("");
    try {
      await botsApi.sendGroup(id, text, reply?.run_id);
      setReply(null);
      stick.current = true;
      await load();
      return true;
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : t("error.send"));
      return false;
    }
  }, [id, reply, load]);
  const resume = useCallback(async (run: string, answer: string, checkpointId?: string) => {
    await api.resumeRun(run, answer, checkpointId);
    await load();
  }, [load]);
  const names = useMemo(() => members.map((bot) => bot.name), [members]);
  const runs = useMemo(() => runsOf(messages ?? [], bots), [messages, bots]);
  // With the process shown, a settled reply reads its run detail so its folded process sits above
  // the bubble, as in a direct Bot chat.
  const detailIds = useMemo(() => processVisible ? (messages ?? []).filter((item) => item.run_id && item.status && !isLiveRunStatus(item.status)
    && ((item.step_count ?? 0) > 0 || item.has_process)).slice(-40).map((item) => item.run_id!) : [], [messages, processVisible]);
  useSettledDetails(detailIds);
  const replyBot = reply ? bots.find((bot) => bot.id === reply.bot_id) : undefined;
  const empty = messages !== null && messages.length === 0;
  const isNew = (item: BotGroupMessage) => Boolean(known.current && !known.current.has(item.id));
  let previous: string | undefined;
  return <main className="app-main" data-panel={panelOpen ? panelMode : undefined}>
    <div className="chat-col">
      <header className="topbar">
        <MobileMenuButton onClick={onMenu} />
        <ChatPill onClick={() => onPanel(!panelOpen)} expanded={panelOpen} label={t("bot.groupMembersTitle", { name: group.name })}
          avatar={<GroupAvatar members={members} size={22} />} name={group.name} sub={t("bot.groupBots", { count: members.length })} />
        <span className="grow" />
        {active && <span className="top-status" role="status"><span className="s-wave" aria-hidden="true"><i /><i /><i /></span>{t("bot.working")}</span>}
        <button type="button" className="icon-btn" aria-pressed={panelOpen} aria-label={t("bot.groupMembersTitle", { name: group.name })} title={t("bot.members")}
          onClick={() => onPanel(!panelOpen)}><PanelRight className="ic" /></button>
      </header>
      <section className="view-chat" data-empty={empty}>
        {messages === null ? <div className="chat-loading" role="status" aria-label={t("status.loading")}>
          <div className="chat-skel" aria-hidden="true"><span className="skel block chat-skel-user" /><span className="skel line" style={{ width: "62%" }} /><span className="skel line" style={{ width: "48%" }} /></div>
        </div> : <div className="messages-region">
          <div className="scroller" ref={scroll} role="region" aria-label={t("message.listLabel")} tabIndex={0} onScroll={(event) => {
            const node = event.currentTarget;
            stick.current = node.scrollHeight - node.scrollTop - node.clientHeight < 96;
            setShowJump(!stick.current);
          }}>
            <div className="thread" data-bubbles="true">
              {runs.map((run) => {
                const first = run.kind === "user" ? run.item : run.items[0];
                const separator = needsDateSeparator(previous, first.created_at);
                previous = (run.kind === "user" ? run.item : run.items.at(-1)!).created_at;
                if (run.kind === "user") return <section className={`turn gc-turn${isNew(run.item) ? " gc-new" : ""}`} key={run.item.id}>
                  {separator && <DateSeparator iso={run.item.created_at} />}
                  <UserMessage message={{ id: run.item.id, role: "user", content: run.item.body, created_at: run.item.created_at }} mentions={names} />
                </section>;
                const bot = run.bot;
                return <section className="turn gc-turn gc-bot" key={first.id}>
                  {separator && <DateSeparator iso={first.created_at} />}
                  <div className="gc-run">
                    <div className="gc-avatar">{bot ? <BotAvatar bot={bot} size={24} busy={run.items.some((item) => isActiveStatus(item.status))} /> : null}</div>
                    <div className="gc-col">
                      <button type="button" className="gc-name" data-bot-chat style={bot ? nameColor(bot) : undefined} onClick={() => bot && onOpenBot(bot.id)} disabled={!bot}>
                        {bot?.name ?? first.bot_name}
                      </button>
                      {run.items.map((item) => <div key={item.id}>
                        {/* Each decision came before the reply it unblocked. */}
                        {mergeDecisions(item.decisions, item.run_id ? decisions[item.run_id] : undefined).map((decision, index) =>
                          <SettledDecision key={decision.id ?? index} decision={decision} />)}
                        <BotEntry item={item} bot={bot} fresh={isNew(item)} onReply={() => setReply(item)} processVisible={processVisible}
                          processOpen={Boolean(item.run_id && processOpen[item.run_id])}
                          onProcessOpen={(open) => item.run_id && setProcessOpen((current) => ({ ...current, [item.run_id!]: open }))} />
                        {item.run_id && item.waiting_input && item.status === "waiting_user" && <WaitingInputCard key={item.waiting_input.id ?? item.run_id}
                          waiting={item.waiting_input} runId={item.run_id} onResume={resume} bot={bot}
                          onSettled={(run, decision) => setDecisions((current) => ({ ...current, [run]: [...(current[run] ?? []), decision] }))} />}
                      </div>)}
                    </div>
                  </div>
                </section>;
              })}
            </div>
          </div>
          {showJump && <button className="icon-btn jump-latest" aria-label={t("message.latest")} onClick={() => {
            stick.current = true;
            scroll.current?.scrollTo({ top: scroll.current.scrollHeight, behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
          }}><ArrowDown className="ic" /></button>}
        </div>}
        {empty && <div className="bot-hero">
          <GroupAvatar members={members} size={72} />
          <h2>{group.name}</h2>
          <p>{members.map((bot) => bot.name).join(", ")}</p>
          <small>{t("bot.groupEmpty")}</small>
        </div>}
        {error && <div className="inline-error" role="alert"><span>{error}</span>
          <button className="icon-button" onClick={() => setError("")} aria-label={t("common.close")}><X size={16} /></button></div>}
        <div className="composer-wrap"><div className="composer-in">
          <Composer key={`group-${id}`} variant="group" draftKey={`assistant.draft.v2.group.${id}`} placeholder={t("bot.message", { name: group.name })}
            mentions={{ bots: members }} accessory={reply ? <div className="composer-chips"><span className="composer-chip">
              <Reply className="ic" />
              <span className="composer-chip-main"><Sentence text="bot.replyingTo" bot={replyBot} fallback={reply.bot_name} /></span>
              <button type="button" className="icon-btn sm" onClick={() => setReply(null)} aria-label={t("bot.cancelReply")}><X className="ic" /></button>
            </span></div> : undefined}
            onSubmit={(content) => send(content)} onStop={() => undefined} onError={setError}
            computerEnabled={false} memoryEnabled={false} globalMemoryEnabled={false}
            busy={false} unavailable={messages === null} stopping={false}
            models={models} modelId="" effort="" onModel={() => undefined} onEffort={() => undefined} />
        </div></div>
      </section>
    </div>
    {panelOpen && <GroupPanel group={group} bots={bots} mode={panelMode} onClose={() => onPanel(false)} onSaved={onSaved} onDeleted={onDeleted} onOpenBot={onOpenBot} />}
  </main>;
}
