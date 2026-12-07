//! Actor-based shared resource arbiter (`ResourceArbiter`) backed by a pure,
//! deterministic synchronous state-transition kernel (`ArbiterCore`).
//!
//! Enforces every resource admission invariant from `docs/architecture.md`:
//! - Atomic multi-key claims (`desktop:<computer_id>`, `project:<project_id>`).
//! - Strict FIFO ordering across runs and manual desktop control.
//! - Continuous GUI segment lease retention between consecutive observations/actions.
//! - Expanding a resource set releases the previous segment BEFORE queuing the whole set
//!   (never holds one resource while waiting for another).
//! - Foreground checkpoint parking (2m -> 4m -> 8m -> 15m cap) that releases leases,
//!   retains original FIFO sequence, and never runs in the background.
//! - `computer_queue` cancel / continue with original priority.
//! - Live workspace Job occupancy check before granting a desktop lease.

use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;
use std::time::{Duration, Instant};

use chrono::{DateTime, Utc};
use ochi_protocol::i18n::ErrorCode;
use ochi_protocol::ids::{ComputerId, ProjectId, RunId, ThreadId, UserId};
use serde::{Deserialize, Serialize};
use tokio::sync::{mpsc, oneshot, watch};
use tokio_util::sync::CancellationToken;

use crate::error::{EngineError, EngineResult};

/// Default first checkpoint wait duration (2 minutes).
pub const INITIAL_CHECKPOINT_DURATION: Duration = Duration::from_mins(2);
/// Maximum checkpoint wait duration (15 minutes).
pub const MAX_CHECKPOINT_DURATION: Duration = Duration::from_mins(15);
/// Interval for polling live workspace Job occupancy when a ticket is at the head of the queue.
pub const JOB_POLL_INTERVAL: Duration = Duration::from_millis(500);

/// Computes the checkpoint wait duration for `checkpoints` prior pauses:
/// 2m -> 4m -> 8m -> 15m cap.
pub fn checkpoint_duration(checkpoints: u32) -> Duration {
    let shift = checkpoints.min(3);
    let secs = INITIAL_CHECKPOINT_DURATION
        .as_secs()
        .saturating_mul(1_u64 << shift);
    Duration::from_secs(secs.min(MAX_CHECKPOINT_DURATION.as_secs()))
}

/// A shared resource that can be leased. Serialized as `desktop:<id>` / `project:<id>`.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum ResourceKey {
    Desktop(ComputerId),
    Project(ProjectId),
}

impl std::fmt::Display for ResourceKey {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Desktop(id) => write!(f, "desktop:{id}"),
            Self::Project(id) => write!(f, "project:{id}"),
        }
    }
}

impl Serialize for ResourceKey {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.collect_str(self)
    }
}

/// Canonical resource key for a Computer desktop lease.
pub fn desktop_resource_key(computer_id: &ComputerId) -> ResourceKey {
    ResourceKey::Desktop(computer_id.clone())
}

/// Canonical resource key for a Project workspace lease.
pub const fn project_resource_key(project_id: ProjectId) -> ResourceKey {
    ResourceKey::Project(project_id)
}

/// Kind of resource a queued request is waiting for.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ResourceClass {
    Desktop,
    Project,
}

impl ResourceClass {
    /// A request that includes any desktop is a desktop wait.
    pub fn of(keys: &[ResourceKey]) -> Self {
        if keys.iter().any(|k| matches!(k, ResourceKey::Desktop(_))) {
            Self::Desktop
        } else {
            Self::Project
        }
    }

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Desktop => "desktop",
            Self::Project => "project",
        }
    }
}

/// State of a queued request.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum QueueStatus {
    /// Actively blocking.
    Waiting,
    /// Parked after a checkpoint.
    Paused,
}

/// Identity of a resource lease holder or queued requester.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum ResourceOwner {
    /// An executing agent run.
    Run {
        user_id: UserId,
        thread_id: ThreadId,
        run_id: RunId,
    },
    /// A human manually controlling a Computer via VNC.
    Manual { user_id: UserId, control_id: String },
}

impl ResourceOwner {
    /// Returns `true` if this owner is a manual desktop control session.
    pub const fn is_manual(&self) -> bool {
        matches!(self, Self::Manual { .. })
    }

    /// Returns the `RunId` if this owner is an agent run.
    pub const fn run_id(&self) -> Option<RunId> {
        match self {
            Self::Run { run_id, .. } => Some(*run_id),
            Self::Manual { .. } => None,
        }
    }
}

/// Snapshot of a queued or paused resource wait returned at checkpoints or on state updates.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ResourceQueueCheckpoint {
    pub request_id: String,
    pub status: QueueStatus,
    pub resource: ResourceClass,
    pub executed: bool,
    pub sequence: u64,
    pub elapsed_ms: i64,
    pub active_wait_ms: i64,
    pub observed_at: DateTime<Utc>,
    pub waiting_ahead: usize,
    pub ready_count: usize,
    pub checkpoint_count: u32,
}

/// Outcome of a foreground resource acquisition request.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ResourceAdmission {
    /// All requested keys are now owned by this requester.
    Granted {
        /// Keys that were newly acquired (not already held by this owner).
        acquired: Vec<ResourceKey>,
        /// `true` when at least one key was freshly acquired (triggers fresh desktop observation).
        fresh: bool,
    },
    /// Wait reached a reporting checkpoint (or was already parked); caller must return
    /// `executed: false` and let the model decide whether to continue or cancel via `computer_queue`.
    Parked(ResourceQueueCheckpoint),
}

/// Internal ticket stored by [`ArbiterCore`].
#[derive(Debug, Clone)]
pub struct ResourceTicket {
    pub id: String,
    pub sequence: u64,
    pub owner: ResourceOwner,
    pub keys: Vec<ResourceKey>,
    pub created_at: Instant,
    pub ready_since: Instant,
    pub accumulated_wait: Duration,
    pub ready: bool,
    pub checkpoints: u32,
}

