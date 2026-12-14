//! `ochi-engine` end to end against real PostgreSQL (`OCHI_PROCESS_TEST_DATABASE_URL`) and a
//! scripted loopback OpenAI-compatible provider.
//!
//! * Database tests carry `#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]`. They share the
//!   isolated-schema harness of the store suite (`ochi_process_qa` only, one `qa_test_<uuid>`
//!   schema per test, dropped with `CASCADE`); running one without the variable fails loudly.
//! * The provider mock lives in `tests/support` and never leaves the loopback interface.
//! * The Docker socket is never touched: the one test that needs a `WorkspaceManager` points it
//!   at a socket path that cannot exist.
//! * Timing is made deterministic with gates (held provider responses) and polling for
//!   conditions; nothing asserts on how long something took.
//!
//! The account-gate and resource-arbiter tests need no database and always run.
//!
//! Tests named `bug_*` are regression pins for reported defects; they state the intended
//! behaviour.

#![allow(clippy::assert_is_empty)]

#[path = "support/image_dispatch.rs"]
mod image_dispatch;
#[path = "../../ochi-store/tests/common/mod.rs"]
mod pg;
mod support;

use std::collections::HashSet;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use chrono::Utc;
use ochi_engine::accounts::{
    AccountGate, delete_user_account, ensure_account_idle_for_maintenance, reset_user_workspace,
};
use ochi_engine::agent_loop::RunnerMode;
use ochi_engine::arbiter::{
    QueueStatus, ResourceAdmission, ResourceArbiter, ResourceKey, ResourceOwner, ResourceRequest,
    checkpoint_duration, desktop_resource_key, project_resource_key,
};
use ochi_engine::artifacts::user_prefix as artifact_user_prefix;
use ochi_engine::bots::expire_parked_bot_waits;
use ochi_engine::error::EngineError;
use ochi_engine::models::TraceBridge;
use ochi_engine::{EngineConfig, OchiEngine};
use ochi_protocol::api::{
    CreateInstructionRequest, CreateRunRequest, CreateThreadRequest, PatchThreadRequest,
    RespondToRunRequest, RunSnapshotDto, SaveBotRequest, ThreadDto,
};
use ochi_protocol::domain::ToolStepStatus::{Completed, Running};
use ochi_protocol::domain::{
    CancelActor, DecisionOutcome, ItemBody, MessageRole, ModelKind, RunOrigin, RunPhase, RunStatus,
    TerminalOutcome, TokenUsage, UserDto, WaitKind,
};
use ochi_protocol::events::ServerFrame;
use ochi_protocol::i18n::ErrorCode;
use ochi_protocol::ids::{ArtifactId, ComputerId, ModelId, ProjectId, RunId, ThreadId, UserId};
use ochi_runtime::hub::RunHubConfig;
use ochi_store::Store;
use ochi_store::artifacts::SaveArtifactInput;
use ochi_store::runs::{CompleteRunInput, EnqueueRunInput};
use ochi_workspace::WorkspaceManager;
use ochi_workspace::config::WorkspaceConfig;
use pg::{TestDb, create_user, seed_model, seed_provider};
use serde_json::{Value, json};
use support::{
    Gate, MockLlm, Reply, TestResult, call, call_raw, collect_until_terminal, eventually,
    roles_and_text, tool_names, tool_transitions, transcript,
};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

// ── Harness ─────────────────────────────────────────────────────────────────

/// A running engine over an isolated schema, a seeded account and (optionally) a mock provider.
struct Harness {
    db: TestDb,
    engine: OchiEngine,
    user: UserDto,
    default_model: ochi_protocol::api::ModelDto,
    mock: Option<MockLlm>,
    artifacts: tempfile::TempDir,
}

impl Harness {
    async fn demo() -> TestResult<Self> {
        Self::boot(RunnerMode::Demo, None).await
    }

    async fn live(script: Vec<Reply>) -> TestResult<Self> {
        Self::boot(RunnerMode::Live, Some(MockLlm::start(script).await?)).await
    }

    async fn boot(mode: RunnerMode, mock: Option<MockLlm>) -> TestResult<Self> {
        let db = TestDb::acquire().await?;
        let base_url = mock
            .as_ref()
            .map_or_else(|| "http://127.0.0.1:9".to_owned(), MockLlm::base_url);
        let provider = seed_provider(db.store(), &base_url).await?;
        let default_model = seed_model(
            db.store(),
            &provider.provider,
            "chat-default",
            ModelKind::Chat,
            true,
        )
        .await?;
        let user = create_user(db.store(), "ada").await?;
        let artifacts = tempfile::tempdir()?;
        let engine = OchiEngine::start(
            db.store().clone(),
            None,
            EngineConfig {
                runner_mode: mode,
                hub: RunHubConfig::default(),
                artifacts_root: artifacts.path().to_path_buf(),
            },
        )
        .await?;
        Ok(Self {
            db,
            engine,
            user,
            default_model,
            mock,
            artifacts,
        })
    }

    fn store(&self) -> &Store {
        self.db.store()
    }

    fn mock(&self) -> TestResult<&MockLlm> {
        Ok(self
            .mock
            .as_ref()
            .ok_or("this harness has no mock provider")?)
    }

    /// An ordinary thread with a manual title (so no title-generation call hits the mock).
    async fn thread(&self, memory_enabled: bool) -> TestResult<ThreadDto> {
        let created = self
            .engine
            .create_thread(
                self.user.id,
                &CreateThreadRequest {
                    memory_enabled: Some(memory_enabled),
                    ..Default::default()
                },
            )
            .await?;
        Ok(self
            .engine
            .patch_thread(
                self.user.id,
                created.id,
                &PatchThreadRequest {
                    title: Some("QA chat".to_owned()),
                    ..Default::default()
                },
            )
            .await?)
    }

    async fn submit(&self, thread: ThreadId, message: &str) -> TestResult<RunSnapshotDto> {
        let mut runs = self
            .engine
            .submit_turn(self.user.id, thread, &turn(message), None)
            .await?;
        Ok(runs.pop().ok_or("submit_turn returned no run")?)
    }

    async fn status(&self, run: RunId) -> TestResult<RunStatus> {
        Ok(self.store().get_run(run).await?.phase.status())
    }

    async fn wait_for_status(&self, run: RunId, wanted: RunStatus) -> TestResult {
        eventually(&format!("run {run} to reach {wanted:?}"), || async {
            Ok(self.status(run).await? == wanted)
        })
        .await
    }

    /// Waits for `run` to complete *and* for its executor to finish all post-completion work
    /// (extraction enqueue, workspace cleanup). The executor holds its account admission guard
    /// until then, so "guard released" orders everything after it.
    async fn wait_settled(&self, run: RunId) -> TestResult {
        self.wait_for_status(run, RunStatus::Completed).await?;
        eventually("the executor to release its admission guard", || async {
            Ok(self.engine.accounts().active_count(self.user.id) == 0)
        })
        .await
    }

    async fn wait_for_chat_requests(&self, count: usize) -> TestResult {
        let mock = self.mock()?;
        eventually(&format!("{count} provider chat requests"), || async {
            Ok(mock.chat_requests().len() >= count)
        })
        .await
    }

    /// Submits `message` while the thread's slot is held by an unrelated run so the caller can
    /// attach a stream *before* the run starts, then frees the slot and wakes the dispatcher.
    async fn submit_subscribed(
        &self,
        thread: ThreadId,
        message: &str,
    ) -> TestResult<(RunSnapshotDto, ochi_runtime::handle::RunSubscription)> {
        let store = self.store();
        let blocker = store
            .enqueue_run(plain_input(self.user.id, thread, "blocker"))
            .await?;
        let held = store
            .claim_next_run(thread, false)
            .await?
            .ok_or("slot blocker")?;
        let ours = self.submit(thread, message).await?;
        let stream = self
            .engine
            .subscribe_run(self.user.id, ours.run_id, None)
            .await?;
        // A queued run that exists only to be cancelled: cancelling a queued run wakes the
        // thread's dispatcher, which then claims `ours` (the older queued run).
        let nudge = store
            .enqueue_run(plain_input(self.user.id, thread, "nudge"))
            .await?;
        store
            .complete_run(CompleteRunInput {
                run_id: blocker.run_id,
                attempt: held.attempt,
                outcome: &TerminalOutcome::Completed,
                items: &[],
                artifacts: &[],
                usage: &TokenUsage::default(),
                decisions: &[],
                final_assistant_text: None,
            })
            .await?;
        self.engine
            .cancel_run(self.user.id, nudge.run_id, CancelActor::User)
            .await?;
        // The scaffolding runs are finished business: keep them out of heads and listings.
        sqlx::query("UPDATE runs SET archived = true WHERE id = ANY($1)")
            .bind(vec![blocker.run_id.as_uuid(), nudge.run_id.as_uuid()])
            .execute(self.db.pool())
            .await?;
        Ok((ours, stream))
    }

    async fn finish(self) -> TestResult {
        self.engine.shutdown(Some(Duration::from_secs(10))).await;
        self.db.teardown().await
    }
}

macro_rules! harness {
    ($ctor:expr) => {
        $ctor.await?
    };
}

fn turn(message: &str) -> CreateRunRequest {
    CreateRunRequest {
        message: message.to_owned(),
        model_id: None,
        effort: None,
        budget_tokens: None,
        reasoning_enabled: None,
        attachment_ids: Vec::new(),
        edit_message_id: None,
        retry_run_id: None,
        stop_current: false,
        timezone: None,
        handoff_source_thread_id: None,
        handoff_source_message_ids: Vec::new(),
    }
}

#[tokio::test]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn stop_and_send_admits_before_cancel_and_runs_before_the_queue() -> TestResult {
    let release = Gate::closed();
    let h = harness!(Harness::live(vec![
        Reply::Hold,
        Reply::gated(&release, Reply::text("Priority reply.")),
        Reply::text("Queued reply."),
    ]));
    let thread = h.thread(false).await?;
    let active = h.submit(thread.id, "original request").await?;
    h.wait_for_chat_requests(1).await?;
    let later = h.submit(thread.id, "already queued").await?;

    let mut request = turn("prioritized request");
    request.stop_current = true;
    request.attachment_ids.push(ArtifactId::new_v7());
    expect_domain(
        h.engine
            .submit_turn(h.user.id, thread.id, &request, None)
            .await,
        ErrorCode::NotFound,
    )?;
    let handle = h
        .engine
        .hub()
        .get(active.run_id)
        .ok_or("active run handle")?;
    assert_eq!(handle.head().status, RunStatus::Running);
    assert_eq!(h.status(later.run_id).await?, RunStatus::Queued);

    request.attachment_ids.clear();
    let runs = h
        .engine
        .submit_turn(h.user.id, thread.id, &request, None)
        .await?;
    h.wait_for_status(active.run_id, RunStatus::Cancelled)
        .await?;
    h.wait_for_chat_requests(2).await?;
    let requests = h.mock()?.chat_requests();
    assert!(
        roles_and_text(&requests[1])
            .iter()
            .any(|(_, text)| text == "prioritized request")
    );
    assert_eq!(h.status(later.run_id).await?, RunStatus::Queued);
    release.open();
    h.wait_for_status(runs[0].run_id, RunStatus::Completed)
        .await?;
    h.wait_settled(later.run_id).await?;
    h.finish().await
}

#[tokio::test]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn selected_reasoning_is_validated_persisted_and_sent_on_the_wire() -> TestResult {
    let h = harness!(Harness::live(vec![Reply::text("Understood."); 3]));
    let thread = h.thread(false).await?;
    sqlx::query("UPDATE models SET reasoning_kind = 'budget', metadata = $2 WHERE id = $1")
        .bind(h.default_model.id.as_uuid())
        .bind(json!({
            "effort_parameter": "thinking",
            "effort_mapping": {"budget": {"tokens": "$budget"}},
            "reasoning_budget": 2048,
            "reasoning_budget_min": 1024,
            "reasoning_budget_max": 4096,
        }))
        .execute(h.store().pool())
        .await?;

    let mut request = turn("inspect the budget");
    request.model_id = Some(h.default_model.id);
    request.budget_tokens = Some(4097);
    expect_domain(
        h.engine
            .submit_turn(h.user.id, thread.id, &request, None)
            .await,
        ErrorCode::ReasoningBudgetInvalid,
    )?;
    request.budget_tokens = Some(2304);
    let first = h
        .engine
        .submit_turn(h.user.id, thread.id, &request, None)
        .await?;
    assert_eq!(first[0].effort.as_deref(), Some("budget:2304"));
    h.wait_settled(first[0].run_id).await?;
    assert_eq!(
        h.store().get_thread(h.user.id, thread.id).await?.effort,
        "budget:2304"
    );
    let repeated = h.submit(thread.id, "keep the selected budget").await?;
    h.wait_settled(repeated.run_id).await?;
    for request in h.mock()?.chat_requests() {
        assert_eq!(request["thinking"], json!({"tokens": 2304}));
    }

    sqlx::query("UPDATE models SET reasoning_kind = 'toggle', efforts = $3, metadata = $2 WHERE id = $1")
        .bind(h.default_model.id.as_uuid())
        .bind(json!({"effort_parameter": "thinking.enabled", "effort_mapping": {"on": true, "off": false}}))
        .bind(json!(["on", "off"]))
        .execute(h.store().pool())
        .await?;
    request.budget_tokens = None;
    request.reasoning_enabled = Some(false);
    let toggled = h
        .engine
        .submit_turn(h.user.id, thread.id, &request, None)
        .await?;
    h.wait_settled(toggled[0].run_id).await?;
    assert_eq!(h.mock()?.chat_requests()[2]["thinking"]["enabled"], false);
    assert_eq!(
        h.store().get_thread(h.user.id, thread.id).await?.effort,
        "off"
    );
    h.finish().await
}

