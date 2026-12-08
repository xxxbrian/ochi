//! Conversation ownership, command guard, revision-checked reconciliation,
//! new-thread adoption, and mid-run instruction receipt tracking.
//!
//! Pure deterministic state machine — callers execute the emitted HTTP/WS
//! directives and feed responses back into the controller with their guard
//! tokens so stale async responses from an earlier origin, account, thread, or
//! revision are automatically dropped.

use std::collections::{HashMap, HashSet};

use chrono::{DateTime, Utc};
use ochi_protocol::api::{
    BotRunHeadDto, MessageDto, RunInstructionDto, RunSnapshotDto, ThreadDto, ThreadHeadDto,
};
use ochi_protocol::domain::{ArtifactDto, MessageRole, RunOrigin, RunPhase, RunStatus};
use ochi_protocol::i18n::ApiErrorBody;
use ochi_protocol::ids::{InstructionId, MessageId, RunId, ThreadId, UserId};
use ochi_protocol::ws::ServerFrame;
use serde::{Deserialize, Serialize};

use crate::copy::ClientCopyKey;
use crate::stream::{
    RunStreamReducer, RunViewState, StreamAction, can_supplement_run, is_streamable_status,
};

/// Default history page size used for pagination & older-history preservation.
pub const HISTORY_PAGE_SIZE: usize = 100;

/// Maximum UTF-8 byte length of a mid-run steering instruction (`shared/conversation/instructions.ts`).
pub const MAX_INSTRUCTION_BYTES: usize = 32_000;

/// Strict ownership identity for a conversation view: changing origin, account,
/// or thread/draft invalidates every in-flight async response.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct OwnerKey {
    pub origin: String,
    pub user_id: Option<UserId>,
    pub target: OwnerTarget,
}

/// Target inside an [`OwnerKey`]: either an existing persisted thread or a local draft.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum OwnerTarget {
    Thread { thread_id: ThreadId },
    Draft { draft_id: String },
}

impl OwnerKey {
    /// Creates an owner key targeting a persisted [`ThreadId`].
    pub fn for_thread(
        origin: impl Into<String>,
        user_id: Option<UserId>,
        thread_id: ThreadId,
    ) -> Self {
        Self {
            origin: normalize_origin(&origin.into()),
            user_id,
            target: OwnerTarget::Thread { thread_id },
        }
    }

    /// Creates an owner key targeting a new/draft conversation (`draft_id` defaults to `"new"`).
    pub fn for_draft(
        origin: impl Into<String>,
        user_id: Option<UserId>,
        draft_id: impl Into<String>,
    ) -> Self {
        let raw = draft_id.into();
        let id = if raw.trim().is_empty() {
            "new".to_owned()
        } else {
            raw
        };
        Self {
            origin: normalize_origin(&origin.into()),
            user_id,
            target: OwnerTarget::Draft { draft_id: id },
        }
    }

    /// Returns the bound [`ThreadId`], if this owner points to a persisted thread.
    pub const fn thread_id(&self) -> Option<ThreadId> {
        match self.target {
            OwnerTarget::Thread { thread_id } => Some(thread_id),
            OwnerTarget::Draft { .. } => None,
        }
    }

    /// Returns the draft identifier if this owner points to a draft conversation.
    pub fn draft_id(&self) -> Option<&str> {
        match &self.target {
            OwnerTarget::Draft { draft_id } => Some(draft_id.as_str()),
            OwnerTarget::Thread { .. } => None,
        }
    }

    /// Returns a canonical opaque key string for UI keys and map indexing.
    pub fn canonical_key(&self) -> String {
        let user = self.user_id.map_or_else(String::new, |id| id.to_string());
        match &self.target {
            OwnerTarget::Thread { thread_id } => {
                format!("{}|{user}|thread:{thread_id}", self.origin)
            }
            OwnerTarget::Draft { draft_id } => {
                format!("{}|{user}|draft:{draft_id}", self.origin)
            }
        }
    }
}

fn normalize_origin(origin: &str) -> String {
    origin.trim().trim_end_matches('/').to_owned()
}

/// Guard token minted before starting an async read or command.
///
/// Any callback whose `generation` (or `revision` for reads) no longer matches
/// the controller is stale and rejected.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct RequestGuard {
    pub generation: u64,
    pub revision: u64,
    pub thread_id: Option<ThreadId>,
}

/// Summary of a queued turn waiting to execute in a thread (`GET /api/v1/threads/{id}/queue`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PendingRunDto {
    pub run_id: RunId,
    pub thread_id: ThreadId,
    pub message: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub attachments: Vec<ArtifactDto>,
    pub created_at: DateTime<Utc>,
}

