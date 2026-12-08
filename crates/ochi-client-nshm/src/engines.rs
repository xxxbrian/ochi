//! Stateful Rust engines (`ConversationEngine`, `PreferencesEngine`)
//! wrapping `ochi-client-core` so the TSX layer remains a pure view shell.

use nsh_core::prelude::*;
use ochi_client_core::controller::{ConversationController, OwnerKey, PendingRunDto, RequestGuard};
use ochi_client_core::domain_helpers::{ClientUiPreferencesPatch, PreferencesQueue};
use ochi_client_core::presentation::{
    EntryClock, ProcessEntry, group_process_entries, ordered_process_entries, plan_transcript,
    should_show_process,
};
use ochi_client_core::view_model::{
    ProcessRowView, export_conversation_view, export_preferences_view,
};
use ochi_protocol::api::{
    MessageDto, RunInstructionDto, RunSnapshotDto, ThreadDto, ThreadHeadDto,
    UpdatePreferencesRequest,
};
use ochi_protocol::domain::{ArtifactDto, RunStatus, ThreadKind, UserPreferences};
use ochi_protocol::i18n::{ApiErrorBody, Locale};
use ochi_protocol::ids::{MessageId, RunId, ThreadId, UserId};
use ochi_protocol::ws::ServerFrame;
use serde::Serialize;

use crate::{from_json, js_u64, now_utc, parse_arg, parse_optional, to_json};

#[derive(Debug, Serialize)]
struct GuardedOlderRequestJson {
    before_message_id: MessageId,
    guard: RequestGuard,
}

/// Stateful conversation engine wrapping `ConversationController`, `RunStreamReducer`
/// and `EntryClock`.
///
/// All HTTP JSON payloads (thread heads, messages, queues, run snapshots) and
/// realtime WS `ServerFrame` JSON strings flow directly into this class; TSX
/// renders the compact serialized `ConversationViewModel` JSON returned by `viewModel()`.
///
/// A malformed argument throws. `false` or `null` means the controller turned the
/// call down, typically because its guard is stale.
#[class]
#[derive(Debug)]
pub struct ConversationEngine {
    controller: ConversationController,
    locale: Locale,
    bot_process_visible: bool,
    entry_clock: EntryClock,
}

#[class]
impl ConversationEngine {
    /// Creates a new `ConversationEngine` bound to an initial draft owner.
    pub fn new(
        origin: String,
        user_id: Option<String>,
        locale: Option<String>,
    ) -> Result<Self, JsError> {
        let uid = parse_optional("user id", user_id.as_deref())?;
        let owner = OwnerKey::for_draft(origin, uid, "draft:initial");
        let resolved_locale = locale.as_deref().map_or(Locale::En, Locale::negotiate);
        Ok(Self {
            controller: ConversationController::new(owner),
            locale: resolved_locale,
            bot_process_visible: false,
            entry_clock: EntryClock::new(&[]),
        })
    }

    /// Active canonical owner key (`origin|user|thread_or_draft`).
    #[getter]
    pub fn owner_key(&self) -> String {
        self.controller.owner().canonical_key()
    }

    /// Active thread UUID string, or `null` while in a draft conversation.
    #[getter]
    pub fn thread_id(&self) -> Option<String> {
        self.controller.owner().thread_id().map(|id| id.to_string())
    }

    /// Current active locale tag (`"en"`, `"zh-CN"`, `"zh-TW"`).
    #[getter]
    pub fn locale(&self) -> String {
        self.locale.tag().to_owned()
    }

    /// Updates the locale used when projecting process headers, tool labels and receipts.
    pub fn set_locale(&mut self, accept_language: String) -> String {
        self.locale = Locale::negotiate(&accept_language);
        self.locale.tag().to_owned()
    }

    /// Updates the site-wide `bot_process_visible` flag from `/api/v1/auth/me`.
    pub fn set_bot_process_visible(&mut self, visible: bool) {
        self.bot_process_visible = visible;
    }

    /// Enables or disables live refresh/streaming guards on this engine.
    pub fn set_enabled(&mut self, enabled: bool) {
        self.controller.set_enabled(enabled);
    }

    /// Selects a persisted thread by UUID; resets state and bumps generation if owner changed.
    pub fn select_thread(
        &mut self,
        origin: String,
        user_id: Option<String>,
        thread_id: String,
    ) -> Result<bool, JsError> {
        let tid: ThreadId = parse_arg("thread id", &thread_id)?;
        let uid = parse_optional("user id", user_id.as_deref())?;
        Ok(self.select(OwnerKey::for_thread(origin, uid, tid)))
    }

