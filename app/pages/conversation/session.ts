import { computed, signal } from "nsh";
import { t } from "nsh/i18n";
import type { ConversationEngine } from "ochi/core";
import { logFailure } from "../../lib/log";
import { createRunDetails } from "../../lib/runDetails";
import { transport } from "../../lib/state";
import type {
  ConversationViewModelDto,
  HeadReconciliationDto,
  MessageViewDto,
  RawMessageForMeta,
} from "../SessionChatTypes";

/** The id the engine gives the optimistic bubble of a message the server has not stored yet. */
const OPTIMISTIC_ID = "00000000-0000-0000-0000-000000000000";

export interface ConversationSessionOptions {
  /** A fetched page of recent messages was applied. */
  onMessages?: (items: RawMessageForMeta[]) => void;
  /** The head named a live run and its snapshot was applied with `action`. */
  onRunSnapshot: (runId: string, action: string) => void;
}

/**
 * One page's conversation on top of a `ConversationEngine`: the rendered view model, guarded
 * refreshes and commands, and the realtime subscriptions the page holds.
 */
export function createConversationSession(engine: ConversationEngine, options: ConversationSessionOptions) {
  const readVm = () => JSON.parse(engine.viewModel()) as ConversationViewModelDto;
  const vm = signal<ConversationViewModelDto>(readVm(), { equals: false });
  const runDetails = createRunDetails(engine);
  // The engine is unusable once disposed, but a request may still be awaiting the server.
  let disposed = false;
  const sync = () => {
    if (!disposed) vm.set(readVm());
  };

  // A submitted turn keeps its bubble until the server's history or queue carries it.
  const sentBridge = signal<{ threadId: string; runId: string; message: MessageViewDto } | null>(null);

  const messages = computed<MessageViewDto[]>(() => {
    const model = vm();
    const list = model.messages;
    const bridge = sentBridge();
    if (!bridge || bridge.threadId !== model.thread_id) return list;
    if (list.some((m) => m.role === "user" && m.run_id === bridge.runId)) return list;
    let at = list.findIndex((m) => m.role === "assistant" && m.run_id === bridge.runId);
    if (at === -1) at = list.findLastIndex((m) => m.role === "assistant" && m.is_live);
    if (at === -1) return [...list, bridge.message];
    return [...list.slice(0, at), bridge.message, ...list.slice(at)];
  });

  /** The newest optimistic user bubble; take it right after `beginSend`. */
  const optimisticMessage = () =>
    vm().messages.findLast((m) => m.role === "user" && m.id === OPTIMISTIC_ID);

  const bridgeSent = (threadId: string, runId: string, clientId: string, message: MessageViewDto) =>
    sentBridge.set({ threadId, runId, message: { ...message, key: `optimistic-${clientId}`, run_id: runId } });

  const readItems = async <T>(path: string): Promise<T[]> => {
    const { text } = await transport.requestRaw("GET", path);
    return (JSON.parse(text) as { items?: T[] }).items ?? [];
  };

  /** Fetches the head and whatever it says changed: messages, queue and the live run. */
  const refresh = async (threadId: string, force: boolean) => {
    if (disposed) return;
    const guard = engine.beginRefresh(force);
    if (!guard) return;
    sync();
    const base = `/api/v1/threads/${encodeURIComponent(threadId)}`;
    try {
      const { text } = await transport.requestRaw("GET", `${base}/head`);
      if (disposed) return;
      const plan = JSON.parse(engine.reconcileHead(guard, text, force)) as HeadReconciliationDto | null;
      sync();
      if (!plan?.accepted) return;

      const readMessages = async () => {
        const items = await readItems<RawMessageForMeta>(`${base}/messages?limit=200`);
        if (disposed || !engine.applyMessages(guard, JSON.stringify(items))) return;
        options.onMessages?.(items);
        sentBridge.set(null);
        sync();
      };
      const readQueue = async () => {
        const items = await readItems<unknown>(`${base}/queue`);
        if (disposed || !engine.applyQueue(guard, JSON.stringify(items))) return;
        if (!plan.fetch_messages) sentBridge.set(null);
        sync();
      };
      const readRun = async (runId: string) => {
        const snapshot = await transport.requestRaw("GET", `/api/v1/runs/${encodeURIComponent(runId)}`);
        if (disposed) return;
        const { action } = JSON.parse(engine.applyRunSnapshot(guard, snapshot.text)) as { action: string };
        sync();
        options.onRunSnapshot(runId, action);
      };
      // The head was read, so one failed follow-up leaves the page usable: it keeps what it had.
      const followUps = await Promise.allSettled([
        plan.fetch_messages ? readMessages() : null,
        plan.fetch_queue ? readQueue() : null,
        plan.fetch_run ? readRun(plan.fetch_run) : null,
      ]);
      for (const followUp of followUps) {
        if (followUp.status === "rejected") logFailure("Refreshing the conversation")(followUp.reason);
      }
    } catch (err) {
      if (disposed) return;
      engine.failRead(guard, err instanceof Error ? err.message : t("error.load"));
      sync();
    }
  };

  /**
   * Feeds realtime frames into the engine until the returned function runs; a terminal run
   * refreshes the thread and reports through `onTerminal`.
   */
  const bindRealtime = (onTerminal: () => void) =>
    transport.bindConversationEngine(
      engine,
      sync,
      () => {
        const tid = engine.threadId;
        if (tid) void refresh(tid, true);
        onTerminal();
      },
      (force) => {
        const tid = engine.threadId;
        if (tid) return refresh(tid, force);
      },
    );

  /**
   * Runs one guarded mutation and hands the response to `apply`. `onError` also hears a failure
   * that arrives after the page moved on, with `current` false.
   */
  const command = async (
    request: () => Promise<{ text: string }>,
    apply: (guard: string, text: string) => unknown,
    onError: (error: unknown, current: boolean) => void,
  ) => {
    const guard = engine.beginCommand();
    if (!guard) return;
    try {
      const { text } = await request();
      if (disposed) return;
      apply(guard, text);
      sync();
    } catch (error) {
      if (disposed) return;
      const current = engine.finishCommand(guard);
      sync();
      onError(error, current);
    }
  };

  const loadEarlier = async () => {
    const tid = engine.threadId;
    if (!tid) return;
    const older = engine.beginLoadOlder();
    if (!older) return;
    sync();
    const { before_message_id: before, guard } = JSON.parse(older) as { before_message_id: string; guard: unknown };
    const guardJson = JSON.stringify(guard);
    try {
      const items = await readItems<RawMessageForMeta>(
        `/api/v1/threads/${encodeURIComponent(tid)}/messages?limit=100&before=${encodeURIComponent(before)}`,
      );
      if (disposed) return;
      engine.applyOlderMessages(guardJson, JSON.stringify(items));
    } catch (err) {
      if (disposed) return;
      engine.failRead(guardJson, err instanceof Error ? err.message : t("error.load"));
    }
    sync();
  };

  // Subscriptions are keyed by ID in the transport, so only what this page followed is dropped.
  let followedThread: string | null = null;
  const followedRuns = new Set<string>();

  const followThread = (threadId: string | null) => {
    if (followedThread && followedThread !== threadId) void transport.unsubscribeThread(followedThread);
    followedThread = threadId;
    if (threadId) void transport.subscribeThread(threadId);
  };

  const followRun = (runId: string) => {
    if (followedRuns.has(runId)) return;
    followedRuns.add(runId);
    void transport.subscribeRun(runId);
  };

  const unfollowRuns = () => {
    for (const runId of followedRuns) void transport.unsubscribeRun(runId);
    followedRuns.clear();
  };

  /** Follows `runId` in place of any run followed before. */
  const followOnlyRun = (runId: string) => {
    if (followedRuns.has(runId)) return;
    unfollowRuns();
    followRun(runId);
  };

  const dispose = () => {
    disposed = true;
    followThread(null);
    unfollowRuns();
    runDetails.reset();
    engine.dispose();
  };

  return {
    vm,
    sync,
    messages,
    sentBridge,
    optimisticMessage,
    bridgeSent,
    runDetails,
    refresh,
    bindRealtime,
    command,
    loadEarlier,
    followThread,
    get followedThread() {
      return followedThread;
    },
    followRun,
    followOnlyRun,
    unfollowRuns,
    dispose,
    get disposed() {
      return disposed;
    },
  };
}
