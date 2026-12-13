//! Runtime orchestrator: durable thread queue claiming, priority dispatch
//! (human turns ahead of peer work), background worker supervision, graceful
//! `drain` + `shutdown` via `CancellationToken` + `TaskTracker`.

use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use ochi_protocol::api::{CreateRunRequest, RespondToRunRequest, RunSnapshotDto};
use ochi_protocol::domain::{
    CancelActor, ComputerPermissionAnswer, DecisionOutcome, MessageRole, ModelKind,
    ReasoningControlKind, RunOrigin, RunPhase, RunStatus, TerminalOutcome, ThreadKind, WaitKind,
    WaitingPrompt,
};
use ochi_protocol::i18n::{ErrorCode, Locale};
use ochi_protocol::ids::{AssistantId, CheckpointId, RoundId, RunId, ThreadId, UserId};
use ochi_runtime::handle::{RunHandle, WaitResolution, computer_permission_decision};
use ochi_runtime::hub::RunHub;
use ochi_store::Store;
use ochi_store::dispatch::RunExecMetadata;
use ochi_store::error::StoreError;
use ochi_store::runs::{
    ClaimedRun, CompleteRunInput, EnqueueRunInput, RunCancellation, RunCheckpointUpdate,
    TurnOptions,
};
use ochi_workspace::WorkspaceManager;
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;
use tokio_util::task::TaskTracker;
use tracing::{debug, info, warn};

use crate::accounts::AccountGate;
use crate::agent_loop::{AgentRunContext, LoopOutcome, RunnerMode, execute_agent_loop};
use crate::arbiter::ResourceArbiter;
use crate::bots::{flush_open_delivery_replies, route_bot_group_targets, run_bot_recovery_loop};
use crate::error::{EngineError, EngineResult};
use crate::memory::{enqueue_memory_extraction_if_eligible, run_memory_worker};
use crate::models::{
    TraceBridge, resolve_auxiliary_model, resolve_bot_model, resolve_ordinary_model,
    resolve_recorded_model, save_automatic_title, spawn_async_title_generation,
    synthesize_demo_title,
};
use crate::permit::DispatchPermit;
use crate::routines::run_routine_scheduler;

/// Default graceful shutdown drain window matching `docs/architecture.md` (up to 10 minutes).
pub const DEFAULT_DRAIN_TIMEOUT: Duration = Duration::from_mins(10);

/// Hand-off excerpt marker matching `ochi_client_core::domain_helpers::split_handoff`.
const HANDOFF_EXCERPTS_MARKER: &str =
    "\n\nSelected excerpts from another conversation, provided for this request:\n";
const MAX_HANDOFF_EXCERPTS: usize = 20;
const MAX_HANDOFF_EXCERPT_CHARS: usize = 2000;
const MAX_HANDOFF_TOTAL_CHARS: usize = 12_000;

/// Services the [`Orchestrator`] drives.
#[derive(Debug)]
pub struct OrchestratorDeps {
    pub store: Store,
    pub hub: Arc<RunHub>,
    pub arbiter: ResourceArbiter,
    pub accounts: AccountGate,
    pub traces: TraceBridge,
    pub workspace: Option<WorkspaceManager>,
    pub artifacts_root: PathBuf,
    pub runner_mode: RunnerMode,
}

/// Core orchestration coordinator managing queued run claiming, active execution,
/// and all background maintenance loops.
#[derive(Debug, Clone)]
pub struct Orchestrator {
    pub store: Store,
    pub hub: Arc<RunHub>,
    pub arbiter: ResourceArbiter,
    pub accounts: AccountGate,
    pub traces: TraceBridge,
    pub workspace: Option<WorkspaceManager>,
    pub artifacts_root: PathBuf,
    pub runner_mode: RunnerMode,
    wake_tx: mpsc::UnboundedSender<ThreadId>,
    cancel: CancellationToken,
    tracker: TaskTracker,
}

impl Orchestrator {
    /// Creates an [`Orchestrator`] and starts its background supervision loops:
    /// - Queued thread run dispatcher (event-driven wakeup + periodic recovery scan)
    /// - Unified Routine scheduler
    /// - Memory extraction/reindex/scrub worker
    /// - Bot wait expiry & open peer-delivery reply scanner
    /// - Provider trace hourly retention pruner
    pub fn start(
        OrchestratorDeps {
            store,
            hub,
            arbiter,
            accounts,
            traces,
            workspace,
            artifacts_root,
            runner_mode,
        }: OrchestratorDeps,
    ) -> Self {
        let (wake_tx, wake_rx) = mpsc::unbounded_channel::<ThreadId>();
        let cancel = CancellationToken::new();
        let tracker = TaskTracker::new();

        let orchestrator = Self {
            store,
            hub,
            arbiter,
            accounts,
            traces,
            workspace,
            artifacts_root,
            runner_mode,
            wake_tx,
            cancel,
            tracker,
        };

        orchestrator.spawn_background_loops(wake_rx);
        orchestrator
    }

    /// Returns a clone of the thread queue wakeup sender.
    pub fn wake_sender(&self) -> mpsc::UnboundedSender<ThreadId> {
        self.wake_tx.clone()
    }

    /// Signals the queue dispatcher to inspect `thread_id` immediately.
    pub fn wake_thread(&self, thread_id: ThreadId) {
        let _ = self.wake_tx.send(thread_id);
    }

