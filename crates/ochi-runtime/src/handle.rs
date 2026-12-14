//! Live run handle with lock-free `/head` watch channel, zero-copy `broadcast`
//! fanout, replay ring buffer, and interactive wait/resume coordination.

use std::collections::VecDeque;
use std::future::Future;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use chrono::Utc;
use ochi_protocol::api::{RunHeadDto, RunSnapshotDto};
use ochi_protocol::domain::{
    ArtifactDto, CancelActor, ComputerPermissionAnswer, DecisionOutcome, RunDecision, RunPhase,
    RunStatus, TerminalOutcome, TextPhase, TokenUsage, WaitKind, WaitingPrompt,
};
use ochi_protocol::events::ServerFrame;
use ochi_protocol::i18n::{ErrorCode, Locale};
use ochi_protocol::ids::{RoundId, RunId, ThreadId};
use parking_lot::Mutex;
use tokio::sync::{broadcast, oneshot, watch};
use tokio_util::sync::CancellationToken;
use tracing::warn;

use crate::error::{PersistCause, RuntimeError};
use crate::event::EncodedEvent;
use crate::projection::{ReasoningDelta, RunProjection, ToolStepUpdate, reconcile_terminal};

/// Default broadcast channel capacity per live run.
pub const DEFAULT_BROADCAST_CAPACITY: usize = 256;

/// Default replay buffer size retained per run for `after_seq` catch-up.
pub const DEFAULT_REPLAY_BUFFER: usize = 256;

/// Answer delivered to a waiting run via [`RunHandle::resume`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WaitResolution {
    /// Raw answer text (or serialized permission choice).
    pub answer: String,
    /// Optional explicit update to `computer_granted`.
    pub computer_granted: Option<bool>,
    /// Optional authoritative decision receipt recorded on the run.
    pub decision: Option<RunDecision>,
}

/// Outcome returned when subscribing to a live run.
#[derive(Debug)]
pub struct RunSubscription {
    /// Initial frame(s) to send before polling `receiver`:
    /// either a full `RunSnapshot` (when `after_seq` was `None` or fell behind)
    /// or the contiguous replay events strictly after `after_seq`.
    pub catch_up: Vec<Arc<EncodedEvent>>,
    /// Live shared broadcast stream carrying zero-copy [`EncodedEvent`]s.
    pub receiver: broadcast::Receiver<Arc<EncodedEvent>>,
    /// Reference to the run handle so the transport can request a fresh snapshot
    /// whenever `receiver.recv()` reports `RecvError::Lagged(_)`.
    pub handle: Arc<RunHandle>,
    cursor: usize,
    done: bool,
}

impl RunSubscription {
    pub async fn next(&mut self) -> Result<Option<Arc<EncodedEvent>>, serde_json::Error> {
        if self.done {
            return Ok(None);
        }
        let event = loop {
            if let Some(event) = self.catch_up.get(self.cursor) {
                self.cursor += 1;
                break Arc::clone(event);
            }
            self.catch_up.clear();
            match self.receiver.recv().await {
                Ok(event) => break event,
                Err(broadcast::error::RecvError::Closed) => return Ok(None),
                Err(broadcast::error::RecvError::Lagged(_)) => {
                    *self = self.handle.subscribe(None)?;
                }
            }
        };
        self.done = match event.frame() {
            ServerFrame::RunSnapshot { snapshot } => snapshot.phase.is_terminal(),
            ServerFrame::RunPhaseChanged { phase, .. } => phase.is_terminal(),
            _ => false,
        };
        Ok(Some(event))
    }
}

struct RunInner {
    projection: RunProjection,
    replay: VecDeque<Arc<EncodedEvent>>,
    replay_capacity: usize,
    /// Active in-memory waiter registered by `wait_for_input`, if any.
    /// `None` for durably parked runs so `resume_with` never queues unread answers.
    waiter: Option<oneshot::Sender<String>>,
}

/// Thread-safe handle to a single live or cached run managed by [`crate::RunHub`].
///
/// - Reading `/head` is completely lock-free via `tokio::sync::watch`.
/// - Live subscribers share pre-encoded `Arc<EncodedEvent>` payloads over
///   `tokio::sync::broadcast`, avoiding per-subscriber cloning/serialization.
/// - Critical section locks (`parking_lot::Mutex`) are held only for in-memory
///   projection mutations, never across `.await` points.
pub struct RunHandle {
    run_id: RunId,
    thread_id: ThreadId,
    background: bool,
    holds_thread: bool,
    started: AtomicBool,
    cancel: CancellationToken,
    head_tx: watch::Sender<RunHeadDto>,
    events_tx: broadcast::Sender<Arc<EncodedEvent>>,
    inner: Mutex<RunInner>,
}

