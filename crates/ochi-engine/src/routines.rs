//! Unified Routine scheduler (serving both `main` and named Bots).
//!
//! Computes timezone-aware next-run timestamps via `chrono-tz`, performs
//! transactional claims (`Store::claim_routine`), reuses overlapping runs, and
//! supports explicit manual triggers.

use std::time::Duration;

use chrono::{DateTime, Utc};
use ochi_protocol::domain::AssistantKind;
use ochi_protocol::i18n::ErrorCode;
use ochi_protocol::ids::{RoutineId, ThreadId, UserId};
use ochi_protocol::routine::RoutineSchedule;
use ochi_store::Store;
use ochi_store::error::StoreError;
use ochi_store::routines::{RoutineClaim, RoutineRunAdmission, RoutineTrigger};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;
use tracing::{debug, warn};

use crate::accounts::AccountGate;
use crate::error::{EngineError, EngineResult};
use crate::models::{TraceBridge, resolve_bot_model, resolve_ordinary_model};

/// Computes the next UTC fire time strictly after `now` for `schedule`.
///
/// Returns `Ok(None)` when a `Once` routine has already fired and should be retired.
pub fn compute_next_run(
    schedule: &RoutineSchedule,
    now: DateTime<Utc>,
) -> Result<Option<DateTime<Utc>>, StoreError> {
    match schedule.next_run(now) {
        Ok(next) => Ok(Some(next)),
        Err(ErrorCode::RoutineFutureRequired) => Ok(None),
        Err(code) => Err(StoreError::InvalidInput(code)),
    }
}

/// Computes the initial `next_run_at` when creating or updating a routine.
/// Unlike [`compute_next_run`], a `Once` schedule in the past is rejected.
pub fn compute_initial_next_run(
    schedule: &RoutineSchedule,
    now: DateTime<Utc>,
) -> EngineResult<DateTime<Utc>> {
    schedule
        .next_run(now)
        .map_err(|code| EngineError::domain(code, "invalid routine schedule"))
}

/// Triggers one routine (scheduled or manual), resolving its admission model
/// (Bot model for Bots, configured/preferred/default chat model for main) and
/// notifying the run queue dispatcher when a run is enqueued.
#[allow(clippy::too_many_arguments)]
pub async fn trigger_routine(
    store: &Store,
    traces: &TraceBridge,
    accounts: &AccountGate,
    wake_tx: &mpsc::UnboundedSender<ThreadId>,
    routine_id: RoutineId,
    user_id: UserId,
    assistant_kind: AssistantKind,
    trigger: RoutineTrigger,
) -> EngineResult<Option<RoutineClaim>> {
    let _acct_guard = accounts.begin(user_id)?;

    let admission_model = match assistant_kind {
        AssistantKind::Bot => resolve_bot_model(store, traces).await?,
        AssistantKind::Main => {
            let record = store.get_routine(user_id, routine_id).await?;
            let prefs = store.get_user_preferences(user_id).await?;
            let requested_effort =
                (!record.routine.effort.is_empty()).then_some(record.routine.effort.as_str());
            resolve_ordinary_model(
                store,
                traces,
                record.routine.model_id,
                requested_effort,
                prefs.preferred_model_id,
            )
            .await?
        }
    };

    let admission = RoutineRunAdmission {
        model_id: Some(admission_model.model.model.id),
        effort: &admission_model.effort,
    };

    let claimed = store
        .claim_routine(routine_id, trigger, &admission, compute_next_run)
        .await?;

    if let Some(claim) = &claimed
        && claim.created
    {
        let _ = wake_tx.send(claim.run.thread_id);
    }

    Ok(claimed)
}

/// Background routine scheduler loop that polls `list_due_routines` and claims
/// due routines transactionally.
pub async fn run_routine_scheduler(
    store: Store,
    traces: TraceBridge,
    accounts: AccountGate,
    wake_tx: mpsc::UnboundedSender<ThreadId>,
    cancel: CancellationToken,
) {
    let mut ticker = tokio::time::interval(Duration::from_secs(10));
    ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

    loop {
        tokio::select! {
            () = cancel.cancelled() => return,
            _ = ticker.tick() => {
                let due = match store.list_due_routines(32).await {
                    Ok(list) => list,
                    Err(err) => {
                        warn!(error = %err, "failed to list due routines");
                        continue;
                    }
                };
                for item in due {
                    if cancel.is_cancelled() {
                        return;
                    }
                    match trigger_routine(
                        &store,
                        &traces,
                        &accounts,
                        &wake_tx,
                        item.routine_id,
                        item.user_id,
                        item.assistant_kind,
                        RoutineTrigger::Due,
                    )
                    .await
                    {
                        Ok(Some(claim)) => {
                            debug!(
                                routine_id = %item.routine_id,
                                run_id = %claim.run.run_id,
                                created = claim.created,
                                "routine triggered"
                            );
                        }
                        Ok(None) => {}
                        Err(err) => {
                            if err.error_code() == ErrorCode::AccountBusy {
                                continue;
                            }
                            warn!(
                                routine_id = %item.routine_id,
                                error = %err,
                                "routine trigger failed"
                            );
                            if let Err(err) = store
                                .set_routine_last_error(
                                    item.routine_id,
                                    err.error_code().as_str(),
                                )
                                .await
                            {
                                warn!(
                                    routine_id = %item.routine_id,
                                    error = %err,
                                    "failed to record routine error"
                                );
                            }
                        }
                    }
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::TimeZone;

    fn at(year: i32, month: u32, day: u32, hour: u32, minute: u32) -> DateTime<Utc> {
        let Some(instant) = Utc
            .with_ymd_and_hms(year, month, day, hour, minute, 0)
            .single()
        else {
            panic!("invalid test date")
        };
        instant
    }

    fn daily(time_of_day: &str, timezone: &str) -> RoutineSchedule {
        RoutineSchedule::Daily {
            time_of_day: time_of_day.to_owned(),
            timezone: timezone.to_owned(),
        }
    }

    #[test]
    fn daily_schedule_crosses_dst_with_the_zone_rules() -> Result<(), StoreError> {
        // 2025-03-09 is the US spring-forward day: 09:00 is EDT (UTC-4).
        assert_eq!(
            compute_next_run(&daily("09:00", "America/New_York"), at(2025, 3, 8, 15, 0))?,
            Some(at(2025, 3, 9, 13, 0))
        );
        // 02:30 does not exist that day; the engine fires at 03:30 EDT.
        assert_eq!(
            compute_next_run(&daily("02:30", "America/New_York"), at(2025, 3, 9, 5, 0))?,
            Some(at(2025, 3, 9, 7, 30))
        );
        // 2025-11-02 01:30 is ambiguous; the earlier (EDT) instant wins.
        assert_eq!(
            compute_next_run(&daily("01:30", "America/New_York"), at(2025, 11, 2, 4, 0))?,
            Some(at(2025, 11, 2, 5, 30))
        );
        Ok(())
    }

    #[test]
    fn initial_next_run_rejects_past_once_and_keeps_future_once() -> EngineResult<()> {
        let now = at(2026, 1, 1, 12, 0);
        assert!(
            compute_initial_next_run(
                &RoutineSchedule::Once {
                    run_at: at(2026, 1, 1, 11, 59),
                },
                now,
            )
            .is_err()
        );
        assert_eq!(
            compute_initial_next_run(
                &RoutineSchedule::Once {
                    run_at: at(2026, 1, 1, 12, 1),
                },
                now,
            )?,
            at(2026, 1, 1, 12, 1)
        );
        Ok(())
    }
}
