import { t, useI18n } from "../lib/i18n";
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
  type SyntheticEvent,
} from "react";
import { ArrowDown, Check, Copy, RotateCw, Square, Volume2 } from "lucide-react";
import { isActiveStatus } from "../lib/api";
import type { Message, RunDecision, Snapshot } from "../lib/types";
import type { Bot, BotRunHead } from "../../../shared/contracts";
import { statusLabel } from "../lib/router";
import type { SpeechPlaybackStatus } from "../hooks/useSpeechPlayback";
import { chatMessageKey, projectChatMessages } from "../lib/chatProjection";
import { markdownImageUrls } from "../lib/markdown";
import { publicReply } from "../lib/runPresentation";
import { MarkdownMessage } from "./MarkdownMessage";
import { UserMessage } from "./UserMessage";
import { HistoryProcess } from "./HistoryProcess";
import { FileCards } from "./FileCards";
import { effortLabel } from "../lib/reasoningLabels";
import { SettledDecision, WaitingInputCard } from "./WaitingInputCard";
import { messageOrigin, parsePeerReply, splitHandoff } from "../../../shared/botMessages";
import { needsDateSeparator } from "../../../shared/conversation/messageTime";
import { mergeDecisions } from "../../../shared/botDecisions";
import { settledDetail, usePeerSends, type PeerSend } from "../lib/botSends";
import { DateSeparator, GroupOriginMeta, HandoffContextChip, MetaLine, PeerAskedCard, PeerReplyReceipt, RoutineMeta, RoutineResultMeta, SentReceipt } from "./bots/Receipts";
import "./thread.css";
import { LoadingDots } from "./ui/Loading";

type Props = {
  messages: Message[];
  snapshot: Snapshot | null;
  sessionId: string | null;
  onLoadOlder?: () => void;
  olderLoading?: boolean;
  onRetry?: (message: Message) => void;
  onEdit?: (message: Message) => void;
  onResume: (runId: string, answer: string, checkpointId?: string) => Promise<void>;
  botRuns?: BotRunHead[];
  bots?: Bot[];
  onStopRun?: (runId: string) => void;
  footer?: ReactNode;
  /** Bot chats: Rakazo bubbles, origin receipts and peer send lines. */
  bubbles?: boolean;
  /** Administrator Bot policy: answers and status only, no steps, tool calls or reasoning. */
  hideProcess?: boolean;
  /** The Bot whose chat this is: its identity heads waiting cards. */
  owner?: Bot;
  onOpenBot?: (id: string) => void;
  groupName?: string;
  sessionTitle?: (id: string) => string | undefined;
  speechStatus?: SpeechPlaybackStatus | null;
  readAloudDisabled?: boolean;
  onReadAloud?: (id: string, text: string) => void;
  onStopSpeech?: (id: string) => void;
};

function messageRunStatus(message?: Message, snapshot?: Snapshot | null) {
  if (message?.run_status && !isActiveStatus(message.run_status)) return message.run_status;
  return snapshot?.status ?? message?.run_status;
}

function durationText(message: Message) {
  const start = Date.parse(message.run_created_at ?? "");
  const end = Date.parse(message.run_updated_at ?? "");
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return "";
  const seconds = Math.max(1, Math.round((end - start) / 1000));
  return seconds < 60 ? t("message.seconds", { n: seconds }) : t("message.minutes", { m: Math.floor(seconds / 60), s: seconds % 60 });
}

