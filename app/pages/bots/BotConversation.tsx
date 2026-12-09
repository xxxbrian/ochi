import {
  List,
  Scroll,
  Text,
  View,
  cleanup,
  computed,
  effect,
  keymap,
  platform,
  signal,
  token,
  untracked,
  windowSize,
  type InputRef,
  type JSX,
  type ListRef,
} from "nsh";
import { Button as BaseButton, Input as BaseInput, MenuButton, type MenuButtonItem } from "nsh/base";
import { t } from "nsh/i18n";
import { Share } from "nsh-extra";
import { ConversationEngine, OchiInfo } from "ochi/core";
import { needsDateSeparator } from "../../../shared/conversation/messageTime";
import { isNativeMobile, sendKey } from "../../lib/displayPreferences";
import {
  activeLocale,
  activeLook,
  botProcessVisible,
  lookMetrics,
  realtimeConnected,
  serverOrigin,
  sessionUser,
  speechCapabilities,
  transport,
} from "../../lib/state";
import { createSpeechPlaybackController } from "../../lib/speechPlayback";
import { nativeHairline } from "../../shell/NativeSidebarChrome";
import { legacyPalette } from "../../theme/looks";
import { ComposerDock, nativeComposerMaterial, transcriptBottomInset } from "../../ui/ComposerDock";
import { ComposerPlaceholder, drawsComposerPlaceholder } from "../../ui/ComposerPlaceholder";
import { ConversationDate } from "../../ui/ConversationDate";
import {
  Badge,
  BotAvatar,
  Button,
  Card,
  DecisionReceipt,
  Icon,
  IconButton,
  LoadingDots,
  MarkdownView,
  OchiContextMenu,
  OchiMenu,
  PhotoGrid,
  ProcessTimeline,
  SkeletonRow,
  StatusPill,
  WaitingCard,
  toast,
  type HeaderModel,
  type OchiMenuEntry,
  type WaitingCardView,
} from "../../ui";
import type { BotHandoffDraft, SidebarBotEntry } from "../routeTypes";
import { byteToUtf16, deviceTimeZone, enc, resolveAvatar, utf16ToByte, waitResponseBody } from "./api";
import { createAttachments, createDraftStore, randomClientId } from "../conversation/composer";
import { copyMessage, createMediaViewers, resolveArtifactUrl, toDocArtifacts, toMediaPhotos } from "../conversation/media";
import { createConversationSession } from "../conversation/session";
import type { ArtifactViewDto, MessageViewDto } from "../SessionChatTypes";
import { botBodyColor, botEyeColor, formatDateTime, runStatusLabel, watchRequest } from "./kit";
import { logFailure } from "../../lib/log";

interface MentionQueryDto {
  start_byte: number;
  end_byte: number;
  query: string;
}

interface MentionCandidateDto {
  id: string;
  name: string;
  description?: string | null;
}

interface MentionSpanDto {
  text: string;
  mention?: string;
}

interface HandoffSplitDto {
  body: string;
  excerpts: { role: string; text: string }[];
}

interface PeerReplyDto {
  request_run_id: string;
  status: string;
  body: string;
}

// ── Public props ─────────────────────────────────────────────────────────────

export interface ConversationMember {
  id: string;
  name: string;
  avatar?: string | null;
  description?: string | null;
}

export type ConversationMood = "idle" | "running" | "waiting";

export interface BotConversationProps {
  kind: "bot_direct" | "bot_group";
  /** Persisted thread id; `null` while it resolves. */
  threadId: string | null;
  /** The Bot of a direct chat, or the members of a group. */
  members: readonly ConversationMember[];
  /** Every known Bot, used to name peer senders. */
  directory: readonly SidebarBotEntry[];
  placeholder: string;
  composerLabel: string;
  /** Shown while the conversation has no messages. */
  empty: JSX.Element;
  /** Archived Bots keep their history but cannot receive messages. */
  readOnly?: boolean;
  /** Editable draft carried from an ordinary Session (direct chats). */
  handoff?: BotHandoffDraft | null;
  onHandoffChange?: (next: BotHandoffDraft | null) => void;
  onEditHandoff?: () => void;
  onActivity?: (mood: ConversationMood, lastRunCompleted: boolean) => void;
  /** Opens the direct chat for a sender named in a group transcript. */
  onOpenBot?: (botId: string) => void;
  onRefreshThreads: () => void;
  onRefreshSidebarData: () => void;
}

// ── Pure helpers ─────────────────────────────────────────────────────────────

function roleLabel(role: string): string {
  if (role === "user") return t("chat.export.you");
  if (role === "assistant") return t("chat.export.assistant");
  return t("bots.excerptOther");
}

function sameSenderRun(before?: MessageViewDto, after?: MessageViewDto): boolean {
  return Boolean(before && after && before.role === "assistant" && after.role === "assistant" &&
    before.sender_assistant_id && before.sender_assistant_id === after.sender_assistant_id &&
    !needsDateSeparator(before.created_at, after.created_at));
}

// ── Component ────────────────────────────────────────────────────────────────

/**
 * Transcript, waiting cards and composer shared by direct Bot chats and Bot groups.
 *
 * Processing steps and reasoning render only while the administrator's `botProcessVisible` is on.
 * Otherwise a reply shows its bubble, a one-line status, files, cards, receipts and errors.
 */
