import { errorForDisplay, type DisplayError } from "../lib/errors";
import { t, thinkingLevelLabel, useI18n } from "../lib/i18n";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  Pressable,
  Share,
  StyleSheet,
  View,
} from "react-native";
import Animated, { useAnimatedStyle, useSharedValue, withSequence, withSpring, withTiming } from "react-native-reanimated";
import {
  ArrowDown,
  Check,
  Copy,
  ListTree,
  LoaderCircle,
  Pencil,
  Reply,
  RotateCcw,
  Share2,
  Square,
  Volume2,
} from "lucide-react-native";
import { FlashList, type FlashListRef } from "@shopify/flash-list";
import * as Clipboard from "expo-clipboard";
import type { Message, RunDecision, RunStatus, Snapshot, WaitingInput } from "../lib/types";
import { parsePeerReply } from "../../../shared/botMessages";
import { needsDateSeparator } from "../../../shared/conversation/messageTime";
import { BotAvatar } from "../bots/BotAvatar";
import { botAvatar } from "../../../shared/botIdentity";
import { DecisionReceipts, hasDecisions, WaitingCard } from "../bots/chat/WaitingCard";
import { BotChatProvider, botIdentity, useBotChat, type BotChatPresentation } from "../bots/chat/context";
import { DateSeparator, HandoffContext, isOriginRow, isRoutineResult, OriginRow, OutgoingPeerLines, RoutineResultMeta, UserBubbleFill } from "../bots/chat/Origins";
import { RunCardRow, type RunCard } from "../bots/chat/RunCards";
import { isActiveStatus, userFacingRunError } from "../lib/api";
import { chatMessageKey, projectChatMessages, messagePresentation } from "../../../shared/conversation/projection";
import { useRunDetail } from "../hooks/useRunDetail";
import type { ReadAloudActions } from "../hooks/useChatSpeech";
import type { ConversationCache, ScrollAnchor } from "../lib/conversationCache";
import { haptics } from "../lib/haptics";
import { useReducedMotion } from "../lib/reducedMotion";
import { useApp, useConversationCache as useProviderConversationCache } from "../providers/AppProvider";
import { LongPressMenu } from "../ui/LongPressMenu";
import { bezier, LoadingDots, toast, uiFont, useTokens } from "../ui/Primitives";
import {
  ActionIcon,
  AppText,
  Button,
  ErrorNotice,
} from "./ScreenChrome";
import { ArtifactCards } from "./Artifacts";
import { Activity } from "./Activity";
import { describeWorkStatus } from "../../../shared/conversation/processHeader";
import { runEnd as runEndOf } from "../../../shared/botDecisions";
import { ArtifactMarkdown } from "./ArtifactMarkdown";
import { ProcessElapsed } from "./ProcessElapsed";

type Row = {
  key: string;
  message: Message;
  snapshot?: Snapshot;
  /** Bubble layouts: a date separator above this row. */
  separator?: boolean;
  /** Same sender as the row above (4pt gap, no repeated name). */
  continued?: boolean;
  /** Last row of this sender's run (group avatar). */
  runEnd?: boolean;
  card?: RunCard;
};
export type { RunCard };
type ProcessReadingChange = (runId: string, reading: boolean, interaction?: boolean) => void;
type Disclosure = Record<string, boolean | undefined>;

const BOTTOM_THRESHOLD = 130;
const COPIED_MS = 1500;

function projectRows(messages: Message[], run: Snapshot | null, bubbles: boolean, cards: readonly RunCard[] = []): Row[] {
  const rows: Row[] = projectChatMessages(messages, run).filter((message) => message.role !== 'system').map((message) => ({
    key: chatMessageKey(message), message,
    snapshot: message.role === 'assistant' && message.run_id === run?.run_id ? run ?? undefined : undefined,
  }));
  // Waits and background work on runs with no assistant row go right after the request that started them.
  for (const card of cards) {
    if (rows.some((row) => row.message.role === "assistant" && row.message.run_id === card.runId)) continue;
    const anchor = rows.findLastIndex((row) => row.message.run_id === card.runId);
    const row: Row = {
      key: `card:${card.runId}`,
      card,
      message: { id: `card:${card.runId}`, role: "assistant", content: "", run_id: card.runId, run_status: card.status, created_at: card.updatedAt ?? "" },
    };
    if (anchor < 0) rows.push(row);
    else rows.splice(anchor + 1, 0, row);
  }
  if (!bubbles) return rows;
  let previousTime: string | undefined;
  return rows.map((row, index) => {
    const at = row.message.created_at;
    const separator = !row.card && Boolean(at) && needsDateSeparator(previousTime, at);
    if (!row.card && at) previousTime = at;
    const before = rows[index - 1];
    const after = rows[index + 1];
    const sender = senderKey(row);
    const continued = !separator && Boolean(before) && senderKey(before!) === sender;
    const nextTime = after?.message.created_at;
    const nextSeparates = after && !after.card && nextTime ? needsDateSeparator(at, nextTime) : false;
    const runEnd = !after || nextSeparates || senderKey(after) !== sender;
    return { ...row, separator, continued, runEnd };
  });
}

function senderKey(row: Row) {
  if (row.card) return `card:${row.card.runId}`;
  if (row.message.role === "user") return isOriginRow(row.message) ? `origin:${row.message.id}` : "user";
  // A background routine result stands apart from the Bot's ordinary replies around it.
  if (isRoutineResult(row.message)) return `routine:${row.message.id}`;
  return `bot:${row.message.sender_id ?? ""}`;
}

/** The provider's UI cache; source tests mount with a partial provider that has no `useApp`. */
function useConversationCache(): ConversationCache | undefined {
  // Provider bindings are fixed for the process lifetime, so hook order stays stable even in partial test mocks.
  if (typeof useProviderConversationCache === "function") return useProviderConversationCache();
  return typeof useApp === "function" ? useApp().conversationCache : undefined;
}