/// Pure, deterministic error from [`ArbiterCore`] transitions.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum ArbiterCoreError {
    #[error("resource waiting ticket is no longer active")]
    TicketMissing,
    #[error("resource waiting ticket belongs to another operation")]
    TicketWrongOwner,
    #[error("resource waiting ticket already has an active wait")]
    TicketAlreadyActive,
    #[error("at least one resource key is required")]
    EmptyKeys,
}

impl From<ArbiterCoreError> for EngineError {
    fn from(err: ArbiterCoreError) -> Self {
        match err {
            ArbiterCoreError::TicketMissing => {
                Self::domain(ErrorCode::ComputerWaitCancelled, err.to_string())
            }
            ArbiterCoreError::TicketWrongOwner | ArbiterCoreError::TicketAlreadyActive => {
                Self::domain(ErrorCode::Conflict, err.to_string())
            }
            ArbiterCoreError::EmptyKeys => Self::domain(ErrorCode::BadRequest, err.to_string()),
        }
    }
}

/// Result of registering a request in [`ArbiterCore`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RegisterOutcome {
    /// Ticket is newly active (`ready = true`) and ready to compete for leases.
    Active {
        ticket_id: String,
        sequence: u64,
        checkpoints: u32,
    },
    /// An identical run ticket is already parked; caller must use `computer_queue` to resume it.
    AlreadyParked(ResourceQueueCheckpoint),
}

/// Pure synchronous state-transition kernel for shared resource arbitration.
///
/// Contains zero locks, zero I/O, and zero Tokio dependencies so every invariant
/// can be exhaustively verified in deterministic unit tests.
#[derive(Debug, Default)]
pub struct ArbiterCore {
    owners: BTreeMap<ResourceKey, ResourceOwner>,
    tickets: BTreeMap<String, ResourceTicket>,
    next_seq: u64,
    generation: u64,
}

impl ArbiterCore {
    /// Creates an empty arbiter kernel.
    pub fn new() -> Self {
        Self::default()
    }

    /// Monotonic mutation counter incremented on every lease/ticket change.
    pub const fn generation(&self) -> u64 {
        self.generation
    }

    /// Normalizes a raw list of keys into sorted, deduplicated keys.
    pub fn normalize_keys(keys: &[ResourceKey]) -> Vec<ResourceKey> {
        let set: BTreeSet<&ResourceKey> = keys.iter().collect();
        set.into_iter().cloned().collect()
    }

    /// Returns `true` if two normalized key slices share at least one key.
    pub fn keys_overlap(left: &[ResourceKey], right: &[ResourceKey]) -> bool {
        left.iter().any(|k| right.contains(k))
    }

    /// Returns the current owner of `key`, if leased.
    pub fn owner_of(&self, key: &ResourceKey) -> Option<&ResourceOwner> {
        self.owners.get(key)
    }

    /// Returns all keys currently leased by `owner`.
    pub fn leases_of(&self, owner: &ResourceOwner) -> Vec<ResourceKey> {
        self.owners
            .iter()
            .filter_map(|(k, o)| (o == owner).then_some(k.clone()))
            .collect()
    }

    /// Returns a ticket by ID if still present.
    pub fn ticket(&self, ticket_id: &str) -> Option<&ResourceTicket> {
        self.tickets.get(ticket_id)
    }

    /// Returns the keys of a ticket after verifying ownership.
    pub fn request_keys(
        &self,
        owner: &ResourceOwner,
        request_id: &str,
    ) -> Result<Vec<ResourceKey>, ArbiterCoreError> {
        let ticket = self
            .tickets
            .get(request_id)
            .ok_or(ArbiterCoreError::TicketMissing)?;
        if &ticket.owner != owner {
            return Err(ArbiterCoreError::TicketWrongOwner);
        }
        Ok(ticket.keys.clone())
    }

    /// Registers a new wait ticket or resumes an existing parked ticket by `request_id`.
    ///
    /// Enforces:
    /// - Expanding a resource set (when not all requested keys are already owned) releases
    ///   all of the owner's existing leases BEFORE entering the queue.
    /// - Resuming a parked ticket preserves its original FIFO `sequence`.
    pub fn register(
        &mut self,
        owner: ResourceOwner,
        raw_keys: &[ResourceKey],
        request_id: Option<&str>,
        now: Instant,
        wall_now: DateTime<Utc>,
    ) -> Result<RegisterOutcome, ArbiterCoreError> {
        let keys = Self::normalize_keys(raw_keys);

        if let Some(req_id) = request_id.filter(|s| !s.is_empty()) {
            let existing_keys = {
                let ticket = self
                    .tickets
                    .get(req_id)
                    .ok_or(ArbiterCoreError::TicketMissing)?;
                if ticket.owner != owner || (!keys.is_empty() && keys != ticket.keys) {
                    return Err(ArbiterCoreError::TicketWrongOwner);
                }
                if ticket.ready {
                    return Err(ArbiterCoreError::TicketAlreadyActive);
                }
                ticket.keys.clone()
            };
            self.release_for_resource_set(&owner, &existing_keys);
            let ticket = self
                .tickets
                .get_mut(req_id)
                .ok_or(ArbiterCoreError::TicketMissing)?;
            ticket.ready = true;
            ticket.ready_since = now;
            let seq = ticket.sequence;
            let checkpoints = ticket.checkpoints;
            self.bump();
            return Ok(RegisterOutcome::Active {
                ticket_id: req_id.to_owned(),
                sequence: seq,
                checkpoints,
            });
        }

        if keys.is_empty() {
            return Err(ArbiterCoreError::EmptyKeys);
        }

        // An identical active request cannot create a second ticket.
        if let Some(ticket) = self
            .tickets
            .values()
            .find(|t| t.owner == owner && t.keys == keys)
        {
            if ticket.ready {
                return Err(ArbiterCoreError::TicketAlreadyActive);
            }
            let state = self.queue_state(&ticket.id, now, wall_now)?;
            return Ok(RegisterOutcome::AlreadyParked(state));
        }

        self.release_for_resource_set(&owner, &keys);
        self.next_seq = self.next_seq.saturating_add(1);
        let seq = self.next_seq;
        let id = format!("resource-{seq}");
        let ticket = ResourceTicket {
            id: id.clone(),
            sequence: seq,
            owner,
            keys,
            created_at: now,
            ready_since: now,
            accumulated_wait: Duration::ZERO,
            ready: true,
            checkpoints: 0,
        };
        self.tickets.insert(id.clone(), ticket);
        self.bump();
        Ok(RegisterOutcome::Active {
            ticket_id: id,
            sequence: seq,
            checkpoints: 0,
        })
    }

