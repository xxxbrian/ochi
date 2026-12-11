//! PostgreSQL persistence layer for Ochi.
//!
//! Owns connection pooling (`sqlx`), schema bootstrap, schema SHA-256 identity,
//! startup crash recovery, and clean repository methods over the redesigned
//! PostgreSQL schema.

pub mod artifacts;
pub mod assistants;
pub mod bots_collab;
pub mod dispatch;
pub mod error;
pub mod jobs_and_telemetry;
pub mod memories;
pub mod messages;
pub mod plugins;
pub mod projects;
pub mod providers;
mod queued_inputs;
pub mod routines;
pub mod runs;
pub mod settings;
pub mod threads;
pub mod users;

pub use error::{StoreError, StoreResult};

use ochi_protocol::i18n::{ErrorCode, Locale};
use sha2::{Digest, Sha256};
use sqlx::PgPool;
use sqlx::postgres::PgPoolOptions;
use tracing::info;

/// Embedded canonical PostgreSQL schema for fresh installations.
pub const SCHEMA_SQL: &str = include_str!("../schema.sql");

/// Summary of actions performed by [`Store::recover_startup`].
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct RecoveryReport {
    pub interrupted_runs: u64,
    pub requeued_inputs: u64,
    pub finalized_cancelling_runs: u64,
    pub expired_background_leases: u64,
}

/// Primary PostgreSQL store handle (cheaply cloneable `Arc`-backed pool).
#[derive(Debug, Clone)]
pub struct Store {
    pool: PgPool,
}

impl Store {
    /// Returns the hex-encoded SHA-256 identity of the embedded [`SCHEMA_SQL`].
    pub fn schema_sha256() -> String {
        let mut hasher = Sha256::new();
        hasher.update(SCHEMA_SQL.as_bytes());
        hex::encode(hasher.finalize())
    }

    /// Connects to PostgreSQL, bootstraps the schema if uninitialized, and runs
    /// startup crash recovery in one atomic transaction.
    pub async fn connect(database_url: &str, max_connections: u32) -> StoreResult<Self> {
        let pool = PgPoolOptions::new()
            .max_connections(max_connections.max(2))
            .connect(database_url)
            .await?;

        let store = Self { pool };
        store.bootstrap_schema().await?;
        let report = store.recover_startup().await?;
        info!(
            schema_sha256 = %Self::schema_sha256(),
            interrupted = report.interrupted_runs,
            requeued = report.requeued_inputs,
            finalized_cancelling = report.finalized_cancelling_runs,
            expired_leases = report.expired_background_leases,
            "ochi-store initialized"
        );
        Ok(store)
    }

    /// Wraps an already-configured [`PgPool`] without running bootstrap/recovery.
    pub const fn from_pool(pool: PgPool) -> Self {
        Self { pool }
    }

    /// Returns a reference to the underlying [`PgPool`].
    pub const fn pool(&self) -> &PgPool {
        &self.pool
    }

    /// Checks that the database answers.
    pub async fn ping(&self) -> StoreResult<()> {
        sqlx::query("SELECT 1").execute(&self.pool).await?;
        Ok(())
    }

    /// Closes the connection pool gracefully.
    pub async fn close(&self) {
        self.pool.close().await;
    }

    /// Installs [`SCHEMA_SQL`] if the `threads` table does not yet exist in the current schema.
    ///
    /// Existing installations are migrated explicitly rather than replaying historical diffs.
    pub async fn bootstrap_schema(&self) -> StoreResult<()> {
        let mut tx = self.pool.begin().await?;
        let initialized: bool = sqlx::query_scalar(
            "SELECT to_regclass(format('%I.threads', current_schema())) IS NOT NULL",
        )
        .fetch_one(&mut *tx)
        .await?;

        if !initialized {
            sqlx::raw_sql(SCHEMA_SQL).execute(&mut *tx).await?;
        }
        tx.commit().await?;
        Ok(())
    }