/// Optimistic user message shown locally while `POST /api/v1/threads/{id}/runs` is in flight.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OptimisticMessage {
    pub client_id: String,
    pub content: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub attachments: Vec<ArtifactDto>,
    pub created_at: DateTime<Utc>,
}

/// Decision returned after reconciling a [`ThreadHeadDto`] against current state.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct HeadReconciliation {
    pub accepted: bool,
    pub thread_changed: bool,
    pub bot_runs_changed: bool,
    pub fetch_messages: bool,
    pub fetch_queue: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fetch_run: Option<RunId>,
    pub clear_run: bool,
    pub guard: RequestGuard,
}

impl HeadReconciliation {
    const fn rejected(guard: RequestGuard) -> Self {
        Self {
            accepted: false,
            thread_changed: false,
            bot_runs_changed: false,
            fetch_messages: false,
            fetch_queue: false,
            fetch_run: None,
            clear_run: false,
            guard,
        }
    }
}

/// Instruction receipt delivery state derived from [`RunInstructionDto`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum InstructionReceiptStatus {
    Pending,
    Applied,
    Queued,
    NotApplied,
}

impl InstructionReceiptStatus {
    /// Returns the localized copy key for this receipt status.
    pub const fn copy_key(self) -> ClientCopyKey {
        match self {
            Self::Pending => ClientCopyKey::InstructionReceived,
            Self::Applied => ClientCopyKey::InstructionApplied,
            Self::Queued => ClientCopyKey::InstructionQueued,
            Self::NotApplied => ClientCopyKey::InstructionNotApplied,
        }
    }

    /// Infers receipt status from a server [`RunInstructionDto`] and run status.
    pub const fn from_dto(dto: &RunInstructionDto, run_status: Option<RunStatus>) -> Self {
        if dto.queued_run_id.is_some() {
            Self::Queued
        } else if dto.canonical_seq.is_some() {
            Self::Applied
        } else if let Some(status) = run_status
            && !can_supplement_run(status)
            && !matches!(status, RunStatus::Cancelling)
        {
            Self::NotApplied
        } else {
            Self::Pending
        }
    }
}

/// Client-tracked steering instruction receipt.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct InstructionReceipt {
    pub dto: RunInstructionDto,
    pub status: InstructionReceiptStatus,
}

/// Issue surfaced by the mid-run instruction store.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct InstructionIssue {
    pub key: ClientCopyKey,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub api_error: Option<ApiErrorBody>,
}

/// State of mid-run steering instructions for the current conversation owner.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct InstructionStoreState {
    pub items: Vec<InstructionReceipt>,
    pub submitting: bool,
    pub retry_available: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<InstructionIssue>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sync_error: Option<InstructionIssue>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_accepted_content: Option<String>,
}

/// Local tracking state for mid-run steering instructions (bounded to 64 receipts,
/// protected against stale GET responses regressing newer acknowledgements).
#[derive(Debug, Clone, Default)]
pub struct InstructionTracker {
    state: InstructionStoreState,
    receipt_revision: u64,
    receipt_versions: HashMap<InstructionId, u64>,
    uncertain_client_key: Option<(RunId, String, String)>,
}

impl InstructionTracker {
    /// Returns the current instruction store snapshot.
    pub const fn state(&self) -> &InstructionStoreState {
        &self.state
    }

    /// Resets all instruction receipts when switching conversation owners.
    pub fn reset(&mut self) {
        self.state = InstructionStoreState::default();
        self.receipt_revision = 0;
        self.receipt_versions.clear();
        self.uncertain_client_key = None;
    }

    /// Validates an outgoing steering instruction before dispatching it.
    pub fn validate_outgoing(&mut self, content: &str) -> bool {
        if content.trim().is_empty() || self.state.retry_available {
            return false;
        }
        if content.len() > MAX_INSTRUCTION_BYTES {
            self.state.error = Some(InstructionIssue {
                key: ClientCopyKey::InstructionTooLong,
                api_error: None,
            });
            return false;
        }
        self.state.submitting = true;
        self.state.error = None;
        true
    }

    /// Returns the revision token to pass into [`Self::reconcile_fetched`] so an
    /// older GET response cannot regress a receipt acknowledged while in flight.
    pub const fn current_revision(&self) -> u64 {
        self.receipt_revision
    }