/** `model · effort · duration`, as Web's reply meta. */
function replyMeta(message: Message) {
  const start = Date.parse(message.run_created_at ?? "");
  const end = Date.parse(message.run_updated_at ?? "");
  let duration = "";
  if (Number.isFinite(start) && Number.isFinite(end) && end >= start) {
    const seconds = Math.max(1, Math.round((end - start) / 1000));
    duration = seconds < 60
      ? t("message.seconds", { n: seconds })
      : t("message.minutes", { m: Math.floor(seconds / 60), s: seconds % 60 });
  }
  return [message.model_name, message.effort ? thinkingLevelLabel(message.effort) : "", duration].filter(Boolean).join(" · ");
}

type Props = {
  /** Conversation cache key: restores scroll position and process disclosures across switches and recycling. */
  sessionKey?: string;
  messages: Message[];
  run: Snapshot | null;
  hasOlder: boolean;
  loadingOlder: boolean;
  loadOlder: () => Promise<void>;
  refreshing: boolean;
  onRefresh: () => void;
  resume: (answer: string) => Promise<unknown>;
  onRetry?: (message: Message) => Promise<void>;
  onEdit?: (message: Message) => void;
  footer?: React.ReactElement | null;
  /** Opens the live Computer view from a running computer step or a permission request. */
  onOpenComputer?: () => void;
  bottomInset?: number;
  readAloud?: ReadAloudActions;
  /** Bot and group chats: bubbles, receipts and sender identity. Ordinary Sessions omit it. */
  presentation?: BotChatPresentation;
  /** Waits and background work on runs other than `run` (session head `bot_runs`, group rows). */
  runCards?: readonly RunCard[];
  /** Answers a wait on any run of this chat. Defaults to `resume` for the current run. */
  resumeRun?: (runId: string, answer: string, waiting: WaitingInput) => Promise<unknown>;
  onStopRun?: (runId: string) => Promise<unknown>;
  /** Rendered when there are no rows yet (Bot empty chat). */
  empty?: React.ReactElement | null;
};