#[tokio::test]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn a_retried_provider_failure_is_recorded_as_a_run_diagnostic() -> TestResult {
    let h = harness!(Harness::live(vec![
        Reply::Status(503),
        Reply::text("Recovered.")
    ]));
    let thread = h.thread(false).await?;
    let run = h.submit(thread.id, "hello").await?.run_id;
    h.wait_settled(run).await?;
    eventually("the diagnostic to be persisted", || async {
        let recorded = h.store().list_run_diagnostics(h.user.id, run).await?;
        Ok(recorded.iter().any(|d| d.payload["status_code"] == 503))
    })
    .await?;
    h.finish().await
}

#[tokio::test]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn editing_and_removing_queued_input_updates_the_transcript() -> TestResult {
    let release = Gate::closed();
    let h = harness!(Harness::live(vec![
        Reply::gated(&release, Reply::text("Finished.")),
        Reply::Hold
    ]));
    let thread = h.thread(false).await?;
    let active = h.submit(thread.id, "active").await?;
    h.wait_for_chat_requests(1).await?;
    let artifact = h
        .store()
        .save_artifact(SaveArtifactInput {
            user_id: h.user.id,
            thread_id: Some(thread.id),
            run_id: None,
            computer_id: "",
            name: "notes.txt",
            path: "/data/files/uploads/notes.txt",
            source_path: "",
            storage_key: "fixtures/notes.txt",
            mime_type: "text/plain",
            size: 1,
            generation: None,
        })
        .await?
        .artifact;
    let mut request = turn("draft with a file");
    request.attachment_ids.push(artifact.id);
    let queued = h
        .engine
        .submit_turn(h.user.id, thread.id, &request, None)
        .await?[0]
        .run_id;
    let disposable = h.submit(thread.id, "delete this draft").await?.run_id;
    let before = h.store().get_thread_head(h.user.id, thread.id).await?;
    let inputs = h.store().list_queued_inputs(h.user.id, thread.id).await?;
    assert_eq!(inputs[0].attachments, [artifact]);
    let edited = h
        .store()
        .patch_queued_input(h.user.id, thread.id, queued, "revised draft", Some(&[]))
        .await?;
    assert!(edited.attachments.is_empty());
    h.store()
        .delete_queued_input(h.user.id, thread.id, disposable)
        .await?;
    let after = h.store().get_thread_head(h.user.id, thread.id).await?;
    assert_ne!(before.history_revision, after.history_revision);
    assert_ne!(before.queue_revision, after.queue_revision);
    let texts = h
        .store()
        .list_messages(thread.id, 20)
        .await?
        .into_iter()
        .map(|message| message.content)
        .collect::<Vec<_>>();
    assert!(texts.contains(&"revised draft".to_owned()));
    assert!(!texts.contains(&"draft with a file".to_owned()));
    assert!(!texts.contains(&"delete this draft".to_owned()));
    release.open();
    h.wait_for_status(active.run_id, RunStatus::Completed)
        .await?;
    h.wait_for_chat_requests(2).await?;
    assert!(matches!(
        h.store()
            .delete_queued_input(h.user.id, thread.id, queued)
            .await,
        Err(ochi_store::StoreError::Conflict(
            ErrorCode::QueuedInputStarted
        )),
    ));
    h.engine
        .cancel_run(h.user.id, queued, CancelActor::User)
        .await?;
    h.wait_for_status(queued, RunStatus::Cancelled).await?;
    h.finish().await
}

#[tokio::test]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn user_images_reach_chat_and_survive_retry_and_history_reload() -> TestResult {
    const PNG: &str = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jF1sAAAAASUVORK5CYII=";
    const GIF: &str = "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";

    let h = harness!(Harness::live(vec![Reply::text("Seen."); 4]));
    let thread = h.thread(false).await?;
    sqlx::query("UPDATE models SET supports_vision = true WHERE id = $1")
        .bind(h.default_model.id.as_uuid())
        .execute(h.store().pool())
        .await?;

    let prefix = artifact_user_prefix(h.user.id);
    let other = create_user(h.store(), "other-owner").await?;
    let png = STANDARD.decode(PNG)?;
    let gif = STANDARD.decode(GIF)?;
    let mut ids = Vec::new();
    for (user_id, name, mime, bytes, size) in [
        (
            h.user.id,
            "one.png",
            "image/png",
            png.as_slice(),
            i64::try_from(png.len())?,
        ),
        (
            h.user.id,
            "two.gif",
            "image/gif",
            gif.as_slice(),
            i64::try_from(gif.len())?,
        ),
        (
            h.user.id,
            "wrong.png",
            "image/png",
            gif.as_slice(),
            i64::try_from(gif.len())?,
        ),
        (
            h.user.id,
            "large.png",
            "image/png",
            png.as_slice(),
            (8 << 20) + 1,
        ),
        (
            other.id,
            "foreign.png",
            "image/png",
            png.as_slice(),
            i64::try_from(png.len())?,
        ),
    ] {
        let owner_prefix = artifact_user_prefix(user_id);
        tokio::fs::create_dir_all(h.artifacts.path().join(&owner_prefix)).await?;
        let key = format!("{owner_prefix}/{name}");
        tokio::fs::write(h.artifacts.path().join(&key), bytes).await?;
        let artifact = h
            .store()
            .save_artifact(SaveArtifactInput {
                user_id,
                thread_id: None,
                run_id: None,
                computer_id: "",
                name,
                path: &format!("/data/files/uploads/{name}"),
                source_path: "",
                storage_key: &key,
                mime_type: mime,
                size,
                generation: None,
            })
            .await?;
        ids.push(artifact.artifact.id);
    }
    let foreign_id = ids.pop().ok_or("missing foreign artifact fixture")?;

    let expected = [
        format!("data:image/png;base64,{PNG}"),
        format!("data:image/gif;base64,{GIF}"),
    ];
    let images = |request: &Value| -> Vec<String> {
        request["messages"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|message| message["role"] == "user")
            .flat_map(|message| message["content"].as_array().into_iter().flatten())
            .filter(|part| part["type"] == "image_url")
            .filter_map(|part| part["image_url"]["url"].as_str().map(str::to_owned))
            .collect()
    };

    let mut input = turn("");
    input.attachment_ids = vec![foreign_id];
    assert!(matches!(
        h.engine
            .submit_turn(h.user.id, thread.id, &input, None)
            .await,
        Err(EngineError::Store(ochi_store::StoreError::NotFound))
    ));
    input.attachment_ids = ids;
    let initial = h
        .engine
        .submit_turn(h.user.id, thread.id, &input, None)
        .await?;
    h.wait_settled(initial[0].run_id).await?;
    assert_eq!(images(&h.mock()?.chat_requests()[0]), expected);

    let mut retry = turn("");
    retry.retry_run_id = Some(initial[0].run_id);
    let retried = h
        .engine
        .submit_turn(h.user.id, thread.id, &retry, None)
        .await?;
    h.wait_settled(retried[0].run_id).await?;
    assert_eq!(images(&h.mock()?.chat_requests()[1]), expected);

    // The following turns load canonical history from PostgreSQL before sending.
    tokio::fs::remove_dir_all(h.artifacts.path().join(&prefix)).await?;
    let followup = h.submit(thread.id, "Compare them again.").await?;
    h.wait_settled(followup.run_id).await?;
    assert_eq!(images(&h.mock()?.chat_requests()[2]), expected);

    sqlx::query("UPDATE models SET supports_vision = false WHERE id = $1")
        .bind(h.default_model.id.as_uuid())
        .execute(h.store().pool())
        .await?;
    let text_only = h.submit(thread.id, "List the original filenames.").await?;
    h.wait_settled(text_only.run_id).await?;
    let requests = h.mock()?.chat_requests();
    assert!(images(&requests[3]).is_empty());
    assert!(requests[3].to_string().contains("one.png"));
    assert!(requests[3].to_string().contains("large.png"));
    h.finish().await
}

fn plain_input(user: UserId, thread: ThreadId, message: &str) -> EnqueueRunInput {
    EnqueueRunInput {
        user_id: user,
        thread_id: thread,
        assistant_id: None,
        message: message.to_owned(),
        origin: RunOrigin::Human,
        background: false,
        model_id: None,
        effort: String::new(),
        attachment_ids: Vec::new(),
        timezone: "UTC".to_owned(),
    }
}

fn expect_domain<T: std::fmt::Debug>(
    result: Result<T, EngineError>,
    code: ErrorCode,
) -> TestResult {
    match result {
        Err(err) if err.error_code() == code => Ok(()),
        other => Err(format!("expected error {code:?}, got {other:?}").into()),
    }
}

async fn db_count(db: &TestDb, sql: &str) -> TestResult<i64> {
    db.count(sql).await
}

// ═══ Demo runner: end-to-end streaming and persistence ══════════════════════

/// Concatenates the text a client would render from a run stream.
fn streamed_text(frames: &[ServerFrame]) -> String {
    let mut text = String::new();
    for frame in frames {
        match frame {
            ServerFrame::ItemStarted { item, .. } => {
                if let ItemBody::Text { text: first, .. } = &item.body {
                    text.push_str(first);
                }
            }
            ServerFrame::ItemDelta { delta, .. } => text.push_str(delta),
            _ => {}
        }
    }
    text
}

#[tokio::test]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn demo_run_streams_live_then_persists_visible_and_canonical_history() -> TestResult {
    let h = harness!(Harness::demo());
    let store = h.store();

    // Login session -> user -> thread.
    store
        .create_login_session(
            "token-hash",
            h.user.id,
            Utc::now() + chrono::Duration::hours(1),
        )
        .await?;
    assert_eq!(
        store.resolve_login_session("token-hash").await?.id,
        h.user.id
    );
    store
        .create_login_session(
            "expired-hash",
            h.user.id,
            Utc::now() - chrono::Duration::seconds(1),
        )
        .await?;
    assert!(
        store.resolve_login_session("expired-hash").await.is_err(),
        "expired sessions never resolve"
    );
    let thread = h.thread(true).await?;
    let before = h.store().get_thread_head(h.user.id, thread.id).await?;
    assert!(before.latest_run.is_none());

    // Enqueue a run and watch it execute from its very first frame.
    let (run, stream) = h.submit_subscribed(thread.id, "hello demo").await?;
    assert_eq!(run.phase, RunPhase::Queued);
    assert!(run.holds_thread && !run.background);
    let frames = collect_until_terminal(stream).await?;

    let main = store.ensure_main_assistant(h.user.id).await?;
    let reply = format!(
        "Demo response for \"hello demo\". (Assistant: {}, Policy: Ordinary)",
        main.assistant.id
    );
    assert_eq!(
        streamed_text(&frames),
        reply,
        "the reply arrived incrementally and completely"
    );
    let deltas = frames
        .iter()
        .filter(|f| matches!(f, ServerFrame::ItemDelta { .. }))
        .count();
    assert!(deltas >= 2, "streamed in several frames, saw {deltas}");
    let seqs: Vec<i64> = frames
        .iter()
        .filter_map(ochi_runtime::event::frame_seq)
        .collect();
    assert!(
        seqs.windows(2).all(|w| w[0] <= w[1]),
        "frame sequence is monotonic: {seqs:?}"
    );
    assert!(matches!(
        frames.last(),
        Some(ServerFrame::RunPhaseChanged {
            phase: RunPhase::Terminal {
                outcome: TerminalOutcome::Completed
            },
            ..
        })
    ));

    // Visible projection: the user's turn and exactly one assistant message tied to the run.
    eventually("run row to be terminal", || async {
        Ok(h.status(run.run_id).await? == RunStatus::Completed)
    })
    .await?;
    let messages = store.list_messages(thread.id, 50).await?;
    let shape: Vec<_> = messages
        .iter()
        .map(|m| (m.role, m.content.as_str()))
        .collect();
    assert_eq!(
        shape,
        [
            (MessageRole::User, "hello demo"),
            (MessageRole::Assistant, reply.as_str())
        ]
    );
    assert_eq!(messages[1].run_id, Some(run.run_id));
    assert_eq!(messages[1].run_status, Some(RunStatus::Completed));

    // Canonical provider history: separate rows, in order, not staged for an ordinary run.
    let canonical = store.list_canonical_messages(thread.id, None).await?;
    let roles: Vec<_> = canonical
        .iter()
        .map(|m| m.payload["role"].as_str().unwrap_or_default().to_owned())
        .collect();
    assert_eq!(roles, ["user", "assistant"]);
    assert!(
        canonical
            .iter()
            .all(|m| !m.staged && m.run_id == Some(run.run_id))
    );
    assert_eq!(
        db_count(
            &h.db,
            &format!(
                "SELECT count(*) FROM run_inputs WHERE run_id = '{}'",
                run.run_id
            )
        )
        .await?,
        0
    );

    // Thread head reconciles to the finished state.
    let head = h.store().get_thread_head(h.user.id, thread.id).await?;
    let latest = head.latest_run.ok_or("latest run")?;
    assert_eq!(
        (latest.run_id, latest.status),
        (run.run_id, RunStatus::Completed)
    );
    assert!(head.thread.active_run_id.is_none() && head.thread.queued_count == 0);
    assert!(head.thread.updated_at > before.thread.updated_at);
    assert_ne!(head.history_revision, before.history_revision);

    // A late subscriber of the finished run gets the terminal snapshot immediately.
    let late = h.engine.subscribe_run(h.user.id, run.run_id, None).await?;
    assert!(
        matches!(late.catch_up.first().map(|e| e.frame()), Some(ServerFrame::RunSnapshot { snapshot }) if snapshot.phase.is_terminal())
    );
    h.finish().await
}