const MessageActions = memo(function MessageActions({
  message,
  onRetry,
  onReadAloud,
  speaking,
  preparing,
  speechDisabled,
}: {
  message: Message;
  onRetry?: (message: Message) => void;
  onReadAloud?: (id: string, text: string) => void;
  speaking?: boolean;
  preparing?: boolean;
  speechDisabled?: boolean;
}) {
  useI18n();
  const [copied, setCopied] = useState(false);
  async function copy() {
    try {
      await navigator.clipboard.writeText(message.content);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      /* Copy is unavailable in an insecure browser context. */
    }
  }
  const meta = [
    message.role === "assistant" ? message.model_name : "",
    message.role === "assistant" && message.effort ? effortLabel(message.effort) : "",
    message.role === "assistant" ? durationText(message) : "",
  ].filter(Boolean).join(" · ");
  return (
    <div className="ai-actions" data-speaking={speaking || undefined}>
      <button className={`icon-btn sm${copied ? " flash" : ""}`} onClick={() => void copy()} aria-label={copied ? t("common.copied") : t("common.copy")} title={t("common.copy")}>
        {copied ? <Check className="ic" /> : <Copy className="ic" />}
      </button>
      {onReadAloud && (
        <button type="button" className={`icon-btn sm${preparing ? " btn-progress" : ""}`} aria-pressed={Boolean(speaking)}
          aria-busy={preparing || undefined}
          disabled={speechDisabled}
          onClick={() => onReadAloud(chatMessageKey(message), message.content)}
          aria-label={t(speaking ? "message.stopSpeech" : "message.readAloud")} title={t(speaking ? "message.stopSpeech" : "message.readAloud")}>
          {speaking ? <Square className="ic" /> : <Volume2 className="ic" />}
        </button>
      )}
      {onRetry && (
        <button className="icon-btn sm" onClick={() => onRetry(message)} aria-label={t("message.regenerate")} title={t("message.regenerate")}>
          <RotateCw className="ic" />
        </button>
      )}
      {meta && <span className="ai-meta tnum" title={meta}>{meta}</span>}
    </div>
  );
});

const HistoryMessage = memo(function HistoryMessage({
  message,
  snapshot,
  onRetry,
  onEdit,
  processOpen,
  onProcessOpen,
  onReadAloud,
  onStopSpeech,
  speaking,
  preparing,
  readAloudDisabled,
  bubbles,
  context,
}: {
  message: Message;
  snapshot?: Snapshot | null;
  onRetry?: (message: Message) => void;
  onEdit?: (message: Message) => void;
  processOpen?: boolean;
  onProcessOpen?: (runId: string, expanded: boolean) => void;
  onReadAloud?: (id: string, text: string) => void;
  onStopSpeech?: (id: string) => void;
  speaking: boolean;
  preparing: boolean;
  readAloudDisabled?: boolean;
  bubbles?: boolean;
  context: OriginContext;
}) {
  useI18n();
  const process =
    message.role === "assistant" &&
    message.run_id &&
    ((message.step_count ?? 0) > 0 ||
      message.has_reasoning ||
      message.has_process ||
      message.run_status ||
      (snapshot?.run_id === message.run_id && Boolean(snapshot.error)));
  const files = message.attachments;
  const runStatus = messageRunStatus(message, snapshot);
  const terminalMessage = message.run_status && !isActiveStatus(message.run_status);
  const visibleContent = terminalMessage && message.content.trim() ? message.content
    : snapshot && !isActiveStatus(runStatus) ? publicReply(snapshot)
    : snapshot ? publicReply(snapshot) : message.content;
  const messageKey = chatMessageKey(message);
  const speechText = !isActiveStatus(runStatus) && onReadAloud ? visibleContent : "";
  useLayoutEffect(() => {
    if (speaking && speechText) return () => onStopSpeech?.(messageKey);
  }, [messageKey, speaking, speechText, onStopSpeech]);
  const embeddedImages = useMemo(() => markdownImageUrls(message.content), [message.content]);
  const separateFiles = files?.filter((file) => !file.mime_type.startsWith("image/") || !embeddedImages.has(file.url));
  const embeddedFiles = files?.filter((file) => file.mime_type.startsWith("image/") && embeddedImages.has(file.url));
  if (message.role === "user") {
    const origin = messageOrigin(message);
    const sender = context.bots?.find((bot) => bot.id === message.sender_id);
    if (origin === "peer") return <PeerAskedCard message={message} sender={sender} onOpenBot={context.onOpenBot} />;
    if (origin === "peer_reply") {
      const reply = parsePeerReply(message.content);
      return <PeerReplyReceipt message={message} replier={sender} status={reply?.status ?? "unknown"} body={reply?.body ?? message.content} onOpenBot={context.onOpenBot} />;
    }
    if (origin === "routine") return <RoutineMeta message={message} name={message.origin_name} />;
    if (origin === "group") return <GroupOriginMeta message={message} name={context.groupName} />;
    const handoff = origin === "handoff" ? splitHandoff(message.content) : null;
    return (
      <>
      <UserMessage
        message={handoff ? { ...message, content: handoff.text } : message}
        onEdit={onEdit}
        onRetry={onRetry}
        attachments={message.attachments?.length ? <div className="attach-row"><FileCards files={message.attachments} variant="attachment" /></div> : null}
        mentions={context.mentionNames}
      />
      {handoff && <HandoffContextChip title={message.origin_id ? context.sessionTitle?.(message.origin_id) : undefined} excerpts={handoff.excerpts} />}
      </>
    );
  }
  const sends = message.run_id ? context.sends?.byRun.get(message.run_id) : undefined;
  // The server's record of each settled wait, plus answers sent here that it has not reported yet.
  const decisions = mergeDecisions(message.decisions, mergeDecisions(snapshot?.decisions, message.run_id ? context.decisions?.[message.run_id] : undefined));
  // Bot chats read settled detail for peer receipts; reusing it puts the folded process above its bubble.
  const detail = snapshot ?? (bubbles && message.run_id && context.sends ? settledDetail(message.run_id) : null);
  const body = (text: string, streaming: boolean) => {
    const prose = <MarkdownMessage message={{ ...message, content: text }} isStreaming={streaming} />;
    return bubbles ? <div className="bubble-in">{prose}</div> : prose;
  };
  return (
    <>
    {message.origin === "routine" && message.background && <RoutineResultMeta at={message.run_created_at ?? message.created_at} name={message.origin_name} />}
    {sends?.map((send) => <SentLine key={send.key} send={send} context={context} />)}
    {decisions.map((decision, index) => <SettledDecision key={decision.id ?? index} decision={decision} />)}
    <article className="ai-row">
      <Stack bubbles={bubbles}>
      {process ? <HistoryProcess
        key={detail ? "detail" : "summary"}
        runId={message.run_id!}
        stepCount={message.step_count ?? 0}
        hasReasoning={message.has_reasoning}
        hasProcess={message.has_process}
        status={message.run_status}
        runError={message.run_error}
        runErrorCode={message.run_error_code}
        hasArtifacts={Boolean(message.attachments?.length || snapshot?.artifacts?.length)}
        snapshot={detail}
        decisions={decisions}
        output={message.content}
        createdAt={message.run_created_at}
        updatedAt={message.run_updated_at}
        expanded={processOpen}
        onExpandedChange={(expanded) => onProcessOpen?.(message.run_id!, expanded)}
        renderBody={(text, _id, streaming) => body(text, streaming)}
        hideProcess={context.hideProcess}
      /> : null}
      {!process && visibleContent ? body(visibleContent, runStatus === "running") : null}
      <FileCards files={separateFiles} />
      <FileCards files={embeddedFiles} compactImages />
      {visibleContent && !isActiveStatus(runStatus) && (
        <MessageActions message={{ ...message, content: visibleContent }} onRetry={onRetry}
          onReadAloud={onReadAloud} speaking={speaking} preparing={preparing} speechDisabled={readAloudDisabled} />
      )}
      </Stack>
    </article>
    </>
  );
});