export function BotConversation(props: BotConversationProps) {
  const engine = new ConversationEngine(serverOrigin(), sessionUser()?.id ?? null, activeLocale());
  engine.setEnabled(true);
  const isGroup = () => props.kind === "bot_group";

  const session = createConversationSession(engine, {
    onRunSnapshot: (runId, action) => {
      if (action === "terminal") props.onRefreshSidebarData();
      else if (action === "updated") session.followRun(runId);
    },
  });
  const { vm, runDetails, messages: displayedMessages } = session;
  const drafts = createDraftStore();
  const draft = drafts.text;
  const caret = signal(0);
  const focused = signal(false);
  const scrolledAway = signal(false);
  const dragging = signal(false);
  const mentionIndex = signal(0);
  const dismissedMention = signal<string | null>(null);
  const expandedProcess = signal<ReadonlySet<string>>(new Set());
  const files = createAttachments(
    () => drafts.key,
    (message) => toast({ title: message, tone: "danger" }),
  );
  const waitingSubmittingId = signal<string | null>(null);
  const replyTarget = signal<ConversationMember | null>(null);
  const showContext = signal(false);
  const handoffFileNames = signal<Record<string, string>>({});

  const viewers = createMediaViewers();
  const readAloud = createSpeechPlaybackController({
    onToast: (opts) => toast(opts),
  });
  const speakingMessageId = readAloud.speakingMessageId;

  const stopReadAloud = () => {
    readAloud.stop();
  };

  let listRef: ListRef | undefined;
  let inputRef: InputRef | undefined;

  const processOn = (msg: MessageViewDto): boolean => botProcessVisible() && msg.show_process;

  effect(() => {
    engine.setLocale(activeLocale());
    engine.setBotProcessVisible(botProcessVisible());
    session.sync();
  });

  // Realtime frames flow straight into the Rust engine; a terminal run refreshes the thread.
  effect(() =>
    session.bindRealtime(() => {
      props.onRefreshThreads();
      props.onRefreshSidebarData();
    }),
  );

  // React to the resolved thread id.
  effect(() => {
    const tid = props.threadId;
    const kind = props.kind;
    const origin = serverOrigin();
    const uid = sessionUser()?.id ?? null;

    untracked(() => {
      drafts.open(tid && uid ? `ochi.bot-draft.v1.${enc(origin)}.${uid}.${tid}` : "", props.handoff?.prompt);
      caret.set(0);
      scrolledAway.set(false);
      files.clear();
      stopReadAloud();
      session.sentBridge.set(null);
      runDetails.reset();
      expandedProcess.set(new Set());
      replyTarget.set(null);
      session.unfollowRuns();
      if (tid) {
        if (engine.selectThread(origin, uid, tid)) session.sync();
        session.followThread(tid);
        void session.refresh(tid, true);
      } else {
        session.followThread(null);
        engine.selectDraft(origin, uid, `draft:${kind}`);
        session.sync();
      }
    });
  });

  cleanup(() => {
    drafts.flush();
    files.clear();
    stopReadAloud();
    session.dispose();
  });

  // A new handoff opens the Bot composer with its editable prompt; trimming its context keeps the text.
  let handoffKey: string | null = null;
  effect(() => {
    const handoff = props.handoff;
    const key = handoff ? `${handoff.sourceThreadId}|${handoff.prompt}` : null;
    untracked(() => {
      if (handoff && key !== handoffKey) {
        drafts.update(handoff.prompt);
        showContext.set(false);
      }
      handoffKey = key;
    });
  });

  // File names of a handoff come from its source conversation.
  watchRequest(
    () => (props.handoff && props.handoff.attachmentIds.length > 0 ? props.handoff.sourceThreadId : null),
    async (sourceThreadId, abort) => {
      if (!sourceThreadId) return;
      try {
        const page = await transport.get<{ items: { attachments?: { id: string; name: string }[] }[] }>(
          `/api/v1/threads/${enc(sourceThreadId)}/messages?limit=200`,
          abort,
        );
        const names: Record<string, string> = {};
        for (const message of page.items) {
          for (const file of message.attachments ?? []) names[file.id] = file.name;
        }
        handoffFileNames.set(names);
      } catch (error) {
        // Names stay unresolved; the count is still shown.
        if (!abort.aborted) logFailure("Loading handoff file names")(error);
      }
    },
  );

  // ── Activity ───────────────────────────────────────────────────────────────

  const liveRunIds = computed<string[]>(() =>
    vm()
      .messages.filter(
        (m) =>
          m.is_live &&
          m.run_id &&
          (m.run_status === "running" || m.run_status === "queued" || m.run_status === "cancelling"),
      )
      .map((m) => m.run_id as string),
  );

  const orphanWaiting = computed(() =>
    (vm().bot_runs ?? []).filter(
      (run) =>
        run.waiting_prompt &&
        !vm().messages.some((m) => m.run_id === run.run_id && m.waiting_card),
    ),
  );

  const mood = computed<ConversationMood>(() => {
    const model = vm();
    if (model.messages.some((m) => m.waiting_card) || orphanWaiting().length > 0) return "waiting";
    if (liveRunIds().length > 0) return "running";
    return "idle";
  });

  /** The newest reply's run ended normally; the header then reads "Completed". */
  const lastRunCompleted = computed(() => {
    const last = [...vm().messages].reverse().find((m) => m.role === "assistant");
    return last?.run_status === "completed";
  });

  effect(() => {
    props.onActivity?.(mood(), lastRunCompleted());
  });

  // ── Mentions and replies (groups) ──────────────────────────────────────────

  /** Where the caret sits after an edit turned `prev` into `next`, so the `@` query follows typing even before the platform reports the selection. */
  const editEnd = (prev: string, next: string): number => {
    let head = 0;
    const max = Math.min(prev.length, next.length);
    while (head < max && prev[head] === next[head]) head++;
    let tail = 0;
    while (tail < max - head && prev[prev.length - 1 - tail] === next[next.length - 1 - tail]) tail++;
    return next.length - tail;
  };

  /** Model, thinking level and run time under a finished reply, as ordinary chats show them. */
  const replyMeta = (message: MessageViewDto): string => {
    const parts: string[] = [];
    if (message.model_name) parts.push(message.model_name);
    if (message.effort) parts.push(OchiInfo.effortLabel(message.effort, activeLocale()) || message.effort);
    const duration = message.process_header?.duration || message.run_duration;
    if (duration) parts.push(duration);
    return parts.join(" · ");
  };

  const mentionState = computed<{ query: MentionQueryDto; options: MentionCandidateDto[] } | null>(() => {
    if (!isGroup() || props.readOnly) return null;
    const text = draft();
    if (dismissedMention() === text) return null;
    const query = JSON.parse(OchiInfo.mentionQuery(text, utf16ToByte(text, caret()))) as MentionQueryDto | null;
    if (!query) return null;
    const candidates: MentionCandidateDto[] = props.members.map((member) => ({
      id: member.id,
      name: member.name,
      description: member.description ?? null,
    }));
    const options = JSON.parse(
      OchiInfo.filterMentions(JSON.stringify(candidates), query.query, t("groups.everyone")),
    ) as MentionCandidateDto[];
    return options.length > 0 ? { query, options } : null;
  });

  const pickMention = (candidate: MentionCandidateDto) => {
    const state = mentionState();
    if (!state) return;
    const applied = JSON.parse(OchiInfo.applyMention(draft(), JSON.stringify(state.query), candidate.name)) as {
      text: string;
      caret_byte: number;
    };
    drafts.update(applied.text);
    const index = byteToUtf16(applied.text, applied.caret_byte);
    caret.set(index);
    inputRef?.focus();
    setTimeout(() => inputRef?.setSelection(index), 0);
  };

  effect(() => {
    void mentionState();
    mentionIndex.set(0);
  });

  const memberOf = (id?: string | null): ConversationMember | undefined => {
    if (!id) return undefined;
    const member = props.members.find((m) => m.id === id);
    if (member) return member;
    const known = props.directory.find((entry) => entry.kind === "bot" && entry.id === id);
    return known ? { id: known.id, name: known.name, avatar: known.avatar } : undefined;
  };

  // ── Sending, stopping and answering waits ──────────────────────────────────

  const handleSend = async () => {
    const threadId = engine.threadId;
    if (!threadId || props.readOnly) return;
    const owner = drafts.key;
    if (files.items().some((a) => a.status === "uploading")) {
      toast({ title: t("composer.uploading") });
      return;
    }

    const handoff = props.handoff ?? null;
    const originalDraft = draft();
    const ready = files.items().filter((a) => a.status === "ready" && a.artifact);
    const typed = originalDraft.trim();
    if (!typed && ready.length === 0 && (handoff?.attachmentIds.length ?? 0) === 0) return;
    const reply = isGroup() ? replyTarget() : null;
    const runPath = `/api/v1/threads/${enc(threadId)}/runs`;
    const path = reply ? `${runPath}?reply_to_assistant_id=${enc(reply.id)}` : runPath;

    const clientId = randomClientId("msg");
    const attachmentDtos = ready.map((a) => a.artifact as ArtifactViewDto);
    const sendGuard = engine.beginSend(
      clientId,
      typed,
      attachmentDtos.length > 0 ? JSON.stringify(attachmentDtos) : null,
    );
    if (!sendGuard) return;

    const sentRevision = drafts.blank();
    files.items.update((current) => current.filter((attachment) => !ready.includes(attachment)));
    replyTarget.set(null);
    session.sync();
    const optimisticUserMsg = session.optimisticMessage();

    try {
      const { text: respRaw } = await transport.requestRaw("POST", path, {
        body: {
          message: typed,
          attachment_ids: [...attachmentDtos.map((a) => a.id), ...(handoff?.attachmentIds ?? [])],
          timezone: deviceTimeZone(),
          handoff_source_thread_id: handoff?.sourceThreadId,
          handoff_source_message_ids: handoff ? handoff.sourceMessageIds : undefined,
        },
      });
      if (session.disposed || drafts.key !== owner || engine.threadId !== threadId) return;
      const parsed = JSON.parse(respRaw) as { run?: { run_id: string }; runs?: { run_id: string }[] };
      const runs = parsed.runs ?? (parsed.run ? [parsed.run] : []);
      const first = runs[0];
      if (first) {
        engine.finishSend(sendGuard, clientId, JSON.stringify(first), null, null);
        if (optimisticUserMsg) session.bridgeSent(threadId, first.run_id, clientId, optimisticUserMsg);
        for (const run of runs) session.followRun(run.run_id);
      } else {
        engine.finishCommand(sendGuard);
      }
      session.sync();
      if (sentRevision === drafts.revision) drafts.save("");
      if (handoff) props.onHandoffChange?.(null);
      listRef?.scrollToEnd({ animated: true });
      props.onRefreshThreads();
      props.onRefreshSidebarData();
      if (isGroup()) void session.refresh(threadId, true);
    } catch (err) {
      if (session.disposed || drafts.key !== owner || engine.threadId !== threadId) return;
      const msg = err instanceof Error ? err.message : t("error.send");
      engine.failSend(sendGuard, clientId, msg);
      if (sentRevision === drafts.revision) drafts.update(originalDraft);
      files.items.update((current) => [...ready, ...current]);
      if (reply && !replyTarget()) replyTarget.set(reply);
      session.sync();
      toast({ title: msg, tone: "danger" });
    }
  };

  const handleStopRuns = async () => {
    for (const runId of liveRunIds()) {
      await session.command(
        () => transport.requestRaw("POST", `/api/v1/runs/${enc(runId)}/cancel`),
        (guard, text) => engine.finishRunCommand(guard, text),
        () => toast({ title: t("error.stop"), tone: "danger" }),
      );
    }
  };

  const respondToWait = async (runId: string, card: WaitingCardView, answer: string) => {
    waitingSubmittingId.set(card.checkpoint_id);
    await session.command(
      () => transport.requestRaw("POST", `/api/v1/runs/${enc(runId)}/respond`, { body: waitResponseBody(card, answer) }),
      (guard, text) => {
        engine.finishRunCommand(guard, text);
        session.followRun(runId);
      },
      () => toast({ title: t("error.action"), tone: "danger" }),
    );
    waitingSubmittingId.set(null);
  };

  const handleCancelQueued = async (runId: string) => {
    const tid = engine.threadId;
    if (!tid) return;
    await session.command(
      () => transport.requestRaw("DELETE", `/api/v1/threads/${enc(tid)}/queue/${enc(runId)}`),
      (guard) => {
        if (engine.finishCommand(guard)) void session.refresh(tid, true);
      },
      () => toast({ title: t("error.cancel"), tone: "danger" }),
    );
  };

  // Historical process detail is fetched only while processing steps are shown.
  const handleExpandHistoricalProcess = (msg: MessageViewDto, expanded: boolean) => {
    if (expanded && processOn(msg) && !msg.is_live && msg.run_id) void runDetails.load(msg.run_id);
  };

  const setProcessExpanded = (msg: MessageViewDto, expanded: boolean) => {
    expandedProcess.update((current) => {
      const next = new Set(current);
      if (expanded) next.add(msg.key);
      else next.delete(msg.key);
      return next;
    });
    handleExpandHistoricalProcess(msg, expanded);
  };

  const startReply = (member: ConversationMember) => {
    replyTarget.set(member);
    inputRef?.focus();
  };

  // ── Message rendering ──────────────────────────────────────────────────────

  const userBubbleStyle = () => {
    const accent = props.members[0];
    if (isGroup() || !accent || activeLook() !== "quiet") return undefined;
    return { backgroundColor: botBodyColor(resolveAvatar(accent.id, accent.avatar).color) };
  };

  const userBubbleTextStyle = () => {
    const accent = props.members[0];
    if (isGroup() || !accent || activeLook() !== "quiet") return undefined;
    return { color: botEyeColor(resolveAvatar(accent.id, accent.avatar).color) };
  };

  const compact = () => windowSize().width < 720;
  const columnWidth = signal(0);
  const transcriptWidth = () => isNativeMobile || columnWidth() === 0
    ? undefined
    : Math.min(744, Math.max(1, columnWidth() - (compact() ? 28 : 40)));
  const transcriptRow = `w-full max-w-[744px] self-center ${isNativeMobile ? "px-4" : ""}`;
  const incomingBubbleWidth = () => Math.min(640, ((transcriptWidth() ?? 744) - (isGroup() ? 32 : 0)) * 0.82);
  const bubbleRadius = () => activeLook() === "quiet" && !isNativeMobile ? 20 : lookMetrics().radius.bubble;
  const replyText = (msg: MessageViewDto) => msg.copy_text || msg.answer_text;
  const showProcess = (msg: MessageViewDto) =>
    processOn(msg) && (!isNativeMobile || !isGroup() || expandedProcess().has(msg.key));

  const groupNameStyle = (sender: ConversationMember) => {
    const { color } = resolveAvatar(sender.id, sender.avatar);
    return {
      color: activeLook() === "quiet" && color !== "white" ? botBodyColor(color) : token("ink-2"),
      fontSize: lookMetrics().fontSize.sm,
      fontWeight: "600" as const,
    };
  };

  const buildMenuEntries = (msg: MessageViewDto, sender: ConversationMember | undefined): OchiMenuEntry[] => {
    const text = replyText(msg);
    const entries: OchiMenuEntry[] = text ? [{
        id: "copy",
        label: t("common.copy"),
        icon: "copy",
        onSelect: () => void copyMessage(text),
    }] : [];
    if (msg.role !== "assistant") return entries;
    if (text && isNativeMobile) {
      entries.push({
        id: "share",
        label: t("chat.shareReply"),
        icon: "share",
        onSelect: () => void Share.show({ text }).catch(() => toast({ title: t("error.shareUnavailable"), tone: "warning" })),
      });
    }
    if (text && !msg.is_live && speechCapabilities().serverReadAloudEnabled) {
      const isSpeaking = speakingMessageId() === msg.id;
      entries.push({
        id: "read-aloud",
        label: t(isSpeaking ? "chat.message.stopSpeech" : "chat.message.readAloud"),
        icon: isSpeaking ? "volume-x" : "volume",
        onSelect: () => void readAloud.toggle(msg),
      });
    }
    if (isGroup() && msg.run_id && sender && !props.readOnly) {
      entries.push({
        id: "reply",
        label: t("groups.reply", { name: sender.name }),
        icon: "reply",
        onSelect: () => startReply(sender),
      });
    }
    if (isGroup() && processOn(msg) && msg.run_id) {
      const open = expandedProcess().has(msg.key);
      entries.push({
        id: "process",
        label: t(open ? "bots.hideProcess" : "bots.showProcess"),
        icon: "layers",
        onSelect: () => setProcessExpanded(msg, !open),
      });
    }
    return entries;
  };

  const nativeMenuSymbol = (entry: OchiMenuEntry): string | undefined => {
    switch (entry.id) {
      case "copy":
        return "doc.on.doc";
      case "share":
        return "square.and.arrow.up";
      case "read-aloud":
        return entry.icon === "volume-x" ? "speaker.slash" : "speaker.wave.2";
      case "reply":
        return "arrowshape.turn.up.left";
      case "process":
        return "list.bullet.indent";
      default:
        return undefined;
    }
  };

  const messageMenu = (entries: () => OchiMenuEntry[], trigger: JSX.Element) => (
    <OchiContextMenu
      trigger={trigger}
      entries={entries()}
      nativeItems={isNativeMobile ? entries().flatMap((entry): MenuButtonItem[] =>
        entry.id && entry.label
          ? [{
              id: entry.id,
              label: entry.label,
              icon: nativeMenuSymbol(entry),
              destructive: entry.destructive,
              disabled: entry.disabled,
            }]
          : []) : undefined}
      onNativeSelect={(id) => entries().find((entry) => entry.id === id)?.onSelect?.()}
    />
  );

  /** Centered receipt or meta line: peer requests/replies, routine prompts and group origins. */
  const renderReceipt = (msg: () => MessageViewDto) => {
    const origin = () => msg().origin;
    const senderName = () => memberOf(origin()?.sender_assistant_id ?? msg().sender_assistant_id)?.name ?? t("bots.anotherBot");
    const text = () => msg().copy_text || msg().answer_text;
    const peerReply = () =>
      origin()?.origin === "peer_reply" ? (JSON.parse(OchiInfo.parsePeerReply(text())) as PeerReplyDto | null) : null;

    return (
      <View class={`${transcriptRow} py-1.5 items-center`} style={{ width: transcriptWidth() }}>
        <View class="max-w-[88%] w-full gap-1 rounded-(--radius-panel) bg-sunken border border-border px-3 py-2">
          <View class="flex-row items-center gap-1.5">
            <Icon name={origin()?.origin === "routine" ? "clock" : origin()?.origin === "group" ? "users" : "bot"} size={12} tone="muted" />
            <Text class="flex-1 text-[11px] font-medium text-muted-foreground">
              {origin()?.origin === "routine"
                ? t("routines.meta", { name: origin()?.origin_name ?? "", time: formatDateTime(msg().created_at) })
                : origin()?.origin === "group"
                  ? t("groups.fromAGroup")
                  : origin()?.origin === "peer_reply"
                    ? t("bots.replied", {
                        name: senderName(),
                        status: runStatusLabel(peerReply()?.status ?? "unknown"),
                      })
                    : t("bots.peerMessage", { name: senderName() })}
            </Text>
          </View>
          <Text class="text-xs text-ink-2 line-clamp-4">
            {origin()?.origin === "peer_reply"
              ? peerReply()?.body || t("bots.replyEmpty")
              : text()}
          </Text>
        </View>
      </View>
    );
  };

  const renderUserBubble = (msg: () => MessageViewDto) => {
    const handoff = () =>
      msg().origin?.origin === "handoff"
        ? (JSON.parse(OchiInfo.splitHandoff(msg().copy_text || msg().answer_text)) as HandoffSplitDto | null)
        : null;
    const body = () => handoff()?.body ?? (msg().answer_text || msg().copy_text);
    const spans = () => JSON.parse(
      OchiInfo.mentionSpans(body(), JSON.stringify(props.members.map((member) => member.name))),
    ) as MentionSpanDto[];
    const photos = () => toMediaPhotos(msg().attachments ?? []);
    const docs = () => toDocArtifacts(msg().attachments ?? []);

    return (
      <View class={`group ${transcriptRow} py-2 items-end`} style={{ width: transcriptWidth() }}>
        <View class="max-w-[85%] gap-1.5 items-end">
          <If when={handoff() && (handoff()?.excerpts.length ?? 0) > 0}>
            <View class="flex-row items-center gap-1.5 rounded-(--radius-pill) bg-sunken border border-border px-2.5 py-1">
              <Icon name="reply" size={11} tone="muted" />
              <Text class="text-[11px] text-muted-foreground">
                {(handoff()?.excerpts.length ?? 0) === 1
                  ? t("bots.excerpts.one", { count: 1 })
                  : t("bots.excerpts.other", { count: handoff()?.excerpts.length ?? 0 })}
              </Text>
            </View>
          </If>
          <If when={photos().length > 0}>
            <PhotoGrid
              photos={photos()}
              maxWidth={280}
              onPressPhoto={(idx) => viewers.openGallery(photos(), idx)}
            />
          </If>
          <If when={docs().length > 0}>
            <View class="flex-row flex-wrap justify-end gap-1.5">
              {docs().map((doc) => (
                <BaseButton
                  onPress={() => void viewers.openDocument(doc, docs())}
                  class="flex-row items-center gap-1.5 rounded-(--radius-sm) bg-sunken border border-border px-2.5 py-1.5 hover:bg-hover"
                >
                  <Icon name="file-text" size={13} tone="muted" />
                  <Text class="text-xs text-foreground max-w-[180px] truncate">{doc.name}</Text>
                </BaseButton>
              ))}
            </View>
          </If>
          <If when={body()}>
            {() => messageMenu(() => buildMenuEntries(msg(), undefined), (
              <View class="bg-user-bubble px-3.5 py-2.5" style={{ borderRadius: bubbleRadius(), ...userBubbleStyle() }}>
                <Text class="text-user-bubble-foreground" style={{
                  fontSize: isNativeMobile ? lookMetrics().fontSize.prose : lookMetrics().fontSize.ui,
                  lineHeight: Math.round((isNativeMobile ? lookMetrics().fontSize.prose : lookMetrics().fontSize.ui) * 1.5),
                  ...userBubbleTextStyle(),
                }}>
                  {isGroup() ? spans().map((span) => span.mention
                    ? <Text style={{ fontWeight: "600" }}>{span.text}</Text> : span.text) : body()}
                </Text>
              </View>
            ))}
          </If>
        </View>
      </View>
    );
  };

  const renderStatusLine = (msg: () => MessageViewDto) => (
    <If when={processOn(msg()) ? null : msg().work_status?.label}>
      {(label) => (
        <If
          when={msg().is_live || msg().work_status?.state === "running" || msg().work_status?.state === "waiting"}
          else={
            <View class="flex-row items-center gap-1.5 py-0.5">
              <Icon
                name={msg().work_status?.state === "expired" ? "clock" : "x"}
                size={12}
                tone={msg().work_status?.state === "expired" ? "warning" : "muted"}
              />
              <Text class="text-xs text-muted-foreground">{label()}</Text>
            </View>
          }
        >
          <View class="flex-row items-center gap-2 py-1">
            <LoadingDots label={label()} />
          </View>
        </If>
      )}
    </If>
  );

  const renderAssistantBubble = (msg: () => MessageViewDto, index: () => number) => {
    const sender = () => memberOf(msg().sender_assistant_id) ?? (isGroup() ? undefined : props.members[0]);
    const previous = () => displayedMessages()[index() - 1];
    const next = () => displayedMessages()[index() + 1];
    const continued = () => isGroup() && sameSenderRun(previous(), msg());
    const endsRun = () => isGroup() && !sameSenderRun(msg(), next());
    const showName = () => isGroup() && !continued();
    const photos = () => toMediaPhotos(msg().attachments ?? []);
    const docs = () => toDocArtifacts(msg().attachments ?? []);
    const livePhotos = () => toMediaPhotos(msg().live_artifacts ?? []);
    const liveDocs = () => toDocArtifacts(msg().live_artifacts ?? []);
    const historicalDetail = () => {
      const rid = msg().run_id;
      return rid ? runDetails.details()[rid] : undefined;
    };
    const openArtifact = (artifactId: string) => {
      const all = [...(msg().live_artifacts ?? []), ...(msg().attachments ?? [])];
      const target = all.find((a) => a.id === artifactId);
      if (!target) return;
      if (target.kind === "image") {
        viewers.openGallery([{ id: target.id, url: resolveArtifactUrl(target.url), name: target.name }], 0);
      } else {
        void viewers.openDocument(toDocArtifacts([target])[0]);
      }
    };
    const renderedBlocks = () => showProcess(msg()) ? msg().transcript_blocks ?? [] : [];
    const hasProse = () => renderedBlocks().some((block) => block.kind === "prose");
    const answerVisible = () => Boolean(msg().answer_text.trim()) && !hasProse();
    const typing = () => isGroup() && !msg().waiting_card && !msg().error_message && !msg().answer_text.trim() &&
      (msg().run_status === "running" || msg().run_status === "queued");
    const inFlowActions = () => compact() || !platform.desktop;
    const hovered = signal(false);
    const actionsFocused = signal(false);
    const actionsVisible = () => !platform.desktop || hovered() || actionsFocused();
    const entries = () => buildMenuEntries(msg(), sender());
    // Android direct chats: the bubble prose owns long-press through system text selection; copy/share/read-aloud
    // ride the selection toolbar as whole-reply items. Groups keep the long-press Reply/Process menu.
    const androidSelection = () => isNativeMobile && platform.os === "android" && !isGroup();
    const selectionItems = () => entries().flatMap((entry) =>
      entry.label && entry.onSelect && ["copy", "share", "read-aloud"].includes(entry.id ?? "")
        ? [{ label: entry.id === "copy" ? t("chat.copyReply") : entry.label, onSelect: entry.onSelect }]
        : []);
    const bubbleMenu = (trigger: JSX.Element) => androidSelection() ? trigger : messageMenu(entries, trigger);
    const textBubble = (text: () => string, streaming: () => boolean) => {
      const wide = () => /```|\n\s*\||\$\$|\\\[/.test(text());
      const limit = () => (isNativeMobile ? "82%" : wide() ? "100%" : compact() ? "90%" : incomingBubbleWidth());
      // CSS fit-content fills the limit once a line wraps; native layout shrinks to the widest line instead
      // (565 vs 608 px at 1280). A line longer than the limit's capacity wraps, so give it the whole limit.
      const wraps = () => {
        const cap = limit();
        if (isNativeMobile || typeof cap !== "number") return false;
        const charWidth = lookMetrics().fontSize.prose * 0.52;
        return text().split("\n").some((line) => line.length * charWidth > cap - 28);
      };
      return (
        <View class="min-w-0 self-start" style={{
          width: wide() ? "100%" : wraps() ? limit() : undefined,
          maxWidth: limit(),
        }}>
          {bubbleMenu((
            <View testID="bot-assistant-bubble" class="bg-bot-bubble px-3.5 py-2.5" style={{
              borderRadius: bubbleRadius(),
              borderWidth: activeLook() === "mono" && isNativeMobile ? nativeHairline() : 0,
              borderColor: token("bot-bubble-ring"),
              boxShadow: !isNativeMobile && activeLook() === "mono" ? `inset 0 0 0 1px ${token("bot-bubble-ring")}` : undefined,
            }}>
              <MarkdownView
                markdown={text()}
                streaming={streaming()}
                bubble
                selectable={!isNativeMobile || (androidSelection() && !streaming())}
                selectionMenu={androidSelection() && !streaming() ? selectionItems() : undefined}
              />
            </View>
          ))}
        </View>
      );
    };

    const actions = () => (
      <View class="flex-row items-center gap-0.5">
        <If when={Boolean(replyText(msg()))}>
          <IconButton icon="copy" size="sm" accessibilityLabel={t("chat.copyReply")}
            onPress={() => void copyMessage(replyText(msg()))} />
        </If>
        <If when={isGroup() && msg().run_id && !props.readOnly ? sender() : undefined}>
          {(who) => <IconButton icon="reply" size="sm" accessibilityLabel={t("groups.reply", { name: who().name })}
            onPress={() => startReply(who())} />}
        </If>
      </View>
    );

    return (
      <View class={transcriptRow} style={{ width: transcriptWidth(), paddingTop: continued() ? 4 : isNativeMobile ? 10 : 14 }}>
        <If when={showName()}>
          <View class="self-start mb-1" style={{ marginLeft: 34 }}>
            <If when={sender()} else={<Text class="text-xs text-ink-2">{t("bots.anotherBot")}</Text>}>
              {(who) => (
                <If when={!isNativeMobile && props.onOpenBot} else={<Text style={groupNameStyle(who())}>{who().name}</Text>}>
                  <BaseButton onPress={() => props.onOpenBot?.(who().id)} class="self-start rounded-(--radius-xs) hover:underline">
                    <Text style={groupNameStyle(who())}>{who().name}</Text>
                  </BaseButton>
                </If>
              )}
            </If>
          </View>
        </If>
        <View class="flex-row items-end gap-2">
          <If when={isGroup()}>
            <View class={`w-6 shrink-0 ${isNativeMobile ? "pb-0.5" : "pb-1.5"}`}>
              <If when={endsRun() ? sender() : undefined}>
                {(who) => <BotAvatar botId={who().id} avatar={who().avatar} size={24}
                  mood={msg().is_live ? "running" : "static"} />}
              </If>
            </View>
          </If>
          <View class="flex-1 min-w-0 gap-1 items-start" onMouseEnter={() => hovered.set(true)}
            onMouseLeave={() => hovered.set(false)} onFocusIn={() => actionsFocused.set(true)}
            onFocusOut={() => actionsFocused.set(false)}>
          <If when={(msg().decisions?.length ?? 0) > 0}>
            <View class="gap-0.5 self-stretch">
              {(msg().decisions ?? []).map((decision) => <DecisionReceipt receipt={decision} />)}
            </View>
          </If>
          <If when={msg().routine_header}>
            {(header) => <Text class="text-[11px] font-mono text-muted-foreground">{header()}</Text>}
          </If>

          {/* Processing steps appear only when the administrator shows them. */}
          <If when={showProcess(msg())}>
            <If
              when={renderedBlocks().length > 0}
              else={
                <If when={msg().process_header}>
                  {(header) => (
                    <ProcessTimeline
                      header={header()}
                      rows={historicalDetail()?.rows ?? []}
                      expanded={isGroup() ? expandedProcess().has(msg().key) : undefined}
                      deferredRows={Boolean(msg().run_id) && !msg().is_live && (!historicalDetail() || Boolean(historicalDetail()?.loading || historicalDetail()?.failed))}
                      detailFailed={historicalDetail()?.failed}
                      onExpandChange={(open) => setProcessExpanded(msg(), open)}
                    />
                  )}
                </If>
              }
            >
              <View class="self-stretch gap-1">
                <Each of={renderedBlocks()} key={(block) => block.key}>
                  {(block) => {
                    const prose = () => {
                      const current = block();
                      return current.kind === "prose" ? current : null;
                    };
                    const rowSet = () => {
                      const current = block();
                      return current.kind === "process" ? current.rows : [];
                    };
                    const header = (): HeaderModel => msg().process_header ?? {
                    id: block().key,
                    state: msg().is_live ? "running" : "done",
                    label: t("process.title"),
                    sub: "",
                    mono: false,
                    counted_tools: rowSet().length,
                    families: [],
                    duration: "",
                    };
                    return <If when={prose()} else={<ProcessTimeline header={header()} rows={rowSet()} onInspectArtifact={openArtifact} />}>
                      {(current) => textBubble(() => current().text, () => current().streaming)}
                    </If>;
                  }}
                </Each>
              </View>
            </If>
          </If>

          <If when={typing()} else={renderStatusLine(msg)}>
            <View class="bg-bot-bubble px-4 py-3" style={{ borderRadius: bubbleRadius() }}>
              <LoadingDots label={t("bots.working")} />
            </View>
          </If>

          <If when={answerVisible()}>
            {() => textBubble(() => msg().answer_text, () => msg().is_live && !msg().waiting_card)}
          </If>

          {/* A wait belongs to its run; answering it never blocks a newer turn. */}
          <If when={msg().waiting_card}>
            {(card) => (
              <WaitingCard
                card={card()}
                submitting={waitingSubmittingId() === card().checkpoint_id}
                onRespond={(answer) => {
                  const rid = msg().run_id;
                  if (rid) void respondToWait(rid, card(), answer);
                }}
              />
            )}
          </If>

          <If when={photos().length > 0}>
            <PhotoGrid
              photos={photos()}
              onPressPhoto={(idx) => viewers.openGallery(photos(), idx)}
            />
          </If>
          <If when={docs().length > 0}>
            <View class="flex-row flex-wrap gap-2">
              {docs().map((doc) => (
                <BaseButton
                  onPress={() => void viewers.openDocument(doc, docs())}
                  class="flex-row items-center gap-2 rounded-(--radius-panel) bg-raised border border-border px-3 py-2 hover:bg-hover"
                >
                  <Icon name={doc.kind === "csv" ? "table" : doc.kind === "code" ? "file-code" : "file-text"} size={15} tone="ink2" />
                  <View class="gap-0.5 max-w-[200px]">
                    <Text class="text-xs font-medium text-foreground truncate">{doc.name}</Text>
                    <Text class="text-[10px] font-mono text-muted-foreground">
                      {[doc.type_label, doc.size_label].filter(Boolean).join(" · ")}
                    </Text>
                  </View>
                </BaseButton>
              ))}
            </View>
          </If>

          <If when={livePhotos().length > 0 || liveDocs().length > 0}>
            <View class="gap-1.5 pt-1">
              <Text class="text-[11px] font-mono text-muted-foreground">{t("files.artifact.building")}</Text>
              <If when={livePhotos().length > 0}>
                <PhotoGrid
                  photos={livePhotos()}
                  onPressPhoto={(idx) => viewers.openGallery(livePhotos(), idx)}
                />
              </If>
              <View class="flex-row flex-wrap gap-2">
                {liveDocs().map((doc) => (
                  <BaseButton
                    onPress={() => void viewers.openDocument(doc, liveDocs())}
                    class="flex-row items-center gap-2 rounded-(--radius-panel) bg-accent-soft border border-accent-line px-3 py-2"
                  >
                    <Icon name="file-text" size={14} tone="primary" />
                    <Text class="text-xs font-medium text-foreground max-w-[200px] truncate">{doc.name}</Text>
                  </BaseButton>
                ))}
              </View>
            </View>
          </If>

          <If when={msg().error_message}>
            {(err) => (
              <View class="flex-row items-center gap-2 rounded-(--radius-sm) bg-danger-soft border border-danger-line px-3 py-2">
                <Icon name="alert-circle" size={14} tone="destructive" />
                <Text class="flex-1 text-xs text-destructive">{err()}</Text>
              </View>
            )}
          </If>

          <If when={!msg().is_live && (answerVisible() || hasProse()) && replyMeta(msg())}>
            {(meta) => <Text class="px-1 text-[11px] text-muted-foreground">{meta()}</Text>}
          </If>

          <If when={!isNativeMobile && !msg().is_live && (answerVisible() || hasProse())}>
            <View class={inFlowActions() ? "overflow-hidden" : "absolute right-0 bottom-0"} style={{
              opacity: actionsVisible() ? 1 : 0,
              height: inFlowActions() && !actionsVisible() ? 0 : undefined,
              pointerEvents: actionsVisible() ? "auto" : "none",
            }}>
              {actions()}
            </View>
          </If>
          </View>
        </View>
      </View>
    );
  };

  const renderMessage = (msgAccessor: () => MessageViewDto, index: () => number) => {
    const kind = (): "user" | "assistant" | "receipt" | "system" => {
      const m = msgAccessor();
      if (m.role === "system") return "system";
      if (m.role === "assistant") return "assistant";
      const origin = m.origin?.origin;
      return origin === "peer" || origin === "peer_reply" || origin === "routine" || origin === "group" && !isGroup() ? "receipt" : "user";
    };
    return (
      <>
        <If when={kind() !== "system" && (native || index() === 0 || msgAccessor().role === "user")
          && needsDateSeparator(displayedMessages()[index() - 1]?.created_at, msgAccessor().created_at)}>
          <ConversationDate at={msgAccessor().created_at} first={index() === 0} native={native} />
        </If>
        <If when={kind() === "assistant"}>{renderAssistantBubble(msgAccessor, index)}</If>
        <If when={kind() === "user"}>{renderUserBubble(msgAccessor)}</If>
        <If when={kind() === "receipt"}>{renderReceipt(msgAccessor)}</If>
        <If when={kind() === "system"}>
          <View class={`${transcriptRow} py-1.5 items-center`} style={{ width: transcriptWidth() }}>
            <Text class="text-[11px] text-muted-foreground text-center">
              {msgAccessor().answer_text || msgAccessor().copy_text}
            </Text>
          </View>
        </If>
      </>
    );
  };

  // ── Composer pieces ────────────────────────────────────────────────────────

  const canSend = () =>
    !props.readOnly &&
    props.threadId !== null &&
    !vm().posting &&
    (draft().trim().length > 0 ||
      files.items().some((a) => a.status === "ready") ||
      (props.handoff?.attachmentIds.length ?? 0) > 0);

  const submitWithKeyboard = () => {
    const item = mentionState()?.options[mentionIndex()];
    if (item) pickMention(item);
    else if (canSend()) void handleSend();
  };

  effect(() => {
    if (isNativeMobile || !focused()) return;
    const mention = mentionState();
    const options = { when: "always" as const, overFocused: true };
    if (mention) {
      const count = mention.options.length;
      return keymap.bind({
        up: () => mentionIndex.update((index) => (index + count - 1) % count),
        down: () => mentionIndex.update((index) => (index + 1) % count),
        enter: submitWithKeyboard,
        escape: () => dismissedMention.set(draft()),
      }, options);
    }
    if (sendKey() === "mod") return keymap.bind("mod+enter", submitWithKeyboard, options);
  });

  const renderHandoffBanner = () => (
    <If when={props.handoff}>
      {(handoff) => (
        <Card variant="raised" padding="sm" class="gap-2 border-accent-line mb-1.5">
          <View class="flex-row items-center gap-2">
            <Icon name="reply" size={14} tone="primary" />
            <Text class="flex-1 text-xs font-medium text-foreground truncate">
              {handoff().sourceTitle ? t("bots.fromSession", { title: handoff().sourceTitle ?? "" }) : t("bots.fromChat")}
            </Text>
            <Button size="sm" variant="ghost" label={t("bots.chooseContext")} onPress={() => props.onEditHandoff?.()} />
            <IconButton
              icon="x"
              size="sm"
              accessibilityLabel={t("bots.dropContext")}
              onPress={() => props.onHandoffChange?.(null)}
            />
          </View>

          <View class="flex-row flex-wrap items-center gap-1.5">
            <Badge
              tone="accent"
              icon="message"
              label={t("bots.selectedContext", { count: handoff().excerpts.length })}
            />
            <If when={handoff().attachmentIds.length > 0}>
              <Badge
                tone="neutral"
                icon="paperclip"
                label={
                  handoff().attachmentIds.length === 1
                    ? t("bots.files.one", { count: 1 })
                    : t("bots.files.other", { count: handoff().attachmentIds.length })
                }
              />
            </If>
            <BaseButton
              onPress={() => showContext.update((open) => !open)}
              class="flex-row items-center gap-1 px-1.5 py-0.5 rounded-(--radius-sm) hover:bg-hover"
            >
              <Text class="text-[11px] text-muted-foreground">
                {showContext() ? t("bots.showLess") : t("bots.previewContext")}
              </Text>
              <Icon name={showContext() ? "chevron-up" : "chevron-down"} size={11} tone="muted" />
            </BaseButton>
          </View>

          <If when={showContext()}>
            <View class="gap-1.5">
              <Each of={handoff().excerpts} key={(excerpt) => excerpt.id}>
                {(excerpt) => (
                  <View class="flex-row items-start gap-2 rounded-(--radius-sm) bg-sunken border border-border px-2.5 py-1.5">
                    <View class="flex-1 gap-0.5 min-w-0">
                      <Text class="text-[11px] font-medium text-muted-foreground">{roleLabel(excerpt().role)}</Text>
                      <Text class="text-xs text-ink-2 line-clamp-2">{excerpt().text}</Text>
                    </View>
                    <IconButton
                      icon="x"
                      size="sm"
                      accessibilityLabel={t("bots.dropContext")}
                      onPress={() =>
                        props.onHandoffChange?.({
                          ...handoff(),
                          excerpts: handoff().excerpts.filter((e) => e.id !== excerpt().id),
                          sourceMessageIds: handoff().sourceMessageIds.filter((id) => id !== excerpt().id),
                        })
                      }
                    />
                  </View>
                )}
              </Each>
              <Each of={handoff().attachmentIds} key={(id) => id}>
                {(id) => (
                  <View class="flex-row items-center gap-2 rounded-(--radius-sm) bg-sunken border border-border px-2.5 py-1.5">
                    <Icon name="file" size={12} tone="muted" />
                    <Text class="flex-1 text-xs text-foreground truncate">
                      {handoffFileNames()[id()] ?? t("bots.files.one", { count: 1 })}
                    </Text>
                    <IconButton
                      icon="x"
                      size="sm"
                      accessibilityLabel={t("bots.dropContext")}
                      onPress={() =>
                        props.onHandoffChange?.({
                          ...handoff(),
                          attachmentIds: handoff().attachmentIds.filter((fileId) => fileId !== id()),
                        })
                      }
                    />
                  </View>
                )}
              </Each>
            </View>
          </If>
        </Card>
      )}
    </If>
  );

  const renderMentionPicker = () => (
    <If when={mentionState()}>
      {(state) => (
        <View class="rounded-(--radius-panel) bg-popover border border-border p-1 mb-1.5 gap-0.5">
          <Text class="px-2 pt-1 pb-0.5 text-[11px] font-medium text-muted-foreground">{t("groups.mentionList")}</Text>
          <Each of={state().options} key={(option) => option.id}>
            {(option, index) => (
              <BaseButton
                onPress={() => pickMention(option())}
                accessibilityLabel={option().name}
                selected={index() === mentionIndex()}
                class="flex-row items-center gap-2 rounded-(--radius-item) px-2 py-1.5 hover:bg-hover"
                style={{ backgroundColor: index() === mentionIndex() ? token("hover") : undefined }}
              >
                <If
                  when={option().id !== "everyone"}
                  else={
                    <View class="w-6 h-6 items-center justify-center rounded-(--radius-pill) bg-sunken border border-border">
                      <Icon name="users" size={12} tone="muted" />
                    </View>
                  }
                >
                  <BotAvatar
                    botId={option().id}
                    avatar={memberOf(option().id)?.avatar}
                    size={24}
                    mood="static"
                  />
                </If>
                <View class="flex-1 min-w-0">
                  <Text class="text-[13px] text-foreground truncate">{option().name}</Text>
                  <If when={option().id === "everyone"}>
                    <Text class="text-[11px] text-muted-foreground truncate">{t("groups.everyoneHint")}</Text>
                  </If>
                </View>
              </BaseButton>
            )}
          </Each>
        </View>
      )}
    </If>
  );

  const native = isNativeMobile;
  const isIOS = platform.os === "ios";
  const composerRadius = () => lookMetrics().radius.composer;
  const composerHeight = signal(native ? 120 : 112);
  const composing = signal(false);
  const composerBottom = () => native || centeredEmpty() ? 0 : compact() ? 10 : 18;
  const hasActiveTurn = () => !isGroup() && liveRunIds().length > 0;
  const sendSize = () => native ? 38 : compact() ? 40 : 32;
  const attachmentMenu = () => (
    <If when={native} else={
      <OchiMenu placement="top" align="start"
        trigger={<IconButton icon="plus" size="sm" disabled={props.readOnly} accessibilityLabel={t("composer.addFile")} />}
        entries={[
          { id: "file", label: t("composer.uploadFile"), icon: "file", onSelect: () => void files.pickFiles() },
          { id: "photo", label: t("composer.uploadImage"), icon: "image", onSelect: () => void files.pickImages() },
        ]} />
    }>
      <MenuButton class="w-11 h-11 items-center justify-center" disabled={props.readOnly}
        accessibilityLabel={t("composer.addFile")}
        items={[
          { id: "photo", label: t("files.attachment.photos"), icon: "photo.on.rectangle" },
          { id: "file", label: t("files.attachment.file"), icon: "doc" },
        ]}
        onSelect={({ id }) => id === "photo" ? void files.pickImages() : void files.pickFiles()}>
        <Icon name="plus" size={21} tone="muted" />
      </MenuButton>
    </If>
  );
  const centeredEmpty = () => !native && !!props.threadId && !vm().loading && displayedMessages().length === 0 && (vm().pending_runs?.length ?? 0) === 0;

  return (
    <View class={`flex-1 min-h-0 relative bg-canvas ${centeredEmpty() ? "justify-center" : ""}`}>
      <If when={vm().reconnecting || (liveRunIds().length > 0 && !realtimeConnected())}>
        <View class="items-center py-1">
          <StatusPill label={t("chat.reconnecting")} tone="warning" pulsing />
        </View>
      </If>

      {/* Transcript */}
      <View class={`relative min-h-0 overflow-hidden ${centeredEmpty() ? "max-h-[65%]" : "flex-1"}`}
        onLayout={({ bounds }) => columnWidth.set(bounds.size.width)}>
        <If
          when={displayedMessages().length > 0 || vm().loading}
          else={
            <Scroll class={centeredEmpty() ? "min-h-0" : "flex-1"}
              contentClass={`items-center px-5 gap-3 max-w-[680px] w-full self-center ${native ? "pt-12" : "pt-6"}`}
              contentStyle={{ paddingBottom: centeredEmpty() ? 24 : composerHeight() + 24 }}>
              {props.empty}
            </Scroll>
          }
        >
          <If
            when={vm().loading && displayedMessages().length === 0}
            else={
              <List
                testID="conversation-transcript"
                ref={(node) => {
                  listRef = node;
                }}
                each={displayedMessages()}
                keyExtractor={(item) => item.key}
                estimatedItemSize={110}
                initialScrollAtEnd
                maintainVisibleContentPosition={{ autoscrollToBottomThreshold: 64, animated: true }}
                keyboardShouldPersistTaps="handled"
                keyboardDismissMode={isIOS ? "interactive" : "on-drag"}
                onScroll={({ contentSize, offset, size }) => {
                  scrolledAway.set(contentSize.height - offset.y - size.height > (native ? 120 : 96));
                }}
                class="flex-1"
                contentClass={native ? "pt-3" : "pt-2"}
                contentStyle={{ paddingBottom: transcriptBottomInset(composerHeight(), native) }}
                header={
                  <If when={vm().has_older}>
                    <View class="items-center py-2">
                      <If
                        when={vm().loading_older}
                        else={
                          <Button
                            size="sm"
                            variant="ghost"
                            label={t("chat.message.loadEarlier")}
                            onPress={() => void session.loadEarlier()}
                          />
                        }
                      >
                        <LoadingDots label={t("chat.message.loadEarlier")} />
                      </If>
                    </View>
                  </If>
                }
                footer={
                  <View class={`${transcriptRow} pt-1 pb-3 gap-2`} style={{ width: transcriptWidth() }}>
                    {/* Parked runs whose message is outside the loaded page stay answerable. */}
                    <Each of={orphanWaiting()} key={(run) => run.run_id}>
                      {(run) => (
                        <View class="gap-1">
                          <Text class="text-[11px] font-medium text-muted-foreground">{t("bots.needsAttention")}</Text>
                          <If when={run().waiting_prompt}>
                            {(prompt) => (
                              <WaitingCard
                                card={{
                                  checkpoint_id: prompt().checkpoint_id,
                                  kind: prompt().kind,
                                  question: prompt().question,
                                  options: prompt().options,
                                  renewed: Boolean(prompt().renewed),
                                  expires_at: prompt().expires_at,
                                }}
                                submitting={waitingSubmittingId() === prompt().checkpoint_id}
                                onRespond={(answer) =>
                                  void respondToWait(
                                    run().run_id,
                                    {
                                      checkpoint_id: prompt().checkpoint_id,
                                      kind: prompt().kind,
                                      question: prompt().question,
                                      options: prompt().options,
                                      renewed: Boolean(prompt().renewed),
                                    },
                                    answer,
                                  )
                                }
                              />
                            )}
                          </If>
                        </View>
                      )}
                    </Each>
                  </View>
                }
              >
                {(item, index) => renderMessage(item, index)}
              </List>
            }
          >
            <View class="flex-1 max-w-[744px] w-full self-center px-5 py-6 gap-4">
              <SkeletonRow avatar lines={2} />
              <SkeletonRow lines={2} />
              <SkeletonRow avatar lines={2} />
            </View>
          </If>
        </If>
        <If when={scrolledAway() && displayedMessages().length > 0}>
          <View class="absolute self-center" style={{ bottom: native ? composerHeight() + 27 : Math.max(150, composerHeight() + 12) }}>
            <IconButton icon="arrow-down" size="md" variant="secondary" accessibilityLabel={t("chat.latestMessages")}
              onPress={() => listRef?.scrollToEnd({ animated: true })} />
          </View>
        </If>
      </View>

      <ComposerDock floating={!centeredEmpty()} native={native} onHeight={composerHeight.set}>
        {/* Queued turns: a newer turn can proceed while a Bot waits. */}
        <If when={(vm().pending_runs?.length ?? 0) > 0}>
          <View class="w-full max-w-[744px] self-center px-4 pb-1.5 gap-1">
            <Text class="px-1 text-[11px] font-medium text-muted-foreground">
              {t("chat.queuedCount", { count: vm().pending_runs?.length ?? 0 })}
            </Text>
            <Each of={vm().pending_runs ?? []} key={(q) => q.run_id}>
              {(q) => (
                <View class="flex-row items-center gap-2 rounded-(--radius-sm) bg-sunken border border-border px-2.5 py-1.5">
                  <Icon name="clock" size={12} tone="muted" />
                  <Text class="flex-1 text-xs text-ink-2 truncate">{q().message}</Text>
                  <IconButton
                    icon="x"
                    size="sm"
                    accessibilityLabel={t("chat.cancelQueued")}
                    onPress={() => void handleCancelQueued(q().run_id)}
                  />
                </View>
              )}
            </Each>
          </View>
        </If>

        {/* One composer: no model, thinking, memory or Computer controls on Bot chats. */}
        <View
          class="w-full max-w-[784px] self-center pt-1.5"
          style={{ paddingHorizontal: native || compact() ? 10 : 20, paddingBottom: composerBottom() }}
        >
          {renderHandoffBanner()}
          {renderMentionPicker()}

          <If when={replyTarget()}>
            {(target) => (
              <View class="flex-row items-center self-start max-w-full gap-2 rounded-(--radius-md) bg-sunken border border-border pl-2 min-h-[30px] mb-1.5">
                <BotAvatar botId={target().id} avatar={target().avatar} size={18} mood="static" />
                <Text class="shrink min-w-0 text-xs text-ink-2 truncate">
                  {t("bots.replyingTo", { name: target().name })}
                </Text>
                <IconButton
                  icon="x"
                  size="sm"
                  accessibilityLabel={t("bots.cancelReply")}
                  onPress={() => replyTarget.set(null)}
                />
              </View>
            )}
          </If>

          <View class="relative gap-1.5" ios={isIOS ? { backdropMaterial: "regular" } : undefined}
            onFileDragEnter={() => { if (!isGroup() && !props.readOnly) dragging.set(true); }}
            onFileDragLeave={() => dragging.set(false)}
            onFileDrop={({ files: dropped }) => {
              dragging.set(false);
              if (isGroup() || props.readOnly) return;
              for (const entry of dropped) {
                if (entry.file) void files.add(entry.file);
                else if (entry.status === "tooLarge") toast({ title: t("error.fileTooLarge"), tone: "warning" });
              }
            }}
            style={{
              ...(native ? nativeComposerMaterial() : { backgroundColor: token("raised") }),
              borderRadius: composerRadius(),
              borderWidth: native ? nativeHairline() : dragging() ? 2 : 0,
              borderColor: dragging() ? token("primary") : legacyPalette(activeLook()).colors.glass.border,
              boxShadow: native ? legacyPalette(activeLook()).shadow.composer
                : `0 0 0 1px ${token(focused() ? "accent-line" : "line-strong")}, ${legacyPalette(activeLook()).shadow.composer}`,
              paddingTop: 12,
              paddingLeft: native ? 5 : compact() ? 12 : 16,
              paddingRight: native ? 5 : compact() ? 8 : 12,
              paddingBottom: native ? 5 : 8,
            }}>
            <If when={files.items().length > 0}>
              <Scroll horizontal scrollbar={false} contentClass="flex-row items-center gap-1.5">
                <Each of={files.items()} key={(a) => a.localId}>
                  {(att) => (
                    <View
                      class={`flex-row items-center gap-1.5 rounded-(--radius-sm) border px-2 py-1 ${
                        att().status === "error" ? "bg-danger-soft border-danger-line" : "bg-sunken border-border"
                      }`}
                    >
                      <Icon
                        name={att().mimeType.startsWith("image/") ? "image" : "file"}
                        size={12}
                        tone={att().status === "error" ? "destructive" : "muted"}
                      />
                      <Text class="text-xs text-foreground max-w-[140px] truncate">{att().name}</Text>
                      <If when={att().status === "uploading"}>
                        <Text class="text-[10px] font-mono text-muted-foreground">{`${att().progressPct}%`}</Text>
                      </If>
                      <If when={att().status === "error"}>
                        <IconButton
                          icon="refresh"
                          size="sm"
                          accessibilityLabel={t("composer.retryUpload")}
                          onPress={() => void files.upload(att().localId)}
                        />
                      </If>
                      <IconButton
                        icon="x"
                        size="sm"
                        accessibilityLabel={t("files.remove")}
                        onPress={() => files.remove(att().localId)}
                      />
                    </View>
                  )}
                </Each>
              </Scroll>
            </If>

            <ComposerPlaceholder text={props.placeholder} empty={!draft() && !composing()} inset={native ? 10 : 0}>
              <BaseInput
                ref={(node) => {
                  inputRef = node;
                }}
                value={draft()}
                multiline
                readonly={props.readOnly}
                submitBehavior={native || sendKey() === "mod" ? "newline" : "submit"}
                placeholder={drawsComposerPlaceholder() ? "" : props.placeholder}
                accessibilityLabel={props.composerLabel}
                onChange={({ value }) => {
                  dismissedMention.set(null);
                  caret.set(editEnd(draft(), value));
                  drafts.update(value);
                }}
                onFocus={() => focused.set(true)}
                onBlur={() => focused.set(false)}
                onSelectionChange={({ start }) => caret.set(start)}
                onCompositionChange={(e) => composing.set(e.composing)}
                onSubmit={submitWithKeyboard}
                onPaste={(ev) => {
                  if (isGroup() || props.readOnly) return;
                  for (const file of ev.files ?? []) void files.add(file);
                  if (ev.tooLarge && ev.tooLarge.length > 0) toast({ title: t("error.fileTooLarge"), tone: "warning" });
                }}
                class="self-stretch text-foreground bg-transparent"
                style={{
                  minHeight: native ? 32 : 26,
                  maxHeight: native ? 160 : 220,
                  fontSize: native ? 16 : lookMetrics().fontSize.ui + 1,
                  lineHeight: native ? 24 : Math.round((lookMetrics().fontSize.ui + 1) * 1.55),
                  marginHorizontal: native ? 10 : 0,
                  paddingHorizontal: 0,
                  placeholderColor: token("subtle"),
                }}
              />
            </ComposerPlaceholder>

            <View class="flex-row items-center gap-0.5" style={{ minHeight: native ? 44 : undefined }}>
              <If when={!isGroup()}>{attachmentMenu()}</If>
              <View class="flex-1" />
              <If when={!hasActiveTurn() || canSend()}>
                <BaseButton accessibilityLabel={t(hasActiveTurn() ? "composer.queue" : "common.send")}
                  disabled={!canSend()} onPress={() => void handleSend()}
                  class="items-center justify-center bg-primary disabled:bg-active hover:bg-primary/90"
                  style={{ width: sendSize(), height: sendSize(), borderRadius: native ? lookMetrics().radius.pill : lookMetrics().radius.md + 2 }}>
                  <Icon name="arrow-up" size={native ? 20 : 16} strokeWidth={2.2} tone={canSend() ? "primaryForeground" : "subtle"} />
                </BaseButton>
              </If>
              <If when={hasActiveTurn()}>
                <BaseButton accessibilityLabel={t("composer.stopTask")} onPress={() => void handleStopRuns()}
                  class="rounded-full items-center justify-center bg-primary hover:bg-primary/90"
                  style={{ width: sendSize(), height: sendSize() }}>
                  <Icon name="square" size={13} tone="primaryForeground" />
                </BaseButton>
              </If>
            </View>
          </View>
        </View>
      </ComposerDock>

      <viewers.Viewers />
    </View>
  );
}
