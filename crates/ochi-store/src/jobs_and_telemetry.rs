//! Durable background jobs, run diagnostics, administrator run statistics and bounded
//! provider request traces.
//!
//! * `background_jobs` is the only queue: a job is claimed under a time-limited lease, and
//!   every completion call is fenced by the lease token so a worker that lost its lease can
//!   never overwrite its successor's outcome.
//! * `provider_traces` keep at most [`PROVIDER_TRACE_MAX_PER_RUN`] records per run and
//!   [`PROVIDER_TRACE_MAX_TOTAL`] overall for [`PROVIDER_TRACE_RETENTION_DAYS`] days; summaries
//!   are read separately from the large detail payloads.

use std::time::Duration;

use chrono::{DateTime, Utc};
use ochi_protocol::domain::{
    ArtifactDto, BackgroundJobKind, BackgroundJobStatus, RunItem, RunStatus, TokenUsage,
};
use ochi_protocol::i18n::ErrorCode;
use ochi_protocol::ids::{JobId, ModelId, RunId, ThreadId, TraceId, UserId};
use serde_json::Value;
use sqlx::{FromRow, Postgres, Transaction};
use uuid::Uuid;

use crate::Store;
use crate::error::{StoreError, StoreResult};

/// Days a provider trace stays readable before it expires.
pub const PROVIDER_TRACE_RETENTION_DAYS: i32 = 7;
/// Most traces retained for one run; the oldest are evicted first.
pub const PROVIDER_TRACE_MAX_PER_RUN: i64 = 256;
/// Most traces retained across all runs and connection probes.
pub const PROVIDER_TRACE_MAX_TOTAL: i64 = 2048;
/// Largest accepted trace detail payload (matches the `provider_traces` check constraint).
pub const PROVIDER_TRACE_MAX_DETAIL_BYTES: usize = 8 << 20;
/// Largest accepted diagnostic payload.
pub const RUN_DIAGNOSTIC_MAX_BYTES: usize = 8192;
/// Most diagnostics retained for one run.
pub const RUN_DIAGNOSTIC_MAX_PER_RUN: i64 = 128;

/// Transaction-scoped advisory lock serializing bounded trace writes and clears.
const PROVIDER_TRACE_LOCK: i64 = 891_304;

const JOB_SELECT_COLUMNS: &str = "
    id, kind, dedupe_key, user_id, payload, status, attempts,
    next_attempt_at, lease_until, lease_token, last_error, created_at, updated_at
";

const ADMIN_RUN_FROM: &str = "
    FROM runs r
    JOIN threads t ON t.id = r.thread_id
    LEFT JOIN users u ON u.id = t.user_id
    LEFT JOIN models m ON m.id = r.model_id
    LEFT JOIN providers p ON p.id = m.provider_id
    CROSS JOIN LATERAL (
        SELECT COALESCE(NULLIF(btrim(r.model_name), ''), NULLIF(btrim(m.name), ''),
                        r.model_id::text, '') AS model_name
    ) resolved_model
    LEFT JOIN run_inputs ri ON ri.run_id = r.id
    LEFT JOIN LATERAL (
        SELECT content FROM messages
        WHERE run_id = r.id AND role = 'user'::message_role
        ORDER BY created_at ASC, id ASC
        LIMIT 1
    ) first_prompt ON true
";

/// Admin run filter with fixed parameters `$1..$6`.
const ADMIN_RUN_WHERE: &str = "
    WHERE r.created_at >= $1 AND r.created_at <= $2
      AND ($3::run_status IS NULL OR r.status = $3::run_status)
      AND ($4::uuid IS NULL OR r.model_id = $4)
      AND ($5::uuid IS NULL OR t.user_id = $5)
      AND ($6::text IS NULL OR strpos(lower(concat_ws(' ', t.title, first_prompt.content,
              ri.message, resolved_model.model_name, u.username, u.display_name, r.error_message)),
              lower($6)) > 0)
";