    /// Selects a new draft conversation owner; resets state if owner changed.
    pub fn select_draft(
        &mut self,
        origin: String,
        user_id: Option<String>,
        draft_id: String,
    ) -> Result<bool, JsError> {
        let uid: Option<UserId> = parse_optional("user id", user_id.as_deref())?;
        Ok(self.select(OwnerKey::for_draft(origin, uid, draft_id)))
    }

    /// Returns the current `RequestGuard` JSON snapshot.
    pub fn current_guard(&self) -> String {
        to_json(&self.controller.current_guard())
    }

    /// Returns a `RequestGuard` JSON if refreshing is permitted, else `null`.
    pub fn begin_refresh(&self, force: bool) -> Option<String> {
        self.controller.begin_refresh(force).map(|g| to_json(&g))
    }

    /// Begins creating a thread from a draft; returns `RequestGuard` JSON or `null`.
    pub fn begin_create_thread(&mut self) -> Option<String> {
        self.controller.begin_create_thread().map(|g| to_json(&g))
    }

    /// Adopts a newly created `ThreadDto` JSON in-place without clearing draft composer state.
    pub fn adopt_created_thread(
        &mut self,
        guard_json: String,
        thread_json: String,
    ) -> Result<bool, JsError> {
        let guard = from_json("request guard", &guard_json)?;
        let created: ThreadDto = from_json("thread", &thread_json)?;
        Ok(self.controller.adopt_created_thread(guard, created))
    }

    /// Begins sending a user message with optimistic bubble insertion.
    /// Returns `RequestGuard` JSON or `null`.
    pub fn begin_send(
        &mut self,
        client_id: String,
        content: String,
        attachments_json: Option<String>,
    ) -> Result<Option<String>, JsError> {
        let attachments: Vec<ArtifactDto> = match attachments_json {
            Some(json) => from_json("attachments", &json)?,
            None => Vec::new(),
        };
        Ok(self
            .controller
            .begin_send(client_id, content, attachments, now_utc())
            .map(|g| to_json(&g)))
    }

    /// Completes a send request with the returned `RunSnapshotDto` JSON.
    pub fn finish_send(
        &mut self,
        guard_json: String,
        client_id: String,
        snapshot_json: String,
        edit_message_id: Option<String>,
        retry_run_id: Option<String>,
    ) -> Result<bool, JsError> {
        let guard = from_json("request guard", &guard_json)?;
        let snapshot: RunSnapshotDto = from_json("run snapshot", &snapshot_json)?;
        let edit_id = parse_optional("message id", edit_message_id.as_deref())?;
        let retry_id = parse_optional("run id", retry_run_id.as_deref())?;
        let ok = self
            .controller
            .finish_send(guard, &client_id, snapshot, edit_id, retry_id);
        if ok {
            self.sync_entry_clock();
        }
        Ok(ok)
    }

    /// Fails an in-flight send or thread creation, rolling back any optimistic message.
    pub fn fail_send(
        &mut self,
        guard_json: String,
        client_id: Option<String>,
        error: String,
    ) -> Result<bool, JsError> {
        let guard = from_json("request guard", &guard_json)?;
        Ok(self
            .controller
            .fail_send(guard, client_id.as_deref(), error))
    }

    /// Begins a mutating thread/run command (`stop`, `resume`, `patch`, queue edit).
    pub fn begin_command(&mut self) -> Option<String> {
        self.controller.begin_command().map(|g| to_json(&g))
    }

    /// Applies an updated `ThreadDto` JSON returned from `PATCH /api/v1/threads/:id`.
    pub fn finish_thread_update(
        &mut self,
        guard_json: String,
        thread_json: String,
    ) -> Result<bool, JsError> {
        let guard = from_json("request guard", &guard_json)?;
        let updated: ThreadDto = from_json("thread", &thread_json)?;
        Ok(self.controller.finish_thread_update(guard, updated))
    }

    /// Applies a `RunSnapshotDto` JSON returned from a `stop` / `resume` command.
    pub fn finish_run_command(
        &mut self,
        guard_json: String,
        snapshot_json: String,
    ) -> Result<bool, JsError> {
        let guard = from_json("request guard", &guard_json)?;
        let snapshot: RunSnapshotDto = from_json("run snapshot", &snapshot_json)?;
        let ok = self.controller.finish_run_command(guard, snapshot);
        if ok {
            self.sync_entry_clock();
        }
        Ok(ok)
    }

