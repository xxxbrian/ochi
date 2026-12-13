//! Unified routines for the main assistant and named Bots.
//!
//! A routine belongs to one assistant and runs with that assistant's authority. Claiming a
//! due routine advances its schedule and creates its run in **one transaction**, and
//! overlapping triggers reuse the run that is still outstanding instead of piling up work.
//!
//! The store never interprets time zones: callers pass the computed `next_run_at` when saving
//! and a pure `next_run_at` function when claiming, keeping the calendar logic in one place.

use chrono::{DateTime, Utc};
use ochi_protocol::api::{RoutineDto, RunSnapshotDto};
use ochi_protocol::domain::{
    AssistantKind, RoutineDeliveryMode, RoutineSchedule, RunOrigin, RunStatus,
};
use ochi_protocol::i18n::ErrorCode;
use ochi_protocol::ids::{AssistantId, ModelId, ProjectId, RoutineId, RunId, ThreadId, UserId};
use serde_json::Value;
use sqlx::types::Json;
use sqlx::{FromRow, Postgres, Row, Transaction};

use crate::Store;
use crate::error::{StoreError, StoreResult};
use crate::runs::{EnqueueRunInput, RUN_SELECT_COLUMNS};

const ROUTINE_SELECT_COLUMNS: &str = "
    r.id, r.user_id, r.assistant_id, r.thread_id, r.project_id, r.name, r.prompt, r.schedule,
    r.delivery_mode, r.model_id, r.effort, r.enabled, r.next_run_at,
    r.last_run_at, r.last_run_id, r.last_error, r.version, r.created_at, r.updated_at,
    (SELECT count(*)
     FROM runs
     WHERE origin = 'routine'::run_origin AND origin_id = r.id) AS execution_count
";

/// Runs of one routine that have not reached a terminal outcome yet.
const OUTSTANDING_STATUSES: &str =
    "'queued','running','waiting_resource','waiting_user','cancelling'";

/// Stored routine with its last failure text (not part of the public DTO).
#[derive(Debug, Clone, PartialEq, FromRow)]
pub struct RoutineRecord {
    #[sqlx(flatten)]
    pub routine: RoutineDto,
    pub last_error: String,
}

/// Input for creating or replacing a routine definition.
#[derive(Debug, Clone)]
pub struct SaveRoutineInput<'a> {
    pub thread_id: Option<ThreadId>,
    pub project_id: Option<ProjectId>,
    pub name: &'a str,
    pub prompt: &'a str,
    pub schedule: &'a RoutineSchedule,
    pub delivery_mode: RoutineDeliveryMode,
    pub model_id: Option<ModelId>,
    pub effort: &'a str,
    pub enabled: bool,
    /// Next fire time computed by the caller. When an update leaves the schedule timing
    /// unchanged the stored `next_run_at` is kept so edits never skip or repeat a trigger.
    pub next_run_at: DateTime<Utc>,
}

/// A routine whose trigger time has passed.
#[derive(Debug, Clone, PartialEq, Eq, FromRow)]
pub struct DueRoutine {
    pub routine_id: RoutineId,
    pub user_id: UserId,
    pub assistant_id: AssistantId,
    pub assistant_kind: AssistantKind,
}

/// What caused a claim.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RoutineTrigger {
    /// The scheduler found the routine due; the schedule advances.
    Due,
    /// The owner asked to run it now; the schedule is left untouched.
    Manual { user_id: UserId },
}

/// Admission parameters chosen by the caller (Bot runs follow administrator settings).
#[derive(Debug, Clone)]
pub struct RoutineRunAdmission<'a> {
    pub model_id: Option<ModelId>,
    pub effort: &'a str,
}

/// Result of [`Store::claim_routine`].
#[derive(Debug, Clone)]
pub struct RoutineClaim {
    pub routine: RoutineRecord,
    pub run: RunSnapshotDto,
    /// `false` when an outstanding run of the same routine was reused.
    pub created: bool,
}

/// One entry of a routine's run history.
#[derive(Debug, Clone, PartialEq, Eq, FromRow)]
pub struct RoutineRunSummary {
    pub run_id: RunId,
    pub thread_id: ThreadId,
    pub origin_name: String,
    pub status: RunStatus,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
    /// A parked wait that expired unanswered (cancelled with an `expired` decision).
    pub expired: bool,
}