    /// Returns `true` when `ticket_id` is eligible to be granted right now:
    /// - Either the owner already holds every requested key (continuous GUI segment), OR
    /// - No other owner holds any requested key AND no ready ticket with a smaller FIFO
    ///   `sequence` overlaps any requested key.
    pub fn is_grantable(&self, ticket_id: &str) -> bool {
        let Some(ticket) = self.tickets.get(ticket_id) else {
            return false;
        };
        if !ticket.ready {
            return false;
        }
        let mut all_owned = true;
        for key in &ticket.keys {
            match self.owners.get(key) {
                Some(current) if current != &ticket.owner => return false,
                Some(_) => {}
                None => all_owned = false,
            }
        }
        if all_owned {
            return true;
        }
        for other in self.tickets.values() {
            if other.ready
                && other.sequence < ticket.sequence
                && Self::keys_overlap(&other.keys, &ticket.keys)
            {
                return false;
            }
        }
        true
    }

    /// Atomically grants all keys of `ticket_id` if it is still grantable and removes
    /// the ticket, consuming its FIFO priority. Returns `Some((acquired, fresh))` on grant.
    pub fn try_grant(&mut self, ticket_id: &str) -> Option<(Vec<ResourceKey>, bool)> {
        if !self.is_grantable(ticket_id) {
            return None;
        }
        let ticket = self.tickets.remove(ticket_id)?;
        let mut acquired = Vec::new();
        for key in &ticket.keys {
            if !self.owners.contains_key(key) {
                acquired.push(key.clone());
            }
            self.owners.insert(key.clone(), ticket.owner.clone());
        }
        let fresh = !acquired.is_empty();
        self.bump();
        Some((acquired, fresh))
    }

    /// Parks an active ticket at a reporting checkpoint: releases any leases of the owner,
    /// marks `ready = false`, increments `checkpoints`, accumulates active wait time, and
    /// retains the ticket's original FIFO `sequence`.
    pub fn checkpoint_ticket(
        &mut self,
        ticket_id: &str,
        now: Instant,
        wall_now: DateTime<Utc>,
    ) -> Result<ResourceQueueCheckpoint, ArbiterCoreError> {
        let owner = {
            let ticket = self
                .tickets
                .get_mut(ticket_id)
                .ok_or(ArbiterCoreError::TicketMissing)?;
            if ticket.ready {
                ticket.accumulated_wait = ticket
                    .accumulated_wait
                    .saturating_add(now.saturating_duration_since(ticket.ready_since));
            }
            ticket.ready = false;
            ticket.checkpoints = ticket.checkpoints.saturating_add(1);
            ticket.owner.clone()
        };
        self.release_owner_leases_inner(&owner);
        self.bump();
        self.queue_state(ticket_id, now, wall_now)
    }

    /// Computes a [`ResourceQueueCheckpoint`] snapshot for `ticket_id`.
    pub fn queue_state(
        &self,
        ticket_id: &str,
        now: Instant,
        wall_now: DateTime<Utc>,
    ) -> Result<ResourceQueueCheckpoint, ArbiterCoreError> {
        let ticket = self
            .tickets
            .get(ticket_id)
            .ok_or(ArbiterCoreError::TicketMissing)?;
        let mut waited = ticket.accumulated_wait;
        let status = if ticket.ready {
            waited = waited.saturating_add(now.saturating_duration_since(ticket.ready_since));
            QueueStatus::Waiting
        } else {
            QueueStatus::Paused
        };
        let mut ready_count = 0_usize;
        let mut waiting_ahead = 0_usize;
        for other in self.tickets.values() {
            if other.ready && Self::keys_overlap(&other.keys, &ticket.keys) {
                ready_count += 1;
                if other.sequence < ticket.sequence {
                    waiting_ahead += 1;
                }
            }
        }
        let elapsed_ms =
            i64::try_from(now.saturating_duration_since(ticket.created_at).as_millis())
                .unwrap_or(i64::MAX);
        let active_wait_ms = i64::try_from(waited.as_millis()).unwrap_or(i64::MAX);
        Ok(ResourceQueueCheckpoint {
            request_id: ticket.id.clone(),
            status,
            resource: ResourceClass::of(&ticket.keys),
            executed: false,
            sequence: ticket.sequence,
            elapsed_ms,
            active_wait_ms,
            observed_at: wall_now,
            waiting_ahead,
            ready_count,
            checkpoint_count: ticket.checkpoints,
        })
    }

    /// Removes a specific ticket unconditionally (used on cancellation or error cleanup).
    pub fn remove_ticket(&mut self, ticket_id: &str) -> bool {
        if self.tickets.remove(ticket_id).is_some() {
            self.bump();
            true
        } else {
            false
        }
    }