    /// Finishes any non-snapshot mutating command.
    pub fn finish_command(&mut self, guard_json: String) -> Result<bool, JsError> {
        let guard = from_json("request guard", &guard_json)?;
        Ok(self.controller.finish_command(guard))
    }

    /// Reconciles a `ThreadHeadDto` JSON response and returns a `HeadReconciliation` JSON plan.
    pub fn reconcile_head(
        &mut self,
        guard_json: String,
        head_json: String,
        force: bool,
    ) -> Result<String, JsError> {
        let guard = from_json("request guard", &guard_json)?;
        let head: ThreadHeadDto = from_json("thread head", &head_json)?;
        Ok(to_json(&self.controller.reconcile_head(guard, head, force)))
    }

    /// Applies a page of recent `MessageDto[]` JSON.
    pub fn apply_messages(
        &mut self,
        guard_json: String,
        messages_json: String,
    ) -> Result<bool, JsError> {
        let guard = from_json("request guard", &guard_json)?;
        let recent: Vec<MessageDto> = from_json("messages", &messages_json)?;
        Ok(self.controller.apply_messages(guard, recent))
    }

    /// Applies queued `PendingRunDto[]` JSON.
    pub fn apply_queue(
        &mut self,
        guard_json: String,
        pending_json: String,
    ) -> Result<bool, JsError> {
        let guard = from_json("request guard", &guard_json)?;
        let pending: Vec<PendingRunDto> = from_json("queued runs", &pending_json)?;
        Ok(self.controller.apply_queue(guard, pending))
    }

    /// Applies an HTTP `RunSnapshotDto` JSON and returns the serialized `StreamAction`.
    pub fn apply_run_snapshot(
        &mut self,
        guard_json: String,
        snapshot_json: String,
    ) -> Result<String, JsError> {
        let guard = from_json("request guard", &guard_json)?;
        let snapshot: RunSnapshotDto = from_json("run snapshot", &snapshot_json)?;
        let action = self.controller.apply_run_snapshot(guard, snapshot);
        self.sync_entry_clock();
        Ok(to_json(&action))
    }

    /// Begins paginating older history; returns `{ before_message_id, guard }` JSON or `null`.
    pub fn begin_load_older(&mut self) -> Option<String> {
        self.controller
            .begin_load_older()
            .map(|(before_message_id, guard)| {
                to_json(&GuardedOlderRequestJson {
                    before_message_id,
                    guard,
                })
            })
    }

    /// Prepends an older page of `MessageDto[]` JSON.
    pub fn apply_older_messages(
        &mut self,
        guard_json: String,
        older_json: String,
    ) -> Result<bool, JsError> {
        let guard = from_json("request guard", &guard_json)?;
        let older: Vec<MessageDto> = from_json("messages", &older_json)?;
        Ok(self.controller.apply_older_messages(guard, older))
    }

    /// Records a failed read for a valid guard.
    pub fn fail_read(&mut self, guard_json: String, error: String) -> Result<bool, JsError> {
        let guard = from_json("request guard", &guard_json)?;
        Ok(self.controller.fail_read(guard, error))
    }

    /// Applies one raw JSON `ServerFrame` from `/api/v1/ws`, performing sequence
    /// gap detection in Rust and returning a serialized `StreamAction`.
    pub fn apply_ws_frame(&mut self, frame_json: String) -> Result<String, JsError> {
        let frame: ServerFrame = from_json("server frame", &frame_json)?;
        let action = self.controller.apply_ws_frame(&frame);
        self.sync_entry_clock();
        Ok(to_json(&action))
    }

    /// Marks the realtime stream as connected (clears backoff and reconnecting badge).
    pub fn mark_stream_connected(&mut self) {
        self.controller.mark_stream_connected();
    }

    /// Marks the realtime stream as disconnected and returns the next reconnect backoff in ms.
    pub fn mark_stream_disconnected(&mut self) -> u32 {
        let ms = self.controller.mark_stream_disconnected();
        u32::try_from(ms).unwrap_or(u32::MAX)
    }

    /// Validates an outgoing mid-run instruction before POSTing it.
    pub fn validate_instruction(&mut self, content: String) -> bool {
        self.controller
            .instructions_mut()
            .validate_outgoing(&content)
    }

    /// Accepts a server-confirmed `RunInstructionDto` JSON receipt.
    pub fn accept_instruction(&mut self, dto_json: String) -> Result<(), JsError> {
        let dto: RunInstructionDto = from_json("run instruction", &dto_json)?;
        let run_status = self.run_status();
        self.controller
            .instructions_mut()
            .accept_submitted(dto, run_status);
        Ok(())
    }