impl std::fmt::Debug for RunHandle {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let head = self.head();
        f.debug_struct("RunHandle")
            .field("run_id", &self.run_id)
            .field("thread_id", &self.thread_id)
            .field("seq", &head.seq)
            .field("status", &head.status)
            .field("started", &self.started.load(Ordering::Acquire))
            .finish_non_exhaustive()
    }
}

impl RunHandle {
    /// Constructs a new [`RunHandle`] from an initial snapshot and parent cancellation token.
    pub(crate) fn new(
        snapshot: RunSnapshotDto,
        parent_cancel: &CancellationToken,
        broadcast_capacity: usize,
        replay_capacity: usize,
    ) -> Self {
        let snapshot = reconcile_terminal(snapshot);
        let run_id = snapshot.run_id;
        let thread_id = snapshot.thread_id;
        let background = snapshot.background;
        let holds_thread = snapshot.holds_thread;

        let head = RunHeadDto {
            run_id,
            seq: snapshot.seq,
            status: snapshot.phase.status(),
            updated_at: snapshot.updated_at,
        };
        let (head_tx, _head_rx) = watch::channel(head);
        let (events_tx, _events_rx) = broadcast::channel(broadcast_capacity.max(16));

        Self {
            run_id,
            thread_id,
            background,
            holds_thread,
            started: AtomicBool::new(false),
            cancel: parent_cancel.child_token(),
            head_tx,
            events_tx,
            inner: Mutex::new(RunInner {
                projection: RunProjection::new(snapshot),
                replay: VecDeque::with_capacity(replay_capacity.min(512)),
                replay_capacity,
                waiter: None,
            }),
        }
    }

    /// Returns the run identifier.
    pub const fn run_id(&self) -> RunId {
        self.run_id
    }

    /// Returns the owning thread identifier.
    pub const fn thread_id(&self) -> ThreadId {
        self.thread_id
    }

    /// Returns `true` if this run executes in the background without blocking chat.
    pub const fn is_background(&self) -> bool {
        self.background
    }

    /// Returns `true` if this run holds the thread's exclusive execution slot.
    pub const fn holds_thread(&self) -> bool {
        self.holds_thread
    }

    /// Returns `true` while an executor task is currently running for this handle.
    pub fn is_started(&self) -> bool {
        self.started.load(Ordering::Acquire)
    }

    pub(crate) fn set_started(&self, value: bool) {
        self.started.store(value, Ordering::Release);
    }

    pub(crate) fn try_mark_started(&self) -> bool {
        self.started
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .is_ok()
    }

    /// Returns the child [`CancellationToken`] for this run.
    pub fn cancellation_token(&self) -> CancellationToken {
        self.cancel.clone()
    }

    /// Returns `true` if cancellation has been requested for this run.
    pub fn is_cancelled(&self) -> bool {
        self.cancel.is_cancelled()
    }

    /// Lock-free read of the current [`RunHeadDto`] via the `watch` channel.
    pub fn head(&self) -> RunHeadDto {
        self.head_tx.borrow().clone()
    }

    /// Subscribes to lock-free `/head` updates for this run.
    pub fn watch_head(&self) -> watch::Receiver<RunHeadDto> {
        self.head_tx.subscribe()
    }

    /// Returns the number of currently attached broadcast subscribers.
    pub fn subscriber_count(&self) -> usize {
        self.events_tx.receiver_count()
    }

    /// Returns a full cloned [`RunSnapshotDto`] of the current run state.
    pub fn snapshot(&self) -> RunSnapshotDto {
        self.inner.lock().projection.snapshot().clone()
    }

