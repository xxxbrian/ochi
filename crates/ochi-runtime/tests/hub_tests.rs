//! `RunHub`: admission (single active run per thread), restore/adopt, graceful
//! `drain` vs forced `shutdown`, pruning and thread forgetting.

mod common;

use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use common::{
    TestResult, background_on, drain_events, frames_of, round, running, running_on, snapshot,
    updated_before,
};
use ochi_protocol::api::RunSnapshotDto;
use ochi_protocol::domain::{RunPhase, RunStatus, TerminalOutcome, TextPhase};
use ochi_protocol::events::ServerFrame;
use ochi_protocol::ids::ThreadId;
use ochi_runtime::{RunHandle, RunHub, RunHubConfig, RuntimeError};
use parking_lot::Mutex;
use tokio::sync::{Barrier, watch};

type Work = Pin<Box<dyn Future<Output = ()> + Send>>;

/// A latch that tasks wait on; opening it is never missed, whatever the ordering.
#[derive(Clone, Debug)]
struct Gate(Arc<watch::Sender<bool>>);

impl Gate {
    fn new() -> Self {
        Self(Arc::new(watch::channel(false).0))
    }

    fn open(&self) {
        self.0.send_replace(true);
    }

    async fn wait(&self) {
        let mut rx = self.0.subscribe();
        let _ = rx.wait_for(|open| *open).await;
    }
}

/// Work that runs until `gate` opens.
fn blocked(gate: &Gate) -> impl FnOnce(Arc<RunHandle>) -> Work + Send + 'static + use<> {
    let gate = gate.clone();
    move |_| Box::pin(async move { gate.wait().await })
}