#[tokio::test]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn demo_turns_on_one_thread_run_strictly_in_order() -> TestResult {
    let h = harness!(Harness::demo());
    let thread = h.thread(true).await?;
    let first = h.submit(thread.id, "first").await?;
    let second = h.submit(thread.id, "second").await?;
    assert_ne!(first.run_id, second.run_id);
    h.wait_for_status(first.run_id, RunStatus::Completed)
        .await?;
    h.wait_for_status(second.run_id, RunStatus::Completed)
        .await?;

    let messages = h.store().list_messages(thread.id, 50).await?;
    let order: Vec<_> = messages
        .iter()
        .filter(|m| m.role == MessageRole::Assistant)
        .filter_map(|m| m.run_id)
        .collect();
    assert_eq!(
        order,
        [first.run_id, second.run_id],
        "queued turns complete in submission order"
    );
    let canonical = h.store().list_canonical_messages(thread.id, None).await?;
    let runs: Vec<_> = canonical.iter().filter_map(|m| m.run_id).collect();
    assert_eq!(
        runs,
        [first.run_id, first.run_id, second.run_id, second.run_id],
        "canonical history never interleaves turns"
    );
    h.finish().await
}

#[tokio::test]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn bug_refused_turn_leaves_a_dangling_user_message() -> TestResult {
    let h = harness!(Harness::live(vec![]));
    let thread = h.thread(true).await?;
    h.store().delete_model(h.default_model.id).await?;

    expect_domain(
        h.engine
            .submit_turn(h.user.id, thread.id, &turn("anyone there?"), None)
            .await,
        ErrorCode::DefaultChatModelRequired,
    )?;
    assert_eq!(db_count(&h.db, "SELECT count(*) FROM runs").await?, 0);
    assert_eq!(
        db_count(&h.db, "SELECT count(*) FROM messages").await?,
        0,
        "a refused turn must not leave a dangling user message"
    );
    h.finish().await
}

// ═══ Account maintenance gate ═══════════════════════════════════════════════

/// A Docker "daemon" that accepts connections and hangs up immediately, so every Docker call
/// fails fast. It lives at a private temp path: the real Docker socket is never contacted.
struct DeadDocker {
    path: std::path::PathBuf,
    task: tokio::task::JoinHandle<()>,
}

impl DeadDocker {
    fn start() -> TestResult<Self> {
        let path = std::env::temp_dir().join(format!(
            "ochi-qa-{}.sock",
            &uuid::Uuid::new_v4().simple().to_string()[..12]
        ));
        let listener = tokio::net::UnixListener::bind(&path)?;
        let task = tokio::spawn(async move {
            while let Ok((stream, _)) = listener.accept().await {
                drop(stream);
            }
        });
        Ok(Self { path, task })
    }

    fn workspace(&self) -> TestResult<WorkspaceManager> {
        let config = WorkspaceConfig {
            socket: self.path.to_string_lossy().into_owned(),
            ..WorkspaceConfig::default()
        };
        Ok(WorkspaceManager::connect(config)?)
    }
}

impl Drop for DeadDocker {
    fn drop(&mut self) {
        self.task.abort();
        let _ = std::fs::remove_file(&self.path);
    }
}

#[tokio::test]
async fn gate_admits_operations_and_grants_exclusive_maintenance() -> TestResult {
    let gate = AccountGate::new();
    let user = UserId::new_v7();
    let other = UserId::new_v7();

    let first = gate.begin(user)?;
    let second = gate.begin(user)?;
    assert_eq!(gate.active_count(user), 2);
    // Maintenance needs the account to be idle apart from the caller's own request.
    expect_domain(gate.enter_maintenance(user, None), ErrorCode::AccountBusy)?;
    expect_domain(
        gate.enter_maintenance(user, Some(&first)),
        ErrorCode::AccountBusy,
    )?;
    drop(second);
    let maintenance = gate.enter_maintenance(user, Some(&first))?;
    assert!(gate.is_in_maintenance(user));
    // While it runs: no new work for that account, a second maintenance is refused, others unaffected.
    expect_domain(gate.begin(user), ErrorCode::AccountBusy)?;
    expect_domain(
        gate.enter_maintenance(user, Some(&first)),
        ErrorCode::AccountBusy,
    )?;
    let unrelated = gate.begin(other)?;
    assert!(!gate.is_in_maintenance(other));
    drop(unrelated);

    drop(maintenance);
    assert!(!gate.is_in_maintenance(user));
    drop(first);
    assert_eq!(gate.active_count(user), 0);
    let _again = gate.begin(user)?;
    Ok(())
}

#[tokio::test]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn maintenance_refuses_accounts_with_unfinished_runs_instead_of_cancelling_them() -> TestResult
{
    let db = TestDb::acquire().await?;
    let store = db.store();
    let gate = AccountGate::new();
    let docker = DeadDocker::start()?;
    let workspace = docker.workspace()?;
    let user = create_user(store, "busy").await?;
    let bystander = create_user(store, "bystander").await?;
    let thread = store
        .create_direct_thread(
            user.id,
            ochi_store::threads::CreateDirectThreadInput::default(),
        )
        .await?;
    let run = store
        .enqueue_run(plain_input(user.id, thread.id, "unfinished"))
        .await?;

    for status in [
        "queued",
        "running",
        "waiting_user",
        "waiting_resource",
        "cancelling",
    ] {
        sqlx::query(&format!(
            "UPDATE runs SET status = '{status}'::run_status WHERE id = $1"
        ))
        .bind(run.run_id.as_uuid())
        .execute(db.pool())
        .await?;
        expect_domain(
            ensure_account_idle_for_maintenance(store, None, user.id)
                .await
                .map(|_| ()),
            ErrorCode::AccountBusy,
        )?;
        expect_domain(
            delete_user_account(&gate, store, None, user.id, None).await,
            ErrorCode::AccountBusy,
        )?;
        expect_domain(
            reset_user_workspace(&gate, store, &workspace, user.id, None).await,
            ErrorCode::AccountBusy,
        )?;
        // Refusal is clean: the run keeps its state, the account stays usable, nothing is held.
        let stored: String = sqlx::query_scalar("SELECT status::text FROM runs WHERE id = $1")
            .bind(run.run_id.as_uuid())
            .fetch_one(db.pool())
            .await?;
        assert_eq!(
            stored, status,
            "maintenance must not cancel or alter unfinished work"
        );
        assert!(!gate.is_in_maintenance(user.id));
        assert_eq!(store.get_user(user.id).await?.id, user.id);
    }

    // Once the work is terminal the same call goes ahead. A Docker failure keeps the database
    // intact so cleanup can be retried; success removes only that account.
    sqlx::query(
        "UPDATE runs SET status = 'completed'::run_status, holds_thread = false WHERE id = $1",
    )
    .bind(run.run_id.as_uuid())
    .execute(db.pool())
    .await?;
    expect_domain(
        reset_user_workspace(&gate, store, &workspace, user.id, None).await,
        ErrorCode::WorkspaceDeleteFailed,
    )?;
    expect_domain(
        delete_user_account(&gate, store, Some(&workspace), user.id, None).await,
        ErrorCode::UserDeleteFailed,
    )?;
    assert_eq!(
        store.get_user(user.id).await?.id,
        user.id,
        "failed external cleanup keeps the account"
    );
    assert!(!gate.is_in_maintenance(user.id));

    delete_user_account(&gate, store, None, user.id, None).await?;
    assert!(store.get_user(user.id).await.is_err());
    assert_eq!(
        db_count(
            &db,
            &format!("SELECT count(*) FROM threads WHERE user_id = '{}'", user.id)
        )
        .await?,
        0
    );
    assert_eq!(
        store.get_user(bystander.id).await?.id,
        bystander.id,
        "other accounts are untouched"
    );
    db.teardown().await
}

#[tokio::test]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn a_live_run_blocks_account_deletion_and_finishes_normally() -> TestResult {
    let release = Gate::closed();
    let h = harness!(Harness::live(vec![Reply::gated(
        &release,
        Reply::text("Finished normally.")
    )]));
    let thread = h.thread(true).await?;
    let run = h.submit(thread.id, "keep going").await?;
    h.wait_for_chat_requests(1).await?;
    h.wait_for_status(run.run_id, RunStatus::Running).await?;

    // The executing turn holds an admission guard for its whole lifetime.
    expect_domain(
        h.engine.delete_account(h.user.id, None).await,
        ErrorCode::AccountBusy,
    )?;
    assert_eq!(
        h.status(run.run_id).await?,
        RunStatus::Running,
        "refused, not cancelled"
    );
    // New requests of that account are fine (no maintenance started), and the run completes.
    release.open();
    h.wait_for_status(run.run_id, RunStatus::Completed).await?;
    let reply = h
        .store()
        .list_messages(thread.id, 10)
        .await?
        .pop()
        .ok_or("assistant message")?;
    assert_eq!(reply.content, "Finished normally.");

    // Idle now, once the turn's own bookkeeping and its queued background job are done.
    eventually("the run and its background work to settle", || async {
        let pending = db_count(
            &h.db,
            "SELECT count(*) FROM background_jobs WHERE status IN ('queued', 'leased')",
        )
        .await?;
        Ok(pending == 0 && h.engine.accounts().active_count(h.user.id) == 0)
    })
    .await?;
    h.engine.delete_account(h.user.id, None).await?;
    assert!(h.store().get_user(h.user.id).await.is_err());
    assert_eq!(db_count(&h.db, "SELECT count(*) FROM runs").await?, 0);
    h.finish().await
}

#[tokio::test]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn maintenance_pauses_new_work_and_queue_claims_without_failing_runs() -> TestResult {
    let h = harness!(Harness::demo());
    let thread = h.thread(true).await?;
    let maintenance = h.engine.accounts().enter_maintenance(h.user.id, None)?;

    expect_domain(
        h.engine
            .submit_turn(h.user.id, thread.id, &turn("refused"), None)
            .await,
        ErrorCode::AccountBusy,
    )?;
    expect_domain(
        h.engine
            .create_thread(h.user.id, &CreateThreadRequest::default())
            .await,
        ErrorCode::AccountBusy,
    )?;
    // Work admitted before maintenance simply waits; the dispatcher sweeps every 3 seconds.
    let queued = h
        .store()
        .enqueue_run(plain_input(h.user.id, thread.id, "waiting"))
        .await?;
    tokio::time::sleep(Duration::from_millis(3_500)).await;
    assert_eq!(
        h.status(queued.run_id).await?,
        RunStatus::Queued,
        "claims are paused, the run is not failed"
    );

    drop(maintenance);
    h.wait_for_status(queued.run_id, RunStatus::Completed)
        .await?;
    h.finish().await
}

// ═══ ResourceArbiter actor ══════════════════════════════════════════════════

fn run_owner(user: UserId, n: u128) -> ResourceOwner {
    ResourceOwner::Run {
        user_id: user,
        thread_id: ThreadId::from_uuid(uuid::Uuid::from_u128(1_000 + n)),
        run_id: RunId::from_uuid(uuid::Uuid::from_u128(2_000 + n)),
    }
}

fn vnc(user: UserId, id: &str) -> ResourceOwner {
    ResourceOwner::Manual {
        user_id: user,
        control_id: id.to_owned(),
    }
}

fn request(owner: &ResourceOwner, keys: &[&ResourceKey]) -> ResourceRequest {
    ResourceRequest {
        owner: owner.clone(),
        keys: keys.iter().map(|k| (*k).clone()).collect(),
        request_id: None,
        checkpoint_duration: None,
        no_checkpoint: true,
        guard: None,
        available: None,
        on_state: None,
        cancel: CancellationToken::new(),
    }
}

