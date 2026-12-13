//! `ochi-store` against real PostgreSQL (`OCHI_PROCESS_TEST_DATABASE_URL`).
//!
//! Every test carries `#[ignore = \"requires OCHI_PROCESS_TEST_DATABASE_URL\"]`, so a plain
//! `cargo test` skips the suite instead of silently passing it; running one without the variable
//! fails. Each test owns an isolated `qa_test_<uuid>` schema inside the disposable
//! `ochi_process_qa` database (see `tests/common`) and drops it with `CASCADE` when finished.
//! Time-dependent rules (memory undo window, trace retention) are exercised by back-dating rows
//! with SQL, never by sleeping, so the suite stays deterministic.
//!
//! Coverage map: bootstrap & identity, startup recovery, assistants & threads, runs & the
//! canonical/visible split, providers & models, memories, grants, Bot deliveries, routines,
//! background jobs and provider traces.

mod common;

use std::collections::HashSet;
use std::sync::Arc;
use std::time::Duration;

use chrono::Utc;
use common::{
    TestDb, TestResult, create_user, expect_conflict, expect_invalid, expect_not_found,
    model_input, seed_model, seed_provider,
};
use ochi_protocol::api::{PatchThreadRequest, ThreadDto};
use ochi_protocol::domain::{
    BackgroundJobKind, BackgroundJobStatus, CancelActor, DecisionOutcome, ModelKind, RunPhase,
    RunStatus, TerminalOutcome, ThreadKind, TitleSource, TokenUsage, WaitKind, WaitingPrompt,
};
use ochi_protocol::domain::{MessageRole, RunOrigin};
use ochi_protocol::i18n::{ErrorCode, Locale};
use ochi_protocol::ids::{AssistantId, CheckpointId, RunId, ThreadId, UserId};
use ochi_store::assistants::{AssistantRecord, SaveBotInput};
use ochi_store::messages::{NewCanonicalMessage, NewMessage};
use ochi_store::runs::{CompleteRunInput, EnqueueRunInput, RunCancellation, RunCheckpointUpdate};
use ochi_store::threads::CreateDirectThreadInput;
use ochi_store::{RecoveryReport, Store, StoreError};
use serde_json::{Value, json};

// ── Local fixtures ──────────────────────────────────────────────────────────

/// Opens an isolated database for the surrounding test.
macro_rules! db {
    () => {
        TestDb::acquire().await?
    };
}

async fn direct_thread(store: &Store, user: UserId) -> TestResult<ThreadDto> {
    Ok(store
        .create_direct_thread(
            user,
            CreateDirectThreadInput {
                memory_enabled: true,
                ..Default::default()
            },
        )
        .await?)
}

async fn new_bot(store: &Store, user: UserId, name: &str) -> TestResult<AssistantRecord> {
    Ok(store
        .save_bot(
            user,
            SaveBotInput {
                bot_id: None,
                name,
                description: "QA bot",
                instructions: "Be brief.",
                avatar: "",
                expected_version: None,
            },
        )
        .await?)
}

fn human_turn(user: UserId, thread: ThreadId, message: &str) -> EnqueueRunInput {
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

fn bot_turn(user: UserId, bot: &AssistantRecord, message: &str) -> TestResult<EnqueueRunInput> {
    let thread = bot
        .assistant
        .direct_thread_id
        .ok_or("bot has no direct thread")?;
    Ok(EnqueueRunInput {
        assistant_id: Some(bot.assistant.id),
        ..human_turn(user, thread, message)
    })
}

/// Enqueues and immediately claims a foreground run, returning `(run id, attempt)`.
async fn start_run(store: &Store, input: EnqueueRunInput) -> TestResult<(RunId, i64)> {
    let thread = input.thread_id;
    let queued = store.enqueue_run(input).await?;
    let claimed = store
        .claim_next_run(thread, false)
        .await?
        .ok_or("expected the queued run to be claimable")?;
    assert_eq!(claimed.snapshot.run_id, queued.run_id);
    Ok((claimed.snapshot.run_id, claimed.attempt))
}

async fn complete(store: &Store, run: RunId, attempt: i64, text: Option<&str>) -> TestResult {
    store
        .complete_run(CompleteRunInput {
            run_id: run,
            attempt,
            outcome: &TerminalOutcome::Completed,
            items: &[],
            artifacts: &[],
            usage: &TokenUsage::default(),
            decisions: &[],
            final_assistant_text: text,
        })
        .await?;
    Ok(())
}

async fn run_status(store: &Store, run: RunId) -> TestResult<RunStatus> {
    Ok(store.get_run(run).await?.phase.status())
}

async fn set_run_sql(db: &TestDb, run: RunId, assignments: &str) -> TestResult {
    sqlx::query(&format!("UPDATE runs SET {assignments} WHERE id = $1"))
        .bind(run.as_uuid())
        .execute(db.pool())
        .await?;
    Ok(())
}

fn waiting_prompt(question: &str) -> WaitingPrompt {
    WaitingPrompt {
        checkpoint_id: CheckpointId::new_v7(),
        kind: WaitKind::Question,
        question: question.to_owned(),
        options: vec!["yes".to_owned(), "no".to_owned()],
        renewed: false,
        expires_at: None,
        action: None,
    }
}

/// Parks a durable Bot run with the checkpoint fields production writes, so recovery and
/// answering the card both operate on a realistic row.
async fn park(store: &Store, run: RunId, attempt: i64, prompt: &WaitingPrompt) -> TestResult {
    let phase = RunPhase::WaitingUser {
        prompt: prompt.clone(),
    };
    let checkpoint = json!({
        "checkpoint_id": prompt.checkpoint_id,
        "round_id": "r1",
        "call_id": "call-1",
        "assistant_version": 1,
        "thread_head_seq": 0,
        "expires_at": Utc::now() + chrono::Duration::hours(24),
    });
    store
        .checkpoint_run(RunCheckpointUpdate {
            run_id: run,
            attempt,
            phase: &phase,
            items: &[],
            artifacts: &[],
            usage: &TokenUsage::default(),
            decisions: &[],
            checkpoint: Some(&checkpoint),
            computer_granted: false,
            holds_thread: false,
        })
        .await?;
    Ok(())
}

// ═══ Bootstrap & identity ═══════════════════════════════════════════════════

#[track_caller]
fn assert_none<T: std::fmt::Debug>(items: &[T]) {
    assert!(items.is_empty(), "expected nothing, found {items:?}");
}

#[tokio::test]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn bootstrap_installs_the_schema_once_inside_the_scoped_schema() -> TestResult {
    let db = TestDb::acquire_empty().await?;
    let tables = |db: &TestDb| {
        let schema = db.schema().to_owned();
        let pool = db.pool().clone();
        async move {
            sqlx::query_scalar::<_, i64>(
                "SELECT count(*) FROM information_schema.tables WHERE table_schema = $1",
            )
            .bind(schema)
            .fetch_one(&pool)
            .await
        }
    };
    assert_eq!(tables(&db).await?, 0, "a fresh schema starts empty");

    db.store().bootstrap_schema().await?;
    let installed = tables(&db).await?;
    assert!(
        installed >= 25,
        "all domain tables exist, found {installed}"
    );
    for table in [
        "threads",
        "runs",
        "run_inputs",
        "canonical_messages",
        "bot_deliveries",
    ] {
        let found: bool = sqlx::query_scalar(
            "SELECT to_regclass(format('%I.%I', current_schema(), $1)) IS NOT NULL",
        )
        .bind(table)
        .fetch_one(db.pool())
        .await?;
        assert!(found, "{table} belongs to the scoped schema");
    }
    assert_eq!(db.count("SELECT count(*) FROM app_settings").await?, 1);
    assert_eq!(db.count("SELECT count(*) FROM search_settings").await?, 1);

    // A second bootstrap sees an initialized schema and must not reinstall or reseed it.
    sqlx::query("UPDATE app_settings SET system_prompt = 'kept'")
        .execute(db.pool())
        .await?;
    db.store().bootstrap_schema().await?;
    assert_eq!(tables(&db).await?, installed);
    assert_eq!(
        sqlx::query_scalar::<_, String>("SELECT system_prompt FROM app_settings")
            .fetch_one(db.pool())
            .await?,
        "kept"
    );
    db.teardown().await
}

#[tokio::test]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn connect_scopes_to_its_schema_and_leaves_recovery_to_the_caller() -> TestResult {
    let db = db!();
    let current: String = sqlx::query_scalar("SELECT current_schema()")
        .fetch_one(db.pool())
        .await?;
    assert_eq!(current, db.schema());

    // Leave admitted work behind, then "restart" the process by connecting again.
    let user = create_user(db.store(), "restart").await?;
    let thread = direct_thread(db.store(), user.id).await?;
    let (run, _) = start_run(db.store(), human_turn(user.id, thread.id, "work")).await?;
    sqlx::query("DELETE FROM run_inputs WHERE run_id = $1")
        .bind(run.as_uuid())
        .execute(db.pool())
        .await?;

    // Connecting bootstraps the schema only. Recovering in-flight work is one explicit
    // caller decision, so a second process never repairs or replays work by accident.
    let restarted = Store::connect(db.scoped_url(), 2).await?;
    assert_eq!(run_status(&restarted, run).await?, RunStatus::Running);
    assert!(restarted.get_run(run).await?.holds_thread);
    assert_eq!(
        restarted.recover_startup().await?,
        RecoveryReport {
            interrupted_runs: 1,
            ..RecoveryReport::default()
        }
    );
    assert_eq!(run_status(&restarted, run).await?, RunStatus::Interrupted);
    restarted.close().await;
    db.teardown().await
}

// ═══ Startup crash recovery ═════════════════════════════════════════════════

#[tokio::test]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn recovery_requeues_unadmitted_inputs_and_interrupts_admitted_runs() -> TestResult {
    let db = db!();
    let store = db.store();
    let user = create_user(store, "recover").await?;
    let unadmitted_thread = direct_thread(store, user.id).await?;
    let admitted_thread = direct_thread(store, user.id).await?;

    // Claimed, but its canonical user turn never committed: the input row is still pending.
    let (unadmitted, first_attempt) =
        start_run(store, human_turn(user.id, unadmitted_thread.id, "retry me")).await?;
    // Claimed and admitted: the input row was consumed with the canonical user turn.
    let (admitted, _) = start_run(
        store,
        human_turn(user.id, admitted_thread.id, "was running"),
    )
    .await?;
    sqlx::query("DELETE FROM run_inputs WHERE run_id = $1")
        .bind(admitted.as_uuid())
        .execute(db.pool())
        .await?;
    // A later turn queued behind the admitted run must survive untouched.
    let behind = store
        .enqueue_run(human_turn(user.id, admitted_thread.id, "queued behind"))
        .await?;
    let touched_before = store
        .get_thread(user.id, admitted_thread.id)
        .await?
        .updated_at;

    // A Bot turn claimed before its canonical user turn committed is retried in place too,
    // including when it had already moved on to waiting for a computer resource.
    let bot = new_bot(store, user.id, "Unadmitted Bot").await?;
    let bot_thread = bot.assistant.direct_thread_id.ok_or("bot thread")?;
    let (bot_run, bot_attempt) = start_run(store, bot_turn(user.id, &bot, "bot retry")?).await?;
    set_run_sql(
        &db,
        bot_run,
        "status = 'waiting_resource'::run_status, resource = 'desktop:x'",
    )
    .await?;

    let report = store.recover_startup().await?;
    assert_eq!(
        report,
        RecoveryReport {
            interrupted_runs: 1,
            requeued_inputs: 2,
            finalized_cancelling_runs: 0,
            expired_background_leases: 0,
        }
    );

    // A second recovery pass finds nothing left to repair.
    assert_eq!(store.recover_startup().await?, RecoveryReport::default());

    // Unadmitted work is retried verbatim by the next claim (attempt fencing advances).
    let requeued = store.get_run(unadmitted).await?;
    assert_eq!(requeued.phase, RunPhase::Queued);
    assert!(
        requeued.holds_thread,
        "a foreground retry keeps its place in the slot order"
    );
    let retry = store
        .claim_next_run(unadmitted_thread.id, false)
        .await?
        .ok_or("requeued run must be claimable")?;
    assert_eq!(retry.snapshot.run_id, unadmitted);
    assert_eq!(retry.attempt, first_attempt + 1);
    assert_eq!(retry.pending_message.as_deref(), Some("retry me"));

    // The Bot retry kept its pending turn and its abandoned resource wait was cleared.
    let bot_requeued = store.get_run(bot_run).await?;
    assert_eq!(bot_requeued.phase, RunPhase::Queued);
    assert_eq!(
        db.count(&format!(
            "SELECT count(*) FROM runs WHERE id = '{bot_run}' AND resource = '' AND holds_thread"
        ))
        .await?,
        1,
        "the abandoned resource wait is cleared, the slot kept"
    );
    let bot_retry = store
        .claim_next_run(bot_thread, false)
        .await?
        .ok_or("requeued Bot run must be claimable")?;
    assert_eq!(bot_retry.snapshot.run_id, bot_run);
    assert_eq!(bot_retry.attempt, bot_attempt + 1);
    assert_eq!(bot_retry.pending_message.as_deref(), Some("bot retry"));

    // Admitted work cannot be replayed: it is interrupted with the localized public reason.
    let interrupted = store.get_run(admitted).await?;
    assert_eq!(
        interrupted.phase,
        RunPhase::Terminal {
            outcome: TerminalOutcome::Interrupted {
                code: ErrorCode::RunInterrupted,
                message: ErrorCode::RunInterrupted.template(Locale::En).to_owned(),
            }
        }
    );
    assert!(!interrupted.holds_thread);
    assert!(
        store
            .get_thread(user.id, admitted_thread.id)
            .await?
            .updated_at
            > touched_before,
        "interruption advances the thread revision"
    );

    // The thread slot was released, so the queued turn is now claimable.
    let next = store
        .claim_next_run(admitted_thread.id, false)
        .await?
        .ok_or("the slot must be free after interruption")?;
    assert_eq!(next.snapshot.run_id, behind.run_id);
    db.teardown().await
}

#[tokio::test]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn recovery_interrupts_every_ordinary_started_state_and_clears_waits() -> TestResult {
    let db = db!();
    let store = db.store();
    let user = create_user(store, "states").await?;
    let mut runs = Vec::new();
    for status in ["running", "waiting_user", "waiting_resource", "cancelling"] {
        let thread = direct_thread(store, user.id).await?;
        let (run, _) = start_run(store, human_turn(user.id, thread.id, status)).await?;
        sqlx::query("DELETE FROM run_inputs WHERE run_id = $1")
            .bind(run.as_uuid())
            .execute(db.pool())
            .await?;
        set_run_sql(
            &db,
            run,
            &format!(
                "status = '{status}'::run_status, resource = 'desktop:x', \
                 waiting_prompt = '{{\"question\":\"?\"}}'::jsonb"
            ),
        )
        .await?;
        runs.push((run, thread.id));
    }

    let report = store.recover_startup().await?;
    assert_eq!(report.interrupted_runs, 4);
    assert_eq!(report.requeued_inputs, 0);
    for (run, thread) in runs {
        assert_eq!(run_status(store, run).await?, RunStatus::Interrupted);
        assert_eq!(
            db.count(&format!(
                "SELECT count(*) FROM runs WHERE id = '{run}' AND NOT holds_thread \
                 AND resource = '' AND waiting_prompt IS NULL AND error_code = 'run_interrupted'"
            ))
            .await?,
            1,
            "interrupted run carries no live wait or resource"
        );
        assert!(
            store
                .get_thread(user.id, thread)
                .await?
                .active_run_id
                .is_none()
        );
    }
    db.teardown().await
}

#[tokio::test]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn recovery_preserves_durable_bot_waits_and_finalizes_durable_cancellations() -> TestResult {
    let db = db!();
    let store = db.store();
    let user = create_user(store, "durable").await?;
    let bot = new_bot(store, user.id, "Waiter").await?;
    let bot_thread = bot.assistant.direct_thread_id.ok_or("bot thread")?;

    // A durable Bot run (base_seq set) parked on a human decision: slot released, input pending.
    let (parked, attempt) = start_run(store, bot_turn(user.id, &bot, "ask me")?).await?;
    set_run_sql(&db, parked, "base_seq = 0").await?;
    let prompt = waiting_prompt("Proceed?");
    park(store, parked, attempt, &prompt).await?;

    // A second durable run on the same (now free) thread that was already being cancelled,
    // carrying an unpublished staged model segment.
    let (cancelling, cancel_attempt) =
        start_run(store, bot_turn(user.id, &bot, "stop me")?).await?;
    set_run_sql(&db, cancelling, "base_seq = 0").await?;
    store
        .checkpoint_run(RunCheckpointUpdate {
            run_id: cancelling,
            attempt: cancel_attempt,
            phase: &RunPhase::Cancelling {
                actor: CancelActor::User,
            },
            items: &[],
            artifacts: &[],
            usage: &TokenUsage::default(),
            decisions: &[],
            checkpoint: None,
            computer_granted: false,
            holds_thread: true,
        })
        .await?;
    sqlx::query(
        "INSERT INTO canonical_messages (thread_id, run_id, round_id, payload, staged)
         VALUES ($1, $2, 'r1', '{\"role\":\"assistant\",\"content\":\"half written\"}'::jsonb, true)",
    )
    .bind(bot_thread.as_uuid())
    .bind(cancelling.as_uuid())
    .execute(db.pool())
    .await?;

    // Its ordinary counterpart in another thread is merely interrupted.
    let plain_thread = direct_thread(store, user.id).await?;
    let (plain, _) = start_run(store, human_turn(user.id, plain_thread.id, "plain")).await?;
    sqlx::query("DELETE FROM run_inputs WHERE run_id = $1")
        .bind(plain.as_uuid())
        .execute(db.pool())
        .await?;
    set_run_sql(&db, plain, "status = 'cancelling'::run_status").await?;

    let report = store.recover_startup().await?;
    assert_eq!(
        report,
        RecoveryReport {
            interrupted_runs: 1,
            requeued_inputs: 0,
            finalized_cancelling_runs: 1,
            expired_background_leases: 0,
        }
    );

    // Waiting Bot run: still answerable, prompt and checkpoint untouched.
    let kept = store.get_run(parked).await?;
    assert_eq!(
        kept.phase,
        RunPhase::WaitingUser {
            prompt: prompt.clone()
        }
    );
    assert!(!kept.holds_thread);
    let checkpoint: Option<Value> = sqlx::query_scalar("SELECT checkpoint FROM runs WHERE id = $1")
        .bind(parked.as_uuid())
        .fetch_one(db.pool())
        .await?;
    assert_eq!(
        checkpoint.and_then(|c| c.get("round_id").cloned()),
        Some(json!("r1"))
    );

    // Durable cancellation is finalized as cancelled (not interrupted) and frees the slot.
    let finalized = store.get_run(cancelling).await?;
    assert_eq!(
        finalized.phase,
        RunPhase::Terminal {
            outcome: TerminalOutcome::Cancelled {
                actor: CancelActor::User
            }
        }
    );
    assert!(!finalized.holds_thread);
    assert_eq!(run_status(store, plain).await?, RunStatus::Interrupted);
    // The abandoned staged segment is archived with the run, never left dangling.
    assert_eq!(
        db.count(&format!(
            "SELECT count(*) FROM canonical_messages WHERE run_id = '{cancelling}' \
             AND archived AND NOT staged"
        ))
        .await?,
        1,
        "a finalized cancellation archives its unpublished segment"
    );
    assert!(
        store
            .get_thread(user.id, bot_thread)
            .await?
            .active_run_id
            .is_none()
    );

    // Recovery is idempotent: nothing changes on a second pass, and the parked card survives.
    assert_eq!(store.recover_startup().await?, RecoveryReport::default());
    let still_parked = store.get_run(parked).await?;
    assert_eq!(
        still_parked.phase,
        RunPhase::WaitingUser {
            prompt: prompt.clone()
        }
    );
    assert_eq!(run_status(store, cancelling).await?, RunStatus::Cancelled);
    assert_eq!(
        db.count(&format!(
            "SELECT count(*) FROM canonical_messages WHERE run_id = '{cancelling}' AND archived"
        ))
        .await?,
        1
    );
    // The retained card is still answerable through the store after the restart.
    let answered = store
        .answer_bot_checkpoint(
            user.id,
            parked,
            prompt.checkpoint_id,
            "yes",
            DecisionOutcome::Answered,
        )
        .await?;
    assert_eq!(answered.phase, RunPhase::Queued);
    db.teardown().await
}

#[tokio::test]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn recovery_interrupts_durable_runs_without_a_breakpoint_and_frees_their_slots() -> TestResult
{
    let db = db!();
    let store = db.store();
    let user = create_user(store, "durable-gone").await?;

    // A durable Bot run that was executing has no persisted breakpoint to resume from, so it
    // must be interrupted instead of holding its thread's slot after the process died.
    let runner = new_bot(store, user.id, "Runner").await?;
    let runner_thread = runner.assistant.direct_thread_id.ok_or("thread")?;
    let (running, _) = start_run(store, bot_turn(user.id, &runner, "was executing")?).await?;
    sqlx::query("DELETE FROM run_inputs WHERE run_id = $1")
        .bind(running.as_uuid())
        .execute(db.pool())
        .await?;
    set_run_sql(&db, running, "base_seq = 0").await?;
    assert!(store.get_run(running).await?.holds_thread);
    let behind = store
        .enqueue_run(human_turn(user.id, runner_thread, "queued behind"))
        .await?;

    // Its counterpart waiting for a computer resource is equally unresumable: the wait died
    // with the process that owned it.
    let waiter = new_bot(store, user.id, "Resource Waiter").await?;
    let waiter_thread = waiter.assistant.direct_thread_id.ok_or("thread")?;
    let (waiting, _) = start_run(store, bot_turn(user.id, &waiter, "waiting on desktop")?).await?;
    sqlx::query("DELETE FROM run_inputs WHERE run_id = $1")
        .bind(waiting.as_uuid())
        .execute(db.pool())
        .await?;
    set_run_sql(
        &db,
        waiting,
        "base_seq = 0, status = 'waiting_resource'::run_status, resource = 'desktop:x'",
    )
    .await?;
    let behind_wait = store
        .enqueue_run(human_turn(user.id, waiter_thread, "queued behind the wait"))
        .await?;

    let report = store.recover_startup().await?;
    assert_eq!(
        report,
        RecoveryReport {
            interrupted_runs: 2,
            ..RecoveryReport::default()
        },
        "durable work is interrupted, never silently retried"
    );

    for (run, thread) in [(running, runner_thread), (waiting, waiter_thread)] {
        assert_eq!(run_status(store, run).await?, RunStatus::Interrupted);
        assert_eq!(
            db.count(&format!(
                "SELECT count(*) FROM runs WHERE id = '{run}' AND NOT holds_thread \
                 AND resource = '' AND waiting_prompt IS NULL AND error_code = 'run_interrupted'"
            ))
            .await?,
            1,
            "the interrupted run carries no live wait, resource or slot"
        );
        assert!(
            store
                .get_thread(user.id, thread)
                .await?
                .active_run_id
                .is_none()
        );
    }

    // A second pass repairs nothing and leaves the terminal runs alone.
    assert_eq!(store.recover_startup().await?, RecoveryReport::default());
    assert_eq!(run_status(store, running).await?, RunStatus::Interrupted);
    assert_eq!(run_status(store, waiting).await?, RunStatus::Interrupted);
    assert_eq!(
        db.count("SELECT count(*) FROM runs WHERE status = 'queued' AND background = false")
            .await?,
        2,
        "only the turns queued behind them remain queued"
    );

    // Releasing the slot lets the queued turns run.
    let next = store
        .claim_next_run(runner_thread, false)
        .await?
        .ok_or("the slot must be free after interruption")?;
    assert_eq!(next.snapshot.run_id, behind.run_id);
    let next_wait = store
        .claim_next_run(waiter_thread, false)
        .await?
        .ok_or("the resource wait's slot must be free too")?;
    assert_eq!(next_wait.snapshot.run_id, behind_wait.run_id);
    db.teardown().await
}

