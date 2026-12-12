import {
  Scroll,
  Text,
  View,
  cleanup,
  computed,
  effect,
  safeArea,
  signal,
  untracked,
  windowSize,
  type InputRef,
  type ListRef,
} from "nsh";
import { AlertDialog } from "nsh/base";
import { t } from "nsh/i18n";
import { Share } from "nsh-extra";
import { ConversationEngine, OchiInfo } from "ochi/core";
import { isNativeMobile } from "../lib/displayPreferences";
import { exportTranscript } from "../lib/exports";
import {
  activeLocale,
  botProcessVisible,
  preferences,
  refreshDeviceSpeechCapabilities,
  serverOrigin,
  sessionUser,
  transport,
  updateAccountPreferences,
  updateUiPreferences,
} from "../lib/state";
import { OchiApiError } from "../lib/transport";
import { createSpeechPlaybackController } from "../lib/speechPlayback";
import {
  Button,
  CheckboxControl,
  ConfirmDialog,
  InputField,
  OchiDialog,
  toast,
  type ProcessRowView,
  type SearchSourceItem,
} from "../ui";
import { ChatComposer } from "./ChatComposer";
import { ComposerDock } from "../ui/ComposerDock";
import { SessionChatHeader } from "./SessionChatHeader";
import { SessionChatTranscript, type HeroSuggestionItem } from "./SessionChatTranscript";
import { createAttachments, createDraftStore, randomClientId } from "./conversation/composer";
import { hapticLight } from "./bots/kit";
import { createDictation } from "./conversation/dictation";
import { copyMessage, createMediaViewers, resolveArtifactUrl, toDocArtifacts, toMediaPhotos } from "./conversation/media";
import { createConversationSession } from "./conversation/session";
import { waitResponseBody } from "./bots/api";
import { watchRequest } from "./bots/kit";
import { beginProjectSend, pendingProjectSend } from "./projectSends";
import type {
  ComposerReasoning,
  MessageViewDto,
  ModelDto,
  PendingRunDto,
  RawMessageForMeta,
  TranscriptBlockViewDto,
} from "./SessionChatTypes";
import type { AppRoute, PageComponentProps } from "./routeTypes";
import { logFailure } from "../lib/log";

export interface ChatPageProps
  extends PageComponentProps<Extract<AppRoute, { page: "chat" }>> {
  /** Render only the inline composer card (used by ProjectsPage to start a project chat). */
  projectComposer?: boolean;
  /** Exposes a focus callback for the embedded project composer input. */
  projectComposerRef?: (focus: () => void) => void;
}

// ── Pure helpers ─────────────────────────────────────────────────────────────

function greetingKeyForHour():
  | "chat.hero.morning"
  | "chat.hero.afternoon"
  | "chat.hero.evening" {
  const hour = new Date().getHours();
  if (hour < 12) return "chat.hero.morning";
  if (hour < 18) return "chat.hero.afternoon";
  return "chat.hero.evening";
}

function extractSearchSourcesFromBlocks(
  blocks: readonly TranscriptBlockViewDto[] | undefined,
): SearchSourceItem[] {
  if (!blocks) return [];
  const seen = new Map<string, SearchSourceItem>();
  const inspectRow = (row: ProcessRowView) => {
    const items = row.kind === "tool_group" ? row.items : [row.item];
    for (const item of items) {
      if (item.kind !== "tool") continue;
      if (item.family !== "search" && item.family !== "browser") continue;
      const safe = OchiInfo.publicWebUrl(item.subject);
      if (!safe) continue;
      const prev = seen.get(safe);
      if (prev) {
        prev.count = (prev.count ?? 1) + 1;
      } else {
        const info = JSON.parse(OchiInfo.websiteInfo(safe)) as { host?: string; monogram?: string };
        seen.set(safe, {
          url: safe,
          host: info.host,
          title: info.host ?? safe,
          monogram: info.monogram,
          count: 1,
        });
      }
    }
  };
  for (const blk of blocks) {
    if (blk.kind === "process") {
      for (const r of blk.rows) inspectRow(r);
    }
  }
  return Array.from(seen.values());
}

// ── Main ChatPage Component ──────────────────────────────────────────────────