    /// Cancels a ticket after checking ownership (`computer_queue` cancel action).
    pub fn cancel_request(
        &mut self,
        owner: &ResourceOwner,
        request_id: &str,
    ) -> Result<(), ArbiterCoreError> {
        let ticket = self
            .tickets
            .get(request_id)
            .ok_or(ArbiterCoreError::TicketMissing)?;
        if &ticket.owner != owner {
            return Err(ArbiterCoreError::TicketWrongOwner);
        }
        self.tickets.remove(request_id);
        self.bump();
        Ok(())
    }

    /// Releases every lease currently held by `owner`.
    pub fn release_owner_leases(&mut self, owner: &ResourceOwner) -> Vec<ResourceKey> {
        let released = self.release_owner_leases_inner(owner);
        if !released.is_empty() {
            self.bump();
        }
        released
    }

    /// Releases every lease held by `run_id` and removes all pending tickets for `run_id`.
    pub fn release_run(&mut self, run_id: RunId) -> Vec<ResourceKey> {
        let mut changed = false;
        let mut released = Vec::new();
        self.owners.retain(|key, owner| {
            if owner.run_id() == Some(run_id) {
                released.push(key.clone());
                changed = true;
                false
            } else {
                true
            }
        });
        let before = self.tickets.len();
        self.tickets.retain(|_, t| t.owner.run_id() != Some(run_id));
        if self.tickets.len() != before {
            changed = true;
        }
        if changed {
            self.bump();
        }
        released
    }

    /// Cancels all pending tickets belonging to a thread (e.g. on permission revocation).
    pub fn cancel_thread_requests(&mut self, user_id: UserId, thread_id: ThreadId) -> usize {
        let before = self.tickets.len();
        self.tickets.retain(|_, t| {
            !matches!(
                &t.owner,
                ResourceOwner::Run {
                    user_id: u,
                    thread_id: th,
                    ..
                } if *u == user_id && *th == thread_id
            )
        });
        let removed = before.saturating_sub(self.tickets.len());
        if removed > 0 {
            self.bump();
        }
        removed
    }

    /// Releases all leases belonging to a thread (e.g. when Computer permission is revoked).
    pub fn release_thread_leases(
        &mut self,
        user_id: UserId,
        thread_id: ThreadId,
    ) -> Vec<ResourceKey> {
        let mut released = Vec::new();
        self.owners.retain(|key, owner| match owner {
            ResourceOwner::Run {
                user_id: u,
                thread_id: th,
                ..
            } if *u == user_id && *th == thread_id => {
                released.push(key.clone());
                false
            }
            _ => true,
        });
        if !released.is_empty() {
            self.bump();
        }
        released
    }

    /// Releases a single lease key only if currently owned by `owner`.
    pub fn release_key(&mut self, key: &ResourceKey, owner: &ResourceOwner) -> bool {
        if self.owners.get(key) == Some(owner) {
            self.owners.remove(key);
            self.bump();
            true
        } else {
            false
        }
    }

    /// If `owner` does not already hold EVERY key in `keys`, releases all of `owner`'s
    /// existing leases so it never holds one resource while queued for another.
    fn release_for_resource_set(&mut self, owner: &ResourceOwner, keys: &[ResourceKey]) {
        let all_already_owned = keys.iter().all(|k| self.owners.get(k) == Some(owner));
        if !all_already_owned {
            self.release_owner_leases_inner(owner);
        }
    }

    fn release_owner_leases_inner(&mut self, owner: &ResourceOwner) -> Vec<ResourceKey> {
        let mut released = Vec::new();
        self.owners.retain(|key, current| {
            if current == owner {
                released.push(key.clone());
                false
            } else {
                true
            }
        });
        released
    }

    fn bump(&mut self) {
        self.generation = self.generation.saturating_add(1);
    }
}

// ── Tokio Actor Shell ─────────────────────────────────────────────────────────

/// Async availability probe checked only when a ticket reaches the head of the FIFO queue
/// (e.g. querying workspace `active_jobs` to verify no live desktop Job still occupies it).
pub type AvailabilityProbe = Arc<
    dyn Fn() -> std::pin::Pin<Box<dyn std::future::Future<Output = EngineResult<bool>> + Send>>
        + Send
        + Sync,
>;

/// Synchronous guard rechecked before entering the wait and on every wakeup
/// (e.g. Computer permission still granted).
pub type AdmissionGuard = Arc<dyn Fn() -> EngineResult<()> + Send + Sync>;

/// Optional callback invoked when queue waiting state changes.
pub type QueueStateObserver = Arc<dyn Fn(ResourceQueueCheckpoint) + Send + Sync>;

/// Parameters for acquiring shared resources through [`ResourceArbiter`].
pub struct ResourceRequest {
    pub owner: ResourceOwner,
    pub keys: Vec<ResourceKey>,
    /// Set when continuing a parked ticket via `computer_queue`.
    pub request_id: Option<String>,
    /// Override checkpoint duration (clamped to 1s..=15m). `None` uses the 2m->4m->8m->15m schedule.
    pub checkpoint_duration: Option<Duration>,
    /// Disable checkpoint parking (used for manual VNC control acquisition).
    pub no_checkpoint: bool,
    pub guard: Option<AdmissionGuard>,
    pub available: Option<AvailabilityProbe>,
    pub on_state: Option<QueueStateObserver>,
    pub cancel: CancellationToken,
}

impl std::fmt::Debug for ResourceRequest {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ResourceRequest")
            .field("owner", &self.owner)
            .field("keys", &self.keys)
            .field("request_id", &self.request_id)
            .field("checkpoint_duration", &self.checkpoint_duration)
            .field("no_checkpoint", &self.no_checkpoint)
            .finish_non_exhaustive()
    }
}