const ADMIN_RUN_COLUMNS: &str = "
    r.id AS run_id, r.thread_id, t.title AS thread_title,
    left(COALESCE(first_prompt.content, ri.message, ''), 240) AS prompt,
    t.user_id, COALESCE(u.username, '') AS username, COALESCE(u.display_name, '') AS display_name,
    r.status, r.model_id, resolved_model.model_name,
    COALESCE(p.name, '') AS provider_name,
    r.effort, r.error_code, r.error_message, r.usage,
    (SELECT count(*)
     FROM jsonb_array_elements(CASE WHEN jsonb_typeof(r.items) = 'array'
                                    THEN r.items ELSE '[]'::jsonb END) AS item
     WHERE item ->> 'kind' = 'tool') AS step_count,
    CASE WHEN jsonb_typeof(r.artifacts) = 'array'
         THEN jsonb_array_length(r.artifacts) ELSE 0 END AS artifact_count,
    GREATEST(0, (extract(epoch FROM (
        CASE WHEN r.status IN ('queued', 'running', 'waiting_user', 'waiting_resource', 'cancelling')
             THEN now() ELSE r.updated_at END - r.created_at)) * 1000)::bigint) AS duration_ms,
    r.created_at, r.updated_at
";

const ACTIVE_RUN_STATUSES: &str =
    "'queued', 'running', 'waiting_user', 'waiting_resource', 'cancelling'";
const INPUT_TOKENS: &str = "COALESCE((r.usage ->> 'input_tokens')::bigint, 0)";
const OUTPUT_TOKENS: &str = "COALESCE((r.usage ->> 'output_tokens')::bigint, 0)";
const TOTAL_TOKENS: &str = "COALESCE((r.usage ->> 'total_tokens')::bigint, 0)";
const CACHED_TOKENS: &str = "(r.usage ->> 'cached_tokens')::bigint";

/// Binds the six shared administrator run filter parameters `$1..$6` onto a query builder.
macro_rules! bind_admin_filter {
    ($query:expr, $filter:expr) => {
        $query
            .bind($filter.from)
            .bind($filter.to)
            .bind($filter.status)
            .bind($filter.model_id)
            .bind($filter.user_id)
            .bind($filter.query.map(str::trim).filter(|text| !text.is_empty()))
    };
}

/// One queued, leased or finished background job.
#[derive(Debug, Clone, PartialEq, FromRow)]
pub struct BackgroundJob {
    pub id: JobId,
    pub kind: BackgroundJobKind,
    pub dedupe_key: String,
    pub user_id: UserId,
    pub payload: Value,
    pub status: BackgroundJobStatus,
    pub attempts: i32,
    pub next_attempt_at: DateTime<Utc>,
    pub lease_until: Option<DateTime<Utc>>,
    pub last_error: String,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

/// A claimed job. Every completion call must present `lease_token`.
#[derive(Debug, Clone, PartialEq, FromRow)]
pub struct JobLease {
    #[sqlx(flatten)]
    pub job: BackgroundJob,
    pub lease_token: Uuid,
}

/// Persisted diagnostic event of one run.
#[derive(Debug, Clone, PartialEq, FromRow)]
pub struct RunDiagnostic {
    pub id: i64,
    pub kind: String,
    pub payload: Value,
    pub created_at: DateTime<Utc>,
}

/// Input for storing one provider request trace.
#[derive(Debug, Clone)]
pub struct SaveProviderTraceInput<'a> {
    pub id: TraceId,
    /// `None` for connection probes that belong to no run.
    pub run_id: Option<RunId>,
    pub started_at: DateTime<Utc>,
    /// Small header-free summary used for paging.
    pub summary: &'a Value,
    /// Full redacted capture, at most [`PROVIDER_TRACE_MAX_DETAIL_BYTES`].
    pub detail: &'a Value,
}

/// Summary row of a stored trace.
#[derive(Debug, Clone, PartialEq, FromRow)]
pub struct ProviderTraceSummary {
    pub id: TraceId,
    pub run_id: Option<RunId>,
    pub started_at: DateTime<Utc>,
    pub summary: Value,
}

/// Full stored trace.
#[derive(Debug, Clone, PartialEq, FromRow)]
pub struct ProviderTraceDetail {
    pub id: TraceId,
    pub run_id: Option<RunId>,
    pub started_at: DateTime<Utc>,
    pub detail: Value,
}

/// One page of trace summaries with the retention policy that applies.
#[derive(Debug, Clone, PartialEq)]
pub struct ProviderTracePage {
    pub items: Vec<ProviderTraceSummary>,
    pub total: i64,
    pub limit: i64,
    pub offset: i64,
    pub retention_days: i32,
    pub max_per_run: i64,
}

/// Filter for the administrator run listing and statistics.
#[derive(Debug, Clone)]
pub struct AdminRunFilter<'a> {
    pub query: Option<&'a str>,
    pub status: Option<RunStatus>,
    pub model_id: Option<ModelId>,
    pub user_id: Option<UserId>,
    pub from: DateTime<Utc>,
    pub to: DateTime<Utc>,
    pub limit: i64,
    pub offset: i64,
}