export const ChatMessages = memo(function ChatMessages({
  sessionKey,
  messages,
  run,
  hasOlder,
  loadingOlder,
  loadOlder,
  refreshing,
  onRefresh,
  resume,
  onRetry,
  onEdit,
  footer,
  onOpenComputer,
  bottomInset = 16,
  readAloud,
  presentation,
  runCards,
  resumeRun,
  onStopRun,
  empty,
}: Props) {
  useI18n();
  const theme = useTokens();
  const cache = useConversationCache();
  const list = useRef<FlashListRef<Row>>(null);
  const atBottom = useRef(true);
  const followTail = useRef(true);
  const interacting = useRef(false);
  const followFrame = useRef<number | null>(null);
  const answerFrame = useRef<number | null>(null);
  const restoreFrame = useRef<number | null>(null);
  const processReaders = useRef(new Set<string>());
  const resumedReaders = useRef(new Set<string>());
  const initialTail = useRef(hasOlder || messages.length > 8);
  const scrollY = useRef(0);
  const pendingAnchor = useRef<Extract<ScrollAnchor, { mode: "item" }> | null>(null);
  const [showJump, setShowJump] = useState(false);
  const [readingTranscript, setReadingTranscript] = useState(false);
  const [viewportHeight, setViewportHeight] = useState(0);
  const processHeight = viewportHeight > 0 ? Math.max(48, viewportHeight - bottomInset) : undefined;
  const bubbles = Boolean(presentation);
  const rows = useMemo(() => projectRows(messages, run, bubbles, runCards), [messages, run, bubbles, runCards]);
  // Runs whose correlated peer_reply is already here: their outgoing line reads "Messaged", not "Waiting for".
  const repliedRuns = useMemo(() => new Set(messages.flatMap((message) => {
    if (message.origin !== "peer_reply") return [];
    const parsed = parsePeerReply(message.content);
    return parsed ? [parsed.requestRunId] : [];
  })), [messages]);
  const cardWaits = useMemo(() => new Map((runCards ?? []).map((card) => [card.runId, card])), [runCards]);
  const rowsRef = useRef(rows);
  rowsRef.current = rows;

  const scheduleFollow = useCallback(() => {
    if (followFrame.current !== null || !followTail.current || interacting.current || processReaders.current.size) return;
    followFrame.current = requestAnimationFrame(() => {
      followFrame.current = null;
      if (followTail.current && !interacting.current && !processReaders.current.size) list.current?.scrollToEnd({ animated: false });
    });
  }, []);

  // ---- scroll anchor persistence ----
  const saveAnchor = useCallback((anchor?: ScrollAnchor) => {
    if (!sessionKey || !cache) return;
    let next = anchor;
    if (!next) {
      if (followTail.current || atBottom.current) next = { mode: "tail" };
      else {
        const ref = list.current;
        const index = ref?.getFirstVisibleIndex?.() ?? -1;
        const row = index >= 0 ? rowsRef.current[index] : undefined;
        const layout = row ? ref?.getLayout?.(index) : undefined;
        if (!row || !layout) return;
        next = { mode: "item", rowKey: row.key, offset: Math.round(scrollY.current - (ref?.getFirstItemOffset?.() ?? 0) - layout.y) };
      }
    }
    cache.setScroll(sessionKey, next);
  }, [cache, sessionKey]);
  const tryRestore = useCallback((attempt = 0) => {
    const anchor = pendingAnchor.current;
    if (!anchor || interacting.current || restoreFrame.current !== null) return;
    const current = rowsRef.current;
    if (!current.length) return;
    const index = current.findIndex((row) => row.key === anchor.rowKey);
    if (index < 0) {
      // The anchored row is no longer in the loaded window; settle at the tail instead of guessing.
      pendingAnchor.current = null;
      followTail.current = true;
      setShowJump(processReaders.current.size > 0);
      setReadingTranscript(false);
      scheduleFollow();
      return;
    }
    restoreFrame.current = requestAnimationFrame(() => {
      restoreFrame.current = null;
      if (pendingAnchor.current !== anchor || interacting.current) return;
      const ref = list.current;
      const layout = ref?.getLayout?.(index);
      if (layout) {
        pendingAnchor.current = null;
        const offset = Math.max(0, (ref?.getFirstItemOffset?.() ?? 0) + layout.y + anchor.offset);
        ref?.scrollToOffset?.({ offset, animated: false });
        return;
      }
      if (attempt < 8) {
        tryRestore(attempt + 1);
      } else {
        // Layout never materialized within the restore budget; drop the anchor instead of fighting user input.
        pendingAnchor.current = null;
        followTail.current = true;
        setShowJump(processReaders.current.size > 0);
        setReadingTranscript(false);
        scheduleFollow();
      }
    });
  }, [scheduleFollow]);
  useLayoutEffect(() => {
    if (!sessionKey || !cache) return;
    const anchor = cache.getScroll(sessionKey);
    processReaders.current.clear();
    resumedReaders.current.clear();
    if (anchor?.mode === "item") {
      pendingAnchor.current = anchor;
      followTail.current = false;
      atBottom.current = false;
      setShowJump(true);
      setReadingTranscript(true);
    } else {
      pendingAnchor.current = null;
      followTail.current = true;
      atBottom.current = true;
      setShowJump(false);
      setReadingTranscript(false);
    }
    return () => {
      if (restoreFrame.current !== null) cancelAnimationFrame(restoreFrame.current);
      restoreFrame.current = null;
      // An unfinished restore keeps the reader's previous anchor rather than whatever the list showed meanwhile.
      if (pendingAnchor.current) cache.setScroll(sessionKey, pendingAnchor.current);
      pendingAnchor.current = null;
    };
  }, [cache, sessionKey]);
  useEffect(() => {
    tryRestore();
  }, [rows, tryRestore]);

  useEffect(() => () => {
    if (followFrame.current !== null) cancelAnimationFrame(followFrame.current);
    if (answerFrame.current !== null) cancelAnimationFrame(answerFrame.current);
  }, []);
  const onProcessReadingChange = useCallback<ProcessReadingChange>((runId, reading, interaction) => {
    if (interaction) resumedReaders.current.delete(runId);
    if (reading && !resumedReaders.current.has(runId)) processReaders.current.add(runId);
    else processReaders.current.delete(runId);
    const paused = processReaders.current.size > 0;
    if (paused && followFrame.current !== null) {
      cancelAnimationFrame(followFrame.current);
      followFrame.current = null;
    }
    setShowJump(paused || !followTail.current);
  }, []);
  const active = isActiveStatus(run?.status);
  const lastUser = messages.findLast((message) => message.role === "user");
  const editableId =
    !active && lastUser && !lastUser.id.startsWith("pending-")
      ? lastUser.id
      : undefined;
  const lastAssistantIndex = rows.findLastIndex((row) => row.message.role === "assistant");
  const retryableKey = !active && lastAssistantIndex > rows.findLastIndex((row) => row.message.role === "user")
    ? rows[lastAssistantIndex]?.key : undefined;
  const more = () => {
    if (hasOlder && !loadingOlder) void loadOlder().catch(() => undefined);
  };
  function beginScroll() {
    interacting.current = true;
    followTail.current = false;
    // The reader's own drag wins over a restore that has not landed yet.
    pendingAnchor.current = null;
    if (followFrame.current !== null) cancelAnimationFrame(followFrame.current);
    followFrame.current = null;
    setReadingTranscript(true);
  }
  function endScroll() {
    interacting.current = false;
    followTail.current = atBottom.current;
    setReadingTranscript(!atBottom.current);
    saveAnchor();
  }
  const jumpToLatest = useCallback(() => {
    void haptics.tap();
    for (const runId of processReaders.current) resumedReaders.current.add(runId);
    processReaders.current.clear();
    pendingAnchor.current = null;
    interacting.current = false;
    followTail.current = true;
    atBottom.current = true;
    setReadingTranscript(false);
    setShowJump(false);
    saveAnchor({ mode: "tail" });
    requestAnimationFrame(() => list.current?.scrollToEnd({ animated: true }));
  }, [saveAnchor]);
  const viewAnswer = useCallback((key: string, offset: number) => {
    for (const runId of processReaders.current) resumedReaders.current.add(runId);
    processReaders.current.clear();
    pendingAnchor.current = null;
    interacting.current = false;
    followTail.current = false;
    if (followFrame.current !== null) cancelAnimationFrame(followFrame.current);
    followFrame.current = null;
    setReadingTranscript(false);
    setShowJump(false);
    if (answerFrame.current !== null) cancelAnimationFrame(answerFrame.current);
    const viewOffset = Math.max(0, offset - 4);
    answerFrame.current = requestAnimationFrame(() => {
      answerFrame.current = null;
      const index = rows.findIndex((row) => row.key === key);
      if (index < 0) return;
      saveAnchor({ mode: "item", rowKey: key, offset: viewOffset });
      void list.current?.scrollToIndex({ index, viewPosition: 0, viewOffset, animated: true });
    });
  }, [rows, saveAnchor]);
  const jumpFits = viewportHeight === 0 || viewportHeight - bottomInset >= 44;
  return (
    <BotChatProvider value={presentation ?? null}>
    <View
      style={styles.fill}
      onLayout={(event) => {
        const height = Math.round(event.nativeEvent.layout.height);
        setViewportHeight((previous) => previous === height ? previous : height);
      }}
    >
      <FlashList
        ref={list}
        data={rows}
        keyExtractor={(item) => item.key}
        getItemType={(item) => item.card ? "card" : bubbles && isOriginRow(item.message) ? "origin" : item.message.role}
        maintainVisibleContentPosition={{
          startRenderingFromBottom: initialTail.current,
          // Library auto-tail queues cannot be cancelled by process interaction.
          // Keep its stable anchors, but own following through a guarded frame.
        }}
        onContentSizeChange={() => {
          tryRestore();
          scheduleFollow();
        }}
        onScrollBeginDrag={beginScroll}
        onScrollEndDrag={endScroll}
        onMomentumScrollBegin={beginScroll}
        onMomentumScrollEnd={endScroll}
        onScroll={(event) => {
          const { contentOffset, contentSize, layoutMeasurement } =
            event.nativeEvent;
          scrollY.current = contentOffset.y;
          const bottom =
            contentSize.height - contentOffset.y - layoutMeasurement.height <
            BOTTOM_THRESHOLD;
          atBottom.current = bottom;
          if (interacting.current || bottom) followTail.current = bottom;
          const show = !followTail.current || processReaders.current.size > 0;
          setReadingTranscript((current) => current === !followTail.current ? current : !followTail.current);
          setShowJump((current) => current === show ? current : show);
        }}
        scrollEventThrottle={64}
        onStartReached={more}
        onStartReachedThreshold={0.15}
        refreshing={refreshing}
        onRefresh={onRefresh}
        keyboardDismissMode="interactive"
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{
          paddingHorizontal: theme.space["4"] + 2,
          paddingTop: theme.space["3"] + 2,
          paddingBottom: bottomInset,
        }}
        ListHeaderComponent={
          hasOlder ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("chat.earlierMessages")}
              accessibilityState={{ busy: loadingOlder }}
              disabled={loadingOlder}
              onPress={more}
              style={[styles.older, { gap: theme.space["2"], minHeight: theme.scaledControl.touch }]}
            >
              <AppText size={theme.scaledType.xs} style={{ color: theme.colors.subtle, fontFamily: uiFont(theme) }}>
                {t("chat.earlierMessages")}
              </AppText>
              {loadingOlder ? <LoadingDots color={theme.colors.subtle} /> : null}
            </Pressable>
          ) : null
        }
        ListFooterComponent={footer}
        ListEmptyComponent={empty}
        renderItem={({ item }) => {
          const message = item.message;
          const separator = item.separator ? <DateSeparator at={message.created_at} /> : null;
          if (item.card) {
            return <RunCardRow card={item.card} onResume={(answer, waiting) => resumeRun ? resumeRun(item.card!.runId, answer, waiting) : resume(answer)}
              onStop={onStopRun} onOpenComputer={onOpenComputer} />;
          }
          if (message.role === "user") {
            if (bubbles && isOriginRow(message)) return <>{separator}<OriginRow message={message} /></>;
            return (
              <>
                {separator}
                <UserBubble
                  message={message}
                  bubble={bubbles}
                  continued={item.continued}
                  onEdit={message.id === editableId ? onEdit : undefined}
                />
              </>
            );
          }
          const card = message.run_id ? cardWaits.get(message.run_id) : undefined;
          return (
            <>
              {separator}
              {bubbles && isRoutineResult(message) ? <RoutineResultMeta message={message} /> : null}
              <AssistantBubble
                itemKey={item.key}
                message={message}
                snapshot={item.snapshot}
                sessionKey={sessionKey}
                cache={cache}
                onResume={card && message.run_id && resumeRun
                  ? (answer: string) => card.waiting ? resumeRun(message.run_id!, answer, card.waiting) : resume(answer)
                  : resume}
                extraWaiting={card?.waiting}
                extraDecisions={card?.decisions}
                onRetry={item.key === retryableKey ? onRetry : undefined}
                onOpenComputer={onOpenComputer}
                processHeight={processHeight}
                onProcessReadingChange={onProcessReadingChange}
                readingTranscript={readingTranscript}
                onViewAnswer={(offset) => viewAnswer(item.key, offset)}
                speechEnabled={readAloud?.enabled}
                speechBlocked={readAloud?.blocked}
                speechStatus={readAloud?.status?.id === item.key ? readAloud?.status : undefined}
                onReadAloud={readAloud?.toggle}
                bubble={bubbles}
                continued={item.continued}
                runEnd={item.runEnd}
                replied={Boolean(message.run_id && repliedRuns.has(message.run_id))}
              />
            </>
          );
        }}
      />
      <JumpPill visible={showJump && jumpFits} bottom={bottomInset + theme.space["2"]} onPress={jumpToLatest} />
    </View>
    </BotChatProvider>
  );
});