    /// Records an acknowledged instruction from `POST /api/v1/runs/{id}/instructions`.
    pub fn accept_submitted(&mut self, dto: RunInstructionDto, run_status: Option<RunStatus>) {
        if let Some((run_id, key, _)) = &self.uncertain_client_key
            && *run_id == dto.run_id
            && *key == dto.client_key
        {
            self.uncertain_client_key = None;
        }
        self.receipt_revision = self.receipt_revision.saturating_add(1);
        self.receipt_versions.insert(dto.id, self.receipt_revision);
        let accepted_content = dto.content.clone();
        let status = InstructionReceiptStatus::from_dto(&dto, run_status);
        self.state
            .items
            .retain(|existing| existing.dto.id != dto.id);
        self.state.items.push(InstructionReceipt { dto, status });
        trim_receipts(&mut self.state.items, &mut self.receipt_versions);
        self.state.submitting = false;
        self.state.error = None;
        self.state.retry_available = self.uncertain_client_key.is_some();
        self.state.last_accepted_content = Some(accepted_content);
    }

    /// Records a definitive non-retryable rejection (`4xx` other than `429`).
    pub fn reject_submission(&mut self, http_status: u16, api_error: Option<ApiErrorBody>) {
        self.uncertain_client_key = None;
        self.state.submitting = false;
        self.state.retry_available = false;
        let key = if http_status == 409 {
            ClientCopyKey::InstructionFinished
        } else {
            ClientCopyKey::InstructionNotSent
        };
        self.state.error = Some(InstructionIssue { key, api_error });
    }

    /// Records an uncertain transport/5xx failure, retaining `(run_id, client_key, content)`
    /// for idempotent replay.
    pub fn mark_uncertain(&mut self, run_id: RunId, client_key: String, content: String) {
        self.uncertain_client_key = Some((run_id, client_key, content));
        self.state.submitting = false;
        self.state.retry_available = true;
        self.state.error = Some(InstructionIssue {
            key: ClientCopyKey::InstructionUncertain,
            api_error: None,
        });
    }

    /// Returns the uncertain submission payload ready for idempotent retry, if any.
    pub fn pending_retry(&self) -> Option<(RunId, &str, &str)> {
        self.uncertain_client_key
            .as_ref()
            .map(|(run_id, key, content)| (*run_id, key.as_str(), content.as_str()))
    }

    /// Reconciles freshly fetched instructions for `run_id` started at `started_revision`.
    pub fn reconcile_fetched(
        &mut self,
        run_id: RunId,
        started_revision: u64,
        incoming: Vec<RunInstructionDto>,
        run_status: Option<RunStatus>,
    ) {
        let newer_ids: HashSet<InstructionId> = self
            .state
            .items
            .iter()
            .filter(|item| {
                self.receipt_versions
                    .get(&item.dto.id)
                    .is_some_and(|version| *version > started_revision)
            })
            .map(|item| item.dto.id)
            .collect();

        let mut merged: Vec<InstructionReceipt> = self
            .state
            .items
            .iter()
            .filter(|item| item.dto.run_id != run_id || newer_ids.contains(&item.dto.id))
            .cloned()
            .collect();

        for dto in incoming {
            if newer_ids.contains(&dto.id) {
                continue;
            }
            let status = InstructionReceiptStatus::from_dto(&dto, run_status);
            merged.push(InstructionReceipt { dto, status });
        }

        trim_receipts(&mut merged, &mut self.receipt_versions);
        self.state.items = merged;
        self.state.sync_error = None;

        // If an uncertain submission appeared in server history, clear retry automatically.
        if let Some((uncertain_run, client_key, _)) = &self.uncertain_client_key
            && self
                .state
                .items
                .iter()
                .any(|item| item.dto.run_id == *uncertain_run && item.dto.client_key == *client_key)
        {
            self.uncertain_client_key = None;
            self.state.retry_available = false;
            self.state.error = None;
        }
    }

    /// Marks an instruction refresh failure when receipts are present.
    pub fn mark_sync_error(&mut self) {
        if !self.state.items.is_empty() {
            self.state.sync_error = Some(InstructionIssue {
                key: ClientCopyKey::InstructionSyncError,
                api_error: None,
            });
        }
    }
}

fn trim_receipts(items: &mut Vec<InstructionReceipt>, versions: &mut HashMap<InstructionId, u64>) {
    if items.len() > 64 {
        let drain = items.len().saturating_sub(64);
        items.drain(0..drain);
    }
    let kept: HashSet<InstructionId> = items.iter().map(|i| i.dto.id).collect();
    versions.retain(|id, _| kept.contains(id));
}