enum ArbiterCmd {
    Register {
        owner: ResourceOwner,
        keys: Vec<ResourceKey>,
        request_id: Option<String>,
        reply: oneshot::Sender<Result<RegisterOutcome, ArbiterCoreError>>,
    },
    CheckEligible {
        ticket_id: String,
        reply: oneshot::Sender<Option<(bool, u64)>>,
    },
    TryGrantIfGeneration {
        ticket_id: String,
        expected_gen: u64,
        reply: oneshot::Sender<Option<(Vec<ResourceKey>, bool)>>,
    },
    QueueState {
        ticket_id: String,
        reply: oneshot::Sender<Result<ResourceQueueCheckpoint, ArbiterCoreError>>,
    },
    ManualQueueState {
        owner: ResourceOwner,
        key: ResourceKey,
        reply: oneshot::Sender<Option<ResourceQueueCheckpoint>>,
    },
    Checkpoint {
        ticket_id: String,
        reply: oneshot::Sender<Result<ResourceQueueCheckpoint, ArbiterCoreError>>,
    },
    RemoveTicket {
        ticket_id: String,
        reply: oneshot::Sender<bool>,
    },
    CancelRequest {
        owner: ResourceOwner,
        request_id: String,
        reply: oneshot::Sender<Result<(), ArbiterCoreError>>,
    },
    RequestKeys {
        owner: ResourceOwner,
        request_id: String,
        reply: oneshot::Sender<Result<Vec<ResourceKey>, ArbiterCoreError>>,
    },
    ReleaseOwner {
        owner: ResourceOwner,
        reply: oneshot::Sender<Vec<ResourceKey>>,
    },
    ReleaseRun {
        run_id: RunId,
        reply: oneshot::Sender<Vec<ResourceKey>>,
    },
    ReleaseKey {
        key: ResourceKey,
        owner: ResourceOwner,
        reply: oneshot::Sender<bool>,
    },
    ReleaseThread {
        user_id: UserId,
        thread_id: ThreadId,
        reply: oneshot::Sender<Vec<ResourceKey>>,
    },
    OwnerOf {
        key: ResourceKey,
        reply: oneshot::Sender<Option<ResourceOwner>>,
    },
    Wake,
}

/// Single-owner Tokio actor shell around [`ArbiterCore`].
///
/// Cheaply cloneable handle communicating over bounded `mpsc` commands and a
/// `watch<u64>` generation channel for lock-free wakeup broadcasting.
#[derive(Debug, Clone)]
pub struct ResourceArbiter {
    tx: mpsc::Sender<ArbiterCmd>,
    gen_rx: watch::Receiver<u64>,
}

impl ResourceArbiter {
    /// Spawns the single-owner arbiter actor on the current Tokio runtime.
    pub fn spawn() -> Self {
        let (tx, mut rx) = mpsc::channel::<ArbiterCmd>(512);
        let (gen_tx, gen_rx) = watch::channel(0_u64);

        tokio::spawn(async move {
            let mut core = ArbiterCore::new();
            while let Some(cmd) = rx.recv().await {
                let prev_gen = core.generation();
                match cmd {
                    ArbiterCmd::Register {
                        owner,
                        keys,
                        request_id,
                        reply,
                    } => {
                        let res = core.register(
                            owner,
                            &keys,
                            request_id.as_deref(),
                            Instant::now(),
                            Utc::now(),
                        );
                        let _ = reply.send(res);
                    }
                    ArbiterCmd::CheckEligible { ticket_id, reply } => {
                        let res = core
                            .ticket(&ticket_id)
                            .map(|_| (core.is_grantable(&ticket_id), core.generation()));
                        let _ = reply.send(res);
                    }
                    ArbiterCmd::TryGrantIfGeneration {
                        ticket_id,
                        expected_gen,
                        reply,
                    } => {
                        let res = if core.generation() == expected_gen {
                            core.try_grant(&ticket_id)
                        } else {
                            None
                        };
                        let _ = reply.send(res);
                    }
                    ArbiterCmd::QueueState { ticket_id, reply } => {
                        let _ =
                            reply.send(core.queue_state(&ticket_id, Instant::now(), Utc::now()));
                    }
                    ArbiterCmd::ManualQueueState { owner, key, reply } => {
                        let state = core
                            .tickets
                            .values()
                            .find(|ticket| {
                                ticket.ready
                                    && ticket.owner == owner
                                    && ticket.keys.as_slice() == std::slice::from_ref(&key)
                            })
                            .and_then(|ticket| {
                                core.queue_state(&ticket.id, Instant::now(), Utc::now())
                                    .ok()
                            });
                        let _ = reply.send(state);
                    }
                    ArbiterCmd::Checkpoint { ticket_id, reply } => {
                        let _ = reply.send(core.checkpoint_ticket(
                            &ticket_id,
                            Instant::now(),
                            Utc::now(),
                        ));
                    }
                    ArbiterCmd::RemoveTicket { ticket_id, reply } => {
                        let _ = reply.send(core.remove_ticket(&ticket_id));
                    }
                    ArbiterCmd::CancelRequest {
                        owner,
                        request_id,
                        reply,
                    } => {
                        let _ = reply.send(core.cancel_request(&owner, &request_id));
                    }
                    ArbiterCmd::RequestKeys {
                        owner,
                        request_id,
                        reply,
                    } => {
                        let _ = reply.send(core.request_keys(&owner, &request_id));
                    }
                    ArbiterCmd::ReleaseOwner { owner, reply } => {
                        let _ = reply.send(core.release_owner_leases(&owner));
                    }
                    ArbiterCmd::ReleaseRun { run_id, reply } => {
                        let _ = reply.send(core.release_run(run_id));
                    }
                    ArbiterCmd::ReleaseKey { key, owner, reply } => {
                        let _ = reply.send(core.release_key(&key, &owner));
                    }
                    ArbiterCmd::ReleaseThread {
                        user_id,
                        thread_id,
                        reply,
                    } => {
                        let _ = core.cancel_thread_requests(user_id, thread_id);
                        let _ = reply.send(core.release_thread_leases(user_id, thread_id));
                    }
                    ArbiterCmd::OwnerOf { key, reply } => {
                        let _ = reply.send(core.owner_of(&key).cloned());
                    }
                    ArbiterCmd::Wake => {
                        let next = core.generation().saturating_add(1);
                        let _ = gen_tx.send(next);
                        continue;
                    }
                }
                if core.generation() != prev_gen {
                    let _ = gen_tx.send(core.generation());
                }
            }
        });

        Self { tx, gen_rx }
    }