/** Floating "back to latest" pill: springs in, fades out; presence is instant under reduced motion. */
const JumpPill = memo(function JumpPill({ visible, bottom, onPress }: { visible: boolean; bottom: number; onPress: () => void }) {
  const theme = useTokens();
  const reduced = useReducedMotion();
  const shown = useSharedValue(visible ? 1 : 0);
  useEffect(() => {
    shown.value = reduced
      ? (visible ? 1 : 0)
      : visible
        ? withSpring(1, theme.motion.springs.settle)
        : withTiming(0, { duration: theme.motion.fast, easing: bezier(theme.motion.easeOut) });
  }, [reduced, shown, theme.motion.easeOut, theme.motion.fast, theme.motion.springs.settle, visible]);
  const motion = useAnimatedStyle(() => ({
    opacity: Math.min(1, shown.value),
    transform: [{ translateY: (1 - shown.value) * 10 }, { scale: 0.9 + 0.1 * shown.value }],
  }));
  return (
    <Animated.View
      pointerEvents={visible ? "box-none" : "none"}
      accessibilityElementsHidden={!visible}
      importantForAccessibility={visible ? "auto" : "no-hide-descendants"}
      style={[styles.jumpLayer, { bottom, right: theme.space["4"] }, motion]}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t("chat.latestMessages")}
        onPress={onPress}
        style={({ pressed }) => [styles.jump, {
          width: theme.scaledControl.touch,
          height: theme.scaledControl.touch,
          borderRadius: theme.radius.pill,
          backgroundColor: pressed ? theme.colors.hover : theme.colors.raised,
          borderColor: theme.colors.lineStrong,
          boxShadow: theme.shadow.pop,
        }]}
      >
        <ArrowDown size={18} strokeWidth={2} color={theme.colors.ink} />
      </Pressable>
    </Animated.View>
  );
});

function copyWithFeedback(text: string) {
  return Clipboard.setStringAsync(text).then(() => {
    void haptics.tap();
    toast(t("common.copied"), { icon: "check" });
  });
}