/// Deterministic conversation state machine owning one active conversation view.
///
/// Mirrors `shared/conversation/controller.ts` without binding to timers or HTTP:
/// - Strict [`OwnerKey`] isolation (origin + account + thread/draft)
/// - Generation & revision guards rejecting stale async responses
/// - Serialized write counter preventing concurrent read reconciliation races
/// - Seamless in-place new-thread adoption (`adopt_created_thread`)
/// - History merging that preserves previously loaded older pages
/// - Integrated [`RunStreamReducer`] and [`InstructionTracker`]
#[derive(Debug, Clone)]
pub struct ConversationController {
    owner: OwnerKey,
    adopted_from: Option<OwnerKey>,
    generation: u64,
    revision: u64,
    enabled: bool,
    preserve_older: bool,
    in_flight_writes: u32,
    head: Option<ThreadHeadDto>,
    thread: Option<ThreadDto>,
    messages: Vec<MessageDto>,
    optimistic_messages: Vec<OptimisticMessage>,
    bot_runs: Vec<BotRunHeadDto>,
    pending_runs: Vec<PendingRunDto>,
    stream: RunStreamReducer,
    instructions: InstructionTracker,
    loading: bool,
    posting: bool,
    loading_older: bool,
    has_older: bool,
    error: Option<String>,
}

impl ConversationController {
    /// Creates a new controller bound to `owner`.
    pub fn new(owner: OwnerKey) -> Self {
        let loading = owner.thread_id().is_some();
        Self {
            owner,
            adopted_from: None,
            generation: 0,
            revision: 0,
            enabled: false,
            preserve_older: false,
            in_flight_writes: 0,
            head: None,
            thread: None,
            messages: Vec::new(),
            optimistic_messages: Vec::new(),
            bot_runs: Vec::new(),
            pending_runs: Vec::new(),
            stream: RunStreamReducer::new(),
            instructions: InstructionTracker::default(),
            loading,
            posting: false,
            loading_older: false,
            has_older: false,
            error: None,
        }
    }

    // ── Accessors ─────────────────────────────────────────────────────────────

    pub const fn owner(&self) -> &OwnerKey {
        &self.owner
    }

    pub const fn adopted_from(&self) -> Option<&OwnerKey> {
        self.adopted_from.as_ref()
    }

    pub const fn generation(&self) -> u64 {
        self.generation
    }

    pub const fn revision(&self) -> u64 {
        self.revision
    }

    pub const fn is_enabled(&self) -> bool {
        self.enabled
    }

    pub const fn in_flight_writes(&self) -> u32 {
        self.in_flight_writes
    }

    pub const fn thread(&self) -> Option<&ThreadDto> {
        self.thread.as_ref()
    }

    pub const fn head(&self) -> Option<&ThreadHeadDto> {
        self.head.as_ref()
    }

    pub fn messages(&self) -> &[MessageDto] {
        &self.messages
    }

    pub fn optimistic_messages(&self) -> &[OptimisticMessage] {
        &self.optimistic_messages
    }

    pub const fn run(&self) -> Option<&RunViewState> {
        self.stream.current()
    }

    pub fn bot_runs(&self) -> &[BotRunHeadDto] {
        &self.bot_runs
    }

    pub fn pending_runs(&self) -> &[PendingRunDto] {
        &self.pending_runs
    }

    pub const fn instructions(&self) -> &InstructionTracker {
        &self.instructions
    }

    pub fn instructions_mut(&mut self) -> &mut InstructionTracker {
        &mut self.instructions
    }

    pub const fn is_loading(&self) -> bool {
        self.loading
    }

    pub const fn is_posting(&self) -> bool {
        self.posting
    }

    pub const fn is_loading_older(&self) -> bool {
        self.loading_older
    }

    pub const fn has_older(&self) -> bool {
        self.has_older
    }

    pub fn error(&self) -> Option<&str> {
        self.error.as_deref()
    }

    pub fn is_reconnecting(&self) -> bool {
        self.stream.current().is_some_and(|run| run.reconnecting)
    }

    /// Returns `true` when the active run can accept mid-run steering instructions.
    pub fn can_supplement(&self) -> bool {
        if !self.enabled || self.instructions.state().retry_available {
            return false;
        }
        let Some(run) = self.stream.current() else {
            return false;
        };
        let human_or_handoff = matches!(run.origin, RunOrigin::Human | RunOrigin::Handoff { .. });
        human_or_handoff && can_supplement_run(run.status())
    }

    /// Returns the current guard snapshot for async calls.
    pub const fn current_guard(&self) -> RequestGuard {
        RequestGuard {
            generation: self.generation,
            revision: self.revision,
            thread_id: self.owner.thread_id(),
        }
    }

    /// Checks whether a guard from an earlier async call is still valid for a read.
    pub fn is_read_valid(&self, guard: RequestGuard) -> bool {
        guard.generation == self.generation
            && guard.revision == self.revision
            && guard.thread_id == self.owner.thread_id()
    }

    /// Checks whether a guard from an earlier async call still owns the same generation.
    pub const fn is_owner_valid(&self, guard: RequestGuard) -> bool {
        guard.generation == self.generation
    }

    // ── Ownership & Lifecycle ─────────────────────────────────────────────────