    /// Reconciles in-flight work left behind by an unclean process restart:
    /// 1. Unstarted runs that still have a pending `run_inputs` record are safely requeued.
    /// 2. Ordinary started runs (`base_seq IS NULL`) without pending inputs are marked
    ///    `interrupted` and release their thread slot.
    /// 3. Durable Bot runs (`base_seq IS NOT NULL`) that were mid-`cancelling` finalize
    ///    as `cancelled`; Bot `waiting_user` runs stay answerable across restarts.
    /// 4. Expired or stale `background_jobs` leases return to `queued`.
    pub async fn recover_startup(&self) -> StoreResult<RecoveryReport> {
        let mut tx = self.pool.begin().await?;
        let interrupted_text = ErrorCode::RunInterrupted.template(Locale::En);

        // 1. Requeue claimed-but-unadmitted inputs (their `run_inputs` row is only deleted
        //    once the canonical user turn is committed).
        let requeued = sqlx::query(
            "UPDATE runs
             SET status = 'queued'::run_status,
                 holds_thread = NOT background,
                 resource = '',
                 error_code = '',
                 error_message = NULL,
                 seq = seq + 1,
                 updated_at = now()
             WHERE (status IN ('running', 'waiting_resource')
                    OR (base_seq IS NULL AND status IN ('cancelling', 'waiting_user', 'interrupted')))
               AND EXISTS (SELECT 1 FROM run_inputs q WHERE q.run_id = runs.id)",
        )
        .execute(&mut *tx)
        .await?
        .rows_affected();

        // 2. Interrupt non-durable started runs that no longer have a pending input.
        let interrupted = sqlx::query(
            "WITH stopped AS (
                 UPDATE runs
                 SET status = 'interrupted'::run_status,
                     holds_thread = false,
                     waiting_prompt = NULL,
                     resource = '',
                     error_code = $1,
                     error_message = $2,
                     seq = seq + 1,
                     updated_at = now()
                 WHERE base_seq IS NULL
                   AND status IN ('running', 'cancelling', 'waiting_user', 'waiting_resource')
                   AND NOT EXISTS (SELECT 1 FROM run_inputs q WHERE q.run_id = runs.id)
                 RETURNING thread_id
             )
             UPDATE threads SET updated_at = now()
             WHERE id IN (SELECT DISTINCT thread_id FROM stopped)",
        )
        .bind(ErrorCode::RunInterrupted)
        .bind(interrupted_text)
        .execute(&mut *tx)
        .await?
        .rows_affected();

        // 3. Finalize durable runs that were already cancelling before shutdown.
        let finalized_cancelling = sqlx::query(
            "WITH cancelled AS (
                 UPDATE runs
                 SET status = 'cancelled'::run_status,
                     holds_thread = false,
                     waiting_prompt = NULL,
                     resource = '',
                     seq = seq + 1,
                     updated_at = now()
                 WHERE base_seq IS NOT NULL
                   AND status = 'cancelling'::run_status
                 RETURNING thread_id
             )
             UPDATE threads SET updated_at = now()
             WHERE id IN (SELECT DISTINCT thread_id FROM cancelled)",
        )
        .execute(&mut *tx)
        .await?
        .rows_affected();

        // 4. Release any leased background jobs whose owner process is gone.
        let expired_leases = sqlx::query(
            "UPDATE background_jobs
             SET status = 'queued'::background_job_status,
                 lease_until = NULL,
                 lease_token = NULL,
                 updated_at = now()
             WHERE status = 'leased'::background_job_status",
        )
        .execute(&mut *tx)
        .await?
        .rows_affected();

        tx.commit().await?;

        Ok(RecoveryReport {
            interrupted_runs: interrupted,
            requeued_inputs: requeued,
            finalized_cancelling_runs: finalized_cancelling,
            expired_background_leases: expired_leases,
        })
    }
}