/// Run row of the administrator listing. Never carries tool payloads or full prompts.
#[derive(Debug, Clone, PartialEq, FromRow)]
pub struct AdminRunSummary {
    pub run_id: RunId,
    pub thread_id: ThreadId,
    pub thread_title: String,
    pub prompt: String,
    pub user_id: UserId,
    pub username: String,
    pub display_name: String,
    pub status: RunStatus,
    pub model_id: Option<ModelId>,
    pub model_name: String,
    pub provider_name: String,
    pub effort: String,
    pub error_code: String,
    pub error_message: Option<String>,
    #[sqlx(json)]
    pub usage: TokenUsage,
    pub step_count: i64,
    pub artifact_count: i32,
    pub duration_ms: i64,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

/// One page of [`AdminRunSummary`] rows.
#[derive(Debug, Clone, PartialEq)]
pub struct AdminRunPage {
    pub items: Vec<AdminRunSummary>,
    pub total: i64,
    pub limit: i64,
    pub offset: i64,
}

/// A run opened by an administrator, with its full process payloads.
#[derive(Debug, Clone, PartialEq, FromRow)]
pub struct AdminRunDetail {
    #[sqlx(flatten)]
    pub summary: AdminRunSummary,
    #[sqlx(rename = "full_prompt")]
    pub prompt: String,
    #[sqlx(json)]
    pub items: Vec<RunItem>,
    #[sqlx(json)]
    pub artifacts: Vec<ArtifactDto>,
    pub resource: String,
    pub archived: bool,
}

/// Aggregate totals of a filtered run set.
#[derive(Debug, Clone, PartialEq, FromRow)]
pub struct AdminRunTotals {
    pub runs: i64,
    pub completed: i64,
    pub failed: i64,
    pub interrupted: i64,
    pub cancelled: i64,
    pub active: i64,
    pub input_tokens: i64,
    pub output_tokens: i64,
    pub total_tokens: i64,
    pub cached_tokens: Option<i64>,
    pub usage_reported_runs: i64,
    pub average_duration_ms: Option<f64>,
}

/// Token usage grouped by model.
#[derive(Debug, Clone, PartialEq, Eq, FromRow)]
pub struct AdminModelUsage {
    pub model_id: Option<ModelId>,
    pub model_name: String,
    pub provider_name: String,
    pub runs: i64,
    pub failed: i64,
    pub total_tokens: i64,
    pub input_tokens: i64,
    pub output_tokens: i64,
    pub cached_tokens: Option<i64>,
}

/// Run statistics for the administrator dashboard.
#[derive(Debug, Clone, PartialEq)]
pub struct AdminRunStats {
    pub totals: AdminRunTotals,
    pub models: Vec<AdminModelUsage>,
    pub from: DateTime<Utc>,
    pub to: DateTime<Utc>,
}

impl Store {
    // ── Background jobs ───────────────────────────────────────────────────────

    /// Enqueues a job, collapsing onto an existing job with the same `dedupe_key`: a waiting or
    /// finished job is re-queued immediately, while a *leased* job is flagged to run once more
    /// after its current execution so changes made mid-run are never missed.
    pub async fn enqueue_background_job(
        &self,
        kind: BackgroundJobKind,
        dedupe_key: &str,
        user_id: UserId,
        payload: &Value,
    ) -> StoreResult<JobId> {
        let mut tx = self.pool.begin().await?;
        let job_id =
            Self::enqueue_background_job_tx(&mut tx, kind, dedupe_key, user_id, payload).await?;
        tx.commit().await?;
        Ok(job_id)
    }

    pub(crate) async fn enqueue_background_job_tx(
        tx: &mut Transaction<'_, Postgres>,
        kind: BackgroundJobKind,
        dedupe_key: &str,
        user_id: UserId,
        payload: &Value,
    ) -> StoreResult<JobId> {
        Ok(sqlx::query_scalar(
            "INSERT INTO background_jobs AS j (id, kind, dedupe_key, user_id, payload)
             VALUES ($1, $2::background_job_kind, $3, $4, $5)
             ON CONFLICT (dedupe_key) DO UPDATE SET
                 payload = CASE WHEN j.status = 'leased'::background_job_status
                                THEN j.payload || jsonb_build_object('requeue', true)
                                ELSE EXCLUDED.payload END,
                 status = CASE WHEN j.status = 'leased'::background_job_status
                               THEN j.status ELSE 'queued'::background_job_status END,
                 attempts = CASE WHEN j.status = 'leased'::background_job_status
                                 THEN j.attempts ELSE 0 END,
                 next_attempt_at = CASE WHEN j.status = 'leased'::background_job_status
                                        THEN j.next_attempt_at ELSE now() END,
                 last_error = CASE WHEN j.status = 'leased'::background_job_status
                                   THEN j.last_error ELSE '' END,
                 updated_at = now()
             RETURNING j.id",
        )
        .bind(JobId::new_v7())
        .bind(kind)
        .bind(dedupe_key)
        .bind(user_id)
        .bind(payload)
        .fetch_one(&mut **tx)
        .await?)
    }