    /// Selects a conversation owner.
    ///
    /// If `owner` matches the current [`OwnerKey`], keeps all state intact (clearing
    /// any `adopted_from` badge). Otherwise resets the controller cleanly and bumps
    /// `generation` + `revision` so every in-flight response for the previous owner
    /// is ignored.
    ///
    /// Returns `true` if ownership changed and state was reset.
    pub fn select(&mut self, owner: OwnerKey) -> bool {
        if owner == self.owner {
            self.adopted_from = None;
            return false;
        }
        self.generation = self.generation.saturating_add(1);
        self.revision = self.revision.saturating_add(1);
        self.owner = owner;
        self.adopted_from = None;
        self.preserve_older = false;
        self.in_flight_writes = 0;
        self.head = None;
        self.thread = None;
        self.messages.clear();
        self.optimistic_messages.clear();
        self.bot_runs.clear();
        self.pending_runs.clear();
        self.stream.clear();
        self.instructions.reset();
        self.loading = self.owner.thread_id().is_some();
        self.posting = false;
        self.loading_older = false;
        self.has_older = false;
        self.error = None;
        true
    }

    /// Enables or disables live refresh/streaming for this controller.
    pub fn set_enabled(&mut self, enabled: bool) {
        self.enabled = enabled;
    }

    /// Invalidates all in-flight read responses (called before mutating commands).
    pub fn invalidate_reads(&mut self) {
        self.revision = self.revision.saturating_add(1);
        self.loading_older = false;
    }

    /// Returns `true` when periodic/forced head refresh is permitted.
    pub fn can_refresh(&self, force: bool) -> bool {
        self.owner.thread_id().is_some()
            && !self.posting
            && self.in_flight_writes == 0
            && (self.enabled || force)
    }

    /// Starts a read cycle and returns the [`RequestGuard`] to attach to HTTP reads.
    pub fn begin_refresh(&self, force: bool) -> Option<RequestGuard> {
        self.can_refresh(force).then(|| self.current_guard())
    }

    // ── New-Thread Adoption & Commands ────────────────────────────────────────

    /// Begins creating a new thread from a draft owner (`createAndSend`).
    /// Returns `None` if this controller already owns a persisted thread or is posting.
    pub fn begin_create_thread(&mut self) -> Option<RequestGuard> {
        if self.owner.thread_id().is_some() || self.posting {
            return None;
        }
        self.posting = true;
        self.error = None;
        Some(self.current_guard())
    }

    /// Seamlessly adopts a newly created [`ThreadDto`] inside the same controller
    /// without bumping `generation` or clearing composer/focus state.
    pub fn adopt_created_thread(&mut self, guard: RequestGuard, created: ThreadDto) -> bool {
        if !self.is_owner_valid(guard) || self.owner.thread_id().is_some() {
            return false;
        }
        let previous = self.owner.clone();
        self.adopted_from = Some(previous);
        self.owner = OwnerKey {
            origin: self.owner.origin.clone(),
            user_id: self.owner.user_id,
            target: OwnerTarget::Thread {
                thread_id: created.id,
            },
        };
        self.thread = Some(created);
        self.loading = false;
        self.posting = false;
        self.revision = self.revision.saturating_add(1);
        true
    }

    /// Begins sending a user message (adds an optimistic user bubble and increments
    /// `in_flight_writes` + invalidates concurrent reads).
    pub fn begin_send(
        &mut self,
        client_id: impl Into<String>,
        content: impl Into<String>,
        attachments: Vec<ArtifactDto>,
        now: DateTime<Utc>,
    ) -> Option<RequestGuard> {
        if self.owner.thread_id().is_none() || self.posting {
            return None;
        }
        self.posting = true;
        self.error = None;
        self.in_flight_writes = self.in_flight_writes.saturating_add(1);
        self.invalidate_reads();
        self.optimistic_messages.push(OptimisticMessage {
            client_id: client_id.into(),
            content: content.into(),
            attachments,
            created_at: now,
        });
        Some(self.current_guard())
    }

    /// Completes an in-flight `send` with the server's [`RunSnapshotDto`].
    ///
    /// Removes the optimistic message (and any edited/retried prior messages when
    /// the run starts immediately) and follows the run stream unless it is `Queued`.
    pub fn finish_send(
        &mut self,
        guard: RequestGuard,
        client_id: &str,
        snapshot: RunSnapshotDto,
        edit_message_id: Option<MessageId>,
        retry_run_id: Option<RunId>,
    ) -> bool {
        if !self.is_owner_valid(guard) {
            return false;
        }
        self.posting = false;
        self.in_flight_writes = self.in_flight_writes.saturating_sub(1);
        self.revision = self.revision.saturating_add(1);

        let revised_run = retry_run_id.or_else(|| {
            edit_message_id.and_then(|msg_id| {
                self.messages
                    .iter()
                    .find(|m| m.id == msg_id)
                    .and_then(|m| m.run_id)
            })
        });

        self.optimistic_messages
            .retain(|msg| msg.client_id != client_id);

        if snapshot.phase.status() != RunStatus::Queued {
            self.messages.retain(|msg| {
                let matches_revised = revised_run.is_some() && msg.run_id == revised_run;
                let matches_edited = edit_message_id.is_some() && Some(msg.id) == edit_message_id;
                !matches_revised && !matches_edited
            });
            self.stream.follow_snapshot(snapshot);
        }
        true
    }