async fn eventually(mut condition: impl FnMut() -> bool) -> Result<(), &'static str> {
    for _ in 0..1_000 {
        if condition() {
            return Ok(());
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    Err("condition was not reached in time")
}

fn run_ids(hub: &RunHub, thread: ThreadId) -> Option<ochi_protocol::ids::RunId> {
    hub.active_run_for_thread(thread).map(|h| h.run_id())
}

// ── Admission ───────────────────────────────────────────────────────────────

#[tokio::test]
async fn only_one_foreground_run_may_hold_a_thread() -> TestResult {
    let hub = Arc::new(RunHub::default());
    let thread = ThreadId::new_v4();
    let gate = Gate::new();

    let first = hub.start(running_on(thread), blocked(&gate))?;
    assert!(first.is_started());
    assert_eq!(run_ids(&hub, thread), Some(first.run_id()));

    let second = hub.start(running_on(thread), blocked(&gate));
    assert!(matches!(second.err(), Some(RuntimeError::RunExists)));
    assert_eq!(hub.len(), 1, "a rejected run is never registered");

    // Starting the very same run again while it executes is rejected as well.
    let again = hub.start(first.snapshot(), blocked(&gate));
    assert!(matches!(again.err(), Some(RuntimeError::RunExists)));
    assert!(Arc::ptr_eq(
        &hub.get(first.run_id()).ok_or("missing")?,
        &first
    ));

    gate.open();
    Ok(())
}

#[tokio::test]
async fn background_other_thread_and_non_holding_runs_do_not_compete() -> TestResult {
    let hub = Arc::new(RunHub::default());
    let thread = ThreadId::new_v4();
    let gate = Gate::new();

    let foreground = hub.start(running_on(thread), blocked(&gate))?;
    let elsewhere = hub.start(running(), blocked(&gate))?;
    let background = hub.start(background_on(thread), blocked(&gate))?;
    let mut shared = running_on(thread);
    shared.holds_thread = false;
    let side = hub.start(shared, blocked(&gate))?;

    assert_eq!(hub.len(), 4);
    assert_eq!(hub.active_count(), 4);
    assert_eq!(
        run_ids(&hub, thread),
        Some(foreground.run_id()),
        "side runs never take the slot"
    );
    assert_eq!(
        run_ids(&hub, elsewhere.thread_id()),
        Some(elsewhere.run_id())
    );
    assert!(background.is_started() && side.is_started());

    gate.open();
    Ok(())
}

#[tokio::test]
async fn the_slot_is_released_when_the_executor_ends_but_never_stolen_from_a_successor()
-> TestResult {
    let hub = Arc::new(RunHub::default());
    let thread = ThreadId::new_v4();
    let (first_gate, second_gate) = (Gate::new(), Gate::new());

    let first = hub.start(running_on(thread), blocked(&first_gate))?;
    // The run finishes (terminal) while its task is still winding down...
    first.finish_local(TerminalOutcome::Completed);
    assert_eq!(
        run_ids(&hub, thread),
        None,
        "a terminal run is no longer 'active'"
    );
    // ...so the next turn on the thread may start immediately.
    let second = hub.start(running_on(thread), blocked(&second_gate))?;
    assert_eq!(run_ids(&hub, thread), Some(second.run_id()));

    // When the first run's task finally exits it must not evict its successor.
    first_gate.open();
    eventually(|| !first.is_started()).await?;
    assert_eq!(run_ids(&hub, thread), Some(second.run_id()));

    // Once the successor's executor ends, the slot is free again.
    second_gate.open();
    eventually(|| !second.is_started()).await?;
    assert_eq!(hub.active_run_for_thread(thread).map(|h| h.run_id()), None);
    let third = hub.start(running_on(thread), blocked(&Gate::new()))?;
    assert_eq!(run_ids(&hub, thread), Some(third.run_id()));
    Ok(())
}

#[tokio::test]
async fn a_restored_queued_run_is_adopted_on_start_keeping_its_subscribers() -> TestResult {
    let hub = Arc::new(RunHub::default());
    let queued = snapshot(RunPhase::Queued);
    let restored = hub.restore(queued.clone());
    assert_eq!(restored.head().status, RunStatus::Queued);
    assert_eq!(
        hub.active_count(),
        1,
        "queued runs count as outstanding work"
    );
    assert!(
        hub.active_run_for_thread(queued.thread_id).is_none(),
        "a queued run holds no slot yet"
    );

    let mut sub = restored.subscribe(None)?;
    let started = hub.start(queued.clone(), blocked(&Gate::new()))?;
    assert!(
        Arc::ptr_eq(&restored, &started),
        "the existing handle and its readers are preserved"
    );
    assert_eq!(started.head().status, RunStatus::Running);
    assert_eq!(hub.len(), 1);

    let frames = frames_of(&drain_events(&mut sub.receiver));
    assert!(frames.iter().any(|f| matches!(
        f,
        ServerFrame::RunPhaseChanged {
            phase: RunPhase::Running,
            ..
        }
    )));

    // `restore` never replaces a live handle with a stored copy.
    let again = hub.restore(RunSnapshotDto { seq: 99, ..queued });
    assert!(Arc::ptr_eq(&again, &started));
    assert_eq!(again.head().status, RunStatus::Running);
    Ok(())
}

#[tokio::test]
async fn the_after_hook_runs_once_the_executor_returns() -> TestResult {
    let hub = Arc::new(RunHub::default());
    let log: Arc<Mutex<Vec<&'static str>>> = Arc::new(Mutex::new(Vec::new()));
    let gate = Gate::new();
    let thread = ThreadId::new_v4();

    let handle = {
        let (work_log, after_log, gate) = (Arc::clone(&log), Arc::clone(&log), gate.clone());
        let hub_after = Arc::clone(&hub);
        hub.start_with_after(
            running_on(thread),
            move |_| async move {
                gate.wait().await;
                work_log.lock().push("work");
            },
            move || async move {
                // The thread slot is already free when the follow-up (e.g. next queued turn) runs.
                let free = hub_after.active_run_for_thread(thread).is_none();
                after_log.lock().push(if free {
                    "after:slot-free"
                } else {
                    "after:slot-held"
                });
            },
        )?
    };
    assert!(log.lock().is_empty());
    gate.open();
    hub.drain(Duration::from_secs(5)).await?;
    assert_eq!(*log.lock(), ["work", "after:slot-free"]);
    assert!(!handle.is_started());
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 8)]
async fn concurrent_starts_on_one_thread_admit_exactly_one_run() -> TestResult {
    for round_no in 0..300 {
        let hub = Arc::new(RunHub::default());
        let thread = ThreadId::new_v4();
        let gate = Gate::new();
        let barrier = Arc::new(Barrier::new(8));

        let attempts: Vec<_> = (0..8)
            .map(|_| {
                let (hub, gate, barrier) = (Arc::clone(&hub), gate.clone(), Arc::clone(&barrier));
                tokio::spawn(async move {
                    barrier.wait().await;
                    hub.start(running_on(thread), blocked(&gate)).is_ok()
                })
            })
            .collect();
        let mut admitted = 0;
        for attempt in attempts {
            admitted += usize::from(attempt.await?);
        }
        gate.open();
        assert_eq!(
            admitted, 1,
            "round {round_no}: {admitted} foreground runs hold one thread"
        );
    }
    Ok(())
}