impl Store {
    /// Lists an assistant's routines by next trigger time.
    pub async fn list_routines(
        &self,
        user_id: UserId,
        assistant_id: AssistantId,
    ) -> StoreResult<Vec<RoutineRecord>> {
        self.get_assistant(user_id, assistant_id).await?;
        let rows = sqlx::query_as::<_, RoutineRecord>(&format!(
            "SELECT {ROUTINE_SELECT_COLUMNS}
             FROM routines r
             WHERE r.user_id = $1 AND r.assistant_id = $2
             ORDER BY r.next_run_at ASC, r.id ASC"
        ))
        .bind(user_id)
        .bind(assistant_id)
        .fetch_all(&self.pool)
        .await?;
        Ok(rows)
    }

    /// Loads one routine owned by `user_id`.
    pub async fn get_routine(
        &self,
        user_id: UserId,
        routine_id: RoutineId,
    ) -> StoreResult<RoutineRecord> {
        let row = sqlx::query_as::<_, RoutineRecord>(&format!(
            "SELECT {ROUTINE_SELECT_COLUMNS}
             FROM routines r
             WHERE r.id = $1 AND r.user_id = $2"
        ))
        .bind(routine_id)
        .bind(user_id)
        .fetch_optional(&self.pool)
        .await?
        .ok_or(StoreError::NotFound)?;
        Ok(row)
    }

    /// Creates a routine for an active assistant.
    pub async fn create_routine(
        &self,
        user_id: UserId,
        assistant_id: AssistantId,
        input: SaveRoutineInput<'_>,
    ) -> StoreResult<RoutineRecord> {
        validate_routine(&input)?;
        let mut tx = self.pool.begin().await?;
        ensure_routine_owner_scope_tx(&mut tx, user_id, Some(assistant_id), &input).await?;
        ensure_future_once_tx(&mut tx, &input, input.next_run_at).await?;

        let routine_id = RoutineId::new_v7();
        sqlx::query(
            "INSERT INTO routines (
                 id, user_id, assistant_id, thread_id, project_id, name, prompt, schedule,
                 delivery_mode, model_id, effort, enabled, next_run_at
             ) VALUES (
                 $1, $2, $3, $4, $5, $6, $7, $8, $9::routine_delivery_mode, $10, $11, $12, $13
             )",
        )
        .bind(routine_id)
        .bind(user_id)
        .bind(assistant_id)
        .bind(input.thread_id)
        .bind(input.project_id)
        .bind(input.name.trim())
        .bind(input.prompt.trim())
        .bind(Json(input.schedule))
        .bind(input.delivery_mode)
        .bind(input.model_id)
        .bind(input.effort)
        .bind(input.enabled)
        .bind(input.next_run_at)
        .execute(&mut *tx)
        .await?;