    /// Submits a new human turn into `thread_id`, enforcing:
    /// - Bot threads reject client `model_id` or `effort` overrides (`BotModelManaged`).
    /// - Bot group threads route via `@mentions` -> reply -> pending wait -> all members.
    /// - Ordinary threads resolve the published chat model & persist the visible user message.
    pub async fn submit_turn(
        &self,
        user_id: UserId,
        thread_id: ThreadId,
        req: &CreateRunRequest,
        reply_to_assistant_id: Option<AssistantId>,
    ) -> EngineResult<Vec<RunSnapshotDto>> {
        let _acct_guard = self.accounts.begin(user_id)?;
        // Capture the target before I/O. A later turn can take the slot while this
        // submission validates, and must never be interrupted by this request.
        let stop_target = req
            .stop_current
            .then(|| self.hub.active_run_for_thread(thread_id))
            .flatten();

        let thread = self.store.get_thread(user_id, thread_id).await?;
        let timezone = req
            .timezone
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or("UTC")
            .to_owned();

        // Validate edit_message_id / retry_run_id before mutating or cancelling anything.
        let is_revision = req.edit_message_id.is_some() || req.retry_run_id.is_some();
        if req.edit_message_id.is_some() && req.retry_run_id.is_some() {
            return Err(EngineError::domain(
                ErrorCode::EditRetryConflict,
                "edit_message_id and retry_run_id cannot be combined",
            ));
        }
        if is_revision && thread.kind != ThreadKind::Direct {
            return Err(EngineError::domain(
                ErrorCode::BotSendFollowup,
                "Bot chats accept follow-ups as new messages",
            ));
        }
        if is_revision && self.hub.active_run_for_thread(thread_id).is_some() {
            return Err(EngineError::domain(
                ErrorCode::StopBeforeEdit,
                "stop the active run before editing or retrying",
            ));
        }

        // Enforce Bot admin-managed model invariant.
        let reasoning_override = req.budget_tokens.is_some() || req.reasoning_enabled.is_some();
        if thread.kind != ThreadKind::Direct
            && (req.model_id.is_some() || req.effort.is_some() || reasoning_override)
        {
            return Err(EngineError::domain(
                ErrorCode::BotModelManaged,
                "Bot model and reasoning effort are managed by administrators",
            ));
        }
        if req.budget_tokens.is_some() && req.reasoning_enabled.is_some()
            || reasoning_override
                && req
                    .effort
                    .as_ref()
                    .is_some_and(|effort| !effort.trim().is_empty())
        {
            return Err(EngineError::domain(
                ErrorCode::ReasoningUnsupported,
                "choose a single reasoning control",
            ));
        }

        let mut msg = req.message.trim().to_owned();
        let mut attachment_ids = req.attachment_ids.clone();
        if is_revision {
            let previous = self
                .store
                .revision_target(thread_id, req.edit_message_id, req.retry_run_id)
                .await?;
            if req.retry_run_id.is_some() {
                msg = previous.content;
            }
            if attachment_ids.is_empty() {
                attachment_ids.extend(previous.attachments.into_iter().map(|artifact| artifact.id));
            }
        }
        let has_handoff_excerpts = !req.handoff_source_message_ids.is_empty();
        if msg.is_empty() && attachment_ids.is_empty() && !has_handoff_excerpts {
            return Err(EngineError::domain(
                ErrorCode::MessageRequired,
                "message or attachment is required",
            ));
        }

        // Validate handoff source thread & load bounded attributed excerpts owned by `user_id`
        // (without granting the target Bot permission to read the source thread).
        if let Some(source_tid) = req.handoff_source_thread_id {
            self.store.get_thread(user_id, source_tid).await?;
        }
        let effective_message: String = if has_handoff_excerpts {
            if req.handoff_source_message_ids.len() > MAX_HANDOFF_EXCERPTS {
                return Err(EngineError::domain(
                    ErrorCode::BadRequest,
                    "too many handoff source messages selected",
                ));
            }
            let selected = self
                .store
                .load_handoff_source_messages(
                    user_id,
                    req.handoff_source_thread_id,
                    &req.handoff_source_message_ids,
                )
                .await?;
            format_handoff_prompt(&msg, &selected)?
        } else {
            msg.clone()
        };

        // Load attachment DTOs for the visible user message projection.
        let attachment_records = if attachment_ids.is_empty() {
            Vec::new()
        } else {
            self.store.get_artifacts(user_id, &attachment_ids).await?
        };
        let attachment_dtos: Vec<ochi_protocol::domain::ArtifactDto> = attachment_records
            .iter()
            .map(|r| r.artifact.clone())
            .collect();

        let origin = match req.handoff_source_thread_id {
            Some(source_thread_id) => RunOrigin::Handoff { source_thread_id },
            None => RunOrigin::Human,
        };

        // BotGroup fans out to routed member Bots — resolve model and targets BEFORE
        // persisting either the visible user message or any run.
        if thread.kind == ThreadKind::BotGroup {
            let (model_id, effort) = if self.runner_mode == RunnerMode::Demo {
                (None, String::new())
            } else {
                let resolved = resolve_bot_model(&self.store, &self.traces).await?;
                (Some(resolved.model.model.id), resolved.effort)
            };
            let members = self
                .store
                .list_bot_group_members(user_id, thread_id)
                .await?;
            let pending_waiter = find_pending_group_waiter(&self.store, thread_id).await?;
            let targets =
                route_bot_group_targets(&msg, &members, reply_to_assistant_id, pending_waiter);

            let run_inputs: Vec<EnqueueRunInput> = targets
                .into_iter()
                .map(|assistant_id| EnqueueRunInput {
                    user_id,
                    thread_id,
                    assistant_id: Some(assistant_id),
                    message: effective_message.clone(),
                    origin: RunOrigin::Group {
                        group_thread_id: thread_id,
                    },
                    background: false,
                    model_id,
                    effort: effort.clone(),
                    attachment_ids: attachment_ids.clone(),
                    timezone: timezone.clone(),
                })
                .collect();
            let snapshots = self
                .store
                .enqueue_turn_with_user_message(
                    &run_inputs,
                    thread_id,
                    &effective_message,
                    &attachment_dtos,
                    TurnOptions {
                        prioritize: req.stop_current,
                        ..Default::default()
                    },
                )
                .await?;
            if let Some(active) = stop_target {
                let _ = active.cancel_now(CancelActor::User);
            }
            self.wake_thread(thread_id);
            return Ok(snapshots);
        }

        // Ordinary direct or BotDirect thread — resolve model BEFORE persisting.
        let (assistant_id, model_id, effort, title_model_config) = match thread.kind {
            ThreadKind::BotDirect => {
                if self.runner_mode == RunnerMode::Demo {
                    (thread.assistant_id, None, String::new(), None)
                } else {
                    let resolved = resolve_bot_model(&self.store, &self.traces).await?;
                    (
                        thread.assistant_id,
                        Some(resolved.model.model.id),
                        resolved.effort,
                        None,
                    )
                }
            }
            ThreadKind::Direct => {
                let main = self.store.ensure_main_assistant(user_id).await?;
                let prefs = self.store.get_user_preferences(user_id).await?;
                let effective_requested = req.model_id.or(thread.model_id);
                let override_effort = req
                    .budget_tokens
                    .map(|budget| format!("budget:{budget}"))
                    .or_else(|| {
                        req.reasoning_enabled
                            .map(|enabled| if enabled { "on" } else { "off" }.to_owned())
                    });
                let effective_effort = override_effort
                    .as_deref()
                    .or(req.effort.as_deref())
                    .or_else(|| {
                        (effective_requested == thread.model_id && !thread.effort.is_empty())
                            .then_some(thread.effort.as_str())
                    });
                match resolve_ordinary_model(
                    &self.store,
                    &self.traces,
                    effective_requested,
                    effective_effort,
                    prefs.preferred_model_id,
                )
                .await
                {
                    Ok(resolved) => {
                        if req.reasoning_enabled.is_some()
                            && (resolved.model.model.reasoning_kind != ReasoningControlKind::Toggle
                                || !resolved.model.model.efforts.contains(&resolved.effort)
                                || resolved.config.effort_value.is_none())
                        {
                            return Err(EngineError::domain(
                                ErrorCode::ReasoningUnsupported,
                                "this model does not support the selected reasoning toggle",
                            ));
                        }
                        (
                            Some(main.assistant.id),
                            Some(resolved.model.model.id),
                            resolved.effort,
                            Some(resolved.config),
                        )
                    }
                    Err(_) if self.runner_mode == RunnerMode::Demo && !reasoning_override => {
                        (Some(main.assistant.id), None, String::new(), None)
                    }
                    Err(err) => return Err(err),
                }
            }
            ThreadKind::BotGroup => unreachable!(),
        };

        let run_input = EnqueueRunInput {
            user_id,
            thread_id,
            assistant_id,
            message: effective_message.clone(),
            origin,
            background: false,
            model_id,
            effort,
            attachment_ids,
            timezone,
        };
        let snapshots = self
            .store
            .enqueue_turn_with_user_message(
                std::slice::from_ref(&run_input),
                thread_id,
                &effective_message,
                &attachment_dtos,
                TurnOptions {
                    edit_message_id: req.edit_message_id,
                    retry_run_id: req.retry_run_id,
                    prioritize: req.stop_current,
                    save_model_selection: reasoning_override,
                },
            )
            .await?;
        if let Some(active) = stop_target {
            let _ = active.cancel_now(CancelActor::User);
        }

        // Kick off async title generation for untitled direct threads.
        if thread.kind == ThreadKind::Direct && thread.title.trim().is_empty() {
            let names: Vec<String> = attachment_dtos.iter().map(|a| a.name.clone()).collect();
            if let Some(title_config) = title_model_config {
                spawn_async_title_generation(
                    self.store.clone(),
                    self.traces.clone(),
                    self.accounts.clone(),
                    user_id,
                    thread_id,
                    msg.clone(),
                    names,
                    title_config,
                    self.runner_mode == RunnerMode::Demo,
                    self.cancel.child_token(),
                );
            } else if self.runner_mode == RunnerMode::Demo
                && thread.title_source == ochi_protocol::domain::TitleSource::Pending
                && let Some(demo_title) = synthesize_demo_title(&msg, &names)
            {
                save_automatic_title(&self.store, user_id, thread_id, &demo_title).await;
            }
        }

        self.wake_thread(thread_id);
        Ok(snapshots)
    }