    /// Records a rejected instruction submission with HTTP status and optional `ApiErrorBody` JSON.
    pub fn reject_instruction(&mut self, http_status: u32, api_error_json: Option<String>) {
        let status = u16::try_from(http_status).unwrap_or(500);
        // A proxy may answer with a body of another shape; the status still classifies it.
        let api_error = api_error_json
            .as_deref()
            .and_then(|raw| serde_json::from_str::<ApiErrorBody>(raw).ok());
        self.controller
            .instructions_mut()
            .reject_submission(status, api_error);
    }

    /// Marks an instruction submission as network-uncertain for idempotent retry.
    pub fn mark_instruction_uncertain(
        &mut self,
        run_id: String,
        client_key: String,
        content: String,
    ) -> Result<(), JsError> {
        let rid: RunId = parse_arg("run id", &run_id)?;
        self.controller
            .instructions_mut()
            .mark_uncertain(rid, client_key, content);
        Ok(())
    }

    /// Reconciles fetched `RunInstructionDto[]` JSON for the active run.
    ///
    /// Not called by `app/` yet: it settles `uncertain` steering sends after a reconnect,
    /// as the Web client does, so it stays until the app fetches the list.
    pub fn reconcile_instructions(
        &mut self,
        run_id: String,
        list_json: String,
    ) -> Result<(), JsError> {
        let rid: RunId = parse_arg("run id", &run_id)?;
        let fetched: Vec<RunInstructionDto> = from_json("run instructions", &list_json)?;
        let run_status = self.run_status();
        let rev = self.controller.instructions().current_revision();
        self.controller
            .instructions_mut()
            .reconcile_fetched(rid, rev, fetched, run_status);
        Ok(())
    }

    /// Process rows of a run snapshot that belongs to no selected conversation.
    pub fn snapshot_process_rows(&self, snapshot_json: String) -> Result<String, JsError> {
        let snapshot: RunSnapshotDto = from_json("run snapshot", &snapshot_json)?;
        let entries: Vec<ProcessEntry> = snapshot
            .items
            .iter()
            .map(ProcessEntry::from_run_item)
            .collect();
        Ok(to_json(
            &self.process_rows(&ordered_process_entries(&entries)),
        ))
    }

    /// Projects disclosed history for a saved run of the selected conversation.
    pub fn historical_process_rows(
        &self,
        run_id: String,
        snapshot_json: String,
    ) -> Result<Option<String>, JsError> {
        let expected: RunId = parse_arg("run id", &run_id)?;
        let snapshot: RunSnapshotDto = from_json("run snapshot", &snapshot_json)?;
        let status = snapshot.phase.status();
        let thread_kind = self
            .controller
            .thread()
            .map_or(ThreadKind::Direct, |thread| thread.kind);
        if expected != snapshot.run_id
            || self.controller.owner().thread_id() != Some(snapshot.thread_id)
            || !status.is_terminal()
            || !should_show_process(
                thread_kind,
                Some(&snapshot.origin),
                self.bot_process_visible,
            )
        {
            return Ok(None);
        }
        let entries: Vec<_> = snapshot
            .items
            .iter()
            .map(ProcessEntry::from_run_item)
            .collect();
        let plan = plan_transcript(&entries, Some(status), "");
        let detail = if status == RunStatus::Completed {
            plan.rail
        } else {
            plan.work
        };
        Ok(Some(to_json(&self.process_rows(&detail))))
    }

    /// Exports the complete serialized `ConversationViewModel` JSON for TSX rendering.
    pub fn view_model(&self) -> String {
        let vm = export_conversation_view(
            &self.controller,
            self.bot_process_visible,
            now_utc(),
            self.locale,
        );
        to_json(&vm)
    }

    fn select(&mut self, owner: OwnerKey) -> bool {
        let changed = self.controller.select(owner);
        if changed {
            self.entry_clock = EntryClock::new(&[]);
        }
        changed
    }

    fn run_status(&self) -> Option<RunStatus> {
        self.controller
            .run()
            .map(ochi_client_core::stream::RunViewState::status)
    }

    fn process_rows(&self, entries: &[ProcessEntry]) -> Vec<ProcessRowView> {
        group_process_entries(entries)
            .iter()
            .map(|row| ProcessRowView::from_row(row, self.locale))
            .collect()
    }