#[tokio::test]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn recovery_resumes_durable_runs_only_from_a_matching_breakpoint() -> TestResult {
    let db = db!();
    let store = db.store();
    let user = create_user(store, "durable-resume").await?;

    // A durable Bot run whose checkpoint names the latest staged canonical message is a safe
    // breakpoint: it returns to the queue instead of being interrupted, and keeps its progress.
    let resumable = new_bot(store, user.id, "Resumable").await?;
    let (resumed, _) = start_run(store, bot_turn(user.id, &resumable, "keep going")?).await?;
    sqlx::query("DELETE FROM run_inputs WHERE run_id = $1")
        .bind(resumed.as_uuid())
        .execute(db.pool())
        .await?;
    let staged_seq: i64 = sqlx::query_scalar(
        "INSERT INTO canonical_messages (thread_id, run_id, round_id, payload, staged)
         VALUES ($1, $2, 'r1', '{}'::jsonb, true) RETURNING seq",
    )
    .bind(
        resumable
            .assistant
            .direct_thread_id
            .ok_or("thread")?
            .as_uuid(),
    )
    .bind(resumed.as_uuid())
    .fetch_one(db.pool())
    .await?;
    let checkpoint = json!({
        "round": 1,
        "remaining": 3,
        "staged_seq": staged_seq,
        "finish_only": false,
        "replan": false,
    });
    set_run_sql(
        &db,
        resumed,
        &format!("base_seq = 0, computer_granted = true, checkpoint = '{checkpoint}'::jsonb"),
    )
    .await?;

    // The same shape whose staged sequence no longer matches the run's newest staged message
    // is a stale breakpoint: resuming would replay uncommitted work, so it is interrupted.
    let stale = new_bot(store, user.id, "Stale").await?;
    let (stale_run, _) = start_run(store, bot_turn(user.id, &stale, "lost its place")?).await?;
    sqlx::query("DELETE FROM run_inputs WHERE run_id = $1")
        .bind(stale_run.as_uuid())
        .execute(db.pool())
        .await?;
    set_run_sql(
        &db,
        stale_run,
        &format!(
            "base_seq = 0, checkpoint = '{}'::jsonb",
            json!({
                "round": 2,
                "remaining": 1,
                "staged_seq": staged_seq + 99,
                "finish_only": false,
                "replan": false,
            })
        ),
    )
    .await?;

    let report = store.recover_startup().await?;
    assert_eq!(
        report,
        RecoveryReport {
            interrupted_runs: 1,
            ..RecoveryReport::default()
        },
        "exactly the stale breakpoint is abandoned"
    );
    let queued = store.get_run(resumed).await?;
    assert_eq!(queued.phase, RunPhase::Queued);
    assert_eq!(
        db.count(&format!(
            "SELECT count(*) FROM runs WHERE id = '{resumed}' AND NOT holds_thread \
             AND NOT computer_granted AND resource = '' \
             AND checkpoint ->> 'staged_seq' = '{staged_seq}'"
        ))
        .await?,
        1,
        "the resumed run keeps its breakpoint but releases the live slot and computer"
    );
    assert_eq!(run_status(store, stale_run).await?, RunStatus::Interrupted);

    // Recovery is idempotent for the resumable run: a second pass neither drops it nor requeues
    // it again, and the queued run is claimable exactly once.
    assert_eq!(store.recover_startup().await?, RecoveryReport::default());
    assert_eq!(store.get_run(resumed).await?.phase, RunPhase::Queued);
    let progress = store.bot_checkpoint(resumed).await?.ok_or("progress")?;
    assert_eq!(progress.remaining, 3);
    assert!(progress.wait.is_none());
    let claimed = store
        .claim_next_run(queued.thread_id, false)
        .await?
        .ok_or("the resumed run is claimable")?;
    assert_eq!(claimed.snapshot.run_id, resumed);
    db.teardown().await
}

#[tokio::test]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn recovery_returns_leased_background_jobs_to_the_queue() -> TestResult {
    let db = db!();
    let store = db.store();
    let user = create_user(store, "jobs").await?;
    let kind = BackgroundJobKind::MemoryExtract;
    let ttl = Duration::from_secs(120);
    // Oldest-first claiming makes the lease order deterministic: finish one job, lease the
    // next, and only then enqueue a third that nobody ever claims.
    store
        .enqueue_background_job(kind, "finished", user.id, &json!({}))
        .await?;
    let finished = store
        .claim_background_job(kind, ttl, 5)
        .await?
        .ok_or("finished job")?;
    store
        .complete_background_job(finished.job.id, finished.lease_token)
        .await?;
    store
        .enqueue_background_job(kind, "leased", user.id, &json!({}))
        .await?;
    let leased = store
        .claim_background_job(kind, ttl, 5)
        .await?
        .ok_or("leased job")?;
    assert_eq!(leased.job.dedupe_key, "leased");
    store
        .enqueue_background_job(kind, "waiting", user.id, &json!({}))
        .await?;

    let report = store.recover_startup().await?;
    assert_eq!(
        report,
        RecoveryReport {
            expired_background_leases: 1,
            ..RecoveryReport::default()
        }
    );
    let jobs = store.list_background_jobs(user.id, 10).await?;
    let status_of = |key: &str| jobs.iter().find(|j| j.dedupe_key == key).map(|j| j.status);
    assert_eq!(status_of("leased"), Some(BackgroundJobStatus::Queued));
    assert_eq!(status_of("waiting"), Some(BackgroundJobStatus::Queued));
    assert_eq!(status_of("finished"), Some(BackgroundJobStatus::Completed));
    let recovered = jobs
        .iter()
        .find(|j| j.dedupe_key == "leased")
        .ok_or("job")?;
    assert!(
        recovered.lease_until.is_none(),
        "the dead owner's lease is gone"
    );
    assert_eq!(
        recovered.attempts, leased.job.attempts,
        "recovery charges no extra attempt"
    );
    // The old lease token is dead: a zombie owner cannot complete the job.
    expect_conflict(
        store
            .complete_background_job(leased.job.id, leased.lease_token)
            .await,
        ErrorCode::Conflict,
    )?;
    db.teardown().await
}

// ═══ Assistants & Threads ═══════════════════════════════════════════════════

#[tokio::test]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn new_accounts_get_one_main_assistant_and_default_preferences() -> TestResult {
    let db = db!();
    let store = db.store();
    let alice = create_user(store, "alice").await?;
    let bob = create_user(store, "bob").await?;

    let main = store.ensure_main_assistant(alice.id).await?;
    assert_eq!(
        main.assistant.kind,
        ochi_protocol::domain::AssistantKind::Main
    );
    assert_eq!(
        main.computer_id.as_str(),
        format!("main-{}", alice.id.as_uuid().simple())
    );
    assert!(main.assistant.direct_thread_id.is_none());
    assert_eq!(main.assistant.version, 1);

    // Idempotent per account, distinct across accounts.
    assert_eq!(
        store.ensure_main_assistant(alice.id).await?.assistant.id,
        main.assistant.id
    );
    let other = store.ensure_main_assistant(bob.id).await?;
    assert_ne!(other.assistant.id, main.assistant.id);
    assert_ne!(other.computer_id, main.computer_id);
    assert_eq!(
        db.count("SELECT count(*) FROM assistants WHERE kind = 'main'")
            .await?,
        2
    );

    let prefs = store.get_user_preferences(alice.id).await?;
    assert!(prefs.memory_enabled && !prefs.computer_default);
    // Provisioning is atomic with the user row: a duplicate username changes nothing.
    expect_conflict(create_user(store, "alice").await, ErrorCode::Conflict)?;
    assert_eq!(db.count("SELECT count(*) FROM users").await?, 2);
    assert_eq!(db.count("SELECT count(*) FROM assistants").await?, 2);
    db.teardown().await
}

#[tokio::test]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn bot_updates_use_an_optimistic_version_guard() -> TestResult {
    let db = db!();
    let store = db.store();
    let user = create_user(store, "owner").await?;
    let bot = new_bot(store, user.id, "Scout").await?;
    let bot_id = bot.assistant.id;
    assert_eq!(bot.assistant.version, 1);
    assert_eq!(
        bot.computer_id.as_str(),
        format!("bot-{}", bot_id.as_uuid().simple())
    );
    assert_eq!(bot.assistant.instructions.as_deref(), Some("Be brief."));

    let update = |name: &'static str, version: Option<i64>| SaveBotInput {
        bot_id: Some(bot_id),
        name,
        description: "QA bot",
        instructions: "Be brief.",
        avatar: "",
        expected_version: version,
    };
    // An update must state which version it was based on, and that must still be current.
    expect_invalid(
        store.save_bot(user.id, update("A", None)).await,
        ErrorCode::BotChanged,
    )?;
    expect_conflict(
        store.save_bot(user.id, update("A", Some(7))).await,
        ErrorCode::BotChanged,
    )?;
    let renamed = store.save_bot(user.id, update("Scout 2", Some(1))).await?;
    assert_eq!(
        (renamed.assistant.name.as_str(), renamed.assistant.version),
        ("Scout 2", 2)
    );
    // The lost-update case: a second editor still holding version 1 is refused.
    expect_conflict(
        store.save_bot(user.id, update("Stale", Some(1))).await,
        ErrorCode::BotChanged,
    )?;
    assert_eq!(
        store.get_assistant(user.id, bot_id).await?.assistant.name,
        "Scout 2"
    );

    // Other accounts cannot see or edit it; archived Bots are read-only and listed on request.
    let stranger = create_user(store, "stranger").await?;
    expect_not_found(store.get_assistant(stranger.id, bot_id).await)?;
    expect_conflict(
        store.save_bot(stranger.id, update("Hijack", Some(2))).await,
        ErrorCode::BotChanged,
    )?;
    new_bot(store, user.id, "Alpha").await?;
    sqlx::query("UPDATE assistants SET archived_at = now() WHERE id = $1")
        .bind(bot_id.as_uuid())
        .execute(db.pool())
        .await?;
    expect_conflict(
        store.save_bot(user.id, update("Dead", Some(2))).await,
        ErrorCode::BotChanged,
    )?;
    let names = |records: Vec<AssistantRecord>| {
        records
            .into_iter()
            .map(|r| r.assistant.name)
            .collect::<Vec<_>>()
    };
    assert_eq!(names(store.list_bots(user.id, false).await?), ["Alpha"]);
    assert_eq!(
        names(store.list_bots(user.id, true).await?),
        ["Alpha", "Scout 2"]
    );
    db.teardown().await
}

#[tokio::test]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn every_bot_owns_exactly_one_direct_thread() -> TestResult {
    let db = db!();
    let store = db.store();
    let user = create_user(store, "threads").await?;
    let first = new_bot(store, user.id, "One").await?;
    let second = new_bot(store, user.id, "Two").await?;

    let first_thread = first.assistant.direct_thread_id.ok_or("thread")?;
    let second_thread = second.assistant.direct_thread_id.ok_or("thread")?;
    assert_ne!(first_thread, second_thread);
    let bot_threads = store
        .list_threads(user.id, ThreadKind::BotDirect, 50)
        .await?;
    assert_eq!(bot_threads.len(), 2);
    let thread = store.get_thread(user.id, first_thread).await?;
    assert_eq!(thread.kind, ThreadKind::BotDirect);
    assert_eq!(thread.assistant_id, Some(first.assistant.id));
    assert_eq!(thread.title_source, TitleSource::Manual);
    assert!(thread.computer_enabled, "Bots always own a Computer");

    // The database, not just the repository, refuses a second bot_direct thread.
    let duplicate = sqlx::query(
        "INSERT INTO threads (user_id, kind, assistant_id) VALUES ($1, 'bot_direct', $2)",
    )
    .bind(user.id.as_uuid())
    .bind(first.assistant.id.as_uuid())
    .execute(db.pool())
    .await;
    assert!(matches!(
        duplicate,
        Err(sqlx::Error::Database(ref e)) if e.code().as_deref() == Some("23505")
    ));
    // A bot_direct thread must name its assistant; a group thread must not.
    for bad in [
        "INSERT INTO threads (user_id, kind) VALUES ($1, 'bot_direct')",
        "INSERT INTO threads (user_id, kind, assistant_id) \
         SELECT $1, 'bot_group', id FROM assistants LIMIT 1",
    ] {
        let rejected = sqlx::query(bad)
            .bind(user.id.as_uuid())
            .execute(db.pool())
            .await;
        assert!(matches!(
            rejected,
            Err(sqlx::Error::Database(ref e)) if e.code().as_deref() == Some("23514")
        ));
    }
    db.teardown().await
}

#[tokio::test]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn patching_threads_protects_bot_model_governance() -> TestResult {
    let db = db!();
    let store = db.store();
    let user = create_user(store, "patcher").await?;
    let provider = seed_provider(store, "http://127.0.0.1:9").await?;
    let model = seed_model(store, &provider.provider, "gpt-qa", ModelKind::Chat, true).await?;
    let bot = new_bot(store, user.id, "Governed").await?;
    let bot_thread = bot.assistant.direct_thread_id.ok_or("thread")?;

    // Administrators own Bot model and reasoning effort.
    for patch in [
        PatchThreadRequest {
            model_id: Some(Some(model.id)),
            ..Default::default()
        },
        PatchThreadRequest {
            effort: Some("high".to_owned()),
            ..Default::default()
        },
    ] {
        expect_invalid(
            store.patch_thread(user.id, bot_thread, &patch).await,
            ErrorCode::BotModelManaged,
        )?;
    }
    let pinned = store
        .patch_thread(
            user.id,
            bot_thread,
            &PatchThreadRequest {
                title: Some("Renamed".to_owned()),
                pinned: Some(true),
                ..Default::default()
            },
        )
        .await?;
    assert_eq!(pinned.title, "Renamed");
    assert_eq!(pinned.title_source, TitleSource::Manual);
    assert!(pinned.pinned_at.is_some());
    assert_eq!(
        pinned.model_id, None,
        "the refused patch left the model unset"
    );

    // Ordinary threads may choose and clear a model, and every patch bumps the version.
    let thread = direct_thread(store, user.id).await?;
    let chosen = store
        .patch_thread(
            user.id,
            thread.id,
            &PatchThreadRequest {
                model_id: Some(Some(model.id)),
                effort: Some("low".to_owned()),
                ..Default::default()
            },
        )
        .await?;
    assert_eq!(
        (chosen.model_id, chosen.effort.as_str()),
        (Some(model.id), "low")
    );
    let cleared = store
        .patch_thread(
            user.id,
            thread.id,
            &PatchThreadRequest {
                model_id: Some(None),
                pinned: Some(false),
                ..Default::default()
            },
        )
        .await?;
    assert_eq!(cleared.model_id, None);
    assert_eq!(
        db.count(&format!(
            "SELECT version FROM threads WHERE id = '{}'",
            thread.id
        ))
        .await?,
        3
    );
    // Strangers cannot patch it.
    let stranger = create_user(store, "nosy").await?;
    expect_not_found(
        store
            .patch_thread(stranger.id, thread.id, &PatchThreadRequest::default())
            .await,
    )?;
    db.teardown().await
}

#[tokio::test]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn bot_groups_require_two_to_ten_active_owned_bots() -> TestResult {
    let db = db!();
    let store = db.store();
    let user = create_user(store, "grouper").await?;
    let other = create_user(store, "other").await?;
    let a = new_bot(store, user.id, "A").await?.assistant.id;
    let b = new_bot(store, user.id, "B").await?.assistant.id;
    let foreign = new_bot(store, other.id, "F").await?.assistant.id;
    let archived = new_bot(store, user.id, "Old").await?.assistant.id;
    sqlx::query("UPDATE assistants SET archived_at = now() WHERE id = $1")
        .bind(archived.as_uuid())
        .execute(db.pool())
        .await?;

    for (name, members) in [
        ("  ", vec![a, b]),
        ("Solo", vec![a]),
        ("Foreign", vec![a, foreign]),
        ("Archived", vec![a, archived]),
        ("Eleven", (0..11).map(|_| a).collect()),
    ] {
        expect_invalid(
            store.create_bot_group_thread(user.id, name, &members).await,
            ErrorCode::InvalidBotGroup,
        )?;
    }
    assert_eq!(
        db.count("SELECT count(*) FROM threads WHERE kind = 'bot_group'")
            .await?,
        0
    );

    let group = store
        .create_bot_group_thread(user.id, "  Crew  ", &[a, b])
        .await?;
    assert_eq!(group.kind, ThreadKind::BotGroup);
    assert_eq!(group.title, "Crew");
    assert_eq!(group.assistant_id, None);
    assert_eq!(
        group
            .member_assistant_ids
            .iter()
            .copied()
            .collect::<HashSet<_>>(),
        HashSet::from([a, b])
    );
    db.teardown().await
}

#[tokio::test]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn thread_head_is_one_consistent_snapshot_of_run_and_queue_state() -> TestResult {
    let db = db!();
    let store = db.store();
    let user = create_user(store, "head").await?;
    let thread = direct_thread(store, user.id).await?;

    let empty = store.get_thread_head(user.id, thread.id).await?;
    assert!(empty.latest_run.is_none());
    assert_none(&empty.bot_runs);
    let empty_queue = empty.queue_revision.clone();

    let (first, attempt) = start_run(store, human_turn(user.id, thread.id, "one")).await?;
    let queued = store
        .enqueue_run(human_turn(user.id, thread.id, "two"))
        .await?;
    let background = store
        .enqueue_run(EnqueueRunInput {
            background: true,
            ..human_turn(user.id, thread.id, "alongside")
        })
        .await?;
    let head = store.get_thread_head(user.id, thread.id).await?;
    let latest = head.latest_run.ok_or("latest run")?;
    assert_eq!((latest.run_id, latest.status), (first, RunStatus::Running));
    assert_eq!(head.thread.active_run_id, Some(first));
    assert_eq!(
        head.thread.queued_count, 1,
        "background runs are not part of the chat queue"
    );
    assert_ne!(head.queue_revision, empty_queue);
    assert!(
        head.bot_runs.is_empty(),
        "direct threads carry no Bot run heads"
    );
    assert_eq!(head.history_revision, head.thread.updated_at.to_rfc3339());

    // The queue revision is a stable digest: unchanged by reads, changed by queue edits.
    let again = store.get_thread_head(user.id, thread.id).await?;
    assert_eq!(again.queue_revision, head.queue_revision);
    complete(store, first, attempt, Some("done")).await?;
    let claimed = store
        .claim_next_run(thread.id, false)
        .await?
        .ok_or("second turn")?;
    assert_eq!(claimed.snapshot.run_id, queued.run_id);
    let drained = store.get_thread_head(user.id, thread.id).await?;
    assert_ne!(
        drained.queue_revision, head.queue_revision,
        "the chat queue changed"
    );
    assert!(drained.thread.updated_at > head.thread.updated_at);
    assert!(!background.holds_thread);

    expect_not_found(store.get_thread_head(UserId::new_v7(), thread.id).await)?;
    db.teardown().await
}

#[tokio::test]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn bot_thread_heads_surface_parked_and_background_runs() -> TestResult {
    let db = db!();
    let store = db.store();
    let user = create_user(store, "bothead").await?;
    let bot = new_bot(store, user.id, "Parker").await?;
    let thread = bot.assistant.direct_thread_id.ok_or("thread")?;

    let (parked, attempt) = start_run(store, bot_turn(user.id, &bot, "ask")?).await?;
    let prompt = waiting_prompt("Which file?");
    park(store, parked, attempt, &prompt).await?;
    let background = store
        .enqueue_run(EnqueueRunInput {
            background: true,
            assistant_id: Some(bot.assistant.id),
            ..human_turn(user.id, thread, "routine work")
        })
        .await?;

    let head = store.get_thread_head(user.id, thread).await?;
    // A parked durable run no longer owns the thread, so it is not the "latest" foreground run
    // but it must still be reachable through its Bot run head with the open prompt.
    assert!(head.latest_run.is_none());
    let ids: HashSet<_> = head.bot_runs.iter().map(|r| r.run_id).collect();
    assert_eq!(ids, HashSet::from([parked, background.run_id]));
    let parked_head = head
        .bot_runs
        .iter()
        .find(|r| r.run_id == parked)
        .ok_or("parked head")?;
    assert_eq!(parked_head.waiting_prompt.as_ref(), Some(&prompt));
    assert_eq!(parked_head.status, RunStatus::WaitingUser);
    assert!(
        head.bot_runs
            .iter()
            .any(|r| r.background && r.status == RunStatus::Queued),
        "queued background runs are visible to Bot clients"
    );
    db.teardown().await
}