    /// Responds to a waiting run checkpoint (both live in-memory ordinary waits
    /// and durable parked Bot checkpoints).
    pub async fn respond_to_run(
        &self,
        user_id: UserId,
        run_id: RunId,
        req: &RespondToRunRequest,
    ) -> EngineResult<RunSnapshotDto> {
        let _acct_guard = self.accounts.begin(user_id)?;

        // Verify ownership via thread lookup.
        let snapshot = self.store.get_run(run_id).await?;
        let _thread = self.store.get_thread(user_id, snapshot.thread_id).await?;

        let RunPhase::WaitingUser { ref prompt } = snapshot.phase else {
            return Err(EngineError::domain(
                ErrorCode::RunNotWaiting,
                "run is not currently waiting for input",
            ));
        };

        let (checkpoint_id, answer_str, computer_granted, decision_outcome) =
            settle_wait_response(prompt, req)?;

        // Durable parked Bot run (`holds_thread == false`): settle in DB & re-queue.
        if !snapshot.holds_thread {
            let updated = self
                .store
                .answer_bot_checkpoint(
                    user_id,
                    run_id,
                    checkpoint_id,
                    &answer_str,
                    decision_outcome,
                )
                .await?;
            self.hub.apply_snapshot(updated.clone());
            if updated.phase.status() == RunStatus::Queued {
                self.wake_thread(updated.thread_id);
            } else if updated.phase.is_terminal() {
                flush_open_delivery_replies(&self.store, &self.traces, &self.wake_tx).await;
            }
            return Ok(updated);
        }

        // Live in-memory wait (ordinary session holding its thread slot).
        let handle = self.hub.get(run_id).ok_or_else(|| {
            EngineError::domain(ErrorCode::RunNotWaiting, "waiting run is not active")
        })?;

        let decision = if prompt.kind == WaitKind::ComputerPermission
            && let RespondToRunRequest::ComputerPermission { choice, .. } = req
        {
            computer_permission_decision(prompt, *choice)
        } else {
            ochi_protocol::domain::RunDecision {
                checkpoint_id,
                kind: prompt.kind,
                question: prompt.question.clone(),
                options: prompt.options.clone(),
                answer: Some(answer_str.clone()),
                outcome: decision_outcome,
                at: chrono::Utc::now(),
                action: prompt.action.clone(),
            }
        };

        let store = self.store.clone();
        let attempt = fetch_run_attempt(&self.store, run_id).await?;
        let resumed = handle
            .resume_with(
                WaitResolution {
                    answer: answer_str,
                    computer_granted,
                    decision: Some(decision),
                },
                move |next_snap| async move {
                    store
                        .checkpoint_run(RunCheckpointUpdate {
                            run_id: next_snap.run_id,
                            attempt,
                            phase: &next_snap.phase,
                            items: &next_snap.items,
                            artifacts: &next_snap.artifacts,
                            usage: &next_snap.usage,
                            decisions: &next_snap.decisions,
                            checkpoint: None,
                            computer_granted: next_snap.computer_granted,
                            holds_thread: next_snap.holds_thread,
                        })
                        .await
                        .map(|_| ())
                        .map_err(|e| e.to_string())
                },
            )
            .await?;

        if !resumed {
            return Err(EngineError::domain(
                ErrorCode::RunNotWaiting,
                "run is no longer waiting",
            ));
        }

        Ok(handle.snapshot())
    }