// ── Drain & shutdown ────────────────────────────────────────────────────────

#[tokio::test]
async fn drain_closes_admission_but_lets_active_runs_finish_uncancelled() -> TestResult {
    let hub = Arc::new(RunHub::default());
    let gate = Gate::new();
    let finished = Arc::new(AtomicBool::new(false));
    let handle = {
        let (gate, finished) = (gate.clone(), Arc::clone(&finished));
        hub.start(running(), move |_| async move {
            gate.wait().await;
            finished.store(true, Ordering::SeqCst);
        })?
    };

    let mut draining = {
        let hub = Arc::clone(&hub);
        tokio::spawn(async move { hub.drain(Duration::from_secs(5)).await })
    };
    eventually(|| hub.is_stopped()).await?;

    // New work is refused, the running run is untouched and drain is still waiting.
    assert!(matches!(
        hub.start(running(), blocked(&Gate::new())).err(),
        Some(RuntimeError::Shutdown)
    ));
    assert!(!handle.is_cancelled());
    assert!(!finished.load(Ordering::SeqCst));
    assert!(
        tokio::time::timeout(Duration::from_millis(150), &mut draining)
            .await
            .is_err(),
        "drain returned early"
    );

    gate.open();
    draining.await??;
    assert!(
        finished.load(Ordering::SeqCst),
        "drain waited for the executor to finish"
    );
    assert!(
        !handle.is_cancelled(),
        "a graceful drain never cancels a run"
    );
    // The run can still be finalised normally afterwards.
    let snap = handle
        .finalize(TerminalOutcome::Completed, |_| async {
            Ok::<(), String>(())
        })
        .await?;
    assert_eq!(snap.phase.status(), RunStatus::Completed);
    Ok(())
}

#[tokio::test]
async fn a_drain_timeout_does_not_cancel_and_drain_can_be_retried() -> TestResult {
    let hub = Arc::new(RunHub::default());
    let gate = Gate::new();
    let handle = hub.start(running(), blocked(&gate))?;

    assert!(matches!(
        hub.drain(Duration::from_millis(50)).await,
        Err(RuntimeError::TimedOut)
    ));
    assert!(!handle.is_cancelled(), "timing out is not a cancellation");
    assert!(handle.is_started());
    assert!(hub.is_stopped());

    gate.open();
    hub.drain(Duration::from_secs(5)).await?;
    assert!(!handle.is_started());
    Ok(())
}

#[tokio::test]
async fn an_idle_hub_drains_and_shuts_down_immediately() -> TestResult {
    let hub = RunHub::default();
    assert!(!hub.is_stopped());
    hub.drain(Duration::from_millis(10)).await?;
    assert!(hub.is_stopped());
    hub.shutdown(Duration::from_millis(10)).await?;
    Ok(())
}

