import { memo, useEffect, useMemo, useState } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import { ChevronDown, ChevronRight, CornerDownRight, Users } from "lucide-react-native";
import type { Message, Snapshot } from "../../../../shared/contracts";
import { mentionSpans, parsePeerReply, splitHandoff, type HandoffExcerpt } from "../../../../shared/botMessages";
import { api } from "../../lib/api";
import { isLiveRunStatus } from "../../../../shared/conversation/events";
import { getLocale, t, useI18n } from "../../lib/i18n";
import { haptics } from "../../lib/haptics";
import { useReducedMotion } from "../../lib/reducedMotion";
import { uiFont, useTokens } from "../../ui/Primitives";
import { AppText } from "../../components/ScreenChrome";
import { ArtifactCards } from "../../components/Artifacts";
import { ArtifactMarkdown } from "../../components/ArtifactMarkdown";
import { brand } from "../../../brand.config";
import { BotAvatar } from "../BotAvatar";
import { botColors } from "../BotAvatar";
import { botAvatar } from "../../../../shared/botIdentity";
import { separatorTime } from "../format";
import { cardStyle, chipRadius, MetaLine, PillButton, Reveal } from "./chrome";
import { botIdentity, useBotChat, type BotChatPresentation } from "./context";
import type { CardBot } from "./WaitingCard";

const GROUP_CONTEXT = "\n\nGroup transcript excerpts (context): ";

/** The request text of a group turn delivered into a Bot's own chat, without the transcript context the server appends. */
export function groupPrompt(content: string) {
  const index = content.indexOf(GROUP_CONTEXT);
  return index === -1 ? content : content.slice(0, index);
}

function clock(value: string | undefined) {
  const time = Date.parse(value ?? "");
  if (!Number.isFinite(time)) return "";
  return new Intl.DateTimeFormat(getLocale(), { hour: "numeric", minute: "2-digit" }).format(new Date(time));
}

function statusWord(status: string) {
  switch (status) {
    case "completed": return t("status.completed");
    case "cancelled": return t("status.stopped");
    case "expired": return t("status.expired");
    case "failed": return t("status.failed");
    case "interrupted": return t("status.interrupted");
    default: return t("bot.peerStatusUnknown");
  }
}

export const DateSeparator = memo(function DateSeparator({ at }: { at: string }) {
  const theme = useTokens();
  const label = separatorTime(at);
  if (!label) return null;
  return (
    <View accessibilityRole="header" style={[styles.separator, { marginTop: theme.space["4"], marginBottom: theme.space["2"] }]}>
      <AppText size={theme.scaledType.xs} style={{ color: theme.colors.subtle, fontFamily: uiFont(theme), fontVariant: ["tabular-nums"] }}>{label}</AppText>
    </View>
  );
});

/** The right-aligned bubble for the reader's own text in Bot and group chats. */
export function UserBubbleFill({ message, presentation }: { message: Message; presentation: BotChatPresentation }) {
  const theme = useTokens();
  const tint = presentation.kind === "bot" && theme.flags.botTint && presentation.self
    ? botColors(theme, botAvatar(presentation.self).color) : null;
  const fill = tint?.bubble ?? theme.colors.userFill;
  const ink = tint?.onBubble ?? theme.colors.userInk;
  const text = message.origin === "handoff" ? splitHandoff(message.content).text : message.content;
  const spans = presentation.kind === "group" ? mentionSpans(text, presentation.mentionNames ?? []) : [];
  return (
    <View style={{
      backgroundColor: fill,
      borderRadius: theme.radius.bubble,
      paddingHorizontal: 14,
      paddingVertical: 10,
    }}>
      <AppText selectable size={theme.scaledType.prose} style={{ color: ink, fontFamily: theme.fonts.regular, lineHeight: Math.round(theme.scaledType.prose * theme.scaledType.proseLineHeight) }}>
        {spans.length ? spans.map((span, index) => span.mention
          ? <AppText key={index} size={theme.scaledType.prose} weight="semibold" style={{ color: ink, fontFamily: theme.fonts.semibold }}>{span.text}</AppText>
          : span.text) : text}
      </AppText>
    </View>
  );
}

/**
 * User-role rows whose origin is not the reader: who asked whom, never as the reader's own bubble.
 * Returns null for `human` and `handoff` turns, which the caller renders as bubbles.
 */