    /// Claims the next ready job of `kind` under a lease of `lease` duration. Jobs whose lease
    /// expired become claimable again until `max_attempts`, after which they fail permanently.
    pub async fn claim_background_job(
        &self,
        kind: BackgroundJobKind,
        lease: Duration,
        max_attempts: i32,
    ) -> StoreResult<Option<JobLease>> {
        // A crashed final attempt is a visible failure, not an immortal zombie.
        sqlx::query(
            "UPDATE background_jobs
             SET status = 'failed'::background_job_status, lease_until = NULL, lease_token = NULL,
                 last_error = 'lease expired after the final attempt', updated_at = now()
             WHERE kind = $1::background_job_kind AND status = 'leased'::background_job_status
               AND lease_until < now() AND attempts >= $2",
        )
        .bind(kind)
        .bind(max_attempts)
        .execute(&self.pool)
        .await?;

        Ok(sqlx::query_as(
            "WITH candidate AS (
                 SELECT id FROM background_jobs
                 WHERE kind = $1::background_job_kind AND attempts < $2
                   AND ((status = 'queued'::background_job_status AND next_attempt_at <= now())
                        OR (status = 'leased'::background_job_status AND lease_until < now()))
                 ORDER BY next_attempt_at ASC, created_at ASC, id ASC
                 FOR UPDATE SKIP LOCKED
                 LIMIT 1
             )
             UPDATE background_jobs j
             SET status = 'leased'::background_job_status, attempts = j.attempts + 1,
                 lease_until = now() + make_interval(secs => $3),
                 lease_token = gen_random_uuid(), updated_at = now()
             FROM candidate c
             WHERE j.id = c.id
             RETURNING j.id, j.kind, j.dedupe_key, j.user_id, j.payload,
                       j.status, j.attempts, j.next_attempt_at, j.lease_until,
                       j.lease_token, j.last_error, j.created_at, j.updated_at",
        )
        .bind(kind)
        .bind(max_attempts)
        .bind(lease.as_secs_f64())
        .fetch_optional(&self.pool)
        .await?)
    }

    /// Completes a leased job. A job re-enqueued while it ran returns to `queued` instead;
    /// the resulting status is returned.
    pub async fn complete_background_job(
        &self,
        job_id: JobId,
        lease_token: Uuid,
    ) -> StoreResult<BackgroundJobStatus> {
        sqlx::query_scalar(
            "UPDATE background_jobs
             SET status = CASE WHEN payload ->> 'requeue' IS NOT NULL
                               THEN 'queued'::background_job_status
                               ELSE 'completed'::background_job_status END,
                 attempts = CASE WHEN payload ->> 'requeue' IS NOT NULL THEN 0 ELSE attempts END,
                 next_attempt_at = CASE WHEN payload ->> 'requeue' IS NOT NULL
                                        THEN now() ELSE next_attempt_at END,
                 payload = payload - 'requeue',
                 lease_until = NULL, lease_token = NULL, last_error = '', updated_at = now()
             WHERE id = $1 AND lease_token = $2 AND status = 'leased'::background_job_status
             RETURNING status",
        )
        .bind(job_id)
        .bind(lease_token)
        .fetch_optional(&self.pool)
        .await?
        .ok_or(StoreError::Conflict(ErrorCode::Conflict))
    }

    /// Marks a leased job `skipped` because its source or settings changed. The reason must be
    /// categorical text: provider responses may contain personal data and never belong here.
    pub async fn skip_background_job(
        &self,
        job_id: JobId,
        lease_token: Uuid,
        reason: &str,
    ) -> StoreResult<()> {
        let updated = sqlx::query(
            "UPDATE background_jobs
             SET status = 'skipped'::background_job_status, payload = payload - 'requeue',
                 lease_until = NULL, lease_token = NULL, last_error = $3, updated_at = now()
             WHERE id = $1 AND lease_token = $2 AND status = 'leased'::background_job_status",
        )
        .bind(job_id)
        .bind(lease_token)
        .bind(reason)
        .execute(&self.pool)
        .await?;
        if updated.rows_affected() == 0 {
            return Err(StoreError::Conflict(ErrorCode::Conflict));
        }
        Ok(())
    }

