//! Lock-minimal live run registry, admission control, pruning, and graceful
//! `Drain` / `Shutdown` coordination via `CancellationToken` + `TaskTracker`.

use std::collections::HashSet;
use std::future::Future;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use chrono::{Duration as ChronoDuration, Utc};
use dashmap::DashMap;
use dashmap::mapref::entry::Entry;
use ochi_protocol::api::{RunHeadDto, RunSnapshotDto};
use ochi_protocol::domain::{RunPhase, RunStatus};
use ochi_protocol::ids::{RunId, ThreadId};
use tokio::sync::watch;
use tokio_util::sync::CancellationToken;
use tokio_util::task::TaskTracker;

use crate::error::RuntimeError;
use crate::handle::{DEFAULT_BROADCAST_CAPACITY, DEFAULT_REPLAY_BUFFER, RunHandle};
use crate::projection::reconcile_terminal;

/// Configuration for [`RunHub`].
#[derive(Debug, Clone, Copy)]
pub struct RunHubConfig {
    /// Broadcast channel capacity per run.
    pub broadcast_capacity: usize,
    /// Number of recent sequenced frames retained per run for `after_seq` catch-up.
    pub replay_buffer_capacity: usize,
    /// Maximum age of unreferenced terminal runs before pruning.
    pub terminal_ttl: Duration,
    /// Soft maximum cached runs before eager pruning of idle terminal runs.
    pub max_cached_runs: usize,
}

impl Default for RunHubConfig {
    fn default() -> Self {
        Self {
            broadcast_capacity: DEFAULT_BROADCAST_CAPACITY,
            replay_buffer_capacity: DEFAULT_REPLAY_BUFFER,
            terminal_ttl: Duration::from_mins(15),
            max_cached_runs: 100,
        }
    }
}

/// Lock-minimal live run coordinator managing in-memory runs, per-thread active
/// admission, lock-free `/head` reads, and graceful drain/shutdown.
pub struct RunHub {
    config: RunHubConfig,
    runs: DashMap<RunId, Arc<RunHandle>>,
    /// Maps `ThreadId` -> currently active foreground (`holds_thread`) `RunId`.
    active_by_thread: DashMap<ThreadId, RunId>,
    stopped: AtomicBool,
    root_cancel: CancellationToken,
    tracker: TaskTracker,
}

impl std::fmt::Debug for RunHub {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RunHub")
            .field("runs_count", &self.runs.len())
            .field("active_threads", &self.active_by_thread.len())
            .field("stopped", &self.stopped.load(Ordering::Acquire))
            .finish_non_exhaustive()
    }
}

impl Default for RunHub {
    fn default() -> Self {
        Self::new(RunHubConfig::default())
    }
}

impl RunHub {
    /// Creates a new [`RunHub`] with the given configuration.
    pub fn new(config: RunHubConfig) -> Self {
        Self {
            config,
            runs: DashMap::new(),
            active_by_thread: DashMap::new(),
            stopped: AtomicBool::new(false),
            root_cancel: CancellationToken::new(),
            tracker: TaskTracker::new(),
        }
    }

    /// Returns `true` if admission has been closed via `drain` or `shutdown`.
    pub fn is_stopped(&self) -> bool {
        self.stopped.load(Ordering::Acquire)
    }

    /// Returns a child cancellation token tied to the hub's root shutdown token.
    pub fn child_token(&self) -> CancellationToken {
        self.root_cancel.child_token()
    }

    /// Looks up a live or cached [`RunHandle`] by ID.
    pub fn get(&self, run_id: RunId) -> Option<Arc<RunHandle>> {
        self.runs
            .get(&run_id)
            .map(|entry| Arc::clone(entry.value()))
    }

    /// Lock-free read of a run's current [`RunHeadDto`].
    pub fn head(&self, run_id: RunId) -> Option<RunHeadDto> {
        self.runs.get(&run_id).map(|entry| entry.value().head())
    }

    /// Subscribes to lock-free `/head` changes for a run, if present in the hub.
    pub fn watch_head(&self, run_id: RunId) -> Option<watch::Receiver<RunHeadDto>> {
        self.runs
            .get(&run_id)
            .map(|entry| entry.value().watch_head())
    }

    /// Returns the currently active foreground run for a thread, if any.
    pub fn active_run_for_thread(&self, thread_id: ThreadId) -> Option<Arc<RunHandle>> {
        let run_id = *self.active_by_thread.get(&thread_id)?;
        let handle = self.get(run_id)?;
        if handle.head().status.is_active() {
            Some(handle)
        } else {
            None
        }
    }