#[tokio::test]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn concurrent_thread_heads_never_observe_torn_state() -> TestResult {
    let db = db!();
    let store = db.store();
    let user = create_user(store, "torn").await?;
    let thread = direct_thread(store, user.id).await?;
    let queued = store
        .enqueue_run(human_turn(user.id, thread.id, "flip"))
        .await?;
    let run = queued.run_id;
    let empty_queue = md5_of_empty(&db).await?;

    // The writer flips one run between queued and running while readers take heads. Each head
    // is a single REPEATABLE READ snapshot, so the run status, the thread's embedded status and
    // the queue digest must always agree with each other.
    let writer_pool = db.pool().clone();
    let writer = tokio::spawn(async move {
        for round in 0..150 {
            let status = if round % 2 == 0 { "running" } else { "queued" };
            sqlx::query("UPDATE runs SET status = $2::run_status WHERE id = $1")
                .bind(run.as_uuid())
                .bind(status)
                .execute(&writer_pool)
                .await?;
        }
        Ok::<_, sqlx::Error>(())
    });
    for _ in 0..150 {
        let head = store.get_thread_head(user.id, thread.id).await?;
        let latest = head.latest_run.ok_or("one run always exists")?;
        assert_eq!(head.thread.latest_run_status, Some(latest.status));
        let queued_now = latest.status == RunStatus::Queued;
        assert_eq!(queued_now, head.thread.queued_count == 1);
        assert_eq!(queued_now, head.queue_revision != empty_queue);
    }
    writer.await??;
    db.teardown().await
}

async fn md5_of_empty(db: &TestDb) -> TestResult<String> {
    Ok(sqlx::query_scalar("SELECT md5('')")
        .fetch_one(db.pool())
        .await?)
}

// ═══ Runs, canonical history and visible projections ════════════════════════

#[tokio::test]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn enqueue_is_atomic_and_scoped_to_the_thread_owner() -> TestResult {
    let db = db!();
    let store = db.store();
    let owner = create_user(store, "owner").await?;
    let intruder = create_user(store, "intruder").await?;
    let thread = direct_thread(store, owner.id).await?;

    expect_not_found(
        store
            .enqueue_run(human_turn(intruder.id, thread.id, "hi"))
            .await,
    )?;
    // An unknown model reference violates a foreign key: neither the run nor its input stays.
    let bad_model = EnqueueRunInput {
        model_id: Some(ochi_protocol::ids::ModelId::new_v7()),
        ..human_turn(owner.id, thread.id, "hi")
    };
    assert!(store.enqueue_run(bad_model).await.is_err());
    assert_eq!(db.count("SELECT count(*) FROM runs").await?, 0);
    assert_eq!(db.count("SELECT count(*) FROM run_inputs").await?, 0);

    let queued = store
        .enqueue_run(human_turn(owner.id, thread.id, "durable"))
        .await?;
    assert_eq!(queued.phase, RunPhase::Queued);
    assert!(queued.holds_thread && !queued.background);
    let background = store
        .enqueue_run(EnqueueRunInput {
            background: true,
            ..human_turn(owner.id, thread.id, "side")
        })
        .await?;
    assert!(!background.holds_thread && background.background);
    assert_eq!(db.count("SELECT count(*) FROM runs").await?, 2);
    assert_eq!(db.count("SELECT count(*) FROM run_inputs").await?, 2);
    let stored: String = sqlx::query_scalar("SELECT message FROM run_inputs WHERE run_id = $1")
        .bind(queued.run_id.as_uuid())
        .fetch_one(db.pool())
        .await?;
    assert_eq!(stored, "durable");
    db.teardown().await
}

#[tokio::test]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn claims_are_fifo_attempt_fenced_and_hold_a_single_thread_slot() -> TestResult {
    let db = db!();
    let store = db.store();
    let user = create_user(store, "claims").await?;
    let thread = direct_thread(store, user.id).await?;
    let first = store
        .enqueue_run(human_turn(user.id, thread.id, "one"))
        .await?;
    let second = store
        .enqueue_run(human_turn(user.id, thread.id, "two"))
        .await?;

    let claimed = store
        .claim_next_run(thread.id, false)
        .await?
        .ok_or("first")?;
    assert_eq!(
        claimed.snapshot.run_id, first.run_id,
        "oldest queued run first"
    );
    assert_eq!(claimed.attempt, 1);
    assert_eq!(claimed.snapshot.phase, RunPhase::Running);
    assert_eq!(claimed.pending_message.as_deref(), Some("one"));
    assert!(
        store.claim_next_run(thread.id, false).await?.is_none(),
        "one foreground run per thread"
    );

    // A zombie executor holding an old attempt can neither checkpoint nor complete the run.
    expect_conflict(
        checkpoint(store, first.run_id, 99, &RunPhase::Running).await,
        ErrorCode::Conflict,
    )?;
    let stale = store
        .complete_run(CompleteRunInput {
            run_id: first.run_id,
            attempt: 99,
            outcome: &TerminalOutcome::Completed,
            items: &[],
            artifacts: &[],
            usage: &TokenUsage::default(),
            decisions: &[],
            final_assistant_text: Some("zombie"),
        })
        .await;
    expect_conflict(stale, ErrorCode::Conflict)?;
    assert_eq!(
        db.count("SELECT count(*) FROM messages").await?,
        0,
        "zombie wrote nothing"
    );

    let current = checkpoint(store, first.run_id, 1, &RunPhase::Running).await?;
    assert_eq!(
        current.seq,
        claimed.snapshot.seq + 1,
        "every checkpoint advances seq"
    );

    complete(store, first.run_id, 1, None).await?;
    expect_conflict(
        checkpoint(store, first.run_id, 1, &RunPhase::Running).await,
        ErrorCode::Conflict,
    )?;
    complete_again_is_refused(store, first.run_id).await?;

    let next = store
        .claim_next_run(thread.id, false)
        .await?
        .ok_or("second")?;
    assert_eq!(next.snapshot.run_id, second.run_id);
    db.teardown().await
}

async fn checkpoint(
    store: &Store,
    run: RunId,
    attempt: i64,
    phase: &RunPhase,
) -> ochi_store::StoreResult<ochi_protocol::api::RunSnapshotDto> {
    store
        .checkpoint_run(RunCheckpointUpdate {
            run_id: run,
            attempt,
            phase,
            items: &[],
            artifacts: &[],
            usage: &TokenUsage::default(),
            decisions: &[],
            checkpoint: None,
            computer_granted: false,
            holds_thread: true,
        })
        .await
}

async fn complete_again_is_refused(store: &Store, run: RunId) -> TestResult {
    let again = store
        .complete_run(CompleteRunInput {
            run_id: run,
            attempt: 1,
            outcome: &TerminalOutcome::Completed,
            items: &[],
            artifacts: &[],
            usage: &TokenUsage::default(),
            decisions: &[],
            final_assistant_text: Some("twice"),
        })
        .await;
    expect_conflict(again, ErrorCode::Conflict)
}

#[tokio::test]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn background_runs_claim_independently_of_the_chat_slot() -> TestResult {
    let db = db!();
    let store = db.store();
    let user = create_user(store, "background").await?;
    let thread = direct_thread(store, user.id).await?;
    let (foreground, _) = start_run(store, human_turn(user.id, thread.id, "chat")).await?;
    let side = store
        .enqueue_run(EnqueueRunInput {
            background: true,
            ..human_turn(user.id, thread.id, "alongside")
        })
        .await?;

    assert!(
        store.claim_next_run(thread.id, false).await?.is_none(),
        "the background run is not claimable as a chat turn"
    );
    let claimed = store
        .claim_next_run(thread.id, true)
        .await?
        .ok_or("background")?;
    assert_eq!(claimed.snapshot.run_id, side.run_id);
    assert!(claimed.snapshot.background && !claimed.snapshot.holds_thread);
    assert_eq!(run_status(store, foreground).await?, RunStatus::Running);
    let head = store.get_thread(user.id, thread.id).await?;
    assert_eq!(
        head.active_run_id,
        Some(foreground),
        "only the chat turn owns the slot"
    );
    db.teardown().await
}

#[tokio::test]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn concurrent_claimers_never_double_book_a_thread() -> TestResult {
    let db = db!();
    let store = db.store();
    let user = create_user(store, "race").await?;
    let thread = direct_thread(store, user.id).await?;
    for n in 0..4 {
        store
            .enqueue_run(human_turn(user.id, thread.id, &format!("turn {n}")))
            .await?;
    }

    let claimers: Vec<_> = (0..8)
        .map(|_| {
            let store = store.clone();
            let thread_id = thread.id;
            tokio::spawn(async move { store.claim_next_run(thread_id, false).await })
        })
        .collect();
    let mut won = 0;
    for claimer in claimers {
        match claimer.await? {
            Ok(Some(_)) => won += 1,
            // Losing the race is either a no-op or the unique-slot index reporting ThreadBusy.
            Ok(None) | Err(StoreError::Conflict(ErrorCode::ThreadBusy)) => {}
            Err(other) => return Err(format!("unexpected claim failure: {other:?}").into()),
        }
    }
    assert_eq!(won, 1, "exactly one claimer owns the slot");
    assert_eq!(
        db.count("SELECT count(*) FROM runs WHERE status = 'running'")
            .await?,
        1
    );
    assert_eq!(
        db.count("SELECT count(*) FROM runs WHERE status = 'queued'")
            .await?,
        3
    );
    db.teardown().await
}

#[tokio::test]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn completion_publishes_one_visible_message_and_consumes_the_input() -> TestResult {
    let db = db!();
    let store = db.store();
    let user = create_user(store, "visible").await?;
    let thread = direct_thread(store, user.id).await?;
    store
        .append_message(NewMessage {
            thread_id: thread.id,
            run_id: None,
            sender_assistant_id: None,
            role: MessageRole::User,
            content: "question",
            model_id: None,
            model_name: "",
            effort: "",
            attachments: &[],
        })
        .await?;
    let (run, attempt) = start_run(store, human_turn(user.id, thread.id, "question")).await?;
    let before = store.get_thread(user.id, thread.id).await?.updated_at;
    let tool = tool_item("r1", "files_read");
    store
        .complete_run(CompleteRunInput {
            run_id: run,
            attempt,
            outcome: &TerminalOutcome::Completed,
            items: &[tool, text_item("r1", "answer")],
            artifacts: &[],
            usage: &TokenUsage {
                total_tokens: Some(42),
                ..TokenUsage::default()
            },
            decisions: &[],
            final_assistant_text: Some("answer"),
        })
        .await?;

    assert_eq!(
        db.count("SELECT count(*) FROM run_inputs").await?,
        0,
        "input consumed"
    );
    assert!(store.get_thread(user.id, thread.id).await?.updated_at > before);
    let messages = store.list_messages(thread.id, 50).await?;
    let roles: Vec<_> = messages.iter().map(|m| m.role).collect();
    assert_eq!(roles, [MessageRole::User, MessageRole::Assistant]);
    let reply = &messages[1];
    assert_eq!(
        (reply.content.as_str(), reply.run_id),
        ("answer", Some(run))
    );
    assert_eq!(reply.run_status, Some(RunStatus::Completed));
    assert_eq!((reply.step_count, reply.has_process), (1, true));
    assert_eq!(store.get_run(run).await?.usage.total_tokens, Some(42));

    // The assistant projection is unique per run at the database level.
    let duplicate = sqlx::query(
        "INSERT INTO messages (thread_id, run_id, role, content) VALUES ($1, $2, 'assistant', 'x')",
    )
    .bind(thread.id.as_uuid())
    .bind(run.as_uuid())
    .execute(db.pool())
    .await;
    assert!(matches!(
        duplicate,
        Err(sqlx::Error::Database(ref e)) if e.code().as_deref() == Some("23505")
    ));
    db.teardown().await
}

fn text_item(round: &str, text: &str) -> ochi_protocol::domain::RunItem {
    use ochi_protocol::domain::{ItemBody, ItemState, TextPhase};
    use ochi_protocol::ids::{OccurrenceId, RoundId};
    ochi_protocol::domain::RunItem {
        id: OccurrenceId::from_raw(format!("{round}/text")),
        seq: 2,
        source_id: format!("{round}/text-0"),
        round_id: RoundId::from_raw(round),
        state: ItemState::Completed,
        body: ItemBody::Text {
            phase: TextPhase::Final,
            text: text.to_owned(),
        },
    }
}

fn tool_item(round: &str, name: &str) -> ochi_protocol::domain::RunItem {
    use ochi_protocol::domain::{ItemBody, ItemState, ToolStepOutcome, ToolStepStatus};
    use ochi_protocol::ids::{OccurrenceId, RoundId};
    ochi_protocol::domain::RunItem {
        id: OccurrenceId::from_raw(format!("{round}/tool")),
        seq: 1,
        source_id: format!("{round}/call-1"),
        round_id: RoundId::from_raw(round),
        state: ItemState::Completed,
        body: ItemBody::Tool {
            name: name.to_owned(),
            status: ToolStepStatus::Completed,
            outcome: Some(ToolStepOutcome::Success),
            arguments: Some(json!({ "path": "a.txt" })),
            output: Some("ok".to_owned()),
            screenshot_artifact_id: None,
            duration_ms: Some(7),
        },
    }
}

#[tokio::test]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn checkpoints_round_trip_every_run_projection_field() -> TestResult {
    let db = db!();
    let store = db.store();
    let user = create_user(store, "cp").await?;
    let thread = direct_thread(store, user.id).await?;
    let (run, attempt) = start_run(store, human_turn(user.id, thread.id, "go")).await?;
    let items = [tool_item("r1", "files_read"), text_item("r1", "partial")];
    let usage = TokenUsage {
        input_tokens: Some(10),
        output_tokens: Some(5),
        total_tokens: Some(15),
        ..TokenUsage::default()
    };
    let write = |phase: RunPhase, holds_thread: bool, granted: bool| {
        let items = items.clone();
        let usage = usage.clone();
        async move {
            store
                .checkpoint_run(RunCheckpointUpdate {
                    run_id: run,
                    attempt,
                    phase: &phase,
                    items: &items,
                    artifacts: &[],
                    usage: &usage,
                    decisions: &[],
                    checkpoint: None,
                    computer_granted: granted,
                    holds_thread,
                })
                .await
        }
    };

    let prompt = waiting_prompt("Allow?");
    let waiting = write(
        RunPhase::WaitingUser {
            prompt: prompt.clone(),
        },
        true,
        true,
    )
    .await?;
    assert_eq!(waiting.phase, RunPhase::WaitingUser { prompt });
    assert_eq!(waiting.items, items);
    assert_eq!(waiting.usage, usage);
    assert!(waiting.computer_granted);
    // Resuming clears the prompt; a queue wait records its resource; cancelling its actor.
    let resumed = write(RunPhase::Running, true, true).await?;
    assert_eq!(resumed.phase, RunPhase::Running);
    assert_eq!(
        db.count(&format!(
            "SELECT count(*) FROM runs WHERE id = '{run}' AND waiting_prompt IS NULL"
        ))
        .await?,
        1
    );
    let queued_for = write(
        RunPhase::WaitingResource {
            resource: "desktop:c1".to_owned(),
        },
        true,
        true,
    )
    .await?;
    assert_eq!(
        queued_for.phase,
        RunPhase::WaitingResource {
            resource: "desktop:c1".to_owned()
        }
    );
    let cancelling = write(
        RunPhase::Cancelling {
            actor: CancelActor::Timeout,
        },
        true,
        true,
    )
    .await?;
    assert_eq!(
        cancelling.phase,
        RunPhase::Cancelling {
            actor: CancelActor::Timeout
        }
    );
    assert_eq!(cancelling.seq, waiting.seq + 3);

    // Failure keeps its public code and localized message.
    let failed = store
        .complete_run(CompleteRunInput {
            run_id: run,
            attempt,
            outcome: &TerminalOutcome::Failed {
                code: ErrorCode::ModelContext,
                message: "too long".to_owned(),
                params: None,
            },
            items: &items,
            artifacts: &[],
            usage: &usage,
            decisions: &[],
            final_assistant_text: None,
        })
        .await?;
    assert_eq!(
        failed.phase,
        RunPhase::Terminal {
            outcome: TerminalOutcome::Failed {
                code: ErrorCode::ModelContext,
                message: "too long".to_owned(),
                params: None,
            }
        }
    );
    assert_eq!(
        db.count("SELECT count(*) FROM messages").await?,
        0,
        "no text, no projection"
    );
    db.teardown().await
}

#[tokio::test]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn cancellation_and_completion_respect_the_first_committed_transition() -> TestResult {
    let db = db!();
    let store = db.store();
    let user = create_user(store, "owner").await?;
    let other_user = create_user(store, "other").await?;
    let thread = direct_thread(store, user.id).await?;
    let (run, attempt) = start_run(store, human_turn(user.id, thread.id, "stop")).await?;

    expect_not_found(
        store
            .request_run_cancellation(other_user.id, run, CancelActor::User)
            .await,
    )?;
    let RunCancellation::Cancelling { snapshot, .. } = store
        .request_run_cancellation(user.id, run, CancelActor::System)
        .await?
    else {
        return Err("expected cancellation of the claimed attempt".into());
    };
    assert!(snapshot.holds_thread);
    assert!(store.claim_next_run(thread.id, false).await?.is_none());
    expect_conflict(
        checkpoint(store, run, attempt, &RunPhase::Running).await,
        ErrorCode::Conflict,
    )?;

    let input = CompleteRunInput {
        run_id: run,
        attempt,
        outcome: &TerminalOutcome::Completed,
        items: &[text_item("r1", "visible output")],
        artifacts: &[],
        usage: &TokenUsage::default(),
        decisions: &[],
        final_assistant_text: Some("visible output"),
    };
    let cancelled = store.finish_claimed_run(input).await?;
    assert_eq!(
        cancelled.phase,
        RunPhase::Terminal {
            outcome: TerminalOutcome::Cancelled {
                actor: CancelActor::System
            },
        }
    );
    assert_eq!(cancelled.items, [text_item("r1", "visible output")]);
    assert!(!cancelled.holds_thread);
    assert_eq!(db.count("SELECT count(*) FROM run_inputs").await?, 0);
    assert_eq!(db.count("SELECT count(*) FROM messages").await?, 0);

    let (run, attempt) = start_run(store, human_turn(user.id, thread.id, "finish")).await?;
    complete(store, run, attempt, Some("finished output")).await?;
    let RunCancellation::AlreadyTerminal(completed) = store
        .request_run_cancellation(user.id, run, CancelActor::User)
        .await?
    else {
        return Err("expected the committed completion".into());
    };
    assert_eq!(
        completed.phase,
        RunPhase::Terminal {
            outcome: TerminalOutcome::Completed
        }
    );
    assert_eq!(db.count("SELECT count(*) FROM messages").await?, 1);
    db.teardown().await
}

fn canonical(
    thread: ThreadId,
    run: Option<RunId>,
    payload: &Value,
    staged: bool,
) -> NewCanonicalMessage<'_> {
    NewCanonicalMessage {
        thread_id: thread,
        run_id: run,
        round_id: "r1",
        provider_id: None,
        model_id: None,
        payload,
        staged,
    }
}

#[tokio::test]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn canonical_provider_history_is_separate_from_visible_messages() -> TestResult {
    let db = db!();
    let store = db.store();
    let user = create_user(store, "split").await?;
    let thread = direct_thread(store, user.id).await?;
    let (run, _) = start_run(store, human_turn(user.id, thread.id, "q")).await?;

    let user_turn = json!({ "role": "user", "content": "q" });
    let tool_call =
        json!({ "role": "assistant", "tool_calls": [{ "id": "c1", "name": "files_read" }] });
    let tool_result =
        json!({ "role": "tool", "tool_call_id": "c1", "content": "SECRET provider-only payload" });
    for payload in [&user_turn, &tool_call, &tool_result] {
        store
            .append_canonical_message(canonical(thread.id, Some(run), payload, false))
            .await?;
    }
    store
        .append_message(NewMessage {
            thread_id: thread.id,
            run_id: Some(run),
            sender_assistant_id: None,
            role: MessageRole::User,
            content: "q",
            model_id: None,
            model_name: "",
            effort: "",
            attachments: &[],
        })
        .await?;

    // The visible projection never leaks provider/tool plumbing...
    let visible = store.list_messages(thread.id, 50).await?;
    assert_eq!(visible.len(), 1);
    assert!(!format!("{visible:?}").contains("SECRET"));
    // ...and the canonical log keeps the complete exchange in append order.
    let canonical_rows = store.list_canonical_messages(thread.id, None).await?;
    assert_eq!(
        canonical_rows
            .iter()
            .map(|m| m.payload["role"].clone())
            .collect::<Vec<_>>(),
        [json!("user"), json!("assistant"), json!("tool")]
    );
    assert!(canonical_rows.windows(2).all(|w| w[0].seq < w[1].seq));
    let cursor = canonical_rows[1].seq;
    assert_eq!(
        store
            .list_canonical_messages(thread.id, Some(cursor))
            .await?
            .len(),
        1
    );

    // Editing the visible projection cannot rewrite what the provider saw.
    db.exec("DELETE FROM messages").await?;
    assert_eq!(
        store.list_canonical_messages(thread.id, None).await?.len(),
        3
    );
    db.exec("UPDATE canonical_messages SET archived = true WHERE seq = (SELECT min(seq) FROM canonical_messages)")
        .await?;
    assert_eq!(
        store.list_canonical_messages(thread.id, None).await?.len(),
        2,
        "archived rows are hidden"
    );
    db.teardown().await
}