    /// Atomically subscribes to the live event stream and captures catch-up frames
    /// without missing any event emitted between snapshot and subscription.
    ///
    /// If `after_seq` is `Some(s)` and the replay ring buffer contains all events
    /// strictly greater than `s` (or `s == current_seq` on a live buffered run), returns only the delta
    /// events after `s`. Otherwise returns a single [`ServerFrame::RunSnapshot`].
    pub fn subscribe(
        self: &Arc<Self>,
        after_seq: Option<i64>,
    ) -> Result<RunSubscription, serde_json::Error> {
        let guard = self.inner.lock();
        let receiver = self.events_tx.subscribe();
        let current_seq = guard.projection.seq();

        let catch_up = if let Some(after) = after_seq {
            if after == current_seq
                && !guard.replay.is_empty()
                && !guard.projection.status().is_terminal()
            {
                Vec::new()
            } else if let Some(first) = guard.replay.front().and_then(|e| e.seq())
                && after >= first.saturating_sub(1)
                && after < current_seq
            {
                guard
                    .replay
                    .iter()
                    .filter(|ev| ev.seq().is_some_and(|s| s > after))
                    .cloned()
                    .collect()
            } else {
                let snapshot = guard.projection.snapshot().clone();
                vec![EncodedEvent::encode(ServerFrame::RunSnapshot { snapshot })?]
            }
        } else {
            let snapshot = guard.projection.snapshot().clone();
            vec![EncodedEvent::encode(ServerFrame::RunSnapshot { snapshot })?]
        };
        drop(guard);

        Ok(RunSubscription {
            catch_up,
            receiver,
            handle: Arc::clone(self),
            cursor: 0,
            done: false,
        })
    }

    /// Adopts an externally persisted snapshot when not actively started (or when
    /// resuming a parked waiting run) and `snapshot.seq > current_seq`.
    pub fn apply_snapshot(&self, snapshot: RunSnapshotDto) {
        let mut guard = self.inner.lock();
        let current_status = guard.projection.status();
        let can_apply = (!self.is_started()
            || (self.background && current_status == RunStatus::WaitingUser))
            && snapshot.seq > guard.projection.seq();
        if !can_apply {
            return;
        }
        self.replace_snapshot_locked(&mut guard, snapshot);
    }

    /// Publishes a committed cancellation of a queued or durably parked run.
    /// The parking executor may still be unwinding after giving up its slot.
    pub fn apply_inactive_cancellation(&self, mut snapshot: RunSnapshotDto) {
        let mut guard = self.inner.lock();
        if guard.projection.status().is_terminal() {
            return;
        }
        snapshot.seq = snapshot.seq.max(guard.projection.seq() + 1);
        self.replace_snapshot_locked(&mut guard, snapshot);
    }

    fn replace_snapshot_locked(&self, guard: &mut RunInner, snapshot: RunSnapshotDto) {
        guard.projection.replace(snapshot);
        let snapshot = guard.projection.snapshot();
        let frame = ServerFrame::RunPhaseChanged {
            run_id: snapshot.run_id,
            thread_id: snapshot.thread_id,
            seq: snapshot.seq,
            phase: snapshot.phase.clone(),
            usage: Some(snapshot.usage.clone()),
            decision: None,
            computer_granted: Some(snapshot.computer_granted),
            updated_at: snapshot.updated_at,
        };
        self.publish_frames_locked(guard, vec![frame]);
    }

    /// Adopts a fresh snapshot when starting a previously restored queued run.
    pub(crate) fn adopt_on_start(&self, snapshot: RunSnapshotDto) {
        let mut guard = self.inner.lock();
        let status = guard.projection.status();
        if status == RunStatus::Cancelling || status.is_terminal() {
            return;
        }
        if snapshot.background || matches!(status, RunStatus::Queued | RunStatus::WaitingUser) {
            self.replace_snapshot_locked(&mut guard, snapshot);
        }
    }

    /// Appends public text belonging to `(round_id, source_id)` with `phase`.
    pub fn append_text(
        &self,
        round_id: &RoundId,
        source_id: &str,
        text: &str,
        phase: TextPhase,
    ) -> Result<(), RuntimeError> {
        if self.cancel.is_cancelled() {
            return Err(RuntimeError::Cancelled);
        }
        let mut guard = self.inner.lock();
        let frames = guard
            .projection
            .append_text(round_id, source_id, text, phase)?;
        self.publish_frames_locked(&mut guard, frames);
        Ok(())
    }

    /// Appends reasoning/summary text for `(round_id, delta.source_id)`.
    pub fn append_reasoning(
        &self,
        round_id: &RoundId,
        delta: &ReasoningDelta,
    ) -> Result<(), RuntimeError> {
        if self.cancel.is_cancelled() {
            return Err(RuntimeError::Cancelled);
        }
        let mut guard = self.inner.lock();
        let frames = guard.projection.append_reasoning(round_id, delta)?;
        self.publish_frames_locked(&mut guard, frames);
        Ok(())
    }