    /// Registers a run and spawns `work` on the hub's [`TaskTracker`].
    ///
    /// Runs outlive the HTTP/WebSocket request that created them. If `after` is
    /// needed (e.g., draining the thread's queued next turn), use
    /// [`RunHub::start_with_after`].
    pub fn start<F, Fut>(
        self: &Arc<Self>,
        snapshot: RunSnapshotDto,
        work: F,
    ) -> Result<Arc<RunHandle>, RuntimeError>
    where
        F: FnOnce(Arc<RunHandle>) -> Fut + Send + 'static,
        Fut: Future<Output = ()> + Send + 'static,
    {
        self.start_with_after(snapshot, work, || async {})
    }

    /// Registers a run, runs `work(handle)`, clears its active slot once `work`
    /// completes, and then executes `after()` while still tracked by `drain`/`shutdown`.
    pub fn start_with_after<F, Fut, A, AFut>(
        self: &Arc<Self>,
        mut snapshot: RunSnapshotDto,
        work: F,
        after: A,
    ) -> Result<Arc<RunHandle>, RuntimeError>
    where
        F: FnOnce(Arc<RunHandle>) -> Fut + Send + 'static,
        Fut: Future<Output = ()> + Send + 'static,
        A: FnOnce() -> AFut + Send + 'static,
        AFut: Future<Output = ()> + Send + 'static,
    {
        if self.is_stopped() {
            return Err(RuntimeError::Shutdown);
        }

        self.prune_stale();

        if snapshot.phase == RunPhase::Queued {
            snapshot.phase = RunPhase::Running;
        }
        snapshot.updated_at = Utc::now();

        let run_id = snapshot.run_id;
        let thread_id = snapshot.thread_id;
        let holds_thread = snapshot.holds_thread && !snapshot.background;

        // Atomically claim the single active foreground slot for this thread.
        let mut claimed_slot = false;
        if holds_thread {
            match self.active_by_thread.entry(thread_id) {
                Entry::Vacant(slot) => {
                    slot.insert(run_id);
                    claimed_slot = true;
                }
                Entry::Occupied(mut slot) => {
                    let existing_id = *slot.get();
                    if existing_id != run_id {
                        let still_active = self
                            .get(existing_id)
                            .is_none_or(|h| h.head().status.is_active());
                        if still_active {
                            return Err(RuntimeError::RunExists);
                        }
                        slot.insert(run_id);
                        claimed_slot = true;
                    }
                }
            }
        }

        // Preserve any existing restored handle so attached subscribers and early
        // cancellation tokens stay intact beneath WS/SSE readers.
        let (handle, inserted_run) = match self.runs.entry(run_id) {
            Entry::Occupied(entry) => {
                let existing = Arc::clone(entry.get());
                drop(entry);
                if !existing.try_mark_started() {
                    if claimed_slot {
                        self.release_slot(thread_id, run_id);
                    }
                    return Err(RuntimeError::RunExists);
                }
                existing.adopt_on_start(snapshot.clone());
                (existing, false)
            }
            Entry::Vacant(entry) => {
                let created = Arc::new(RunHandle::new(
                    snapshot.clone(),
                    &self.root_cancel,
                    self.config.broadcast_capacity,
                    self.config.replay_buffer_capacity,
                ));
                created.set_started(true);
                entry.insert(Arc::clone(&created));
                (created, true)
            }
        };

        // Re-check shutdown right before spawning.
        if self.is_stopped() {
            handle.set_started(false);
            if claimed_slot {
                self.release_slot(thread_id, run_id);
            }
            if inserted_run {
                let _ = self.runs.remove(&run_id);
            }
            return Err(RuntimeError::Shutdown);
        }

        if claimed_slot && !handle.head().status.is_active() {
            self.release_slot(thread_id, run_id);
        }

        let hub = Arc::clone(self);
        let task_handle = Arc::clone(&handle);
        self.tracker.spawn(async move {
            work(Arc::clone(&task_handle)).await;
            if holds_thread {
                hub.release_slot(thread_id, run_id);
            }
            task_handle.set_started(false);
            after().await;
        });

        Ok(handle)
    }

    /// Frees the thread's foreground slot if `run_id` still holds it.
    fn release_slot(&self, thread_id: ThreadId, run_id: RunId) {
        self.active_by_thread
            .remove_if(&thread_id, |_, active| *active == run_id);
    }

