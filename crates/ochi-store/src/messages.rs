//! Visible chat projections (`messages`) and canonical provider/tool history
//! (`canonical_messages`), strictly separated at the storage boundary.

use chrono::{DateTime, Utc};
use ochi_protocol::api::MessageDto;
use ochi_protocol::domain::{ArtifactDto, ItemBody, MessageRole, RunItem, RunOrigin, ThreadKind};
use ochi_protocol::i18n::ErrorCode;
use ochi_protocol::ids::{
    AssistantId, MessageId, ModelId, ProviderId, RoundId, RunId, ThreadId, UserId,
};
use ochi_protocol::sql::RunOriginKind;
use serde_json::Value;
use sqlx::postgres::PgRow;
use sqlx::types::Json;
use sqlx::{FromRow, Postgres, Row, Transaction};
use uuid::Uuid;

use crate::Store;
use crate::error::{StoreError, StoreResult};

/// Visible messages joined with the run that produced them.
const MESSAGE_PAGE_COLUMNS: &str = "
    m.id, m.thread_id, m.run_id,
    CASE WHEN m.role = 'assistant' THEN COALESCE(m.sender_assistant_id, r.assistant_id)
         ELSE m.sender_assistant_id END AS sender_assistant_id,
    m.role, m.content, m.model_id, NULLIF(m.model_name, '') AS model_name,
    NULLIF(m.effort, '') AS effort, m.attachments, m.created_at,
    r.status AS run_status,
    (EXTRACT(EPOCH FROM (r.updated_at - r.created_at)) * 1000)::bigint AS run_duration_ms,
    r.origin, r.origin_id, r.origin_name, r.sender_id,
    NULLIF(r.error_code, '') AS run_error_code,
    r.error_message AS run_error_message,
    r.items AS run_items,
    r.bot_suggestion,
    COALESCE(r.decisions, '[]'::jsonb) AS decisions
";

/// Canonical provider/tool transcript entry stored in `canonical_messages`.
#[derive(Debug, Clone, FromRow)]
pub struct CanonicalMessage {
    pub seq: i64,
    pub thread_id: ThreadId,
    pub run_id: Option<RunId>,
    pub round_id: RoundId,
    pub provider_id: Option<ProviderId>,
    pub model_id: Option<ModelId>,
    pub payload: Value,
    pub staged: bool,
    pub published_seq: Option<i64>,
    pub archived: bool,
    pub created_at: DateTime<Utc>,
}

/// Parameters for inserting a visible chat message.
#[derive(Debug, Clone)]
pub struct NewMessage<'a> {
    pub thread_id: ThreadId,
    pub run_id: Option<RunId>,
    pub sender_assistant_id: Option<AssistantId>,
    pub role: MessageRole,
    pub content: &'a str,
    pub model_id: Option<ModelId>,
    pub model_name: &'a str,
    pub effort: &'a str,
    pub attachments: &'a [ArtifactDto],
}

/// Parameters for appending a canonical provider/tool message.
#[derive(Debug, Clone)]
pub struct NewCanonicalMessage<'a> {
    pub thread_id: ThreadId,
    pub run_id: Option<RunId>,
    pub round_id: &'a str,
    pub provider_id: Option<ProviderId>,
    pub model_id: Option<ModelId>,
    pub payload: &'a Value,
    pub staged: bool,
}

impl Store {
    /// Appends a visible message inside an existing transaction and updates
    /// `threads.updated_at`.
    pub(crate) async fn append_message_tx(
        tx: &mut Transaction<'_, Postgres>,
        input: NewMessage<'_>,
    ) -> StoreResult<MessageDto> {
        let message_id = MessageId::new_v7();
        let message = sqlx::query_as(
            "INSERT INTO messages (
                 id, thread_id, run_id, sender_assistant_id, role, content,
                 model_id, model_name, effort, attachments
             ) VALUES (
                 $1, $2, $3, $4, $5::message_role, $6,
                 $7, $8, $9, $10
             )
             RETURNING id, thread_id, run_id, sender_assistant_id, role, content, model_id,
                       NULLIF(model_name, '') AS model_name, NULLIF(effort, '') AS effort,
                       attachments, created_at, NULL::run_status AS run_status,
                       NULL::text AS run_error_code, NULL::text AS run_error_message,
                       NULL::uuid AS bot_suggestion, '[]'::jsonb AS decisions",
        )
        .bind(message_id)
        .bind(input.thread_id)
        .bind(input.run_id)
        .bind(input.sender_assistant_id)
        .bind(input.role)
        .bind(input.content)
        .bind(input.model_id)
        .bind(input.model_name)
        .bind(input.effort)
        .bind(Json(input.attachments))
        .fetch_one(&mut **tx)
        .await?;