    /// Marks all non-tool items in `round_id` complete and finalizes text phases.
    pub fn end_round(&self, round_id: &RoundId, is_final: bool) -> Result<(), RuntimeError> {
        if self.cancel.is_cancelled() {
            return Err(RuntimeError::Cancelled);
        }
        let mut guard = self.inner.lock();
        let frames = guard.projection.end_round(round_id, is_final)?;
        self.publish_frames_locked(&mut guard, frames);
        Ok(())
    }

    /// Creates or updates a tool invocation step.
    pub fn update_tool(
        &self,
        round_id: &RoundId,
        update: ToolStepUpdate,
    ) -> Result<(), RuntimeError> {
        let mut guard = self.inner.lock();
        let allow_finish_while_cancelling = !self.cancel.is_cancelled();
        let frames =
            guard
                .projection
                .update_tool(round_id, update, allow_finish_while_cancelling)?;
        self.publish_frames_locked(&mut guard, frames);
        Ok(())
    }

    /// Streams intermediate output onto the latest running occurrence of `source_id`.
    pub fn update_tool_progress(
        &self,
        source_id: &str,
        output: String,
    ) -> Result<(), RuntimeError> {
        if self.cancel.is_cancelled() {
            return Err(RuntimeError::Cancelled);
        }
        let mut guard = self.inner.lock();
        let frame = guard.projection.update_tool_progress(source_id, output)?;
        self.publish_frames_locked(&mut guard, vec![frame]);
        Ok(())
    }

    /// Accumulates token usage into the live run snapshot.
    pub fn add_usage(&self, usage: &TokenUsage) {
        let mut guard = self.inner.lock();
        let frame = guard.projection.add_usage(usage);
        self.publish_frames_locked(&mut guard, vec![frame]);
    }

    /// Publishes an artifact onto the live run snapshot.
    pub fn publish_artifact(&self, artifact: ArtifactDto) {
        let mut guard = self.inner.lock();
        let frame = guard.projection.publish_artifact(artifact);
        self.publish_frames_locked(&mut guard, vec![frame]);
    }

    /// Transitions between `Running` and `WaitingResource` while acquiring a shared lock (e.g. desktop).
    pub fn set_resource(&self, resource: Option<String>) {
        if self.cancel.is_cancelled() {
            return;
        }
        let mut guard = self.inner.lock();
        let phase = match resource {
            Some(r) if !r.is_empty() => RunPhase::WaitingResource { resource: r },
            _ => RunPhase::Running,
        };
        let current = &guard.projection.snapshot().phase;
        if !matches!(
            current,
            RunPhase::Running | RunPhase::WaitingResource { .. }
        ) || *current == phase
        {
            return;
        }
        let frames = guard.projection.set_phase(phase, None, None);
        self.publish_frames_locked(&mut guard, frames);
    }

    /// Revokes the active computer permission grant on this run.
    pub fn revoke_computer_grant(&self) {
        let mut guard = self.inner.lock();
        let phase = guard.projection.snapshot().phase.clone();
        let frames = guard.projection.set_phase(phase, None, Some(false));
        self.publish_frames_locked(&mut guard, frames);
    }

    /// Requests cancellation of this run.
    ///
    /// Transitions active runs into [`RunPhase::Cancelling`] (persisting via `persist`
    /// before firing the cancellation token) so the executor remains responsible for
    /// saving its final output and calling [`RunHandle::finalize`].
    pub async fn cancel_with<F, Fut, E>(
        &self,
        actor: CancelActor,
        persist: F,
    ) -> Result<bool, RuntimeError>
    where
        F: FnOnce(RunSnapshotDto) -> Fut,
        Fut: Future<Output = Result<(), E>>,
        E: Into<PersistCause>,
    {
        let next_snapshot = {
            let guard = self.inner.lock();
            let status = guard.projection.status();
            if !matches!(
                status,
                RunStatus::Running | RunStatus::WaitingUser | RunStatus::WaitingResource
            ) {
                return Ok(false);
            }
            let mut next = guard.projection.snapshot().clone();
            next.phase = RunPhase::Cancelling { actor };
            next.seq += 1;
            next.updated_at = Utc::now();
            next
        };

        persist(next_snapshot.clone())
            .await
            .map_err(|err| RuntimeError::Persist(err.into()))?;

        {
            let mut guard = self.inner.lock();
            if guard.projection.status().is_terminal() {
                return Ok(false);
            }
            let frames = guard
                .projection
                .set_phase(RunPhase::Cancelling { actor }, None, None);
            self.publish_frames_locked(&mut guard, frames);
        }

        self.cancel.cancel();
        Ok(true)
    }