    /// Requests cancellation of an active or queued run.
    pub async fn cancel_run(
        &self,
        user_id: UserId,
        run_id: RunId,
        actor: CancelActor,
    ) -> EngineResult<RunSnapshotDto> {
        let _acct_guard = self.accounts.begin(user_id)?;
        match self
            .store
            .request_run_cancellation(user_id, run_id, actor)
            .await?
        {
            RunCancellation::AlreadyTerminal(snapshot) => Ok(snapshot),
            RunCancellation::Cancelled(snapshot) => {
                self.hub
                    .restore(snapshot.clone())
                    .apply_inactive_cancellation(snapshot.clone());
                self.arbiter.release_run(run_id).await?;
                flush_open_delivery_replies(&self.store, &self.traces, &self.wake_tx).await;
                self.wake_thread(snapshot.thread_id);
                Ok(snapshot)
            }
            RunCancellation::Cancelling { snapshot, actor } => {
                if let Some(handle) = self.hub.get(run_id) {
                    let _ = handle.cancel_now(actor);
                    let live = handle.snapshot();
                    if matches!(
                        live.phase,
                        RunPhase::Cancelling { .. } | RunPhase::Terminal { .. }
                    ) {
                        return Ok(live);
                    }
                }
                // A worker that has claimed the row but has yet to register its
                // handle will observe the durable cancellation on startup.
                Ok(snapshot)
            }
        }
    }

    /// Gracefully pauses new queue claims and drains active runs and background
    /// tasks up to `timeout`, then forces cancellation of any stragglers.
    pub async fn drain_and_shutdown(&self, timeout: Duration) {
        info!(
            ?timeout,
            "orchestrator initiating graceful drain and shutdown"
        );
        self.cancel.cancel();
        self.tracker.close();

        // Wait for live runs in RunHub first (respecting SIGTERM 10-min drain policy).
        if let Err(err) = self.hub.shutdown(timeout).await {
            warn!(error = %err, "RunHub shutdown did not complete cleanly within timeout");
        }

        if tokio::time::timeout(Duration::from_secs(15), self.tracker.wait())
            .await
            .is_err()
        {
            warn!("background tasks still running after shutdown timeout");
        }
    }

    // ── Background Loops & Queue Claiming ─────────────────────────────────────