    /// Records a failed attempt. Until `max_attempts` the job re-queues with a quadratic
    /// backoff (`attempts² × 15 s`); after that it fails permanently. Returns the new status.
    pub async fn fail_background_job(
        &self,
        job_id: JobId,
        lease_token: Uuid,
        error: &str,
        max_attempts: i32,
    ) -> StoreResult<BackgroundJobStatus> {
        sqlx::query_scalar(
            "UPDATE background_jobs
             SET status = CASE WHEN attempts >= $4 THEN 'failed'::background_job_status
                               ELSE 'queued'::background_job_status END,
                 next_attempt_at = CASE WHEN attempts >= $4 THEN next_attempt_at
                                        ELSE now() + make_interval(
                                             secs => (attempts::bigint * attempts * 15)::double precision)
                                   END,
                 payload = payload - 'requeue',
                 lease_until = NULL, lease_token = NULL, last_error = $3, updated_at = now()
             WHERE id = $1 AND lease_token = $2 AND status = 'leased'::background_job_status
             RETURNING status",
        )
        .bind(job_id)
        .bind(lease_token)
        .bind(error)
        .bind(max_attempts)
        .fetch_optional(&self.pool)
        .await?
        .ok_or(StoreError::Conflict(ErrorCode::Conflict))
    }

    /// Releases a leased job back to the queue without charging an attempt, e.g. when account
    /// maintenance rejected the work before it started. It becomes claimable after `retry_after`.
    pub async fn release_background_job(
        &self,
        job_id: JobId,
        lease_token: Uuid,
        retry_after: Duration,
    ) -> StoreResult<()> {
        let released = sqlx::query(
            "UPDATE background_jobs
             SET status = 'queued'::background_job_status, attempts = GREATEST(attempts - 1, 0),
                 next_attempt_at = now() + make_interval(secs => $3),
                 lease_until = NULL, lease_token = NULL, last_error = '', updated_at = now()
             WHERE id = $1 AND lease_token = $2 AND status = 'leased'::background_job_status",
        )
        .bind(job_id)
        .bind(lease_token)
        .bind(retry_after.as_secs_f64())
        .execute(&self.pool)
        .await?;
        if released.rows_affected() == 0 {
            return Err(StoreError::Conflict(ErrorCode::Conflict));
        }
        Ok(())
    }

    /// Lists an account's most recent background jobs (for status screens).
    pub async fn list_background_jobs(
        &self,
        user_id: UserId,
        limit: i64,
    ) -> StoreResult<Vec<BackgroundJob>> {
        Ok(sqlx::query_as(&format!(
            "SELECT {JOB_SELECT_COLUMNS}
             FROM background_jobs
             WHERE user_id = $1
             ORDER BY updated_at DESC, id DESC
             LIMIT $2"
        ))
        .bind(user_id)
        .bind(limit.clamp(1, 100))
        .fetch_all(&self.pool)
        .await?)
    }

    // ── Run diagnostics ───────────────────────────────────────────────────────

    /// Appends a bounded diagnostic event to a run. Returns `false` once the run already holds
    /// [`RUN_DIAGNOSTIC_MAX_PER_RUN`] events.
    pub async fn save_run_diagnostic(
        &self,
        run_id: RunId,
        kind: &str,
        payload: &Value,
    ) -> StoreResult<bool> {
        if kind.trim().is_empty() || serde_json::to_vec(payload)?.len() > RUN_DIAGNOSTIC_MAX_BYTES {
            return Err(StoreError::InvalidInput(ErrorCode::PayloadTooLarge));
        }
        let mut tx = self.pool.begin().await?;
        // Serialize per run so concurrent writers cannot exceed the cap.
        sqlx::query_scalar::<_, RunId>("SELECT id FROM runs WHERE id = $1 FOR UPDATE")
            .bind(run_id)
            .fetch_optional(&mut *tx)
            .await?
            .ok_or(StoreError::NotFound)?;
        let inserted = sqlx::query(
            "INSERT INTO run_diagnostics (run_id, kind, payload)
             SELECT $1, $2, $3
             WHERE (SELECT count(*) FROM run_diagnostics WHERE run_id = $1) < $4",
        )
        .bind(run_id)
        .bind(kind)
        .bind(payload)
        .bind(RUN_DIAGNOSTIC_MAX_PER_RUN)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(inserted.rows_affected() == 1)
    }