    /// Requests cancellation without an external persistence callback.
    pub fn cancel_now(&self, actor: CancelActor) -> bool {
        let mut guard = self.inner.lock();
        let status = guard.projection.status();
        if !matches!(
            status,
            RunStatus::Running | RunStatus::WaitingUser | RunStatus::WaitingResource
        ) {
            return false;
        }
        let frames = guard
            .projection
            .set_phase(RunPhase::Cancelling { actor }, None, None);
        self.publish_frames_locked(&mut guard, frames);
        self.cancel.cancel();
        true
    }

    /// Triggers the underlying cancellation token directly (used during forced hub shutdown).
    pub(crate) fn request_context_cancel(&self) {
        self.cancel.cancel();
    }

    /// Parks the run in [`RunPhase::WaitingUser`] and asynchronously waits for
    /// [`RunHandle::resume_with`] or cancellation.
    pub async fn wait_for_input<F, Fut, E>(
        &self,
        prompt: WaitingPrompt,
        persist: F,
    ) -> Result<String, RuntimeError>
    where
        F: FnOnce(RunSnapshotDto) -> Fut,
        Fut: Future<Output = Result<(), E>>,
        E: Into<PersistCause>,
    {
        let (candidate, rx) = {
            let mut guard = self.inner.lock();
            if self.cancel.is_cancelled() || guard.projection.status().is_terminal() {
                return Err(RuntimeError::Cancelled);
            }
            if guard.waiter.as_ref().is_some_and(|tx| !tx.is_closed()) {
                return Err(RuntimeError::InvalidWaitState(
                    "run is already awaiting user input".to_owned(),
                ));
            }
            let (tx, rx) = oneshot::channel();
            guard.waiter = Some(tx);
            let mut candidate = guard.projection.snapshot().clone();
            candidate.phase = RunPhase::WaitingUser {
                prompt: prompt.clone(),
            };
            candidate.seq += 1;
            candidate.updated_at = Utc::now();
            (candidate, rx)
        };

        if let Err(err) = persist(candidate).await {
            self.inner.lock().waiter = None;
            return Err(RuntimeError::Persist(err.into()));
        }

        {
            let mut guard = self.inner.lock();
            if self.cancel.is_cancelled() || guard.projection.status().is_terminal() {
                guard.waiter = None;
                return Err(RuntimeError::Cancelled);
            }
            let frames = guard
                .projection
                .set_phase(RunPhase::WaitingUser { prompt }, None, None);
            self.publish_frames_locked(&mut guard, frames);
        }

        let result = tokio::select! {
            () = self.cancel.cancelled() => Err(RuntimeError::Cancelled),
            res = rx => res.map_err(|_| RuntimeError::Cancelled),
        };

        self.inner.lock().waiter = None;
        result
    }

    /// Parks a durable run in [`RunPhase::WaitingUser`] without holding an active task.
    pub async fn park<F, Fut, E>(
        &self,
        prompt: WaitingPrompt,
        persist: F,
    ) -> Result<(), RuntimeError>
    where
        F: FnOnce(RunSnapshotDto) -> Fut,
        Fut: Future<Output = Result<(), E>>,
        E: Into<PersistCause>,
    {
        let candidate = {
            let guard = self.inner.lock();
            if self.cancel.is_cancelled() || guard.projection.status() != RunStatus::Running {
                return Err(RuntimeError::Cancelled);
            }
            let mut candidate = guard.projection.snapshot().clone();
            candidate.phase = RunPhase::WaitingUser {
                prompt: prompt.clone(),
            };
            candidate.holds_thread = false;
            candidate.computer_granted = false;
            candidate.seq += 1;
            candidate.updated_at = Utc::now();
            candidate
        };

        persist(candidate)
            .await
            .map_err(|err| RuntimeError::Persist(err.into()))?;

        let mut guard = self.inner.lock();
        guard.waiter = None;
        if guard.projection.status().is_terminal() {
            return Ok(());
        }
        if self.cancel.is_cancelled() {
            return Err(RuntimeError::Cancelled);
        }
        guard.projection.release_thread();
        let frames =
            guard
                .projection
                .set_phase(RunPhase::WaitingUser { prompt }, None, Some(false));
        self.publish_frames_locked(&mut guard, frames);
        Ok(())
    }