    /// Fails an in-flight `send` or `create_thread`, rolling back the optimistic bubble.
    pub fn fail_send(
        &mut self,
        guard: RequestGuard,
        client_id: Option<&str>,
        error: impl Into<String>,
    ) -> bool {
        if !self.is_owner_valid(guard) {
            return false;
        }
        self.posting = false;
        self.in_flight_writes = self.in_flight_writes.saturating_sub(1);
        if let Some(id) = client_id {
            self.optimistic_messages.retain(|msg| msg.client_id != id);
        }
        self.error = Some(error.into());
        true
    }

    /// Begins any other mutating command (`stop`, `resume`, `patch_thread`, queue edits).
    pub fn begin_command(&mut self) -> Option<RequestGuard> {
        self.owner.thread_id()?;
        self.in_flight_writes = self.in_flight_writes.saturating_add(1);
        self.invalidate_reads();
        Some(self.current_guard())
    }

    /// Finishes a mutating command with an updated [`ThreadDto`].
    pub fn finish_thread_update(&mut self, guard: RequestGuard, updated: ThreadDto) -> bool {
        if !self.is_owner_valid(guard) {
            return false;
        }
        self.in_flight_writes = self.in_flight_writes.saturating_sub(1);
        self.revision = self.revision.saturating_add(1);
        if self.owner.thread_id() == Some(updated.id) {
            self.thread = Some(updated);
        }
        true
    }

    /// Finishes a `stop` or `resume` command with an updated [`RunSnapshotDto`].
    pub fn finish_run_command(&mut self, guard: RequestGuard, snapshot: RunSnapshotDto) -> bool {
        if !self.is_owner_valid(guard) {
            return false;
        }
        self.in_flight_writes = self.in_flight_writes.saturating_sub(1);
        self.revision = self.revision.saturating_add(1);
        if self
            .stream
            .current()
            .is_some_and(|current| current.run_id == snapshot.run_id)
            && snapshot.phase.status() != RunStatus::Queued
        {
            self.stream.follow_snapshot(snapshot);
        }
        true
    }

    /// Finishes a generic mutating command (such as queue cancel/edit) that returns no entity.
    pub fn finish_command(&mut self, guard: RequestGuard) -> bool {
        if !self.is_owner_valid(guard) {
            return false;
        }
        self.in_flight_writes = self.in_flight_writes.saturating_sub(1);
        self.revision = self.revision.saturating_add(1);
        true
    }

    // ── Head, History, Queue & Stream Reconciliation ──────────────────────────

    /// Reconciles an incoming [`ThreadHeadDto`] against the current head and run state.
    ///
    /// Computes exactly which sub-resources (`messages`, `queue`, `run`) changed so
    /// the caller skips redundant fetches while idle.
    pub fn reconcile_head(
        &mut self,
        guard: RequestGuard,
        incoming: ThreadHeadDto,
        force: bool,
    ) -> HeadReconciliation {
        if !self.is_read_valid(guard) || self.owner.thread_id() != Some(incoming.thread.id) {
            return HeadReconciliation::rejected(guard);
        }

        let current_run = self.stream.current();
        let latest = incoming.latest_run.as_ref();

        let history_changed = force
            || self.head.as_ref().is_none_or(|prev| {
                prev.history_revision != incoming.history_revision
                    || prev.latest_run.as_ref().map(|r| r.run_id) != latest.map(|r| r.run_id)
            });

        let queue_changed = force
            || self
                .head
                .as_ref()
                .is_none_or(|prev| prev.queue_revision != incoming.queue_revision);

        let run_changed = latest.is_some_and(|head_run| match current_run {
            None => true,
            Some(current) => {
                head_run.run_id != current.run_id
                    || (!is_streamable_status(current.status())
                        && is_streamable_status(head_run.status))
                    || (!is_streamable_status(head_run.status)
                        && (head_run.seq > current.seq || head_run.status != current.status()))
            }
        });

        let clear_run = latest.is_none() && current_run.is_some();
        let thread_changed = self
            .head
            .as_ref()
            .is_none_or(|prev| prev.thread != incoming.thread);
        let bot_runs_changed = self.bot_runs != incoming.bot_runs;

        self.thread = Some(incoming.thread.clone());
        self.bot_runs.clone_from(&incoming.bot_runs);
        self.head = Some(incoming);
        self.loading = false;
        self.error = None;

        if clear_run {
            self.stream.clear();
        }

        HeadReconciliation {
            accepted: true,
            thread_changed,
            bot_runs_changed,
            fetch_messages: history_changed,
            fetch_queue: queue_changed,
            fetch_run: if run_changed {
                self.head
                    .as_ref()
                    .and_then(|h| h.latest_run.as_ref().map(|r| r.run_id))
            } else {
                None
            },
            clear_run,
            guard,
        }
    }