    fn spawn_background_loops(&self, mut wake_rx: mpsc::UnboundedReceiver<ThreadId>) {
        // 1. Thread run queue dispatcher (event-driven + 3s recovery sweep)
        let orch = self.clone();
        let cancel = self.cancel.clone();
        self.tracker.spawn(async move {
            let mut sweep = tokio::time::interval(Duration::from_secs(3));
            sweep.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

            // Initial startup recovery sweep.
            orch.sweep_queued_threads().await;

            loop {
                tokio::select! {
                    () = cancel.cancelled() => return,
                    Some(thread_id) = wake_rx.recv() => {
                        orch.dispatch_thread_queue(thread_id).await;
                    }
                    _ = sweep.tick() => {
                        orch.sweep_queued_threads().await;
                    }
                }
            }
        });

        // 2. Unified Routine scheduler
        let store = self.store.clone();
        let traces = self.traces.clone();
        let accounts = self.accounts.clone();
        let wake_tx = self.wake_tx.clone();
        let cancel = self.cancel.clone();
        self.tracker.spawn(async move {
            run_routine_scheduler(store, traces, accounts, wake_tx, cancel).await;
        });

        // 3. Memory background worker
        let store = self.store.clone();
        let traces = self.traces.clone();
        let accounts = self.accounts.clone();
        let cancel = self.cancel.clone();
        self.tracker.spawn(async move {
            run_memory_worker(store, traces, accounts, cancel).await;
        });

        // 4. Bot wait expiry & open peer-delivery reply recovery
        let store = self.store.clone();
        let traces = self.traces.clone();
        let hub = Arc::clone(&self.hub);
        let wake_tx = self.wake_tx.clone();
        let cancel = self.cancel.clone();
        self.tracker.spawn(async move {
            run_bot_recovery_loop(store, traces, hub, wake_tx, cancel).await;
        });

        // 5. Hourly provider trace retention pruning + startup prune
        let store = self.store.clone();
        let cancel = self.cancel.clone();
        self.tracker.spawn(async move {
            // The first tick fires immediately, covering startup.
            let mut hourly = tokio::time::interval(Duration::from_secs(3600));
            hourly.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            loop {
                tokio::select! {
                    () = cancel.cancelled() => return,
                    _ = hourly.tick() => {
                        if let Err(err) = store.prune_provider_traces().await {
                            warn!(error = %err, "provider trace pruning failed");
                        }
                    }
                }
            }
        });
    }

    async fn sweep_queued_threads(&self) {
        if self.cancel.is_cancelled() || self.hub.is_stopped() {
            return;
        }
        let threads: Vec<ThreadId> = match self.store.queued_thread_ids(64).await {
            Ok(threads) => threads,
            Err(err) => {
                warn!(error = %err, "queued thread sweep failed");
                return;
            }
        };
        for thread_id in threads {
            if self.cancel.is_cancelled() {
                return;
            }
            self.dispatch_thread_queue(thread_id).await;
        }
    }

    /// Claims and launches eligible foreground and background runs for `thread_id`.
    ///
    /// Enforces:
    /// - Human/handoff turns have priority over queued peer work.
    /// - Account maintenance pauses claims without failing or deleting runs.
    /// - Background runs claim independently of the foreground chat slot.
    async fn dispatch_thread_queue(&self, thread_id: ThreadId) {
        if self.cancel.is_cancelled() || self.hub.is_stopped() {
            return;
        }
        // Failures leave the runs queued; the next sweep retries.
        if let Err(err) = self.claim_thread_runs(thread_id).await {
            warn!(thread_id = %thread_id, error = %err, "failed to claim queued runs");
        }
    }

    async fn claim_thread_runs(&self, thread_id: ThreadId) -> EngineResult<()> {
        let user_id = fetch_thread_owner(&self.store, thread_id).await?;
        if self.accounts.is_in_maintenance(user_id) {
            return Ok(());
        }

        // Foreground slot: claim next run with human-over-peer priority. A finishing run
        // commits to the database before it leaves the hub; its after-hook wakes the
        // thread again once the in-memory slot is free.
        if self.hub.active_run_for_thread(thread_id).is_none()
            && let Some(claimed) = self.store.claim_next_run(thread_id, false).await?
        {
            self.launch_claimed_run(user_id, claimed);
        }

        // Background slot(s): claim independently.
        while let Some(claimed) = self.store.claim_next_run(thread_id, true).await? {
            self.launch_claimed_run(user_id, claimed);
        }
        Ok(())
    }

    fn launch_claimed_run(&self, user_id: UserId, claimed: ClaimedRun) {
        let orch = self.clone();
        let thread_id = claimed.snapshot.thread_id;
        let run_id = claimed.snapshot.run_id;
        let snapshot = claimed.snapshot.clone();

        let after_orch = self.clone();
        let res = self.hub.start_with_after(
            snapshot,
            move |handle| async move {
                Box::pin(orch.execute_claimed_run(user_id, claimed, handle)).await;
            },
            move || async move {
                after_orch.wake_thread(thread_id);
            },
        );

        if let Err(err) = res {
            debug!(run_id = %run_id, error = %err, "failed to launch claimed run on RunHub");
        }
    }

