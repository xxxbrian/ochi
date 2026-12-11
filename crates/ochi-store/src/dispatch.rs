//! Dispatcher reads shared by the engine orchestrator: the queued-thread sweep,
//! attempt-fenced run execution metadata, the pending Bot group waiter, and the
//! revision target projection replaced by an edit or retry.

use ochi_protocol::domain::ArtifactDto;
use ochi_protocol::ids::{AssistantId, MessageId, RunId, ThreadId};
use serde_json::Value;
use sqlx::FromRow;

use crate::{Store, StoreError, StoreResult};

/// Execution metadata of one claimed run, fenced by its `attempt` token.
#[derive(Debug, Clone, FromRow)]
pub struct RunExecMetadata {
    /// Assistant that owns the run, when the run is not a human turn.
    pub assistant_id: Option<AssistantId>,
    /// Peer hop count already consumed by this run.
    pub hops: i32,
    /// IANA timezone recorded when the run was enqueued.
    pub timezone: String,
    /// Whether cancellation was requested while the run was still executing.
    pub cancelling: bool,
}

/// Visible user message that a revision (`edit_message_id` / `retry_run_id`) replaces.
#[derive(Debug, Clone)]
pub struct RevisionTarget {
    pub content: String,
    pub attachments: Vec<ArtifactDto>,
}

impl Store {
    /// Thread IDs holding at least one queued run, at most `limit` of them.
    pub async fn queued_thread_ids(&self, limit: i64) -> StoreResult<Vec<ThreadId>> {
        Ok(sqlx::query_scalar(
            "SELECT DISTINCT thread_id
             FROM runs
             WHERE status = 'queued'::run_status
             LIMIT $1",
        )
        .bind(limit.clamp(1, 256))
        .fetch_all(&self.pool)
        .await?)
    }

    /// Execution metadata for `run_id` while it is still on `attempt`; `None` once
    /// the attempt was superseded or the run no longer exists.
    pub async fn run_exec_metadata(
        &self,
        run_id: RunId,
        attempt: i64,
    ) -> StoreResult<Option<RunExecMetadata>> {
        Ok(sqlx::query_as::<_, RunExecMetadata>(
            "SELECT assistant_id, hops, timezone, status = 'cancelling' AS cancelling
             FROM runs WHERE id = $1 AND attempt = $2",
        )
        .bind(run_id)
        .bind(attempt)
        .fetch_optional(&self.pool)
        .await?)
    }

    /// Current attempt fencing token of `run_id`, if the run exists.
    pub async fn run_attempt(&self, run_id: RunId) -> StoreResult<Option<i64>> {
        Ok(sqlx::query_scalar("SELECT attempt FROM runs WHERE id = $1")
            .bind(run_id)
            .fetch_optional(&self.pool)
            .await?)
    }

    /// Assistant currently waiting for human input in the Bot group thread, newest first.
    pub async fn pending_group_waiter(
        &self,
        group_thread_id: ThreadId,
    ) -> StoreResult<Option<AssistantId>> {
        let waiter: Option<Option<AssistantId>> = sqlx::query_scalar(
            "SELECT assistant_id FROM runs
             WHERE thread_id = $1 AND status = 'waiting_user'::run_status
               AND assistant_id IS NOT NULL
             ORDER BY updated_at DESC, id DESC
             LIMIT 1",
        )
        .bind(group_thread_id)
        .fetch_optional(&self.pool)
        .await?;
        Ok(waiter.flatten())
    }

    /// Loads the visible user message addressed by an edit or retry, or [`StoreError::NotFound`]
    /// when neither selector matches a live message in `thread_id`.
    pub async fn revision_target(
        &self,
        thread_id: ThreadId,
        edit_message_id: Option<MessageId>,
        retry_run_id: Option<RunId>,
    ) -> StoreResult<RevisionTarget> {
        let row: Option<(String, Value)> = sqlx::query_as(
            "SELECT content, attachments FROM messages
             WHERE thread_id = $1 AND role = 'user'::message_role AND NOT archived
               AND (id = $2 OR run_id = $3)",
        )
        .bind(thread_id)
        .bind(edit_message_id)
        .bind(retry_run_id)
        .fetch_optional(&self.pool)
        .await?;
        let (content, attachments) = row.ok_or(StoreError::NotFound)?;
        Ok(RevisionTarget {
            content,
            attachments: serde_json::from_value(attachments)?,
        })
    }
}
