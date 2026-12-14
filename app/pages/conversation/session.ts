import { computed, signal } from "nsh";
import { t } from "nsh/i18n";
import type { ConversationEngine } from "ochi/core";
import { logFailure } from "../../lib/log";
import { createRunDetails } from "../../lib/runDetails";
import { transport } from "../../lib/state";
import { OchiApiError, type StreamActionResult } from "../../lib/transport";
import type {
  ConversationViewModelDto,
  MessageViewDto,
  RawMessageForMeta,
} from "../SessionChatTypes";

/** The id the engine gives the optimistic bubble of a message the server has not stored yet. */
const OPTIMISTIC_ID = "00000000-0000-0000-0000-000000000000";

export interface ConversationSessionOptions {
  /** A fetched page of recent messages was applied. */
  onMessages?: (items: RawMessageForMeta[]) => void;
  onTerminal: () => void;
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
  let frame: number | undefined;
  const sync = () => {
    if (disposed) return;
    if (frame !== undefined) cancelAnimationFrame(frame);
    frame = undefined;
    vm.set(readVm());
    if (pendingHead) void reconcile();
  };
  const scheduleSync = () => {
    if (frame === undefined) frame = requestAnimationFrame(sync);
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

  let followedThread: string | null = null;
  let stopThread: (() => void) | undefined;
  let followedRun: string | undefined;
  let stopRun: (() => void) | undefined;
  let pendingHead: string | undefined;
  let reading = false;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let readFailures = 0;
  let dirtyMessages = false;
  let dirtyQueue = false;
  let generation = 0;

  const unfollowRuns = () => {
    stopRun?.();
    stopRun = undefined;
    followedRun = undefined;
  };

  const followOnlyRun = (runId: string) => {
    if (runId === followedRun) return;
    unfollowRuns();
    followedRun = runId;
    stopRun = transport.watchEvents(`/api/v1/runs/${encodeURIComponent(runId)}/events`, (data) => {
      const { action } = JSON.parse(engine.applyStreamFrame(data)) as StreamActionResult;
      if (action === "needs_snapshot") return "snapshot";
      if (action === "terminal") {
        unfollowRuns();
        sync();
        options.onTerminal();
        return "stop";
      }
      if (action === "updated") scheduleSync();
    }, (connected) => {
      if (connected) engine.markStreamConnected();
      else engine.markStreamDisconnected();
      scheduleSync();
    });
  };

  const reconcile = async () => {
    const threadId = followedThread;
    if (disposed || !threadId || !pendingHead || reading || retry !== undefined) return;
    const guard = engine.beginRefresh(false);
    if (!guard) return;
    const owner = generation;
    const head = pendingHead;
    pendingHead = undefined;
    reading = true;
    const base = `/api/v1/threads/${encodeURIComponent(threadId)}`;
    try {
      const plan = engine.reconcileHead(guard, head, false);
      if (!plan.accepted) return;
      dirtyMessages ||= plan.fetchMessages;
      dirtyQueue ||= plan.fetchQueue;
      const draining = !plan.followRun && plan.fetchRun && plan.fetchRun === followedRun;
      if (plan.followRun) followOnlyRun(plan.followRun);
      else if (!draining) unfollowRuns();
      sync();

      const readMessages = async () => {
        const items = await readItems<RawMessageForMeta>(`${base}/messages?limit=200`);
        if (owner !== generation || !engine.applyMessages(guard, JSON.stringify(items))) return;
        dirtyMessages = false;
        options.onMessages?.(items);
        sentBridge.set(null);
        sync();
      };
      const readQueue = async () => {
        const items = await readItems<unknown>(`${base}/queue`);
        if (owner !== generation || !engine.applyQueue(guard, JSON.stringify(items))) return;
        dirtyQueue = false;
        sync();
      };
      const readRun = async (runId: string) => {
        const snapshot = await transport.requestRaw("GET", `/api/v1/runs/${encodeURIComponent(runId)}`);
        if (owner !== generation) return;
        const { action } = JSON.parse(engine.applyRunSnapshot(guard, snapshot.text)) as StreamActionResult;
        if (action === "ignored" && engine.currentGuard() !== guard) pendingHead ??= head;
        sync();
        if (action === "terminal") options.onTerminal();
      };
      const followUps = await Promise.allSettled([
        dirtyMessages ? readMessages() : null,
        dirtyQueue ? readQueue() : null,
        plan.fetchRun && !plan.followRun && !draining ? readRun(plan.fetchRun) : null,
      ]);
      if (owner !== generation) return;
      if (draining && plan.fetchRun && plan.fetchRun === followedRun) {
        await readRun(plan.fetchRun);
        if (owner !== generation) return;
        if (guard === engine.currentGuard() && plan.fetchRun === followedRun) unfollowRuns();
      }
      const failed = followUps.find((result) => result.status === "rejected");
      if (failed?.status === "rejected") throw failed.reason;
      readFailures = 0;
      if (dirtyMessages || dirtyQueue) pendingHead ??= head;
    } catch (err) {
      if (owner !== generation) return;
      logFailure("Refreshing the conversation")(err);
      if (dirtyMessages || !dirtyQueue) {
        engine.failRead(guard, err instanceof Error ? err.message : t("error.load"));
      }
      pendingHead ??= head;
      retry = setTimeout(() => {
        retry = undefined;
        void reconcile();
      }, Math.min(30_000, 1500 * 2 ** readFailures++));
      sync();
    } finally {
      if (owner === generation) {
        reading = false;
        if (pendingHead) void reconcile();
      }
    }
  };

  const followThread = (threadId: string | null) => {
    generation++;
    stopThread?.();
    unfollowRuns();
    clearTimeout(retry);
    retry = undefined;
    readFailures = 0;
    pendingHead = undefined;
    reading = dirtyMessages = dirtyQueue = false;
    followedThread = threadId;
    if (!threadId) return;
    stopThread = transport.watchEvents(`/api/v1/threads/${encodeURIComponent(threadId)}/events`, (data) => {
      clearTimeout(retry);
      retry = undefined;
      pendingHead = JSON.stringify(JSON.parse(data).head);
      void reconcile();
    }, (connected, error) => {
      if (connected) engine.markStreamConnected();
      else if (error instanceof Error && (vm().loading || (error instanceof OchiApiError && [401, 403, 404].includes(error.status)))) {
        engine.failRead(engine.currentGuard(), error.message);
      } else engine.markStreamDisconnected();
      scheduleSync();
    });
  };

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

  const dispose = () => {
    disposed = true;
    followThread(null);
    if (frame !== undefined) cancelAnimationFrame(frame);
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
    command,
    loadEarlier,
    followThread,
    get followedThread() {
      return followedThread;
    },
    unfollowRuns,
    dispose,
    get disposed() {
      return disposed;
    },
  };
}