    async fn call<R>(
        &self,
        build: impl FnOnce(oneshot::Sender<R>) -> ArbiterCmd,
    ) -> EngineResult<R> {
        let (reply_tx, reply_rx) = oneshot::channel();
        self.tx
            .send(build(reply_tx))
            .await
            .map_err(|_| EngineError::domain(ErrorCode::ServiceUnavailable, "arbiter stopped"))?;
        reply_rx
            .await
            .map_err(|_| EngineError::domain(ErrorCode::ServiceUnavailable, "arbiter dropped"))
    }

    /// Acquires the full requested resource set atomically, optionally parking at a
    /// reporting checkpoint and returning [`ResourceAdmission::Parked`].
    pub async fn acquire(&self, req: ResourceRequest) -> EngineResult<ResourceAdmission> {
        if req.cancel.is_cancelled() {
            return Err(EngineError::Cancelled);
        }
        if let Some(guard) = &req.guard {
            guard()?;
        }

        let reg = self
            .call(|reply| ArbiterCmd::Register {
                owner: req.owner.clone(),
                keys: req.keys.clone(),
                request_id: req.request_id.clone(),
                reply,
            })
            .await?
            .map_err(EngineError::from)?;

        let (ticket_id, checkpoints) = match reg {
            RegisterOutcome::AlreadyParked(cp) => return Ok(ResourceAdmission::Parked(cp)),
            RegisterOutcome::Active {
                ticket_id,
                checkpoints,
                ..
            } => (ticket_id, checkpoints),
        };

        let deadline = if req.no_checkpoint {
            None
        } else {
            let dur = req.checkpoint_duration.map_or_else(
                || checkpoint_duration(checkpoints),
                |d| d.clamp(Duration::from_secs(1), MAX_CHECKPOINT_DURATION),
            );
            Some(tokio::time::Instant::now() + dur)
        };

        let mut gen_rx = self.gen_rx.clone();
        let mut last_published: Option<(QueueStatus, usize, usize, u32)> = None;

        loop {
            if req.cancel.is_cancelled() {
                self.remove_ticket_quiet(&ticket_id).await;
                return Err(EngineError::Cancelled);
            }
            if let Some(guard) = &req.guard
                && let Err(err) = guard()
            {
                self.remove_ticket_quiet(&ticket_id).await;
                return Err(err);
            }

            // Capture watch value BEFORE probing eligibility so no change is missed.
            gen_rx.mark_unchanged();

            let Some((eligible, generation)) = self
                .call(|reply| ArbiterCmd::CheckEligible {
                    ticket_id: ticket_id.clone(),
                    reply,
                })
                .await?
            else {
                return Err(ArbiterCoreError::TicketMissing.into());
            };

            let available = if eligible {
                if let Some(probe) = &req.available {
                    let result = tokio::select! {
                        result = probe() => result,
                        () = req.cancel.cancelled() => Err(EngineError::Cancelled),
                    };
                    match result {
                        Ok(ok) => ok,
                        Err(err) => {
                            self.remove_ticket_quiet(&ticket_id).await;
                            return Err(err);
                        }
                    }
                } else {
                    true
                }
            } else {
                false
            };

            if eligible && available {
                if req.cancel.is_cancelled() {
                    self.remove_ticket_quiet(&ticket_id).await;
                    return Err(EngineError::Cancelled);
                }
                if let Some((acquired, fresh)) = self
                    .call(|reply| ArbiterCmd::TryGrantIfGeneration {
                        ticket_id: ticket_id.clone(),
                        expected_gen: generation,
                        reply,
                    })
                    .await?
                {
                    return Ok(ResourceAdmission::Granted { acquired, fresh });
                }
                // Generation raced — retry immediately without sleeping.
                continue;
            }

            if let Some(observer) = &req.on_state
                // A ticket cancelled concurrently is reported by the next eligibility check.
                && let Ok(state) = self
                    .call(|reply| ArbiterCmd::QueueState {
                        ticket_id: ticket_id.clone(),
                        reply,
                    })
                    .await?
            {
                let sig = (
                    state.status,
                    state.waiting_ahead,
                    state.ready_count,
                    state.checkpoint_count,
                );
                if last_published.as_ref() != Some(&sig) {
                    last_published = Some(sig);
                    observer(state);
                }
            }

            // Wait for generation change, checkpoint deadline, cancellation, or job poll.
            let checkpoint_fut = async {
                if let Some(at) = deadline {
                    tokio::time::sleep_until(at).await;
                } else {
                    std::future::pending::<()>().await;
                }
            };
            let poll_fut = async {
                if eligible && !available {
                    tokio::time::sleep(JOB_POLL_INTERVAL).await;
                } else {
                    std::future::pending::<()>().await;
                }
            };

            tokio::select! {
                () = req.cancel.cancelled() => {
                    self.remove_ticket_quiet(&ticket_id).await;
                    return Err(EngineError::Cancelled);
                }
                () = checkpoint_fut => {
                    if req.cancel.is_cancelled() {
                        self.remove_ticket_quiet(&ticket_id).await;
                        return Err(EngineError::Cancelled);
                    }
                    let cp = self
                        .call(|reply| ArbiterCmd::Checkpoint {
                            ticket_id: ticket_id.clone(),
                            reply,
                        })
                        .await?
                        .map_err(EngineError::from)?;
                    if let Some(observer) = &req.on_state {
                        observer(cp.clone());
                    }
                    return Ok(ResourceAdmission::Parked(cp));
                }
                _ = gen_rx.changed() => {}
                () = poll_fut => {}
            }
        }
    }

