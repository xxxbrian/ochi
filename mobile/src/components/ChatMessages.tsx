import { errorForDisplay, type DisplayError } from "../lib/errors";
import { t, thinkingLevelLabel, useI18n } from "../lib/i18n";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  Pressable,
  Share,
  StyleSheet,
  TextInput,
  View,
} from "react-native";
import Animated, { useAnimatedStyle, useSharedValue, withSequence, withSpring, withTiming } from "react-native-reanimated";
import {
  ArrowDown,
  Check,
  Copy,
  LoaderCircle,
  MessageSquare,
  MonitorPlay,
  Pencil,
  RotateCcw,
  Share2,
  ShieldCheck,
  Square,
  Volume2,
} from "lucide-react-native";
import { FlashList, type FlashListRef } from "@shopify/flash-list";
import * as Clipboard from "expo-clipboard";
import type { Message, Snapshot, WaitingInput } from "../lib/types";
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
import { ArtifactMarkdown } from "./ArtifactMarkdown";
import { ProcessElapsed } from "./ProcessElapsed";

type Row = { key: string; message: Message; snapshot?: Snapshot };
type ProcessReadingChange = (runId: string, reading: boolean, interaction?: boolean) => void;
type Disclosure = Record<string, boolean | undefined>;

const BOTTOM_THRESHOLD = 130;
const COPIED_MS = 1500;