#[tokio::test]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn staged_segments_of_private_runs_publish_atomically_in_commit_order() -> TestResult {
    let db = db!();
    let store = db.store();
    let user = create_user(store, "staged").await?;
    let bot = new_bot(store, user.id, "Private").await?;
    let thread = bot.assistant.direct_thread_id.ok_or("thread")?;
    let (chat, _) = start_run(store, bot_turn(user.id, &bot, "chat")?).await?;
    let private = store
        .enqueue_run(EnqueueRunInput {
            background: true,
            assistant_id: Some(bot.assistant.id),
            ..human_turn(user.id, thread, "private work")
        })
        .await?;
    store
        .claim_next_run(thread, true)
        .await?
        .ok_or("background claim")?;

    let message = |text: &str| json!({ "role": "assistant", "content": text });
    let (c1, p1, p2, c2) = (
        message("chat-1"),
        message("private-1"),
        message("private-2"),
        message("chat-2"),
    );
    store
        .append_canonical_message(canonical(thread, Some(chat), &c1, false))
        .await?;
    store
        .mark_run_admitted(thread, private.run_id, true)
        .await?;
    store
        .append_canonical_message(canonical(thread, Some(private.run_id), &p1, true))
        .await?;
    store
        .append_canonical_message(canonical(thread, Some(private.run_id), &p2, true))
        .await?;
    let chat2 = store
        .append_canonical_message(canonical(thread, Some(chat), &c2, false))
        .await?;

    let contents = |rows: Vec<ochi_store::messages::CanonicalMessage>| {
        rows.into_iter()
            .map(|r| r.payload["content"].as_str().unwrap_or_default().to_owned())
            .collect::<Vec<_>>()
    };
    // While staged, the private segment is invisible to every reader of the thread.
    assert_eq!(
        contents(store.run_history(thread, private.run_id, false).await?),
        ["chat-1", "private-1", "private-2"]
    );
    assert_eq!(
        contents(store.run_history(thread, private.run_id, true).await?),
        ["private-1", "private-2"]
    );
    assert_eq!(
        contents(store.list_canonical_messages(thread, None).await?),
        ["chat-1", "chat-2"]
    );
    assert_eq!(
        store.publish_staged_canonical_segment(thread, chat).await?,
        0,
        "nothing staged for chat"
    );

    // Publication appends the whole segment after everything committed so far, in one step.
    assert_eq!(
        store
            .publish_staged_canonical_segment(thread, private.run_id)
            .await?,
        2
    );
    let published = store.list_canonical_messages(thread, None).await?;
    assert_eq!(
        contents(published.clone()),
        ["chat-1", "chat-2", "private-1", "private-2"],
        "segment order is publication order, not creation order"
    );
    assert!(
        published[2].published_seq.is_some()
            && published[2].published_seq < published[3].published_seq
    );
    assert!(published.iter().all(|m| !m.staged));
    assert_eq!(
        contents(
            store
                .list_canonical_messages(thread, Some(chat2.seq))
                .await?
        ),
        ["private-1", "private-2"]
    );
    assert_eq!(
        store
            .publish_staged_canonical_segment(thread, private.run_id)
            .await?,
        0,
        "idempotent"
    );
    db.teardown().await
}

#[tokio::test]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn turns_appended_after_publication_stay_after_the_whole_segment() -> TestResult {
    let db = db!();
    let store = db.store();
    let user = create_user(store, "collide").await?;
    let bot = new_bot(store, user.id, "Collider").await?;
    let thread = bot.assistant.direct_thread_id.ok_or("thread")?;
    let (chat, _) = start_run(store, bot_turn(user.id, &bot, "chat")?).await?;
    let private = store
        .enqueue_run(EnqueueRunInput {
            background: true,
            assistant_id: Some(bot.assistant.id),
            ..human_turn(user.id, thread, "private")
        })
        .await?;

    let m = |text: &str| json!({ "role": "assistant", "content": text });
    let (c1, p1, p2, c2, n1, n2) = (m("c1"), m("p1"), m("p2"), m("c2"), m("n1"), m("n2"));
    store
        .append_canonical_message(canonical(thread, Some(chat), &c1, false))
        .await?;
    store
        .append_canonical_message(canonical(thread, Some(private.run_id), &p1, true))
        .await?;
    store
        .append_canonical_message(canonical(thread, Some(private.run_id), &p2, true))
        .await?;
    store
        .append_canonical_message(canonical(thread, Some(chat), &c2, false))
        .await?;
    store
        .publish_staged_canonical_segment(thread, private.run_id)
        .await?;
    // The next two ordinary turns draw seq values equal to the segment's published_seq values.
    store
        .append_canonical_message(canonical(thread, Some(chat), &n1, false))
        .await?;
    store
        .append_canonical_message(canonical(thread, Some(chat), &n2, false))
        .await?;

    let order: Vec<_> = store
        .list_canonical_messages(thread, None)
        .await?
        .into_iter()
        .map(|r| r.payload["content"].as_str().unwrap_or_default().to_owned())
        .collect();
    assert_eq!(order, ["c1", "c2", "p1", "p2", "n1", "n2"]);
    db.teardown().await
}

// ═══ Providers & models ═════════════════════════════════════════════════════

async fn published_chat_ids(store: &Store) -> TestResult<Vec<ochi_protocol::ids::ModelId>> {
    Ok(store
        .list_published_models(ModelKind::Chat)
        .await?
        .into_iter()
        .map(|m| m.model.id)
        .collect())
}

async fn default_chat_ids(store: &Store) -> TestResult<Vec<ochi_protocol::ids::ModelId>> {
    Ok(store
        .list_models()
        .await?
        .into_iter()
        .filter(|m| m.model.is_default)
        .map(|m| m.model.id)
        .collect())
}

#[tokio::test]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn global_model_order_put_is_exact_atomic_and_keeps_unpublished_models_out() -> TestResult {
    let db = db!();
    let store = db.store();
    let provider = seed_provider(store, "http://127.0.0.1:9").await?.provider;
    let a = seed_model(store, &provider, "a", ModelKind::Chat, false)
        .await?
        .id;
    let b = seed_model(store, &provider, "b", ModelKind::Chat, false)
        .await?
        .id;
    let c = seed_model(store, &provider, "c", ModelKind::Chat, false)
        .await?
        .id;
    let embedding = seed_model(store, &provider, "emb", ModelKind::Embedding, false)
        .await?
        .id;
    let mut disabled = model_input(&provider, "off");
    disabled.enabled = false;
    let off = store.save_model(disabled).await?.model.id;

    store.save_model_order(&[c, a, b], Some(b)).await?;
    assert_eq!(published_chat_ids(store).await?, [c, a, b]);
    assert_eq!(
        default_chat_ids(store).await?,
        [b],
        "the default is exactly the chosen one"
    );
    let all = store.list_models().await?;
    let order_of = |id| {
        all.iter()
            .find(|m| m.model.id == id)
            .map(|m| m.model.sort_order)
    };
    assert_eq!(
        [order_of(c), order_of(a), order_of(b)],
        [Some(0), Some(1), Some(2)]
    );
    assert_eq!(
        order_of(off),
        Some(i32::MAX),
        "unpublished models keep their position"
    );
    assert_eq!(order_of(embedding), Some(i32::MAX));

    // Any drift between what the editor showed and what is published is refused wholesale.
    for stale in [
        vec![c, a],
        vec![c, a, b, off],
        vec![c, c, a],
        vec![c, a, b, embedding],
    ] {
        expect_conflict(
            store.save_model_order(&stale, Some(a)).await,
            ErrorCode::ModelOrderChanged,
        )?;
    }
    // The default must be one of the published chat models, and one is required.
    expect_invalid(
        store.save_model_order(&[a, b, c], Some(embedding)).await,
        ErrorCode::ModelSelectionInvalid,
    )?;
    expect_invalid(
        store.save_model_order(&[a, b, c], None).await,
        ErrorCode::ModelSelectionInvalid,
    )?;
    assert_eq!(
        published_chat_ids(store).await?,
        [c, a, b],
        "failed writes changed nothing"
    );
    assert_eq!(default_chat_ids(store).await?, [b]);

    // Reordering is a plain overwrite, not an append.
    store.save_model_order(&[a, b, c], Some(a)).await?;
    assert_eq!(published_chat_ids(store).await?, [a, b, c]);
    assert_eq!(default_chat_ids(store).await?, [a]);
    db.teardown().await
}

#[tokio::test]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn saving_a_default_chat_model_demotes_the_previous_default_atomically() -> TestResult {
    let db = db!();
    let store = db.store();
    let provider = seed_provider(store, "http://127.0.0.1:9").await?.provider;
    let first = seed_model(store, &provider, "first", ModelKind::Chat, true)
        .await?
        .id;
    let second = seed_model(store, &provider, "second", ModelKind::Chat, true)
        .await?
        .id;
    assert_eq!(default_chat_ids(store).await?, [second]);

    // Only chat models can be default; the refusal must not demote the current default.
    let mut image = model_input(&provider, "painter");
    image.kind = ModelKind::Image;
    image.is_default = true;
    expect_invalid(store.save_model(image).await, ErrorCode::ModelKindInvalid)?;
    assert_eq!(default_chat_ids(store).await?, [second]);

    // Concurrent administrators racing for the slot still leave exactly one default.
    let racers: Vec<_> = (0..6)
        .map(|n| {
            let store = store.clone();
            let provider = provider.clone();
            tokio::spawn(async move {
                let name = format!("racer-{n}");
                let mut input = model_input(&provider, &name);
                input.is_default = true;
                store.save_model(input).await.map(|m| m.model.id)
            })
        })
        .collect();
    let mut created = HashSet::new();
    for racer in racers {
        created.insert(racer.await??);
    }
    let defaults = default_chat_ids(store).await?;
    assert_eq!(defaults.len(), 1);
    assert!(created.contains(&defaults[0]));
    assert!(!defaults.contains(&first));
    db.teardown().await
}

#[tokio::test]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn chat_model_resolution_prefers_selection_then_default_then_global_order() -> TestResult {
    let db = db!();
    let store = db.store();
    expect_invalid(
        store.resolve_chat_model(None).await,
        ErrorCode::DefaultChatModelRequired,
    )?;

    let provider = seed_provider(store, "http://127.0.0.1:9").await?.provider;
    let m1 = seed_model(store, &provider, "m1", ModelKind::Chat, false)
        .await?
        .id;
    let m2 = seed_model(store, &provider, "m2", ModelKind::Chat, true)
        .await?
        .id;
    let m3 = seed_model(store, &provider, "m3", ModelKind::Chat, false)
        .await?
        .id;

    let resolve = |preferred| async move {
        store
            .resolve_chat_model(preferred)
            .await
            .map(|m| m.model.id)
    };
    assert_eq!(resolve(None).await?, m2, "administrator default");
    assert_eq!(resolve(Some(m3)).await?, m3, "a published preference wins");
    // A preference that stopped being published silently yields to the default.
    let mut off = model_input(&provider, "m3");
    off.id = Some(m3);
    off.enabled = false;
    store.save_model(off).await?;
    assert_eq!(resolve(Some(m3)).await?, m2);
    expect_invalid(
        store.get_published_model(m3, ModelKind::Chat).await,
        ErrorCode::ModelUnavailable,
    )?;

    // Without a default the first model in global order is used.
    store.save_model_order(&[m2, m1], Some(m2)).await?;
    let mut demote = model_input(&provider, "m2");
    demote.id = Some(m2);
    store.save_model(demote).await?;
    assert_none(&default_chat_ids(store).await?);
    assert_eq!(resolve(None).await?, m2, "m2 now has the lowest sort order");
    store.save_model_order(&[m1, m2], Some(m1)).await?;
    assert_eq!(resolve(None).await?, m1);

    // A disabled provider unpublishes everything it owns.
    let mut disable = ochi_store::providers::SaveProviderInput {
        id: Some(provider.id),
        name: "QA provider",
        protocol: ochi_protocol::domain::ProviderProtocol::OpenAi,
        base_url: "http://127.0.0.1:9",
        api_key: None,
        enabled: false,
        headers: &json!({}),
        timeout_seconds: 30,
        discover_models: false,
        allow_no_key: false,
        catalog_provider_id: "",
    };
    store.save_provider(disable.clone()).await?;
    expect_invalid(
        store.resolve_chat_model(None).await,
        ErrorCode::DefaultChatModelRequired,
    )?;
    disable.enabled = true;
    store.save_provider(disable).await?;
    assert_eq!(resolve(None).await?, m1);
    db.teardown().await
}

#[tokio::test]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn bot_model_follows_the_administrator_choice_and_never_falls_back() -> TestResult {
    let db = db!();
    let store = db.store();
    let provider = seed_provider(store, "http://127.0.0.1:9").await?.provider;
    let default = seed_model(store, &provider, "default", ModelKind::Chat, true)
        .await?
        .id;
    let managed = seed_model(store, &provider, "managed", ModelKind::Chat, false)
        .await?
        .id;

    // No explicit Bot model: follow the published default chat model.
    assert_eq!(store.resolve_bot_chat_model().await?.model.id, default);

    let mut settings = store.get_app_settings().await?;
    settings.bot_model_id = Some(managed);
    settings.bot_effort = "high".to_owned();
    let saved = store.save_app_settings(&settings).await?;
    assert_eq!(
        (saved.bot_model_id, saved.bot_effort.as_str()),
        (Some(managed), "high")
    );
    assert_eq!(store.resolve_bot_chat_model().await?.model.id, managed);

    // The chosen model becoming unpublished is an explicit failure, never a silent fallback.
    let mut off = model_input(&provider, "managed");
    off.id = Some(managed);
    off.enabled = false;
    store.save_model(off).await?;
    expect_invalid(
        store.resolve_bot_chat_model().await,
        ErrorCode::ModelUnavailable,
    )?;

    // Deleting it clears the slot (ON DELETE SET NULL), which means "follow the default" again.
    store.delete_model(managed).await?;
    assert_eq!(store.get_app_settings().await?.bot_model_id, None);
    assert_eq!(store.resolve_bot_chat_model().await?.model.id, default);
    expect_not_found(store.delete_model(managed).await)?;
    db.teardown().await
}

#[tokio::test]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn embedding_revision_only_advances_when_the_embedding_target_changes() -> TestResult {
    let db = db!();
    let store = db.store();
    let provider = seed_provider(store, "http://127.0.0.1:9").await?.provider;
    let first = seed_model(store, &provider, "e1", ModelKind::Embedding, false)
        .await?
        .id;
    let second = seed_model(store, &provider, "e2", ModelKind::Embedding, false)
        .await?
        .id;

    let mut settings = store.get_app_settings().await?;
    assert_eq!(settings.embedding_revision, 1);
    settings.system_prompt = "unrelated edit".to_owned();
    assert_eq!(
        store.save_app_settings(&settings).await?.embedding_revision,
        1
    );
    settings.embedding_model_id = Some(first);
    assert_eq!(
        store.save_app_settings(&settings).await?.embedding_revision,
        2
    );
    assert_eq!(
        store.save_app_settings(&settings).await?.embedding_revision,
        2,
        "same target"
    );
    settings.embedding_model_id = Some(second);
    assert_eq!(
        store.save_app_settings(&settings).await?.embedding_revision,
        3
    );
    settings.embedding_model_id = None;
    assert_eq!(
        store.save_app_settings(&settings).await?.embedding_revision,
        4
    );
    db.teardown().await
}

static NO_HEADERS: std::sync::LazyLock<Value> = std::sync::LazyLock::new(|| json!({}));
static BAD_HEADERS: std::sync::LazyLock<Value> = std::sync::LazyLock::new(|| json!({ "x": 1 }));

#[tokio::test]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn provider_secrets_stay_server_side_and_deletion_cascades() -> TestResult {
    let db = db!();
    let store = db.store();
    let created = seed_provider(store, "http://127.0.0.1:9/").await?;
    assert_eq!(
        created.provider.base_url, "http://127.0.0.1:9",
        "trailing slash trimmed"
    );
    assert!(created.provider.has_api_key);
    assert!(
        !format!("{created:?}").contains("sk-qa-fixture"),
        "Debug output is redacted"
    );
    assert!(!serde_json::to_string(&created.provider)?.contains("sk-qa-fixture"));

    let edit = |api_key: Option<&'static str>, timeout: i32, headers: &'static Value| {
        ochi_store::providers::SaveProviderInput {
            id: Some(created.provider.id),
            name: "Renamed",
            protocol: ochi_protocol::domain::ProviderProtocol::Anthropic,
            base_url: "http://127.0.0.1:9",
            api_key,
            enabled: true,
            headers,
            timeout_seconds: timeout,
            discover_models: false,
            allow_no_key: false,
            catalog_provider_id: "",
        }
    };
    // `None` keeps the stored key; an explicit empty string clears it.
    let kept = store.save_provider(edit(None, 30, &NO_HEADERS)).await?;
    assert_eq!(kept.api_key, "sk-qa-fixture");
    assert_eq!(
        kept.provider.protocol,
        ochi_protocol::domain::ProviderProtocol::Anthropic
    );
    assert!(
        !store
            .save_provider(edit(Some(""), 30, &NO_HEADERS))
            .await?
            .provider
            .has_api_key
    );
    for invalid in [
        edit(None, 4, &NO_HEADERS),
        edit(None, 3601, &NO_HEADERS),
        edit(None, 30, &BAD_HEADERS),
    ] {
        expect_invalid(
            store.save_provider(invalid).await,
            ErrorCode::ProviderConfigurationInvalid,
        )?;
    }

    // Deleting a provider removes its models and empties any settings slot pointing at them.
    let model = seed_model(store, &created.provider, "gone", ModelKind::Chat, true)
        .await?
        .id;
    let mut settings = store.get_app_settings().await?;
    settings.title_model_id = Some(model);
    store.save_app_settings(&settings).await?;
    store.delete_provider(created.provider.id).await?;
    assert_none(&store.list_models().await?);
    assert_eq!(store.get_app_settings().await?.title_model_id, None);
    expect_not_found(store.get_provider(created.provider.id).await)?;
    expect_not_found(store.delete_provider(created.provider.id).await)?;
    db.teardown().await
}

#[tokio::test]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn deployment_provider_bootstrap_never_overrides_administrator_edits() -> TestResult {
    let db = db!();
    let store = db.store();
    assert!(
        !store.bootstrap_provider("", "key", "model").await?,
        "incomplete config is ignored"
    );
    assert!(
        store
            .bootstrap_provider("http://127.0.0.1:9/", "sk-env", " gpt-env ")
            .await?
    );
    let provider = store.list_providers().await?.pop().ok_or("provider")?;
    assert_eq!(provider.provider.base_url, "http://127.0.0.1:9");
    let model = store.resolve_chat_model(None).await?;
    assert_eq!(
        (model.model.remote_model.as_str(), model.model.is_default),
        ("gpt-env", true)
    );

    // Once any provider exists, later deployments with different env values change nothing.
    assert!(
        !store
            .bootstrap_provider("http://other:1", "sk-other", "other")
            .await?
    );
    assert_eq!(store.list_providers().await?.len(), 1);
    assert_eq!(store.list_models().await?.len(), 1);
    db.teardown().await
}

#[tokio::test]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn unknown_context_window_uses_positive_storage_with_original_check_and_sanitizes_last_test()
-> TestResult {
    use ochi_protocol::domain::{ProviderProtocol, ReasoningControlKind};
    use ochi_store::providers::{SaveModelInput, SaveProviderInput};

    let db = TestDb::acquire().await?;
    let store = db.store();

    let provider = store
        .save_provider(SaveProviderInput {
            id: None,
            name: "Sync Provider",
            protocol: ProviderProtocol::OpenAi,
            base_url: "https://example.invalid/v1",
            api_key: Some("sk-secret"),
            enabled: true,
            headers: &serde_json::json!({ "x-secret": "top-secret" }),
            timeout_seconds: 60,
            discover_models: true,
            allow_no_key: false,
            catalog_provider_id: "",
        })
        .await?;

    // Original CHECK (context_window > 0) must still reject raw 0 at the SQL boundary.
    let raw_zero = sqlx::query(
        "INSERT INTO models (id, provider_id, name, remote_model, context_window)
         VALUES ($1, $2, 'Raw Zero', 'raw-zero', 0)",
    )
    .bind(ModelId::new_v7().as_uuid())
    .bind(provider.provider.id.as_uuid())
    .execute(store.pool())
    .await;
    assert!(
        raw_zero.is_err(),
        "CHECK (context_window > 0) must reject raw 0"
    );

    // Existing manual model with positive window stays intact.
    let manual = store
        .save_model(SaveModelInput {
            id: None,
            provider_id: provider.provider.id,
            name: "Manual 32k",
            remote_model: "manual-32k",
            kind: ModelKind::Chat,
            source: "custom",
            enabled: true,
            available: true,
            is_default: false,
            context_window: 32_000,
            max_output_tokens: 4_096,
            supports_tools: true,
            supports_vision: false,
            supports_image_generation: false,
            structured_output: false,
            reasoning_kind: ReasoningControlKind::Unknown,
            efforts: &[],
            default_effort: "",
            metadata: &serde_json::json!({}),
        })
        .await?;
    assert_eq!(manual.model.context_window, 32_000);

    // Remote sync with one matched model (128k) and one unknown model (0).
    let report = store
        .sync_provider_models(
            &provider,
            &["matched-128k".to_owned(), "unknown-remote".to_owned()],
            |model, _| {
                if model.model.remote_model == "matched-128k" {
                    model.model.context_window = 128_000;
                    model.model.supports_tools = true;
                }
            },
        )
        .await?;
    assert_eq!(report.imported, 2);

    let models = store.list_models().await?;
    let matched = models
        .iter()
        .find(|m| m.model.remote_model == "matched-128k")
        .ok_or("matched model missing")?;
    assert_eq!(matched.model.context_window, 128_000);
    assert!(matched.model.supports_tools);
    assert!(matched.metadata.get("context_window_unknown").is_none());

    let unknown = models
        .iter()
        .find(|m| m.model.remote_model == "unknown-remote")
        .ok_or("unknown model missing")?;
    assert_eq!(unknown.model.context_window, 0);
    assert!(unknown.metadata.get("context_window_unknown").is_none());

    // Verify raw PostgreSQL row stores positive 64000 + explicit metadata marker.
    let (sql_window, sql_meta): (i32, serde_json::Value) =
        sqlx::query_as("SELECT context_window, metadata FROM models WHERE id = $1")
            .bind(unknown.model.id.as_uuid())
            .fetch_one(store.pool())
            .await?;
    assert_eq!(sql_window, 64_000);
    assert_eq!(sql_meta["context_window_unknown"], true);

    // Catalog refresh: unknown -> matched clears the marker and stores 200k.
    let (updated_count, _) = store
        .refresh_provider_model_metadata(provider.provider.id, |model, _| {
            if model.model.remote_model == "unknown-remote" {
                model.model.context_window = 200_000;
                true
            } else {
                false
            }
        })
        .await?;
    assert_eq!(updated_count, 1);

    let refreshed = store.get_model(unknown.model.id).await?;
    assert_eq!(refreshed.model.context_window, 200_000);
    let (sql_window, sql_meta): (i32, serde_json::Value) =
        sqlx::query_as("SELECT context_window, metadata FROM models WHERE id = $1")
            .bind(unknown.model.id.as_uuid())
            .fetch_one(store.pool())
            .await?;
    assert_eq!(sql_window, 200_000);
    assert!(sql_meta.get("context_window_unknown").is_none());

    // Manual model remains untouched.
    let manual_after = store.get_model(manual.model.id).await?;
    assert_eq!(manual_after.model.context_window, 32_000);

    // save_provider_test / save_model_test allowlist only safe keys.
    store
        .save_provider_test(
            provider.provider.id,
            &serde_json::json!({
                "ok": false,
                "status": 401,
                "error_code": "provider_model_list_rejected",
                "headers": { "authorization": "Bearer sk-secret" },
                "api_key": "sk-secret",
            }),
        )
        .await?;
    let loaded_provider = store.get_provider(provider.provider.id).await?;
    assert_eq!(loaded_provider.last_test["ok"], false);
    assert!(loaded_provider.last_test.get("headers").is_none());
    assert!(loaded_provider.last_test.get("api_key").is_none());

    store
        .save_model_test(
            manual.model.id,
            &serde_json::json!({
                "ok": true,
                "parameter_accepted": true,
                "headers": { "x-api-key": "sk-secret" },
            }),
        )
        .await?;
    let loaded_model = store.get_model(manual.model.id).await?;
    assert_eq!(loaded_model.last_test["ok"], true);
    assert!(loaded_model.last_test.get("headers").is_none());

    db.teardown().await
}