/// Spawns an acquisition and returns once the arbiter has queued it (so FIFO order is exactly
/// the order of these calls), together with the pending result.
async fn queue_up(
    arbiter: &ResourceArbiter,
    mut req: ResourceRequest,
) -> TestResult<tokio::task::JoinHandle<Result<ResourceAdmission, EngineError>>> {
    let (queued_tx, mut queued_rx) = mpsc::unbounded_channel();
    req.on_state = Some(Arc::new(move |_| {
        let _ = queued_tx.send(());
    }));
    let arbiter = arbiter.clone();
    let handle = tokio::spawn(async move { arbiter.acquire(req).await });
    tokio::time::timeout(Duration::from_secs(5), queued_rx.recv())
        .await
        .map_err(|_| "the request never reached the arbiter queue")?;
    Ok(handle)
}

fn granted(result: Result<ResourceAdmission, EngineError>) -> TestResult<(Vec<ResourceKey>, bool)> {
    match result? {
        ResourceAdmission::Granted { acquired, fresh } => Ok((acquired, fresh)),
        ResourceAdmission::Parked(cp) => Err(format!("unexpectedly parked: {cp:?}").into()),
    }
}

#[tokio::test(start_paused = true)]
async fn arbiter_grants_in_strict_fifo_across_runs_and_manual_desktop_control() -> TestResult {
    let arbiter = ResourceArbiter::spawn();
    let user = UserId::new_v7();
    let desktop = desktop_resource_key(&ComputerId::from_raw("main-computer"));
    let (first, manual, third) = (run_owner(user, 1), vnc(user, "vnc-1"), run_owner(user, 3));

    granted(arbiter.acquire(request(&first, &[&desktop])).await)?;
    assert_eq!(arbiter.owner_of(&desktop).await?, Some(first.clone()));
    let waiting_manual = queue_up(&arbiter, request(&manual, &[&desktop])).await?;
    let waiting_third = queue_up(&arbiter, request(&third, &[&desktop])).await?;

    // The human with the VNC viewer queued before the third run, so they go first.
    assert_eq!(
        arbiter
            .release_run(RunId::from_uuid(uuid::Uuid::from_u128(2_001)))
            .await?,
        std::slice::from_ref(&desktop)
    );
    let (acquired, fresh) = granted(waiting_manual.await?)?;
    assert_eq!((acquired, fresh), (vec![desktop.clone()], true));
    assert_eq!(arbiter.owner_of(&desktop).await?, Some(manual.clone()));
    assert!(
        !waiting_third.is_finished(),
        "the later run keeps waiting behind manual control"
    );

    assert_eq!(
        arbiter.release_owner(manual).await?,
        std::slice::from_ref(&desktop)
    );
    granted(waiting_third.await?)?;
    assert_eq!(arbiter.owner_of(&desktop).await?, Some(third));
    Ok(())
}

#[tokio::test(start_paused = true)]
async fn arbiter_claims_every_requested_key_atomically_or_none() -> TestResult {
    let arbiter = ResourceArbiter::spawn();
    let user = UserId::new_v7();
    let desktop = desktop_resource_key(&ComputerId::from_raw("c1"));
    let project = project_resource_key(ProjectId::new_v7());
    let (holder, both, desktop_only) = (run_owner(user, 1), run_owner(user, 2), run_owner(user, 3));

    granted(arbiter.acquire(request(&holder, &[&project])).await)?;
    let wants_both = queue_up(&arbiter, request(&both, &[&desktop, &project])).await?;
    // The free desktop is not partially taken by the run that still waits for the project...
    assert_eq!(arbiter.owner_of(&desktop).await?, None);
    // ...and FIFO means a later desktop-only request cannot jump ahead of the earlier overlapping one.
    let later = queue_up(&arbiter, request(&desktop_only, &[&desktop])).await?;
    assert!(!later.is_finished());

    arbiter.release_owner(holder).await?;
    let (acquired, _) = granted(wants_both.await?)?;
    assert_eq!(
        HashSet::<ResourceKey>::from_iter(acquired),
        HashSet::from([desktop.clone(), project.clone()])
    );
    assert_eq!(arbiter.owner_of(&project).await?, Some(both.clone()));
    arbiter.release_owner(both).await?;
    granted(later.await?)?;
    Ok(())
}

#[tokio::test(start_paused = true)]
async fn arbiter_keeps_a_continuous_gui_lease_across_consecutive_calls() -> TestResult {
    let arbiter = ResourceArbiter::spawn();
    let user = UserId::new_v7();
    let desktop = desktop_resource_key(&ComputerId::from_raw("gui"));
    let (agent, rival) = (run_owner(user, 1), run_owner(user, 2));

    let (acquired, fresh) = granted(arbiter.acquire(request(&agent, &[&desktop])).await)?;
    assert_eq!(
        (acquired.len(), fresh),
        (1, true),
        "the first call acquires and reports a fresh observation"
    );
    let waiting = queue_up(&arbiter, request(&rival, &[&desktop])).await?;

    // Follow-up actions of the owner continue the segment: no re-queueing behind the rival,
    // nothing newly acquired, so no forced re-observation.
    for _ in 0..3 {
        let (acquired, fresh) = granted(arbiter.acquire(request(&agent, &[&desktop])).await)?;
        assert_eq!((acquired.len(), fresh), (0, false));
        assert_eq!(arbiter.owner_of(&desktop).await?, Some(agent.clone()));
        assert!(!waiting.is_finished());
    }
    arbiter
        .release_run(RunId::from_uuid(uuid::Uuid::from_u128(2_001)))
        .await?;
    let (acquired, fresh) = granted(waiting.await?)?;
    assert_eq!((acquired.len(), fresh), (1, true));
    Ok(())
}

#[tokio::test(start_paused = true)]
async fn arbiter_releases_the_old_segment_before_queueing_an_expanded_set() -> TestResult {
    let arbiter = ResourceArbiter::spawn();
    let user = UserId::new_v7();
    let desktop = desktop_resource_key(&ComputerId::from_raw("c1"));
    let project = project_resource_key(ProjectId::new_v7());
    let (grower, neighbour, project_holder) =
        (run_owner(user, 1), run_owner(user, 2), run_owner(user, 3));

    granted(arbiter.acquire(request(&grower, &[&desktop])).await)?;
    granted(arbiter.acquire(request(&project_holder, &[&project])).await)?;
    let neighbour_wait = queue_up(&arbiter, request(&neighbour, &[&desktop])).await?;

    // The grower now also needs the project. It must not sit on the desktop while it waits:
    // registering the expanded set frees the desktop for the neighbour first.
    let expanded = queue_up(&arbiter, request(&grower, &[&desktop, &project])).await?;
    granted(neighbour_wait.await?)?;
    assert_eq!(arbiter.owner_of(&desktop).await?, Some(neighbour.clone()));
    assert_ne!(
        arbiter.owner_of(&desktop).await?,
        Some(grower.clone()),
        "never holds one resource while waiting for another"
    );

    arbiter.release_owner(neighbour).await?;
    assert!(
        !expanded.is_finished(),
        "still waits for the project holder"
    );
    arbiter.release_owner(project_holder).await?;
    let (acquired, _) = granted(expanded.await?)?;
    assert_eq!(
        HashSet::<ResourceKey>::from_iter(acquired),
        HashSet::from([desktop, project])
    );
    Ok(())
}

#[tokio::test(start_paused = true)]
async fn arbiter_parks_foreground_waits_without_losing_their_queue_position() -> TestResult {
    assert_eq!(
        (0..6)
            .map(|n| checkpoint_duration(n).as_secs())
            .collect::<Vec<_>>(),
        [120, 240, 480, 900, 900, 900],
        "2m -> 4m -> 8m -> 15m cap"
    );
    let arbiter = ResourceArbiter::spawn();
    let user = UserId::new_v7();
    let desktop = desktop_resource_key(&ComputerId::from_raw("busy"));
    let (holder, early, late) = (run_owner(user, 1), run_owner(user, 2), run_owner(user, 3));
    granted(arbiter.acquire(request(&holder, &[&desktop])).await)?;

    // `early` is first in line but its foreground wait reaches a checkpoint and parks.
    let mut early_req = request(&early, &[&desktop]);
    early_req.no_checkpoint = false;
    early_req.checkpoint_duration = Some(Duration::from_secs(5));
    let parked = match arbiter.acquire(early_req).await? {
        ResourceAdmission::Parked(cp) => cp,
        other @ ResourceAdmission::Granted { .. } => {
            return Err(format!("expected a parked wait, got {other:?}").into());
        }
    };
    assert_eq!(
        (
            parked.status,
            parked.resource.as_str(),
            parked.checkpoint_count
        ),
        (QueueStatus::Paused, "desktop", 1)
    );
    assert!(!parked.executed);
    let early_sequence = parked.sequence;

    // A later request queues behind it; while parked, `early` holds nothing.
    let late_wait = queue_up(&arbiter, request(&late, &[&desktop])).await?;
    assert_eq!(arbiter.owner_of(&desktop).await?, Some(holder.clone()));
    // Asking again without continuing is idempotent and reports the same ticket.
    let again = arbiter
        .acquire({
            let mut req = request(&early, &[&desktop]);
            req.no_checkpoint = false;
            req
        })
        .await?;
    assert!(matches!(&again, ResourceAdmission::Parked(cp) if cp.request_id == parked.request_id));

    // Continuing the parked wait restores its original place: it beats the later request even
    // though that one registered while it was parked.
    let mut resume = request(&early, &[&desktop]);
    resume.request_id = Some(parked.request_id.clone());
    let early_wait = queue_up(&arbiter, resume).await?;
    assert_eq!(
        arbiter
            .request_keys(early.clone(), &parked.request_id)
            .await?,
        std::slice::from_ref(&desktop)
    );
    arbiter.release_owner(holder).await?;
    granted(early_wait.await?)?;
    assert_eq!(arbiter.owner_of(&desktop).await?, Some(early.clone()));
    assert!(
        !late_wait.is_finished(),
        "FIFO sequence {early_sequence} outranks the later request"
    );
    arbiter.release_owner(early).await?;
    granted(late_wait.await?)?;
    Ok(())
}

#[tokio::test(start_paused = true)]
async fn arbiter_waits_for_live_job_occupancy_at_the_head_and_honours_cancellation() -> TestResult {
    let arbiter = ResourceArbiter::spawn();
    let user = UserId::new_v7();
    let desktop = desktop_resource_key(&ComputerId::from_raw("jobs"));
    let (head, behind) = (run_owner(user, 1), run_owner(user, 2));

    // The head of the queue only gets the desktop once no Job still occupies it.
    let probes = Arc::new(AtomicUsize::new(0));
    let mut head_req = request(&head, &[&desktop]);
    let seen = Arc::clone(&probes);
    head_req.available = Some(Arc::new(move || {
        let seen = Arc::clone(&seen);
        Box::pin(async move { Ok(seen.fetch_add(1, Ordering::SeqCst) >= 3) })
    }));
    let head_wait = queue_up(&arbiter, head_req).await?;
    let behind_wait = queue_up(&arbiter, request(&behind, &[&desktop])).await?;
    granted(head_wait.await?)?;
    assert!(
        probes.load(Ordering::SeqCst) >= 4,
        "polled until the Job finished"
    );
    assert_eq!(arbiter.owner_of(&desktop).await?, Some(head.clone()));
    assert!(!behind_wait.is_finished());

    // Cancelling a waiter removes its ticket without disturbing the holder or the queue.
    let cancelled = queue_up_cancellable(&arbiter, &run_owner(user, 3), &desktop).await?;
    cancelled.0.cancel();
    assert!(matches!(cancelled.1.await?, Err(EngineError::Cancelled)));
    arbiter.release_owner(head).await?;
    granted(behind_wait.await?)?;

    // A guard that starts failing (e.g. Computer permission revoked) ends the wait with its error.
    let revoked = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let mut guarded = request(&run_owner(user, 4), &[&desktop]);
    let flag = Arc::clone(&revoked);
    guarded.guard = Some(Arc::new(move || {
        if flag.load(Ordering::SeqCst) {
            Err(EngineError::domain(
                ErrorCode::ComputerPermissionRequired,
                "revoked",
            ))
        } else {
            Ok(())
        }
    }));
    let guarded_wait = queue_up(&arbiter, guarded).await?;
    revoked.store(true, Ordering::SeqCst);
    arbiter.wake().await;
    expect_domain(guarded_wait.await?, ErrorCode::ComputerPermissionRequired)?;
    Ok(())
}

async fn queue_up_cancellable(
    arbiter: &ResourceArbiter,
    owner: &ResourceOwner,
    key: &ResourceKey,
) -> TestResult<(
    CancellationToken,
    tokio::task::JoinHandle<Result<ResourceAdmission, EngineError>>,
)> {
    let mut req = request(owner, &[key]);
    let token = req.cancel.clone();
    let (queued_tx, mut queued_rx) = mpsc::unbounded_channel();
    req.on_state = Some(Arc::new(move |_| {
        let _ = queued_tx.send(());
    }));
    let arbiter = arbiter.clone();
    let handle = tokio::spawn(async move { arbiter.acquire(req).await });
    tokio::time::timeout(Duration::from_secs(5), queued_rx.recv())
        .await
        .map_err(|_| "the request never reached the arbiter queue")?;
    Ok((token, handle))
}