#[tokio::test]
async fn shutdown_cancels_every_run_and_waits_for_executors_to_exit() -> TestResult {
    let hub = Arc::new(RunHub::default());
    let exited = Arc::new(AtomicBool::new(false));
    let token = hub.child_token();
    let handle = {
        let exited = Arc::clone(&exited);
        hub.start(running(), move |h| async move {
            h.cancellation_token().cancelled().await;
            exited.store(true, Ordering::SeqCst);
        })?
    };
    let restored = hub.restore(running());

    hub.shutdown(Duration::from_secs(5)).await?;
    assert!(
        exited.load(Ordering::SeqCst),
        "shutdown waits for executors to observe cancellation"
    );
    assert!(
        handle.is_cancelled() && restored.is_cancelled(),
        "even idle cached runs are cancelled"
    );
    assert!(
        token.is_cancelled(),
        "tokens handed out by the hub are cancelled too"
    );
    assert!(hub.is_stopped());
    assert!(matches!(
        hub.start(running(), blocked(&Gate::new())).err(),
        Some(RuntimeError::Shutdown)
    ));

    // Runs interrupted by shutdown are recorded as such, not as user cancellations.
    let snap = handle
        .finalize(TerminalOutcome::Completed, |_| async {
            Ok::<(), String>(())
        })
        .await?;
    assert!(matches!(
        snap.phase,
        RunPhase::Terminal {
            outcome: TerminalOutcome::Interrupted { .. }
        }
    ));
    Ok(())
}

#[tokio::test]
async fn shutdown_reports_executors_that_ignore_cancellation() -> TestResult {
    let hub = Arc::new(RunHub::default());
    hub.start(running(), |_| async {
        tokio::time::sleep(Duration::from_secs(30)).await;
    })?;
    assert!(matches!(
        hub.shutdown(Duration::from_millis(100)).await,
        Err(RuntimeError::TimedOut)
    ));
    assert!(matches!(
        hub.start(running(), blocked(&Gate::new())).err(),
        Some(RuntimeError::Shutdown)
    ));
    Ok(())
}

// ── Pruning & bookkeeping ───────────────────────────────────────────────────

fn finished_at(age_minutes: i64) -> RunSnapshotDto {
    RunSnapshotDto {
        updated_at: updated_before(age_minutes),
        ..snapshot(RunPhase::Terminal {
            outcome: TerminalOutcome::Completed,
        })
    }
}

#[test]
fn old_terminal_runs_are_pruned_but_fresh_and_live_ones_are_kept() {
    let hub = RunHub::new(RunHubConfig {
        terminal_ttl: Duration::from_mins(10),
        ..RunHubConfig::default()
    });
    let stale = hub.restore(finished_at(60));
    assert_eq!(
        hub.len(),
        1,
        "restoring never prunes the run being restored"
    );
    hub.prune_stale();
    assert!(
        hub.get(stale.run_id()).is_none(),
        "older than the TTL and idle"
    );
    assert!(hub.is_empty());

    let fresh = hub.restore(finished_at(1));
    let live = hub.restore(RunSnapshotDto {
        updated_at: updated_before(600),
        ..running()
    });
    hub.prune_stale();
    assert!(hub.get(fresh.run_id()).is_some(), "within the TTL");
    assert!(
        hub.get(live.run_id()).is_some(),
        "non-terminal runs are never pruned, however old"
    );
    assert_eq!(hub.len(), 2);

    // Admitting another run also sweeps whatever has since expired.
    let late = hub.restore(finished_at(90));
    let _ = hub.restore(running());
    assert!(hub.get(late.run_id()).is_none());
}