// ═══ Memories: scopes, admission, recall, undo ══════════════════════════════

use ochi_protocol::api::MemoryDto;
use ochi_protocol::domain::{AdmissionKind, MemoryKind, MemoryScope, MemorySource};
use ochi_protocol::ids::{MemoryId, ModelId, ProjectId};
use ochi_store::memories::{
    MEMORY_CONTENT_MAX_BYTES, MemoryFilter, MemoryQueryEmbedding, MemoryRecall, MemoryRecallMode,
    MemoryRecallQuery, MemoryVisibility, SaveMemoryInput,
};

fn user_memory(content: &str) -> SaveMemoryInput<'_> {
    SaveMemoryInput {
        scope: MemoryScope::Account,
        project_id: None,
        assistant_id: None,
        content,
        admission: AdmissionKind::Curated,
        kind: MemoryKind::Fact,
        source: MemorySource::User,
        source_thread_id: None,
        source_run_id: None,
        source_excerpt: "",
        observed_at: None,
        expires_at: None,
    }
}

fn scoped_memory(
    content: &str,
    scope: MemoryScope,
    project: Option<ProjectId>,
    bot: Option<AssistantId>,
) -> SaveMemoryInput<'_> {
    SaveMemoryInput {
        scope,
        project_id: project,
        assistant_id: bot,
        ..user_memory(content)
    }
}

/// An agent/automatic memory carrying provenance from `run` in `thread`.
fn sourced_memory<'a>(
    content: &'a str,
    excerpt: &'a str,
    thread: ThreadId,
    run: RunId,
    source: MemorySource,
) -> SaveMemoryInput<'a> {
    SaveMemoryInput {
        admission: AdmissionKind::Durable,
        source,
        source_thread_id: Some(thread),
        source_run_id: Some(run),
        source_excerpt: excerpt,
        ..user_memory(content)
    }
}

fn contents(items: &[MemoryDto]) -> Vec<&str> {
    items.iter().map(|m| m.content.as_str()).collect()
}

fn sorted(mut items: Vec<&str>) -> Vec<&str> {
    items.sort_unstable();
    items
}

async fn recall(
    store: &Store,
    user: UserId,
    visibility: MemoryVisibility,
    text: &str,
) -> TestResult<MemoryRecall> {
    Ok(store
        .recall_memories(&MemoryRecallQuery {
            user_id: user,
            visibility,
            text,
            embedding: None,
        })
        .await?)
}

async fn memory_revision(db: &TestDb, user: UserId) -> TestResult<i64> {
    db.count(&format!(
        "SELECT memory_revision FROM user_preferences WHERE user_id = '{user}'"
    ))
    .await
}

#[tokio::test]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn user_memories_are_curated_deduplicated_and_validated() -> TestResult {
    let db = db!();
    let store = db.store();
    let user = create_user(store, "writer").await?;
    let other = create_user(store, "other").await?;
    let foreign_project = store.create_project(other.id, "theirs", "").await?.id;

    let saved = store
        .save_memory(user.id, user_memory("I live in Singapore"))
        .await?;
    assert_eq!(
        (saved.admission, saved.source, saved.kind),
        (AdmissionKind::Curated, MemorySource::User, MemoryKind::Fact)
    );
    assert!(!saved.has_embedding && saved.source_excerpt.is_none());
    // Identity is the normalized text: case and whitespace do not create a second memory.
    let again = store
        .save_memory(user.id, user_memory("  i LIVE   in singapore "))
        .await?;
    assert_eq!(again.id, saved.id);
    assert_eq!(db.count("SELECT count(*) FROM memories").await?, 1);
    assert_eq!(
        db.count("SELECT count(*) FROM background_jobs WHERE kind = 'memory_reindex'")
            .await?,
        1,
        "a new memory schedules one reindex"
    );

    for bad in ["", "   ", &"x".repeat(MEMORY_CONTENT_MAX_BYTES + 1)] {
        expect_invalid(
            store.save_memory(user.id, user_memory(bad)).await,
            ErrorCode::MemoryContentInvalid,
        )?;
    }
    expect_invalid(
        store
            .save_memory(
                user.id,
                scoped_memory("p", MemoryScope::Project, None, None),
            )
            .await,
        ErrorCode::BadRequest,
    )?;
    expect_invalid(
        store
            .save_memory(
                user.id,
                scoped_memory("a", MemoryScope::Account, Some(foreign_project), None),
            )
            .await,
        ErrorCode::BadRequest,
    )?;
    expect_not_found(
        store
            .save_memory(
                user.id,
                scoped_memory("steal", MemoryScope::Project, Some(foreign_project), None),
            )
            .await,
    )?;
    expect_not_found(store.get_memory(other.id, saved.id).await)?;
    db.teardown().await
}

#[tokio::test]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn automatic_memories_need_admission_provenance_and_both_memory_gates() -> TestResult {
    let db = db!();
    let store = db.store();
    let user = create_user(store, "auto").await?;
    let thread = direct_thread(store, user.id).await?;
    let (run, attempt) = start_run(
        store,
        human_turn(
            user.id,
            thread.id,
            "I always drink oolong tea in the evening",
        ),
    )
    .await?;
    let agent =
        |content, excerpt| sourced_memory(content, excerpt, thread.id, run, MemorySource::Agent);

    let saved = store
        .save_memory(
            user.id,
            agent("Drinks oolong tea in the evening", "oolong tea"),
        )
        .await?;
    assert_eq!(
        (saved.admission, saved.source),
        (AdmissionKind::Durable, MemorySource::Agent)
    );
    assert_eq!(saved.source_excerpt.as_deref(), Some("oolong tea"));

    // Facts need a durable admission decision and an excerpt the user actually said.
    let mut undecided = agent("Needs admission", "oolong tea");
    undecided.admission = AdmissionKind::Episodic;
    expect_invalid(
        store.save_memory(user.id, undecided).await,
        ErrorCode::MemoryAdmissionRequired,
    )?;
    expect_invalid(
        store
            .save_memory(user.id, agent("Invented", "espresso"))
            .await,
        ErrorCode::MemorySourceInvalid,
    )?;
    expect_invalid(
        store.save_memory(user.id, agent("No excerpt", " ")).await,
        ErrorCode::MemorySourceInvalid,
    )?;
    let mut anonymous = agent("No source", "oolong tea");
    anonymous.source_run_id = None;
    expect_invalid(
        store.save_memory(user.id, anonymous).await,
        ErrorCode::MemorySourceInvalid,
    )?;
    // Automatic extraction only learns from completed turns; agent tools may act mid-run.
    let automatic = || {
        sourced_memory(
            "Auto fact",
            "oolong tea",
            thread.id,
            run,
            MemorySource::Automatic,
        )
    };
    expect_invalid(
        store.save_memory(user.id, automatic()).await,
        ErrorCode::MemorySourceInvalid,
    )?;
    // Completion consumes the pending input, so the visible user turn linked to the run is the
    // remaining evidence of what the user said.
    store
        .append_message(NewMessage {
            thread_id: thread.id,
            run_id: Some(run),
            sender_assistant_id: None,
            role: MessageRole::User,
            content: "I always drink oolong tea in the evening",
            model_id: None,
            model_name: "",
            effort: "",
            attachments: &[],
        })
        .await?;
    complete(store, run, attempt, Some("noted")).await?;
    assert_eq!(
        store.save_memory(user.id, automatic()).await?.source,
        MemorySource::Automatic
    );

    // Scope must match the source conversation.
    let mut wrong_scope = agent("Bot-only note", "oolong tea");
    wrong_scope.scope = MemoryScope::Assistant;
    wrong_scope.assistant_id = Some(store.ensure_main_assistant(user.id).await?.assistant.id);
    expect_invalid(
        store.save_memory(user.id, wrong_scope).await,
        ErrorCode::MemorySourceInvalid,
    )?;
    let project = store.create_project(user.id, "proj", "").await?.id;
    let mut wrong_project = agent("Project note", "oolong tea");
    wrong_project.scope = MemoryScope::Project;
    wrong_project.project_id = Some(project);
    expect_invalid(
        store.save_memory(user.id, wrong_project).await,
        ErrorCode::MemorySourceInvalid,
    )?;

    // Gate 1: a memory-off conversation can never be a source, whatever the account says.
    let private = store
        .create_direct_thread(
            user.id,
            CreateDirectThreadInput {
                memory_enabled: false,
                ..Default::default()
            },
        )
        .await?;
    let (private_run, _) =
        start_run(store, human_turn(user.id, private.id, "I like oolong tea")).await?;
    expect_conflict(
        store
            .save_memory(
                user.id,
                sourced_memory(
                    "Leak",
                    "oolong tea",
                    private.id,
                    private_run,
                    MemorySource::Agent,
                ),
            )
            .await,
        ErrorCode::MemoryChanged,
    )?;
    // Gate 2: the account preference is an upper bound over every conversation.
    let mut prefs = store.get_user_preferences(user.id).await?;
    prefs.memory_enabled = false;
    store.save_user_preferences(user.id, &prefs).await?;
    expect_conflict(
        store
            .save_memory(user.id, agent("Account off", "oolong tea"))
            .await,
        ErrorCode::MemoryChanged,
    )?;
    assert_eq!(
        db.count("SELECT count(*) FROM memories").await?,
        2,
        "nothing leaked in"
    );
    db.teardown().await
}

#[tokio::test]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn bot_memory_is_private_to_its_assistant_scope() -> TestResult {
    let db = db!();
    let store = db.store();
    let user = create_user(store, "botmem").await?;
    let bot = new_bot(store, user.id, "Keeper").await?;
    let other_bot = new_bot(store, user.id, "Other").await?;
    let bot_thread = bot.assistant.direct_thread_id.ok_or("thread")?;
    let (run, _) = start_run(
        store,
        bot_turn(user.id, &bot, "Remember that my pager code is 4242")?,
    )
    .await?;
    let bot_scope = |content, bot_id| {
        let mut input = sourced_memory(
            content,
            "pager code is 4242",
            bot_thread,
            run,
            MemorySource::Agent,
        );
        input.scope = MemoryScope::Assistant;
        input.assistant_id = Some(bot_id);
        input
    };

    let saved = store
        .save_memory(user.id, bot_scope("Pager code is 4242", bot.assistant.id))
        .await?;
    assert_eq!(saved.assistant_id, Some(bot.assistant.id));
    // A Bot conversation can only write its own Bot's collection, never another's or the account's.
    expect_invalid(
        store
            .save_memory(user.id, bot_scope("Wrong bot", other_bot.assistant.id))
            .await,
        ErrorCode::MemorySourceInvalid,
    )?;
    let mut account_write = sourced_memory(
        "Bot writes account",
        "pager code is 4242",
        bot_thread,
        run,
        MemorySource::Agent,
    );
    account_write.scope = MemoryScope::Account;
    expect_invalid(
        store.save_memory(user.id, account_write).await,
        ErrorCode::MemorySourceInvalid,
    )?;
    store
        .save_memory(user.id, user_memory("Account-wide preference for pager"))
        .await?;

    let own = recall(
        store,
        user.id,
        MemoryVisibility::bot(bot.assistant.id),
        "pager",
    )
    .await?;
    assert_eq!(contents(&own.items), ["Pager code is 4242"]);
    assert_none(
        &recall(
            store,
            user.id,
            MemoryVisibility::bot(other_bot.assistant.id),
            "pager",
        )
        .await?
        .items,
    );
    // Ordinary sessions never see a Bot's private collection.
    let session = recall(store, user.id, MemoryVisibility::session(None), "pager").await?;
    assert_eq!(
        contents(&session.items),
        ["Account-wide preference for pager"]
    );
    db.teardown().await
}

#[tokio::test]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn dual_scope_visibility_separates_account_project_and_assistant_memories() -> TestResult {
    let db = db!();
    let store = db.store();
    let user = create_user(store, "scopes").await?;
    let stranger = create_user(store, "stranger").await?;
    let p1 = store.create_project(user.id, "alpha", "").await?.id;
    let p2 = store.create_project(user.id, "beta", "").await?.id;
    let bot = new_bot(store, user.id, "Scoped").await?.assistant.id;

    for input in [
        scoped_memory("scope account note", MemoryScope::Account, None, None),
        scoped_memory("scope alpha note", MemoryScope::Project, Some(p1), None),
        scoped_memory("scope beta note", MemoryScope::Project, Some(p2), None),
        scoped_memory("scope bot note", MemoryScope::Assistant, None, Some(bot)),
    ] {
        store.save_memory(user.id, input).await?;
    }
    store
        .save_memory(stranger.id, user_memory("scope stranger note"))
        .await?;

    let visible = |visibility| {
        let store = store.clone();
        async move {
            let items = recall(&store, user.id, visibility, "scope note")
                .await?
                .items;
            let profile = store.stable_memory_profile(user.id, &visibility).await?;
            assert_eq!(
                sorted(contents(&items)),
                sorted(contents(&profile)),
                "recall and profile agree"
            );
            Ok::<_, Box<dyn std::error::Error + Send + Sync>>(
                items.into_iter().map(|m| m.content).collect::<Vec<_>>(),
            )
        }
    };
    assert_eq!(
        visible(MemoryVisibility::session(None)).await?,
        ["scope account note"]
    );
    let mut alpha = visible(MemoryVisibility::session(Some(p1))).await?;
    alpha.sort();
    assert_eq!(alpha, ["scope account note", "scope alpha note"]);
    assert_eq!(
        visible(MemoryVisibility::bot(bot)).await?,
        ["scope bot note"]
    );

    // Management listings filter by scope and never cross accounts.
    let only_projects = store
        .list_memories(
            user.id,
            &MemoryFilter {
                scope: Some(MemoryScope::Project),
                limit: 50,
                ..Default::default()
            },
        )
        .await?;
    assert_eq!(
        sorted(contents(&only_projects)),
        ["scope alpha note", "scope beta note"]
    );
    let queried = store
        .list_memories(
            user.id,
            &MemoryFilter {
                query: Some("BETA"),
                limit: 50,
                ..Default::default()
            },
        )
        .await?;
    assert_eq!(contents(&queried), ["scope beta note"]);
    let literal = store
        .list_memories(
            user.id,
            &MemoryFilter {
                query: Some("%"),
                limit: 50,
                ..Default::default()
            },
        )
        .await?;
    assert!(
        literal.is_empty(),
        "LIKE wildcards in the query are matched literally"
    );
    assert_eq!(
        store
            .list_memories(
                stranger.id,
                &MemoryFilter {
                    limit: 50,
                    ..Default::default()
                }
            )
            .await?
            .len(),
        1
    );
    db.teardown().await
}

#[tokio::test]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn admission_gates_profiles_and_recall() -> TestResult {
    let db = db!();
    let store = db.store();
    let user = create_user(store, "admit").await?;
    let thread = direct_thread(store, user.id).await?;
    let (run, attempt) = start_run(
        store,
        human_turn(user.id, thread.id, "summarize our chat about kites"),
    )
    .await?;

    let fact = store
        .save_memory(
            user.id,
            user_memory("kite fact: user flies kites on weekends"),
        )
        .await?;
    let mut preference = user_memory("kite preference: prefers diamond kites");
    preference.kind = MemoryKind::Preference;
    store.save_memory(user.id, preference).await?;
    let undecided = store
        .save_memory(
            user.id,
            user_memory("kite fact: unverified claim about box kites"),
        )
        .await?;
    complete(store, run, attempt, Some("done")).await?;
    let mut summary = sourced_memory(
        "kite summary: we discussed kites and wind speeds",
        "",
        thread.id,
        run,
        MemorySource::Automatic,
    );
    summary.kind = MemoryKind::ThreadSummary;
    summary.admission = AdmissionKind::Episodic;
    let summary = store.save_memory(user.id, summary).await?;
    assert_eq!(
        summary.admission,
        AdmissionKind::Episodic,
        "summaries are always episodic"
    );
    // A fact whose admission was never decided must not influence anything.
    sqlx::query("UPDATE memories SET admission = 'episodic' WHERE id = $1")
        .bind(undecided.id.as_uuid())
        .execute(db.pool())
        .await?;

    let visibility = MemoryVisibility::session(None);
    let profile = store.stable_memory_profile(user.id, &visibility).await?;
    assert_eq!(
        contents(&profile),
        [
            "kite preference: prefers diamond kites",
            "kite fact: user flies kites on weekends"
        ],
        "preferences first; summaries and unadmitted facts are not profile material"
    );
    let found = recall(store, user.id, visibility, "kites").await?;
    assert_eq!(found.mode, MemoryRecallMode::Lexical);
    assert!(!found.degraded);
    assert_none(&found.events);
    let found_ids: HashSet<_> = found.items.iter().map(|m| m.id).collect();
    assert!(
        found_ids.contains(&fact.id) && found_ids.contains(&summary.id),
        "summaries recall freely"
    );
    assert!(
        !found_ids.contains(&undecided.id),
        "unadmitted facts never recall"
    );

    // Profile and recall are bounded no matter how many memories qualify.
    for n in 0..20 {
        store
            .save_memory(
                user.id,
                user_memory(&format!("bulk widget fact number {n}")),
            )
            .await?;
    }
    assert_eq!(
        store
            .stable_memory_profile(user.id, &visibility)
            .await?
            .len(),
        8
    );
    assert_eq!(
        recall(store, user.id, visibility, "widget")
            .await?
            .items
            .len(),
        14
    );
    db.teardown().await
}

#[tokio::test]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn lexical_recall_matches_whole_words_ranks_by_overlap_and_skips_noise() -> TestResult {
    let db = db!();
    let store = db.store();
    let user = create_user(store, "lexical").await?;
    let visibility = MemoryVisibility::session(None);
    let mut preference = user_memory("enjoys oolong tea every evening");
    preference.kind = MemoryKind::Preference;
    store.save_memory(user.id, preference).await?;
    for text in [
        "tea is brewed at ninety degrees",
        "lifetimes of lithium batteries matter",
        "best time to run is at dawn",
        "我喜欢喝乌龙茶",
    ] {
        store.save_memory(user.id, user_memory(text)).await?;
    }
    let ranked = |text: &'static str| {
        let store = store.clone();
        async move {
            Ok::<_, Box<dyn std::error::Error + Send + Sync>>(
                recall(&store, user.id, visibility, text)
                    .await?
                    .items
                    .into_iter()
                    .map(|m| m.content)
                    .collect::<Vec<_>>(),
            )
        }
    };

    // "time" must not match inside "lifetimes".
    assert_eq!(ranked("time").await?, ["best time to run is at dawn"]);
    // More overlapping tokens rank higher.
    let tea = ranked("oolong tea evening").await?;
    assert_eq!(
        tea.first().map(String::as_str),
        Some("enjoys oolong tea every evening")
    );
    assert!(tea.contains(&"tea is brewed at ninety degrees".to_owned()));
    assert!(!tea.iter().any(|c| c.contains("lithium")));
    // Chinese has no spaces: bigrams of the query match as substrings.
    assert_eq!(ranked("乌龙").await?, ["我喜欢喝乌龙茶"]);
    assert_none(&ranked("zzz-nothing").await?);
    // A query made only of function words has no signal: only admitted facts/preferences surface.
    let noise = recall(store, user.id, visibility, "what is the").await?;
    assert_eq!(noise.items.len(), 5);
    db.teardown().await
}

fn vector(values: &[f32]) -> Vec<f32> {
    values.to_vec()
}