    async fn execute_claimed_run(
        &self,
        user_id: UserId,
        claimed: ClaimedRun,
        handle: Arc<RunHandle>,
    ) {
        let run_id = claimed.snapshot.run_id;
        let thread_id = claimed.snapshot.thread_id;
        let attempt = claimed.attempt;

        // Acquire account admission guard for the entire execution lifetime.
        let Ok(_acct_guard) = self.accounts.begin(user_id) else {
            // Maintenance began just after claim: interrupt cleanly.
            self.finalize_run(
                &handle,
                attempt,
                TerminalOutcome::Interrupted {
                    code: ErrorCode::AccountBusy,
                    message: ErrorCode::AccountBusy.format(Locale::En, None),
                },
                None,
            )
            .await;
            return;
        };

        let meta = match fetch_run_exec_metadata(&self.store, run_id, attempt).await {
            Ok(m) => m,
            Err(err) => {
                self.finalize_run(&handle, attempt, error_to_terminal(&err), None)
                    .await;
                return;
            }
        };

        let mut permit = match DispatchPermit::mint(
            &self.store,
            user_id,
            thread_id,
            run_id,
            attempt,
            claimed.snapshot.origin.clone(),
            claimed.snapshot.background,
            meta.hops,
            meta.timezone.clone(),
            claimed.snapshot.computer_granted,
            meta.assistant_id,
        )
        .await
        {
            Ok(p) => p,
            Err(err) => {
                self.finalize_run(&handle, attempt, error_to_terminal(&err), None)
                    .await;
                return;
            }
        };

        let settings = match self.store.get_app_settings().await {
            Ok(settings) => settings,
            Err(err) => {
                let outcome = error_to_terminal(&err.into());
                self.finalize_run(&handle, attempt, outcome, None).await;
                return;
            }
        };
        self.traces.set_debug_enabled(settings.debug_mode);

        // Resolve the exact recorded model (never falls back on Bot resume).
        let model_res = if self.runner_mode == RunnerMode::Demo {
            Ok(dummy_demo_provider_config())
        } else {
            match claimed.snapshot.model_id {
                Some(mid) => resolve_recorded_model(
                    &self.store,
                    &self.traces,
                    mid,
                    claimed.snapshot.effort.as_deref().unwrap_or(""),
                )
                .await
                .map(|r| r.config),
                None if permit.is_bot() => resolve_bot_model(&self.store, &self.traces)
                    .await
                    .map(|r| r.config),
                None => resolve_ordinary_model(&self.store, &self.traces, None, None, None)
                    .await
                    .map(|r| r.config),
            }
        };

        let model_config = match model_res {
            Ok(config) => self.traces.observe_run(config, run_id),
            Err(err) => {
                self.finalize_run(&handle, attempt, error_to_terminal(&err), None)
                    .await;
                return;
            }
        };

        let compaction_config = if self.runner_mode == RunnerMode::Live {
            // An unusable compaction model leaves compaction to the run's own model.
            resolve_auxiliary_model(
                &self.store,
                &self.traces,
                settings.compaction_model_id,
                ModelKind::Chat,
            )
            .await
            .unwrap_or_else(|err| {
                warn!(run_id = %run_id, error = %err, "compaction model unavailable");
                None
            })
            .map(|r| self.traces.observe_run(r.config, run_id))
        } else {
            None
        };

        let user_prompt = claimed.pending_message.clone().unwrap_or_default();
        let agent_ctx = AgentRunContext {
            store: self.store.clone(),
            traces: self.traces.clone(),
            arbiter: self.arbiter.clone(),
            workspace: self.workspace.clone(),
            artifacts_root: self.artifacts_root.clone(),
            wake_tx: self.wake_tx.clone(),
            runner_mode: self.runner_mode,
            model_config,
            compaction_config,
            system_prompt: settings.system_prompt,
            max_tool_rounds: usize::try_from(settings.max_tool_rounds.max(1)).unwrap_or(48),
            user_prompt: user_prompt.clone(),
            attachment_ids: claimed.pending_attachment_ids,
        };

        let cancel = handle.cancellation_token();
        let outcome = if meta.cancelling || cancel.is_cancelled() {
            LoopOutcome::Cancelled
        } else {
            Box::pin(execute_agent_loop(
                agent_ctx,
                Arc::clone(&handle),
                permit.clone(),
                cancel,
            ))
            .await
        };

        // Always release all resource leases on exit from the active loop.
        if let Err(err) = self.arbiter.release_run(run_id).await {
            warn!(run_id = %run_id, error = %err, "failed to release run leases");
        }

        match outcome {
            LoopOutcome::Parked => {
                // Durable Bot park: DO NOT finalize or clean up workspace Jobs.
                debug!(run_id = %run_id, "Bot run parked cleanly");
                return;
            }
            LoopOutcome::Completed { final_text } => {
                let text_opt = (!final_text.trim().is_empty()).then_some(final_text.as_str());
                let completed = self
                    .finalize_run(&handle, attempt, TerminalOutcome::Completed, text_opt)
                    .await;

                if completed {
                    // Queue any late steering instructions as follow-up turns.
                    match self.store.queue_late_run_instructions(run_id).await {
                        Ok(0) => {}
                        Ok(_) => self.wake_thread(thread_id),
                        Err(err) => {
                            warn!(run_id = %run_id, error = %err, "failed to queue late instructions");
                        }
                    }

                    // The run already completed; memory extraction is best-effort.
                    if let Err(err) = self.enqueue_extraction(&mut permit, &user_prompt).await {
                        warn!(run_id = %run_id, error = %err, "failed to enqueue memory extraction");
                    }
                }

                // Workspace cleanup: clean up finite tasks; keep explicit services on success.
                self.finish_workspace_run(&permit, "finish", !completed)
                    .await;
            }
            LoopOutcome::Cancelled => {
                let outcome = TerminalOutcome::Cancelled {
                    actor: CancelActor::User,
                };
                self.finalize_run(&handle, attempt, outcome, None).await;
                self.finish_workspace_run(&permit, "cancel", true).await;
            }
            LoopOutcome::Failed(err) => {
                self.finalize_run(&handle, attempt, error_to_terminal(&err), None)
                    .await;
                self.finish_workspace_run(&permit, "fail", true).await;
            }
        }

        // Trigger correlated peer delivery replies if this run was a peer recipient.
        flush_open_delivery_replies(&self.store, &self.traces, &self.wake_tx).await;
    }