function projectRows(messages: Message[], run: Snapshot | null): Row[] {
  return projectChatMessages(messages, run).filter((message) => message.role !== 'system').map((message) => ({
    key: chatMessageKey(message), message,
    snapshot: message.role === 'assistant' && message.run_id === run?.run_id ? run ?? undefined : undefined,
  }));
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
  onRetry: (message: Message) => Promise<void>;
  onEdit: (message: Message) => void;
  /** Opens the live Computer view from a running computer step or a permission request. */
  onOpenComputer?: () => void;
  bottomInset?: number;
  readAloud?: ReadAloudActions;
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
  onOpenComputer,
  bottomInset = 16,
  readAloud,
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
  const rows = useMemo(() => projectRows(messages, run), [messages, run]);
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
        getItemType={(item) => item.message.role}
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
        renderItem={({ item }) =>
          item.message.role === "user" ? (
            <UserBubble
              key={item.key}
              message={item.message}
              onEdit={item.message.id === editableId ? onEdit : undefined}
            />
          ) : (
            <AssistantBubble
              key={item.key}
              itemKey={item.key}
              message={item.message}
              snapshot={item.snapshot}
              sessionKey={sessionKey}
              cache={cache}
              onResume={resume}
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
            />
          )
        }
      />
      <JumpPill visible={showJump && jumpFits} bottom={bottomInset + theme.space["2"]} onPress={jumpToLatest} />
    </View>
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
}: {
  message: Message;
  onEdit?: Props["onEdit"];
}) {
  useI18n();
  const theme = useTokens();
  const shape = theme.userMessage;
  const width = `${shape.maxWidth}%` as const;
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
        <LongPressMenu label={message.content} items={[
          { key: "copy", title: t("common.copy"), icon: Copy, onPress: () => void copyWithFeedback(message.content).catch(() => undefined) },
          ...(onEdit ? [{ key: "edit", title: t("chat.editMessage"), icon: Pencil, onPress: () => onEdit(message) }] : []),
        ]}>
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
}) {
  useI18n();
  const theme = useTokens();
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
  return (
    <View style={[styles.assistant, { paddingBottom: theme.space["5"] + 2, paddingTop: theme.space["1"] }]}>
      {process && (display ? (
        <Activity snapshot={display} defaultExpanded={historyOpen} availableHeight={processHeight} onReadingChange={readingChange}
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
            {message.run_status === "completed" ? t("status.completed") : message.run_status === "cancelled" ? t("status.stopped") : message.run_status === "failed" || message.run_status === "interrupted" ? t("status.incomplete") : t("process.history")}{message.step_count ? ` ${t("process.steps", { count: message.step_count })}` : ""}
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
      {provided?.waiting_input && status === "waiting_user" && (
        <WaitingCard waiting={provided.waiting_input} onResume={onResume} onOpenComputer={onOpenComputer} />
      )}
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

export function WaitingCard({
  waiting,
  onResume,
  onOpenComputer,
}: {
  waiting: WaitingInput;
  onResume: (answer: string) => Promise<unknown>;
  onOpenComputer?: () => void;
}) {
  useI18n();
  const theme = useTokens();
  const [answer, setAnswer] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<DisplayError>("");
  const permission = waiting.kind === "computer_permission";
  async function resume(value: string) {
    if (!value.trim() || busy) return;
    void (value === "deny" && permission ? haptics.warning() : haptics.confirm());
    setBusy(true);
    setError("");
    try {
      await onResume(value);
    } catch (reason) {
      setError(errorForDisplay(reason, "error.send"));
      void haptics.error();
    } finally {
      setBusy(false);
    }
  }
  const HeaderIcon = permission ? ShieldCheck : MessageSquare;
  return (
    <View
      style={[styles.waiting, {
        backgroundColor: theme.colors.raised,
        borderColor: theme.colors.lineStrong,
        borderRadius: theme.radius.lg,
        boxShadow: theme.shadow.card,
        padding: theme.space["4"] - 2,
        gap: theme.space["3"] - 1,
        marginTop: theme.space["3"] - 2,
      }]}
    >
      <View style={[styles.row, { gap: theme.space["2"] }]}>
        <HeaderIcon size={16} strokeWidth={2} color={theme.colors.ink} />
        <AppText size={theme.scaledType.ui} weight="medium" accessibilityRole="header"
          style={{ color: theme.colors.ink, fontFamily: uiFont(theme, "medium") }}>
          {permission ? t("permission.useComputer") : t("status.waitingReply")}
        </AppText>
      </View>
      <AppText size={theme.scaledType.prose} style={{ color: theme.colors.ink2 }}>{waiting.question}</AppText>
      {permission ? (
        <View style={[styles.wrap, { gap: theme.space["2"] }]}>
          <Button busy={busy} onPress={() => void resume("allow_once")}>
            {t("permission.once")}</Button>
          <Button
            secondary
            disabled={busy}
            onPress={() => void resume("allow_session")}
          >
            {t("permission.session")}</Button>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("permission.deny")}
            disabled={busy}
            onPress={() => void resume("deny")}
            style={({ pressed }) => [styles.textAction, { paddingHorizontal: theme.space["3"], borderRadius: theme.radius.md, backgroundColor: pressed ? theme.colors.hover : undefined }]}
          >
            <AppText size={theme.scaledType.sm} style={{ color: theme.colors.muted, fontFamily: uiFont(theme) }}>
              {t("permission.deny")}</AppText>
          </Pressable>
          {onOpenComputer ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("computer.viewLive")}
              onPress={() => { void haptics.tap(); onOpenComputer(); }}
              style={({ pressed }) => [styles.textAction, styles.row, { gap: theme.space["1"] + 2, paddingHorizontal: theme.space["3"], borderRadius: theme.radius.md, backgroundColor: pressed ? theme.colors.hover : undefined }]}
            >
              <MonitorPlay size={15} strokeWidth={2} color={theme.colors.ink2} />
              <AppText size={theme.scaledType.sm} style={{ color: theme.colors.ink2, fontFamily: uiFont(theme) }}>
                {t("computer.viewLive")}</AppText>
            </Pressable>
          ) : null}
        </View>
      ) : (
        <>
          {waiting.options?.length ? (
            <View style={[styles.wrap, { gap: theme.space["2"] }]}>
              {waiting.options.map((option) => {
                const selected = answer === option;
                return (
                  <Pressable
                    key={option}
                    accessibilityRole="button"
                    accessibilityLabel={option}
                    accessibilityState={{ selected, disabled: busy }}
                    disabled={busy}
                    onPress={() => { void haptics.select(); setAnswer(option); }}
                    style={({ pressed }) => [styles.option, {
                      minHeight: theme.scaledControl.touch,
                      paddingHorizontal: theme.space["3"] + 2,
                      borderRadius: theme.radius.md,
                      borderColor: selected ? theme.colors.ink : theme.colors.line,
                      backgroundColor: selected ? theme.colors.active : pressed ? theme.colors.hover : theme.colors.raised,
                    }]}
                  >
                    <AppText size={theme.scaledType.sm} weight={selected ? "medium" : "regular"}
                      style={{ color: theme.colors.ink, fontFamily: uiFont(theme, selected ? "medium" : "regular") }}>
                      {option}
                    </AppText>
                  </Pressable>
                );
              })}
            </View>
          ) : null}
          <View style={[styles.row, { gap: theme.space["2"] }]}>
            <TextInput
              value={answer}
              onChangeText={setAnswer}
              editable={!busy}
              placeholder={t("chat.enterReply")}
              placeholderTextColor={theme.colors.subtle}
              returnKeyType="send"
              onSubmitEditing={() => void resume(answer)}
              style={{
                flex: 1,
                minHeight: theme.scaledControl.touch,
                paddingHorizontal: theme.space["3"],
                paddingVertical: theme.space["2"],
                borderRadius: theme.radius.md,
                borderWidth: StyleSheet.hairlineWidth,
                borderColor: theme.colors.line,
                backgroundColor: theme.colors.sunken,
                color: theme.colors.ink,
                fontSize: theme.scaledType.prose,
                fontFamily: theme.fonts.regular,
              }}
            />
            <Button
              disabled={!answer.trim()}
              busy={busy}
              onPress={() => void resume(answer)}
            >
              {t("common.continue")}</Button>
          </View>
        </>
      )}
      <ErrorNotice error={error} />
    </View>
  );
}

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
  waiting: { borderWidth: StyleSheet.hairlineWidth },
  option: { borderWidth: StyleSheet.hairlineWidth, justifyContent: "center" },
});