export const OriginRow = memo(function OriginRow({ message }: { message: Message }) {
  useI18n();
  const presentation = useBotChat();
  if (!presentation) return null;
  switch (message.origin) {
    case "peer": return <PeerAsked message={message} presentation={presentation} />;
    case "peer_reply": return <PeerReplied message={message} presentation={presentation} />;
    case "routine":
    case "legacy_schedule": return <RoutineMeta message={message} />;
    case "group": return <GroupMeta message={message} presentation={presentation} />;
    default: return null;
  }
});

/**
 * A background routine's result: an assistant row with no user turn. It is headed by the routine's
 * name and run time, without the prompt, which stays private to the routine.
 */
export function isRoutineResult(message: Message) {
  return message.role === "assistant" && message.origin === "routine" && Boolean(message.background);
}

export const RoutineResultMeta = memo(function RoutineResultMeta({ message }: { message: Message }) {
  useI18n();
  const presentation = useBotChat();
  if (!presentation) return null;
  return <RoutineMeta message={message} />;
});

export function isOriginRow(message: Message) {
  return message.role === "user" && (message.origin === "peer" || message.origin === "peer_reply" ||
    message.origin === "routine" || message.origin === "legacy_schedule" || message.origin === "group");
}

function OpenBot({ bot, presentation }: { bot: CardBot; presentation: BotChatPresentation }) {
  const known = presentation.bots.some((item) => item.id === bot.id);
  if (!known) return null;
  return <View style={styles.openRow}><PillButton tone="secondary" label={t("bot.open", { name: bot.name })} onPress={() => presentation.onOpenBot(bot.id)} /></View>;
}

/** Incoming request in the recipient's chat: "[avatar] {Sender} asked", 2-line preview, expandable (Rakazo 05c). */
function PeerAsked({ message, presentation }: { message: Message; presentation: BotChatPresentation }) {
  const theme = useTokens();
  const [open, setOpen] = useState(false);
  const sender = botIdentity(presentation, message.sender_id, t("bot.anotherBot"));
  const Chevron = open ? ChevronDown : ChevronRight;
  return (
    <View style={[styles.leftColumn, { marginTop: theme.space["3"], marginBottom: theme.space["2"] }]}>
      <View style={[cardStyle(theme), styles.receiptCard]}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("bot.asked", { name: sender.name })}
          accessibilityState={{ expanded: open }}
          onPress={() => { void haptics.select(); setOpen((current) => !current); }}
          style={({ pressed }) => [{ paddingHorizontal: 14, paddingTop: 10, paddingBottom: open ? 4 : 10, gap: 4, opacity: pressed ? 0.7 : 1 }]}
        >
          <View style={[styles.row, { gap: theme.space["2"] }]}>
            <BotAvatar bot={sender} size={20} page={theme.colors.bubbleInFill} />
            <AppText size={theme.scaledType.sm} weight="medium" numberOfLines={1}
              style={{ color: theme.colors.ink, fontFamily: uiFont(theme, "medium"), flexShrink: 1 }}>{t("bot.asked", { name: sender.name })}</AppText>
            <AppText size={theme.scaledType.xs} style={{ color: theme.colors.subtle, fontFamily: uiFont(theme) }}>{clock(message.created_at)}</AppText>
            <View style={{ flex: 1 }} />
            <Chevron size={15} strokeWidth={2} color={theme.colors.subtle} />
          </View>
          {!open ? (
            <AppText size={theme.scaledType.prose} numberOfLines={2} style={{ fontFamily: theme.fonts.regular, color: theme.colors.ink2, lineHeight: Math.round(theme.scaledType.prose * theme.scaledType.proseLineHeight) }}>
              {message.content}
            </AppText>
          ) : null}
        </Pressable>
        {open ? (
          <Reveal style={{ paddingHorizontal: 14, paddingBottom: 12, gap: theme.space["2"] }}>
            <ArtifactMarkdown content={message.content} files={message.attachments} />
            <ArtifactCards files={message.attachments} />
            <OpenBot bot={sender} presentation={presentation} />
          </Reveal>
        ) : null}
      </View>
    </View>
  );
}