    /// Enqueues memory extraction, re-checking the live dual gate so user text
    /// is never queued after memory was switched off mid-run.
    async fn enqueue_extraction(
        &self,
        permit: &mut DispatchPermit,
        user_prompt: &str,
    ) -> EngineResult<()> {
        permit.refresh_live_gates(&self.store).await?;
        enqueue_memory_extraction_if_eligible(
            &self.store,
            permit.user_id,
            permit.thread_id,
            permit.run_id,
            permit.project_id,
            permit.assistant_id,
            permit.memory,
            user_prompt,
        )
        .await
    }

    async fn finish_workspace_run(
        &self,
        permit: &DispatchPermit,
        round: &str,
        cancel_services: bool,
    ) {
        let Some(ws) = &self.workspace else {
            return;
        };
        let scope = permit.to_run_scope(&RoundId::from_raw(round), "");
        if let Err(err) = ws.finish_run(&scope, cancel_services).await {
            warn!(run_id = %permit.run_id, error = %err, "workspace run cleanup failed");
        }
    }

    async fn finalize_run(
        &self,
        handle: &RunHandle,
        attempt: i64,
        requested: TerminalOutcome,
        final_text: Option<&str>,
    ) -> bool {
        let store = self.store.clone();
        let text_owned = final_text.map(ToOwned::to_owned);

        handle
            .finalize_with_outcome(requested, move |snapshot| async move {
                let RunPhase::Terminal { outcome } = &snapshot.phase else {
                    unreachable!("finalize passes a terminal candidate")
                };
                let persisted = store
                    .finish_claimed_run(CompleteRunInput {
                        run_id: snapshot.run_id,
                        attempt,
                        outcome,
                        items: &snapshot.items,
                        artifacts: &snapshot.artifacts,
                        usage: &snapshot.usage,
                        decisions: &snapshot.decisions,
                        final_assistant_text: matches!(outcome, TerminalOutcome::Completed)
                            .then_some(text_owned.as_deref())
                            .flatten(),
                    })
                    .await?;
                let RunPhase::Terminal { outcome } = persisted.phase else {
                    unreachable!("finishing an attempt returns a terminal snapshot")
                };
                Ok::<TerminalOutcome, StoreError>(outcome)
            })
            .await
            .inspect_err(|err| {
                warn!(run_id = %handle.snapshot().run_id, error = %err, "failed to finalize run");
            })
            .is_ok_and(|snapshot| snapshot.phase.status() == RunStatus::Completed)
    }
}

// ── Storage Query Helpers for Orchestration ───────────────────────────────────

async fn fetch_run_exec_metadata(
    store: &Store,
    run_id: RunId,
    attempt: i64,
) -> EngineResult<RunExecMetadata> {
    store
        .run_exec_metadata(run_id, attempt)
        .await?
        .ok_or_else(|| EngineError::domain(ErrorCode::NotFound, "run not found"))
}

async fn fetch_run_attempt(store: &Store, run_id: RunId) -> EngineResult<i64> {
    store
        .run_attempt(run_id)
        .await?
        .ok_or_else(|| EngineError::domain(ErrorCode::NotFound, "run not found"))
}

async fn fetch_thread_owner(store: &Store, thread_id: ThreadId) -> EngineResult<UserId> {
    store.thread_owner(thread_id).await.map_err(Into::into)
}

async fn find_pending_group_waiter(
    store: &Store,
    group_thread_id: ThreadId,
) -> EngineResult<Option<AssistantId>> {
    store
        .pending_group_waiter(group_thread_id)
        .await
        .map_err(Into::into)
}

fn format_handoff_prompt(
    user_message: &str,
    excerpts: &[(ochi_protocol::ids::MessageId, MessageRole, String)],
) -> EngineResult<String> {
    let mut entries: Vec<String> = Vec::with_capacity(excerpts.len());
    let mut total_chars: usize = 0;

    for (_id, role, content) in excerpts {
        let prefix = match role {
            MessageRole::User => "user: ",
            MessageRole::Assistant => "assistant: ",
            MessageRole::System => "system: ",
        };
        let remaining = MAX_HANDOFF_TOTAL_CHARS.saturating_sub(total_chars);
        if remaining == 0 {
            break;
        }
        let budget = remaining.min(MAX_HANDOFF_EXCERPT_CHARS);
        let trimmed = content.trim();
        let mut clipped: String = trimmed.chars().take(budget).collect();
        if trimmed.chars().count() > budget {
            clipped.push('…');
        }
        total_chars = total_chars.saturating_add(clipped.chars().count());
        entries.push(format!("{prefix}{clipped}"));
    }

    if entries.is_empty() {
        return Ok(user_message.to_owned());
    }
    let serialized = serde_json::to_string(&entries)?;
    Ok(format!(
        "{user_message}{HANDOFF_EXCERPTS_MARKER}{serialized}"
    ))
}

fn error_to_terminal(err: &EngineError) -> TerminalOutcome {
    TerminalOutcome::Failed {
        code: err.error_code(),
        message: err.public_message(Locale::En),
        params: err.error_params(),
    }
}