/** Bubble chats wrap a reply in a shrink-wrapped stack so the hover rail can sit beside the bubbles. */
function Stack({ bubbles, children }: { bubbles?: boolean; children: ReactNode }) {
  return bubbles ? <div className="bubble-stack">{children}</div> : <>{children}</>;
}

function SentLine({ send, context }: { send: PeerSend; context: OriginContext }) {
  const recipient = context.bots?.find((bot) => bot.id === send.recipientId);
  return <SentReceipt recipient={recipient} text={send.text} waiting={!context.sends!.isAnswered(send)} onOpenBot={context.onOpenBot} />;
}

type OriginContext = {
  bots?: Bot[];
  onOpenBot?: (id: string) => void;
  groupName?: string;
  sessionTitle?: (id: string) => string | undefined;
  mentionNames?: string[];
  sends?: ReturnType<typeof usePeerSends>;
  decisions?: Record<string, RunDecision[]>;
  hideProcess?: boolean;
};
const History = memo(function History({
  messages,
  latestSnapshot,
  onRetry,
  onEdit,
  processExpansion,
  onProcessOpen,
  speechStatus,
  readAloudDisabled,
  onReadAloud,
  onStopSpeech,
  bubbles,
  context,
}: {
  messages: Message[];
  latestSnapshot?: Snapshot | null;
  onRetry?: (message: Message) => void;
  onEdit?: (message: Message) => void;
  processExpansion: Record<string, boolean>;
  onProcessOpen: (runId: string, expanded: boolean) => void;
  speechStatus?: SpeechPlaybackStatus | null;
  readAloudDisabled?: boolean;
  onReadAloud?: (id: string, text: string) => void;
  onStopSpeech?: (id: string) => void;
  bubbles?: boolean;
  context: OriginContext;
}) {
  useI18n();
  let lastUser = -1,
    lastAssistant = -1;
  messages.forEach((message, index) => {
    if (message.role === "user") lastUser = index;
    if (message.role === "assistant" && message.created_at) lastAssistant = index;
  });
  const lastRetry = lastAssistant > lastUser ? lastAssistant : lastUser;
  // A turn is a user message plus the assistant messages that answer it.
  const turns: { index: number; message: Message }[][] = [];
  messages.forEach((message, index) => {
    if (message.role === "user" || !turns.length) turns.push([{ index, message }]);
    else turns[turns.length - 1].push({ index, message });
  });
  return turns.map((turn, turnIndex) => {
    const first = turn[0].message;
    const previous = turnIndex > 0 ? turns[turnIndex - 1].at(-1)?.message : undefined;
    const separator = needsDateSeparator(previous?.created_at, first.created_at) ? first.created_at : "";
    const running = turn.some(({ message }) => message.role === "assistant" && isActiveStatus(messageRunStatus(message, message.run_id === latestSnapshot?.run_id ? latestSnapshot : null)));
    return (
      <section key={chatMessageKey(turn[0].message)} className="turn" data-last={turnIndex === turns.length - 1 ? "true" : undefined} data-status={running ? "running" : undefined}>
        {separator && <DateSeparator iso={separator} />}
        {turn.map(({ index, message }) => (
          <HistoryMessage
            key={chatMessageKey(message)}
            message={message}
            snapshot={message.run_id === latestSnapshot?.run_id ? latestSnapshot : null}
            onRetry={index === lastRetry && message.run_id ? onRetry : undefined}
            onEdit={index === lastUser ? onEdit : undefined}
            processOpen={message.run_id ? processExpansion[message.run_id] : undefined}
            onProcessOpen={onProcessOpen}
            onReadAloud={onReadAloud}
            onStopSpeech={onStopSpeech}
            speaking={speechStatus?.id === chatMessageKey(message)}
            preparing={speechStatus?.id === chatMessageKey(message) && speechStatus.preparing}
            readAloudDisabled={readAloudDisabled}
            bubbles={bubbles}
            context={context}
          />
        ))}
      </section>
    );
  });
});