/** Result back in the sender's chat: centered "[avatar] {Replier} replied · status ›", expands into a receipt card. */
function PeerReplied({ message, presentation }: { message: Message; presentation: BotChatPresentation }) {
  const theme = useTokens();
  const [open, setOpen] = useState(false);
  const replier = botIdentity(presentation, message.sender_id, t("bot.anotherBot"));
  const parsed = parsePeerReply(message.content);
  const status = statusWord(parsed?.status ?? "unknown");
  const body = parsed ? parsed.body : message.content;
  const label = t("bot.replied", { name: replier.name, status });
  return (
    <View style={[styles.centerColumn, { marginVertical: theme.space["2"] }]}>
      <MetaLine label={label} open={open} onToggle={() => setOpen((current) => !current)}
        leading={<BotAvatar bot={replier} size={20} />}>{label}</MetaLine>
      {open ? (
        <Reveal style={[cardStyle(theme), styles.receiptCard, { alignSelf: "center", padding: 14, gap: theme.space["2"], marginTop: 4 }]}>
          {body.trim() ? <ArtifactMarkdown content={body} files={message.attachments} />
            : <AppText muted size={theme.scaledType.sm}>{status}</AppText>}
          <ArtifactCards files={message.attachments} />
          <OpenBot bot={replier} presentation={presentation} />
        </Reveal>
      ) : null}
    </View>
  );
}

function RoutineMeta({ message }: { message: Message }) {
  const theme = useTokens();
  const [open, setOpen] = useState(false);
  // The name the routine had when this run was created, recorded on the run by the server.
  const name = message.origin_name;
  const time = clock(message.run_created_at ?? message.created_at);
  const label = name ? t("bot.routineMeta", { name, time }) : `${t("bot.routine")} · ${time}`;
  // Only an in-chat turn carries its prompt; a background result names the routine and time.
  const prompt = message.role === "user";
  return (
    <View style={[styles.centerColumn, { marginVertical: theme.space["2"] }]}>
      <MetaLine label={label} open={open} onToggle={prompt ? () => setOpen((current) => !current) : undefined}>{label}</MetaLine>
      {prompt && open ? (
        <Reveal style={[cardStyle(theme), styles.receiptCard, { alignSelf: "center", padding: 14 }]}>
          <AppText selectable size={theme.scaledType.prose} style={{ fontFamily: theme.fonts.regular, color: theme.colors.ink2, lineHeight: Math.round(theme.scaledType.prose * theme.scaledType.proseLineHeight) }}>{message.content}</AppText>
        </Reveal>
      ) : null}
    </View>
  );
}

function GroupMeta({ message, presentation }: { message: Message; presentation: BotChatPresentation }) {
  const theme = useTokens();
  const [open, setOpen] = useState(false);
  // The message does not name its group; only claim one when this Bot belongs to exactly one.
  const name = presentation.groupNames?.length === 1 ? presentation.groupNames[0] : "";
  const label = name ? t("bot.fromGroup", { name }) : t("bot.fromAGroup");
  return (
    <View style={[styles.centerColumn, { marginVertical: theme.space["2"] }]}>
      <MetaLine label={label} open={open} onToggle={() => setOpen((current) => !current)}
        leading={<Users size={14} strokeWidth={2} color={theme.colors.subtle} />}>{label}</MetaLine>
      {open ? (
        <Reveal style={[cardStyle(theme), styles.receiptCard, { alignSelf: "center", padding: 14 }]}>
          <AppText selectable size={theme.scaledType.prose} style={{ fontFamily: theme.fonts.regular, color: theme.colors.ink2, lineHeight: Math.round(theme.scaledType.prose * theme.scaledType.proseLineHeight) }}>{groupPrompt(message.content)}</AppText>
        </Reveal>
      ) : null}
    </View>
  );
}

const sessionTitles = new Map<string, string>();

/** Keeps the excerpt count visible next to a long source title. */
export function shortTitle(title: string, max = 22) {
  const chars = [...title.trim()];
  return chars.length > max ? `${chars.slice(0, max - 1).join("").trimEnd()}…` : chars.join("");
}