fn settle_wait_response(
    prompt: &WaitingPrompt,
    req: &RespondToRunRequest,
) -> EngineResult<(CheckpointId, String, Option<bool>, DecisionOutcome)> {
    let checkpoint_id = match req {
        RespondToRunRequest::Question { checkpoint_id, .. }
        | RespondToRunRequest::ComputerPermission { checkpoint_id, .. }
        | RespondToRunRequest::Approval { checkpoint_id, .. }
        | RespondToRunRequest::UncertainAck { checkpoint_id, .. } => *checkpoint_id,
    };
    if prompt.checkpoint_id != checkpoint_id {
        return Err(EngineError::domain(
            ErrorCode::RunNotWaiting,
            "checkpoint id does not match active wait",
        ));
    }

    let (answer, computer_granted, outcome) = match (prompt.kind, req) {
        (WaitKind::Question, RespondToRunRequest::Question { answer, .. }) => {
            (answer.clone(), None, DecisionOutcome::Answered)
        }
        (WaitKind::Approval, RespondToRunRequest::Approval { approved, .. }) => {
            if *approved {
                ("approve".to_owned(), None, DecisionOutcome::Approved)
            } else {
                ("deny".to_owned(), None, DecisionOutcome::Denied)
            }
        }
        (WaitKind::Uncertain, RespondToRunRequest::UncertainAck { continue_run, .. }) => {
            if *continue_run {
                ("verified".to_owned(), None, DecisionOutcome::Continued)
            } else {
                ("stop".to_owned(), None, DecisionOutcome::Stopped)
            }
        }
        (WaitKind::ComputerPermission, RespondToRunRequest::ComputerPermission { choice, .. }) => {
            match choice {
                ComputerPermissionAnswer::AllowOnce => (
                    "allow_once".to_owned(),
                    Some(true),
                    DecisionOutcome::AllowedOnce,
                ),
                ComputerPermissionAnswer::AllowThread => (
                    "allow_thread".to_owned(),
                    Some(true),
                    DecisionOutcome::AllowedChat,
                ),
                ComputerPermissionAnswer::Deny => {
                    ("deny".to_owned(), Some(false), DecisionOutcome::Denied)
                }
            }
        }
        _ => {
            return Err(EngineError::domain(
                ErrorCode::InvalidBotDecision,
                "response does not match the active wait kind",
            ));
        }
    };

    if prompt.kind != WaitKind::Question
        && !prompt.options.is_empty()
        && !prompt.options.iter().any(|option| option == &answer)
    {
        return Err(EngineError::domain(
            ErrorCode::InvalidBotDecision,
            "answer is not one of the offered options",
        ));
    }

    Ok((checkpoint_id, answer, computer_granted, outcome))
}

fn dummy_demo_provider_config() -> ochi_llm::config::ProviderConfig {
    ochi_llm::config::ProviderConfig {
        base_url: "http://127.0.0.1:0".to_owned(),
        protocol: ochi_protocol::domain::ProviderProtocol::OpenAi,
        api_key: String::new(),
        remote_model: "demo".to_owned(),
        model_id: None,
        provider_id: None,
        headers: std::collections::BTreeMap::new(),
        timeout_seconds: 30,
        allow_no_key: true,
        effort: String::new(),
        effort_parameter: String::new(),
        effort_value: None,
        effort_mapping: std::collections::BTreeMap::new(),
        reasoning_kind: ochi_protocol::domain::ReasoningControlKind::None,
        reasoning_budget: 0,
        reasoning_budget_min: 0,
        reasoning_budget_max: 0,
        context_window: 32_768,
        output_token_limit: 0,
        supports_tools: true,
        supports_vision: false,
        observe_diagnostic: None,
        trace_sink: None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ochi_protocol::domain::{WaitAction, WaitKind, WaitingPrompt};
    use serde_json::json;

    fn prompt(kind: WaitKind, options: &[&str]) -> WaitingPrompt {
        WaitingPrompt {
            checkpoint_id: CheckpointId::new_v7(),
            kind,
            question: "Settle this wait".to_owned(),
            options: options.iter().map(|option| (*option).to_owned()).collect(),
            renewed: false,
            expires_at: None,
            action: Some(WaitAction {
                tool: "exec".to_owned(),
                arguments: json!({"command": "ls"}),
            }),
        }
    }

    #[test]
    fn response_kind_must_match_the_active_wait() -> EngineResult<()> {
        let approval = prompt(WaitKind::Approval, &["approve", "deny"]);
        let question = RespondToRunRequest::Question {
            checkpoint_id: approval.checkpoint_id,
            answer: "yes".to_owned(),
        };
        assert!(settle_wait_response(&approval, &question).is_err());

        let approved = RespondToRunRequest::Approval {
            checkpoint_id: approval.checkpoint_id,
            approved: true,
            note: None,
        };
        let settled = settle_wait_response(&approval, &approved)?;
        assert_eq!(settled.1, "approve");
        assert_eq!(settled.3, DecisionOutcome::Approved);
        Ok(())
    }

    #[test]
    fn stale_checkpoint_is_rejected() {
        let uncertain = prompt(WaitKind::Uncertain, &["verified", "stop"]);
        let stale = RespondToRunRequest::UncertainAck {
            checkpoint_id: CheckpointId::new_v7(),
            continue_run: true,
        };
        assert!(settle_wait_response(&uncertain, &stale).is_err());
    }

    #[test]
    fn computer_permission_choice_maps_to_its_answer() -> EngineResult<()> {
        let permission = prompt(
            WaitKind::ComputerPermission,
            &["allow_once", "allow_thread", "deny"],
        );
        let allow = RespondToRunRequest::ComputerPermission {
            checkpoint_id: permission.checkpoint_id,
            choice: ComputerPermissionAnswer::AllowThread,
        };
        let settled = settle_wait_response(&permission, &allow)?;
        assert_eq!(settled.1, "allow_thread");
        assert_eq!(settled.2, Some(true));
        assert_eq!(settled.3, DecisionOutcome::AllowedChat);
        Ok(())
    }
}