    /// Cleanup on an already-failing path: a stopped actor holds no ticket to remove.
    async fn remove_ticket_quiet(&self, ticket_id: &str) {
        let _ = self
            .call(|reply| ArbiterCmd::RemoveTicket {
                ticket_id: ticket_id.to_owned(),
                reply,
            })
            .await;
    }

    /// Reads the resource keys for a queued/parked request belonging to `owner`.
    pub async fn request_keys(
        &self,
        owner: ResourceOwner,
        request_id: &str,
    ) -> EngineResult<Vec<ResourceKey>> {
        self.call(|reply| ArbiterCmd::RequestKeys {
            owner,
            request_id: request_id.to_owned(),
            reply,
        })
        .await?
        .map_err(EngineError::from)
    }

    /// Cancels a parked or waiting ticket (`computer_queue` cancel action).
    pub async fn cancel_request(&self, owner: ResourceOwner, request_id: &str) -> EngineResult<()> {
        self.call(|reply| ArbiterCmd::CancelRequest {
            owner,
            request_id: request_id.to_owned(),
            reply,
        })
        .await?
        .map_err(EngineError::from)
    }

    /// Samples the active ticket for an authenticated manual desktop takeover attempt.
    pub(crate) async fn manual_queue_state(
        &self,
        owner: ResourceOwner,
        key: ResourceKey,
    ) -> EngineResult<Option<ResourceQueueCheckpoint>> {
        self.call(|reply| ArbiterCmd::ManualQueueState { owner, key, reply })
            .await
    }

    /// Releases all leases held by `owner`.
    pub async fn release_owner(&self, owner: ResourceOwner) -> EngineResult<Vec<ResourceKey>> {
        self.call(|reply| ArbiterCmd::ReleaseOwner { owner, reply })
            .await
    }

    /// Releases all leases and removes all pending tickets belonging to `run_id`.
    pub async fn release_run(&self, run_id: RunId) -> EngineResult<Vec<ResourceKey>> {
        self.call(|reply| ArbiterCmd::ReleaseRun { run_id, reply })
            .await
    }

    /// Releases a single lease key if held by `owner`.
    pub async fn release_key(&self, key: &ResourceKey, owner: ResourceOwner) -> EngineResult<bool> {
        self.call(|reply| ArbiterCmd::ReleaseKey {
            key: key.clone(),
            owner,
            reply,
        })
        .await
    }

    /// Releases all leases and cancels pending tickets for a thread (e.g. Computer permission revoked).
    pub async fn release_thread(
        &self,
        user_id: UserId,
        thread_id: ThreadId,
    ) -> EngineResult<Vec<ResourceKey>> {
        self.call(|reply| ArbiterCmd::ReleaseThread {
            user_id,
            thread_id,
            reply,
        })
        .await
    }

    /// Inspects the current owner of `key`, if leased.
    pub async fn owner_of(&self, key: &ResourceKey) -> EngineResult<Option<ResourceOwner>> {
        self.call(|reply| ArbiterCmd::OwnerOf {
            key: key.clone(),
            reply,
        })
        .await
    }

    /// Triggers an immediate wakeup across all waiting requesters.
    pub async fn wake(&self) {
        let _ = self.tx.send(ArbiterCmd::Wake).await;
    }
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used)]
mod tests {
    use super::*;

    fn run_owner(n: u128) -> ResourceOwner {
        ResourceOwner::Run {
            user_id: UserId::from_uuid(uuid::Uuid::from_u128(1)),
            thread_id: ThreadId::from_uuid(uuid::Uuid::from_u128(10 + n)),
            run_id: RunId::from_uuid(uuid::Uuid::from_u128(100 + n)),
        }
    }

    fn manual_owner(id: &str) -> ResourceOwner {
        ResourceOwner::Manual {
            user_id: UserId::from_uuid(uuid::Uuid::from_u128(1)),
            control_id: id.to_owned(),
        }
    }

    fn desktop(id: &str) -> ResourceKey {
        ResourceKey::Desktop(ComputerId::from_raw(id))
    }

    #[test]
    fn fifo_across_runs_and_manual_control() {
        let mut core = ArbiterCore::new();
        let t0 = Instant::now();
        let w0 = Utc::now();
        let desktop = vec![desktop("c1")];

        let o1 = run_owner(1);
        let o2 = manual_owner("vnc-1");
        let o3 = run_owner(3);

        // o1 registers and immediately acquires desktop:c1
        let r1 = core
            .register(o1.clone(), &desktop, None, t0, w0)
            .expect("register o1");
        let RegisterOutcome::Active { ticket_id: id1, .. } = r1 else {
            panic!("expected active");
        };
        assert!(core.is_grantable(&id1));
        let (acq, fresh) = core.try_grant(&id1).expect("grant o1");
        assert_eq!(acq, desktop);
        assert!(fresh);

        // o2 (manual) and o3 (run) queue behind o1
        let RegisterOutcome::Active { ticket_id: id2, .. } = core
            .register(o2.clone(), &desktop, None, t0, w0)
            .expect("register o2")
        else {
            panic!("expected active");
        };
        let RegisterOutcome::Active { ticket_id: id3, .. } = core
            .register(o3.clone(), &desktop, None, t0, w0)
            .expect("register o3")
        else {
            panic!("expected active");
        };
        assert!(!core.is_grantable(&id2));
        assert!(!core.is_grantable(&id3));

        // Release o1 -> o2 (manual, lower seq) becomes grantable, o3 still blocked by FIFO
        core.release_owner_leases(&o1);
        assert!(core.is_grantable(&id2));
        assert!(!core.is_grantable(&id3));

        let _ = core.try_grant(&id2).expect("grant o2");
        assert!(!core.is_grantable(&id3));

        // Release o2 -> o3 becomes grantable
        core.release_owner_leases(&o2);
        assert!(core.is_grantable(&id3));
    }