const UserBubble = memo(function UserBubble({
  message,
  onEdit,
  bubble = false,
  continued = false,
}: {
  message: Message;
  onEdit?: Props["onEdit"];
  bubble?: boolean;
  continued?: boolean;
}) {
  useI18n();
  const theme = useTokens();
  const presentation = useBotChat();
  const shape = theme.userMessage;
  const width = bubble ? "82%" as const : `${shape.maxWidth}%` as const;
  const items = [
    { key: "copy", title: t("common.copy"), icon: Copy, onPress: () => void copyWithFeedback(message.content).catch(() => undefined) },
    ...(onEdit ? [{ key: "edit", title: t("chat.editMessage"), icon: Pencil, onPress: () => onEdit(message) }] : []),
  ];
  if (bubble && presentation) {
    return (
      <View style={[styles.userRow, { marginTop: continued ? 4 : theme.space["3"] + 2 }]}>
        <View style={{ maxWidth: width, width: message.attachments?.length ? width : undefined, alignItems: "flex-end" }}>
          <ArtifactCards files={message.attachments} />
          <LongPressMenu label={message.content} items={items}>
            <UserBubbleFill message={message} presentation={presentation} />
          </LongPressMenu>
          <HandoffContext message={message} />
        </View>
      </View>
    );
  }
  return (
    <View style={[styles.userRow, { marginTop: theme.space["3"] + 2, marginBottom: theme.space["4"] + 2 }]}>
      <View
        style={{
          maxWidth: width,
          width: message.attachments?.length ? width : undefined,
          alignItems: "flex-end",
        }}
      >
        <ArtifactCards files={message.attachments} />
        <LongPressMenu label={message.content} items={items}>
          <View style={{
            backgroundColor: theme.colors.userFill,
            borderRadius: shape.radius,
            borderBottomRightRadius: shape.tailRadius,
            paddingHorizontal: shape.padX,
            paddingVertical: shape.padY,
            borderWidth: shape.ring ? StyleSheet.hairlineWidth : 0,
            borderColor: theme.colors.lineStrong,
          }}>
            <AppText size={theme.scaledType.prose + shape.textBoost} style={{ color: theme.colors.userInk }}>{message.content}</AppText>
          </View>
        </LongPressMenu>
      </View>
    </View>
  );
});

/** A group sender's name in its body colour (Quiet); pale bodies fall back to ink so the name stays readable. */
function botTextColor(theme: ReturnType<typeof useTokens>, bot: { id: string; avatar?: string | null }) {
  const body = (theme.bots as Record<string, { body: string }>)[botAvatar(bot).color]?.body;
  if (!body || !/^#[0-9a-f]{6}$/i.test(body)) return theme.colors.ink2;
  const value = parseInt(body.slice(1), 16);
  const lightness = (0.299 * (value >> 16) + 0.587 * ((value >> 8) & 255) + 0.114 * (value & 255)) / 255;
  return (theme.dark ? lightness < 0.3 : lightness > 0.82) ? theme.colors.ink2 : body;
}

/** Copy action whose icon flashes to a check after a successful copy. */
function CopyAction({ content, onCopied }: { content: string; onCopied?: () => void }) {
  const theme = useTokens();
  const reduced = useReducedMotion();
  const [copied, setCopied] = useState(false);
  const pulse = useSharedValue(1);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);
  const motion = useAnimatedStyle(() => ({ transform: [{ scale: pulse.value }] }));
  async function copy() {
    await copyWithFeedback(content);
    onCopied?.();
    setCopied(true);
    if (!reduced) pulse.value = withSequence(withTiming(0.82, { duration: theme.motion.fast }), withSpring(1, theme.motion.springs.press));
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setCopied(false), COPIED_MS);
  }
  return (
    <Animated.View style={motion}>
      <ActionIcon
        icon={copied ? Check : Copy}
        label={t("chat.copyReply")}
        size={17}
        color={copied ? theme.colors.ink : theme.colors.muted}
        style={actionStyle(theme)}
        onPress={() => void copy().catch(() => undefined)}
      />
    </Animated.View>
  );
}

function actionStyle(theme: ReturnType<typeof useTokens>) {
  return { width: 40, height: 40, borderRadius: theme.radius.md };
}