// ═══ Live provider: tools, steering ═════════════════════════════════════════

#[tokio::test]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn live_resource_queue_samples_follow_fifo_and_stop_with_the_run() -> TestResult {
    let h = harness!(Harness::live(vec![
        Reply::Tools(vec![call(
            "first-observation",
            "computer_observe",
            &json!({})
        )]),
        Reply::Tools(vec![call(
            "second-observation",
            "computer_observe",
            &json!({})
        )]),
    ]));
    let main = h.store().ensure_main_assistant(h.user.id).await?;
    let desktop = desktop_resource_key(&main.computer_id);
    let arbiter = h.engine.arbiter();
    let holder = vnc(h.user.id, "fixture-holder");
    granted(arbiter.acquire(request(&holder, &[&desktop])).await)?;

    let mut competing = Vec::new();
    for (index, ahead) in [0, 1].into_iter().enumerate() {
        let thread = h.thread(false).await?;
        h.engine
            .patch_thread(
                h.user.id,
                thread.id,
                &PatchThreadRequest {
                    computer_enabled: Some(true),
                    ..Default::default()
                },
            )
            .await?;
        let run = h
            .submit(thread.id, &format!("Competing run {index}"))
            .await?;
        let subscription = h.engine.subscribe_run(h.user.id, run.run_id, None).await?;
        let expected_id = if index == 0 {
            "first-observation"
        } else {
            "second-observation"
        };
        eventually("run publishes its arbiter position", || async {
            let snapshot = subscription.handle.snapshot();
            assert!(
                !snapshot.phase.is_terminal(),
                "run ended before entering the resource queue"
            );
            Ok(snapshot.phase
                == RunPhase::WaitingResource {
                    resource: "desktop".to_owned(),
                }
                && queue_position(&snapshot, expected_id) == Some(ahead))
        })
        .await?;
        competing.push((run.run_id, subscription));
    }
    let (first, _) = &competing[0];
    let (second, subscription) = &competing[1];
    h.engine
        .cancel_run(h.user.id, *first, CancelActor::User)
        .await?;
    h.wait_for_status(*first, RunStatus::Cancelled).await?;
    eventually("the second run advances when the first stops", || async {
        Ok(queue_position(&subscription.handle.snapshot(), "second-observation") == Some(0))
    })
    .await?;
    assert_eq!(arbiter.owner_of(&desktop).await?, Some(holder.clone()));
    h.engine
        .cancel_run(h.user.id, *second, CancelActor::User)
        .await?;
    h.wait_for_status(*second, RunStatus::Cancelled).await?;
    arbiter.release_owner(holder).await?;
    h.finish().await
}

fn queue_position(snapshot: &RunSnapshotDto, call_id: &str) -> Option<u64> {
    let output = snapshot.items.iter().find_map(|item| match &item.body {
        ItemBody::Tool {
            status: Running,
            output: Some(output),
            ..
        } if item.source_id == call_id => Some(output),
        _ => None,
    })?;
    let sample = serde_json::from_str::<Value>(output).ok()?;
    assert_eq!(sample["status"], "waiting");
    assert_eq!(sample["resource"], "desktop");
    assert_eq!(sample["executed"], false);
    assert!(sample["active_wait_ms"].as_u64().is_some());
    assert!(sample["observed_at"].as_str().is_some());
    sample["waiting_ahead"].as_u64()
}

/// The assistant message of a captured request and the messages that follow it.
fn after_last_assistant(request: &Value) -> Vec<Value> {
    let messages = request["messages"].as_array().cloned().unwrap_or_default();
    let split = messages
        .iter()
        .rposition(|m| m["role"] == "assistant")
        .map_or(0, |i| i + 1);
    messages[split..].to_vec()
}

#[tokio::test]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn multi_round_run_batches_read_only_tools_around_barriers_and_applies_steering() -> TestResult
{
    let first_round = Gate::closed();
    let task = json!({
        "objective": "Plan trip",
        "constraints": [{ "rule": "stay under 500", "source_excerpt": "under 500" }],
        "remaining_work": ["pick dates"],
        "acceptance_checks": ["itinerary exists"],
        "new_task": true,
        "completed": false
    });
    let h = harness!(Harness::live(vec![
        Reply::gated(
            &first_round,
            Reply::Tools(vec![
                call("call-a", "memory_search", &json!({ "query": "alpha" })),
                call("call-b", "memory_search", &json!({ "query": "beta" })),
                call("call-t", "task_update", &task),
                call("call-c", "memory_search", &json!({ "query": "gamma" })),
            ]),
        ),
        Reply::text("Itinerary drafted."),
    ]));
    let store = h.store();
    store
        .save_memory(
            h.user.id,
            ochi_store::memories::SaveMemoryInput {
                scope: ochi_protocol::domain::MemoryScope::Account,
                project_id: None,
                assistant_id: None,
                content: "alpha team prefers window seats",
                admission: ochi_protocol::domain::AdmissionKind::Curated,
                kind: ochi_protocol::domain::MemoryKind::Fact,
                source: ochi_protocol::domain::MemorySource::User,
                source_thread_id: None,
                source_run_id: None,
                source_excerpt: "",
                observed_at: None,
                expires_at: None,
            },
        )
        .await?;
    let thread = h.thread(true).await?;
    let run = h.submit(thread.id, "Plan the trip under 500").await?;
    h.wait_for_chat_requests(1).await?;
    let stream = h.engine.subscribe_run(h.user.id, run.run_id, None).await?;

    // A steering instruction arrives while the first model call is still in flight.
    let steer = CreateInstructionRequest {
        client_key: "steer-key-0001".to_owned(),
        content: "Prefer morning flights.".to_owned(),
    };
    let accepted = h
        .engine
        .submit_instruction(h.user.id, run.run_id, &steer)
        .await?;
    assert_eq!(
        accepted.canonical_seq, None,
        "accepted, not yet part of the conversation"
    );
    assert_eq!(
        h.engine
            .submit_instruction(h.user.id, run.run_id, &steer)
            .await?
            .id,
        accepted.id,
        "idempotent per key"
    );
    let changed = CreateInstructionRequest {
        content: "Prefer night flights.".to_owned(),
        ..steer.clone()
    };
    expect_domain(
        h.engine
            .submit_instruction(h.user.id, run.run_id, &changed)
            .await,
        ErrorCode::InstructionConflict,
    )?;
    let short_key = CreateInstructionRequest {
        client_key: "short".to_owned(),
        ..steer.clone()
    };
    expect_domain(
        h.engine
            .submit_instruction(h.user.id, run.run_id, &short_key)
            .await,
        ErrorCode::InstructionInvalid,
    )?;
    let pending = h
        .store()
        .list_run_instructions(h.user.id, run.run_id)
        .await?;
    assert_eq!(pending.len(), 1);
    assert_eq!(
        pending[0].status,
        ochi_store::bots_collab::InstructionStatus::Pending
    );

    first_round.open();
    let frames = collect_until_terminal(stream).await?;
    h.wait_for_status(run.run_id, RunStatus::Completed).await?;

    // Contiguous read-only calls overlap; the barrier waits for them and blocks what follows.
    let id = |s: &str| s.to_owned();
    assert_eq!(
        tool_transitions(&frames),
        [
            (id("call-a"), Running),
            (id("call-b"), Running),
            (id("call-a"), Completed),
            (id("call-b"), Completed),
            (id("call-t"), Running),
            (id("call-t"), Completed),
            (id("call-c"), Running),
            (id("call-c"), Completed),
        ]
    );

    // Tool results reached the model in call order, followed by the steering instruction, and
    // the second model call saw the new TaskState and the memory context.
    let requests = h.mock()?.chat_requests();
    assert_eq!(requests.len(), 2);
    assert!(
        !transcript(&requests[0]).contains("morning flights"),
        "steering was not part of round one"
    );
    let tail = after_last_assistant(&requests[1]);
    let tool_ids: Vec<_> = tail
        .iter()
        .take(4)
        .map(|m| m["tool_call_id"].as_str().unwrap_or_default().to_owned())
        .collect();
    assert_eq!(tool_ids, ["call-a", "call-b", "call-t", "call-c"]);
    assert!(tail[..4].iter().all(|m| m["role"] == "tool"));
    assert_eq!(
        (tail[4]["role"].as_str(), tail[4]["content"].as_str()),
        (Some("user"), Some("Prefer morning flights."))
    );
    assert!(
        transcript(&requests[1]).contains("Active TaskState")
            && transcript(&requests[1]).contains("Plan trip")
    );
    assert!(!transcript(&requests[0]).contains("Active TaskState"));
    for request in &requests {
        assert!(
            transcript(request).contains("window seats"),
            "memory context is part of every round"
        );
    }

    // Everything is persisted: instruction applied exactly once, process items, usage, task state.
    let applied = h
        .store()
        .list_run_instructions(h.user.id, run.run_id)
        .await?;
    assert_eq!(
        applied[0].status,
        ochi_store::bots_collab::InstructionStatus::Applied
    );
    let seq = applied[0]
        .instruction
        .canonical_seq
        .ok_or("canonical seq")?;
    let canonical = h.store().list_canonical_messages(thread.id, None).await?;
    let steering_rows: Vec<_> = canonical
        .iter()
        .filter(|m| {
            m.payload["provenance"] == "steering_instruction"
                && m.payload["parts"][0]["text"] == "Prefer morning flights."
        })
        .collect();
    assert_eq!((steering_rows.len(), steering_rows[0].seq), (1, seq));
    let finished = h.store().get_run(run.run_id).await?;
    assert_eq!(
        finished.usage.total_tokens,
        Some(30),
        "usage accumulates across rounds"
    );
    let outputs: Vec<_> = finished
        .items
        .iter()
        .filter_map(|item| match &item.body {
            ItemBody::Tool { output, .. } => {
                Some((item.source_id.clone(), output.clone().unwrap_or_default()))
            }
            _ => None,
        })
        .collect();
    assert!(
        outputs
            .iter()
            .any(|(id, out)| id == "call-a" && out.contains("window seats"))
    );
    assert!(
        outputs
            .iter()
            .any(|(id, out)| id == "call-b" && out.contains("\"items\":[]"))
    );
    assert_eq!(
        db_count(&h.db, &format!("SELECT count(*) FROM threads WHERE id = '{}' AND task_state->>'objective' = 'Plan trip' AND task_revision = 1", thread.id)).await?,
        1
    );
    let messages = h.store().list_messages(thread.id, 10).await?;
    let reply = messages.last().ok_or("assistant message")?;
    assert_eq!(
        (reply.content.as_str(), reply.step_count, reply.has_process),
        ("Itinerary drafted.", 4, true)
    );
    h.finish().await
}

// ═══ Shared round budget: tool-free final answer & research reservation ══════

/// Lowers the app-wide tool-round budget before the next run is claimed.
async fn set_max_tool_rounds(h: &Harness, rounds: i32) -> TestResult {
    let mut settings = h.store().get_app_settings().await?;
    settings.max_tool_rounds = rounds;
    h.engine.update_app_settings(&settings).await?;
    Ok(())
}

#[tokio::test]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn an_exhausted_round_budget_answers_tool_free_from_the_final_round_only() -> TestResult {
    let h = harness!(Harness::live(vec![
        Reply::Tools(vec![call(
            "call-1",
            "task_update",
            &json!({ "objective": "Ship it" })
        )]),
        Reply::text("Shipped so far."),
        Reply::Tools(vec![call(
            "call-2",
            "task_update",
            &json!({ "objective": "Ship it" })
        )]),
        Reply::Tools(vec![call(
            "call-3",
            "task_update",
            &json!({ "objective": "Ship it" })
        )]),
    ]));
    // One tool round plus the answer round the loop always keeps in reserve.
    set_max_tool_rounds(&h, 1).await?;
    let thread = h.thread(false).await?;
    let run = h.submit(thread.id, "ship it").await?.run_id;
    h.wait_for_status(run, RunStatus::Completed).await?;

    let requests = h.mock()?.chat_requests();
    assert_eq!(
        requests.len(),
        2,
        "no round beyond the budget was requested"
    );
    assert!(
        tool_names(&requests[0]).contains(&"task_update".to_owned()),
        "the budgeted tool round still offers tools"
    );
    assert!(
        tool_names(&requests[1]).is_empty(),
        "the last budgeted round offers no tools at all"
    );
    let final_round = transcript(&requests[1]);
    assert!(
        final_round.contains("Tools are no longer available"),
        "{final_round}"
    );
    assert!(
        final_round.contains("Ship it"),
        "tool results still reach the closing round"
    );
    let reply = h
        .store()
        .list_messages(thread.id, 10)
        .await?
        .pop()
        .ok_or("assistant message")?;
    assert_eq!(
        (reply.content.as_str(), reply.step_count),
        ("Shipped so far.", 1),
        "only the closing round's text becomes the visible answer"
    );

    // A model that keeps asking for tools after the budget is gone fails the run visibly.
    let refused = h.submit(thread.id, "ship it again").await?.run_id;
    h.wait_for_status(refused, RunStatus::Failed).await?;
    let failed = h.store().get_run(refused).await?;
    let RunPhase::Terminal {
        outcome: TerminalOutcome::Failed { code, .. },
    } = failed.phase
    else {
        return Err("expected a failed run".into());
    };
    assert_eq!(code, ErrorCode::RunFailed);
    h.finish().await
}