    #[test]
    fn continuous_gui_segment_retains_lease_but_expansion_releases_first() {
        let mut core = ArbiterCore::new();
        let t0 = Instant::now();
        let w0 = Utc::now();
        let o1 = run_owner(1);
        let o2 = run_owner(2);

        // o1 holds desktop:c1
        let RegisterOutcome::Active { ticket_id: id1, .. } = core
            .register(o1.clone(), &[desktop("c1")], None, t0, w0)
            .expect("reg")
        else {
            panic!("active");
        };
        core.try_grant(&id1).expect("grant");

        // o2 queues for desktop:c1
        let RegisterOutcome::Active { ticket_id: id2, .. } = core
            .register(o2.clone(), &[desktop("c1")], None, t0, w0)
            .expect("reg")
        else {
            panic!("active");
        };
        assert!(!core.is_grantable(&id2));

        // o1 re-acquires desktop:c1 (same segment) -> immediately grantable, fresh = false
        let RegisterOutcome::Active {
            ticket_id: id1_cont,
            ..
        } = core
            .register(o1.clone(), &[desktop("c1")], None, t0, w0)
            .expect("reg cont")
        else {
            panic!("active");
        };
        let (acq, fresh) = core.try_grant(&id1_cont).expect("re-grant");
        assert_eq!(acq, Vec::<ResourceKey>::new());
        assert!(!fresh);

        // Now o1 expands to desktop:c1 + project:p1 -> MUST release desktop:c1 before queuing!
        let RegisterOutcome::Active {
            ticket_id: id1_exp, ..
        } = core
            .register(
                o1.clone(),
                &[desktop("c1"), project_resource_key(ProjectId::new_v7())],
                None,
                t0,
                w0,
            )
            .expect("reg expand")
        else {
            panic!("active");
        };
        assert_eq!(core.leases_of(&o1), Vec::<ResourceKey>::new());
        // o2 had earlier sequence and desktop:c1 is now free, so o2 wins before o1's expansion.
        assert!(core.is_grantable(&id2));
        assert!(!core.is_grantable(&id1_exp));
    }

    #[test]
    fn checkpoint_parking_retains_original_fifo_sequence() {
        let mut core = ArbiterCore::new();
        let t0 = Instant::now();
        let w0 = Utc::now();
        let desktop = vec![desktop("c1")];

        let o1 = run_owner(1);
        let o2 = run_owner(2);
        let o3 = run_owner(3);

        // o1 holds desktop
        let RegisterOutcome::Active { ticket_id: id1, .. } = core
            .register(o1.clone(), &desktop, None, t0, w0)
            .expect("reg1")
        else {
            panic!("active");
        };
        core.try_grant(&id1).expect("grant1");

        // o2 queues (seq 2), then parks at checkpoint
        let RegisterOutcome::Active {
            ticket_id: id2,
            sequence: seq2,
            ..
        } = core
            .register(o2.clone(), &desktop, None, t0, w0)
            .expect("reg2")
        else {
            panic!("active");
        };
        let cp = core
            .checkpoint_ticket(&id2, t0 + Duration::from_secs(120), w0)
            .expect("checkpoint");
        assert_eq!(cp.status, QueueStatus::Paused);
        assert_eq!(cp.sequence, seq2);
        assert_eq!(cp.checkpoint_count, 1);

        // o3 queues (seq 3). Because o2 is parked (not ready), o2 does NOT block o3 if o1 releases.
        let RegisterOutcome::Active {
            ticket_id: id3,
            sequence: seq3,
            ..
        } = core
            .register(o3.clone(), &desktop, None, t0, w0)
            .expect("reg3")
        else {
            panic!("active");
        };
        assert!(seq2 < seq3);

        // Resume o2 with its request_id -> retains seq2 (< seq3)
        let RegisterOutcome::Active {
            ticket_id: resumed_id,
            sequence: resumed_seq,
            checkpoints,
        } = core
            .register(
                o2.clone(),
                &desktop,
                Some(&id2),
                t0 + Duration::from_secs(130),
                w0,
            )
            .expect("resume o2")
        else {
            panic!("active");
        };
        assert_eq!(resumed_id, id2);
        assert_eq!(resumed_seq, seq2);
        assert_eq!(checkpoints, 1);

        // Release o1 -> o2 jumps ahead of o3 because it kept original FIFO sequence!
        core.release_owner_leases(&o1);
        assert!(core.is_grantable(&id2));
        assert!(!core.is_grantable(&id3));
    }

    #[test]
    fn checkpoint_backoff_progression() {
        assert_eq!(checkpoint_duration(0), Duration::from_secs(120));
        assert_eq!(checkpoint_duration(1), Duration::from_secs(240));
        assert_eq!(checkpoint_duration(2), Duration::from_secs(480));
        assert_eq!(checkpoint_duration(3), Duration::from_mins(15));
        assert_eq!(checkpoint_duration(9), Duration::from_mins(15));
    }
}