    /// Resumes a run waiting in [`RunPhase::WaitingUser`], persisting consent/answer
    /// before waking any active in-memory waiter.
    pub async fn resume_with<F, Fut, E>(
        &self,
        resolution: WaitResolution,
        persist: F,
    ) -> Result<bool, RuntimeError>
    where
        F: FnOnce(RunSnapshotDto) -> Fut,
        Fut: Future<Output = Result<(), E>>,
        E: Into<PersistCause>,
    {
        let candidate = {
            let guard = self.inner.lock();
            if self.cancel.is_cancelled() {
                return Ok(false);
            }
            let RunPhase::WaitingUser { ref prompt } = guard.projection.snapshot().phase else {
                return Ok(false);
            };
            if prompt.kind == WaitKind::ComputerPermission {
                validate_computer_permission_answer(&resolution.answer)?;
            }

            let mut candidate = guard.projection.snapshot().clone();
            candidate.phase = RunPhase::Running;
            if let Some(granted) = resolution.computer_granted {
                candidate.computer_granted = granted;
            }
            if let Some(ref d) = resolution.decision {
                candidate.decisions.push(d.clone());
            }
            candidate.seq += 1;
            candidate.updated_at = Utc::now();
            candidate
        };

        persist(candidate)
            .await
            .map_err(|err| RuntimeError::Persist(err.into()))?;

        let waiter = {
            let mut guard = self.inner.lock();
            if self.cancel.is_cancelled()
                || !matches!(
                    guard.projection.snapshot().phase,
                    RunPhase::WaitingUser { .. }
                )
            {
                return Ok(false);
            }
            let waiter = guard.waiter.take();
            let frames = guard.projection.set_phase(
                RunPhase::Running,
                resolution.decision,
                resolution.computer_granted,
            );
            self.publish_frames_locked(&mut guard, frames);
            waiter
        };

        if let Some(tx) = waiter {
            let _ = tx.send(resolution.answer);
        }

        Ok(true)
    }

    /// Finalizes the run into a terminal outcome, persisting the authoritative
    /// terminal snapshot before publishing terminal events.
    pub async fn finalize<F, Fut, E>(
        &self,
        requested: TerminalOutcome,
        persist: F,
    ) -> Result<RunSnapshotDto, RuntimeError>
    where
        F: FnOnce(RunSnapshotDto) -> Fut,
        Fut: Future<Output = Result<(), E>>,
        E: Into<PersistCause>,
    {
        self.finalize_with_outcome(requested, |snapshot| async move {
            let RunPhase::Terminal { outcome } = snapshot.phase.clone() else {
                unreachable!("finalize passes a terminal candidate")
            };
            persist(snapshot).await.map(|()| outcome)
        })
        .await
    }

    /// Publishes the outcome selected by persistence, including a cancellation
    /// that committed while the executor was saving its terminal snapshot.
    pub async fn finalize_with_outcome<F, Fut, E>(
        &self,
        requested: TerminalOutcome,
        persist: F,
    ) -> Result<RunSnapshotDto, RuntimeError>
    where
        F: FnOnce(RunSnapshotDto) -> Fut,
        Fut: Future<Output = Result<TerminalOutcome, E>>,
        E: Into<PersistCause>,
    {
        let (mut candidate_projection, effective_outcome) = {
            let guard = self.inner.lock();
            if guard.projection.status().is_terminal() {
                return Ok(guard.projection.snapshot().clone());
            }
            let outcome = match guard.projection.snapshot().phase {
                RunPhase::Cancelling { actor } => TerminalOutcome::Cancelled { actor },
                _ if self.cancel.is_cancelled() => TerminalOutcome::Interrupted {
                    code: ErrorCode::RunInterrupted,
                    message: ErrorCode::RunInterrupted.format(Locale::En, None),
                },
                _ => requested,
            };
            (guard.projection.clone(), outcome)
        };
        let _preview_frames = candidate_projection.set_phase(
            RunPhase::Terminal {
                outcome: effective_outcome,
            },
            None,
            Some(false),
        );
        let snapshot_to_persist = candidate_projection.snapshot().clone();

        let persist_result = persist(snapshot_to_persist)
            .await
            .map_err(|err| -> PersistCause { err.into() });
        let final_outcome = match &persist_result {
            Ok(outcome) => outcome.clone(),
            Err(err) => {
                warn!(run_id = %self.run_id, error = %err, "failed to persist terminal run snapshot");
                TerminalOutcome::Failed {
                    code: ErrorCode::RunFailed,
                    message: ErrorCode::RunFailed.format(Locale::En, None),
                    params: None,
                }
            }
        };

        let final_snapshot = {
            let mut guard = self.inner.lock();
            if guard.projection.status().is_terminal() {
                return Ok(guard.projection.snapshot().clone());
            }
            let frames = guard.projection.set_phase(
                RunPhase::Terminal {
                    outcome: final_outcome,
                },
                None,
                Some(false),
            );
            self.publish_frames_locked(&mut guard, frames);
            guard.projection.snapshot().clone()
        };

        self.cancel.cancel();

        if let Err(err) = persist_result {
            return Err(RuntimeError::Persist(err));
        }
        Ok(final_snapshot)
    }