    /// Applies the recent message page returned for a guarded refresh.
    pub fn apply_messages(&mut self, guard: RequestGuard, recent: Vec<MessageDto>) -> bool {
        if !self.is_read_valid(guard) {
            return false;
        }
        let recent_len = recent.len();
        self.messages = merge_history(&self.messages, recent, self.preserve_older);
        self.loading_older = false;
        if recent_len < HISTORY_PAGE_SIZE {
            self.preserve_older = false;
            self.has_older = false;
        } else if !self.preserve_older {
            self.has_older = true;
        }
        // Prune local decisions already echoed by server messages.
        true
    }

    /// Applies the pending queue returned for a guarded refresh.
    pub fn apply_queue(&mut self, guard: RequestGuard, pending: Vec<PendingRunDto>) -> bool {
        if !self.is_read_valid(guard) {
            return false;
        }
        self.pending_runs = pending;
        true
    }

    /// Applies a full [`RunSnapshotDto`] returned for a guarded refresh or gap recovery.
    pub fn apply_run_snapshot(
        &mut self,
        guard: RequestGuard,
        snapshot: RunSnapshotDto,
    ) -> StreamAction {
        if !self.is_read_valid(guard) || self.owner.thread_id() != Some(snapshot.thread_id) {
            return StreamAction::Ignored;
        }
        self.stream.follow_snapshot(snapshot)
    }

    /// Begins loading an older history page (`before = first_message.id`).
    pub fn begin_load_older(&mut self) -> Option<(MessageId, RequestGuard)> {
        if self.owner.thread_id().is_none() || !self.has_older || self.loading_older {
            return None;
        }
        let before = self.messages.first()?.id;
        self.loading_older = true;
        Some((before, self.current_guard()))
    }

    /// Prepends an older message page while deduplicating against existing history.
    pub fn apply_older_messages(&mut self, guard: RequestGuard, older: Vec<MessageDto>) -> bool {
        if !self.is_read_valid(guard) {
            return false;
        }
        let older_len = older.len();
        let existing_ids: HashSet<MessageId> = self.messages.iter().map(|m| m.id).collect();
        let mut combined: Vec<MessageDto> = older
            .into_iter()
            .filter(|m| !existing_ids.contains(&m.id))
            .collect();
        combined.append(&mut self.messages);
        self.messages = combined;
        self.preserve_older = true;
        self.loading_older = false;
        self.has_older = older_len >= HISTORY_PAGE_SIZE;
        true
    }

    /// Records a read failure for a guarded refresh.
    pub fn fail_read(&mut self, guard: RequestGuard, error: impl Into<String>) -> bool {
        if !self.is_read_valid(guard) {
            return false;
        }
        self.loading = false;
        self.loading_older = false;
        self.error = Some(error.into());
        true
    }

    /// Applies a realtime `/api/v1/ws` [`ServerFrame`] to this conversation.
    ///
    /// - `ServerFrame::ThreadHead` reconciles the head directly if it belongs to
    ///   this thread and no writes are in flight, reported as
    ///   [`StreamAction::HeadUpdated`].
    /// - Run frames (`RunSnapshot`, `ItemStarted`, `ItemDelta`, `ItemUpdated`,
    ///   `ItemStateChanged`, `RunPhaseChanged`, `RunArtifactPublished`) reduce
    ///   into the live [`RunStreamReducer`].
    /// - Terminal transitions bump `revision` so the caller refreshes history.
    pub fn apply_ws_frame(&mut self, frame: &ServerFrame) -> StreamAction {
        match frame {
            ServerFrame::ThreadHead { head } => {
                if self.owner.thread_id() != Some(head.thread.id) {
                    return StreamAction::Ignored;
                }
                if self.in_flight_writes > 0 || self.posting {
                    return StreamAction::Ignored;
                }
                let guard = self.current_guard();
                let res = self.reconcile_head(guard, head.clone(), false);
                if res.accepted {
                    StreamAction::HeadUpdated
                } else {
                    StreamAction::Ignored
                }
            }
            ServerFrame::RunSnapshot { snapshot }
                if self.owner.thread_id() != Some(snapshot.thread_id) =>
            {
                StreamAction::Ignored
            }
            other => {
                let action = self.stream.apply_frame(other);
                if matches!(action, StreamAction::Terminal { .. }) {
                    self.revision = self.revision.saturating_add(1);
                }
                action
            }
        }
    }