#[test]
fn a_run_with_a_subscriber_is_never_pruned() -> TestResult {
    let hub = RunHub::new(RunHubConfig {
        terminal_ttl: Duration::from_secs(60),
        ..RunHubConfig::default()
    });
    let watched = hub.restore(finished_at(120));
    let subscription = watched.subscribe(None)?;
    let unwatched = hub.restore(finished_at(120));

    hub.prune_stale();
    assert!(
        hub.get(watched.run_id()).is_some(),
        "a connected reader keeps its run alive"
    );
    assert!(
        hub.get(unwatched.run_id()).is_none(),
        "an unwatched stale run is evicted"
    );

    drop(subscription);
    hub.prune_stale();
    assert!(hub.is_empty());
    Ok(())
}

#[test]
fn exceeding_the_cache_cap_prunes_idle_terminal_runs_eagerly() {
    let hub = RunHub::new(RunHubConfig {
        max_cached_runs: 1,
        ..RunHubConfig::default()
    });
    let first = hub.restore(finished_at(0));
    let second = hub.restore(finished_at(0));
    assert_eq!(hub.len(), 2);

    // The next admission sees the cache over its cap and evicts the idle terminal runs.
    let live = hub.restore(running());
    assert!(hub.get(first.run_id()).is_none() && hub.get(second.run_id()).is_none());
    assert_eq!(hub.len(), 1);
    assert!(hub.get(live.run_id()).is_some());

    // Live runs are never evicted, even far over the cap.
    let others: Vec<_> = (0..5).map(|_| hub.restore(running())).collect();
    assert_eq!(hub.len(), 6);
    assert!(others.iter().all(|h| hub.get(h.run_id()).is_some()));
}

#[tokio::test]
async fn forgetting_threads_cancels_and_removes_only_their_runs() -> TestResult {
    let hub = Arc::new(RunHub::default());
    let (doomed, kept) = (ThreadId::new_v4(), ThreadId::new_v4());
    let gate = Gate::new();

    let active = hub.start(running_on(doomed), blocked(&gate))?;
    let parked = hub.restore(background_on(doomed));
    let survivor = hub.start(running_on(kept), blocked(&gate))?;
    assert_eq!(hub.len(), 3);

    hub.forget_threads(&[]);
    assert_eq!(hub.len(), 3, "forgetting nothing is a no-op");

    hub.forget_threads(&[doomed]);
    assert_eq!(hub.len(), 1);
    assert!(hub.get(active.run_id()).is_none() && hub.get(parked.run_id()).is_none());
    assert!(
        active.is_cancelled() && parked.is_cancelled(),
        "removed runs are told to stop"
    );
    assert!(hub.active_run_for_thread(doomed).is_none());
    assert!(!survivor.is_cancelled());
    assert_eq!(run_ids(&hub, kept), Some(survivor.run_id()));

    // The deleted thread's slot is genuinely free again.
    let reborn = hub.start(running_on(doomed), blocked(&gate))?;
    assert_eq!(run_ids(&hub, doomed), Some(reborn.run_id()));
    gate.open();
    Ok(())
}

#[tokio::test]
async fn counts_distinguish_active_queued_and_terminal_runs() {
    let hub = Arc::new(RunHub::default());
    assert!(hub.is_empty() && hub.active_count() == 0);
    hub.restore(snapshot(RunPhase::Queued));
    let waiting = hub.restore(running());
    hub.restore(finished_at(0));
    let _ = waiting.cancel_now(ochi_protocol::domain::CancelActor::User);
    assert_eq!(hub.len(), 3);
    assert_eq!(
        hub.active_count(),
        2,
        "queued + cancelling are outstanding; completed is not"
    );

    let printed = format!("{hub:?}");
    assert!(printed.contains("RunHub") && printed.contains("runs_count"));
    // Output appended through the hub's handles still works while it is merely cached.
    let handle = hub.restore(running());
    assert!(
        handle
            .append_text(&round("r"), "t", "x", TextPhase::Final)
            .is_ok()
    );
}