        let record = fetch_routine_tx(&mut tx, routine_id).await?;
        tx.commit().await?;
        Ok(record)
    }

    /// Replaces a routine definition if its `version` still equals `expected_version`.
    pub async fn update_routine(
        &self,
        user_id: UserId,
        routine_id: RoutineId,
        expected_version: i64,
        input: SaveRoutineInput<'_>,
    ) -> StoreResult<RoutineRecord> {
        validate_routine(&input)?;
        let mut tx = self.pool.begin().await?;
        let (prior_schedule, prior_enabled, prior_next_run_at, version) =
            sqlx::query_as::<_, (Value, bool, DateTime<Utc>, i64)>(
                "SELECT r.schedule, r.enabled, r.next_run_at, r.version
             FROM routines r JOIN assistants a ON a.id = r.assistant_id
             WHERE r.id = $1 AND r.user_id = $2 AND a.archived_at IS NULL
             FOR UPDATE OF r",
            )
            .bind(routine_id)
            .bind(user_id)
            .fetch_optional(&mut *tx)
            .await?
            .ok_or(StoreError::NotFound)?;
        if version != expected_version {
            return Err(StoreError::Conflict(ErrorCode::Conflict));
        }
        ensure_routine_owner_scope_tx(&mut tx, user_id, None, &input).await?;

        let timing_unchanged = prior_schedule == serde_json::to_value(input.schedule)?
            && (prior_enabled || !input.enabled);
        let next_run_at = if timing_unchanged {
            prior_next_run_at
        } else {
            input.next_run_at
        };
        ensure_future_once_tx(&mut tx, &input, next_run_at).await?;

        sqlx::query(
            "UPDATE routines
             SET thread_id = $2, project_id = $3, name = $4, prompt = $5, schedule = $6,
                 delivery_mode = $7::routine_delivery_mode, model_id = $8, effort = $9,
                 enabled = $10, next_run_at = $11, version = version + 1, updated_at = now()
             WHERE id = $1",
        )
        .bind(routine_id)
        .bind(input.thread_id)
        .bind(input.project_id)
        .bind(input.name.trim())
        .bind(input.prompt.trim())
        .bind(Json(input.schedule))
        .bind(input.delivery_mode)
        .bind(input.model_id)
        .bind(input.effort)
        .bind(input.enabled)
        .bind(next_run_at)
        .execute(&mut *tx)
        .await?;

        let record = fetch_routine_tx(&mut tx, routine_id).await?;
        tx.commit().await?;
        Ok(record)
    }

    /// Deletes a routine. Its past runs keep their `origin_name` snapshot.
    pub async fn delete_routine(&self, user_id: UserId, routine_id: RoutineId) -> StoreResult<()> {
        let deleted = sqlx::query("DELETE FROM routines WHERE id = $1 AND user_id = $2")
            .bind(routine_id)
            .bind(user_id)
            .execute(&self.pool)
            .await?;
        if deleted.rows_affected() == 0 {
            return Err(StoreError::NotFound);
        }
        Ok(())
    }

    /// Records the failure text of the latest routine execution (empty clears it).
    pub async fn set_routine_last_error(
        &self,
        routine_id: RoutineId,
        last_error: &str,
    ) -> StoreResult<()> {
        sqlx::query("UPDATE routines SET last_error = $2 WHERE id = $1")
            .bind(routine_id)
            .bind(last_error)
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    /// Lists enabled routines whose trigger time passed, for active assistants of enabled users.
    pub async fn list_due_routines(&self, limit: i64) -> StoreResult<Vec<DueRoutine>> {
        Ok(sqlx::query_as(
            "SELECT r.id AS routine_id, a.user_id, a.id AS assistant_id, a.kind AS assistant_kind
             FROM routines r
             JOIN assistants a ON a.id = r.assistant_id
             JOIN users u ON u.id = a.user_id
             WHERE r.enabled AND r.next_run_at <= now() AND a.archived_at IS NULL AND u.enabled
             ORDER BY r.next_run_at ASC, r.id ASC
             LIMIT $1",
        )
        .bind(limit.clamp(1, 100))
        .fetch_all(&self.pool)
        .await?)
    }

    /// Atomically triggers a routine: advances its schedule (scheduled triggers only) and
    /// queues its run, or reuses the run still outstanding from an earlier trigger.
    ///
    /// `next_run_at` computes the next fire time from the stored schedule and the current
    /// time; returning `None` retires a one-time routine. A scheduled trigger that is no
    /// longer due (another worker won) returns `Ok(None)`.
    ///
    /// Bot routines run in the Bot's direct chat. A main-assistant routine posts into its
    /// configured thread, creating and remembering a dedicated thread on first use.
    pub async fn claim_routine<F>(
        &self,
        routine_id: RoutineId,
        trigger: RoutineTrigger,
        admission: &RoutineRunAdmission<'_>,
        next_run_at: F,
    ) -> StoreResult<Option<RoutineClaim>>
    where
        F: FnOnce(&RoutineSchedule, DateTime<Utc>) -> StoreResult<Option<DateTime<Utc>>>,
    {
        let (manual, manual_user) = match trigger {
            RoutineTrigger::Due => (false, None),
            RoutineTrigger::Manual { user_id } => (true, Some(user_id)),
        };

        let mut tx = self.pool.begin().await?;
        let now: DateTime<Utc> = sqlx::query_scalar("SELECT now()")
            .fetch_one(&mut *tx)
            .await?;
        let Some(row) = sqlx::query(&format!(
            "SELECT {ROUTINE_SELECT_COLUMNS}, a.kind AS assistant_kind
             FROM routines r
             JOIN assistants a ON a.id = r.assistant_id
             JOIN users u ON u.id = a.user_id
             WHERE r.id = $1 AND a.archived_at IS NULL AND u.enabled
               AND (($2 AND a.user_id = $3)
                    OR (NOT $2 AND r.enabled AND r.next_run_at <= now()))
             FOR UPDATE OF r"
        ))
        .bind(routine_id)
        .bind(manual)
        .bind(manual_user)
        .fetch_optional(&mut *tx)
        .await?
        else {
            return if manual {
                Err(StoreError::NotFound)
            } else {
                Ok(None)
            };
        };
        let routine = RoutineRecord::from_row(&row)?;
        let assistant_kind: AssistantKind = row.try_get("assistant_kind")?;
        let user_id: UserId = row.try_get("user_id")?;

        if !manual {
            match next_run_at(&routine.routine.schedule, now)? {
                Some(next) if next > now => {
                    sqlx::query(
                        "UPDATE routines SET next_run_at = $2, updated_at = now() WHERE id = $1",
                    )
                    .bind(routine_id)
                    .bind(next)
                    .execute(&mut *tx)
                    .await?;
                }
                Some(_) => return Err(StoreError::InvalidInput(ErrorCode::RoutineFutureRequired)),
                None => {
                    sqlx::query(
                        "UPDATE routines SET enabled = false, updated_at = now() WHERE id = $1",
                    )
                    .bind(routine_id)
                    .execute(&mut *tx)
                    .await?;
                }
            }
        }

        // Overlapping triggers reuse outstanding work.
        let outstanding = sqlx::query_as(&format!(
            "SELECT {RUN_SELECT_COLUMNS}
             FROM runs
             WHERE origin = 'routine'::run_origin AND origin_id = $1
               AND status IN ({OUTSTANDING_STATUSES})
             ORDER BY created_at DESC, id DESC
             LIMIT 1"
        ))
        .bind(routine_id)
        .fetch_optional(&mut *tx)
        .await?;
        if let Some(run) = outstanding {
            let routine = fetch_routine_tx(&mut tx, routine_id).await?;
            tx.commit().await?;
            return Ok(Some(RoutineClaim {
                routine,
                run,
                created: false,
            }));
        }

        let thread_id =
            resolve_routine_thread_tx(&mut tx, user_id, assistant_kind, &routine).await?;
        let timezone = match &routine.routine.schedule {
            RoutineSchedule::Daily { timezone, .. } | RoutineSchedule::Weekly { timezone, .. } => {
                timezone.clone()
            }
            RoutineSchedule::Interval { .. } | RoutineSchedule::Once { .. } => "UTC".to_owned(),
        };
        let run = Self::enqueue_run_tx(
            &mut tx,
            &EnqueueRunInput {
                user_id,
                thread_id,
                assistant_id: Some(routine.routine.assistant_id),
                message: routine.routine.prompt.clone(),
                origin: RunOrigin::Routine {
                    routine_id,
                    origin_name: routine.routine.name.clone(),
                },
                background: routine.routine.delivery_mode == RoutineDeliveryMode::Alongside,
                model_id: admission.model_id,
                effort: admission.effort.to_owned(),
                attachment_ids: Vec::new(),
                timezone,
            },
        )
        .await?;

        sqlx::query(
            "UPDATE routines
             SET last_run_at = now(), last_run_id = $2, last_error = '', updated_at = now()
             WHERE id = $1",
        )
        .bind(routine_id)
        .bind(run.run_id)
        .execute(&mut *tx)
        .await?;

        let routine = fetch_routine_tx(&mut tx, routine_id).await?;
        tx.commit().await?;
        self.thread_changed(thread_id);
        Ok(Some(RoutineClaim {
            routine,
            run,
            created: true,
        }))
    }

    /// Lists a routine's most recent runs, newest first.
    pub async fn list_routine_runs(
        &self,
        user_id: UserId,
        routine_id: RoutineId,
        limit: i64,
    ) -> StoreResult<Vec<RoutineRunSummary>> {
        self.get_routine(user_id, routine_id).await?;
        Ok(sqlx::query_as(
            "SELECT r.id AS run_id, r.thread_id, r.origin_name, r.status,
                    r.created_at, r.updated_at,
                    (r.status = 'cancelled'::run_status
                     AND COALESCE(r.decisions -> -1 ->> 'outcome' = 'expired', false)) AS expired
             FROM runs r
             WHERE r.origin = 'routine'::run_origin AND r.origin_id = $1
             ORDER BY r.created_at DESC, r.id DESC
             LIMIT $2",
        )
        .bind(routine_id)
        .bind(limit.clamp(1, 100))
        .fetch_all(&self.pool)
        .await?)
    }
}