function useSessionTitle(id: string | undefined) {
  const [title, setTitle] = useState(() => (id ? sessionTitles.get(id) : undefined));
  useEffect(() => {
    if (!id || sessionTitles.has(id)) { setTitle(id ? sessionTitles.get(id) : undefined); return; }
    let alive = true;
    void api.session(id).then((session) => {
      if (sessionTitles.size > 64) sessionTitles.clear();
      sessionTitles.set(id, session.title);
      if (alive) setTitle(session.title);
    }).catch(() => undefined);
    return () => { alive = false; };
  }, [id]);
  return title;
}

/** Handoff context under the reader's bubble: `From "{title}" · 2 excerpts ›`, expanding to role-labelled quotes. */
export const HandoffContext = memo(function HandoffContext({ message }: { message: Message }) {
  useI18n();
  const theme = useTokens();
  const [open, setOpen] = useState(false);
  const { excerpts } = useMemo(() => splitHandoff(message.content), [message.content]);
  const title = useSessionTitle(message.origin === "handoff" ? message.origin_id : undefined);
  if (message.origin !== "handoff") return null;
  const source = title ? t("bot.fromSession", { title: shortTitle(title) }) : t("bot.fromChat");
  const label = excerpts.length ? `${source} · ${t("bot.excerptCount", { count: excerpts.length })}` : source;
  const Chevron = open ? ChevronDown : ChevronRight;
  return (
    <View style={{ alignItems: "flex-end", gap: theme.space["2"], marginTop: 6, maxWidth: "100%" }}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={label}
        accessibilityState={{ expanded: open, disabled: !excerpts.length }}
        disabled={!excerpts.length}
        onPress={() => { void haptics.select(); setOpen((current) => !current); }}
        style={({ pressed }) => [styles.chip, {
          borderRadius: chipRadius(theme), borderColor: theme.colors.line, gap: 6,
          backgroundColor: pressed ? theme.colors.hover : theme.colors.canvas,
        }]}
      >
        <CornerDownRight size={13} strokeWidth={2} color={theme.colors.muted} />
        <AppText size={theme.scaledType.xs} numberOfLines={1} style={{ color: theme.colors.muted, fontFamily: uiFont(theme), flexShrink: 1 }}>{label}</AppText>
        {excerpts.length ? <Chevron size={13} strokeWidth={2} color={theme.colors.subtle} /> : null}
      </Pressable>
      {open ? <ExcerptQuotes excerpts={excerpts} /> : null}
    </View>
  );
});

export function ExcerptQuotes({ excerpts, fill = false }: { excerpts: readonly HandoffExcerpt[]; /** Full width (sheets) instead of transcript width. */ fill?: boolean }) {
  const theme = useTokens();
  return (
    <Reveal style={[cardStyle(theme), styles.receiptCard, { padding: 14, gap: theme.space["3"], alignSelf: "stretch" }, fill && { maxWidth: "100%" }]}>
      {excerpts.map((excerpt, index) => (
        <View key={index} style={[styles.quote, { borderLeftColor: theme.colors.lineStrong, paddingLeft: theme.space["3"], gap: 2 }]}>
          <AppText size={theme.scaledType.xs} weight="medium" style={{ color: theme.colors.muted, fontFamily: uiFont(theme, "medium") }}>
            {excerpt.role === "user" ? t("bot.you") : excerpt.role === "assistant" ? brand.displayName : t("bot.anotherBot")}
          </AppText>
          <AppText selectable size={theme.scaledType.sm} style={{ color: theme.colors.ink2 }}>{excerpt.text}</AppText>
        </View>
      ))}
    </Reveal>
  );
}

type PeerSend = { stepId: string; botId: string; message: string; done: boolean };

/** `bot_message_send` steps of a loaded run: who this Bot messaged and what it sent. */
export function peerSends(snapshot: Snapshot | null | undefined): PeerSend[] {
  if (!snapshot) return [];
  const sends: PeerSend[] = [];
  for (const item of snapshot.items) {
    const step = item.kind === "tool" ? item.step : undefined;
    if (!step || step.name !== "bot_message_send") continue;
    const args = step.arguments ?? {};
    const botId = typeof args.bot_id === "string" ? args.bot_id : "";
    if (!botId || step.outcome === "failure" || step.status === "failed") continue;
    sends.push({ stepId: step.id, botId, message: typeof args.message === "string" ? args.message : "", done: step.status === "completed" });
  }
  return sends;
}