#[tokio::test]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn hybrid_recall_adds_pgvector_hits_only_for_the_live_embedding_target() -> TestResult {
    let db = db!();
    let store = db.store();
    let user = create_user(store, "vectors").await?;
    let provider = seed_provider(store, "http://127.0.0.1:9").await?.provider;
    let live = seed_model(store, &provider, "embed-live", ModelKind::Embedding, false)
        .await?
        .id;
    let other = seed_model(store, &provider, "embed-other", ModelKind::Embedding, false)
        .await?
        .id;
    let mut settings = store.get_app_settings().await?;
    settings.embedding_model_id = Some(live);
    let revision = store.save_app_settings(&settings).await?.embedding_revision;

    let zebra = store
        .save_memory(user.id, user_memory("zebra migration patterns"))
        .await?;
    let quantum = store
        .save_memory(user.id, user_memory("quantum chromodynamics notes"))
        .await?;
    let plain = store
        .save_memory(user.id, user_memory("unindexed plain text"))
        .await?;
    let pending = store
        .list_memories_pending_index(user.id, live, revision, 10)
        .await?;
    assert_eq!(pending.len(), 3, "nothing is indexed yet");
    for (memory, vec) in [(&zebra, [1.0, 0.0, 0.0]), (&quantum, [0.0, 1.0, 0.0])] {
        assert!(
            store
                .save_memory_embedding(user.id, memory.id, &memory.content, &vec, live, revision)
                .await?
        );
    }
    assert_eq!(
        store
            .list_memories_pending_index(user.id, live, revision, 10)
            .await?
            .len(),
        1
    );

    let visibility = MemoryVisibility::session(None);
    let query = |model: ModelId, vec: &[f32]| {
        let store = store.clone();
        let vec = vec.to_vec();
        async move {
            store
                .recall_memories(&MemoryRecallQuery {
                    user_id: user.id,
                    visibility,
                    text: "animals",
                    embedding: Some(MemoryQueryEmbedding {
                        model_id: model,
                        vector: &vec,
                    }),
                })
                .await
        }
    };
    // No word overlaps "animals", so only the vector can surface the zebra memory.
    let hybrid = query(live, &vector(&[0.9, 0.1, 0.0])).await?;
    assert_eq!(hybrid.mode, MemoryRecallMode::Hybrid);
    assert_eq!(
        contents(&hybrid.items),
        ["zebra migration patterns"],
        "far vectors stay out"
    );
    assert!(hybrid.items[0].has_embedding && !hybrid.degraded);
    assert!(!hybrid.items.iter().any(|m| m.id == plain.id));

    // A vector from any other model is not comparable: lexical fallback with a visible reason.
    let wrong_model = query(other, &vector(&[0.9, 0.1, 0.0])).await?;
    assert_eq!(wrong_model.mode, MemoryRecallMode::Lexical);
    assert!(wrong_model.degraded);
    assert_none(&wrong_model.items);
    assert_eq!(
        wrong_model.events,
        ["embedding_unavailable", "lexical_fallback"]
    );
    let zero = query(live, &vector(&[0.0, 0.0, 0.0])).await?;
    assert!(zero.degraded);
    assert_eq!(zero.events, ["embedding_invalid", "lexical_fallback"]);
    // A query vector of another dimensionality finds nothing and breaks nothing.
    let wide = query(live, &vector(&[1.0, 0.0, 0.0, 0.0])).await?;
    assert!(wide.items.is_empty() && !wide.degraded, "got {wide:?}");

    // Re-pointing the embedding target invalidates every stored vector until re-indexed.
    settings.embedding_model_id = Some(other);
    store.save_app_settings(&settings).await?;
    settings.embedding_model_id = Some(live);
    let new_revision = store.save_app_settings(&settings).await?.embedding_revision;
    assert!(new_revision > revision);
    assert!(
        query(live, &vector(&[0.9, 0.1, 0.0]))
            .await?
            .items
            .is_empty(),
        "stale vectors are ignored"
    );
    assert_eq!(
        store
            .list_memories_pending_index(user.id, live, new_revision, 10)
            .await?
            .len(),
        3
    );
    assert!(
        store
            .save_memory_embedding(
                user.id,
                zebra.id,
                &zebra.content,
                &[1.0, 0.0, 0.0],
                live,
                new_revision
            )
            .await?
    );
    assert_eq!(
        contents(&query(live, &vector(&[0.9, 0.1, 0.0])).await?.items),
        ["zebra migration patterns"]
    );
    db.teardown().await
}

#[tokio::test]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn embeddings_are_only_stored_for_unchanged_active_memories() -> TestResult {
    let db = db!();
    let store = db.store();
    let user = create_user(store, "index").await?;
    let provider = seed_provider(store, "http://127.0.0.1:9").await?.provider;
    let model = seed_model(store, &provider, "embed", ModelKind::Embedding, false)
        .await?
        .id;
    let memory = store
        .save_memory(user.id, user_memory("original wording"))
        .await?;

    // The text changed while the vector was being computed: the stale vector is discarded.
    let edited = store
        .update_memory(
            user.id,
            memory.id,
            "edited wording",
            AdmissionKind::Curated,
            None,
        )
        .await?;
    assert!(
        !store
            .save_memory_embedding(
                user.id,
                memory.id,
                "original wording",
                &[1.0, 0.0],
                model,
                1
            )
            .await?
    );
    assert!(
        store
            .save_memory_embedding(user.id, memory.id, "edited wording", &[1.0, 0.0], model, 1)
            .await?
    );
    assert!(store.get_memory(user.id, memory.id).await?.has_embedding);
    // Editing clears the vector again; invalid vectors are refused before touching storage.
    let edited_again = store
        .update_memory(
            user.id,
            memory.id,
            "edited again",
            AdmissionKind::Curated,
            Some(edited.updated_at),
        )
        .await;
    // `updated_at` moved when the vector was attached? No: only content edits move it.
    assert!(edited_again.is_ok());
    assert!(!store.get_memory(user.id, memory.id).await?.has_embedding);
    for invalid in [
        &[][..],
        &[0.0, 0.0][..],
        &[f32::NAN, 1.0][..],
        &[f32::INFINITY][..],
    ] {
        expect_invalid(
            store
                .save_memory_embedding(user.id, memory.id, "edited again", invalid, model, 1)
                .await,
            ErrorCode::BadRequest,
        )?;
    }
    // A deleted memory is never indexed.
    store.delete_memory(user.id, memory.id).await?;
    assert!(
        !store
            .save_memory_embedding(user.id, memory.id, "edited again", &[1.0, 0.0], model, 1)
            .await?
    );
    db.teardown().await
}

#[tokio::test]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn soft_delete_can_be_undone_within_six_seconds_then_expires_and_scrubs() -> TestResult {
    let db = db!();
    let store = db.store();
    let user = create_user(store, "undo").await?;
    let thread = direct_thread(store, user.id).await?;
    let (run, _) = start_run(
        store,
        human_turn(user.id, thread.id, "my locker code is 1234"),
    )
    .await?;
    let memory = store
        .save_memory(user.id, user_memory("my locker code is 1234"))
        .await?;
    let visibility = MemoryVisibility::session(None);
    let backdate = |seconds: u32| {
        let sql = format!(
            "UPDATE memories SET deleted_at = now() - interval '{seconds} seconds' WHERE id = '{}'",
            memory.id
        );
        let db = &db;
        async move { db.exec(&sql).await }
    };

    // Deleting hides the memory everywhere immediately and is idempotent.
    let revision = memory_revision(&db, user.id).await?;
    let deleted_at = store.delete_memory(user.id, memory.id).await?;
    assert_eq!(store.delete_memory(user.id, memory.id).await?, deleted_at);
    assert!(
        memory_revision(&db, user.id).await? > revision,
        "stale extraction jobs notice the change"
    );
    expect_conflict(
        store.get_memory(user.id, memory.id).await,
        ErrorCode::MemoryDeleted,
    )?;
    assert_none(&recall(store, user.id, visibility, "locker").await?.items);
    assert_none(
        &store
            .list_memories(
                user.id,
                &MemoryFilter {
                    limit: 10,
                    ..Default::default()
                },
            )
            .await?,
    );

    // Inside the window the memory comes back (restore is idempotent for an active memory).
    let restored = store.restore_memory(user.id, memory.id).await?;
    assert_eq!(restored.id, memory.id);
    assert_eq!(
        store.restore_memory(user.id, memory.id).await?.id,
        memory.id
    );
    assert_eq!(
        recall(store, user.id, visibility, "locker")
            .await?
            .items
            .len(),
        1
    );
    store.delete_memory(user.id, memory.id).await?;
    backdate(4).await?;
    assert_eq!(
        store.restore_memory(user.id, memory.id).await?.id,
        memory.id,
        "4s < 6s window"
    );

    // Past the window the undo is refused and the next maintenance pass scrubs the text.
    store.delete_memory(user.id, memory.id).await?;
    backdate(8).await?;
    expect_conflict(
        store.restore_memory(user.id, memory.id).await,
        ErrorCode::MemoryDeleted,
    )?;
    let recent = store
        .save_memory(user.id, user_memory("recent deletion"))
        .await?;
    store.delete_memory(user.id, recent.id).await?;
    assert_eq!(
        store.scrub_deleted_memories().await?,
        1,
        "only the expired deletion is scrubbed"
    );
    assert_eq!(store.scrub_deleted_memories().await?, 0);
    let scrubbed: (String, String) =
        sqlx::query_as("SELECT content, content_hash FROM memories WHERE id = $1")
            .bind(memory.id.as_uuid())
            .fetch_one(db.pool())
            .await?;
    assert_eq!(scrubbed.0, "", "text is gone");
    assert_eq!(scrubbed.1.len(), 64, "the hash tombstone remains");
    store.restore_memory(user.id, recent.id).await?;

    // The tombstone keeps automatic learners from re-adding what the user deleted...
    let relearn = sourced_memory(
        "my locker code is 1234",
        "locker code is 1234",
        thread.id,
        run,
        MemorySource::Agent,
    );
    expect_conflict(
        store.save_memory(user.id, relearn).await,
        ErrorCode::MemoryDeleted,
    )?;
    // ...but the owner can always state it again explicitly.
    let explicit = store
        .save_memory(user.id, user_memory("My locker code is 1234"))
        .await?;
    assert_ne!(explicit.id, memory.id);
    assert_eq!(explicit.content, "My locker code is 1234");
    db.teardown().await
}

#[tokio::test]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn edits_keep_selected_admission_and_supersession_keeps_an_audit_trail() -> TestResult {
    let db = db!();
    let store = db.store();
    let user = create_user(store, "editor").await?;
    let thread = direct_thread(store, user.id).await?;
    store
        .save_memory(user.id, user_memory("already exists"))
        .await?;
    let (run, _) = start_run(store, human_turn(user.id, thread.id, "I live in Paris")).await?;
    let agent_fact = store
        .save_memory(
            user.id,
            sourced_memory(
                "Lives in Paris",
                "live in Paris",
                thread.id,
                run,
                MemorySource::Agent,
            ),
        )
        .await?;
    sqlx::query("UPDATE threads SET memory_context = 'frozen profile', memory_profile_expires_at = now() WHERE id = $1")
        .bind(thread.id.as_uuid())
        .execute(db.pool())
        .await?;

    let stale = agent_fact.updated_at - chrono::Duration::seconds(1);
    expect_conflict(
        store
            .update_memory(
                user.id,
                agent_fact.id,
                "Lives in Lyon",
                AdmissionKind::Durable,
                Some(stale),
            )
            .await,
        ErrorCode::MemoryChanged,
    )?;
    expect_conflict(
        store
            .update_memory(
                user.id,
                agent_fact.id,
                "already EXISTS",
                AdmissionKind::Durable,
                None,
            )
            .await,
        ErrorCode::Conflict,
    )?;
    let revision = memory_revision(&db, user.id).await?;
    let edited = store
        .update_memory(
            user.id,
            agent_fact.id,
            "Lives in Lyon",
            AdmissionKind::Durable,
            Some(agent_fact.updated_at),
        )
        .await?;
    assert_eq!(
        (edited.admission, edited.source),
        (AdmissionKind::Durable, MemorySource::User)
    );
    assert!(
        edited.source_excerpt.is_none(),
        "an old excerpt cannot vouch for new text"
    );
    assert!(edited.source_thread_id.is_none() && edited.source_run_id.is_none());
    assert!(edited.updated_at > agent_fact.updated_at);
    assert!(memory_revision(&db, user.id).await? > revision);
    assert_eq!(
        db.count(&format!(
            "SELECT count(*) FROM threads WHERE id = '{}' AND memory_context IS NULL",
            thread.id
        ))
        .await?,
        1,
        "frozen conversation profiles are dropped so the correction applies at once"
    );

    // Supersession replaces a fact in its own slot and leaves the predecessor as audit only.
    let old = store
        .save_memory(user.id, user_memory("I work at Acme"))
        .await?;
    let successor = store
        .supersede_memory(user.id, old.id, user_memory("I work at Globex"))
        .await?;
    assert_ne!(successor.id, old.id);
    let active = store
        .list_memories(
            user.id,
            &MemoryFilter {
                limit: 50,
                ..Default::default()
            },
        )
        .await?;
    assert!(
        !contents(&active).contains(&"I work at Acme")
            && contents(&active).contains(&"I work at Globex")
    );
    let linked: Option<uuid::Uuid> =
        sqlx::query_scalar("SELECT superseded_by FROM memories WHERE id = $1")
            .bind(old.id.as_uuid())
            .fetch_one(db.pool())
            .await?;
    assert_eq!(linked, Some(successor.id.as_uuid()));
    assert_none(
        &recall(store, user.id, MemoryVisibility::session(None), "Acme")
            .await?
            .items,
    );
    expect_conflict(
        store
            .supersede_memory(user.id, old.id, user_memory("I work at Initech"))
            .await,
        ErrorCode::MemoryChanged,
    )?;
    let mut other_slot = user_memory("I prefer tea");
    other_slot.kind = MemoryKind::Preference;
    expect_invalid(
        store
            .supersede_memory(user.id, successor.id, other_slot)
            .await,
        ErrorCode::MemorySourceInvalid,
    )?;
    expect_not_found(
        store
            .supersede_memory(user.id, MemoryId::new_v7(), user_memory("x"))
            .await,
    )?;
    db.teardown().await
}

// ═══ Grants: files and plugins ══════════════════════════════════════════════

use ochi_protocol::ids::ArtifactId;
use ochi_store::artifacts::SaveArtifactInput;
use ochi_store::projects::ArtifactAccessScope;

async fn publish(
    store: &Store,
    user: UserId,
    thread: Option<ThreadId>,
    computer: &str,
    path: &str,
) -> TestResult<ArtifactId> {
    Ok(store
        .save_artifact(SaveArtifactInput {
            user_id: user,
            thread_id: thread,
            run_id: None,
            computer_id: computer,
            name: path.trim_start_matches('/'),
            path,
            source_path: "",
            storage_key: "blob",
            mime_type: "text/plain",
            size: 5,
            generation: None,
        })
        .await?
        .artifact
        .id)
}

#[tokio::test]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn bot_file_grants_are_rechecked_on_every_access_and_revocable() -> TestResult {
    let db = db!();
    let store = db.store();
    let user = create_user(store, "files").await?;
    let project = store.create_project(user.id, "Reports", "").await?.id;
    let project_thread = store
        .create_direct_thread(
            user.id,
            CreateDirectThreadInput {
                project_id: Some(project),
                memory_enabled: true,
                ..Default::default()
            },
        )
        .await?;
    let bot = new_bot(store, user.id, "Reader").await?;
    let bot_thread = bot.assistant.direct_thread_id.ok_or("thread")?;
    let (run, _) = start_run(store, bot_turn(user.id, &bot, "read the report")?).await?;
    let scope = ArtifactAccessScope {
        user_id: user.id,
        assistant_id: bot.assistant.id,
        thread_id: bot_thread,
        run_id: run,
        bot_computer_id: Some(&bot.computer_id),
    };
    let report = publish(
        store,
        user.id,
        Some(project_thread.id),
        "",
        "/out/report.txt",
    )
    .await?;
    let unrelated = publish(store, user.id, None, "", "/out/unrelated.txt").await?;
    let version = || async {
        Ok::<_, StoreError>(
            store
                .get_assistant(user.id, bot.assistant.id)
                .await?
                .assistant
                .version,
        )
    };

    // Nothing is readable by default: the file lives in a project conversation, not the Bot's world.
    expect_not_found(store.get_run_artifact(&scope, report).await)?;

    // A grant only covers files actually reachable through the project, and bumps the Bot version
    // so a parked run notices its authority changed.
    expect_not_found(
        store
            .grant_project_file_to_bot(user.id, bot.assistant.id, project, unrelated)
            .await,
    )?;
    let before = version().await?;
    store
        .grant_project_file_to_bot(user.id, bot.assistant.id, project, report)
        .await?;
    store
        .grant_project_file_to_bot(user.id, bot.assistant.id, project, report)
        .await?;
    assert!(version().await? > before);
    assert_eq!(
        db.count("SELECT count(*) FROM file_grants WHERE assistant_id IS NOT NULL")
            .await?,
        1,
        "idempotent"
    );
    let listed = store
        .list_bot_project_files(user.id, bot.assistant.id)
        .await?;
    assert_eq!(
        listed.iter().map(|f| f.artifact_id).collect::<Vec<_>>(),
        [report]
    );
    assert_eq!(
        store.get_run_artifact(&scope, report).await?.artifact.id,
        report
    );
    expect_not_found(store.get_run_artifact(&scope, unrelated).await)?;

    // The grant row survives, but access is re-evaluated: once the file is no longer reachable
    // through the project (conversation moved out), the stored grant stops working.
    sqlx::query("UPDATE threads SET project_id = NULL WHERE id = $1")
        .bind(project_thread.id.as_uuid())
        .execute(db.pool())
        .await?;
    assert_eq!(
        db.count("SELECT count(*) FROM file_grants WHERE assistant_id IS NOT NULL")
            .await?,
        1
    );
    assert_none(
        &store
            .list_bot_project_files(user.id, bot.assistant.id)
            .await?,
    );
    expect_not_found(store.get_run_artifact(&scope, report).await)?;
    sqlx::query("UPDATE threads SET project_id = $2 WHERE id = $1")
        .bind(project_thread.id.as_uuid())
        .bind(project.as_uuid())
        .execute(db.pool())
        .await?;
    assert_eq!(
        store.get_run_artifact(&scope, report).await?.artifact.id,
        report
    );

    // Revoking is immediate and idempotent.
    store
        .revoke_project_file_from_bot(user.id, bot.assistant.id, project, report)
        .await?;
    store
        .revoke_project_file_from_bot(user.id, bot.assistant.id, project, report)
        .await?;
    expect_not_found(store.get_run_artifact(&scope, report).await)?;
    assert_none(
        &store
            .list_bot_project_files(user.id, bot.assistant.id)
            .await?,
    );

    // Archived Bots and strangers cannot be granted anything.
    let stranger = create_user(store, "stranger").await?;
    expect_not_found(
        store
            .grant_project_file_to_bot(stranger.id, bot.assistant.id, project, report)
            .await,
    )?;
    sqlx::query("UPDATE assistants SET archived_at = now() WHERE id = $1")
        .bind(bot.assistant.id.as_uuid())
        .execute(db.pool())
        .await?;
    expect_not_found(
        store
            .grant_project_file_to_bot(user.id, bot.assistant.id, project, report)
            .await,
    )?;
    // A grant names exactly one holder (a Bot or a run), enforced by the database itself.
    let both = sqlx::query(
        "INSERT INTO file_grants (artifact_id, assistant_id, run_id) VALUES ($1, $2, $3)",
    )
    .bind(report.as_uuid())
    .bind(bot.assistant.id.as_uuid())
    .bind(run.as_uuid())
    .execute(db.pool())
    .await;
    assert!(
        matches!(both, Err(sqlx::Error::Database(ref e)) if e.code().as_deref() == Some("23514"))
    );
    db.teardown().await
}

#[tokio::test]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn run_file_grants_are_all_or_nothing_owner_checked_and_revocable() -> TestResult {
    let db = db!();
    let store = db.store();
    let user = create_user(store, "grants").await?;
    let other = create_user(store, "grants-other").await?;
    let bot = new_bot(store, user.id, "Holder").await?;
    let other_bot = new_bot(store, user.id, "Neighbour").await?;
    let (run, _) = start_run(store, bot_turn(user.id, &bot, "work")?).await?;
    let scope_for = |bot: &AssistantRecord, run| ArtifactAccessScope {
        user_id: user.id,
        assistant_id: bot.assistant.id,
        thread_id: bot.assistant.direct_thread_id.unwrap_or_else(ThreadId::nil),
        run_id: run,
        bot_computer_id: None,
    };
    let _ = scope_for;
    let scope = ArtifactAccessScope {
        user_id: user.id,
        assistant_id: bot.assistant.id,
        thread_id: bot.assistant.direct_thread_id.ok_or("thread")?,
        run_id: run,
        bot_computer_id: Some(&bot.computer_id),
    };
    let mine = publish(store, user.id, None, "somewhere", "/mine.txt").await?;
    let theirs = publish(store, other.id, None, "somewhere", "/theirs.txt").await?;
    let own_computer = publish(
        store,
        user.id,
        None,
        bot.computer_id.as_str(),
        "/bot-made.txt",
    )
    .await?;
    let neighbour_computer = publish(
        store,
        user.id,
        None,
        other_bot.computer_id.as_str(),
        "/neighbour.txt",
    )
    .await?;

    // A Bot reads what its own Computer made, nothing from a neighbour's Computer.
    assert_eq!(
        store
            .get_run_artifact(&scope, own_computer)
            .await?
            .artifact
            .id,
        own_computer
    );
    expect_not_found(store.get_run_artifact(&scope, neighbour_computer).await)?;
    expect_not_found(store.get_run_artifact(&scope, mine).await)?;

    // One foreign id sinks the whole request: no partial grant is left behind.
    expect_not_found(
        store
            .grant_files_to_run(user.id, run, &[mine, theirs])
            .await,
    )?;
    assert_eq!(db.count("SELECT count(*) FROM file_grants").await?, 0);
    expect_not_found(store.grant_files_to_run(other.id, run, &[theirs]).await)?;
    let too_many = vec![mine; 13];
    expect_invalid(
        store.grant_files_to_run(user.id, run, &too_many).await,
        ErrorCode::AttachmentsLimit,
    )?;

    store
        .grant_files_to_run(user.id, run, &[mine, mine])
        .await?;
    assert_eq!(
        db.count("SELECT count(*) FROM file_grants").await?,
        1,
        "duplicates collapse"
    );
    assert_eq!(store.list_run_file_grants(user.id, run).await?.len(), 1);
    assert_eq!(
        store.get_run_artifact(&scope, mine).await?.artifact.id,
        mine
    );
    assert!(
        store.list_run_file_grants(other.id, run).await?.is_empty(),
        "owner-scoped listing"
    );
    // The other account cannot revoke it either; the owner can, immediately.
    store.revoke_run_file_grant(other.id, run, mine).await?;
    assert_eq!(
        store.get_run_artifact(&scope, mine).await?.artifact.id,
        mine
    );
    store.revoke_run_file_grant(user.id, run, mine).await?;
    expect_not_found(store.get_run_artifact(&scope, mine).await)?;
    db.teardown().await
}

fn plugin<'a>(
    id: &'a str,
    default_enabled: bool,
    skills: &'a [String],
    mcps: &'a [String],
) -> ochi_store::plugins::SavePluginInput<'a> {
    ochi_store::plugins::SavePluginInput {
        id,
        name: id,
        description: "",
        enabled: true,
        default_enabled,
        skill_ids: skills,
        mcp_ids: mcps,
    }
}

fn names(items: &[String]) -> Vec<&str> {
    items.iter().map(String::as_str).collect()
}

