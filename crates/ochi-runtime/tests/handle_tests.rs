//! `RunHandle`: lock-free `/head` watch, zero-copy broadcast fan-out, lagged
//! subscriber recovery (`after_seq`), and the park / resume / cancel / terminal
//! reconciliation lifecycle (persist-before-publish).

mod common;

use std::future::{Ready, ready};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::time::Duration;

use chrono::Utc;
use common::{
    TestResult, artifact, background_on, drain_events, frames_of, prompt, round, running, snapshot,
    text_of, wait_for_status,
};
use ochi_protocol::api::RunSnapshotDto;
use ochi_protocol::domain::{
    CancelActor, ComputerPermissionAnswer, DecisionOutcome, ItemBody, ItemState, RunPhase,
    RunStatus, TerminalOutcome, TextPhase, TokenUsage, ToolStepStatus, WaitKind,
};
use ochi_protocol::i18n::ErrorCode;
use ochi_protocol::ids::RunId;
use ochi_protocol::ws::ServerFrame;
use ochi_runtime::{
    EncodedEvent, RunHandle, RunHub, RunHubConfig, RuntimeError, ToolStepUpdate, WaitResolution,
    computer_permission_decision, frame_seq, validate_computer_permission_answer,
};
use parking_lot::Mutex;
use serde_json::json;
use tokio::sync::{Notify, broadcast};

type Persisted = Arc<Mutex<Vec<RunSnapshotDto>>>;
type Persist = Ready<Result<(), String>>;

fn persisted() -> Persisted {
    Arc::new(Mutex::new(Vec::new()))
}

/// Persist hook that records the candidate snapshot and succeeds.
fn record(store: &Persisted) -> impl FnOnce(RunSnapshotDto) -> Persist + use<> {
    let store = Arc::clone(store);
    move |snap| {
        store.lock().push(snap);
        ready(Ok(()))
    }
}

/// Persist hook that fails with `message`.
fn fail(message: &'static str) -> impl FnOnce(RunSnapshotDto) -> Persist {
    move |_| ready(Err(message.to_owned()))
}

/// Rendered cause of a persistence failure.
fn persist_cause<T>(result: Result<T, RuntimeError>) -> String {
    match result {
        Err(RuntimeError::Persist(cause)) => cause.to_string(),
        Err(other) => panic!("expected a persistence failure, got {other:?}"),
        Ok(_) => panic!("expected a persistence failure, got a success"),
    }
}

fn tiny_hub(replay: usize) -> Arc<RunHub> {
    Arc::new(RunHub::new(RunHubConfig {
        broadcast_capacity: 16,
        replay_buffer_capacity: replay,
        ..RunHubConfig::default()
    }))
}

fn restored(hub: &Arc<RunHub>) -> Arc<RunHandle> {
    hub.restore(running())
}

fn say(handle: &RunHandle, text: &str) -> Result<(), RuntimeError> {
    handle.append_text(&round("round-1"), "text", text, TextPhase::Pending)
}

fn answer(text: &str) -> WaitResolution {
    WaitResolution {
        answer: text.to_owned(),
        computer_granted: None,
        decision: None,
    }
}

fn tool(call_id: &str, status: ToolStepStatus) -> ToolStepUpdate {
    ToolStepUpdate {
        call_id: call_id.to_owned(),
        name: "files_read".to_owned(),
        status,
        outcome: None,
        arguments: Some(json!({})),
        output: None,
        screenshot_artifact_id: None,
        duration_ms: None,
    }
}

fn spawn_wait(
    handle: &Arc<RunHandle>,
    store: &Persisted,
    kind: WaitKind,
) -> tokio::task::JoinHandle<Result<String, RuntimeError>> {
    let handle = Arc::clone(handle);
    let store = Arc::clone(store);
    tokio::spawn(async move { handle.wait_for_input(prompt(kind), record(&store)).await })
}

// ── /head ───────────────────────────────────────────────────────────────────