#[tokio::test]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn a_research_child_spends_shared_rounds_but_keeps_the_parents_answer_round() -> TestResult {
    let h = harness!(Harness::live(vec![
        Reply::Tools(vec![call(
            "call-r",
            "research",
            &json!({ "question": "What is X?" })
        )]),
        // The isolated child may use tools while more than one shared round remains.
        Reply::Tools(vec![call(
            "research-call",
            "read_file",
            &json!({ "path": "secret" })
        )]),
        Reply::text("X is 42."),
        Reply::text("X is 42, researched."),
    ]));
    set_max_tool_rounds(&h, 3).await?;
    let thread = h.thread(false).await?;
    let run = h.submit(thread.id, "tell me about X").await?.run_id;
    h.wait_for_status(run, RunStatus::Completed).await?;

    let requests = h.mock()?.chat_requests();
    assert_eq!(
        requests.len(),
        4,
        "one parent tool round, two research rounds, the parent answer round"
    );
    assert_eq!(
        tool_names(&requests[1]),
        ["web_search"],
        "the child only ever sees its own tool"
    );
    assert!(
        tool_names(&requests[2]).is_empty(),
        "the last shared round is reserved for the parent's answer"
    );
    let child = transcript(&requests[2]);
    assert!(
        child.contains("Tool is unavailable in isolated research."),
        "{child}"
    );
    assert!(
        !child.contains("tell me about X"),
        "research never sees the parent conversation"
    );
    assert!(
        tool_names(&requests[3]).is_empty() && transcript(&requests[3]).contains("X is 42."),
        "the synthesis is what the closing round builds on"
    );

    // The child leaves no trace of its own rounds in the parent's canonical history.
    let canonical = h.store().list_canonical_messages(thread.id, None).await?;
    let roles: Vec<_> = canonical
        .iter()
        .map(|m| m.payload["role"].as_str().unwrap_or_default().to_owned())
        .collect();
    assert_eq!(roles, ["user", "assistant", "tool", "assistant"]);
    assert!(
        !canonical
            .iter()
            .any(|m| m.payload.to_string().contains("isolated research sub-task")),
        "the child's conversation stays private"
    );
    let finished = h.store().get_run(run).await?;
    let research_output = finished
        .items
        .iter()
        .find_map(|item| match &item.body {
            ItemBody::Tool { output, .. } if item.source_id == "call-r" => output.clone(),
            _ => None,
        })
        .ok_or("research tool output")?;
    assert!(research_output.contains("X is 42."), "{research_output}");
    let reply = h
        .store()
        .list_messages(thread.id, 10)
        .await?
        .pop()
        .ok_or("assistant message")?;
    assert_eq!(
        (reply.content.as_str(), reply.step_count),
        ("X is 42, researched.", 1)
    );
    h.finish().await
}

#[tokio::test]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn an_unknown_or_malformed_tool_call_fails_visibly_without_stopping_the_run() -> TestResult {
    let h = harness!(Harness::live(vec![
        Reply::Tools(vec![
            call("call-1", "format_disk", &json!({})),
            call_raw("call-2", "memory_search", "{\"query\": "),
        ]),
        Reply::text("Recovered."),
    ]));
    let thread = h.thread(true).await?;
    let run = h.submit(thread.id, "do something odd").await?;
    h.wait_for_status(run.run_id, RunStatus::Completed).await?;

    let finished = h.store().get_run(run.run_id).await?;
    let outcomes: Vec<_> = finished
        .items
        .iter()
        .filter_map(|item| match &item.body {
            ItemBody::Tool {
                name,
                status,
                output,
                ..
            } => Some((name.clone(), *status, output.clone().unwrap_or_default())),
            _ => None,
        })
        .collect();
    assert_eq!(outcomes.len(), 2);
    assert!(
        outcomes[0]
            .2
            .contains("not present in the currently allowed catalog"),
        "{outcomes:?}"
    );
    assert!(
        outcomes[1].2.contains("invalid tool JSON arguments"),
        "{outcomes:?}"
    );
    assert!(
        outcomes
            .iter()
            .all(|(_, status, _)| *status == ochi_protocol::domain::ToolStepStatus::Failed)
    );
    let requests = h.mock()?.chat_requests();
    assert!(
        roles_and_text(&requests[1])
            .iter()
            .any(|(role, text)| role == "tool" && text.contains("not present"))
    );
    h.finish().await
}

// ═══ Bots: model governance, durable parking, resume, expiry ════════════════

struct BotRig {
    h: Harness,
    thread: ThreadId,
    bot_model: ModelId,
}

impl BotRig {
    async fn finish(self) -> TestResult {
        self.h.finish().await
    }
}

async fn bot_rig(script: Vec<Reply>) -> TestResult<BotRig> {
    let h = Harness::live(script).await?;
    let provider = h.store().list_providers().await?.pop().ok_or("provider")?;
    let bot_model = seed_model(
        h.store(),
        &provider.provider,
        "bot-model",
        ModelKind::Chat,
        false,
    )
    .await?;
    let mut settings = h.store().get_app_settings().await?;
    settings.bot_model_id = Some(bot_model.id);
    h.engine.update_app_settings(&settings).await?;
    let bot = h
        .engine
        .save_bot(
            h.user.id,
            None,
            &SaveBotRequest {
                name: "Concierge".to_owned(),
                description: "Books things".to_owned(),
                instructions: "Be helpful.".to_owned(),
                avatar: String::new(),
                expected_version: None,
            },
        )
        .await?;
    let thread = bot.direct_thread_id.ok_or("bot thread")?;
    Ok(BotRig {
        h,
        thread,
        bot_model: bot_model.id,
    })
}

fn ask_colour() -> Reply {
    Reply::Tools(vec![call(
        "call-1",
        "request_user_input",
        &json!({ "question": "Which colour?", "options": ["red", "blue"] }),
    )])
}

#[tokio::test]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn bot_threads_reject_client_model_overrides_and_use_the_administrator_model() -> TestResult {
    let rig = bot_rig(vec![Reply::text("Hello from the bot.")]).await?;
    let h = &rig.h;
    let store = h.store();

    // The client may not pick a model or reasoning effort for a Bot; nothing is stored.
    for override_request in [
        CreateRunRequest {
            model_id: Some(h.default_model.id),
            ..turn("hi")
        },
        CreateRunRequest {
            effort: Some("high".to_owned()),
            ..turn("hi")
        },
    ] {
        expect_domain(
            h.engine
                .submit_turn(h.user.id, rig.thread, &override_request, None)
                .await,
            ErrorCode::BotModelManaged,
        )?;
    }
    expect_domain(
        h.engine
            .patch_thread(
                h.user.id,
                rig.thread,
                &PatchThreadRequest {
                    model_id: Some(Some(h.default_model.id)),
                    ..Default::default()
                },
            )
            .await,
        ErrorCode::BotModelManaged,
    )?;
    assert_eq!(db_count(&h.db, "SELECT count(*) FROM runs").await?, 0);
    assert_eq!(db_count(&h.db, "SELECT count(*) FROM messages").await?, 0);
    assert_eq!(
        h.mock()?.chat_requests().len(),
        0,
        "the provider was never called"
    );

    // A plain turn runs on the model the administrator chose, recorded on the run.
    let run = h.submit(rig.thread, "hi").await?;
    h.wait_for_status(run.run_id, RunStatus::Completed).await?;
    assert_eq!(
        store.get_run(run.run_id).await?.model_id,
        Some(rig.bot_model)
    );
    let requests = h.mock()?.chat_requests();
    assert_eq!(
        requests[0]["model"], "bot-model",
        "never the ordinary default model"
    );
    // Bots get their own tool surface: peer messaging and their private memory, no Computer prompt.
    let tools = tool_names(&requests[0]);
    assert!(
        tools.contains(&"bot_message".to_owned()) && tools.contains(&"memory_search".to_owned())
    );
    assert!(!tools.contains(&"request_computer_permission".to_owned()));
    assert!(transcript(&requests[0]).contains("You are this Bot"));
    rig.finish().await
}

async fn park_one_question(
    rig: &BotRig,
    message: &str,
) -> TestResult<(RunId, ochi_protocol::domain::WaitingPrompt)> {
    let h = &rig.h;
    let run = h.submit(rig.thread, message).await?;
    h.wait_for_status(run.run_id, RunStatus::WaitingUser)
        .await?;
    let RunPhase::WaitingUser { prompt } = h.store().get_run(run.run_id).await?.phase else {
        return Err("run is not waiting".into());
    };
    Ok((run.run_id, prompt))
}

#[tokio::test]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn bot_run_parks_durably_and_the_answer_requeues_the_same_run() -> TestResult {
    let rig = bot_rig(vec![ask_colour(), Reply::text("You chose blue.")]).await?;
    let h = &rig.h;
    let store = h.store();
    let (run, prompt) = park_one_question(&rig, "pick a colour").await?;

    // Parked: the question is durable, the chat slot is free and the history is still private.
    assert_eq!(
        (prompt.kind, prompt.question.as_str()),
        (WaitKind::Question, "Which colour?")
    );
    assert_eq!(prompt.options, ["red", "blue"]);
    let expires = prompt.expires_at.ok_or("expiry")?;
    let remaining = expires - Utc::now();
    assert!(
        remaining > chrono::Duration::hours(23) && remaining <= chrono::Duration::hours(24),
        "human-originated Bot waits last 24h, got {remaining}"
    );
    assert!(!store.get_run(run).await?.holds_thread);
    let thread = store.get_thread(h.user.id, rig.thread).await?;
    assert!(
        thread.active_run_id.is_none(),
        "a parked Bot run does not block its chat"
    );
    let checkpoint: Value = sqlx::query_scalar("SELECT checkpoint FROM runs WHERE id = $1")
        .bind(run.as_uuid())
        .fetch_one(h.db.pool())
        .await?;
    assert_eq!(
        (
            checkpoint["round_id"].as_str(),
            checkpoint["call_id"].as_str()
        ),
        (Some("r1"), Some("call-1"))
    );
    assert_eq!(
        checkpoint["assistant_version"], 1,
        "approval is bound to the Bot version"
    );
    assert_eq!(
        db_count(
            &h.db,
            &format!("SELECT count(*) FROM canonical_messages WHERE run_id = '{run}' AND staged")
        )
        .await?,
        2,
        "user turn and the assistant tool call are staged"
    );
    assert!(
        store
            .list_canonical_messages(rig.thread, None)
            .await?
            .is_empty(),
        "staged history is invisible"
    );
    let live = h.engine.subscribe_run(h.user.id, run, None).await?;
    assert!(
        matches!(live.catch_up.first().map(|e| e.frame()), Some(ServerFrame::RunSnapshot { snapshot }) if matches!(snapshot.phase, RunPhase::WaitingUser { .. }))
    );

    // Only the exact open checkpoint can be answered, and only once.
    let wrong = RespondToRunRequest::Question {
        checkpoint_id: ochi_protocol::ids::CheckpointId::new_v7(),
        answer: "blue".to_owned(),
    };
    expect_domain(
        h.engine.respond_to_run(h.user.id, run, &wrong).await,
        ErrorCode::RunNotWaiting,
    )?;
    let answer = RespondToRunRequest::Question {
        checkpoint_id: prompt.checkpoint_id,
        answer: "blue".to_owned(),
    };
    let queued = h.engine.respond_to_run(h.user.id, run, &answer).await?;
    assert_eq!(
        (queued.run_id, queued.phase),
        (run, RunPhase::Queued),
        "the answer re-queues the very same run"
    );
    assert_eq!(queued.decisions.len(), 1);
    assert_eq!(
        (
            queued.decisions[0].outcome,
            queued.decisions[0].answer.as_deref()
        ),
        (DecisionOutcome::Answered, Some("blue"))
    );
    h.wait_for_status(run, RunStatus::Completed).await?;
    expect_domain(
        h.engine.respond_to_run(h.user.id, run, &answer).await,
        ErrorCode::RunNotWaiting,
    )?;

    // One run, one user turn, one published segment, one visible reply.
    assert_eq!(db_count(&h.db, "SELECT count(*) FROM runs").await?, 1);
    let requests = h.mock()?.chat_requests();
    assert_eq!(requests.len(), 2);
    let second = roles_and_text(&requests[1]);
    assert_eq!(
        second
            .iter()
            .filter(|(role, text)| role == "user" && text == "pick a colour")
            .count(),
        1
    );
    let canonical = store.list_canonical_messages(rig.thread, None).await?;
    assert!(
        canonical
            .iter()
            .all(|m| !m.staged && m.published_seq.is_some()),
        "published as one segment"
    );
    assert_eq!(
        canonical
            .iter()
            .filter(|m| m.payload["role"] == "user")
            .count(),
        1
    );
    assert_eq!(
        canonical.last().map(|m| m.payload["role"].clone()),
        Some(json!("assistant"))
    );
    let reply = store
        .list_messages(rig.thread, 10)
        .await?
        .pop()
        .ok_or("reply")?;
    assert_eq!(
        (reply.content.as_str(), reply.run_id),
        ("You chose blue.", Some(run))
    );
    rig.finish().await
}