#[tokio::test]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn plugin_grants_refuse_to_disable_mandatory_defaults_and_apply_at_dispatch() -> TestResult {
    use ochi_protocol::ids::PluginId;
    let db = db!();
    let store = db.store();
    let user = create_user(store, "plugins").await?;
    let bot = new_bot(store, user.id, "Plugged").await?;
    let (core, extras, legacy) = (
        PluginId::from_raw("core"),
        PluginId::from_raw("extras"),
        PluginId::from_raw("legacy"),
    );
    let (s_core, s_extra, m_core, m_legacy) = (
        ["core-skill".to_owned()],
        ["extra-skill".to_owned()],
        ["core-mcp".to_owned()],
        ["legacy-mcp".to_owned()],
    );
    store
        .create_plugin(plugin("core", true, &s_core, &m_core))
        .await?;
    store
        .create_plugin(plugin("extras", false, &s_extra, &[]))
        .await?;
    let mut disabled = plugin("legacy", false, &[], &m_legacy);
    disabled.enabled = false;
    store.create_plugin(disabled).await?;

    // Catalog validation.
    expect_invalid(
        store
            .create_plugin(plugin("Bad Id", false, &s_core, &[]))
            .await,
        ErrorCode::PluginIdInvalid,
    )?;
    expect_invalid(
        store.create_plugin(plugin("empty", false, &[], &[])).await,
        ErrorCode::BadRequest,
    )?;
    expect_conflict(
        store
            .create_plugin(plugin("core", false, &["x".to_owned()], &[]))
            .await,
        ErrorCode::Conflict,
    )?;
    expect_conflict(
        store
            .create_plugin(plugin("clash", false, &s_core, &[]))
            .await,
        ErrorCode::Conflict,
    )?;
    assert_eq!(
        store.list_plugins().await?.len(),
        3,
        "failed creations left no partial plugin"
    );

    // Account view: the mandatory default is on and locked; an optional one starts off.
    let view = store.list_user_plugins(user.id).await?;
    let state = |id: &PluginId| {
        view.iter()
            .find(|p| &p.plugin.id == id)
            .map(|p| (p.effective_enabled, p.locked))
    };
    assert_eq!(state(&core), Some((true, true)));
    assert_eq!(state(&extras), Some((false, false)));
    assert_eq!(
        state(&legacy),
        None,
        "administrator-disabled plugins are hidden"
    );
    expect_conflict(
        store.set_user_plugin(user.id, &core, false).await,
        ErrorCode::PluginLocked,
    )?;
    assert!(
        store
            .set_user_plugin(user.id, &core, true)
            .await?
            .effective_enabled
    );
    expect_not_found(store.set_user_plugin(user.id, &legacy, true).await)?;

    let effective = |bot_id| {
        let store = store.clone();
        async move { store.effective_plugin_components(user.id, bot_id).await }
    };
    let account = effective(None).await?;
    assert_eq!(
        (names(&account.skill_ids), names(&account.mcp_ids)),
        (vec!["core-skill"], vec!["core-mcp"])
    );
    store.set_user_plugin(user.id, &extras, true).await?;
    store.set_user_plugin(user.id, &extras, true).await?;
    assert_eq!(
        db.count(
            "SELECT count(*) FROM plugin_grants WHERE assistant_id IS NULL AND plugin_id = 'extras'"
        )
        .await?,
        1,
        "one account-level row per plugin"
    );
    assert_eq!(
        names(&effective(None).await?.skill_ids),
        ["core-skill", "extra-skill"]
    );

    // A Bot additionally needs an explicit assignment, and assigning bumps its version.
    assert_none(&effective(Some(bot.assistant.id)).await?.skill_ids);
    let version = bot.assistant.version;
    store
        .set_bot_plugin(user.id, bot.assistant.id, &extras, true)
        .await?;
    assert!(
        store
            .get_assistant(user.id, bot.assistant.id)
            .await?
            .assistant
            .version
            > version
    );
    assert_eq!(
        store.list_bot_plugins(user.id, bot.assistant.id).await?,
        std::slice::from_ref(&extras)
    );
    assert_eq!(
        names(&effective(Some(bot.assistant.id)).await?.skill_ids),
        ["extra-skill"]
    );
    // Assignment needs the plugin to be available to the account (never legacy/unenabled).
    expect_invalid(
        store
            .set_bot_plugin(user.id, bot.assistant.id, &legacy, true)
            .await,
        ErrorCode::PluginUnavailable,
    )?;
    let third = PluginId::from_raw("third");
    store
        .create_plugin(plugin("third", false, &["third-skill".to_owned()], &[]))
        .await?;
    expect_invalid(
        store
            .set_bot_plugin(user.id, bot.assistant.id, &third, true)
            .await,
        ErrorCode::PluginUnavailable,
    )?;

    // Dispatch-time policy: the account switching a plugin off removes it from the Bot at once,
    // although the Bot's own assignment row is untouched; switching back restores it.
    store.set_user_plugin(user.id, &extras, false).await?;
    assert_none(&effective(Some(bot.assistant.id)).await?.skill_ids);
    assert_eq!(
        store
            .list_bot_plugins(user.id, bot.assistant.id)
            .await?
            .len(),
        1
    );
    store.set_user_plugin(user.id, &extras, true).await?;
    assert_eq!(
        names(&effective(Some(bot.assistant.id)).await?.skill_ids),
        ["extra-skill"]
    );
    // A plugin that becomes mandatory applies even to accounts that had switched it off.
    store.set_user_plugin(user.id, &extras, false).await?;
    store
        .update_plugin(plugin("extras", true, &s_extra, &[]))
        .await?;
    assert_eq!(
        names(&effective(None).await?.skill_ids),
        ["core-skill", "extra-skill"]
    );

    // Strangers' and archived Bots are not addressable; deleting a plugin cascades its grants.
    expect_not_found(
        store
            .set_bot_plugin(
                create_user(store, "x").await?.id,
                bot.assistant.id,
                &extras,
                true,
            )
            .await,
    )?;
    store.delete_plugin(&extras).await?;
    assert_none(&store.list_bot_plugins(user.id, bot.assistant.id).await?);
    assert_eq!(
        db.count("SELECT count(*) FROM plugin_grants WHERE plugin_id = 'extras'")
            .await?,
        0
    );
    expect_not_found(store.delete_plugin(&extras).await)?;
    db.teardown().await
}

// ═══ Bot deliveries ═════════════════════════════════════════════════════════

struct Sender {
    user: UserId,
    bot: AssistantRecord,
    run: RunId,
    attempt: i64,
}

impl Sender {
    fn message<'a>(
        &'a self,
        recipient: AssistantId,
        occurrence: &'a str,
        text: &'a str,
    ) -> ochi_store::bots_collab::SendBotMessageInput<'a> {
        ochi_store::bots_collab::SendBotMessageInput {
            user_id: self.user,
            sender_run_id: self.run,
            sender_attempt: self.attempt,
            sender_assistant_id: self.bot.assistant.id,
            sender_thread_id: self
                .bot
                .assistant
                .direct_thread_id
                .unwrap_or_else(ThreadId::nil),
            sender_computer_id: &self.bot.computer_id,
            sender_hops: 0,
            recipient_id: recipient,
            occurrence,
            message: text,
            timezone: "UTC",
            file_ids: &[],
            model_id: None,
            effort: "",
        }
    }
}

async fn running_sender(store: &Store, user: UserId, name: &str) -> TestResult<Sender> {
    let bot = new_bot(store, user, name).await?;
    let (run, attempt) = start_run(store, bot_turn(user, &bot, "delegate")?).await?;
    Ok(Sender {
        user,
        bot,
        run,
        attempt,
    })
}

#[tokio::test]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn bot_deliveries_are_idempotent_per_sender_run_and_occurrence() -> TestResult {
    let db = db!();
    let store = db.store();
    let user = create_user(store, "peers").await?;
    let alice = running_sender(store, user.id, "Alice").await?;
    let bob = new_bot(store, user.id, "Bob").await?;
    let carol = new_bot(store, user.id, "Carol").await?;
    let bob_thread = bob.assistant.direct_thread_id.ok_or("thread")?;

    let sent = store
        .send_bot_message(&alice.message(bob.assistant.id, "r1/call-1", "  please summarize  "))
        .await?;
    assert!(sent.created);
    assert_eq!(sent.delivery.recipient_thread_id, bob_thread);
    let recipient_run = sent.delivery.recipient_run_id;
    let queued = store.get_run(recipient_run).await?;
    assert_eq!(queued.phase, RunPhase::Queued);
    assert_eq!(
        queued.origin,
        RunOrigin::Peer {
            delivery_id: sent.delivery.id,
            sender_assistant_id: alice.bot.assistant.id
        }
    );
    let (message, hops): (String, i32) = sqlx::query_as(
        "SELECT i.message, r.hops FROM runs r JOIN run_inputs i ON i.run_id = r.id WHERE r.id = $1",
    )
    .bind(recipient_run.as_uuid())
    .fetch_one(db.pool())
    .await?;
    assert_eq!(
        (message.as_str(), hops),
        ("please summarize", 1),
        "trimmed text, hop counted"
    );

    // A retried tool call (same run + occurrence) returns the original receipt, no second run.
    let replay = store
        .send_bot_message(&alice.message(bob.assistant.id, "r1/call-1", "please summarize"))
        .await?;
    assert!(!replay.created);
    assert_eq!(replay.delivery, sent.delivery);
    assert_eq!(
        db.count("SELECT count(*) FROM runs WHERE assistant_id IS NOT NULL AND origin = 'peer'")
            .await?,
        1
    );
    // A different call to the same recipient waits for the open request; other Bots are independent.
    expect_conflict(
        store
            .send_bot_message(&alice.message(bob.assistant.id, "r1/call-2", "again"))
            .await,
        ErrorCode::BotMessagePending,
    )?;
    assert!(
        store
            .send_bot_message(&alice.message(carol.assistant.id, "r1/call-3", "hello Carol"))
            .await?
            .created
    );

    // The database enforces the same identity independently of the repository.
    let spare = store
        .enqueue_run(human_turn(user.id, bob_thread, "spare"))
        .await?;
    let duplicate = sqlx::query(
        "INSERT INTO bot_deliveries (sender_run_id, sender_id, recipient_id, recipient_run_id, occurrence)
         VALUES ($1, $2, $3, $4, 'r1/call-1')",
    )
    .bind(alice.run.as_uuid())
    .bind(alice.bot.assistant.id.as_uuid())
    .bind(bob.assistant.id.as_uuid())
    .bind(spare.run_id.as_uuid())
    .execute(db.pool())
    .await;
    assert!(
        matches!(duplicate, Err(sqlx::Error::Database(ref e)) if e.code().as_deref() == Some("23505"))
    );
    db.teardown().await
}

async fn send(
    store: &Store,
    input: ochi_store::bots_collab::SendBotMessageInput<'_>,
) -> ochi_store::StoreResult<ochi_store::bots_collab::SentBotMessage> {
    store.send_bot_message(&input).await
}

#[tokio::test]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn bot_message_admission_rejects_invalid_stale_and_foreign_senders() -> TestResult {
    let db = db!();
    let store = db.store();
    let user = create_user(store, "admit").await?;
    let alice = running_sender(store, user.id, "Alice").await?;
    let bob = new_bot(store, user.id, "Bob").await?;
    let other_user = create_user(store, "someone").await?;
    let foreign = new_bot(store, other_user.id, "Foreign").await?;

    expect_invalid(
        send(
            store,
            alice.message(alice.bot.assistant.id, "o1", "to myself"),
        )
        .await,
        ErrorCode::InvalidBotMessage,
    )?;
    expect_invalid(
        send(store, alice.message(bob.assistant.id, "o2", "   ")).await,
        ErrorCode::InvalidBotMessage,
    )?;
    let huge = "x".repeat(20_001);
    expect_invalid(
        send(store, alice.message(bob.assistant.id, "o3", &huge)).await,
        ErrorCode::InvalidBotMessage,
    )?;
    let mut hop_limited = alice.message(bob.assistant.id, "o4", "deep chain");
    hop_limited.sender_hops = 100;
    expect_invalid(send(store, hop_limited).await, ErrorCode::InvalidBotMessage)?;
    let files = vec![ArtifactId::new_v7(); 13];
    let mut too_many_files = alice.message(bob.assistant.id, "o5", "files");
    too_many_files.file_ids = &files;
    expect_invalid(
        send(store, too_many_files).await,
        ErrorCode::InvalidBotMessage,
    )?;
    // Other accounts' Bots and archived Bots are not addressable.
    expect_not_found(send(store, alice.message(foreign.assistant.id, "o6", "hi")).await)?;
    // Only the sender's current running attempt may send.
    let mut stale = alice.message(bob.assistant.id, "o7", "from a zombie");
    stale.sender_attempt = alice.attempt + 1;
    expect_conflict(send(store, stale).await, ErrorCode::Conflict)?;
    complete(store, alice.run, alice.attempt, None).await?;
    expect_conflict(
        send(store, alice.message(bob.assistant.id, "o8", "after finish")).await,
        ErrorCode::Conflict,
    )?;
    sqlx::query("UPDATE assistants SET archived_at = now() WHERE id = $1")
        .bind(bob.assistant.id.as_uuid())
        .execute(db.pool())
        .await?;
    let second = running_sender(store, user.id, "Dana").await?;
    expect_not_found(send(store, second.message(bob.assistant.id, "o9", "archived")).await)?;
    assert_eq!(
        db.count("SELECT count(*) FROM bot_deliveries").await?,
        0,
        "nothing was delivered"
    );
    db.teardown().await
}

#[tokio::test]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn concurrent_retries_of_one_occurrence_create_a_single_delivery() -> TestResult {
    let db = db!();
    let store = db.store();
    let user = create_user(store, "concurrent").await?;
    let alice = Arc::new(running_sender(store, user.id, "Alice").await?);
    let bob = new_bot(store, user.id, "Bob").await?.assistant.id;

    let attempts: Vec<_> = (0..8)
        .map(|_| {
            let (store, alice) = (store.clone(), Arc::clone(&alice));
            tokio::spawn(async move {
                store
                    .send_bot_message(&alice.message(bob, "r1/call-1", "once only"))
                    .await
            })
        })
        .collect();
    let mut created = 0;
    let mut ids = HashSet::new();
    for attempt in attempts {
        let sent = attempt.await??;
        created += i32::from(sent.created);
        ids.insert(sent.delivery.id);
    }
    assert_eq!(
        (created, ids.len()),
        (1, 1),
        "one creation, one shared receipt"
    );
    assert_eq!(db.count("SELECT count(*) FROM bot_deliveries").await?, 1);
    assert_eq!(
        db.count("SELECT count(*) FROM runs WHERE origin = 'peer'")
            .await?,
        1
    );
    db.teardown().await
}

#[tokio::test]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn finished_deliveries_queue_exactly_one_correlated_reply() -> TestResult {
    use ochi_store::bots_collab::DeliveryReplyAdmission;
    let db = db!();
    let store = db.store();
    let user = create_user(store, "replies").await?;
    let alice = running_sender(store, user.id, "Alice").await?;
    let bob = new_bot(store, user.id, "Bob").await?;
    let bob_thread = bob.assistant.direct_thread_id.ok_or("thread")?;
    let alice_thread = alice.bot.assistant.direct_thread_id.ok_or("thread")?;
    let delivery = store
        .send_bot_message(&alice.message(bob.assistant.id, "r1/call-1", "research tea"))
        .await?
        .delivery;
    let admission = DeliveryReplyAdmission {
        model_id: None,
        effort: "",
    };

    // Not ready until the recipient's run reaches a terminal state.
    assert_none(&store.list_open_delivery_replies(10).await?);
    assert!(
        store
            .queue_delivery_reply(delivery.id, &admission)
            .await?
            .is_none()
    );
    let claimed = store
        .claim_next_run(bob_thread, false)
        .await?
        .ok_or("recipient run")?;
    assert_eq!(claimed.snapshot.run_id, delivery.recipient_run_id);
    assert!(
        store
            .queue_delivery_reply(delivery.id, &admission)
            .await?
            .is_none(),
        "still running"
    );
    store
        .complete_run(CompleteRunInput {
            run_id: delivery.recipient_run_id,
            attempt: claimed.attempt,
            outcome: &TerminalOutcome::Completed,
            items: &[],
            artifacts: &[],
            usage: &TokenUsage::default(),
            decisions: &[],
            final_assistant_text: Some("Oolong is best."),
        })
        .await?;

    assert_eq!(store.list_open_delivery_replies(10).await?, [delivery.id]);
    let reply = store
        .queue_delivery_reply(delivery.id, &admission)
        .await?
        .ok_or("reply")?;
    assert_eq!(
        reply.thread_id, alice_thread,
        "the reply lands in the original sender's chat"
    );
    assert_eq!(
        reply.run.origin,
        RunOrigin::PeerReply {
            delivery_id: delivery.id,
            sender_assistant_id: bob.assistant.id
        }
    );
    let input: String = sqlx::query_scalar("SELECT message FROM run_inputs WHERE run_id = $1")
        .bind(reply.run.run_id.as_uuid())
        .fetch_one(db.pool())
        .await?;
    assert!(input.contains("Oolong is best.") && input.contains(&alice.run.to_string()));
    let response: Option<uuid::Uuid> =
        sqlx::query_scalar("SELECT response_run_id FROM bot_deliveries WHERE id = $1")
            .bind(delivery.id.as_uuid())
            .fetch_one(db.pool())
            .await?;
    assert_eq!(response, Some(reply.run.run_id.as_uuid()));

    // Exactly once: a second flush (restart recovery, racing worker) finds nothing to do, and
    // the sender can open a new request to the same Bot afterwards.
    assert!(
        store
            .queue_delivery_reply(delivery.id, &admission)
            .await?
            .is_none()
    );
    assert_none(&store.list_open_delivery_replies(10).await?);
    assert!(
        store
            .send_bot_message(&alice.message(bob.assistant.id, "r1/call-2", "follow up"))
            .await?
            .created
    );
    db.teardown().await
}

// ═══ Routines ═══════════════════════════════════════════════════════════════

use chrono::DateTime;
use ochi_protocol::domain::{RoutineDeliveryMode, RoutineSchedule};
use ochi_store::routines::{RoutineRunAdmission, RoutineTrigger, SaveRoutineInput};

fn routine_input<'a>(
    name: &'a str,
    schedule: &'a RoutineSchedule,
    delivery: RoutineDeliveryMode,
    next_run_at: DateTime<Utc>,
) -> SaveRoutineInput<'a> {
    SaveRoutineInput {
        thread_id: None,
        project_id: None,
        name,
        prompt: "Do the thing",
        schedule,
        delivery_mode: delivery,
        model_id: None,
        effort: "",
        enabled: true,
        next_run_at,
    }
}

const ADMISSION: RoutineRunAdmission<'static> = RoutineRunAdmission {
    model_id: None,
    effort: "",
};

fn in_one_hour()
-> impl FnOnce(&RoutineSchedule, DateTime<Utc>) -> ochi_store::StoreResult<Option<DateTime<Utc>>> {
    |_, now| Ok(Some(now + chrono::Duration::hours(1)))
}

#[tokio::test]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn routine_triggers_advance_the_schedule_and_reuse_outstanding_runs() -> TestResult {
    let db = db!();
    let store = db.store();
    let user = create_user(store, "routines").await?;
    let main = store.ensure_main_assistant(user.id).await?.assistant.id;
    let schedule = RoutineSchedule::Interval {
        interval_minutes: 60,
    };
    let past = Utc::now() - chrono::Duration::minutes(1);
    let routine = store
        .create_routine(
            user.id,
            main,
            routine_input("Digest", &schedule, RoutineDeliveryMode::InChat, past),
        )
        .await?
        .routine;
    assert_eq!(
        store
            .list_due_routines(10)
            .await?
            .iter()
            .map(|d| d.routine_id)
            .collect::<Vec<_>>(),
        [routine.id]
    );

    let claim = store
        .claim_routine(routine.id, RoutineTrigger::Due, &ADMISSION, in_one_hour())
        .await?
        .ok_or("first claim")?;
    assert!(claim.created);
    assert_eq!(
        claim.run.origin,
        RunOrigin::Routine {
            routine_id: routine.id,
            origin_name: "Digest".to_owned()
        }
    );
    assert!(
        !claim.run.background && claim.run.holds_thread,
        "in-chat routines enter the chat queue"
    );
    let thread = claim
        .routine
        .routine
        .thread_id
        .ok_or("a dedicated thread is remembered")?;
    assert_eq!(
        store.get_thread(user.id, thread).await?.kind,
        ThreadKind::Direct
    );
    assert_eq!(claim.run.thread_id, thread);
    let next = claim.routine.routine.next_run_at;
    assert!(
        next > Utc::now() + chrono::Duration::minutes(59),
        "schedule advanced one hour"
    );
    assert_eq!(claim.routine.routine.last_run_id, Some(claim.run.run_id));
    assert_none(&store.list_due_routines(10).await?);

    // Not due any more (another worker won): nothing happens.
    assert!(
        store
            .claim_routine(routine.id, RoutineTrigger::Due, &ADMISSION, in_one_hour())
            .await?
            .is_none()
    );
    // "Run now" while the earlier run is still outstanding reuses it and leaves the schedule alone.
    let manual = RoutineTrigger::Manual { user_id: user.id };
    let reused = store
        .claim_routine(routine.id, manual, &ADMISSION, in_one_hour())
        .await?
        .ok_or("manual")?;
    assert!(!reused.created);
    assert_eq!(reused.run.run_id, claim.run.run_id);
    assert_eq!(reused.routine.routine.next_run_at, next);
    assert_eq!(
        db.count("SELECT count(*) FROM runs WHERE origin = 'routine'")
            .await?,
        1
    );
    // Strangers cannot trigger it.
    let stranger = create_user(store, "stranger").await?;
    expect_not_found(
        store
            .claim_routine(
                routine.id,
                RoutineTrigger::Manual {
                    user_id: stranger.id,
                },
                &ADMISSION,
                in_one_hour(),
            )
            .await,
    )?;

    // Once the run finished, the next trigger starts fresh work.
    let started = store.claim_next_run(thread, false).await?.ok_or("start")?;
    complete(store, claim.run.run_id, started.attempt, Some("digest")).await?;
    let fresh = store
        .claim_routine(routine.id, manual, &ADMISSION, in_one_hour())
        .await?
        .ok_or("fresh")?;
    assert!(fresh.created);
    assert_ne!(fresh.run.run_id, claim.run.run_id);
    let history = store.list_routine_runs(user.id, routine.id, 10).await?;
    assert_eq!(history.len(), 2);
    assert_eq!(history[0].run_id, fresh.run.run_id, "newest first");
    db.teardown().await
}