        sqlx::query("UPDATE threads SET updated_at = now() WHERE id = $1")
            .bind(input.thread_id)
            .execute(&mut **tx)
            .await?;

        Ok(message)
    }

    /// Appends a visible message to `messages` and updates `threads.updated_at`.
    pub async fn append_message(&self, input: NewMessage<'_>) -> StoreResult<MessageDto> {
        let mut tx = self.pool.begin().await?;
        let msg = Self::append_message_tx(&mut tx, input).await?;
        tx.commit().await?;
        self.thread_changed(msg.thread_id);
        Ok(msg)
    }

    /// Lists the latest `limit` visible messages in a thread in chronological
    /// (ascending) order, enriched with run metadata (status, process summary,
    /// error code, settled decisions).
    pub async fn list_messages(
        &self,
        thread_id: ThreadId,
        limit: i64,
    ) -> StoreResult<Vec<MessageDto>> {
        let clamped = limit.clamp(1, 500);
        let query = format!(
            "SELECT * FROM (
                 SELECT {MESSAGE_PAGE_COLUMNS}
                 FROM messages m
                 LEFT JOIN runs r ON r.id = m.run_id
                 WHERE m.thread_id = $1 AND NOT m.archived
                 ORDER BY m.created_at DESC, m.id DESC
                 LIMIT $2
             ) page
             ORDER BY page.created_at ASC, page.id ASC"
        );
        let rows = sqlx::query(&query)
            .bind(thread_id)
            .bind(clamped)
            .fetch_all(&self.pool)
            .await?;

        Ok(rows
            .iter()
            .map(decode_message_row)
            .collect::<sqlx::Result<_>>()?)
    }

    /// Lists up to `limit` visible messages strictly older than `before_id`, returned
    /// in chronological order (oldest first).
    pub async fn list_messages_before(
        &self,
        thread_id: ThreadId,
        before_id: MessageId,
        limit: i64,
    ) -> StoreResult<Vec<MessageDto>> {
        let clamped = limit.clamp(1, 500);
        let query = format!(
            "WITH anchor AS (
                 SELECT created_at, id
                 FROM messages
                 WHERE thread_id = $1 AND id = $2 AND NOT archived
             )
             SELECT * FROM (
                 SELECT {MESSAGE_PAGE_COLUMNS}
                 FROM messages m
                 JOIN anchor a ON (m.created_at, m.id) < (a.created_at, a.id)
                 LEFT JOIN runs r ON r.id = m.run_id
                 WHERE m.thread_id = $1 AND NOT m.archived
                 ORDER BY m.created_at DESC, m.id DESC
                 LIMIT $3
             ) page
             ORDER BY page.created_at ASC, page.id ASC"
        );
        let rows = sqlx::query(&query)
            .bind(thread_id)
            .bind(before_id)
            .bind(clamped)
            .fetch_all(&self.pool)
            .await?;

        Ok(rows
            .iter()
            .map(decode_message_row)
            .collect::<sqlx::Result<_>>()?)
    }

    /// Appends a canonical provider/tool record to `canonical_messages`.
    pub async fn append_canonical_message(
        &self,
        input: NewCanonicalMessage<'_>,
    ) -> StoreResult<CanonicalMessage> {
        self.append_canonical_at(input, None).await
    }

    pub async fn append_canonical_at(
        &self,
        input: NewCanonicalMessage<'_>,
        attempt: Option<i64>,
    ) -> StoreResult<CanonicalMessage> {
        sqlx::query_as(
            "INSERT INTO canonical_messages (
                 thread_id, run_id, round_id, provider_id, model_id, payload, staged
             ) SELECT $1, $2, $3, $4, $5, $6, $7
               WHERE $8::bigint IS NULL OR EXISTS (
                   SELECT FROM runs WHERE id = $2 AND thread_id = $1 AND attempt = $8
                       AND status IN ('running','cancelling') FOR UPDATE)
             RETURNING seq, thread_id, run_id, round_id, provider_id, model_id,
                       payload, staged, published_seq, archived, created_at",
        )
        .bind(input.thread_id)
        .bind(input.run_id)
        .bind(input.round_id)
        .bind(input.provider_id)
        .bind(input.model_id)
        .bind(input.payload)
        .bind(input.staged)
        .bind(attempt)
        .fetch_optional(&self.pool)
        .await?
        .ok_or(StoreError::Conflict(ErrorCode::Conflict))
    }

    /// Atomically commits a run's initial canonical user turn, consumes its pending
    /// `run_inputs` row (so startup recovery knows the turn was admitted and must never
    /// replay it), and—for durable Bot runs (`staged == true`)—records `runs.base_seq`
    /// so parked Bot waits survive process restarts.
    pub async fn admit_canonical_user_turn(
        &self,
        input: NewCanonicalMessage<'_>,
        run_id: RunId,
        durable_bot: bool,
    ) -> StoreResult<CanonicalMessage> {
        let mut tx = self.pool.begin().await?;

        Self::mark_admitted_tx(&mut tx, input.thread_id, run_id, durable_bot).await?;

        let message = sqlx::query_as(
            "INSERT INTO canonical_messages (
                 thread_id, run_id, round_id, provider_id, model_id, payload, staged
             ) VALUES ($1, $2, $3, $4, $5, $6, $7)
             RETURNING seq, thread_id, run_id, round_id, provider_id, model_id,
                       payload, staged, published_seq, archived, created_at",
        )
        .bind(input.thread_id)
        .bind(input.run_id)
        .bind(input.round_id)
        .bind(input.provider_id)
        .bind(input.model_id)
        .bind(input.payload)
        .bind(input.staged)
        .fetch_one(&mut *tx)
        .await?;

        tx.commit().await?;
        Ok(message)
    }

    /// Consumes a run's pending `run_inputs` row and (for durable Bot runs) populates
    /// `runs.base_seq` when a run starts without a non-empty user message to append.
    pub async fn mark_run_admitted(
        &self,
        thread_id: ThreadId,
        run_id: RunId,
        durable_bot: bool,
    ) -> StoreResult<()> {
        let mut tx = self.pool.begin().await?;
        Self::mark_admitted_tx(&mut tx, thread_id, run_id, durable_bot).await?;
        tx.commit().await?;
        Ok(())
    }

    async fn mark_admitted_tx(
        tx: &mut Transaction<'_, Postgres>,
        thread_id: ThreadId,
        run_id: RunId,
        durable_bot: bool,
    ) -> StoreResult<()> {
        if durable_bot {
            sqlx::query(
                "UPDATE runs
                 SET base_seq = COALESCE(
                     base_seq,
                     (SELECT COALESCE(MAX(COALESCE(published_seq, seq)), 0)
                      FROM canonical_messages
                      WHERE thread_id = $2 AND NOT staged AND NOT archived)
                 )
                 WHERE id = $1 AND thread_id = $2",
            )
            .bind(run_id)
            .bind(thread_id)
            .execute(&mut **tx)
            .await?;
        }
        sqlx::query("DELETE FROM run_inputs WHERE run_id = $1")
            .bind(run_id)
            .execute(&mut **tx)
            .await?;
        Ok(())
    }

    pub async fn run_history(
        &self,
        thread_id: ThreadId,
        run_id: RunId,
        private_only: bool,
    ) -> StoreResult<Vec<CanonicalMessage>> {
        Ok(sqlx::query_as(
            "SELECT m.seq, m.thread_id, m.run_id, m.round_id, m.provider_id, m.model_id,
                    m.payload, m.staged, m.published_seq, m.archived, m.created_at
             FROM canonical_messages m JOIN runs r ON r.thread_id = m.thread_id
             WHERE r.id = $1 AND m.thread_id = $2 AND NOT m.archived
               AND ((m.staged AND m.run_id = r.id)
                 OR (NOT $3 AND NOT m.staged
                     AND (r.base_seq IS NULL OR COALESCE(m.published_seq, m.seq) <= r.base_seq)))
             ORDER BY m.staged, COALESCE(m.published_seq, m.seq), m.seq",
        )
        .bind(run_id)
        .bind(thread_id)
        .bind(private_only)
        .fetch_all(&self.pool)
        .await?)
    }

    /// Publication sequence of the thread's committed canonical history; `0` when empty.
    pub async fn latest_committed_canonical_seq(&self, thread_id: ThreadId) -> StoreResult<i64> {
        Ok(sqlx::query_scalar(
            "SELECT COALESCE(MAX(COALESCE(published_seq, seq)), 0)
             FROM canonical_messages
             WHERE thread_id = $1 AND NOT staged AND NOT archived",
        )
        .bind(thread_id)
        .fetch_one(&self.pool)
        .await?)
    }

    /// Reads the committed (non-staged, non-archived) canonical transcript for a thread
    /// in publication order (`COALESCE(published_seq, seq)`).
    pub async fn list_canonical_messages(
        &self,
        thread_id: ThreadId,
        after_seq: Option<i64>,
    ) -> StoreResult<Vec<CanonicalMessage>> {
        Ok(sqlx::query_as(
            "SELECT seq, thread_id, run_id, round_id, provider_id, model_id,
                    payload, staged, published_seq, archived, created_at
             FROM canonical_messages
             WHERE thread_id = $1 AND NOT staged AND NOT archived
               AND ($2::bigint IS NULL OR COALESCE(published_seq, seq) > $2)
             ORDER BY COALESCE(published_seq, seq) ASC, seq ASC",
        )
        .bind(thread_id)
        .bind(after_seq)
        .fetch_all(&self.pool)
        .await?)
    }

    /// Atomically publishes a durable run's staged canonical segment in commit order.
    ///
    /// Allocates each row's `published_seq` from the `canonical_messages.seq` identity
    /// sequence itself, so published positions are strictly monotonic and can never collide
    /// with the `seq` assigned to turns appended later.
    pub async fn publish_staged_canonical_segment(
        &self,
        thread_id: ThreadId,
        run_id: RunId,
    ) -> StoreResult<u64> {
        let mut tx = self.pool.begin().await?;
        let count = Self::publish_staged_tx(&mut tx, thread_id, run_id).await?;
        tx.commit().await?;
        Ok(count)
    }

    pub(crate) async fn publish_staged_tx(
        tx: &mut Transaction<'_, Postgres>,
        thread_id: ThreadId,
        run_id: RunId,
    ) -> StoreResult<u64> {
        let result = sqlx::query(
            "WITH ordered AS (
                 SELECT seq
                 FROM canonical_messages
                 WHERE thread_id = $1 AND run_id = $2 AND staged AND NOT archived
                 ORDER BY seq ASC
                 FOR UPDATE
             ),
             allocated AS (
                 SELECT seq,
                        nextval(pg_get_serial_sequence('canonical_messages', 'seq')) AS next_pub_seq
                 FROM ordered
             )
             UPDATE canonical_messages cm
             SET staged = false,
                 published_seq = a.next_pub_seq
             FROM allocated a
             WHERE cm.seq = a.seq",
        )
        .bind(thread_id)
        .bind(run_id)
        .execute(&mut **tx)
        .await?;

        Ok(result.rows_affected())
    }

    /// Archives any unpublished staged canonical rows belonging to `run_id`
    /// (used for private background Bot runs and cancelled/failed/expired runs so
    /// orphan `staged = true` rows never accumulate).
    pub async fn archive_staged_canonical_segment(
        &self,
        thread_id: ThreadId,
        run_id: RunId,
    ) -> StoreResult<u64> {
        let mut tx = self.pool.begin().await?;
        let count = Self::archive_staged_tx(&mut tx, thread_id, run_id).await?;
        tx.commit().await?;
        Ok(count)
    }

    pub(crate) async fn archive_staged_tx(
        tx: &mut Transaction<'_, Postgres>,
        thread_id: ThreadId,
        run_id: RunId,
    ) -> StoreResult<u64> {
        let result = sqlx::query(
            "UPDATE canonical_messages
             SET archived = true,
                 staged = false
             WHERE thread_id = $1 AND run_id = $2 AND staged AND NOT archived",
        )
        .bind(thread_id)
        .bind(run_id)
        .execute(&mut **tx)
        .await?;

        Ok(result.rows_affected())
    }

    /// Loads selected non-archived visible messages owned by `user_id` for handoff
    /// excerpt attribution (optionally constrained to `source_thread_id`).
    /// Preserves chronological order and rejects any missing or foreign message IDs.
    pub async fn load_handoff_source_messages(
        &self,
        user_id: UserId,
        source_thread_id: Option<ThreadId>,
        message_ids: &[MessageId],
    ) -> StoreResult<Vec<(MessageId, MessageRole, String)>> {
        if message_ids.is_empty() {
            return Ok(Vec::new());
        }
        let mut seen = std::collections::HashSet::with_capacity(message_ids.len());
        let unique_ids: Vec<MessageId> = message_ids
            .iter()
            .copied()
            .filter(|id| seen.insert(*id))
            .collect();

        let rows = sqlx::query_as(
            "SELECT m.id, m.role, m.content
             FROM messages m
             JOIN threads t ON t.id = m.thread_id
             WHERE t.user_id = $1
               AND ($2::uuid IS NULL OR m.thread_id = $2)
               AND m.id = ANY($3)
               AND NOT m.archived
             ORDER BY m.created_at ASC, m.id ASC",
        )
        .bind(user_id)
        .bind(source_thread_id)
        .bind(&unique_ids)
        .fetch_all(&self.pool)
        .await?;

        if rows.len() != unique_ids.len() {
            return Err(StoreError::NotFound);
        }

        Ok(rows)
    }

    /// Inside an existing transaction, validates an `edit_message_id` or `retry_run_id`
    /// revision target on a direct thread and archives the superseded tail of `messages`,
    /// `canonical_messages`, and `runs` before enqueuing the replacement turn.
    pub(crate) async fn archive_revision_tail_tx(
        tx: &mut Transaction<'_, Postgres>,
        thread_id: ThreadId,
        edit_message_id: Option<MessageId>,
        retry_run_id: Option<RunId>,
    ) -> StoreResult<()> {
        if edit_message_id.is_some() && retry_run_id.is_some() {
            return Err(StoreError::InvalidInput(ErrorCode::EditRetryConflict));
        }
        if edit_message_id.is_none() && retry_run_id.is_none() {
            return Ok(());
        }

        // Lock the thread row so concurrent submissions / edits serialize cleanly.
        let thread_kind: Option<ThreadKind> =
            sqlx::query_scalar("SELECT kind FROM threads WHERE id = $1 FOR UPDATE")
                .bind(thread_id)
                .fetch_optional(&mut **tx)
                .await?;
        let Some(kind) = thread_kind else {
            return Err(StoreError::NotFound);
        };
        if kind != ThreadKind::Direct {
            return Err(StoreError::InvalidInput(ErrorCode::BadRequest));
        }

        // Refuse while the thread has any active/queued/waiting foreground or background run.
        let has_active: bool = sqlx::query_scalar(
            "SELECT EXISTS(
                 SELECT 1 FROM runs
                 WHERE thread_id = $1
                   AND NOT archived
                   AND status IN (
                       'queued'::run_status,
                       'running'::run_status,
                       'waiting_user'::run_status,
                       'waiting_resource'::run_status,
                       'cancelling'::run_status
                   )
             )",
        )
        .bind(thread_id)
        .fetch_one(&mut **tx)
        .await?;
        if has_active {
            return Err(StoreError::Conflict(ErrorCode::StopBeforeEdit));
        }

        // Locate the anchor user message `(created_at, id)` and optional `run_id`
        // from which the tail will be archived.
        // `anchor_id` is a cursor position, not always a message: a run without visible
        // messages is anchored by its own ID.
        let (anchor_created_at, anchor_id, anchor_run_id): (DateTime<Utc>, Uuid, Option<RunId>) =
            match (edit_message_id, retry_run_id) {
                (Some(msg_id), None) => {
                    let (id, role, run_id, created_at) =
                        sqlx::query_as::<_, (Uuid, MessageRole, Option<RunId>, DateTime<Utc>)>(
                            "SELECT id, role, run_id, created_at
                             FROM messages
                             WHERE thread_id = $1 AND id = $2 AND NOT archived",
                        )
                        .bind(thread_id)
                        .bind(msg_id)
                        .fetch_optional(&mut **tx)
                        .await?
                        .ok_or(StoreError::NotFound)?;

                    if role != MessageRole::User {
                        return Err(StoreError::InvalidInput(ErrorCode::BadRequest));
                    }
                    (created_at, id, run_id)
                }
                (None, Some(target_run_id)) => {
                    // Verify target run belongs to this thread and is not archived.
                    let run_exists: bool = sqlx::query_scalar(
                        "SELECT EXISTS(
                             SELECT 1 FROM runs
                             WHERE id = $1 AND thread_id = $2 AND NOT archived
                         )",
                    )
                    .bind(target_run_id)
                    .bind(thread_id)
                    .fetch_one(&mut **tx)
                    .await?;
                    if !run_exists {
                        return Err(StoreError::NotFound);
                    }

                    // Prefer the earliest visible message linked to `target_run_id` (usually the
                    // triggering user message); fall back to the assistant message if the user
                    // message was not linked.
                    let linked = sqlx::query_as::<_, (Uuid, DateTime<Utc>, Option<RunId>)>(
                        "SELECT id, created_at, run_id
                         FROM messages
                         WHERE thread_id = $1 AND run_id = $2 AND NOT archived
                         ORDER BY created_at ASC, id ASC
                         LIMIT 1",
                    )
                    .bind(thread_id)
                    .bind(target_run_id)
                    .fetch_optional(&mut **tx)
                    .await?;

                    if let Some((id, created_at, run_id)) = linked {
                        (created_at, id, run_id.or(Some(target_run_id)))
                    } else {
                        // Run has no visible messages yet (e.g., failed before assistant message and
                        // unlinked user message): archive the run & its canonical rows directly.
                        let run_created_at: DateTime<Utc> =
                            sqlx::query_scalar("SELECT created_at FROM runs WHERE id = $1")
                                .bind(target_run_id)
                                .fetch_one(&mut **tx)
                                .await?;
                        (run_created_at, target_run_id.as_uuid(), Some(target_run_id))
                    }
                }
                _ => return Ok(()),
            };

        // Collect all run_ids referenced by the tail messages (plus anchor_run_id if present).
        let tail_run_ids: Vec<RunId> = sqlx::query_scalar(
            "SELECT DISTINCT run_id
             FROM messages
             WHERE thread_id = $1
               AND NOT archived
               AND (created_at, id) >= ($2, $3)
               AND run_id IS NOT NULL",
        )
        .bind(thread_id)
        .bind(anchor_created_at)
        .bind(anchor_id)
        .fetch_all(&mut **tx)
        .await?;

        let mut affected_runs = tail_run_ids;
        if let Some(rid) = anchor_run_id
            && !affected_runs.contains(&rid)
        {
            affected_runs.push(rid);
        }

        // Archive visible messages from anchor onward.
        sqlx::query(
            "UPDATE messages
             SET archived = true
             WHERE thread_id = $1
               AND NOT archived
               AND ((created_at, id) >= ($2, $3) OR run_id = ANY($4))",
        )
        .bind(thread_id)
        .bind(anchor_created_at)
        .bind(anchor_id)
        .bind(&affected_runs)
        .execute(&mut **tx)
        .await?;

        // Find the earliest canonical seq belonging to any affected run and archive from there
        // onward so provider history stays strictly prefix-consistent.
        let min_canonical_seq: Option<i64> = if affected_runs.is_empty() {
            sqlx::query_scalar(
                "SELECT MIN(COALESCE(published_seq, seq))
                 FROM canonical_messages
                 WHERE thread_id = $1 AND NOT archived AND created_at >= $2",
            )
            .bind(thread_id)
            .bind(anchor_created_at)
            .fetch_one(&mut **tx)
            .await?
        } else {
            sqlx::query_scalar(
                "SELECT MIN(COALESCE(published_seq, seq))
                 FROM canonical_messages
                 WHERE thread_id = $1 AND NOT archived AND run_id = ANY($2)",
            )
            .bind(thread_id)
            .bind(&affected_runs)
            .fetch_one(&mut **tx)
            .await?
        };

        if let Some(cut_seq) = min_canonical_seq {
            sqlx::query(
                "UPDATE canonical_messages
                 SET archived = true
                 WHERE thread_id = $1
                   AND NOT archived
                   AND (COALESCE(published_seq, seq) >= $2 OR run_id = ANY($3))",
            )
            .bind(thread_id)
            .bind(cut_seq)
            .bind(&affected_runs)
            .execute(&mut **tx)
            .await?;

            // Clear stale compaction summary if compaction covered archived canonical messages.
            sqlx::query(
                "UPDATE threads
                 SET compaction_through_seq = CASE
                         WHEN compaction_through_seq IS NOT NULL AND compaction_through_seq >= $2
                         THEN NULL ELSE compaction_through_seq END,
                     compaction_summary = CASE
                         WHEN compaction_through_seq IS NOT NULL AND compaction_through_seq >= $2
                         THEN NULL ELSE compaction_summary END
                 WHERE id = $1",
            )
            .bind(thread_id)
            .bind(cut_seq)
            .execute(&mut **tx)
            .await?;
        } else if !affected_runs.is_empty() {
            sqlx::query(
                "UPDATE canonical_messages
                 SET archived = true
                 WHERE thread_id = $1 AND NOT archived AND run_id = ANY($2)",
            )
            .bind(thread_id)
            .bind(&affected_runs)
            .execute(&mut **tx)
            .await?;
        }

        // Archive superseded run rows as well.
        if !affected_runs.is_empty() {
            sqlx::query(
                "UPDATE runs
                 SET archived = true
                 WHERE thread_id = $1 AND id = ANY($2) AND NOT archived",
            )
            .bind(thread_id)
            .bind(&affected_runs)
            .execute(&mut **tx)
            .await?;
        }

        Ok(())
    }
}

fn decode_message_row(row: &PgRow) -> sqlx::Result<MessageDto> {
    let mut message = MessageDto::from_row(row)?;
    // The run columns are NULL for messages that no run produced.
    if let Some(origin) = row.try_get::<Option<RunOriginKind>, _>("origin")? {
        message.origin = Some(
            if message.role == MessageRole::User && origin == RunOriginKind::Group {
                RunOrigin::Human
            } else {
                RunOrigin::from_row(row)?
            },
        );
    }
    message.run_duration_ms = row
        .try_get::<Option<i64>, _>("run_duration_ms")?
        .and_then(|ms| u64::try_from(ms).ok());
    if let Some(Json(items)) = row.try_get::<Option<Json<Vec<RunItem>>>, _>("run_items")? {
        for item in &items {
            match &item.body {
                ItemBody::Tool { .. } => message.step_count = message.step_count.saturating_add(1),
                ItemBody::Reasoning { .. } => message.has_reasoning = true,
                ItemBody::Text { .. } => {}
            }
        }
        message.has_process = message.step_count > 0 || message.has_reasoning;
    }
    Ok(message)
}