    /// Finalizes the run in-memory without an external persistence hook.
    pub fn finish_local(&self, requested: TerminalOutcome) -> RunSnapshotDto {
        let mut guard = self.inner.lock();
        if guard.projection.status().is_terminal() {
            return guard.projection.snapshot().clone();
        }
        let outcome = match guard.projection.snapshot().phase {
            RunPhase::Cancelling { actor } => TerminalOutcome::Cancelled { actor },
            _ if self.cancel.is_cancelled() => TerminalOutcome::Interrupted {
                code: ErrorCode::RunInterrupted,
                message: ErrorCode::RunInterrupted.format(Locale::En, None),
            },
            _ => requested,
        };
        let frames = guard
            .projection
            .set_phase(RunPhase::Terminal { outcome }, None, Some(false));
        self.publish_frames_locked(&mut guard, frames);
        let snap = guard.projection.snapshot().clone();
        drop(guard);
        self.cancel.cancel();
        snap
    }

    fn publish_frames_locked(&self, guard: &mut RunInner, frames: Vec<ServerFrame>) {
        if frames.is_empty() {
            return;
        }
        let head = RunHeadDto {
            run_id: self.run_id,
            seq: guard.projection.seq(),
            status: guard.projection.status(),
            updated_at: guard.projection.updated_at(),
        };
        self.head_tx.send_replace(head);

        for frame in frames {
            match EncodedEvent::encode(frame) {
                Ok(encoded) => {
                    if guard.replay_capacity > 0 {
                        while guard.replay.len() >= guard.replay_capacity {
                            guard.replay.pop_front();
                        }
                        guard.replay.push_back(Arc::clone(&encoded));
                    }
                    let _ = self.events_tx.send(encoded);
                }
                Err(err) => {
                    warn!(run_id = %self.run_id, error = %err, "failed to serialize run event frame");
                }
            }
        }
    }
}

/// Validates a computer permission answer choice against the protocol enum.
pub fn validate_computer_permission_answer(
    raw: &str,
) -> Result<ComputerPermissionAnswer, RuntimeError> {
    match raw {
        "allow_once" => Ok(ComputerPermissionAnswer::AllowOnce),
        "allow_thread" | "allow_session" => Ok(ComputerPermissionAnswer::AllowThread),
        "deny" => Ok(ComputerPermissionAnswer::Deny),
        _ => Err(RuntimeError::InvalidWaitState(
            "invalid computer permission choice".to_owned(),
        )),
    }
}

/// Helper to construct a [`RunDecision`] for a settled computer permission prompt.
pub fn computer_permission_decision(
    prompt: &WaitingPrompt,
    choice: ComputerPermissionAnswer,
) -> RunDecision {
    let (answer, outcome) = match choice {
        ComputerPermissionAnswer::AllowOnce => ("allow_once", DecisionOutcome::AllowedOnce),
        ComputerPermissionAnswer::AllowThread => ("allow_thread", DecisionOutcome::AllowedChat),
        ComputerPermissionAnswer::Deny => ("deny", DecisionOutcome::Denied),
    };
    RunDecision {
        checkpoint_id: prompt.checkpoint_id,
        kind: prompt.kind,
        question: prompt.question.clone(),
        options: prompt.options.clone(),
        answer: Some(answer.to_owned()),
        outcome,
        at: Utc::now(),
        action: prompt.action.clone(),
    }
}