#[tokio::test]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn independent_scheduled_tasks_start_each_run_in_a_fresh_conversation() -> TestResult {
    let db = db!();
    let store = db.store();
    let user = create_user(store, "independent").await?;
    let main = store.ensure_main_assistant(user.id).await?.assistant.id;
    let schedule = RoutineSchedule::Interval {
        interval_minutes: 60,
    };
    let routine = store
        .create_routine(
            user.id,
            main,
            routine_input(
                "Independent digest",
                &schedule,
                RoutineDeliveryMode::Alongside,
                Utc::now() + chrono::Duration::minutes(1),
            ),
        )
        .await?
        .routine;
    assert_eq!(routine.execution_count, 0);
    let trigger = RoutineTrigger::Manual { user_id: user.id };

    let first = store
        .claim_routine(routine.id, trigger, &ADMISSION, in_one_hour())
        .await?
        .ok_or("first run")?;
    assert!(first.run.background);
    assert_eq!(first.routine.routine.thread_id, None);
    assert_eq!(first.routine.routine.execution_count, 1);
    let running = store
        .claim_next_run(first.run.thread_id, true)
        .await?
        .ok_or("claim first run")?;
    complete(
        store,
        first.run.run_id,
        running.attempt,
        Some("first digest"),
    )
    .await?;

    let second = store
        .claim_routine(routine.id, trigger, &ADMISSION, in_one_hour())
        .await?
        .ok_or("second run")?;
    assert_eq!(second.routine.routine.thread_id, None);
    assert_eq!(second.routine.routine.execution_count, 2);
    assert_ne!(first.run.thread_id, second.run.thread_id);
    // Truncated history window still leaves exact execution_count on get/list.
    let truncated_history = store.list_routine_runs(user.id, routine.id, 1).await?;
    assert_eq!(truncated_history.len(), 1);
    assert_eq!(
        store
            .get_routine(user.id, routine.id)
            .await?
            .routine
            .execution_count,
        2
    );
    let listed = store.list_routines(user.id, main).await?;
    assert_eq!(listed[0].routine.execution_count, 2);
    let history = store.list_routine_runs(user.id, routine.id, 10).await?;
    assert_eq!(history.len(), 2);
    db.teardown().await
}

#[tokio::test]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn racing_scheduler_workers_trigger_a_due_routine_once() -> TestResult {
    use std::sync::atomic::{AtomicUsize, Ordering};
    let db = db!();
    let store = db.store();
    let user = create_user(store, "race-routine").await?;
    let main = store.ensure_main_assistant(user.id).await?.assistant.id;
    let schedule = RoutineSchedule::Interval {
        interval_minutes: 5,
    };
    let routine = store
        .create_routine(
            user.id,
            main,
            routine_input(
                "Tick",
                &schedule,
                RoutineDeliveryMode::InChat,
                Utc::now() - chrono::Duration::minutes(1),
            ),
        )
        .await?
        .routine
        .id;

    let advanced = Arc::new(AtomicUsize::new(0));
    let workers: Vec<_> = (0..6)
        .map(|_| {
            let (store, advanced) = (store.clone(), Arc::clone(&advanced));
            tokio::spawn(async move {
                store
                    .claim_routine(routine, RoutineTrigger::Due, &ADMISSION, move |_, now| {
                        advanced.fetch_add(1, Ordering::SeqCst);
                        Ok(Some(now + chrono::Duration::minutes(5)))
                    })
                    .await
            })
        })
        .collect();
    let mut winners = 0;
    for worker in workers {
        winners += usize::from(worker.await??.is_some());
    }
    assert_eq!(
        (winners, advanced.load(Ordering::SeqCst)),
        (1, 1),
        "one worker advances and runs it"
    );
    assert_eq!(
        db.count("SELECT count(*) FROM runs WHERE origin = 'routine'")
            .await?,
        1
    );
    db.teardown().await
}

#[tokio::test]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn routine_schedule_edge_cases_roll_back_or_retire_cleanly() -> TestResult {
    let db = db!();
    let store = db.store();
    let user = create_user(store, "edges").await?;
    let main = store.ensure_main_assistant(user.id).await?.assistant.id;
    let soon = Utc::now() + chrono::Duration::minutes(5);
    let once = RoutineSchedule::Once { run_at: soon };

    // A one-time routine must be created in the future and retires after it fires.
    expect_invalid(
        store
            .create_routine(
                user.id,
                main,
                routine_input(
                    "Past",
                    &once,
                    RoutineDeliveryMode::InChat,
                    Utc::now() - chrono::Duration::minutes(1),
                ),
            )
            .await,
        ErrorCode::RoutineFutureRequired,
    )?;
    expect_invalid(
        store
            .create_routine(
                user.id,
                main,
                routine_input(" ", &once, RoutineDeliveryMode::InChat, soon),
            )
            .await,
        ErrorCode::RoutineFieldsRequired,
    )?;
    let one_shot = store
        .create_routine(
            user.id,
            main,
            routine_input("Once", &once, RoutineDeliveryMode::InChat, soon),
        )
        .await?
        .routine
        .id;
    sqlx::query("UPDATE routines SET next_run_at = now() - interval '1 second' WHERE id = $1")
        .bind(one_shot.as_uuid())
        .execute(db.pool())
        .await?;
    let fired = store
        .claim_routine(one_shot, RoutineTrigger::Due, &ADMISSION, |_, _| Ok(None))
        .await?
        .ok_or("claim")?;
    assert!(
        !fired.routine.routine.enabled,
        "a one-time routine disables itself"
    );
    assert_none(&store.list_due_routines(10).await?);

    // A schedule that computes a non-future time aborts the whole claim: no run, no change.
    let interval = RoutineSchedule::Interval {
        interval_minutes: 5,
    };
    let broken = store
        .create_routine(
            user.id,
            main,
            routine_input(
                "Broken",
                &interval,
                RoutineDeliveryMode::InChat,
                Utc::now() - chrono::Duration::minutes(2),
            ),
        )
        .await?
        .routine;
    expect_invalid(
        store
            .claim_routine(broken.id, RoutineTrigger::Due, &ADMISSION, |_, now| {
                Ok(Some(now - chrono::Duration::seconds(1)))
            })
            .await,
        ErrorCode::RoutineFutureRequired,
    )?;
    assert_eq!(db.count("SELECT count(*) FROM runs WHERE origin_id = (SELECT id FROM routines WHERE name = 'Broken')").await?, 0);
    assert_eq!(
        store
            .get_routine(user.id, broken.id)
            .await?
            .routine
            .next_run_at,
        broken.next_run_at
    );

    // Disabled routines and routines of archived Bots are never due.
    let bot = new_bot(store, user.id, "Sleeper").await?;
    let bot_routine = store
        .create_routine(
            user.id,
            bot.assistant.id,
            routine_input(
                "Bot job",
                &interval,
                RoutineDeliveryMode::Alongside,
                Utc::now() - chrono::Duration::minutes(1),
            ),
        )
        .await?
        .routine
        .id;
    sqlx::query("UPDATE routines SET enabled = false WHERE name = 'Broken'")
        .execute(db.pool())
        .await?;
    assert_eq!(
        store
            .list_due_routines(10)
            .await?
            .iter()
            .map(|d| d.routine_id)
            .collect::<Vec<_>>(),
        [bot_routine]
    );
    sqlx::query("UPDATE assistants SET archived_at = now() WHERE id = $1")
        .bind(bot.assistant.id.as_uuid())
        .execute(db.pool())
        .await?;
    assert_none(&store.list_due_routines(10).await?);
    assert!(
        store
            .claim_routine(bot_routine, RoutineTrigger::Due, &ADMISSION, in_one_hour())
            .await?
            .is_none()
    );
    db.teardown().await
}

#[tokio::test]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn bot_routines_run_alongside_in_the_bots_own_chat_with_their_timezone() -> TestResult {
    let db = db!();
    let store = db.store();
    let user = create_user(store, "botroutine").await?;
    let bot = new_bot(store, user.id, "Night owl").await?;
    let bot_thread = bot.assistant.direct_thread_id.ok_or("thread")?;
    let schedule = RoutineSchedule::Daily {
        time_of_day: "09:00".to_owned(),
        timezone: "Asia/Tokyo".to_owned(),
    };
    let routine = store
        .create_routine(
            user.id,
            bot.assistant.id,
            routine_input(
                "Morning",
                &schedule,
                RoutineDeliveryMode::Alongside,
                Utc::now() - chrono::Duration::minutes(1),
            ),
        )
        .await?
        .routine
        .id;

    let claim = store
        .claim_routine(routine, RoutineTrigger::Due, &ADMISSION, in_one_hour())
        .await?
        .ok_or("claim")?;
    assert_eq!(
        claim.run.thread_id, bot_thread,
        "Bot routines use the Bot's direct chat"
    );
    assert!(
        claim.run.background && !claim.run.holds_thread,
        "alongside runs stay out of the chat queue"
    );
    let timezone: String = sqlx::query_scalar("SELECT timezone FROM runs WHERE id = $1")
        .bind(claim.run.run_id.as_uuid())
        .fetch_one(db.pool())
        .await?;
    assert_eq!(timezone, "Asia/Tokyo");
    // A foreground chat turn is not blocked by, and does not claim, the alongside run.
    let (chat, _) = start_run(store, bot_turn(user.id, &bot, "hello")?).await?;
    assert_ne!(chat, claim.run.run_id);
    assert!(store.claim_next_run(bot_thread, true).await?.is_some());
    db.teardown().await
}

// ═══ Background jobs ════════════════════════════════════════════════════════

#[tokio::test]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn background_jobs_dedupe_lease_requeue_retry_and_release() -> TestResult {
    let db = db!();
    let store = db.store();
    let user = create_user(store, "jobs2").await?;
    let kind = BackgroundJobKind::MemoryReindex;
    let ttl = Duration::from_secs(300);
    let key = "memory_reindex:me";

    // Deduplication: the same key never yields two rows.
    let first = store
        .enqueue_background_job(kind, key, user.id, &json!({ "v": 1 }))
        .await?;
    assert_eq!(
        store
            .enqueue_background_job(kind, key, user.id, &json!({ "v": 2 }))
            .await?,
        first
    );
    assert_eq!(db.count("SELECT count(*) FROM background_jobs").await?, 1);

    // A change made while the job runs is never lost: it re-queues the job after completion.
    let lease = store
        .claim_background_job(kind, ttl, 5)
        .await?
        .ok_or("claim")?;
    assert_eq!(
        (lease.job.attempts, lease.job.payload["v"].clone()),
        (1, json!(2))
    );
    assert!(
        store.claim_background_job(kind, ttl, 5).await?.is_none(),
        "leased jobs are exclusive"
    );
    store
        .enqueue_background_job(kind, key, user.id, &json!({ "v": 3 }))
        .await?;
    assert_eq!(
        store
            .complete_background_job(lease.job.id, lease.lease_token)
            .await?,
        BackgroundJobStatus::Queued
    );
    let again = store
        .claim_background_job(kind, ttl, 5)
        .await?
        .ok_or("requeued")?;
    assert_eq!(
        again.job.attempts, 1,
        "requeueing resets the attempt budget"
    );
    assert_eq!(
        store
            .complete_background_job(again.job.id, again.lease_token)
            .await?,
        BackgroundJobStatus::Completed
    );
    expect_conflict(
        store
            .complete_background_job(again.job.id, again.lease_token)
            .await,
        ErrorCode::Conflict,
    )?;

    // Failures back off and finally stick; categorical reasons are recorded verbatim.
    store
        .enqueue_background_job(kind, key, user.id, &json!({}))
        .await?;
    let attempt_one = store
        .claim_background_job(kind, ttl, 2)
        .await?
        .ok_or("retry 1")?;
    assert_eq!(
        store
            .fail_background_job(
                attempt_one.job.id,
                attempt_one.lease_token,
                "provider_down",
                2
            )
            .await?,
        BackgroundJobStatus::Queued
    );
    assert!(
        store.claim_background_job(kind, ttl, 2).await?.is_none(),
        "backing off"
    );
    db.exec("UPDATE background_jobs SET next_attempt_at = now() - interval '1 second'")
        .await?;
    let attempt_two = store
        .claim_background_job(kind, ttl, 2)
        .await?
        .ok_or("retry 2")?;
    assert_eq!(attempt_two.job.attempts, 2);
    assert_eq!(
        store
            .fail_background_job(
                attempt_two.job.id,
                attempt_two.lease_token,
                "provider_down",
                2
            )
            .await?,
        BackgroundJobStatus::Failed
    );
    let jobs = store.list_background_jobs(user.id, 10).await?;
    assert_eq!(
        (jobs[0].status, jobs[0].last_error.as_str()),
        (BackgroundJobStatus::Failed, "provider_down")
    );

    // Release (account maintenance) returns the job without charging an attempt.
    store
        .enqueue_background_job(kind, key, user.id, &json!({}))
        .await?;
    let held = store
        .claim_background_job(kind, ttl, 5)
        .await?
        .ok_or("held")?;
    store
        .release_background_job(held.job.id, held.lease_token, Duration::from_secs(60))
        .await?;
    assert!(
        store.claim_background_job(kind, ttl, 5).await?.is_none(),
        "delayed by the release"
    );
    db.exec("UPDATE background_jobs SET next_attempt_at = now() - interval '1 second'")
        .await?;
    let retried = store
        .claim_background_job(kind, ttl, 5)
        .await?
        .ok_or("after release")?;
    assert_eq!(
        retried.job.attempts, 1,
        "the released attempt was not charged"
    );

    // A crashed worker's lease expires and the job is retried; a crashed final attempt fails.
    db.exec("UPDATE background_jobs SET lease_until = now() - interval '1 second'")
        .await?;
    let takeover = store
        .claim_background_job(kind, ttl, 2)
        .await?
        .ok_or("takeover")?;
    assert_eq!(takeover.job.attempts, 2);
    expect_conflict(
        store
            .complete_background_job(retried.job.id, retried.lease_token)
            .await,
        ErrorCode::Conflict,
    )?;
    db.exec("UPDATE background_jobs SET lease_until = now() - interval '1 second'")
        .await?;
    assert!(store.claim_background_job(kind, ttl, 2).await?.is_none());
    let dead = store.list_background_jobs(user.id, 10).await?;
    assert_eq!(dead[0].status, BackgroundJobStatus::Failed);
    assert!(dead[0].last_error.contains("final attempt"));

    // Skipping records why, and kinds are claimed independently.
    store
        .enqueue_background_job(
            BackgroundJobKind::MemoryExtract,
            "extract:1",
            user.id,
            &json!({}),
        )
        .await?;
    let extract = store
        .claim_background_job(BackgroundJobKind::MemoryExtract, ttl, 5)
        .await?
        .ok_or("extract")?;
    store
        .skip_background_job(extract.job.id, extract.lease_token, "memory_disabled")
        .await?;
    let skipped = store.list_background_jobs(user.id, 10).await?;
    assert!(
        skipped
            .iter()
            .any(|j| j.status == BackgroundJobStatus::Skipped && j.last_error == "memory_disabled")
    );
    db.teardown().await
}

// ═══ Provider traces ════════════════════════════════════════════════════════

use ochi_protocol::ids::TraceId;
use ochi_store::jobs_and_telemetry::{
    PROVIDER_TRACE_MAX_DETAIL_BYTES, PROVIDER_TRACE_MAX_PER_RUN, PROVIDER_TRACE_MAX_TOTAL,
    PROVIDER_TRACE_RETENTION_DAYS, SaveProviderTraceInput,
};

async fn save_trace(
    store: &Store,
    run: Option<RunId>,
    started_at: DateTime<Utc>,
    detail: &Value,
) -> ochi_store::StoreResult<TraceId> {
    let id = TraceId::new_v7();
    store
        .save_provider_trace(&SaveProviderTraceInput {
            id,
            run_id: run,
            started_at,
            summary: &json!({ "ok": true }),
            detail,
        })
        .await?;
    Ok(id)
}

async fn bulk_traces(
    db: &TestDb,
    run: Option<RunId>,
    count: i64,
    newest_age_seconds: i32,
) -> TestResult {
    sqlx::query(
        "INSERT INTO provider_traces (id, run_id, started_at, summary, detail)
         SELECT gen_random_uuid(), $1, now() - make_interval(secs => $2 + g), '{}', '{}'
         FROM generate_series(1, $3) AS g",
    )
    .bind(run.map(RunId::as_uuid))
    .bind(f64::from(newest_age_seconds))
    .bind(count)
    .execute(db.pool())
    .await?;
    Ok(())
}

#[tokio::test]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn provider_traces_are_capped_per_run_and_in_total() -> TestResult {
    let db = db!();
    let store = db.store();
    let user = create_user(store, "traces").await?;
    let thread = direct_thread(store, user.id).await?;
    let (run, _) = start_run(store, human_turn(user.id, thread.id, "trace me")).await?;

    // Per run: fill to the cap, then one more evicts exactly the oldest.
    bulk_traces(&db, Some(run), PROVIDER_TRACE_MAX_PER_RUN, 10).await?;
    assert_eq!(
        db.count("SELECT count(*) FROM provider_traces").await?,
        PROVIDER_TRACE_MAX_PER_RUN
    );
    let oldest: uuid::Uuid =
        sqlx::query_scalar("SELECT id FROM provider_traces ORDER BY started_at ASC LIMIT 1")
            .fetch_one(db.pool())
            .await?;
    let newest = save_trace(store, Some(run), Utc::now(), &json!({ "n": "newest" })).await?;
    assert_eq!(
        db.count("SELECT count(*) FROM provider_traces").await?,
        PROVIDER_TRACE_MAX_PER_RUN
    );
    assert_eq!(
        db.count(&format!(
            "SELECT count(*) FROM provider_traces WHERE id = '{oldest}'"
        ))
        .await?,
        0,
        "oldest evicted"
    );
    assert_eq!(
        store.get_provider_trace(Some(run), newest).await?.detail,
        json!({ "n": "newest" })
    );

    // A run's burst cannot starve other runs or probes: run-less traces count toward the global cap.
    store.clear_provider_traces(None).await?;
    bulk_traces(&db, None, PROVIDER_TRACE_MAX_TOTAL - 1, 10).await?;
    let probe = save_trace(store, None, Utc::now(), &json!({ "probe": 1 })).await?;
    assert_eq!(
        db.count("SELECT count(*) FROM provider_traces").await?,
        PROVIDER_TRACE_MAX_TOTAL
    );
    save_trace(store, None, Utc::now(), &json!({ "probe": 2 })).await?;
    assert_eq!(
        db.count("SELECT count(*) FROM provider_traces").await?,
        PROVIDER_TRACE_MAX_TOTAL,
        "global cap holds"
    );
    assert_eq!(
        store.get_provider_trace(None, probe).await?.detail,
        json!({ "probe": 1 }),
        "recent traces survive"
    );
    db.teardown().await
}

#[tokio::test]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn provider_trace_detail_size_retention_and_listing_rules() -> TestResult {
    let db = db!();
    let store = db.store();
    let user = create_user(store, "trace-rules").await?;
    let thread = direct_thread(store, user.id).await?;
    let (run, _) = start_run(store, human_turn(user.id, thread.id, "trace")).await?;

    // Oversized captures are refused; the largest allowed one is stored whole.
    let huge = json!({ "body": "x".repeat(PROVIDER_TRACE_MAX_DETAIL_BYTES) });
    expect_invalid(
        save_trace(store, Some(run), Utc::now(), &huge).await,
        ErrorCode::PayloadTooLarge,
    )?;
    let largest = json!({ "body": "x".repeat(PROVIDER_TRACE_MAX_DETAIL_BYTES - 100) });
    let stored = save_trace(store, Some(run), Utc::now(), &largest).await?;
    assert_eq!(
        store.get_provider_trace(Some(run), stored).await?.detail,
        largest
    );
    // Unknown runs are rejected by the database, not stored as orphans.
    expect_invalid(
        save_trace(store, Some(RunId::new_v7()), Utc::now(), &json!({})).await,
        ErrorCode::InvalidResourceId,
    )?;

    // Retention: expired captures never linger, whether saved late or already stored.
    let expired = Utc::now() - chrono::Duration::days(i64::from(PROVIDER_TRACE_RETENTION_DAYS) + 1);
    save_trace(store, Some(run), expired, &json!({})).await?;
    assert_eq!(db.count("SELECT count(*) FROM provider_traces").await?, 1);
    bulk_traces(&db, None, 3, 60 * 60 * 24 * 8).await?;
    assert_eq!(store.prune_provider_traces().await?, 3);
    assert_eq!(store.prune_provider_traces().await?, 0);

    // Paging is validated and newest-first; details never appear in listings.
    for n in 0..5 {
        save_trace(
            store,
            Some(run),
            Utc::now() - chrono::Duration::seconds(10 - n),
            &json!({ "n": n }),
        )
        .await?;
    }
    for (limit, offset) in [(0, 0), (101, 0), (10, -1)] {
        expect_invalid(
            store.list_provider_traces(Some(run), limit, offset).await,
            ErrorCode::InvalidPagination,
        )?;
    }
    expect_not_found(
        store
            .list_provider_traces(Some(RunId::new_v7()), 10, 0)
            .await,
    )?;
    let page = store.list_provider_traces(Some(run), 2, 1).await?;
    assert_eq!(
        (page.total, page.items.len(), page.retention_days),
        (6, 2, PROVIDER_TRACE_RETENTION_DAYS)
    );
    assert_eq!(page.max_per_run, PROVIDER_TRACE_MAX_PER_RUN);
    assert!(page.items[0].started_at >= page.items[1].started_at);
    assert!(!format!("{page:?}").contains("xxxx"));
    // A trace is only reachable through its own run; clearing is scoped.
    let other_run_trace = save_trace(store, None, Utc::now(), &json!({})).await?;
    expect_not_found(store.get_provider_trace(Some(run), other_run_trace).await)?;
    assert_eq!(store.clear_provider_traces(Some(run)).await?, 6);
    assert_eq!(db.count("SELECT count(*) FROM provider_traces").await?, 1);
    expect_not_found(
        store
            .clear_provider_traces(Some(RunId::new_v7()))
            .await
            .map(|_| ()),
    )?;
    db.teardown().await
}
