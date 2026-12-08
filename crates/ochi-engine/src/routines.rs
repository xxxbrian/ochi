//! Unified Routine scheduler (serving both `main` and named Bots).
//!
//! Computes timezone-aware next-run timestamps via `chrono-tz`, performs
//! transactional claims (`Store::claim_routine`), reuses overlapping runs, and
//! supports explicit manual triggers.

use std::str::FromStr;
use std::time::Duration;

use chrono::{DateTime, Datelike, NaiveTime, TimeZone, Utc};
use chrono_tz::Tz;
use ochi_protocol::domain::{AssistantKind, RoutineSchedule};
use ochi_protocol::i18n::ErrorCode;
use ochi_protocol::ids::{RoutineId, ThreadId, UserId};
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
    match schedule {
        RoutineSchedule::Interval { interval_minutes } => {
            if *interval_minutes == 0 || *interval_minutes > 10_080 {
                return Err(StoreError::InvalidInput(ErrorCode::RoutineIntervalInvalid));
            }
            let delta = chrono::Duration::minutes(i64::from(*interval_minutes));
            Ok(Some(now + delta))
        }
        RoutineSchedule::Once { run_at } => {
            if *run_at > now {
                Ok(Some(*run_at))
            } else {
                Ok(None)
            }
        }
        RoutineSchedule::Daily {
            time_of_day,
            timezone,
        } => {
            let tz = parse_timezone(timezone)?;
            let time = parse_time_of_day(time_of_day)?;
            let local_now = now.with_timezone(&tz);
            let mut date = local_now.date_naive();
            for _ in 0..8 {
                if let Some(candidate) = resolve_local_datetime(tz, date, time)
                    && candidate > now
                {
                    return Ok(Some(candidate));
                }
                date = date
                    .succ_opt()
                    .ok_or(StoreError::InvalidInput(ErrorCode::RoutineTimeInvalid))?;
            }
            Err(StoreError::InvalidInput(ErrorCode::RoutineTimeInvalid))
        }
        RoutineSchedule::Weekly {
            time_of_day,
            weekdays,
            timezone,
        } => {
            if weekdays.is_empty() {
                return Err(StoreError::InvalidInput(ErrorCode::RoutineWeekdaysRequired));
            }
            if weekdays.iter().any(|d| !(1..=7).contains(d)) {
                return Err(StoreError::InvalidInput(ErrorCode::RoutineWeekdayInvalid));
            }
            let tz = parse_timezone(timezone)?;
            let time = parse_time_of_day(time_of_day)?;
            let local_now = now.with_timezone(&tz);
            let mut date = local_now.date_naive();
            for _ in 0..16 {
                let iso_day = u8::try_from(date.weekday().number_from_monday()).unwrap_or(0);
                if weekdays.contains(&iso_day)
                    && let Some(candidate) = resolve_local_datetime(tz, date, time)
                    && candidate > now
                {
                    return Ok(Some(candidate));
                }
                date = date
                    .succ_opt()
                    .ok_or(StoreError::InvalidInput(ErrorCode::RoutineTimeInvalid))?;
            }
            Err(StoreError::InvalidInput(ErrorCode::RoutineTimeInvalid))
        }
    }
}

/// Computes the initial `next_run_at` when creating or updating a routine.
/// Unlike [`compute_next_run`], a `Once` schedule in the past is rejected.
pub fn compute_initial_next_run(
    schedule: &RoutineSchedule,
    now: DateTime<Utc>,
) -> EngineResult<DateTime<Utc>> {
    if let RoutineSchedule::Once { run_at } = schedule {
        if *run_at <= now {
            return Err(EngineError::domain(
                ErrorCode::RoutineFutureRequired,
                "one-time routine must be scheduled in the future",
            ));
        }
        return Ok(*run_at);
    }
    compute_next_run(schedule, now)?
        .ok_or_else(|| EngineError::domain(ErrorCode::RoutineFutureRequired, "no future fire time"))
}

fn parse_timezone(raw: &str) -> Result<Tz, StoreError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(chrono_tz::UTC);
    }
    Tz::from_str(trimmed).map_err(|_| StoreError::InvalidInput(ErrorCode::TimezoneInvalid))
}

fn parse_time_of_day(raw: &str) -> Result<NaiveTime, StoreError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(StoreError::InvalidInput(ErrorCode::RoutineTimeRequired));
    }
    NaiveTime::parse_from_str(trimmed, "%H:%M")
        .or_else(|_| NaiveTime::parse_from_str(trimmed, "%H:%M:%S"))
        .map_err(|_| StoreError::InvalidInput(ErrorCode::RoutineTimeInvalid))
}

fn resolve_local_datetime(
    tz: Tz,
    date: chrono::NaiveDate,
    time: NaiveTime,
) -> Option<DateTime<Utc>> {
    let naive = date.and_time(time);
    match tz.from_local_datetime(&naive) {
        chrono::LocalResult::Single(dt) => Some(dt.with_timezone(&Utc)),
        chrono::LocalResult::Ambiguous(earliest, _) => Some(earliest.with_timezone(&Utc)),
        chrono::LocalResult::None => {
            // Spring-forward DST gap: shift forward by 1 hour.
            let shifted = naive + chrono::Duration::hours(1);
            tz.from_local_datetime(&shifted)
                .earliest()
                .map(|dt| dt.with_timezone(&Utc))
        }
    }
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