const AssistantBubble = memo(function AssistantBubble({
  itemKey,
  message,
  snapshot,
  sessionKey,
  cache,
  onResume,
  onRetry,
  onOpenComputer,
  processHeight,
  onProcessReadingChange,
  readingTranscript = false,
  onViewAnswer,
  speechEnabled,
  speechBlocked,
  speechStatus,
  onReadAloud,
  extraWaiting,
  extraDecisions,
  bubble = false,
  continued = false,
  runEnd = true,
  replied = false,
}: {
  itemKey: string;
  message: Message;
  snapshot?: Snapshot;
  sessionKey?: string;
  cache?: ConversationCache;
  onResume: Props["resume"];
  onRetry?: Props["onRetry"];
  onOpenComputer?: () => void;
  processHeight?: number;
  onProcessReadingChange: ProcessReadingChange;
  readingTranscript?: boolean;
  onViewAnswer?: (offset: number) => void;
  speechEnabled?: boolean;
  speechBlocked?: boolean;
  speechStatus?: ReadAloudActions["status"];
  onReadAloud?: ReadAloudActions["toggle"];
  /** A wait on this run reported outside its snapshot (session head `bot_runs`, group rows). */
  extraWaiting?: WaitingInput;
  /** Decisions of this run reported outside its snapshot and row (a settled run card). */
  extraDecisions?: RunDecision[];
  bubble?: boolean;
  continued?: boolean;
  runEnd?: boolean;
  replied?: boolean;
}) {
  useI18n();
  const theme = useTokens();
  const chatPresentation = useBotChat();
  const [error, setError] = useState<DisplayError>("");
  const runId = message.run_id;
  // Disclosure choices live in the conversation cache so they survive cell recycling and conversation switches.
  const persist = sessionKey && runId && cache ? { cache, sessionKey, runId } : null;
  const [historyOpen, setHistoryOpen] = useState(() => Boolean(persist && persist.cache.getRunDisclosure(persist.sessionKey, persist.runId)?.historyOpen));
  const [nodes, setNodes] = useState<Disclosure>(() => ({ ...(persist ? persist.cache.getRunDisclosure(persist.sessionKey, persist.runId)?.nodes : undefined) }));
  const reading = useRef(false);
  const provided = snapshot && snapshot.run_id === runId ? snapshot : null;
  const detail = useRunDetail(runId ?? "", provided, message.run_status, historyOpen);
  const saved = detail.snapshot;
  const historyLoading = detail.loading;
  const presentation = messagePresentation(message, saved);
  const { needsTerminal, snapshot: current, fallback: bodyFallback, copyText: content } = presentation;
  const status = current?.status ?? message.run_status;
  const active = isActiveStatus(status);
  const display = current;
  const speechText = speechEnabled ? messagePresentation(message, provided).copyText : "";
  const speaking = speechStatus?.phase === "loading" || speechStatus?.phase === "playing";
  const files = current?.artifacts ?? message.attachments;
  const process = Boolean(current || message.has_process || message.step_count || message.has_reasoning ||
    status === "failed" || status === "interrupted" || status === "cancelled");
  const meta = !active ? replyMeta(message) : "";
  const persistKey = persist ? `${persist.sessionKey}\u0000${persist.runId}` : "";
  const lastPersistKey = useRef(persistKey);
  useEffect(() => {
    if (lastPersistKey.current === persistKey) return;
    lastPersistKey.current = persistKey;
    const savedRecord = persist ? persist.cache.getRunDisclosure(persist.sessionKey, persist.runId) : undefined;
    setHistoryOpen(Boolean(savedRecord?.historyOpen));
    setNodes({ ...(savedRecord?.nodes ?? {}) });
  }, [persistKey]); // eslint-disable-line react-hooks/exhaustive-deps
  const changeDisclosure = useCallback((id: string, open: boolean | undefined) => {
    setNodes((previous) => previous[id] === open ? previous : { ...previous, [id]: open });
    if (!persist) return;
    if (open === undefined) persist.cache.clearRunDisclosureNode(persist.sessionKey, persist.runId, id);
    else persist.cache.setRunDisclosure(persist.sessionKey, persist.runId, { nodeId: id, nodeOpen: open });
  }, [persistKey]); // eslint-disable-line react-hooks/exhaustive-deps
  const readingChange = useCallback((isReading: boolean, interaction?: boolean) => {
    if (reading.current === isReading && !interaction) return;
    reading.current = isReading;
    if (runId) {
      if (interaction) onProcessReadingChange(runId, isReading, true);
      else onProcessReadingChange(runId, isReading);
    }
  }, [runId, onProcessReadingChange]);
  useEffect(() => () => {
    if (reading.current) readingChange(false);
  }, [readingChange]);
  function loadHistory() {
    setHistoryOpen(true);
    if (persist) persist.cache.setRunDisclosure(persist.sessionKey, persist.runId, { historyOpen: true });
    detail.retry();
  }
  function retry() {
    if (!onRetry) return;
    void haptics.tap();
    void onRetry({ ...message, content }).catch((reason) => setError(errorForDisplay(reason, "error.retry")));
  }
  const xs = { color: theme.colors.subtle, fontFamily: uiFont(theme), fontVariant: ["tabular-nums" as const] };
  const waitingNow = provided?.waiting_input && status === "waiting_user" ? provided.waiting_input : extraWaiting;
  // The server's record of this run's settled waits; the live snapshot may be ahead of the row.
  const recorded = useMemo(() => [provided?.decisions, saved?.decisions, message.decisions, extraDecisions],
    [provided?.decisions, saved?.decisions, message.decisions, extraDecisions]);
  // A cancelled run whose last recorded decision expired reads as expired; a person's Stop stays "Stopped".
  const expired = recorded.some((list) => runEndOf(status, list) === "expired");
  const group = chatPresentation?.kind === "group";
  const sender = chatPresentation
    ? group ? botIdentity(chatPresentation, message.sender_id, t("bot.anotherBot")) : chatPresentation.self
    : undefined;
  const failureLine = (status === "failed" || status === "interrupted") && (
    <View style={[styles.row, { gap: theme.space["3"], marginTop: theme.space["2"] }]}>
      <AppText size={theme.scaledType.sm} style={{ color: theme.colors.danger, flexShrink: 1 }}>
        {files?.length
          ? t("error.runFilesAvailable")
          : content.trim() ? t("error.replyPartial") : t("error.replyFailed")}
      </AppText>
      {onRetry && <Pressable accessibilityRole="button" accessibilityLabel={t("common.retry")} onPress={retry}
        hitSlop={{ top: 6, bottom: 6 }} style={styles.textAction}>
        <AppText size={theme.scaledType.sm} weight="medium" style={{ color: theme.colors.ink, fontFamily: uiFont(theme, "medium") }}>
          {t("common.retry")}</AppText>
      </Pressable>}
    </View>
  );
  const bubbleMenu = [
    ...(content ? [{ key: "copy", title: t("common.copy"), icon: Copy, onPress: () => void copyWithFeedback(content).catch(() => undefined) }] : []),
    ...(content ? [{ key: "share", title: t("chat.shareReply"), icon: Share2, onPress: () => void Share.share({ message: content }) }] : []),
    ...(speechText && onReadAloud ? [{ key: speaking ? "stopSpeak" : "speak", title: t(speaking ? "speech.stopReading" : "speech.readAloud"), icon: speaking ? Square : Volume2,
      onPress: () => onReadAloud(itemKey, speechText) }] : []),
    ...(group && chatPresentation?.onReply && runId ? [{ key: "reply", title: t("bot.reply"), icon: Reply, onPress: () => chatPresentation?.onReply?.(message) }] : []),
    ...(group && process && runId && chatPresentation?.processVisible ? [{ key: "process", title: t(historyOpen ? "bot.hideProcess" : "bot.showProcess"), icon: ListTree,
      onPress: () => {
        if (historyOpen) {
          setHistoryOpen(false);
          if (persist) persist.cache.setRunDisclosure(persist.sessionKey, persist.runId, { historyOpen: false });
        } else loadHistory();
      } }] : []),
  ];
  const copyLabel = content || sender?.name || "";
  const bubbleFrame = (content: React.ReactNode, wide = false, key?: string) => (
    <LongPressMenu key={key} label={copyLabel} items={bubbleMenu}
      style={wide ? { maxWidth: "82%", width: "100%" } : { maxWidth: "82%" }}>
      <View style={{
        backgroundColor: theme.colors.bubbleInFill,
        borderColor: theme.colors.bubbleInRing,
        borderWidth: theme.flags.monoUi ? StyleSheet.hairlineWidth : 0,
        borderRadius: theme.radius.bubble,
        paddingHorizontal: 14,
        paddingVertical: 10,
      }}>{content}</View>
    </LongPressMenu>
  );
  const processView = process && (display ? (
    <Activity snapshot={display} expired={expired} defaultExpanded={historyOpen} availableHeight={processHeight} onReadingChange={readingChange}
      readingTranscript={readingTranscript} onViewAnswer={onViewAnswer} onOpenComputer={onOpenComputer}
      disclosure={persist ? nodes : undefined} onDisclosureChange={persist ? changeDisclosure : undefined}
      wrapProse={bubble && chatPresentation ? (content, key) => <View style={styles.bubbleSlot}>{bubbleFrame(content, true, key)}</View> : undefined} />
  ) : (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ busy: historyLoading }}
      onPress={() => void loadHistory()}
      style={({ pressed }) => [styles.history, { gap: theme.space["2"], marginBottom: theme.space["2"], opacity: pressed ? 0.6 : 1 }]}
    >
      <AppText size={theme.scaledType.sm} style={{ color: theme.colors.muted, fontFamily: uiFont(theme) }}>
        {message.run_status === "completed" ? t("status.completed") : message.run_status === "cancelled" ? t(expired ? "status.expired" : "status.stopped") : message.run_status === "failed" || message.run_status === "interrupted" ? t("status.incomplete") : t("process.history")}{message.step_count ? ` ${t("process.steps", { count: message.step_count })}` : ""}
      </AppText>
      <ProcessElapsed createdAt={message.run_created_at} updatedAt={message.run_updated_at} active={active} />
      {historyLoading ? <LoadingDots color={theme.colors.subtle} /> : null}
    </Pressable>
  ));
  if (bubble && chatPresentation) {
    // With the administrator's process policy off, only the public reply, status, cards and errors render.
    const hideProcess = !chatPresentation.processVisible;
    // Group chats show the process only on request; a single Bot's chat keeps its timeline above the bubble.
    const showProcess = !hideProcess && (!group || historyOpen);
    const bodyText = hideProcess ? content : bodyFallback;
    const wide = /```|\n\|.*\|/.test(bodyText ?? "");
    const typing = active && status !== "waiting_user" && !bodyText && (hideProcess || group || !display);
    const work = hideProcess && status !== "running" && status !== "waiting_user" ? describeWorkStatus({ status, waitingKind: waitingNow?.kind, resource: current?.resource, expired }) : null;
    // A finished group turn with nothing to show (no text, files, wait or receipt) is not drawn at all.
    if (group && !showProcess && !bodyText && !typing && !waitingNow && !files?.length && !hasDecisions(runId, ...recorded) &&
      status !== "failed" && status !== "interrupted" && !work) return null;
    return (
      <View style={[styles.assistant, { marginTop: continued ? 4 : theme.space["3"] + 2 }]}>
        {group && sender && !continued ? (
          <AppText size={theme.scaledType.xs} weight="medium" numberOfLines={1}
            style={{ marginLeft: 32 + 4, marginBottom: 4, fontFamily: uiFont(theme, "medium"),
              color: theme.flags.botTint ? botTextColor(theme, sender) : theme.colors.ink2 }}>{sender.name}</AppText>
        ) : null}
        <View style={styles.bubbleRow}>
          {group ? (
            <View style={{ width: 24, marginRight: 8, marginBottom: 2 }}>
              {runEnd && sender ? <BotAvatar bot={sender} size={24} busy={active} life={active ? "live" : "static"} /> : null}
            </View>
          ) : null}
          <View style={styles.bubbleColumn}>
            {/* Settled decisions head the run they unblocked; a live wait follows the text so far. */}
            <DecisionReceipts runId={runId} recorded={recorded} bot={sender} />
            {showProcess ? <View style={{ width: "100%" }}>{processView}</View> : null}
            <OutgoingPeerLines snapshot={saved} replied={replied}
              settledRunId={runId && !active && (message.step_count || message.has_process) ? runId : undefined} />
            {bodyText || typing ? bubbleFrame(bodyText
              // Group bubbles route long-press to Reply/Copy/process; the native text selection would swallow it.
              ? <View pointerEvents={group ? "none" : "auto"}><ArtifactMarkdown content={bodyText} files={files} streaming={active} /></View>
              : <View style={{ paddingVertical: 4 }}><LoadingDots color={theme.colors.muted} /></View>, wide) : null}
            {showProcess && needsTerminal && (detail.loading || detail.failed) && (
              <View style={[styles.row, { gap: theme.space["2"], marginTop: 4 }]}>
                <AppText size={theme.scaledType.xs} style={xs}>{detail.loading ? t("process.syncing") : t("error.processSync")}</AppText>
                {detail.loading ? <LoadingDots color={theme.colors.subtle} /> : (
                  <Pressable accessibilityRole="button" accessibilityLabel={t("process.retrySync")} onPress={detail.retry}
                    hitSlop={{ top: 6, bottom: 6 }} style={styles.textAction}>
                    <AppText size={theme.scaledType.xs} weight="medium" style={{ color: theme.colors.ink, fontFamily: uiFont(theme, "medium") }}>{t("common.retry")}</AppText>
                  </Pressable>
                )}
              </View>
            )}
            {work ? <AppText size={theme.scaledType.xs} style={[xs, { marginTop: 4 }]} accessibilityRole="text">{work.label}</AppText> : null}
            {files?.length ? <View style={{ width: "82%", marginTop: 6 }}><ArtifactCards files={files} /></View> : null}
            {waitingNow ? <WaitingCard waiting={waitingNow} runId={runId} status={status} recorded={recorded} bot={sender} onResume={onResume} onOpenComputer={onOpenComputer} /> : null}
            {failureLine}
            {!current && <ErrorNotice error={message.run_error ? userFacingRunError(message.run_error, Boolean(files?.length), message.run_error_code) : undefined} />}
            <ErrorNotice error={error} />
            <ErrorNotice error={speechStatus?.error} />
          </View>
        </View>
      </View>
    );
  }
  return (
    <View style={[styles.assistant, { paddingBottom: theme.space["5"] + 2, paddingTop: theme.space["1"] }]}>
      {process && (display ? (
        <Activity snapshot={display} expired={expired} defaultExpanded={historyOpen} availableHeight={processHeight} onReadingChange={readingChange}
          readingTranscript={readingTranscript} onViewAnswer={onViewAnswer} onOpenComputer={onOpenComputer}
          disclosure={persist ? nodes : undefined} onDisclosureChange={persist ? changeDisclosure : undefined} />
      ) : (
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ busy: historyLoading }}
          onPress={() => void loadHistory()}
          style={({ pressed }) => [styles.history, { gap: theme.space["2"], marginBottom: theme.space["2"], opacity: pressed ? 0.6 : 1 }]}
        >
          <AppText size={theme.scaledType.sm} style={{ color: theme.colors.muted, fontFamily: uiFont(theme) }}>
            {message.run_status === "completed" ? t("status.completed") : message.run_status === "cancelled" ? t(expired ? "status.expired" : "status.stopped") : message.run_status === "failed" || message.run_status === "interrupted" ? t("status.incomplete") : t("process.history")}{message.step_count ? ` ${t("process.steps", { count: message.step_count })}` : ""}
          </AppText>
          <ProcessElapsed createdAt={message.run_created_at} updatedAt={message.run_updated_at} active={active} />
          {historyLoading ? <LoadingDots color={theme.colors.subtle} /> : null}
        </Pressable>
      ))}
      {needsTerminal && (detail.loading || detail.failed) && (
        <View style={[styles.row, { gap: theme.space["2"] }]}>
          <AppText size={theme.scaledType.xs} style={xs}>{detail.loading ? t("process.syncing") : t("error.processSync")}</AppText>
          {detail.loading ? <LoadingDots color={theme.colors.subtle} /> : (
            <Pressable accessibilityRole="button" accessibilityLabel={t("process.retrySync")} onPress={detail.retry}
              hitSlop={{ top: 6, bottom: 6 }} style={styles.textAction}>
              <AppText size={theme.scaledType.xs} weight="medium" style={{ color: theme.colors.ink, fontFamily: uiFont(theme, "medium") }}>{t("common.retry")}</AppText>
            </Pressable>
          )}
        </View>
      )}
      {bodyFallback ? (
        <ArtifactMarkdown
          content={bodyFallback}
          files={files}
          streaming={active}
        />
      ) : null}
      <ArtifactCards files={files} />
      <DecisionReceipts runId={runId} recorded={recorded} />
      <WaitingCard waiting={waitingNow} runId={runId} status={status} recorded={recorded} onResume={onResume} onOpenComputer={onOpenComputer} />
      {!active && content ? (
        <View style={[styles.row, styles.actions]}>
          <CopyAction content={content} />
          <ActionIcon
            icon={Share2}
            label={t("chat.shareReply")}
            size={17}
            color={theme.colors.muted}
            style={actionStyle(theme)}
            onPress={() => void Share.share({ message: content })}
          />
          {speechText && onReadAloud && (
            <ActionIcon
              icon={speechStatus?.phase === "loading" ? LoaderCircle : speaking ? Square : Volume2}
              label={t(speechStatus?.phase === "loading" ? "speech.stopPreparing" : speaking ? "speech.stopReading" : "speech.readAloud")}
              size={17}
              color={speaking ? theme.colors.ink : theme.colors.muted}
              style={actionStyle(theme)}
              disabled={speechBlocked}
              selected={speaking}
              onPress={() => onReadAloud(itemKey, speechText)}
            />
          )}
          {onRetry && <ActionIcon
            icon={RotateCcw}
            label={t("chat.regenerate")}
            size={17}
            color={theme.colors.muted}
            style={actionStyle(theme)}
            onPress={retry}
          />}
          {meta ? (
            <AppText numberOfLines={1} size={theme.scaledType.xs} style={[xs, styles.meta, { marginLeft: theme.space["2"] }]}>{meta}</AppText>
          ) : null}
        </View>
      ) : null}
      {(status === "failed" || status === "interrupted") && (
        <View style={[styles.row, { gap: theme.space["3"], marginTop: theme.space["2"] }]}>
          <AppText size={theme.scaledType.sm} style={{ color: theme.colors.danger, flexShrink: 1 }}>
            {files?.length
              ? t("error.runFilesAvailable")
              : content.trim() ? t("error.replyPartial") : t("error.replyFailed")}
          </AppText>
          {onRetry && <Pressable accessibilityRole="button" accessibilityLabel={t("common.retry")} onPress={retry}
            hitSlop={{ top: 6, bottom: 6 }} style={styles.textAction}>
            <AppText size={theme.scaledType.sm} weight="medium" style={{ color: theme.colors.ink, fontFamily: uiFont(theme, "medium") }}>
              {t("common.retry")}</AppText>
          </Pressable>}
        </View>
      )}
      {!current && <ErrorNotice error={message.run_error ? userFacingRunError(message.run_error, Boolean(files?.length), message.run_error_code) : undefined} />}
      <ErrorNotice error={error} />
      <ErrorNotice error={speechStatus?.error} />
    </View>
  );
});

export { WaitingCard } from "../bots/chat/WaitingCard";

const styles = StyleSheet.create({
  fill: { flex: 1 },
  row: { flexDirection: "row", alignItems: "center" },
  wrap: { flexDirection: "row", flexWrap: "wrap", alignItems: "center" },
  older: { flexDirection: "row", alignItems: "center", justifyContent: "center" },
  userRow: {
    alignItems: "flex-end",
    width: "100%",
    maxWidth: 780,
    alignSelf: "center",
  },
  assistant: {
    width: "100%",
    maxWidth: 780,
    alignSelf: "center",
  },
  history: { minHeight: 34, flexDirection: "row", alignItems: "center" },
  actions: { marginLeft: -8, marginTop: 1, minHeight: 44 },
  meta: { flexShrink: 1 },
  textAction: { minHeight: 44, minWidth: 44, alignItems: "center", justifyContent: "center" },
  jumpLayer: { position: "absolute" },
  jump: {
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
  },
  bubbleRow: { flexDirection: "row", alignItems: "flex-end", width: "100%" },
  bubbleSlot: { width: "100%", alignItems: "flex-start", marginVertical: 2 },
  bubbleColumn: { flex: 1, minWidth: 0, alignItems: "flex-start" },
});