#[tokio::test]
async fn head_changes_are_pushed_through_the_watch_channel() -> TestResult {
    let hub = Arc::new(RunHub::default());
    let handle = restored(&hub);
    let run_id = handle.run_id();
    let mut head = handle.watch_head();
    assert_eq!(
        (head.borrow().seq, head.borrow().status),
        (0, RunStatus::Running)
    );

    say(&handle, "hi")?; // ItemStarted + ItemDelta
    head.changed().await?;
    assert_eq!(head.borrow_and_update().seq, 2);
    assert_eq!(handle.head().seq, handle.snapshot().seq);
    assert_eq!(hub.head(run_id).map(|h| h.seq), Some(2));

    handle.set_resource(Some("desktop".to_owned()));
    wait_for_status(&mut head, RunStatus::WaitingResource).await?;
    handle.set_resource(None);
    wait_for_status(&mut head, RunStatus::Running).await?;
    // An empty resource name also means "released".
    handle.set_resource(Some(String::new()));
    assert_eq!(handle.head().status, RunStatus::Running);

    // The hub exposes the same channel; unknown runs have none.
    let mut via_hub = hub.watch_head(run_id).ok_or("watch_head")?;
    handle.set_resource(Some("desktop".to_owned()));
    wait_for_status(&mut via_hub, RunStatus::WaitingResource).await?;
    let unknown = RunId::new_v4();
    assert!(
        hub.head(unknown).is_none()
            && hub.watch_head(unknown).is_none()
            && hub.get(unknown).is_none()
    );
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn concurrent_head_reads_are_monotonic_and_never_block_the_writer() -> TestResult {
    const READERS: usize = 4;
    let hub = Arc::new(RunHub::default());
    let handle = restored(&hub);
    let writing = Arc::new(AtomicBool::new(true));
    // Writer and readers start together so their work genuinely overlaps.
    let start = Arc::new(tokio::sync::Barrier::new(READERS + 1));

    let readers: Vec<_> = (0..READERS)
        .map(|_| {
            let handle = Arc::clone(&handle);
            let writing = Arc::clone(&writing);
            let start = Arc::clone(&start);
            tokio::spawn(async move {
                start.wait().await;
                let mut last = 0;
                let mut reads = 0_u64;
                loop {
                    let seq = handle.head().seq;
                    assert!(seq >= last, "head went backwards: {seq} < {last}");
                    last = seq;
                    reads += 1;
                    if !writing.load(Ordering::Acquire) {
                        break;
                    }
                    tokio::task::yield_now().await;
                }
                (last, reads)
            })
        })
        .collect();

    start.wait().await;
    for _ in 0..300 {
        say(&handle, "x")?;
        tokio::task::yield_now().await;
    }
    writing.store(false, Ordering::Release);

    let final_seq = handle.snapshot().seq;
    assert_eq!(final_seq, 301, "one started + 300 deltas");
    for reader in readers {
        let (last, reads) = reader.await?;
        assert!(reads > 0 && last <= final_seq);
    }
    assert_eq!(handle.head().seq, final_seq);
    Ok(())
}

// ── Fan-out ─────────────────────────────────────────────────────────────────

#[tokio::test]
async fn every_subscriber_shares_one_encoded_event_without_copying() -> TestResult {
    let hub = Arc::new(RunHub::default());
    let handle = restored(&hub);
    let mut subs = Vec::new();
    for _ in 0..3 {
        subs.push(handle.subscribe(None)?);
    }
    assert_eq!(handle.subscriber_count(), 3);
    for sub in &subs {
        assert_eq!(sub.catch_up.len(), 1);
        assert!(
            matches!(sub.catch_up[0].frame(), ServerFrame::RunSnapshot { snapshot } if snapshot.seq == 0)
        );
    }

    say(&handle, "hello")?;
    let mut received = Vec::new();
    for sub in &mut subs {
        received.push((sub.receiver.recv().await?, sub.receiver.recv().await?));
    }
    let (first_a, second_a) = &received[0];
    assert!(matches!(first_a.frame(), ServerFrame::ItemStarted { .. }));
    assert!(matches!(second_a.frame(), ServerFrame::ItemDelta { delta, .. } if delta == "hello"));
    for (first, second) in &received[1..] {
        assert!(
            Arc::ptr_eq(first_a, first),
            "subscribers must share the same Arc, not clones"
        );
        assert!(Arc::ptr_eq(second_a, second));
        assert!(
            std::ptr::eq(first_a.as_json().as_ptr(), first.as_json().as_ptr()),
            "JSON bytes are shared too"
        );
    }
    // The serialized form is computed once and handed out by reference count.
    let shared_json = second_a.json_arc();
    assert!(std::ptr::eq(
        shared_json.as_ptr(),
        received[2].1.as_json().as_ptr()
    ));

    // Dropping a subscription detaches it immediately.
    drop(subs.pop());
    assert_eq!(handle.subscriber_count(), 2);
    drop(subs);
    assert_eq!(handle.subscriber_count(), 0);
    Ok(())
}

#[tokio::test]
async fn replayed_events_are_the_same_allocations_as_live_ones() -> TestResult {
    let hub = Arc::new(RunHub::default());
    let handle = restored(&hub);
    let mut live = handle.subscribe(None)?;
    say(&handle, "a")?;
    let started = live.receiver.recv().await?;
    live.receiver.recv().await?;

    let late = handle.subscribe(Some(0))?;
    assert_eq!(late.catch_up.len(), 2);
    assert!(Arc::ptr_eq(&started, &late.catch_up[0]));
    Ok(())
}

#[test]
fn encoded_events_carry_wire_json_and_sse_ids_only_for_sequenced_frames() -> TestResult {
    let frames = {
        let mut p = ochi_runtime::RunProjection::new(running());
        p.append_text(&round("r"), "t", "x", TextPhase::Final)?
    };
    let sequenced = EncodedEvent::encode(frames[1].clone())?;
    assert_eq!(sequenced.seq(), Some(2));
    assert_eq!(frame_seq(sequenced.frame()), Some(2));
    assert_eq!(
        serde_json::from_str::<ServerFrame>(sequenced.as_json())?,
        *sequenced.frame()
    );
    assert!(sequenced.to_sse_frame().starts_with("id: 2\ndata: {"));
    assert!(sequenced.to_sse_frame().ends_with("}\n\n"));

    for unsequenced in [
        ServerFrame::Pong { nonce: 9 },
        ServerFrame::Ready {
            protocol_version: 1,
            server_time: Utc::now(),
        },
    ] {
        let event = EncodedEvent::encode(unsequenced)?;
        assert_eq!(event.seq(), None);
        assert!(
            event.to_sse_frame().starts_with("data: {"),
            "no `id:` line without a seq"
        );
    }

    let snapshot_frame = EncodedEvent::encode(ServerFrame::RunSnapshot {
        snapshot: snapshot(RunPhase::Running),
    })?;
    assert_eq!(snapshot_frame.seq(), Some(0));
    Ok(())
}

// ── Lag recovery & after_seq ────────────────────────────────────────────────

#[tokio::test]
async fn a_lagged_subscriber_recovers_from_a_fresh_snapshot() -> TestResult {
    let hub = tiny_hub(8);
    let handle = restored(&hub);
    let mut sub = handle.subscribe(None)?;

    // Far more frames than the 16-slot channel while the subscriber is not reading.
    for _ in 0..100 {
        say(&handle, "x")?;
    }
    let current = handle.snapshot().seq;

    let lagged = match sub.receiver.recv().await {
        Err(broadcast::error::RecvError::Lagged(missed)) => missed,
        other => return Err(format!("expected a lag, got {other:?}").into()),
    };
    assert!(lagged > 0);

    // The transport answers a lag with a fresh authoritative snapshot.
    let recovery = sub.recover_snapshot()?;
    let ServerFrame::RunSnapshot { snapshot } = recovery.frame() else {
        return Err("recovery must be a RunSnapshot".into());
    };
    assert_eq!(snapshot.seq, current);
    assert_eq!(text_of(&snapshot.items[0]), "x".repeat(100));

    // Anything still buffered is at or before the snapshot, so a client that
    // skips `seq <= snapshot.seq` ends up exactly consistent.
    for event in drain_events(&mut sub.receiver) {
        assert!(event.seq().is_some_and(|s| s <= current));
    }
    say(&handle, "!")?;
    let next = sub.receiver.recv().await?;
    assert!(
        next.seq().is_some_and(|s| s > current),
        "live frames continue after recovery"
    );
    Ok(())
}

#[tokio::test]
async fn after_seq_resumes_from_the_replay_buffer_or_falls_back_to_a_snapshot() -> TestResult {
    let hub = tiny_hub(6);
    let handle = restored(&hub);
    say(&handle, "a")?;
    for _ in 0..18 {
        say(&handle, "b")?;
    }
    assert_eq!(handle.snapshot().seq, 20);
    // The ring now holds exactly seq 15..=20.

    let catch_up = |after: Option<i64>| -> Result<Vec<Arc<EncodedEvent>>, serde_json::Error> {
        Ok(handle.subscribe(after)?.catch_up)
    };
    let seqs = |events: &[Arc<EncodedEvent>]| -> Vec<i64> {
        events.iter().filter_map(|e| e.seq()).collect()
    };

    // Fully caught up: nothing to send.
    assert_eq!(catch_up(Some(20))?.len(), 0);
    // Inside the window: only the missing tail, in order.
    assert_eq!(seqs(&catch_up(Some(18))?), [19, 20]);
    // The oldest recoverable position is the one just before the ring's first frame.
    assert_eq!(seqs(&catch_up(Some(14))?), [15, 16, 17, 18, 19, 20]);

    // Anything older, brand-new, or from the future gets one authoritative snapshot.
    for after in [Some(13), Some(0), None, Some(21), Some(500), Some(-1)] {
        let events = catch_up(after)?;
        assert_eq!(events.len(), 1, "after={after:?}");
        assert!(
            matches!(events[0].frame(), ServerFrame::RunSnapshot { snapshot } if snapshot.seq == 20),
            "after={after:?}"
        );
    }
    Ok(())
}

#[tokio::test]
async fn without_a_replay_buffer_every_resume_is_a_snapshot() -> TestResult {
    let hub = tiny_hub(0);
    let handle = restored(&hub);
    say(&handle, "a")?;
    let events = handle.subscribe(Some(1))?.catch_up;
    assert_eq!(events.len(), 1);
    assert!(matches!(events[0].frame(), ServerFrame::RunSnapshot { .. }));
    // Even a brand-new run with an empty ring cannot replay.
    let fresh = hub.restore(running());
    assert!(matches!(
        fresh.subscribe(Some(-5))?.catch_up[0].frame(),
        ServerFrame::RunSnapshot { .. }
    ));
    Ok(())
}

// ── Park / wait / resume ────────────────────────────────────────────────────

#[tokio::test]
async fn parking_persists_before_publishing_and_resume_persists_before_waking() -> TestResult {
    let hub = Arc::new(RunHub::default());
    let handle = restored(&hub);
    let store = persisted();
    let mut live = handle.subscribe(None)?.receiver;

    let question = prompt(WaitKind::Question);
    handle.park(question.clone(), record(&store)).await?;
    {
        let saved = store.lock();
        assert_eq!(saved.len(), 1);
        assert_eq!(saved[0].seq, 1);
        assert!(
            matches!(&saved[0].phase, RunPhase::WaitingUser { prompt } if prompt.checkpoint_id == question.checkpoint_id)
        );
    }
    assert_eq!(handle.head().status, RunStatus::WaitingUser);
    assert_eq!(handle.snapshot().seq, 1);
    assert!(matches!(
        live.recv().await?.frame(),
        ServerFrame::RunPhaseChanged {
            phase: RunPhase::WaitingUser { .. },
            ..
        }
    ));

    // A run that is not running cannot be parked again.
    let again = handle
        .park(prompt(WaitKind::Question), record(&store))
        .await;
    assert!(matches!(again, Err(RuntimeError::Cancelled)));

    assert!(handle.resume_with(answer("go on"), record(&store)).await?);
    assert_eq!(handle.head().status, RunStatus::Running);
    assert_eq!(store.lock()[1].phase, RunPhase::Running);
    assert_eq!(store.lock()[1].seq, handle.snapshot().seq);
    // A second answer finds nothing to resume.
    assert!(!handle.resume_with(answer("again"), record(&store)).await?);
    Ok(())
}

#[tokio::test]
async fn a_persistence_failure_while_parking_leaves_the_run_running() {
    let hub = Arc::new(RunHub::default());
    let handle = restored(&hub);
    let result = handle
        .park(prompt(WaitKind::Approval), fail("disk full"))
        .await;
    assert_eq!(persist_cause(result), "disk full");
    assert_eq!(handle.head().status, RunStatus::Running);
    assert_eq!(handle.snapshot().seq, 0, "nothing was published");
}

#[test]
fn a_persistence_failure_keeps_the_hook_cause_as_its_source() {
    use std::error::Error;

    let err = RuntimeError::Persist(Box::new(std::io::Error::other("disk full")));
    assert_eq!(err.to_string(), "persistence failed: disk full");
    assert_eq!(
        err.source().map(ToString::to_string).as_deref(),
        Some("disk full")
    );
}

#[tokio::test]
async fn waiting_for_input_blocks_until_the_answer_is_persisted_and_delivered() -> TestResult {
    let hub = Arc::new(RunHub::default());
    let handle = restored(&hub);
    let store = persisted();
    let log: Arc<Mutex<Vec<&'static str>>> = Arc::new(Mutex::new(Vec::new()));
    let mut head = handle.watch_head();

    let waiter = {
        let handle = Arc::clone(&handle);
        let store = Arc::clone(&store);
        let log = Arc::clone(&log);
        tokio::spawn(async move {
            let result = handle
                .wait_for_input(prompt(WaitKind::Question), record(&store))
                .await;
            log.lock().push("woken");
            result
        })
    };
    wait_for_status(&mut head, RunStatus::WaitingUser).await?;
    assert_eq!(
        store.lock().len(),
        1,
        "the wait itself was persisted before it became visible"
    );

    // Only one in-flight wait per run.
    let second = handle
        .wait_for_input(prompt(WaitKind::Question), record(&store))
        .await;
    assert!(
        matches!(second, Err(RuntimeError::InvalidWaitState(_))),
        "{second:?}"
    );

    // The log proves persistence happens strictly before the executor wakes.
    let order = Arc::clone(&log);
    let persist_then_log = move |_snap: RunSnapshotDto| {
        order.lock().push("persisted");
        ready(Ok::<(), String>(()))
    };
    assert!(handle.resume_with(answer("blue"), persist_then_log).await?);
    assert_eq!(waiter.await??, "blue");
    assert_eq!(*log.lock(), ["persisted", "woken"]);
    assert_eq!(handle.head().status, RunStatus::Running);

    // The wait slot is reusable afterwards.
    let next = spawn_wait(&handle, &store, WaitKind::Question);
    wait_for_status(&mut head, RunStatus::WaitingUser).await?;
    assert!(handle.resume_with(answer("red"), record(&store)).await?);
    assert_eq!(next.await??, "red");
    Ok(())
}

#[tokio::test]
async fn failed_persistence_keeps_a_waiting_run_waiting_and_retryable() -> TestResult {
    let hub = Arc::new(RunHub::default());
    let handle = restored(&hub);
    let store = persisted();
    let mut head = handle.watch_head();

    // The wait never becomes visible if it cannot be persisted, and the slot survives.
    let result = handle
        .wait_for_input(prompt(WaitKind::Question), fail("db down"))
        .await;
    assert_eq!(persist_cause(result), "db down");
    assert_eq!(handle.head().status, RunStatus::Running);

    let mut waiter = spawn_wait(&handle, &store, WaitKind::Question);
    wait_for_status(&mut head, RunStatus::WaitingUser).await?;

    // A failed resume neither wakes the executor nor changes the visible state.
    let failed = handle.resume_with(answer("x"), fail("db down")).await;
    assert_eq!(persist_cause(failed), "db down");
    assert_eq!(handle.head().status, RunStatus::WaitingUser);
    assert!(
        tokio::time::timeout(Duration::from_millis(100), &mut waiter)
            .await
            .is_err(),
        "waiter must stay blocked"
    );

    assert!(handle.resume_with(answer("x"), record(&store)).await?);
    assert_eq!(waiter.await??, "x");
    Ok(())
}

#[tokio::test]
async fn computer_permission_answers_are_validated_and_recorded_as_typed_decisions() -> TestResult {
    let cases = [
        (
            "allow_once",
            ComputerPermissionAnswer::AllowOnce,
            DecisionOutcome::AllowedOnce,
            true,
        ),
        (
            "allow_thread",
            ComputerPermissionAnswer::AllowThread,
            DecisionOutcome::AllowedChat,
            true,
        ),
        (
            "allow_session",
            ComputerPermissionAnswer::AllowThread,
            DecisionOutcome::AllowedChat,
            true,
        ),
        (
            "deny",
            ComputerPermissionAnswer::Deny,
            DecisionOutcome::Denied,
            false,
        ),
    ];
    for (raw, choice, outcome, granted) in cases {
        let hub = Arc::new(RunHub::default());
        let handle = restored(&hub);
        let store = persisted();
        let ask = prompt(WaitKind::ComputerPermission);
        let waiter = {
            let handle = Arc::clone(&handle);
            let store = Arc::clone(&store);
            let ask = ask.clone();
            tokio::spawn(async move { handle.wait_for_input(ask, record(&store)).await })
        };
        wait_for_status(&mut handle.watch_head(), RunStatus::WaitingUser).await?;
        let persisted_before = store.lock().len();

        // An invalid choice is rejected before anything is persisted or woken.
        let bad = handle
            .resume_with(answer("sure, why not"), record(&store))
            .await;
        assert!(
            matches!(bad, Err(RuntimeError::InvalidWaitState(_))),
            "{bad:?}"
        );
        assert_eq!(store.lock().len(), persisted_before);
        assert_eq!(handle.head().status, RunStatus::WaitingUser);

        let resolution = WaitResolution {
            answer: raw.to_owned(),
            computer_granted: Some(granted),
            decision: Some(computer_permission_decision(&ask, choice)),
        };
        assert!(
            handle.resume_with(resolution, record(&store)).await?,
            "{raw}"
        );
        assert_eq!(waiter.await??, raw);

        let snap = handle.snapshot();
        assert_eq!(snap.computer_granted, granted, "{raw}");
        assert_eq!(snap.decisions.len(), 1);
        assert_eq!(snap.decisions[0].outcome, outcome);
        assert_eq!(snap.decisions[0].checkpoint_id, ask.checkpoint_id);
        // The durable copy already carried the receipt and the grant.
        let saved = store.lock().last().cloned().ok_or("persisted snapshot")?;
        assert_eq!(
            (saved.computer_granted, saved.decisions.len()),
            (granted, 1)
        );
    }
    Ok(())
}

#[test]
fn computer_permission_choices_map_to_decisions() {
    assert_eq!(
        validate_computer_permission_answer("allow_once").ok(),
        Some(ComputerPermissionAnswer::AllowOnce)
    );
    assert_eq!(
        validate_computer_permission_answer("allow_thread").ok(),
        Some(ComputerPermissionAnswer::AllowThread)
    );
    assert_eq!(
        validate_computer_permission_answer("allow_session").ok(),
        Some(ComputerPermissionAnswer::AllowThread)
    );
    assert_eq!(
        validate_computer_permission_answer("deny").ok(),
        Some(ComputerPermissionAnswer::Deny)
    );
    for invalid in ["", "ALLOW_ONCE", "yes", "allow"] {
        assert!(matches!(
            validate_computer_permission_answer(invalid),
            Err(RuntimeError::InvalidWaitState(_))
        ));
    }

    let ask = prompt(WaitKind::ComputerPermission);
    let decision = computer_permission_decision(&ask, ComputerPermissionAnswer::AllowThread);
    assert_eq!(decision.answer.as_deref(), Some("allow_thread"));
    assert_eq!(decision.outcome, DecisionOutcome::AllowedChat);
    assert_eq!(
        (decision.kind, decision.checkpoint_id),
        (ask.kind, ask.checkpoint_id)
    );
    assert_eq!(
        (decision.question, decision.options),
        (ask.question, ask.options)
    );
}

// ── Cancel ──────────────────────────────────────────────────────────────────

#[tokio::test]
async fn cancel_waits_for_persistence_and_keeps_the_run_busy_until_then() -> TestResult {
    let hub = Arc::new(RunHub::default());
    let handle = restored(&hub);
    let store = persisted();
    let gate = Arc::new(Notify::new());

    let cancelling = {
        let handle = Arc::clone(&handle);
        let store = Arc::clone(&store);
        let gate = Arc::clone(&gate);
        tokio::spawn(async move {
            handle
                .cancel_with(CancelActor::User, move |snap| async move {
                    gate.notified().await;
                    store.lock().push(snap);
                    Ok::<(), String>(())
                })
                .await
        })
    };
    tokio::time::sleep(Duration::from_millis(50)).await;
    // The slow write has not finished: the run is still live and uncancelled.
    assert!(!handle.is_cancelled());
    assert_eq!(handle.head().status, RunStatus::Running);
    assert!(!handle.cancellation_token().is_cancelled());

    gate.notify_one();
    assert!(cancelling.await??);
    assert!(handle.is_cancelled());
    assert_eq!(handle.head().status, RunStatus::Cancelling);
    {
        let saved = store.lock();
        assert_eq!(saved[0].seq, 1);
        assert_eq!(
            saved[0].phase,
            RunPhase::Cancelling {
                actor: CancelActor::User
            }
        );
    }
    // A second request while already cancelling is a no-op.
    assert!(
        !handle
            .cancel_with(CancelActor::System, record(&store))
            .await?
    );
    assert!(!handle.cancel_now(CancelActor::System));
    Ok(())
}

#[tokio::test]
async fn a_failed_cancel_write_does_not_cancel_the_run() -> TestResult {
    let hub = Arc::new(RunHub::default());
    let handle = restored(&hub);
    let result = handle.cancel_with(CancelActor::User, fail("db down")).await;
    assert_eq!(persist_cause(result), "db down");
    assert!(!handle.is_cancelled());
    assert_eq!(handle.head().status, RunStatus::Running);
    // It can simply be retried.
    assert!(handle.cancel_now(CancelActor::User));
    assert!(handle.is_cancelled());
    Ok(())
}

#[tokio::test]
async fn cancelling_a_waiting_run_wakes_the_executor_with_cancelled() -> TestResult {
    let hub = Arc::new(RunHub::default());
    let handle = restored(&hub);
    let store = persisted();
    let mut head = handle.watch_head();
    let waiter = spawn_wait(&handle, &store, WaitKind::Question);
    wait_for_status(&mut head, RunStatus::WaitingUser).await?;

    assert!(
        handle
            .cancel_with(CancelActor::Timeout, record(&store))
            .await?
    );
    assert!(matches!(waiter.await?, Err(RuntimeError::Cancelled)));
    // The cancelled handle refuses to open any new wait or resume.
    let after = handle
        .wait_for_input(prompt(WaitKind::Question), record(&store))
        .await;
    assert!(matches!(after, Err(RuntimeError::Cancelled)));
    assert!(!handle.resume_with(answer("late"), record(&store)).await?);
    Ok(())
}

#[tokio::test]
async fn terminal_runs_cannot_be_cancelled() -> TestResult {
    let hub = Arc::new(RunHub::default());
    let handle = restored(&hub);
    handle.finish_local(TerminalOutcome::Completed);
    assert!(
        !handle
            .cancel_with(CancelActor::User, fail("never called"))
            .await?
    );
    assert!(!handle.cancel_now(CancelActor::User));
    Ok(())
}

// ── Finalise ────────────────────────────────────────────────────────────────

#[tokio::test]
async fn a_cancelled_run_always_finalises_as_cancelled_by_the_original_actor() -> TestResult {
    let hub = Arc::new(RunHub::default());
    let handle = restored(&hub);
    let store = persisted();
    assert!(
        handle
            .cancel_with(CancelActor::Timeout, record(&store))
            .await?
    );

    // Whatever the executor claims, the cancel request decides the outcome.
    let snap = handle
        .finalize(TerminalOutcome::Completed, record(&store))
        .await?;
    assert_eq!(
        snap.phase,
        RunPhase::Terminal {
            outcome: TerminalOutcome::Cancelled {
                actor: CancelActor::Timeout
            }
        }
    );
    assert_eq!(handle.head().status, RunStatus::Cancelled);
    assert_eq!(
        store.lock().last().map(|s| s.phase.status()),
        Some(RunStatus::Cancelled)
    );
    Ok(())
}

#[tokio::test]
async fn finalize_persists_the_terminal_snapshot_before_publishing_it() -> TestResult {
    let hub = Arc::new(RunHub::default());
    let mut start = running();
    start.computer_granted = true;
    let handle = hub.restore(start);
    let store = persisted();
    say(&handle, "partial")?;
    let mut sub = handle.subscribe(None)?.receiver;

    let calls = Arc::new(AtomicUsize::new(0));
    let published_during_persist = Arc::new(AtomicBool::new(true));
    let snap = {
        let calls = Arc::clone(&calls);
        let seen = Arc::clone(&published_during_persist);
        let store = Arc::clone(&store);
        let probe = Arc::clone(&handle);
        handle
            .finalize(TerminalOutcome::Completed, move |candidate| {
                calls.fetch_add(1, Ordering::SeqCst);
                // While the write is in flight, observers still see a live run.
                seen.store(probe.head().status.is_terminal(), Ordering::SeqCst);
                store.lock().push(candidate);
                ready(Ok::<(), String>(()))
            })
            .await?
    };

    assert!(
        !published_during_persist.load(Ordering::SeqCst),
        "terminal state was visible before it was durable"
    );
    assert_eq!(calls.load(Ordering::SeqCst), 1);
    assert_eq!(snap.phase.status(), RunStatus::Completed);
    assert!(
        !snap.computer_granted,
        "a finished run expires its computer grant"
    );
    assert!(snap.items.iter().all(|i| i.state != ItemState::Streaming));
    assert_eq!(store.lock()[0].phase, snap.phase);
    assert!(!store.lock()[0].computer_granted);
    assert!(
        handle.is_cancelled(),
        "the executor's token fires once the run is over"
    );

    // Subscribers saw the closure of open items, then the terminal phase last.
    let frames = frames_of(&drain_events(&mut sub));
    assert!(matches!(
        frames.first(),
        Some(ServerFrame::ItemStateChanged {
            state: ItemState::Interrupted,
            ..
        })
    ));
    assert!(matches!(
        frames.last(),
        Some(ServerFrame::RunPhaseChanged {
            phase: RunPhase::Terminal {
                outcome: TerminalOutcome::Completed
            },
            ..
        })
    ));

    // Finalising again is a no-op that returns the same terminal snapshot.
    let again = handle
        .finalize(TerminalOutcome::Completed, fail("must not persist twice"))
        .await?;
    assert_eq!(again.seq, snap.seq);
    assert_eq!(handle.head().status, RunStatus::Completed);
    Ok(())
}

#[tokio::test]
async fn a_failed_terminal_write_is_reported_and_the_run_still_ends_failed() -> TestResult {
    let hub = Arc::new(RunHub::default());
    let handle = restored(&hub);
    let result = handle
        .finalize(TerminalOutcome::Completed, fail("db down"))
        .await;
    assert_eq!(persist_cause(result), "db down");

    // Memory never claims a success that was not made durable.
    assert!(matches!(
        handle.snapshot().phase,
        RunPhase::Terminal {
            outcome: TerminalOutcome::Failed {
                code: ErrorCode::RunFailed,
                ..
            }
        }
    ));
    assert_eq!(handle.head().status, RunStatus::Failed);
    assert!(handle.is_cancelled());
    Ok(())
}

#[tokio::test]
async fn requested_outcomes_survive_finalisation() -> TestResult {
    let cases = [
        TerminalOutcome::Completed,
        TerminalOutcome::Failed {
            code: ErrorCode::ProviderRequestFailed,
            message: "boom".to_owned(),
            params: None,
        },
        TerminalOutcome::Interrupted {
            code: ErrorCode::RunInterrupted,
            message: "server restart".to_owned(),
        },
    ];
    for outcome in cases {
        let hub = Arc::new(RunHub::default());
        let handle = restored(&hub);
        let snap = handle
            .finalize(outcome.clone(), record(&persisted()))
            .await?;
        assert_eq!(snap.phase, RunPhase::Terminal { outcome });
    }
    Ok(())
}

#[tokio::test]
async fn a_run_cancelled_from_outside_finalises_as_interrupted() -> TestResult {
    // Hub shutdown cancels the token without a user/system cancel request.
    let hub = Arc::new(RunHub::default());
    let handle = restored(&hub);
    hub.shutdown(Duration::from_secs(1)).await?;
    assert!(handle.is_cancelled());

    let snap = handle
        .finalize(TerminalOutcome::Completed, record(&persisted()))
        .await?;
    assert!(matches!(
        snap.phase,
        RunPhase::Terminal {
            outcome: TerminalOutcome::Interrupted {
                code: ErrorCode::RunInterrupted,
                ..
            }
        }
    ));

    // `finish_local` follows the same rules without persistence.
    let hub = Arc::new(RunHub::default());
    let handle = restored(&hub);
    handle.cancel_now(CancelActor::User);
    let snap = handle.finish_local(TerminalOutcome::Completed);
    assert_eq!(
        snap.phase,
        RunPhase::Terminal {
            outcome: TerminalOutcome::Cancelled {
                actor: CancelActor::User
            }
        }
    );
    assert_eq!(
        handle.finish_local(TerminalOutcome::Completed).seq,
        snap.seq,
        "idempotent"
    );
    Ok(())
}

#[tokio::test]
async fn work_in_flight_when_cancel_arrives_keeps_its_real_outcome() -> TestResult {
    let hub = Arc::new(RunHub::default());
    let handle = restored(&hub);
    let r = round("round-1");
    handle.update_tool(&r, tool("call-1", ToolStepStatus::Running))?;
    assert!(handle.cancel_now(CancelActor::User));

    // Output and new work are refused once cancelled...
    assert!(matches!(say(&handle, "late"), Err(RuntimeError::Cancelled)));
    assert!(matches!(
        handle.update_tool(&r, tool("call-2", ToolStepStatus::Running)),
        Err(RuntimeError::Cancelled)
    ));
    assert!(matches!(
        handle.update_tool_progress("call-1", "x".to_owned()),
        Err(RuntimeError::Cancelled)
    ));
    // ...but the tool that already ran may still report what really happened.
    handle.update_tool(&r, tool("call-1", ToolStepStatus::Completed))?;

    let snap = handle
        .finalize(TerminalOutcome::Completed, record(&persisted()))
        .await?;
    assert_eq!(snap.phase.status(), RunStatus::Cancelled);
    assert_eq!(snap.items.len(), 1);
    assert_eq!(snap.items[0].state, ItemState::Completed);
    assert!(matches!(
        &snap.items[0].body,
        ItemBody::Tool {
            status: ToolStepStatus::Completed,
            ..
        }
    ));

    // A terminal run accepts no further output at all.
    assert!(matches!(say(&handle, "x"), Err(RuntimeError::Cancelled)));
    assert!(matches!(
        handle.end_round(&r, true),
        Err(RuntimeError::Cancelled)
    ));
    Ok(())
}

// ── Misc handle operations ──────────────────────────────────────────────────

#[tokio::test]
async fn usage_artifacts_and_grants_are_published_to_subscribers() -> TestResult {
    let hub = Arc::new(RunHub::default());
    let mut start = running();
    start.computer_granted = true;
    let handle = hub.restore(start);
    let mut sub = handle.subscribe(None)?.receiver;

    handle.add_usage(&TokenUsage {
        input_tokens: Some(4),
        ..TokenUsage::default()
    });
    handle.add_usage(&TokenUsage {
        input_tokens: Some(6),
        output_tokens: Some(1),
        ..TokenUsage::default()
    });
    let report = artifact("report.txt");
    handle.publish_artifact(report.clone());
    handle.revoke_computer_grant();

    let snap = handle.snapshot();
    assert_eq!(
        (snap.usage.input_tokens, snap.usage.output_tokens),
        (Some(10), Some(1))
    );
    assert_eq!(snap.artifacts, vec![report.clone()]);
    assert!(!snap.computer_granted);
    assert_eq!(
        snap.phase,
        RunPhase::Running,
        "revoking a grant does not change the phase"
    );

    let frames = frames_of(&drain_events(&mut sub));
    assert_eq!(frames.len(), 4);
    assert!(
        matches!(&frames[2], ServerFrame::RunArtifactPublished { artifact_id, .. } if *artifact_id == report.id)
    );
    assert!(matches!(
        &frames[3],
        ServerFrame::RunPhaseChanged {
            phase: RunPhase::Running,
            ..
        }
    ));
    Ok(())
}

#[test]
fn handle_metadata_reflects_the_snapshot_it_was_built_from() {
    let hub = RunHub::default();
    let foreground = hub.restore(running());
    assert!(foreground.holds_thread() && !foreground.is_background() && !foreground.is_started());
    let thread = foreground.thread_id();
    let background = hub.restore(background_on(thread));
    assert!(background.is_background() && !background.holds_thread());
    assert_eq!(background.thread_id(), thread);
    let printed = format!("{foreground:?}");
    assert!(printed.contains("RunHandle") && printed.contains(&foreground.run_id().to_string()));
}

// ── External snapshots ──────────────────────────────────────────────────────

fn terminal(seq: i64) -> RunSnapshotDto {
    RunSnapshotDto {
        seq,
        phase: RunPhase::Terminal {
            outcome: TerminalOutcome::Completed,
        },
        ..running()
    }
}

#[tokio::test]
async fn external_snapshots_are_adopted_only_when_newer_and_not_executing() -> TestResult {
    let hub = Arc::new(RunHub::default());
    let base = RunSnapshotDto {
        seq: 5,
        ..running()
    };
    let handle = hub.apply_snapshot(base.clone());
    assert_eq!(handle.snapshot().seq, 5);

    // A stale write from another node never rewinds the live state.
    hub.apply_snapshot(RunSnapshotDto {
        seq: 3,
        phase: terminal(3).phase,
        ..base.clone()
    });
    assert_eq!(
        (handle.head().seq, handle.head().status),
        (5, RunStatus::Running)
    );

    // A newer terminal snapshot is adopted and reconciled (no leaked streaming state).
    let mut open = hub.restore(running());
    say(&open, "partial")?;
    let mut newer = open.snapshot();
    newer.seq = 40;
    newer.phase = RunPhase::Terminal {
        outcome: TerminalOutcome::Completed,
    };
    newer.computer_granted = true;
    open = hub.apply_snapshot(newer);
    assert_eq!(
        (open.head().seq, open.head().status),
        (40, RunStatus::Completed)
    );
    assert!(!open.snapshot().computer_granted);
    assert!(
        open.snapshot()
            .items
            .iter()
            .all(|i| i.state == ItemState::Interrupted)
    );
    Ok(())
}

#[tokio::test]
async fn an_executing_foreground_run_ignores_external_snapshots_but_a_parked_background_run_adopts_them()
-> TestResult {
    let hub = Arc::new(RunHub::default());
    let release = Arc::new(Notify::new());

    let foreground = {
        let release = Arc::clone(&release);
        hub.start(running(), move |_| {
            Box::pin(async move { release.notified().await })
                as std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send>>
        })?
    };
    let mut newer = foreground.snapshot();
    newer.seq = 50;
    newer.phase = RunPhase::Terminal {
        outcome: TerminalOutcome::Completed,
    };
    hub.apply_snapshot(newer);
    assert_eq!(
        foreground.head().status,
        RunStatus::Running,
        "the live executor is authoritative"
    );

    // A background run that parked (waiting for a human) takes the resumed state from storage.
    let background = {
        let release = Arc::clone(&release);
        hub.start(background_on(foreground.thread_id()), move |_| {
            Box::pin(async move { release.notified().await })
                as std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send>>
        })?
    };
    background
        .park(prompt(WaitKind::Approval), record(&persisted()))
        .await?;
    assert_eq!(background.head().status, RunStatus::WaitingUser);
    let mut resumed = background.snapshot();
    resumed.seq = 7;
    resumed.phase = RunPhase::Running;
    hub.apply_snapshot(resumed);
    assert_eq!(
        (background.head().status, background.head().seq),
        (RunStatus::Running, 7)
    );

    release.notify_waiters();
    Ok(())
}

#[tokio::test]
async fn a_run_can_park_and_resume_more_than_once() -> TestResult {
    let hub = Arc::new(RunHub::default());
    let handle = restored(&hub);
    let store = persisted();

    for cycle in 1..=3 {
        handle
            .park(prompt(WaitKind::Approval), record(&store))
            .await?;
        assert_eq!(
            handle.head().status,
            RunStatus::WaitingUser,
            "cycle {cycle}"
        );
        let resumed = handle
            .resume_with(answer("approved"), record(&store))
            .await?;
        assert!(
            resumed,
            "cycle {cycle}: resume reported failure after persisting"
        );
        assert_eq!(handle.head().status, RunStatus::Running, "cycle {cycle}");
    }
    Ok(())
}
