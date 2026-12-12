#[path = "../../ochi-store/tests/common/mod.rs"]
mod pg;

use std::time::Duration;

use ochi_engine::agent_loop::RunnerMode;
use ochi_engine::{EngineConfig, OchiEngine};
use ochi_protocol::api::{CreateThreadRequest, PatchThreadRequest};
use ochi_protocol::domain::{CancelActor, RunPhase, TerminalOutcome};
use pg::{TestDb, TestResult, create_user};
use serde_json::json;

#[tokio::test]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn cancellation_waiting_on_a_claim_stops_the_claimed_attempt() -> TestResult {
    let db = TestDb::acquire().await?;
    let user = create_user(db.store(), "runner").await?;
    let artifacts = tempfile::tempdir()?;
    let engine = OchiEngine::start(
        db.store().clone(),
        None,
        EngineConfig {
            runner_mode: RunnerMode::Demo,
            artifacts_root: artifacts.path().to_path_buf(),
            ..EngineConfig::default()
        },
    )
    .await?;
    let thread = engine
        .create_thread(user.id, &CreateThreadRequest::default())
        .await?;
    engine
        .patch_thread(
            user.id,
            thread.id,
            &PatchThreadRequest {
                title: Some("Cancellation regression".to_owned()),
                ..Default::default()
            },
        )
        .await?;

    // Hold the claimant inside its UPDATE, where it already owns the row lock
    // but an ordinary snapshot read still sees the old queued attempt.
    let mut gate = db.pool().begin().await?;
    let gate_pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(&mut *gate)
        .await?;
    sqlx::query("SELECT pg_advisory_xact_lock(731, $1)")
        .bind(gate_pid)
        .execute(&mut *gate)
        .await?;
    db.exec(&format!(
        "CREATE FUNCTION await_claim() RETURNS trigger LANGUAGE plpgsql AS $$
         BEGIN
             PERFORM pg_advisory_xact_lock(731, {gate_pid});
             RETURN NEW;
         END;
         $$"
    ))
    .await?;
    db.exec(
        "CREATE TRIGGER await_claim BEFORE UPDATE ON runs FOR EACH ROW
         WHEN (OLD.status = 'queued' AND NEW.status = 'running')
         EXECUTE FUNCTION await_claim()",
    )
    .await?;

    let run = engine
        .submit_turn(
            user.id,
            thread.id,
            &serde_json::from_value(json!({ "message": "run slowly ".repeat(300) }))?,
            None,
        )
        .await?
        .pop()
        .ok_or("submission returned no run")?;
    wait_for_lock(&db, gate_pid, false).await?;
    assert_eq!(
        db.store().get_run(run.run_id).await?.phase,
        RunPhase::Queued
    );

    let cancellation = tokio::spawn({
        let engine = engine.clone();
        async move {
            engine
                .cancel_run(user.id, run.run_id, CancelActor::User)
                .await
        }
    });
    wait_for_lock(&db, gate_pid, true).await?;
    gate.commit().await?;

    let accepted = cancellation.await??;
    let terminal = RunPhase::Terminal {
        outcome: TerminalOutcome::Cancelled {
            actor: CancelActor::User,
        },
    };
    assert!(
        matches!(
            accepted.phase,
            RunPhase::Cancelling {
                actor: CancelActor::User
            }
        ) || accepted.phase == terminal
    );
    let persisted = tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let snapshot = db.store().get_run(run.run_id).await?;
            if snapshot.phase.is_terminal() {
                return Ok::<_, ochi_store::StoreError>(snapshot);
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await??;
    assert_eq!(persisted.phase, terminal);
    let repeated = engine
        .cancel_run(user.id, run.run_id, CancelActor::System)
        .await?;
    assert_eq!(repeated.phase, terminal);
    assert_eq!(repeated.seq, persisted.seq);

    engine.shutdown(Some(Duration::from_secs(5))).await;
    db.teardown().await
}

async fn wait_for_lock(db: &TestDb, gate_pid: i32, cancellation: bool) -> TestResult {
    let sql = if cancellation {
        "SELECT EXISTS (
             SELECT 1 FROM pg_stat_activity claimant, pg_stat_activity canceller
             WHERE $1 = ANY(pg_blocking_pids(claimant.pid))
               AND claimant.pid = ANY(pg_blocking_pids(canceller.pid))
         )"
    } else {
        "SELECT EXISTS (
             SELECT 1 FROM pg_stat_activity claimant
             WHERE $1 = ANY(pg_blocking_pids(claimant.pid))
         )"
    };
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            if sqlx::query_scalar::<_, bool>(sql)
                .bind(gate_pid)
                .fetch_one(db.pool())
                .await?
            {
                return Ok::<_, sqlx::Error>(());
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await??;
    Ok(())
}