export function MessageList({
  messages,
  snapshot,
  sessionId,
  onLoadOlder,
  olderLoading,
  onRetry,
  onEdit,
  onResume,
  speechStatus,
  readAloudDisabled,
  onReadAloud,
  onStopSpeech,
  botRuns,
  bots,
  onStopRun,
  footer,
  bubbles = false,
  hideProcess = false,
  owner,
  onOpenBot,
  groupName,
  sessionTitle,
}: Props) {
  useI18n();
  const scrollRef = useRef<HTMLDivElement>(null);
  const columnRef = useRef<HTMLDivElement>(null);
  const shouldStick = useRef(true);
  const inspectingDetails = useRef(false);
  const userScrollUntil = useRef(0);
  const scrollFrame = useRef<number | null>(null);
  const prependScroll = useRef<{
    height: number;
    top: number;
    firstId: string;
  } | null>(null);
  const [showJump, setShowJump] = useState(false);
  const [processExpansion, setProcessExpansion] = useState<Record<string, boolean>>({});
  const layoutHeld = useRef(false);
  const onProcessOpen = useCallback((runId: string, expanded: boolean) => {
    setProcessExpansion((current) => current[runId] === expanded ? current : { ...current, [runId]: expanded });
  }, []);
  const projectedMessages = useMemo(() => projectChatMessages(messages, snapshot), [messages, snapshot]);
  const sends = usePeerSends(messages, snapshot, bubbles);
  // Answers sent from this view, until the server's run record reports them (mergeDecisions).
  const [decisions, setDecisions] = useState<Record<string, RunDecision[]>>({});
  const settle = useCallback((runId: string, decision: RunDecision) => {
    setDecisions((current) => ({ ...current, [runId]: [...(current[runId] ?? []), decision] }));
  }, []);
  const context = useMemo<OriginContext>(() => ({ bots, onOpenBot, groupName, sessionTitle, sends, decisions, hideProcess }),
    [bots, onOpenBot, groupName, sessionTitle, sends, decisions, hideProcess]);
  const currentMessage = snapshot ? messages.find((message) => message.role === "assistant" && message.run_id === snapshot.run_id) : undefined;
  const currentRunStatus = messageRunStatus(currentMessage, snapshot);
  useLayoutEffect(() => {
    shouldStick.current = true;
    inspectingDetails.current = false;
    prependScroll.current = null;
    setShowJump(false);
    setProcessExpansion({});
    setDecisions({});
  }, [sessionId]);
  const scrollToLatest = useCallback(() => {
    if (!shouldStick.current || layoutHeld.current || scrollFrame.current !== null) return;
    scrollFrame.current = requestAnimationFrame(() => {
      scrollFrame.current = null;
      const node = scrollRef.current;
      if (node && shouldStick.current && !layoutHeld.current) node.scrollTop = node.scrollHeight;
    });
  }, []);
  useEffect(() => {
    const node = scrollRef.current;
    if (!node) return;
    const preserve = (event: Event) => {
      layoutHeld.current = (event as CustomEvent).detail === "begin";
      if (layoutHeld.current && scrollFrame.current !== null) cancelAnimationFrame(scrollFrame.current);
      if (layoutHeld.current) scrollFrame.current = null;
    };
    const selectionChanged = () => {
      const selection = window.getSelection();
      if (selection && !selection.isCollapsed && (node.contains(selection.anchorNode) || node.contains(selection.focusNode))) pauseForDetails();
    };
    node.addEventListener("ochi:transcript-layout", preserve);
    document.addEventListener("selectionchange", selectionChanged);
    return () => {
      node.removeEventListener("ochi:transcript-layout", preserve);
      document.removeEventListener("selectionchange", selectionChanged);
      layoutHeld.current = false;
    };
  }, []);
  useLayoutEffect(() => {
    const previous = prependScroll.current,
      node = scrollRef.current;
    if (previous && node && messages[0]?.id !== previous.firstId) {
      node.scrollTop = previous.top + node.scrollHeight - previous.height;
      prependScroll.current = null;
    }
    scrollToLatest();
  }, [messages, snapshot?.items, snapshot?.status, scrollToLatest]);
  useEffect(() => {
    const column = columnRef.current;
    if (!column) return;
    const observer = new ResizeObserver(scrollToLatest);
    observer.observe(column);
    return () => {
      observer.disconnect();
      if (scrollFrame.current !== null)
        cancelAnimationFrame(scrollFrame.current);
      scrollFrame.current = null;
    };
  }, [scrollToLatest]);
  function userScrolling() {
    inspectingDetails.current = false;
    if (scrollRef.current) delete scrollRef.current.dataset.readerPaused;
    userScrollUntil.current = performance.now() + 400;
  }
  function pauseForDetails() {
    // Expansion changes height before ResizeObserver runs. Do not jump away
    // from what the user just opened, including browser scroll anchoring.
    inspectingDetails.current = true;
    if (scrollRef.current) scrollRef.current.dataset.readerPaused = "true";
    shouldStick.current = false;
    if (scrollFrame.current !== null) cancelAnimationFrame(scrollFrame.current);
    scrollFrame.current = null;
    setShowJump(true);
  }
  function onUserScroll(event: SyntheticEvent<HTMLDivElement>) {
    if (event.target instanceof Element && event.target.closest(".tb-out, .tb-code, .tb-plain, .tb-tree, .think-box, .steps.nested, .technical-details pre")) pauseForDetails();
    else userScrolling();
  }
  function onPointerDown(event: PointerEvent<HTMLDivElement>) {
    userScrollUntil.current = performance.now() + 400;
    if (event.target instanceof Element && event.target.closest(".proc-head, .st-head, .technical-details > summary, .tb-tech > summary, .tb-out, .tb-code, .tb-plain, .tb-tree, .think-box, .steps.nested, .technical-details pre"))
      pauseForDetails();
    else if (event.target === event.currentTarget) userScrolling();
  }
  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    const navigationKey = ["Home", "End", "PageUp", "PageDown", "ArrowUp", "ArrowDown", " "].includes(event.key);
    const innerProcess = event.target instanceof Element && event.target.closest(".tb-out, .tb-code, .tb-plain, .tb-tree, .think-box, .steps.nested, .technical-details pre");
    if (innerProcess && navigationKey) {
      pauseForDetails();
      return;
    }
    const details = event.target instanceof Element && event.target.closest(".proc-head, .st-head, .technical-details > summary, .tb-tech > summary, .tb-out, .tb-code, .tb-plain, .tb-tree, .think-box, .steps.nested, .technical-details pre");
    if (details && (event.key === "Enter" || event.key === " ")) pauseForDetails();
    else if (navigationKey) {
      userScrolling();
      if (["Home", "PageUp", "ArrowUp"].includes(event.key)) shouldStick.current = false;
    }
  }
  function onScroll() {
    const node = scrollRef.current;
    if (!node) return;
    const nearBottom =
      node.scrollHeight - node.scrollTop - node.clientHeight < 96;
    if (nearBottom && !inspectingDetails.current) shouldStick.current = true;
    else if (performance.now() < userScrollUntil.current)
      shouldStick.current = false;
    if (!shouldStick.current) node.dataset.readerPaused = "true";
    else delete node.dataset.readerPaused;
    setShowJump(!shouldStick.current);
  }
  function jumpDown() {
    inspectingDetails.current = false;
    const node = scrollRef.current;
    if (node) delete node.dataset.readerPaused;
    if (node)
      node.scrollTo({
        top: node.scrollHeight,
        behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches
          ? "auto"
          : "smooth",
      });
    shouldStick.current = true;
    setShowJump(false);
  }
  return (
    <div className="messages-region">
      <div
        className="scroller messages-scroll"
        role="region"
        aria-label={t("message.listLabel")}
        tabIndex={0}
        ref={scrollRef}
        onScroll={onScroll}
        onWheel={onUserScroll}
        onTouchMove={onUserScroll}
        onPointerDownCapture={onPointerDown}
        onKeyDownCapture={onKeyDown}
      >
        <div className="thread messages-column" ref={columnRef} data-bubbles={bubbles || undefined}>
          {onLoadOlder && (
            <button
              className="btn sm ghost older-messages"
              onClick={() => {
                shouldStick.current = false;
                const node = scrollRef.current;
                if (node && messages[0])
                  prependScroll.current = {
                    height: node.scrollHeight,
                    top: node.scrollTop,
                    firstId: messages[0].id,
                  };
                onLoadOlder();
              }}
              disabled={olderLoading}
            >
              {olderLoading ? <LoadingDots label={t("status.loading")} /> : t("message.loadEarlier")}
            </button>
          )}
          <History
            messages={projectedMessages}
            latestSnapshot={snapshot}
            onRetry={onRetry}
            onEdit={onEdit}
            processExpansion={processExpansion}
            onProcessOpen={onProcessOpen}
            speechStatus={speechStatus}
            readAloudDisabled={readAloudDisabled}
            onReadAloud={onReadAloud}
            onStopSpeech={onStopSpeech}
            bubbles={bubbles}
            context={context}
          />
          {snapshot?.waiting_input && currentRunStatus === "waiting_user" && (
            <WaitingInputCard
              key={snapshot.waiting_input.id ?? `${snapshot.run_id}:${snapshot.waiting_input.kind ?? "question"}:${snapshot.waiting_input.question}`}
              waiting={snapshot.waiting_input}
              runId={snapshot.run_id}
              onResume={onResume}
              bot={owner}
              onSettled={settle}
            />
          )}
          {botRuns?.filter((run) => run.run_id !== snapshot?.run_id).map((run) =>
            run.waiting_input ? <WaitingInputCard key={run.waiting_input.id ?? run.run_id} waiting={run.waiting_input}
              runId={run.run_id} onResume={onResume} bot={owner} onSettled={settle} />
              : <MetaLine key={run.run_id} live>
                <span>{t(run.origin === "routine" ? "bot.routineRunning" : run.origin === "peer" ? "bot.peerRunning" : run.origin === "group" ? "bot.groupRunning" : "bot.workingBackground")}</span>
                <span className="meta-sep">·</span><span>{statusLabel(run.status)}</span>
                <button type="button" className="btn ghost sm meta-stop" onClick={() => onStopRun?.(run.run_id)}>{t("common.stop")}</button>
              </MetaLine>
          )}
          {footer}
        </div>
      </div>
      {showJump && (
        <button className="icon-btn jump-latest" aria-label={t("message.latest")} onClick={jumpDown}>
          <ArrowDown className="ic" />
        </button>
      )}
    </div>
  );
}