/// Picks (or creates) the thread a routine run is posted into.
async fn resolve_routine_thread_tx(
    tx: &mut Transaction<'_, Postgres>,
    user_id: UserId,
    assistant_kind: AssistantKind,
    routine: &RoutineRecord,
) -> StoreResult<ThreadId> {
    if assistant_kind == AssistantKind::Bot {
        // Serialize with other writers of the Bot's single direct chat.
        return sqlx::query_scalar(
            "SELECT id FROM threads
             WHERE assistant_id = $1 AND kind = 'bot_direct'::thread_kind
             FOR UPDATE",
        )
        .bind(routine.routine.assistant_id)
        .fetch_optional(&mut **tx)
        .await?
        .ok_or(StoreError::NotFound);
    }

    if let Some(thread_id) = routine.routine.thread_id {
        return Ok(thread_id);
    }
    let thread_id = ThreadId::new_v7();
    sqlx::query(
        "INSERT INTO threads (
             id, user_id, kind, assistant_id, project_id, title, title_source,
             workspace_path, computer_enabled
         ) VALUES (
             $1, $2, 'direct'::thread_kind, $3, $4, $5, 'manual'::title_source,
             COALESCE((SELECT workspace_path FROM projects WHERE id = $4 AND user_id = $2), ''),
             COALESCE((SELECT computer_default FROM user_preferences WHERE user_id = $2), false)
         )",
    )
    .bind(thread_id)
    .bind(user_id)
    .bind(routine.routine.assistant_id)
    .bind(routine.routine.project_id)
    .bind(&routine.routine.name)
    .execute(&mut **tx)
    .await?;
    // An independent scheduled task gets a new conversation on every run.
    // Only an in-chat task retains the generated conversation as its target.
    if routine.routine.delivery_mode == RoutineDeliveryMode::InChat {
        sqlx::query("UPDATE routines SET thread_id = $2 WHERE id = $1")
            .bind(routine.routine.id)
            .bind(thread_id)
            .execute(&mut **tx)
            .await?;
    }
    Ok(thread_id)
}

