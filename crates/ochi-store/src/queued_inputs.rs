//! Pending input reads and mutations, serialized against run claims.

use ochi_protocol::api::QueuedRunItemDto;
use ochi_protocol::i18n::ErrorCode;
use ochi_protocol::ids::{ArtifactId, RunId, ThreadId, UserId};
use sqlx::types::Json;
use sqlx::{Postgres, Transaction};

use crate::{Store, StoreError, StoreResult};

const SELECT_QUEUED: &str = "
    SELECT q.run_id, q.thread_id, q.message, q.model_id, q.effort,
           q.attachment_ids, COALESCE(m.attachments, '[]'::jsonb) AS attachments, q.created_at
    FROM run_inputs q
    JOIN runs r ON r.id = q.run_id
    LEFT JOIN LATERAL (
        SELECT attachments FROM messages
        WHERE run_id = r.id AND role = 'user' AND NOT archived
        LIMIT 1
    ) m ON true
    WHERE q.thread_id = $1 AND q.user_id = $2 AND r.status = 'queued'";

impl Store {
    pub async fn list_queued_inputs(
        &self,
        user: UserId,
        thread: ThreadId,
    ) -> StoreResult<Vec<QueuedRunItemDto>> {
        self.get_thread(user, thread).await?;
        let query = format!(
            "{SELECT_QUEUED} ORDER BY r.queue_priority DESC,
             (r.origin IN ('human', 'handoff', 'group')) DESC, r.created_at, r.id"
        );
        let rows = sqlx::query_as::<_, QueuedRunItemDto>(&query)
            .bind(thread)
            .bind(user)
            .fetch_all(&self.pool)
            .await?;
        Ok(rows)
    }

    pub async fn get_queued_input(
        &self,
        user: UserId,
        thread: ThreadId,
        run: RunId,
    ) -> StoreResult<QueuedRunItemDto> {
        let query = format!("{SELECT_QUEUED} AND q.run_id = $3");
        sqlx::query_as::<_, QueuedRunItemDto>(&query)
            .bind(thread)
            .bind(user)
            .bind(run)
            .fetch_optional(&self.pool)
            .await?
            .ok_or(StoreError::NotFound)
    }

    pub async fn patch_queued_input(
        &self,
        user: UserId,
        thread: ThreadId,
        run: RunId,
        message: &str,
        attachment_ids: Option<&[ArtifactId]>,
    ) -> StoreResult<QueuedRunItemDto> {
        let attachments = if let Some(ids) = attachment_ids {
            Some(
                self.get_artifacts(user, ids)
                    .await?
                    .into_iter()
                    .map(|row| row.artifact)
                    .collect::<Vec<_>>(),
            )
        } else {
            None
        };
        let message = message.trim();
        let mut tx = self.pool.begin().await?;
        lock_queued_run(&mut tx, user, thread, run).await?;
        let updated = sqlx::query(
            "UPDATE run_inputs SET message = $2, attachment_ids = COALESCE($3, attachment_ids)
             WHERE run_id = $1",
        )
        .bind(run)
        .bind(message)
        .bind(attachment_ids.map(Json))
        .execute(&mut *tx)
        .await?;
        if updated.rows_affected() == 0 {
            return Err(StoreError::NotFound);
        }
        sqlx::query(
            "UPDATE messages SET content = $2, attachments = COALESCE($3, attachments)
             WHERE run_id = $1 AND role = 'user' AND NOT archived",
        )
        .bind(run)
        .bind(message)
        .bind(attachments.map(Json))
        .execute(&mut *tx)
        .await?;

        let query = format!("{SELECT_QUEUED} AND q.run_id = $3");
        let dto = sqlx::query_as::<_, QueuedRunItemDto>(&query)
            .bind(thread)
            .bind(user)
            .bind(run)
            .fetch_one(&mut *tx)
            .await?;
        if dto.message.is_empty() && dto.attachment_ids.is_empty() {
            return Err(StoreError::InvalidInput(ErrorCode::MessageRequired));
        }
        sqlx::query("UPDATE runs SET seq = seq + 1, updated_at = clock_timestamp() WHERE id = $1")
            .bind(run)
            .execute(&mut *tx)
            .await?;
        touch_history(&mut tx, thread).await?;
        tx.commit().await?;
        self.thread_changed(thread);
        Ok(dto)
    }

    pub async fn delete_queued_input(
        &self,
        user: UserId,
        thread: ThreadId,
        run: RunId,
    ) -> StoreResult<()> {
        let mut tx = self.pool.begin().await?;
        lock_queued_run(&mut tx, user, thread, run).await?;
        sqlx::query("DELETE FROM messages WHERE run_id = $1 AND role = 'user' AND NOT archived")
            .bind(run)
            .execute(&mut *tx)
            .await?;
        sqlx::query("DELETE FROM runs WHERE id = $1")
            .bind(run)
            .execute(&mut *tx)
            .await?;
        touch_history(&mut tx, thread).await?;
        tx.commit().await?;
        self.thread_changed(thread);
        Ok(())
    }
}

async fn lock_queued_run(
    tx: &mut Transaction<'_, Postgres>,
    user: UserId,
    thread: ThreadId,
    run: RunId,
) -> StoreResult<()> {
    let queued: bool = sqlx::query_scalar(
        "SELECT r.status = 'queued' FROM runs r JOIN threads t ON t.id = r.thread_id
         WHERE r.id = $1 AND r.thread_id = $2 AND t.user_id = $3
         FOR UPDATE OF r",
    )
    .bind(run)
    .bind(thread)
    .bind(user)
    .fetch_optional(&mut **tx)
    .await?
    .ok_or(StoreError::NotFound)?;
    if !queued {
        return Err(StoreError::Conflict(ErrorCode::QueuedInputStarted));
    }
    Ok(())
}

async fn touch_history(tx: &mut Transaction<'_, Postgres>, thread: ThreadId) -> StoreResult<()> {
    sqlx::query("UPDATE threads SET updated_at = clock_timestamp() WHERE id = $1")
        .bind(thread)
        .execute(&mut **tx)
        .await?;
    Ok(())
}