// Settled runs never change: each one's detail is read once per app session and shared by every row.
const settledSends = new Map<string, PeerSend[]>();
const sendsInflight = new Set<string>();
const sendsListeners = new Set<() => void>();

function useSettledSends(runId: string | undefined) {
  const [, setRevision] = useState(0);
  useEffect(() => {
    if (!runId) return;
    const listener = () => setRevision((value) => value + 1);
    sendsListeners.add(listener);
    if (!settledSends.has(runId) && !sendsInflight.has(runId)) {
      sendsInflight.add(runId);
      void api.run(runId).then((detail) => {
        if (!isLiveRunStatus(detail.status)) settledSends.set(runId, peerSends(detail));
      }).catch(() => undefined).finally(() => {
        // A missing detail shows no outgoing receipt; there is no placeholder while it loads.
        sendsInflight.delete(runId);
        sendsListeners.forEach((notify) => notify());
      });
    }
    return () => { sendsListeners.delete(listener); };
  }, [runId]);
  return runId ? settledSends.get(runId) ?? [] : [];
}

/**
 * "Messaged [avatar] {Recipient} ›" under the sending run, or "Waiting for [avatar] {Recipient}" with
 * dots while no correlated peer_reply has arrived. Live runs read the snapshot; settled runs their detail.
 */
export const OutgoingPeerLines = memo(function OutgoingPeerLines({ snapshot, settledRunId, replied }: {
  snapshot: Snapshot | null | undefined;
  /** A finished run with process whose detail is not loaded: its sends are read once in the background. */
  settledRunId?: string;
  /** A `peer_reply` for this run is already in the transcript. */
  replied: boolean;
}) {
  useI18n();
  const presentation = useBotChat();
  const settled = useSettledSends(presentation && !snapshot ? settledRunId : undefined);
  const sends = snapshot ? peerSends(snapshot) : settled;
  if (!presentation || !sends.length) return null;
  return <>{sends.map((send) => <OutgoingLine key={send.stepId} send={send} replied={replied} presentation={presentation} />)}</>;
});

function OutgoingLine({ send, replied, presentation }: { send: PeerSend; replied: boolean; presentation: BotChatPresentation }) {
  const theme = useTokens();
  const reduced = useReducedMotion();
  const [open, setOpen] = useState(false);
  const recipient = botIdentity(presentation, send.botId, t("bot.anotherBot"));
  const waiting = send.done && !replied;
  const label = waiting ? t("bot.waitingFor", { name: recipient.name }) : t("bot.messaged", { name: recipient.name });
  return (
    <View style={[styles.centerColumn, { marginVertical: theme.space["1"] }]}>
      <MetaLine label={label} open={open} onToggle={send.message ? () => setOpen((current) => !current) : undefined}
        loading={waiting && !reduced}
        leading={<BotAvatar bot={recipient} size={20} busy={waiting} life={waiting ? "live" : "static"} />}>{label}</MetaLine>
      {open ? (
        <Reveal style={[cardStyle(theme), styles.receiptCard, { alignSelf: "center", padding: 14, gap: theme.space["2"] }]}>
          <AppText size={theme.scaledType.xs} style={{ color: theme.colors.muted, fontFamily: uiFont(theme) }}>{t("bot.sentText")}</AppText>
          <AppText selectable size={theme.scaledType.prose} style={{ fontFamily: theme.fonts.regular, color: theme.colors.ink2, lineHeight: Math.round(theme.scaledType.prose * theme.scaledType.proseLineHeight) }}>{send.message}</AppText>
          <OpenBot bot={recipient} presentation={presentation} />
        </Reveal>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  separator: { alignItems: "center" },
  row: { flexDirection: "row", alignItems: "center" },
  leftColumn: { width: "100%", maxWidth: 780, alignSelf: "center", alignItems: "flex-start" },
  centerColumn: { width: "100%", maxWidth: 780, alignSelf: "center", alignItems: "center" },
  receiptCard: { maxWidth: "82%", minWidth: 220, overflow: "hidden" },
  openRow: { flexDirection: "row", marginTop: 4 },
  chip: { flexDirection: "row", alignItems: "center", minHeight: 30, paddingHorizontal: 10, borderWidth: StyleSheet.hairlineWidth, maxWidth: "100%" },
  quote: { borderLeftWidth: 2 },
});