export function ChatPage(props: ChatPageProps) {
  const engine = new ConversationEngine(
    serverOrigin(),
    sessionUser()?.id ?? null,
    activeLocale(),
  );
  engine.setEnabled(!props.projectComposer);

  const rawMessagesMeta = signal<RawMessageForMeta[]>([]);
  const session = createConversationSession(engine, {
    onMessages: (items) => rawMessagesMeta.set(items),
    onRunSnapshot: (runId, action) => {
      if (action !== "ignored") session.followOnlyRun(runId);
    },
  });
  const { vm, runDetails, messages: displayedMessages } = session;
  // Optimistic header metadata overrides for immediate feedback on pin/rename
  const pinnedOverride = signal<Record<string, boolean>>({});
  const titleOverride = signal<Record<string, string>>({});
  const projectNames = signal<Record<string, string>>({});

  // Composer state (never unmounted across language/menu/orientation/empty->active changes!)
  const drafts = createDraftStore();
  const draft = drafts.text;
  const files = createAttachments(() => drafts.key);
  const draftMemoryEnabled = signal(true);
  const draftComputerEnabled = signal(Boolean(preferences().account?.computer_default));
  // The page stays mounted while Settings changes the account default, so an untouched draft follows it.
  let draftComputerTouched = false;
  effect(() => {
    const saved = Boolean(preferences().account?.computer_default);
    if (!draftComputerTouched) draftComputerEnabled.set(saved);
  });
  const selectedModelId = signal<string | null>(null);
  const selectedEffort = signal<string | null>(null);
  const selectedBudget = signal<number | null>(null);
  const selectedReasoningEnabled = signal<boolean | null>(null);
  const editingMessageId = signal<string | null>(null);
  const preEditDraft = signal<string | null>(null);
  const models = signal<ModelDto[]>([]);
  let modelSelectionRevision = 0;
  const waitingSubmittingId = signal<string | null>(null);
  const stoppingRunId = signal<string | null>(null);
  const lastUncertainInstruction = signal<{ runId: string; clientKey: string; content: string } | null>(null);

  // Modals
  const queuedEdit = signal<PendingRunDto | null>(null);
  const queuedText = signal("");
  const queuedError = signal<string | null>(null);
  const queuedSaving = signal(false);
  const regenerateTarget = signal<MessageViewDto | null>(null);

  // Bot handoff context picker modal
  const dismissedSuggestionMsgIds = signal<Record<string, boolean>>({});
  const handoffModalBotId = signal<string | null>(null);
  const handoffSelectedMsgIds = signal<Record<string, boolean>>({});
  const handoffSelectedAttIds = signal<Record<string, boolean>>({});

  const viewers = createMediaViewers();

  // Speech Read-Aloud playback state
  const readAloud = createSpeechPlaybackController({
    onToast: (opts) => toast(opts),
  });
  const speakingMessageId = readAloud.speakingMessageId;
  const speakingLoading = readAloud.speakingLoading;

  const dictation = createDictation(() => draft(), drafts.update);

  // Scroll & focus refs
  let listRef: ListRef | null = null;
  let inputRef: InputRef | null = null;

  const isCompact = computed(() => windowSize().width < 720);

  // Expose embedded projectComposer focus callback
  effect(() => {
    if (props.projectComposer && props.projectComposerRef) {
      props.projectComposerRef(() => {
        inputRef?.focus();
      });
    }
  });

  // Sync locale and admin bot_process_visible flag into engine
  effect(() => {
    engine.setLocale(activeLocale());
    engine.setBotProcessVisible(botProcessVisible());
    session.sync();
  });

  const accountKey = () => `${serverOrigin()}::${sessionUser()?.id ?? ""}`;

  void refreshDeviceSpeechCapabilities();
  watchRequest(accountKey, async (_account, abort) => {
    try {
      models.set((await transport.get<{ items: ModelDto[] }>("/api/v1/models", abort)).items);
    } catch (error) {
      // The picker stays empty; sending then uses the server's default model.
      if (!abort.aborted) logFailure("Loading models")(error);
    }
  });

  // Draft storage key hydration; the store debounces persistence.
  effect(() => {
    const { threadId, projectId } = props.route;
    const key = threadId
      ? `ochi.draft.v1.thread.${threadId}`
      : projectId
        ? `ochi.draft.v1.project.${projectId}`
        : "ochi.draft.v1.new";
    untracked(() => {
      if (key !== drafts.key) drafts.open(key);
    });
  });

  // A Project's first turn can outlive its composer, so its pending state is per account and Project.
  const projectSendKey = () =>
    props.projectComposer ? `${accountKey()}::${props.route.projectId}` : null;
  const pendingSend = () => {
    const key = projectSendKey();
    return key ? pendingProjectSend(key) : undefined;
  };

  // A composer reopened meanwhile drops the sent text once the server takes it, unless edited here.
  // On rejection the stored draft is already what it shows.
  effect(() => {
    const send = pendingSend();
    if (!send) return;
    return send.onSettled((accepted) => {
      if (accepted && !drafts.edited && send.draft && draft() === send.draft) drafts.update("");
    });
  });

  // Resolved active model & reasoning effort via Rust `OchiInfo`
  const resolvedModel = computed<ModelDto | null>(() => {
    const list = models();
    if (list.length === 0) return null;
    const prefId = selectedModelId() ?? vm().model_id ?? preferences().account?.preferred_model_id ?? null;
    return JSON.parse(OchiInfo.resolveChatModel(vm().thread_kind, JSON.stringify(list), prefId)) as ModelDto | null;
  });

  const resolvedEffort = computed<string>(() => {
    const m = resolvedModel();
    if (!m) return "";
    const choice = selectedEffort();
    if (choice === "") return "";
    const pref = choice ?? (vm().effort || preferences().ui.preferred_effort || null);
    return OchiInfo.resolveEffort(JSON.stringify(m), pref);
  });

  const reasoning = computed<ComposerReasoning | null>(() => {
    const model = resolvedModel();
    if (isNativeMobile || !vm().supports_model_picker || !model) return null;
    const stored = vm().model_id === model.id ? vm().effort : "";
    if (model.reasoning_kind === "toggle" && model.efforts?.includes("on") && model.efforts.includes("off")) {
      return { kind: "toggle", enabled: selectedReasoningEnabled() ?? (stored !== "off") };
    }
    if (model.reasoning_kind === "budget") {
      const min = Math.max(1, model.reasoning_budget_min ?? 1);
      const max = Math.max(min, model.reasoning_budget_max || 100_000);
      const saved = stored.startsWith("budget:") ? Number(stored.slice("budget:".length)) : NaN;
      const value = selectedBudget() ?? (Number.isSafeInteger(saved) ? saved : model.reasoning_budget_default ?? 2048);
      return { kind: "budget", value: Math.min(max, Math.max(min, value)), min, max };
    }
    return null;
  });

  // Resolve project ID and project name for header breadcrumb
  const activeThreadSummary = computed(() => {
    const tid = vm().thread_id ?? props.route.threadId;
    if (!tid) return null;
    return props.threads.find((th) => th.id === tid) ?? null;
  });

  const activeProjectId = computed<string | null>(() => {
    return props.route.projectId ?? activeThreadSummary()?.project_id ?? null;
  });

  watchRequest(activeProjectId, async (pid, abort) => {
    if (!pid || untracked(projectNames)[pid]) return;
    try {
      const { name } = await transport.get<{ name: string }>(`/api/v1/projects/${encodeURIComponent(pid)}`, abort);
      projectNames.update((prev) => ({ ...prev, [pid]: name }));
    } catch (error) {
      // The breadcrumb stays without a name.
      if (!abort.aborted) logFailure("Loading the project name")(error);
    }
  });

  const activeProjectName = computed<string | null>(() => {
    const pid = activeProjectId();
    if (!pid) return null;
    return projectNames()[pid] ?? null;
  });

  const stopReadAloud = () => {
    readAloud.stop();
  };

  // Bind realtime WS frames directly into Rust ConversationEngine (skipped when inline projectComposer)
  effect(() => {
    if (props.projectComposer) return;
    return session.bindRealtime(() => props.onRefreshThreads());
  });

  const resetConversationState = () => {
    stopReadAloud();
    dictation.abort();
    files.clear();
    session.sentBridge.set(null);
    editingMessageId.set(null);
    preEditDraft.set(null);
    selectedModelId.set(null);
    selectedEffort.set(null);
    selectedBudget.set(null);
    selectedReasoningEnabled.set(null);
    queuedEdit.set(null);
    queuedSaving.set(false);
    runDetails.reset();
    session.unfollowRuns();
  };

  // React to route threadId / draftId changes
  effect(() => {
    if (props.projectComposer) return;
    const tid = props.route.threadId ?? null;
    const draftKey = props.route.draftId ?? "draft:default";
    const origin = serverOrigin();
    const uid = sessionUser()?.id ?? null;

    untracked(() => {
      if (tid) {
        const changed = engine.selectThread(origin, uid, tid);
        if (!changed && session.followedThread === tid) return;
        resetConversationState();
        if (changed) {
          rawMessagesMeta.set([]);
          session.sync();
        }
        session.followThread(tid);
        void session.refresh(tid, true);
      } else {
        const changed = engine.selectDraft(origin, uid, draftKey);
        resetConversationState();
        session.followThread(null);
        if (changed) rawMessagesMeta.set([]);
        draftMemoryEnabled.set(true);
        draftComputerTouched = false;
        draftComputerEnabled.set(Boolean(preferences().account?.computer_default));
        session.sync();
      }
    });
  });

  let lastAuthOwnerKey = untracked(accountKey);
  effect(() => {
    const nextOwnerKey = accountKey();
    if (nextOwnerKey !== lastAuthOwnerKey) {
      lastAuthOwnerKey = nextOwnerKey;
      untracked(() => {
        stopReadAloud();
        dictation.abort();
      });
    }
  });

  cleanup(() => {
    drafts.flush();
    stopReadAloud();
    dictation.abort();
    files.clear();
    session.dispose();
  });

  // ── Core Messaging, Queuing, Instructions, Waiting & Header Actions ────────

  const activeRun = computed(() => vm().messages.find((m) => m.is_live && m.run_id));
  const activeRunId = () => activeRun()?.run_id ?? null;
  const stoppingRun = () => activeRun()?.run_status === "cancelling" ||
    (activeRunId() !== null && stoppingRunId() === activeRunId());

  const canStopAndSend = () => {
    if (isNativeMobile || vm().thread_kind !== "direct" || !engine.threadId || editingMessageId() || stoppingRun()) return false;
    const status = activeRun()?.run_status;
    return status === "running" || status === "waiting_user" || status === "waiting_resource";
  };

  const isRunning = computed<boolean>(() => {
    return vm().messages.some(
      (m) =>
        m.is_live &&
        (m.run_status === "running" ||
          m.run_status === "queued" ||
          m.run_status === "waiting_user" ||
          m.run_status === "waiting_resource" ||
          m.run_status === "cancelling" ||
          m.process_header?.state === "running" ||
          m.process_header?.state === "waiting"),
    );
  });

  const isWaiting = computed<boolean>(() => {
    return vm().messages.some(
      (m) => m.is_live && (m.run_status === "waiting_user" || Boolean(m.waiting_card)),
    );
  });

  const sendTurn = async (
    options?: {
      overrideText?: string;
      asInstruction?: boolean;
      stopCurrent?: boolean;
      retryRunId?: string | null;
    },
    onAccepted?: () => void,
  ) => {
    if (vm().loading || vm().posting || vm().instructions.submitting) return;
    const usesComposer = options?.overrideText === undefined;
    if (options?.stopCurrent && usesComposer && !canStopAndSend()) return;
    const submittedDraft = draft();
    const text = (options?.overrideText ?? submittedDraft).trim();
    const sendAttachments = usesComposer ? files.items() : [];
    const readyAtts = sendAttachments.filter((a) => a.status === "ready" && a.artifact);
    const hasUploading = sendAttachments.some((a) => a.status === "uploading");
    let submittedRevision = drafts.revision;

    if (hasUploading) {
      toast({ title: t("composer.uploading") });
      return;
    }

    if (!text && readyAtts.length === 0 && !options?.retryRunId) {
      return;
    }

    const liveRun = activeRunId();
    if (options?.asInstruction) {
      if (!liveRun || !vm().can_supplement) return;
      if (readyAtts.length > 0) {
        toast({ title: t("composer.supplementNoFiles"), tone: "warning" });
        return;
      }
      if (!engine.validateInstruction(text)) return;
      const clientKey = randomClientId("ins");
      drafts.update("");
      session.sync();
      await postInstruction(liveRun, clientKey, text);
      return;
    }

    hapticLight();
    let threadId = engine.threadId;
    const modelId = vm().supports_model_picker ? resolvedModel()?.id : undefined;
    const nextReasoning = reasoning();
    const effort = vm().supports_model_picker && !nextReasoning ? resolvedEffort() : undefined;

    const draftKey = drafts.key;
    const sendingAccount = accountKey();

    // Draft -> persist new thread (preserving composer focus/attachments cleanly)
    if (!threadId) {
      const createGuard = engine.beginCreateThread();
      if (!createGuard) return;
      props.onKeepRoute?.();
      session.sync();
      try {
        const { text: threadJson } = await transport.requestRaw("POST", "/api/v1/threads", {
          body: {
            project_id: props.route.projectId ?? undefined,
            model_id: modelId,
            effort,
            computer_enabled: draftComputerEnabled(),
            memory_enabled: draftMemoryEnabled(),
          },
        });
        // Leaving the page doesn't cancel the send, unless the account changed with it.
        if (session.disposed) {
          if (accountKey() !== sendingAccount) return;
        } else {
          const adopted = engine.adoptCreatedThread(createGuard, threadJson);
          session.sync();
          if (!adopted) return;
        }
        const created = JSON.parse(threadJson) as { id: string };
        threadId = created.id;
        // The inline Project composer only posts; the chat it navigates to owns realtime.
        // Transport subscriptions are keyed by ID, so this unmount would drop the chat's own.
        if (!session.disposed && !props.projectComposer) session.followThread(threadId);
        props.onRefreshThreads();
      } catch (err) {
        const msg = err instanceof Error ? err.message : t("error.createChat");
        if (!session.disposed) {
          if (!engine.failSend(createGuard, null, msg)) return;
          session.sync();
        }
        toast({ title: msg, tone: "danger" });
        return;
      }
    }

    const wasRunning = isRunning();
    const clientId = randomClientId("msg");
    const editId = usesComposer ? editingMessageId() : null;
    const attachmentDtos = readyAtts.map((a) => a.artifact!);
    let sendGuard: string | null = null;
    if (!session.disposed) {
      sendGuard = engine.beginSend(
        clientId,
        text,
        attachmentDtos.length > 0 ? JSON.stringify(attachmentDtos) : null,
      );
      if (!sendGuard) return;

      if (usesComposer && submittedRevision === drafts.revision) submittedRevision = drafts.blank();
      session.sync();
    }

    const optimisticUserMsg = !wasRunning && !options?.retryRunId ? session.optimisticMessage() : undefined;

    try {
      const { text: respRaw } = await transport.requestRaw(
        "POST",
        `/api/v1/threads/${threadId}/runs`,
        {
          body: {
            message: text,
            model_id: modelId,
            effort,
            budget_tokens: nextReasoning?.kind === "budget" ? nextReasoning.value : undefined,
            reasoning_enabled: nextReasoning?.kind === "toggle" ? nextReasoning.enabled : undefined,
            attachment_ids: attachmentDtos.map((a) => a.id),
            edit_message_id: editId ?? undefined,
            retry_run_id: options?.retryRunId ?? undefined,
            stop_current: Boolean(options?.stopCurrent),
          },
        },
      );
      const parsed = JSON.parse(respRaw) as {
        run?: { run_id: string; phase: { phase: string } };
        runs?: { run_id: string; phase: { phase: string } }[];
      };
      const snapshot = parsed.run ?? parsed.runs?.[0];
      if (!snapshot) throw new Error(t("error.send"));
      // The page was left: the server has the turn. Stay where the user went, and drop the
      // stored draft only if it is still the text that was sent.
      if (session.disposed || !sendGuard) {
        if (usesComposer) await drafts.forget(draftKey, submittedDraft);
        onAccepted?.();
        props.onRefreshThreads();
        return;
      }
      onAccepted?.();
      const applied = engine.finishSend(
        sendGuard,
        clientId,
        JSON.stringify(snapshot),
        editId,
        options?.retryRunId ?? null,
      );
      if (!applied) return;
      if (options?.stopCurrent && liveRun === activeRunId()) stoppingRunId.set(liveRun);
      if (optimisticUserMsg) session.bridgeSent(threadId, snapshot.run_id, clientId, optimisticUserMsg);
      // Keep receiving the current run's frames while the submitted turn waits.
      const followRun = !wasRunning || snapshot.phase.phase !== "queued";
      if (!props.projectComposer && followRun) session.followOnlyRun(snapshot.run_id);
      session.sync();
      listRef?.scrollToEnd({ animated: true });
      if (usesComposer) {
        if (submittedRevision === drafts.revision) drafts.update("");
        const sentAttachments = new Set(readyAtts.map(({ localId }) => localId));
        files.items.update((current) => current.filter(({ localId }) => !sentAttachments.has(localId)));
        if (editId === editingMessageId()) {
          editingMessageId.set(null);
          preEditDraft.set(null);
        }
      }
      if (!props.route.threadId) {
        await drafts.moveTo(`ochi.draft.v1.thread.${threadId}`);
        if (session.disposed || engine.threadId !== threadId) return;
        props.onNavigate({ page: "chat", threadId }, props.projectComposer ? undefined : { replace: true });
      }
      // Navigating has already disposed the Project composer's engine.
      if (!props.projectComposer) void session.refresh(threadId, false);
      props.onRefreshThreads();
    } catch (err) {
      const msg = err instanceof Error ? err.message : t("error.send");
      if (!session.disposed && sendGuard) {
        if (!engine.failSend(sendGuard, clientId, msg)) return;
        if (usesComposer && submittedRevision === drafts.revision) drafts.update(submittedDraft);
        session.sync();
      }
      toast({ title: msg, tone: "danger" });
    }
  };

  const postInstruction = async (runId: string, clientKey: string, content: string) => {
    try {
      const { text } = await transport.requestRaw("POST", `/api/v1/runs/${runId}/instructions`, {
        body: { client_key: clientKey, content },
      });
      if (session.disposed) return;
      engine.acceptInstruction(text);
      lastUncertainInstruction.set(null);
    } catch (err) {
      if (session.disposed) return;
      if (err instanceof OchiApiError) {
        engine.rejectInstruction(err.status, err.raw ? JSON.stringify(err.raw) : null);
        toast({ title: err.message, tone: "danger" });
      } else {
        engine.markInstructionUncertain(runId, clientKey, content);
        lastUncertainInstruction.set({ runId, clientKey, content });
      }
    }
    session.sync();
  };

  const handleSend = async (options?: Parameters<typeof sendTurn>[0]) => {
    const key = projectSendKey();
    if (!key) return sendTurn(options);
    if (pendingProjectSend(key)) return;
    const settle = beginProjectSend(key, draft());
    try {
      await sendTurn(options, () => settle(true));
    } finally {
      settle(false);
    }
  };

  const patchThread = (
    threadId: string,
    body: Record<string, unknown>,
    onError: () => void,
    onSaved?: () => void,
  ) =>
    session.command(
      () => transport.requestRaw("PATCH", `/api/v1/threads/${threadId}`, { body }),
      (guard, text) => {
        engine.finishThreadUpdate(guard, text);
        onSaved?.();
      },
      onError,
    );

  const handleStopRun = async () => {
    const runId = activeRunId();
    if (!runId || stoppingRun() || vm().posting) return;
    stoppingRunId.set(runId);
    await session.command(
      () => transport.requestRaw("POST", `/api/v1/runs/${runId}/cancel`),
      (guard, text) => engine.finishRunCommand(guard, text),
      (err, current) => {
        if (current) toast({ title: err instanceof Error ? err.message : t("error.stop"), tone: "danger" });
      },
    );
    if (stoppingRunId() === runId) stoppingRunId.set(null);
  };

  const handleWaitingRespond = async (msg: MessageViewDto, answer: string) => {
    const runId = msg.run_id;
    const card = msg.waiting_card;
    if (!runId || !card) return;

    waitingSubmittingId.set(card.checkpoint_id);
    await session.command(
      () => transport.requestRaw("POST", `/api/v1/runs/${runId}/respond`, { body: waitResponseBody(card, answer) }),
      (guard, text) => engine.finishRunCommand(guard, text),
      () => toast({ title: t("error.action"), tone: "danger" }),
    );
    waitingSubmittingId.set(null);
  };

  const handleToggleComputer = async () => {
    const tid = engine.threadId;
    if (!tid) {
      draftComputerTouched = true;
      draftComputerEnabled.update((v) => !v);
      return;
    }
    await patchThread(tid, { computer_enabled: !vm().computer_enabled }, () =>
      toast({ title: t("error.update"), tone: "danger" }),
    );
  };

  const handleSelectModel = async (model: ModelDto) => {
    const previousModel = resolvedModel();
    if (previousModel?.id === model.id) return;
    const previousEffort = selectedEffort();
    const previousBudget = selectedBudget();
    const previousReasoningEnabled = selectedReasoningEnabled();
    const nextEffort = model.efforts?.includes(resolvedEffort()) ? resolvedEffort() : model.default_effort;
    const revision = ++modelSelectionRevision;
    selectedBudget.set(null);
    selectedReasoningEnabled.set(null);
    selectedModelId.set(model.id);
    selectedEffort.set(nextEffort);
    const tid = engine.threadId;
    const owner = vm().owner_key;
    const saved = preferences().account?.preferred_model_id === model.id ||
      await updateAccountPreferences({ preferred_model_id: model.id });
    if (session.disposed || modelSelectionRevision !== revision || vm().owner_key !== owner) return;
    if (!saved) {
      selectedModelId.set(previousModel?.id ?? null);
      selectedEffort.set(previousEffort);
      selectedBudget.set(previousBudget);
      selectedReasoningEnabled.set(previousReasoningEnabled);
      toast({ title: t("error.rememberModel"), tone: "danger" });
      return;
    }
    if (!tid || isRunning()) return;
    await patchThread(tid, { model_id: model.id, effort: nextEffort }, () =>
      toast({ title: t("error.rememberModel"), tone: "danger" }),
    );
  };

  const handleSelectEffort = async (effort: string) => {
    selectedEffort.set(effort);
    updateUiPreferences({ preferred_effort: effort || null });
    const tid = engine.threadId;
    if (tid) await patchThread(tid, { effort }, () => toast({ title: t("error.update"), tone: "danger" }));
  };

  const handleTogglePin = async () => {
    const tid = engine.threadId;
    if (!tid) return;
    const currentlyPinned =
      pinnedOverride()[tid] ?? Boolean(activeThreadSummary()?.pinned_at);
    const next = !currentlyPinned;
    pinnedOverride.update((m) => ({ ...m, [tid]: next }));
    try {
      await transport.requestRaw("PATCH", `/api/v1/threads/${tid}`, {
        body: { pinned: next },
      });
      toast({
        title: next ? t("nav.sidebar.pinnedToast") : t("nav.sidebar.unpinned"),
        durationMs: 1400,
      });
      props.onRefreshThreads();
    } catch {
      pinnedOverride.update((m) => ({ ...m, [tid]: currentlyPinned }));
      toast({ title: t("error.update"), tone: "danger" });
    }
  };

  const handleRenameThread = async (nextTitle: string) => {
    const tid = engine.threadId;
    if (!tid) return;
    const prevTitle = titleOverride()[tid] ?? vm().title ?? t("chat.newConversation");
    titleOverride.update((m) => ({ ...m, [tid]: nextTitle }));
    await patchThread(
      tid,
      { title: nextTitle },
      () => {
        titleOverride.update((m) => ({ ...m, [tid]: prevTitle }));
        toast({ title: t("error.update"), tone: "danger" });
      },
      () => props.onRefreshThreads(),
    );
  };

  const handleDeleteThread = async () => {
    const tid = engine.threadId;
    if (!tid) return;
    try {
      await transport.delete(`/api/v1/threads/${tid}`);
      if (session.followedThread === tid) session.followThread(null);
      props.onRefreshThreads();
      props.onNavigate({ page: "chat" }, { replace: true });
    } catch {
      toast({ title: t("admin.deleteFailed"), tone: "danger" });
    }
  };

  const handleExpandHistoricalProcess = (msg: MessageViewDto, expanded: boolean) => {
    if (expanded && msg.show_process && !msg.is_live && msg.run_id) void runDetails.load(msg.run_id);
  };

  const handleSaveQueuedEdit = async () => {
    const qe = queuedEdit();
    const tid = engine.threadId;
    if (!qe || !tid || queuedSaving()) return;
    const message = queuedText().trim();
    if (!message) return;
    queuedSaving.set(true);
    queuedError.set(null);
    await session.command(
      () => transport.requestRaw("PATCH", `/api/v1/threads/${tid}/queue/${qe.run_id}`, { body: { message } }),
      (guard) => {
        if (!engine.finishCommand(guard)) return;
        queuedEdit.set(null);
        void session.refresh(tid, true);
      },
      (err, current) => {
        if (current) queuedError.set(err instanceof Error ? err.message : t("error.update"));
      },
    );
    if (!session.disposed && engine.threadId === tid) queuedSaving.set(false);
  };

  const handleCancelQueued = async (runId: string) => {
    const tid = engine.threadId;
    if (!tid) return;
    await session.command(
      () => transport.requestRaw("DELETE", `/api/v1/threads/${tid}/queue/${runId}`),
      (guard) => {
        if (engine.finishCommand(guard)) void session.refresh(tid, true);
      },
      (err, current) => {
        if (current) toast({ title: err instanceof Error ? err.message : t("error.cancel"), tone: "danger" });
      },
    );
  };

  const handleShareMessage = async (text: string) => {
    try {
      const avail = await Share.available();
      if (avail) {
        await Share.show({ text, title: vm().title ?? OchiInfo.appName() });
        return;
      }
    } catch (error) {
      logFailure("Sharing, copying instead")(error);
    }
    await copyMessage(text);
  };

  const handleExportTranscript = async () => {
    const tid = engine.threadId;
    if (!tid) return;
    const title = titleOverride()[tid] || vm().title || t("chat.newConversation");
    try {
      if (await exportTranscript(tid, title)) {
        toast({ title: t("nav.sidebar.exported"), tone: "success" });
      }
    } catch (error) {
      toast({ title: error instanceof Error ? error.message : t("nav.sidebar.exportFailed"), tone: "danger" });
    }
  };

  const beginEditUserMessage = (msg: MessageViewDto) => {
    if (isRunning()) {
      toast({ title: t("error.server.stop_before_edit"), tone: "warning" });
      return;
    }
    preEditDraft.set(draft());
    editingMessageId.set(msg.id);
    drafts.update(msg.copy_text || msg.answer_text);
    inputRef?.focus();
  };

  const cancelEditUserMessage = () => {
    editingMessageId.set(null);
    if (preEditDraft() !== null) {
      drafts.update(preEditDraft() ?? "");
      preEditDraft.set(null);
    }
  };

  const requestRegenerate = (msg: MessageViewDto) => {
    if (!msg.run_id) return;
    if (isNativeMobile) {
      void AlertDialog.show({
        title: t("chat.regenerateConfirm"),
        description: t("chat.rerunWarning"),
        actions: [
          { id: "cancel", label: t("common.cancel"), role: "cancel" },
          { id: "rerun", label: t("chat.rerun"), role: "default" },
        ],
      }).then((res) => {
        if (res.action === "rerun" && msg.run_id) {
          void handleSend({
            overrideText: "",
            retryRunId: msg.run_id,
            stopCurrent: isRunning(),
          });
        }
      });
      return;
    }
    regenerateTarget.set(msg);
  };

  // Bot Handoff Suggestion Banner
  const activeBotSuggestion = computed(() => {
    const dismissed = dismissedSuggestionMsgIds();
    const raw = rawMessagesMeta();
    for (let i = raw.length - 1; i >= 0; i -= 1) {
      const m = raw[i];
      if (m.bot_suggestion && !dismissed[m.id]) {
        const bot = props.bots.find((b) => b.kind === "bot" && b.id === m.bot_suggestion);
        if (bot) {
          return { messageId: m.id, bot };
        }
      }
    }
    return null;
  });

  const openBotHandoffDirect = (
    botId: string,
    selectedMsgIds?: string[],
    selectedAttIds?: string[],
  ) => {
    const tid = engine.threadId;
    if (!tid) return;
    const chosenMsgs = rawMessagesMeta()
      .filter((m) => (selectedMsgIds ? selectedMsgIds.includes(m.id) : true))
      .slice(-4);
    const excerpts = chosenMsgs.map((m) => ({
      id: m.id,
      role: m.role,
      text: m.content.slice(0, 400),
    }));
    props.onNavigate({
      page: "bot_chat",
      botId,
      handoff: {
        sourceThreadId: tid,
        sourceTitle: vm().title ?? undefined,
        prompt: t("bots.continueRequest"),
        sourceMessageIds: excerpts.map((e) => e.id),
        excerpts,
        attachmentIds: selectedAttIds ?? [],
      },
    });
  };

  // Memory badge status
  const accountMemoryOn = () => preferences().account?.memory_enabled ?? true;
  const threadIsPersisted = () => Boolean(vm().thread_id);
  const effectiveMemoryOn = () => (threadIsPersisted() ? vm().memory_enabled : draftMemoryEnabled());
  const memoryBadgeLabel = () => {
    if (!effectiveMemoryOn()) return t("chat.sessionMemory.off");
    if (!accountMemoryOn()) return t("chat.sessionMemory.globalOff");
    return t("chat.sessionMemory.on");
  };

  const latestAssistantRun = computed(() =>
    displayedMessages().findLast((message) => message.role === "assistant" && message.run_status),
  );

  const resolvedThreadTitle = () => {
    const tid = vm().thread_id ?? props.route.threadId;
    if (tid && titleOverride()[tid]) return titleOverride()[tid]!;
    return vm().title || activeThreadSummary()?.title || t("chat.newConversation");
  };

  const resolvedThreadPinned = () => {
    const tid = vm().thread_id ?? props.route.threadId;
    if (!tid) return false;
    return pinnedOverride()[tid] ?? Boolean(activeThreadSummary()?.pinned_at);
  };

  // Hero suggestions & greeting (avoids dangling comma when userName is empty)
  const heroSuggestions = (): HeroSuggestionItem[] => [
    { icon: "code-xml", text: t("chat.hero.suggest.code") },
    { icon: isNativeMobile ? "search" : "globe", text: t("chat.hero.suggest.research") },
    { icon: "image", text: t("chat.hero.suggest.image") },
    { icon: "monitor", text: t("chat.hero.suggest.computer") },
  ];

  const userName = () => sessionUser()?.display_name || sessionUser()?.username || "";

  const formattedGreeting = () => {
    const name = userName().trim();
    const raw = t(greetingKeyForHour(), { name });
    return name ? raw : raw.replace(/[,，]\s*$/, "");
  };

  const hasTranscript = () => displayedMessages().length > 0 || vm().loading;
  const isWebCenteredEmpty = () => !isNativeMobile && !hasTranscript();
  const centerHero = () => isWebCenteredEmpty() && windowSize().height >= 500;
  const composerHeight = signal(isNativeMobile ? 146 : 112);

  const composer = (
    <ChatComposer
      isNativeMobile={isNativeMobile}
      isCompact={isCompact()}
      inline={props.projectComposer || isWebCenteredEmpty()}
      draft={draft()}
      canSend={
        !vm().loading && (draft().trim().length > 0 || files.items().some((a) => a.status === "ready"))
      }
      posting={vm().posting || vm().instructions.submitting || Boolean(pendingSend())}
      isRunning={isRunning()}
      stopping={stoppingRun()}
      canSupplement={vm().can_supplement}
      supportsModelPicker={vm().supports_model_picker}
      threadIsPersisted={threadIsPersisted()}
      computerEnabled={
        threadIsPersisted() ? vm().computer_enabled : draftComputerEnabled()
      }
      effectiveMemoryOn={effectiveMemoryOn()}
      memoryBadgeLabel={memoryBadgeLabel()}
      accountMemoryOn={accountMemoryOn()}
      editingMessageId={editingMessageId()}
      queuedRuns={(vm().pending_runs ?? []) as PendingRunDto[]}
      files={files}
      resolvedModel={resolvedModel()}
      resolvedEffort={resolvedEffort()}
      reasoning={reasoning()}
      models={models()}
      activeLocale={activeLocale()}
      dictation={dictation}
      errorMessage={vm().error}
      setInputRef={(r) => {
        inputRef = r;
      }}
      onChangeDraft={drafts.update}
      onSend={() => void handleSend()}
      onSupplement={() => void handleSend({ asInstruction: true })}
      onStopAndSend={canStopAndSend() ? () => void handleSend({ stopCurrent: true }) : undefined}
      onStopRun={() => void handleStopRun()}
      onCancelEdit={cancelEditUserMessage}
      onOpenQueuedEdit={(run) => {
        queuedText.set(run.message);
        queuedError.set(null);
        queuedEdit.set(run);
      }}
      onCancelQueued={(runId) => void handleCancelQueued(runId)}
      onToggleComputer={() => void handleToggleComputer()}
      onSetMemory={(enabled) => draftMemoryEnabled.set(enabled)}
      onSelectModel={(m) => void handleSelectModel(m)}
      onSelectEffort={(eff) => void handleSelectEffort(eff)}
      onSelectBudget={(budget) => selectedBudget.set(budget)}
      onToggleReasoning={() => {
        const current = reasoning();
        if (current?.kind === "toggle") selectedReasoningEnabled.set(!current.enabled);
      }}
      onStartDictation={() => {
        stopReadAloud();
        void dictation.start();
      }}
    />
  );

  // Embedded project-composer mode for ProjectsPage
  if (props.projectComposer) {
    return composer;
  }

  return (
    <View
      class="flex-1 bg-canvas"
      style={{
        paddingTop: isNativeMobile ? safeArea().top : 0,
      }}
    >
      {/* Top Bar / Native Navigation Header */}
      <SessionChatHeader
        isCompact={isCompact()}
        isNativeMobile={isNativeMobile}
        isEmpty={!hasTranscript() && !(vm().thread_id ?? props.route.threadId)}
        threadId={vm().thread_id ?? null}
        projectId={activeProjectId()}
        projectName={activeProjectName()}
        threadTitle={resolvedThreadTitle()}
        isPinned={resolvedThreadPinned()}
        isRunning={isRunning()}
        isWaiting={isWaiting()}
        runStatus={latestAssistantRun()?.run_status}
        waitingKind={latestAssistantRun()?.waiting_card?.kind}
        runExpired={latestAssistantRun()?.process_header?.state === "expired"}
        reconnecting={vm().reconnecting}
        posting={vm().posting}
        computerDockOpen={props.computerDockOpen?.() ?? false}
        onToggleSidebar={props.onToggleSidebar}
        onOpenProject={(pid) => props.onNavigate({ page: "projects", projectId: pid })}
        onToggleComputer={() => props.onOpenComputer()}
        onNewChat={() => props.onNavigate({ page: "chat" })}
        onTogglePin={() => void handleTogglePin()}
        onExportMarkdown={() => void handleExportTranscript()}
        onRequestRename={handleRenameThread}
        onRequestDelete={handleDeleteThread}
      />

      {/* Main Column: Single-mounted ChatComposer moves seamlessly from centered inline hero to bottom dock */}
      <View class="flex-1 min-h-0 flex-col relative">
        <If when={centerHero()}>
          <View style={{ pointerEvents: "none" }} class="flex-1 min-h-4" />
        </If>

        <View class={!isWebCenteredEmpty() ? "flex-1 min-h-0 relative" : "shrink-0"}>
          <SessionChatTranscript
            isNativeMobile={isNativeMobile}
            isCompact={isCompact()}
            composerHeight={isWebCenteredEmpty() ? 0 : composerHeight()}
            threadId={vm().thread_id ?? null}
            loading={vm().loading}
            running={isRunning()}
            loadingOlder={vm().loading_older}
            hasOlder={vm().has_older}
            messages={displayedMessages()}
            runDetails={runDetails.details()}
            instructions={vm().instructions.items}
            retryInstructionAvailable={vm().instructions.retry_available}
            activeBotSuggestion={activeBotSuggestion()}
            userName={userName()}
            greetingText={formattedGreeting()}
            suggestions={heroSuggestions()}
            speakingMessageId={speakingMessageId()}
            speakingLoading={speakingLoading()}
            waitingSubmittingId={waitingSubmittingId()}
            rawMessagesMeta={rawMessagesMeta()}
            resolveArtifactUrl={resolveArtifactUrl}
            toMediaPhotos={toMediaPhotos}
            toDocArtifacts={toDocArtifacts}
            extractSearchSources={extractSearchSourcesFromBlocks}
            setListRef={(node) => {
              listRef = node;
            }}
            onSelectSuggestion={(text) => {
              drafts.update(text);
              inputRef?.focus();
            }}
            onLoadEarlier={() => void session.loadEarlier()}
            onExpandHistoricalProcess={(msg, open) =>
              void handleExpandHistoricalProcess(msg, open)
            }
            onOpenGallery={viewers.openGallery}
            onOpenDocument={(doc, all) => void viewers.openDocument(doc, all)}
            onCopyMessage={(text) => void copyMessage(text)}
            onShareMessage={(text) => void handleShareMessage(text)}
            onEditUserMessage={beginEditUserMessage}
            onResendUserMessage={(msg) =>
              void handleSend({
                overrideText: msg.copy_text || msg.answer_text,
                stopCurrent: isRunning(),
              })
            }
            onToggleReadAloud={(msg) => void readAloud.toggle(msg)}
            onRequestRegenerate={requestRegenerate}
            onRetryFailedRun={(msg) => {
              if (msg.run_id) {
                void handleSend({ overrideText: "", retryRunId: msg.run_id });
              }
            }}
            onWaitingRespond={(msg, ans) => void handleWaitingRespond(msg, ans)}
            onRetryInstruction={() => {
              const u = lastUncertainInstruction();
              if (u) void postInstruction(u.runId, u.clientKey, u.content);
            }}
            onOpenBotHandoffDirect={(botId) => openBotHandoffDirect(botId)}
            onOpenBotHandoffModal={(botId) => {
              const msgMap: Record<string, boolean> = {};
              for (const m of rawMessagesMeta().slice(-4)) {
                msgMap[m.id] = true;
              }
              handoffSelectedMsgIds.set(msgMap);
              handoffSelectedAttIds.set({});
              handoffModalBotId.set(botId);
            }}
            onDismissBotSuggestion={(messageId) =>
              dismissedSuggestionMsgIds.update((m) => ({ ...m, [messageId]: true }))
            }
          />
        </View>

        <ComposerDock
          floating={!isWebCenteredEmpty()}
          native={isNativeMobile}
          inlineClass={`w-full self-center ${isCompact() ? "max-w-[764px] px-2.5 pb-2.5" : "max-w-[784px] px-5"} shrink-0`}
          onHeight={composerHeight.set}
        >
          {composer}
        </ComposerDock>

        <If when={centerHero()}>
          <View style={{ pointerEvents: "none" }} class="flex-1 min-h-4" />
        </If>
      </View>

      {/* Edit Queued Turn Modal */}
      <OchiDialog
        open={queuedEdit() !== null}
        title={t("chat.queue.edit")}
        maxWidth={440}
        onClose={() => {
          if (!queuedSaving()) queuedEdit.set(null);
        }}
        footer={
          <>
            <Button
              variant="ghost"
              label={t("common.cancel")}
              disabled={queuedSaving()}
              onPress={() => queuedEdit.set(null)}
            />
            <Button
              variant="primary"
              label={t("common.save")}
              loadingLabel={t("common.saving")}
              loading={queuedSaving()}
              onPress={() => void handleSaveQueuedEdit()}
            />
          </>
        }
      >
        <InputField
          label={t("chat.queue.content")}
          value={queuedText()}
          multiline
          autoFocus
          readonly={queuedSaving()}
          error={queuedError()}
          onChange={({ value }) => queuedText.set(value)}
        />
      </OchiDialog>

      {/* Regenerate Confirmation (Web / Desktop) */}
      <ConfirmDialog
        open={regenerateTarget() !== null}
        title={t("chat.regenerateConfirm")}
        description={t("chat.rerunWarning")}
        confirmLabel={t("chat.rerun")}
        cancelLabel={t("common.cancel")}
        onConfirm={() => {
          const target = regenerateTarget();
          regenerateTarget.set(null);
          if (target?.run_id) {
            void handleSend({
              overrideText: "",
              retryRunId: target.run_id,
              stopCurrent: isRunning(),
            });
          }
        }}
        onClose={() => regenerateTarget.set(null)}
      />

      {/* Choose Context for Bot Handoff Modal */}
      <OchiDialog
        open={handoffModalBotId() !== null}
        title={t("bots.chooseContextTitle")}
        description={t("bots.selection")}
        maxWidth={480}
        onClose={() => handoffModalBotId.set(null)}
        footer={
          <>
            <Button
              variant="ghost"
              label={t("common.cancel")}
              onPress={() => handoffModalBotId.set(null)}
            />
            <Button
              variant="primary"
              label={t("bots.openDraft")}
              onPress={() => {
                const bid = handoffModalBotId();
                if (!bid) return;
                const msgIds = Object.entries(handoffSelectedMsgIds())
                  .filter(([, checked]) => checked)
                  .map(([id]) => id);
                const attIds = Object.entries(handoffSelectedAttIds())
                  .filter(([, checked]) => checked)
                  .map(([id]) => id);
                handoffModalBotId.set(null);
                openBotHandoffDirect(bid, msgIds, attIds);
              }}
            />
          </>
        }
      >
        <Scroll class="max-h-[320px]" contentClass="gap-2">
          {rawMessagesMeta()
            .slice(-8)
            .map((m) => (
              <View class="rounded-(--radius-sm) bg-sunken border border-border p-2.5 gap-1.5">
                <CheckboxControl
                  checked={Boolean(handoffSelectedMsgIds()[m.id])}
                  label={
                    m.role === "user"
                      ? t("chat.export.you")
                      : t("chat.export.assistant")
                  }
                  onChange={(checked) =>
                    handoffSelectedMsgIds.update((prev) => ({ ...prev, [m.id]: checked }))
                  }
                />
                <Text class="text-xs text-muted-foreground line-clamp-3 pl-6">
                  {m.content}
                </Text>
                <If when={(m.attachments?.length ?? 0) > 0}>
                  <View class="pl-6 gap-1 pt-1">
                    {(m.attachments ?? []).map((att) => (
                      <CheckboxControl
                        checked={Boolean(handoffSelectedAttIds()[att.id])}
                        label={att.name}
                        onChange={(checked) =>
                          handoffSelectedAttIds.update((prev) => ({
                            ...prev,
                            [att.id]: checked,
                          }))
                        }
                      />
                    ))}
                  </View>
                </If>
              </View>
            ))}
        </Scroll>
      </OchiDialog>

      <viewers.Viewers />
    </View>
  );
}