    /// Installs a snapshot loaded from PostgreSQL without replacing an already
    /// registered live handle.
    pub fn restore(&self, snapshot: RunSnapshotDto) -> Arc<RunHandle> {
        let reconciled = reconcile_terminal(snapshot);
        self.prune_stale();

        if let Some(existing) = self.get(reconciled.run_id) {
            return existing;
        }

        let handle = Arc::new(RunHandle::new(
            reconciled,
            &self.root_cancel,
            self.config.broadcast_capacity,
            self.config.replay_buffer_capacity,
        ));
        let entry = self
            .runs
            .entry(handle.run_id())
            .or_insert_with(|| Arc::clone(&handle));
        Arc::clone(entry.value())
    }

    /// Restores or updates a handle from an externally persisted snapshot.
    pub fn apply_snapshot(&self, snapshot: RunSnapshotDto) -> Arc<RunHandle> {
        let handle = self.restore(snapshot.clone());
        handle.apply_snapshot(snapshot);
        handle
    }

    /// Removes cached runs belonging to the given threads (e.g. after account deletion).
    pub fn forget_threads(&self, thread_ids: &[ThreadId]) {
        if thread_ids.is_empty() {
            return;
        }
        let targets: HashSet<ThreadId> = thread_ids.iter().copied().collect();
        let to_remove: Vec<(RunId, ThreadId)> = self
            .runs
            .iter()
            .filter_map(|entry| {
                let h = entry.value();
                if targets.contains(&h.thread_id()) {
                    Some((h.run_id(), h.thread_id()))
                } else {
                    None
                }
            })
            .collect();

        for (run_id, thread_id) in to_remove {
            self.release_slot(thread_id, run_id);
            if let Some((_, handle)) = self.runs.remove(&run_id) {
                handle.request_context_cancel();
            }
        }
    }

    /// Closes admission and waits up to `timeout` for currently executing tasks
    /// to finish naturally without cancelling them.
    ///
    /// A timeout does not cancel in-flight runs; call [`RunHub::shutdown`] as the
    /// forced fallback.
    pub async fn drain(&self, timeout: Duration) -> Result<(), RuntimeError> {
        self.stopped.store(true, Ordering::Release);
        self.tracker.close();
        tokio::time::timeout(timeout, self.tracker.wait())
            .await
            .map_err(|_| RuntimeError::TimedOut)
    }

    /// Closes admission, cancels all hub-owned runs via the root [`CancellationToken`],
    /// and waits up to `timeout` for all executor tasks to exit cleanly.
    pub async fn shutdown(&self, timeout: Duration) -> Result<(), RuntimeError> {
        self.stopped.store(true, Ordering::Release);
        self.root_cancel.cancel();
        for entry in &self.runs {
            entry.value().request_context_cancel();
        }
        self.tracker.close();
        tokio::time::timeout(timeout, self.tracker.wait())
            .await
            .map_err(|_| RuntimeError::TimedOut)
    }

    /// Removes stale terminal runs that have no attached subscribers.
    pub fn prune_stale(&self) {
        let now = Utc::now();
        let ttl = ChronoDuration::from_std(self.config.terminal_ttl)
            .unwrap_or_else(|_| ChronoDuration::minutes(15));
        let over_cap = self.runs.len() > self.config.max_cached_runs;

        let stale_ids: Vec<RunId> = self
            .runs
            .iter()
            .filter_map(|entry| {
                let handle = entry.value();
                let head = handle.head();
                let is_idle_terminal = head.status.is_terminal()
                    && !handle.is_started()
                    && handle.subscriber_count() == 0;
                if is_idle_terminal
                    && (over_cap || now.signed_duration_since(head.updated_at) > ttl)
                {
                    Some(handle.run_id())
                } else {
                    None
                }
            })
            .collect();

        for id in stale_ids {
            let _ = self.runs.remove_if(&id, |_, handle| {
                let head = handle.head();
                head.status.is_terminal() && !handle.is_started() && handle.subscriber_count() == 0
            });
        }
    }

    /// Number of runs currently held in memory.
    pub fn len(&self) -> usize {
        self.runs.len()
    }

    /// Returns `true` when no runs are cached in memory.
    pub fn is_empty(&self) -> bool {
        self.runs.is_empty()
    }

    /// Returns the number of active (non-terminal) runs currently held in memory.
    pub fn active_count(&self) -> usize {
        self.runs
            .iter()
            .filter(|entry| {
                let status = entry.value().head().status;
                status.is_active() || status == RunStatus::Queued
            })
            .count()
    }
}