/// Verifies that the assistant (create only), thread and project a routine references all
/// belong to the account, and that the assistant is still active.
async fn ensure_routine_owner_scope_tx(
    tx: &mut Transaction<'_, Postgres>,
    user_id: UserId,
    assistant_id: Option<AssistantId>,
    input: &SaveRoutineInput<'_>,
) -> StoreResult<()> {
    let owned: bool = sqlx::query_scalar(
        "SELECT ($1::uuid IS NULL OR EXISTS(SELECT 1 FROM assistants
                                            WHERE id = $1 AND user_id = $4 AND archived_at IS NULL))
            AND ($2::uuid IS NULL OR EXISTS(SELECT 1 FROM threads WHERE id = $2 AND user_id = $4))
            AND ($3::uuid IS NULL OR EXISTS(SELECT 1 FROM projects WHERE id = $3 AND user_id = $4))",
    )
    .bind(assistant_id)
    .bind(input.thread_id)
    .bind(input.project_id)
    .bind(user_id)
    .fetch_one(&mut **tx)
    .await?;
    if owned {
        Ok(())
    } else {
        Err(StoreError::NotFound)
    }
}

/// An enabled one-time routine must fire in the future.
async fn ensure_future_once_tx(
    tx: &mut Transaction<'_, Postgres>,
    input: &SaveRoutineInput<'_>,
    next_run_at: DateTime<Utc>,
) -> StoreResult<()> {
    if input.enabled && matches!(input.schedule, RoutineSchedule::Once { .. }) {
        let now: DateTime<Utc> = sqlx::query_scalar("SELECT now()")
            .fetch_one(&mut **tx)
            .await?;
        if next_run_at <= now {
            return Err(StoreError::InvalidInput(ErrorCode::RoutineFutureRequired));
        }
    }
    Ok(())
}

async fn fetch_routine_tx(
    tx: &mut Transaction<'_, Postgres>,
    routine_id: RoutineId,
) -> StoreResult<RoutineRecord> {
    let row = sqlx::query_as::<_, RoutineRecord>(&format!(
        "SELECT {ROUTINE_SELECT_COLUMNS} FROM routines r WHERE r.id = $1"
    ))
    .bind(routine_id)
    .fetch_optional(&mut **tx)
    .await?
    .ok_or(StoreError::NotFound)?;
    Ok(row)
}

fn validate_routine(input: &SaveRoutineInput<'_>) -> StoreResult<()> {
    if input.name.trim().is_empty() || input.prompt.trim().is_empty() {
        return Err(StoreError::InvalidInput(ErrorCode::RoutineFieldsRequired));
    }
    Ok(())
}