    /// Marks the WS stream open (resets backoff & `reconnecting`).
    pub fn mark_stream_connected(&mut self) {
        self.stream.mark_connected();
    }

    /// Marks the WS stream disconnected/reconnecting and returns the next backoff delay in ms.
    pub fn mark_stream_disconnected(&mut self) -> u64 {
        self.stream.mark_reconnecting();
        self.stream.next_backoff_ms()
    }

    /// Projects messages + optimistic user turns + synthetic live assistant message
    /// (when the active run has not yet been persisted into `messages`).
    pub fn visible_messages(&self) -> Vec<MessageDto> {
        let mut out = self.messages.clone();
        if let Some(thread_id) = self.owner.thread_id() {
            for opt in &self.optimistic_messages {
                out.push(MessageDto {
                    id: MessageId::nil(),
                    thread_id,
                    run_id: None,
                    sender_assistant_id: None,
                    role: MessageRole::User,
                    content: opt.content.clone(),
                    model_id: None,
                    model_name: None,
                    effort: None,
                    attachments: opt.attachments.clone(),
                    origin: Some(RunOrigin::Human),
                    run_status: None,
                    run_duration_ms: None,
                    run_error_code: None,
                    run_error_message: None,
                    step_count: 0,
                    has_reasoning: false,
                    has_process: false,
                    bot_suggestion: None,
                    decisions: Vec::new(),
                    created_at: opt.created_at,
                });
            }
        }
        if let Some(run) = self.stream.current() {
            let already_persisted = out
                .iter()
                .any(|m| m.role == MessageRole::Assistant && m.run_id == Some(run.run_id));
            if !already_persisted {
                out.push(MessageDto {
                    id: MessageId::nil(),
                    thread_id: run.thread_id,
                    run_id: Some(run.run_id),
                    sender_assistant_id: run.assistant_id.or_else(|| self.thread.as_ref().and_then(|t| t.assistant_id)),
                    role: MessageRole::Assistant,
                    content: crate::presentation::public_reply(&run.items, run.status()),
                    model_id: run.model_id,
                    model_name: run.model_name.clone(),
                    effort: run.effort.clone(),
                    attachments: run.artifacts.clone(),
                    origin: Some(run.origin.clone()),
                    run_status: Some(run.status()),
                    run_duration_ms: None,
                    run_error_code: match &run.phase {
                        RunPhase::Terminal {
                            outcome:
                                ochi_protocol::domain::TerminalOutcome::Failed { code, .. }
                                | ochi_protocol::domain::TerminalOutcome::Interrupted { code, .. },
                        } => Some(*code),
                        _ => None,
                    },
                    run_error_message: match &run.phase {
                        RunPhase::Terminal {
                            outcome:
                                ochi_protocol::domain::TerminalOutcome::Failed { message, .. }
                                | ochi_protocol::domain::TerminalOutcome::Interrupted {
                                    message,
                                    ..
                                },
                        } => Some(message.clone()),
                        _ => None,
                    },
                    step_count: 0,
                    has_reasoning: false,
                    has_process: !run.items.is_empty(),
                    bot_suggestion: None,
                    decisions: run.decisions.clone(),
                    created_at: run.created_at,
                });
            }
        }
        out
    }
}

/// Merges a fresh tail page of `recent` messages with previously loaded older pages
/// when `preserve_older` is active (`shared/conversation/controller.ts::mergeHistory`).
pub fn merge_history(
    current: &[MessageDto],
    recent: Vec<MessageDto>,
    preserve_older: bool,
) -> Vec<MessageDto> {
    if !preserve_older || recent.len() < HISTORY_PAGE_SIZE {
        return recent;
    }
    let Some(first) = recent.first() else {
        return recent;
    };
    let recent_ids: HashSet<MessageId> = recent.iter().map(|m| m.id).collect();
    let boundary = current.iter().position(|m| m.id == first.id);
    let older: Vec<MessageDto> = if let Some(idx) = boundary {
        current[..idx]
            .iter()
            .filter(|m| !recent_ids.contains(&m.id))
            .cloned()
            .collect()
    } else {
        current
            .iter()
            .filter(|m| {
                !recent_ids.contains(&m.id)
                    && (m.created_at < first.created_at
                        || (m.created_at == first.created_at && m.id < first.id))
            })
            .cloned()
            .collect()
    };

    let mut merged = Vec::with_capacity(older.len() + recent.len());
    merged.extend(older);
    merged.extend(recent);
    merged
}