    fn sync_entry_clock(&mut self) {
        if let Some(run) = self.controller.run() {
            let entries: Vec<ProcessEntry> =
                run.items.iter().map(ProcessEntry::from_run_item).collect();
            self.entry_clock.update(&entries, now_utc());
        }
    }
}

/// Stateful optimistic preferences queue wrapping `ochi_client_core::domain_helpers::PreferencesQueue`.
///
/// Serializes account preference PATCHes (`memory_enabled`, `computer_default`,
/// `preferred_model_id`, `language`, `dictation_mode`) and applies instant local
/// UI preferences (`appearance`, `look`, `font_scale_pct`, `density`,
/// `reduced_motion`, `preferred_effort`).
#[class]
#[derive(Debug)]
pub struct PreferencesEngine {
    queue: PreferencesQueue,
    system_accept_language: String,
}

#[class]
impl PreferencesEngine {
    /// Creates a new `PreferencesEngine` with optional initial user UUID and system locale.
    pub fn new(
        user_id: Option<String>,
        system_accept_language: Option<String>,
    ) -> Result<Self, JsError> {
        let uid = parse_optional("user id", user_id.as_deref())?;
        Ok(Self {
            queue: PreferencesQueue::new(uid),
            system_accept_language: system_accept_language.unwrap_or_else(|| "en".to_owned()),
        })
    }

    /// Switches the active account owner (resets pending writes and bumps epoch).
    pub fn set_account(&mut self, user_id: Option<String>) -> Result<(), JsError> {
        self.queue
            .set_account(parse_optional("user id", user_id.as_deref())?);
        Ok(())
    }

    /// Applies a local UI preferences patch JSON (`ClientUiPreferencesPatch`).
    pub fn update_ui(&mut self, patch_json: String) -> Result<(), JsError> {
        let patch: ClientUiPreferencesPatch = from_json("preferences patch", &patch_json)?;
        self.queue.update_ui(&patch);
        Ok(())
    }

    /// Marks an initial `GET /api/v1/preferences` load as started; returns the epoch number or `null`.
    pub fn begin_load(&mut self) -> Option<f64> {
        #[allow(clippy::cast_precision_loss)]
        self.queue.begin_load().map(|epoch| epoch as f64)
    }

    /// Completes a `GET /api/v1/preferences` load with `UserPreferences` JSON.
    pub fn finish_load(&mut self, epoch: f64, prefs_json: String) -> Result<bool, JsError> {
        let prefs: UserPreferences = from_json("preferences", &prefs_json)?;
        Ok(self.queue.finish_load(js_u64(epoch), prefs))
    }

    /// Records a failed initial load for `epoch`.
    pub fn fail_load(&mut self, epoch: f64, error: String) -> bool {
        self.queue.fail_load(js_u64(epoch), error)
    }

    /// Enqueues an optimistic account preference PATCH (`UpdatePreferencesRequest` JSON).
    /// Returns the next `PendingPreferenceWrite` JSON to dispatch immediately, or `null` if queued/signed out.
    pub fn enqueue_account_patch(&mut self, patch_json: String) -> Result<Option<String>, JsError> {
        let patch: UpdatePreferencesRequest = from_json("preferences patch", &patch_json)?;
        Ok(self.queue.enqueue_account_patch(patch).map(|w| to_json(&w)))
    }

    /// Confirms a completed PATCH with the authoritative server `UserPreferences` JSON.
    /// Returns the next queued `PendingPreferenceWrite` JSON to dispatch, or `null` if drained.
    pub fn confirm_write(
        &mut self,
        epoch: f64,
        write_id: f64,
        server_prefs_json: String,
    ) -> Result<Option<String>, JsError> {
        let prefs: UserPreferences = from_json("preferences", &server_prefs_json)?;
        Ok(self
            .queue
            .confirm_write(js_u64(epoch), js_u64(write_id), prefs)
            .map(|w| to_json(&w)))
    }

    /// Fails an in-flight PATCH and rolls back optimistic state for that write.
    /// Returns the next queued `PendingPreferenceWrite` JSON to dispatch, or `null` if drained.
    pub fn fail_write(&mut self, epoch: f64, write_id: f64, error: String) -> Option<String> {
        self.queue
            .fail_write(js_u64(epoch), js_u64(write_id), error)
            .map(|w| to_json(&w))
    }

    /// Exports the combined `PreferencesViewModel` JSON for settings & theme binding.
    pub fn view_model(&self) -> String {
        to_json(&export_preferences_view(
            &self.queue,
            &self.system_accept_language,
        ))
    }
}