    /// Reads a run's diagnostics in insertion order. The run must belong to `user_id`.
    pub async fn list_run_diagnostics(
        &self,
        user_id: UserId,
        run_id: RunId,
    ) -> StoreResult<Vec<RunDiagnostic>> {
        let rows = sqlx::query_as(
            "SELECT d.id, d.kind, d.payload, d.created_at
             FROM run_diagnostics d
             JOIN runs r ON r.id = d.run_id
             JOIN threads t ON t.id = r.thread_id
             WHERE d.run_id = $1 AND t.user_id = $2
             ORDER BY d.id ASC
             LIMIT $3",
        )
        .bind(run_id)
        .bind(user_id)
        .bind(RUN_DIAGNOSTIC_MAX_PER_RUN)
        .fetch_all(&self.pool)
        .await?;
        if rows.is_empty() {
            self.ensure_run_owned(user_id, run_id).await?;
        }
        Ok(rows)
    }

    async fn ensure_run_owned(&self, user_id: UserId, run_id: RunId) -> StoreResult<()> {
        let owned: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM runs r JOIN threads t ON t.id = r.thread_id
                           WHERE r.id = $1 AND t.user_id = $2)",
        )
        .bind(run_id)
        .bind(user_id)
        .fetch_one(&self.pool)
        .await?;
        if owned {
            Ok(())
        } else {
            Err(StoreError::NotFound)
        }
    }

    // ── Administrator run statistics ──────────────────────────────────────────

    /// Lists runs matching `filter`, newest first. Rows never include tool JSON or full prompts.
    pub async fn list_admin_runs(&self, filter: &AdminRunFilter<'_>) -> StoreResult<AdminRunPage> {
        let total: i64 = bind_admin_filter!(
            sqlx::query_scalar(&format!(
                "SELECT count(*) {ADMIN_RUN_FROM} {ADMIN_RUN_WHERE}"
            )),
            filter
        )
        .fetch_one(&self.pool)
        .await?;

        let limit = filter.limit.clamp(1, 200);
        let offset = filter.offset.max(0);
        let rows = bind_admin_filter!(
            sqlx::query_as(&format!(
                "SELECT {ADMIN_RUN_COLUMNS} {ADMIN_RUN_FROM} {ADMIN_RUN_WHERE}
                 ORDER BY r.created_at DESC, r.id DESC
                 LIMIT $7 OFFSET $8"
            )),
            filter
        )
        .bind(limit)
        .bind(offset)
        .fetch_all(&self.pool)
        .await?;

        Ok(AdminRunPage {
            items: rows,
            total,
            limit,
            offset,
        })
    }

    /// Opens one run for an administrator with its full items, artifacts and prompt.
    pub async fn get_admin_run(&self, run_id: RunId) -> StoreResult<AdminRunDetail> {
        sqlx::query_as(&format!(
            "SELECT {ADMIN_RUN_COLUMNS}, r.items, r.artifacts, r.resource, r.archived,
                    COALESCE(first_prompt.content, ri.message, '') AS full_prompt
             {ADMIN_RUN_FROM}
             WHERE r.id = $1"
        ))
        .bind(run_id)
        .fetch_optional(&self.pool)
        .await?
        .ok_or(StoreError::NotFound)
    }

    /// Aggregates run outcomes, token usage and per-model usage (top 20) for `filter`.
    pub async fn admin_run_stats(&self, filter: &AdminRunFilter<'_>) -> StoreResult<AdminRunStats> {
        let totals = bind_admin_filter!(
            sqlx::query_as(&format!(
                "SELECT count(*) AS runs,
                        count(*) FILTER (WHERE r.status = 'completed'::run_status) AS completed,
                        count(*) FILTER (WHERE r.status = 'failed'::run_status) AS failed,
                        count(*) FILTER (WHERE r.status = 'interrupted'::run_status) AS interrupted,
                        count(*) FILTER (WHERE r.status = 'cancelled'::run_status) AS cancelled,
                        count(*) FILTER (WHERE r.status IN ({ACTIVE_RUN_STATUSES})) AS active,
                        COALESCE(sum({INPUT_TOKENS}), 0)::bigint AS input_tokens,
                        COALESCE(sum({OUTPUT_TOKENS}), 0)::bigint AS output_tokens,
                        COALESCE(sum({TOTAL_TOKENS}), 0)::bigint AS total_tokens,
                        sum({CACHED_TOKENS})::bigint AS cached_tokens,
                        count(*) FILTER (WHERE {TOTAL_TOKENS} > 0) AS usage_reported_runs,
                        (avg(GREATEST(0, extract(epoch FROM r.updated_at - r.created_at) * 1000))
                         FILTER (WHERE r.status IN ('completed', 'failed', 'cancelled', 'interrupted'))
                        )::double precision AS average_duration_ms
                 {ADMIN_RUN_FROM} {ADMIN_RUN_WHERE}"
            )),
            filter
        )
        .fetch_one(&self.pool)
        .await?;

        let models = bind_admin_filter!(
            sqlx::query_as(&format!(
                "SELECT r.model_id, resolved_model.model_name, COALESCE(p.name, '') AS provider_name,
                        count(*) AS runs,
                        count(*) FILTER (WHERE r.status IN ('failed', 'interrupted')) AS failed,
                        COALESCE(sum({TOTAL_TOKENS}), 0)::bigint AS total_tokens,
                        COALESCE(sum({INPUT_TOKENS}), 0)::bigint AS input_tokens,
                        COALESCE(sum({OUTPUT_TOKENS}), 0)::bigint AS output_tokens,
                        sum({CACHED_TOKENS})::bigint AS cached_tokens
                 {ADMIN_RUN_FROM} {ADMIN_RUN_WHERE}
                 GROUP BY r.model_id, resolved_model.model_name, p.name
                 ORDER BY sum({TOTAL_TOKENS}) DESC NULLS LAST, count(*) DESC
                 LIMIT 20"
            )),
            filter
        )
        .fetch_all(&self.pool)
        .await?;

        Ok(AdminRunStats {
            totals,
            models,
            from: filter.from,
            to: filter.to,
        })
    }

    // ── Provider traces ───────────────────────────────────────────────────────

    /// Stores one provider trace, then enforces retention and the per-run and global caps in
    /// the same transaction so concurrent captures cannot overshoot them.
    pub async fn save_provider_trace(&self, input: &SaveProviderTraceInput<'_>) -> StoreResult<()> {
        if serde_json::to_vec(input.detail)?.len() > PROVIDER_TRACE_MAX_DETAIL_BYTES {
            return Err(StoreError::InvalidInput(ErrorCode::PayloadTooLarge));
        }
        let mut tx = self.pool.begin().await?;
        lock_provider_traces(&mut tx).await?;
        sqlx::query(
            "INSERT INTO provider_traces (id, run_id, started_at, summary, detail)
             VALUES ($1, $2, $3, $4, $5)
             ON CONFLICT (id) DO UPDATE SET
                 run_id = EXCLUDED.run_id, started_at = EXCLUDED.started_at,
                 summary = EXCLUDED.summary, detail = EXCLUDED.detail",
        )
        .bind(input.id)
        .bind(input.run_id)
        .bind(input.started_at)
        .bind(input.summary)
        .bind(input.detail)
        .execute(&mut *tx)
        .await
        .map_err(|e| {
            let e = StoreError::map_check_violation(e, ErrorCode::PayloadTooLarge);
            match e {
                StoreError::Database(inner) => {
                    StoreError::map_foreign_key_violation(inner, ErrorCode::InvalidResourceId)
                }
                other => other,
            }
        })?;

        sqlx::query(
            "DELETE FROM provider_traces WHERE started_at < now() - make_interval(days => $1)",
        )
        .bind(PROVIDER_TRACE_RETENTION_DAYS)
        .execute(&mut *tx)
        .await?;
        if let Some(run_id) = input.run_id {
            sqlx::query(
                "DELETE FROM provider_traces WHERE id IN (
                     SELECT id FROM provider_traces WHERE run_id = $1
                     ORDER BY started_at DESC, id DESC OFFSET $2
                 )",
            )
            .bind(run_id)
            .bind(PROVIDER_TRACE_MAX_PER_RUN)
            .execute(&mut *tx)
            .await?;
        }
        sqlx::query(
            "DELETE FROM provider_traces WHERE id IN (
                 SELECT id FROM provider_traces ORDER BY started_at DESC, id DESC OFFSET $1
             )",
        )
        .bind(PROVIDER_TRACE_MAX_TOTAL)
        .execute(&mut *tx)
        .await?;

        tx.commit().await?;
        Ok(())
    }

    /// Expires traces past retention (also while capture is disabled). Returns rows removed.
    pub async fn prune_provider_traces(&self) -> StoreResult<u64> {
        let pruned = sqlx::query(
            "DELETE FROM provider_traces WHERE started_at < now() - make_interval(days => $1)",
        )
        .bind(PROVIDER_TRACE_RETENTION_DAYS)
        .execute(&self.pool)
        .await?;
        Ok(pruned.rows_affected())
    }

    /// Pages trace summaries (never details). `run_id: None` lists every trace, including
    /// administrator connection probes.
    pub async fn list_provider_traces(
        &self,
        run_id: Option<RunId>,
        limit: i64,
        offset: i64,
    ) -> StoreResult<ProviderTracePage> {
        if !(1..=100).contains(&limit) || offset < 0 {
            return Err(StoreError::InvalidInput(ErrorCode::InvalidPagination));
        }
        let mut tx = self.pool.begin().await?;
        sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY")
            .execute(&mut *tx)
            .await?;
        ensure_trace_run_exists_tx(&mut tx, run_id).await?;

        let total: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM provider_traces
             WHERE ($1::uuid IS NULL OR run_id = $1)
               AND started_at >= now() - make_interval(days => $2)",
        )
        .bind(run_id)
        .bind(PROVIDER_TRACE_RETENTION_DAYS)
        .fetch_one(&mut *tx)
        .await?;
        let items = sqlx::query_as(
            "SELECT id, run_id, started_at, summary FROM provider_traces
             WHERE ($1::uuid IS NULL OR run_id = $1)
               AND started_at >= now() - make_interval(days => $2)
             ORDER BY started_at DESC, id DESC
             LIMIT $3 OFFSET $4",
        )
        .bind(run_id)
        .bind(PROVIDER_TRACE_RETENTION_DAYS)
        .bind(limit)
        .bind(offset)
        .fetch_all(&mut *tx)
        .await?;
        tx.commit().await?;

        Ok(ProviderTracePage {
            items,
            total,
            limit,
            offset,
            retention_days: PROVIDER_TRACE_RETENTION_DAYS,
            max_per_run: PROVIDER_TRACE_MAX_PER_RUN,
        })
    }

    /// Reads one trace's full detail. With `run_id`, the trace must belong to that run.
    pub async fn get_provider_trace(
        &self,
        run_id: Option<RunId>,
        trace_id: TraceId,
    ) -> StoreResult<ProviderTraceDetail> {
        sqlx::query_as(
            "SELECT id, run_id, started_at, detail FROM provider_traces
             WHERE id = $1 AND ($2::uuid IS NULL OR run_id = $2)
               AND started_at >= now() - make_interval(days => $3)",
        )
        .bind(trace_id)
        .bind(run_id)
        .bind(PROVIDER_TRACE_RETENTION_DAYS)
        .fetch_optional(&self.pool)
        .await?
        .ok_or(StoreError::NotFound)
    }

    /// Clears the traces of one run, or every trace when `run_id` is `None`. Returns rows removed.
    pub async fn clear_provider_traces(&self, run_id: Option<RunId>) -> StoreResult<u64> {
        let mut tx = self.pool.begin().await?;
        lock_provider_traces(&mut tx).await?;
        ensure_trace_run_exists_tx(&mut tx, run_id).await?;
        let cleared =
            sqlx::query("DELETE FROM provider_traces WHERE $1::uuid IS NULL OR run_id = $1")
                .bind(run_id)
                .execute(&mut *tx)
                .await?;
        tx.commit().await?;
        Ok(cleared.rows_affected())
    }
}

async fn lock_provider_traces(tx: &mut Transaction<'_, Postgres>) -> StoreResult<()> {
    sqlx::query("SELECT pg_advisory_xact_lock($1)")
        .bind(PROVIDER_TRACE_LOCK)
        .execute(&mut **tx)
        .await?;
    Ok(())
}

async fn ensure_trace_run_exists_tx(
    tx: &mut Transaction<'_, Postgres>,
    run_id: Option<RunId>,
) -> StoreResult<()> {
    let Some(run_id) = run_id else {
        return Ok(());
    };
    let exists: bool = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM runs WHERE id = $1)")
        .bind(run_id)
        .fetch_one(&mut **tx)
        .await?;
    if exists {
        Ok(())
    } else {
        Err(StoreError::NotFound)
    }
}