#[tokio::test]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn bug_resumed_bot_run_delivers_the_humans_answer_as_the_tool_result() -> TestResult {
    let rig = bot_rig(vec![ask_colour(), Reply::text("You chose blue.")]).await?;
    let h = &rig.h;
    let (run, prompt) = park_one_question(&rig, "pick a colour").await?;
    let answer = RespondToRunRequest::Question {
        checkpoint_id: prompt.checkpoint_id,
        answer: "blue".to_owned(),
    };
    h.engine.respond_to_run(h.user.id, run, &answer).await?;
    h.wait_for_status(run, RunStatus::Completed).await?;

    // The model's tool call must be answered by the human's reply before it continues.
    let requests = h.mock()?.chat_requests();
    let second = roles_and_text(&requests[1]);
    assert!(
        second
            .iter()
            .any(|(role, text)| role == "tool" && text == "blue"),
        "{second:?}"
    );
    let canonical = h.store().list_canonical_messages(rig.thread, None).await?;
    let roles: Vec<_> = canonical
        .iter()
        .map(|m| m.payload["role"].as_str().unwrap_or_default().to_owned())
        .collect();
    assert_eq!(roles, ["user", "assistant", "tool", "assistant"]);
    rig.finish().await
}

#[tokio::test]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn a_resumed_bot_tool_group_asks_each_question_only_once() -> TestResult {
    let rig = bot_rig(vec![
        Reply::Tools(vec![
            call(
                "call-1",
                "request_user_input",
                &json!({ "question": "Which colour?" }),
            ),
            call(
                "call-2",
                "request_user_input",
                &json!({ "question": "Which size?" }),
            ),
        ]),
        Reply::text("Both noted."),
    ])
    .await?;
    let h = &rig.h;
    let (run, first) = park_one_question(&rig, "order a shirt").await?;
    assert_eq!(first.question, "Which colour?");

    // Resuming replays the whole pending tool group, but the call the human already answered
    // is served from the checkpoint instead of being asked a second time.
    h.engine
        .respond_to_run(
            h.user.id,
            run,
            &RespondToRunRequest::Question {
                checkpoint_id: first.checkpoint_id,
                answer: "blue".to_owned(),
            },
        )
        .await?;
    h.wait_for_status(run, RunStatus::WaitingUser).await?;
    let RunPhase::WaitingUser { prompt: second } = h.store().get_run(run).await?.phase else {
        return Err("run is not waiting".into());
    };
    assert_eq!(
        second.question, "Which size?",
        "the answered question is never asked again"
    );
    h.engine
        .respond_to_run(
            h.user.id,
            run,
            &RespondToRunRequest::Question {
                checkpoint_id: second.checkpoint_id,
                answer: "M".to_owned(),
            },
        )
        .await?;
    h.wait_for_status(run, RunStatus::Completed).await?;

    // One run, two questions, two answers: neither question was doubled.
    assert_eq!(db_count(&h.db, "SELECT count(*) FROM runs").await?, 1);
    let finished = h.store().get_run(run).await?;
    let answered: Vec<_> = finished
        .decisions
        .iter()
        .map(|d| (d.outcome, d.answer.clone()))
        .collect();
    assert_eq!(
        answered,
        [
            (DecisionOutcome::Answered, Some("blue".to_owned())),
            (DecisionOutcome::Answered, Some("M".to_owned())),
        ]
    );
    let requests = h.mock()?.chat_requests();
    assert_eq!(
        requests.len(),
        2,
        "only the second resume reaches the model"
    );
    let resumed_tail = roles_and_text(&requests[1]);
    for answer in ["blue", "M"] {
        assert!(
            resumed_tail
                .iter()
                .any(|(role, text)| role == "tool" && text == answer),
            "{resumed_tail:?}"
        );
    }
    let canonical = h.store().list_canonical_messages(rig.thread, None).await?;
    let roles: Vec<_> = canonical
        .iter()
        .map(|m| m.payload["role"].as_str().unwrap_or_default().to_owned())
        .collect();
    assert_eq!(
        roles,
        ["user", "assistant", "tool", "tool", "assistant"],
        "each tool call is answered exactly once"
    );
    rig.finish().await
}

#[tokio::test]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn unanswered_bot_wait_expires_with_a_receipt_and_cannot_be_answered_afterwards() -> TestResult
{
    let rig = bot_rig(vec![ask_colour()]).await?;
    let h = &rig.h;
    let store = h.store();
    let (run, prompt) = park_one_question(&rig, "pick a colour").await?;

    // Time travel: the checkpoint's deadline is in the past.
    sqlx::query("UPDATE runs SET checkpoint = jsonb_set(checkpoint, '{expires_at}', to_jsonb('2000-01-01T00:00:00Z'::text)) WHERE id = $1")
        .bind(run.as_uuid())
        .execute(h.db.pool())
        .await?;
    let (wake_tx, mut wake_rx) = mpsc::unbounded_channel::<ThreadId>();
    let traces = TraceBridge::new(store.clone(), false);
    expire_parked_bot_waits(store, &traces, &wake_tx, None).await?;

    let expired = store.get_run(run).await?;
    assert_eq!(
        expired.phase,
        RunPhase::Terminal {
            outcome: TerminalOutcome::Cancelled {
                actor: CancelActor::Timeout
            }
        }
    );
    assert_eq!(expired.decisions.len(), 1);
    let receipt = &expired.decisions[0];
    assert_eq!(
        (
            receipt.outcome,
            receipt.answer.as_deref(),
            receipt.checkpoint_id
        ),
        (DecisionOutcome::Expired, None, prompt.checkpoint_id)
    );
    assert!(!expired.holds_thread);
    // The abandoned private segment never becomes conversation history.
    assert!(
        store
            .list_canonical_messages(rig.thread, None)
            .await?
            .is_empty()
    );
    let answer = RespondToRunRequest::Question {
        checkpoint_id: prompt.checkpoint_id,
        answer: "blue".to_owned(),
    };
    expect_domain(
        h.engine.respond_to_run(h.user.id, run, &answer).await,
        ErrorCode::RunNotWaiting,
    )?;
    // Nothing else is pending, and the Bot is free for its next turn.
    assert!(wake_rx.try_recv().is_err());
    assert!(
        store
            .get_thread(h.user.id, rig.thread)
            .await?
            .active_run_id
            .is_none()
    );
    rig.finish().await
}

#[tokio::test]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn a_parked_bot_wait_can_be_cancelled_by_the_user() -> TestResult {
    let rig = bot_rig(vec![ask_colour()]).await?;
    let h = &rig.h;
    let (run, _) = park_one_question(&rig, "pick a colour").await?;

    let cancelled = h
        .engine
        .cancel_run(h.user.id, run, CancelActor::User)
        .await?;
    assert_eq!(
        cancelled.phase,
        RunPhase::Terminal {
            outcome: TerminalOutcome::Cancelled {
                actor: CancelActor::User
            }
        }
    );
    assert_eq!(h.status(run).await?, RunStatus::Cancelled);
    assert!(
        h.store()
            .list_canonical_messages(rig.thread, None)
            .await?
            .is_empty()
    );
    // Cancelling again is a no-op that reports the final state.
    assert_eq!(
        h.engine
            .cancel_run(h.user.id, run, CancelActor::User)
            .await?
            .phase
            .status(),
        RunStatus::Cancelled
    );
    rig.finish().await
}

// ═══ Memory dual gate ═══════════════════════════════════════════════════════

async fn seed_teal(h: &Harness) -> TestResult {
    seed_fact(h, "my favourite colour is teal").await
}

async fn seed_fact(h: &Harness, content: &str) -> TestResult {
    h.store()
        .save_memory(
            h.user.id,
            ochi_store::memories::SaveMemoryInput {
                scope: ochi_protocol::domain::MemoryScope::Account,
                project_id: None,
                assistant_id: None,
                content,
                admission: ochi_protocol::domain::AdmissionKind::Curated,
                kind: ochi_protocol::domain::MemoryKind::Fact,
                source: ochi_protocol::domain::MemorySource::User,
                source_thread_id: None,
                source_run_id: None,
                source_excerpt: "",
                observed_at: None,
                expires_at: None,
            },
        )
        .await?;
    Ok(())
}

async fn extract_jobs(h: &Harness, run: RunId) -> TestResult<i64> {
    db_count(
        &h.db,
        &format!("SELECT count(*) FROM background_jobs WHERE dedupe_key = 'memory_extract:{run}'"),
    )
    .await
}

#[tokio::test]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn a_memory_off_thread_blocks_recall_tools_and_extraction_even_if_the_account_allows_memory()
-> TestResult {
    let h = harness!(Harness::live(vec![
        Reply::text("It is teal."),
        Reply::text("I do not know.")
    ]));
    seed_teal(&h).await?;
    assert!(
        h.store()
            .get_user_preferences(h.user.id)
            .await?
            .memory_enabled,
        "the account preference is ON"
    );
    let on = h.thread(true).await?;
    let off = h.thread(false).await?;
    assert!(!off.memory_enabled);

    let ask = "What is my favourite colour?";
    let on_run = h.submit(on.id, ask).await?;
    h.wait_for_status(on_run.run_id, RunStatus::Completed)
        .await?;
    let off_run = h.submit(off.id, ask).await?;
    h.wait_for_status(off_run.run_id, RunStatus::Completed)
        .await?;

    let requests = h.mock()?.chat_requests();
    // Memory ON: the remembered fact is in context and the memory tools are offered.
    assert!(transcript(&requests[0]).contains("teal"));
    let on_tools = tool_names(&requests[0]);
    assert!(
        on_tools.contains(&"memory_save".to_owned())
            && on_tools.contains(&"memory_search".to_owned())
    );
    // Memory OFF: no recall, no memory tools, and the thread's choice cannot be flipped later.
    assert!(
        !transcript(&requests[1]).contains("teal"),
        "no memory context in a memory-off thread"
    );
    let off_tools = tool_names(&requests[1]);
    assert!(
        !off_tools.contains(&"memory_save".to_owned())
            && !off_tools.contains(&"memory_search".to_owned())
    );
    expect_domain(
        h.engine
            .patch_thread(
                h.user.id,
                off.id,
                &PatchThreadRequest {
                    memory_enabled: Some(true),
                    ..Default::default()
                },
            )
            .await,
        ErrorCode::BadRequest,
    )?;
    assert!(
        !h.store()
            .get_thread(h.user.id, off.id)
            .await?
            .memory_enabled
    );

    // Only the memory-on turn is ever considered for background extraction.
    assert_eq!(extract_jobs(&h, on_run.run_id).await?, 1);
    assert_eq!(extract_jobs(&h, off_run.run_id).await?, 0);
    h.finish().await
}

#[tokio::test]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn memory_tools_a_model_invents_on_a_memory_off_thread_are_never_dispatched() -> TestResult {
    let h = harness!(Harness::live(vec![
        Reply::Tools(vec![
            call(
                "call-1",
                "memory_save",
                &json!({ "content": "Loves teal", "source_excerpt": "love teal" })
            ),
            call("call-2", "memory_search", &json!({ "query": "teal" })),
        ]),
        Reply::text("Noted."),
    ]));
    seed_teal(&h).await?;
    let off = h.thread(false).await?;
    let run = h.submit(off.id, "I love teal").await?;
    h.wait_settled(run.run_id).await?;

    let items = h.store().get_run(run.run_id).await?.items;
    let tool_results: Vec<_> = items
        .iter()
        .filter_map(|item| match &item.body {
            ItemBody::Tool { status, output, .. } => {
                Some((*status, output.clone().unwrap_or_default()))
            }
            _ => None,
        })
        .collect();
    assert_eq!(tool_results.len(), 2);
    assert!(tool_results.iter().all(|(status, out)| *status
        == ochi_protocol::domain::ToolStepStatus::Failed
        && out.contains("not present")));
    assert_eq!(
        db_count(&h.db, "SELECT count(*) FROM memories").await?,
        1,
        "only the seeded memory exists"
    );
    assert!(
        h.mock()?.aux_requests().is_empty(),
        "no admission or recall model call was made"
    );
    h.finish().await
}

#[tokio::test]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn memory_save_on_a_memory_on_thread_goes_through_semantic_admission() -> TestResult {
    let h = harness!(Harness::live(vec![
        Reply::Tools(vec![call(
            "call-1",
            "memory_save",
            &json!({ "content": "Loves teal tea", "source_excerpt": "love teal tea", "kind": "preference" }),
        )]),
        Reply::text("Saved."),
    ]));
    h.mock()?.push_aux(
        r#"{"decisions":[{"index":0,"classification":"standing_preference","scope":"account"}]}"#,
    );
    let on = h.thread(true).await?;
    let run = h
        .submit(on.id, "Please remember that I love teal tea")
        .await?;
    h.wait_for_status(run.run_id, RunStatus::Completed).await?;

    let saved = h
        .store()
        .list_memories(
            h.user.id,
            &ochi_store::memories::MemoryFilter {
                limit: 10,
                ..Default::default()
            },
        )
        .await?;
    assert_eq!(saved.len(), 1);
    assert_eq!(saved[0].content, "Loves teal tea");
    assert_eq!(saved[0].kind, ochi_protocol::domain::MemoryKind::Preference);
    assert_eq!(saved[0].source, ochi_protocol::domain::MemorySource::Agent);
    assert_eq!(
        saved[0].admission,
        ochi_protocol::domain::AdmissionKind::Durable
    );
    assert_eq!(saved[0].source_excerpt.as_deref(), Some("love teal tea"));
    assert_eq!(saved[0].source_run_id, Some(run.run_id));
    // Exactly one admission call judged the quoted evidence. (The background worker may also
    // issue its own extraction call for this turn at any time, so only admission is counted.)
    let admissions: Vec<_> = h
        .mock()?
        .aux_requests()
        .into_iter()
        .filter(|request| transcript(request).contains("durable_fact|standing_preference"))
        .collect();
    assert_eq!(admissions.len(), 1);
    assert!(transcript(&admissions[0]).contains("love teal tea"));
    h.finish().await
}

#[tokio::test]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn account_memory_preference_is_a_live_upper_bound_enforced_at_dispatch() -> TestResult {
    let release = Gate::closed();
    let h = harness!(Harness::live(vec![
        Reply::gated(
            &release,
            Reply::Tools(vec![call(
                "call-1",
                "memory_search",
                &json!({ "query": "hue" })
            )])
        ),
        Reply::text("Done."),
    ]));
    seed_fact(&h, "the passphrase is marmalade-7421").await?;
    let thread = h.thread(true).await?;
    let run = h.submit(thread.id, "What is my favourite colour?").await?;
    h.wait_for_chat_requests(1).await?;

    // The user switches memory off account-wide while the first round is still running.
    let mut prefs = h.store().get_user_preferences(h.user.id).await?;
    prefs.memory_enabled = false;
    h.store().save_user_preferences(h.user.id, &prefs).await?;
    release.open();
    h.wait_settled(run.run_id).await?;

    // The round-one catalog still listed memory_search, but dispatch re-checked the gates.
    let items = h.store().get_run(run.run_id).await?.items;
    let output = items
        .iter()
        .find_map(|item| match &item.body {
            ItemBody::Tool { output, .. } => output.clone(),
            _ => None,
        })
        .ok_or("tool output")?;
    assert!(output.contains("memory is disabled"), "{output}");
    let requests = h.mock()?.chat_requests();
    assert!(
        transcript(&requests[0]).contains("marmalade-7421"),
        "round one was assembled before the switch"
    );
    assert!(
        !transcript(&requests[1]).contains("marmalade-7421"),
        "round two drops the memory context"
    );
    assert!(!tool_names(&requests[1]).contains(&"memory_search".to_owned()));
    // Whatever was queued for the turn must end up refused by the worker's own re-check:
    // nothing is learned and the model is never consulted for extraction.
    eventually("background jobs to settle", || async {
        Ok(db_count(
            &h.db,
            "SELECT count(*) FROM background_jobs WHERE status IN ('queued', 'leased')",
        )
        .await?
            == 0)
    })
    .await?;
    assert_eq!(
        db_count(
            &h.db,
            "SELECT count(*) FROM background_jobs WHERE status = 'completed'"
        )
        .await?,
        0
    );
    assert_eq!(
        db_count(&h.db, "SELECT count(*) FROM memories").await?,
        1,
        "only the seeded memory"
    );
    assert_eq!(
        h.mock()?.aux_requests().len(),
        0,
        "extraction never reached the model"
    );
    h.finish().await
}

#[tokio::test]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn background_extraction_rechecks_the_gates_when_the_job_finally_runs() -> TestResult {
    let h = harness!(Harness::live(Vec::new()));
    let off = h.thread(false).await?;
    // A job that was queued while memory was on (or by an older build) must still skip itself.
    h.store()
        .enqueue_background_job(
            ochi_protocol::domain::BackgroundJobKind::MemoryExtract,
            "memory_extract:stale",
            h.user.id,
            &json!({
                "thread_id": off.id,
                "run_id": RunId::new_v7(),
                "assistant_id": h.store().ensure_main_assistant(h.user.id).await?.assistant.id,
                "bot_private": false,
                "user_statement": "I always drink oolong tea",
            }),
        )
        .await?;
    eventually("the worker to skip the job", || async {
        let status: Option<String> = sqlx::query_scalar(
            "SELECT status::text FROM background_jobs WHERE dedupe_key = 'memory_extract:stale'",
        )
        .fetch_optional(h.db.pool())
        .await?;
        Ok(status.as_deref() == Some("skipped"))
    })
    .await?;
    let reason: String = sqlx::query_scalar(
        "SELECT last_error FROM background_jobs WHERE dedupe_key = 'memory_extract:stale'",
    )
    .fetch_one(h.db.pool())
    .await?;
    assert_eq!(reason, "memory_disabled");
    assert!(
        h.mock()?.aux_requests().is_empty(),
        "the model was never consulted"
    );
    h.finish().await
}

// ═══ Regression pins for defects found in `src/` (ignored until fixed) ══════

#[tokio::test]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn bug_answered_bot_wait_is_live_and_its_receipt_survives_completion() -> TestResult {
    let release = Gate::closed();
    let rig = bot_rig(vec![
        ask_colour(),
        Reply::gated(&release, Reply::text("You chose blue.")),
    ])
    .await?;
    let h = &rig.h;
    let (run, prompt) = park_one_question(&rig, "pick a colour").await?;
    let answer = RespondToRunRequest::Question {
        checkpoint_id: prompt.checkpoint_id,
        answer: "blue".to_owned(),
    };
    h.engine.respond_to_run(h.user.id, run, &answer).await?;
    h.wait_for_chat_requests(2).await?;
    h.wait_for_status(run, RunStatus::Running).await?;

    // Mid-run, a client reconnecting sees the resumed run with the human's receipt...
    let stream = h.engine.subscribe_run(h.user.id, run, None).await?;
    let Some(ServerFrame::RunSnapshot { snapshot }) =
        stream.catch_up.first().map(|e| e.frame().clone())
    else {
        return Err("expected a snapshot".into());
    };
    assert_eq!(
        snapshot.phase.status(),
        RunStatus::Running,
        "not the stale WaitingUser prompt"
    );
    assert_eq!(snapshot.decisions.len(), 1);
    // ...and the receipt is still there once the run has finished.
    release.open();
    h.wait_for_status(run, RunStatus::Completed).await?;
    assert_eq!(h.store().get_run(run).await?.decisions.len(), 1);
    let reply = h
        .store()
        .list_messages(rig.thread, 10)
        .await?
        .pop()
        .ok_or("reply")?;
    assert_eq!(
        reply.decisions.len(),
        1,
        "the visible message keeps the settled receipt"
    );
    rig.finish().await
}

#[tokio::test]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn bug_expired_bot_wait_reaches_live_subscribers() -> TestResult {
    let rig = bot_rig(vec![ask_colour()]).await?;
    let h = &rig.h;
    let (run, _) = park_one_question(&rig, "pick a colour").await?;
    sqlx::query("UPDATE runs SET checkpoint = jsonb_set(checkpoint, '{expires_at}', to_jsonb('2000-01-01T00:00:00Z'::text)) WHERE id = $1")
        .bind(run.as_uuid())
        .execute(h.db.pool())
        .await?;
    let (wake_tx, _wake_rx) = mpsc::unbounded_channel::<ThreadId>();
    expire_parked_bot_waits(
        h.store(),
        &TraceBridge::new(h.store().clone(), false),
        &wake_tx,
        None,
    )
    .await?;
    assert_eq!(h.status(run).await?, RunStatus::Cancelled);

    let stream = h.engine.subscribe_run(h.user.id, run, None).await?;
    let Some(ServerFrame::RunSnapshot { snapshot }) =
        stream.catch_up.first().map(|e| e.frame().clone())
    else {
        return Err("expected a snapshot".into());
    };
    assert!(
        snapshot.phase.is_terminal(),
        "clients must not be shown an unanswerable prompt: {:?}",
        snapshot.phase
    );
    rig.finish().await
}

#[tokio::test]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn bug_parked_bot_wait_survives_restart_recovery() -> TestResult {
    let rig = bot_rig(vec![ask_colour()]).await?;
    let h = &rig.h;
    let (run, prompt) = park_one_question(&rig, "pick a colour").await?;

    // The recovery pass every process start performs.
    let report = h.store().recover_startup().await?;
    assert_eq!(
        report,
        ochi_store::RecoveryReport::default(),
        "an answerable wait needs no repair"
    );
    assert_eq!(
        h.store().get_run(run).await?.phase,
        RunPhase::WaitingUser { prompt }
    );
    rig.finish().await
}

#[tokio::test]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn bug_admitted_run_input_is_consumed_with_the_canonical_user_turn() -> TestResult {
    let release = Gate::closed();
    let h = harness!(Harness::live(vec![Reply::gated(
        &release,
        Reply::text("Done.")
    )]));
    let thread = h.thread(true).await?;
    let run = h.submit(thread.id, "admit me").await?;
    h.wait_for_chat_requests(1).await?;

    // The model is already being called, so the user turn is part of canonical history...
    assert_eq!(
        db_count(
            &h.db,
            &format!(
                "SELECT count(*) FROM canonical_messages WHERE run_id = '{}'",
                run.run_id
            )
        )
        .await?,
        1
    );
    // ...and the request that produced it must no longer be replayable.
    assert_eq!(
        db_count(
            &h.db,
            &format!(
                "SELECT count(*) FROM run_inputs WHERE run_id = '{}'",
                run.run_id
            )
        )
        .await?,
        0
    );
    release.open();
    h.finish().await
}

#[tokio::test]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn bug_automatic_extraction_saves_admitted_facts_from_completed_turns() -> TestResult {
    let h = harness!(Harness::live(vec![Reply::text("Noted.")]));
    let mock = h.mock()?;
    mock.push_aux(r#"{"candidates":[{"kind":"fact","scope":"account","content":"Drinks oolong tea in the evening","excerpt":"always drink oolong tea"}]}"#);
    mock.push_aux(
        r#"{"decisions":[{"index":0,"classification":"durable_fact","scope":"account"}]}"#,
    );
    let thread = h.thread(true).await?;
    let run = h
        .submit(thread.id, "I always drink oolong tea in the evening")
        .await?;
    h.wait_for_status(run.run_id, RunStatus::Completed).await?;
    eventually("the extraction job to finish", || async {
        let status: Option<String> = sqlx::query_scalar(
            "SELECT status::text FROM background_jobs WHERE kind = 'memory_extract'",
        )
        .fetch_optional(h.db.pool())
        .await?;
        Ok(matches!(
            status.as_deref(),
            Some("completed" | "skipped" | "failed")
        ))
    })
    .await?;

    // Extraction and semantic admission both ran and approved the candidate...
    assert_eq!(h.mock()?.aux_requests().len(), 2);
    // ...so the only thing left that can refuse it is storage-level provenance.
    let saved = h
        .store()
        .list_memories(
            h.user.id,
            &ochi_store::memories::MemoryFilter {
                limit: 10,
                ..Default::default()
            },
        )
        .await?;
    assert_eq!(
        saved.len(),
        1,
        "an admitted, user-stated fact must be stored"
    );
    assert_eq!(saved[0].content, "Drinks oolong tea in the evening");
    assert_eq!(
        saved[0].source,
        ochi_protocol::domain::MemorySource::Automatic
    );
    h.finish().await
}

#[tokio::test]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn bug_deleting_an_unknown_account_reports_user_not_found() -> TestResult {
    let db = TestDb::acquire().await?;
    let gate = AccountGate::new();
    expect_domain(
        delete_user_account(&gate, db.store(), None, UserId::new_v7(), None).await,
        ErrorCode::UserNotFound,
    )?;
    db.teardown().await
}

#[tokio::test]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn bug_no_extraction_job_is_enqueued_after_the_account_turns_memory_off_mid_run() -> TestResult
{
    let release = Gate::closed();
    let h = harness!(Harness::live(vec![Reply::gated(
        &release,
        Reply::text("Done.")
    )]));
    let thread = h.thread(true).await?;
    let run = h.submit(thread.id, "I always drink oolong tea").await?;
    h.wait_for_chat_requests(1).await?;

    let mut prefs = h.store().get_user_preferences(h.user.id).await?;
    prefs.memory_enabled = false;
    h.store().save_user_preferences(h.user.id, &prefs).await?;
    release.open();
    h.wait_settled(run.run_id).await?;

    assert_eq!(
        extract_jobs(&h, run.run_id).await?,
        0,
        "no extraction job once memory is off"
    );
    h.finish().await
}
