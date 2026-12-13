//! Threads repository (`direct`, `bot_direct`, `bot_group`) and lightweight `thread_head`.

use chrono::{DateTime, Utc};
use ochi_protocol::api::{
    BotGroupListItemDto, BotRunHeadDto, CursorPage, PatchThreadRequest, RunHeadDto, ThreadDto,
    ThreadHeadDto, ThreadListItemDto,
};
use ochi_protocol::domain::{ThreadKind, TitleSource};
use ochi_protocol::i18n::ErrorCode;
use ochi_protocol::ids::{AssistantId, ModelId, ProjectId, ThreadId, UserId};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sqlx::{Postgres, Transaction};

use crate::Store;
use crate::bots_collab::{BOT_LIST_ACTIVITY_COLUMNS, BOT_LIST_ACTIVITY_JOINS, tidy_preview};
use crate::error::{StoreError, StoreResult};

/// Input for creating a new direct thread with the account's main assistant.
#[derive(Debug, Clone, Default)]
pub struct CreateDirectThreadInput {
    pub project_id: Option<ProjectId>,
    pub model_id: Option<ModelId>,
    pub effort: String,
    pub computer_enabled: bool,
    pub memory_enabled: bool,
}

const THREAD_SELECT_COLUMNS: &str = "
    t.id,
    t.kind,
    t.assistant_id,
    t.project_id,
    t.title,
    t.title_source,
    t.model_id,
    t.effort,
    t.workspace_path,
    t.computer_enabled,
    t.memory_enabled,
    t.pinned_at,
    t.created_at,
    t.updated_at,
    (SELECT r.status
     FROM runs r
     WHERE r.thread_id = t.id AND NOT r.archived AND NOT r.background
     ORDER BY (r.status IN ('running','waiting_user','waiting_resource','cancelling')) DESC,
              r.created_at DESC, r.id DESC
     LIMIT 1) AS latest_run_status,
    (SELECT r.id
     FROM runs r
     WHERE r.thread_id = t.id AND r.holds_thread
       AND r.status IN ('running','waiting_user','waiting_resource','cancelling')
     LIMIT 1) AS active_run_id,
    (SELECT COUNT(*)
     FROM runs r
     WHERE r.thread_id = t.id AND r.status = 'queued' AND NOT r.background) AS queued_count,
    COALESCE(
        (SELECT array_agg(tm.assistant_id ORDER BY tm.joined_at, tm.assistant_id)
         FROM thread_members tm
         WHERE tm.thread_id = t.id),
        ARRAY[]::uuid[]
    ) AS member_assistant_ids
";

const THREAD_LIST_ORDER: &str =
    "(t.pinned_at IS NOT NULL) DESC, COALESCE(t.pinned_at, t.updated_at) DESC, t.id DESC";

/// Carries the original position independently of subsequent edits to the anchor thread.
#[derive(Deserialize, Serialize)]
struct ThreadListCursor {
    pinned: bool,
    at: DateTime<Utc>,
    id: ThreadId,
}

impl ThreadListCursor {
    fn decode(encoded: &str) -> StoreResult<Self> {
        hex::decode(encoded)
            .ok()
            .and_then(|json| serde_json::from_slice(&json).ok())
            .ok_or(StoreError::InvalidInput(ErrorCode::InvalidPagination))
    }
}

impl Store {
    /// Creates a new `direct` conversation thread owned by `user_id` and its `main` assistant.
    pub async fn create_direct_thread(
        &self,
        user_id: UserId,
        input: CreateDirectThreadInput,
    ) -> StoreResult<ThreadDto> {
        let mut tx = self.pool.begin().await?;
        let main_assistant_id = Self::ensure_main_assistant_tx(&mut tx, user_id).await?;

        let workspace_path: String = if let Some(pid) = input.project_id {
            sqlx::query_scalar("SELECT workspace_path FROM projects WHERE id = $1 AND user_id = $2")
                .bind(pid)
                .bind(user_id)
                .fetch_optional(&mut *tx)
                .await?
                .ok_or(StoreError::NotFound)?
        } else {
            String::new()
        };

        let thread_id = ThreadId::new_v7();
        sqlx::query(
            "INSERT INTO threads (
                 id, user_id, kind, assistant_id, project_id, model_id, effort,
                 workspace_path, computer_enabled, memory_enabled
             ) VALUES ($1, $2, 'direct'::thread_kind, $3, $4, $5, $6, $7, $8, $9)",
        )
        .bind(thread_id)
        .bind(user_id)
        .bind(main_assistant_id)
        .bind(input.project_id)
        .bind(input.model_id)
        .bind(&input.effort)
        .bind(&workspace_path)
        .bind(input.computer_enabled)
        .bind(input.memory_enabled)
        .execute(&mut *tx)
        .await?;

        let dto = fetch_thread_tx(&mut tx, user_id, thread_id).await?;
        tx.commit().await?;
        Ok(dto)
    }

    /// Creates a multi-Bot group thread (`bot_group`) with 2..=10 active Bots owned by `user_id`.
    pub async fn create_bot_group_thread(
        &self,
        user_id: UserId,
        name: &str,
        member_ids: &[AssistantId],
    ) -> StoreResult<ThreadDto> {
        if name.trim().is_empty() || !(2..=10).contains(&member_ids.len()) {
            return Err(StoreError::InvalidInput(ErrorCode::InvalidBotGroup));
        }

        let mut tx = self.pool.begin().await?;
        let valid_count: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM assistants
             WHERE user_id = $1 AND kind = 'bot'::assistant_kind
               AND archived_at IS NULL AND id = ANY($2)",
        )
        .bind(user_id)
        .bind(member_ids)
        .fetch_one(&mut *tx)
        .await?;

        if valid_count != i64::try_from(member_ids.len()).unwrap_or(-1) {
            return Err(StoreError::InvalidInput(ErrorCode::InvalidBotGroup));
        }

        let thread_id = ThreadId::new_v7();
        sqlx::query(
            "INSERT INTO threads (id, user_id, kind, title, title_source)
             VALUES ($1, $2, 'bot_group'::thread_kind, $3, 'manual'::title_source)",
        )
        .bind(thread_id)
        .bind(user_id)
        .bind(name.trim())
        .execute(&mut *tx)
        .await?;

        for member_id in member_ids {
            sqlx::query(
                "INSERT INTO thread_members (thread_id, assistant_id)
                 VALUES ($1, $2) ON CONFLICT DO NOTHING",
            )
            .bind(thread_id)
            .bind(member_id)
            .execute(&mut *tx)
            .await?;
        }

        let dto = fetch_thread_tx(&mut tx, user_id, thread_id).await?;
        tx.commit().await?;
        Ok(dto)
    }

    /// Loads one thread owned by `user_id`.
    pub async fn get_thread(&self, user_id: UserId, thread_id: ThreadId) -> StoreResult<ThreadDto> {
        let query = format!(
            "SELECT {THREAD_SELECT_COLUMNS} FROM threads t WHERE t.id = $1 AND t.user_id = $2"
        );
        let row = sqlx::query_as::<_, ThreadDto>(&query)
            .bind(thread_id)
            .bind(user_id)
            .fetch_optional(&self.pool)
            .await?
            .ok_or(StoreError::NotFound)?;
        Ok(row)
    }

    /// Lists threads of a given [`ThreadKind`] ordered by pin state then most recent activity.
    pub async fn list_threads(
        &self,
        user_id: UserId,
        kind: ThreadKind,
        limit: i64,
    ) -> StoreResult<Vec<ThreadDto>> {
        let clamped = limit.clamp(1, 200);
        let query = format!(
            "SELECT {THREAD_SELECT_COLUMNS}
             FROM threads t
             WHERE t.user_id = $1 AND t.kind = $2::thread_kind
             ORDER BY {THREAD_LIST_ORDER}
             LIMIT $3"
        );
        let rows = sqlx::query_as::<_, ThreadDto>(&query)
            .bind(user_id)
            .bind(kind)
            .bind(clamped)
            .fetch_all(&self.pool)
            .await?;

        Ok(rows)
    }

    /// Loads direct conversations for a project detail, ordered by most recent activity.
    pub async fn list_project_threads(
        &self,
        user_id: UserId,
        project_id: ProjectId,
        limit: i64,
    ) -> StoreResult<Vec<ThreadDto>> {
        let query = format!(
            "SELECT {THREAD_SELECT_COLUMNS}
             FROM threads t
             WHERE t.user_id = $1 AND t.project_id = $2 AND t.kind = 'direct'::thread_kind
             ORDER BY t.updated_at DESC, t.id DESC
             LIMIT $3"
        );
        let rows = sqlx::query_as::<_, ThreadDto>(&query)
            .bind(user_id)
            .bind(project_id)
            .bind(limit.clamp(1, 200))
            .fetch_all(&self.pool)
            .await?;

        Ok(rows)
    }

    /// Lists the user's direct history and matches titles or visible messages when searching.
    pub async fn list_direct_thread_page(
        &self,
        user_id: UserId,
        project_id: Option<ProjectId>,
        search: &str,
        cursor: Option<&str>,
        limit: i64,
    ) -> StoreResult<CursorPage<ThreadListItemDto>> {
        if search.chars().count() > 200 || cursor.is_some_and(|value| value.len() > 256) {
            return Err(StoreError::InvalidInput(ErrorCode::SearchTooLong));
        }
        if search.contains('\0') {
            return Err(StoreError::InvalidInput(ErrorCode::BadRequest));
        }
        let after = cursor
            .filter(|value| !value.is_empty())
            .map(ThreadListCursor::decode)
            .transpose()?;
        let search = search.trim();
        let escaped = search
            .replace('\\', "\\\\")
            .replace('%', "\\%")
            .replace('_', "\\_");
        let pattern = format!("%{escaped}%");
        let limit = limit.clamp(1, 200);

        let sql = format!(
            "SELECT {THREAD_SELECT_COLUMNS}, p.name AS project_name, matched.excerpt
             FROM threads t
             LEFT JOIN projects p ON p.id = t.project_id AND p.user_id = t.user_id
             LEFT JOIN LATERAL (
                 SELECT substring(m.content FROM greatest(1, position(lower($3) IN lower(m.content)) - 36)
                                  FOR greatest(180, char_length($3) + 36)) AS excerpt
                 FROM messages m
                 WHERE m.thread_id = t.id AND NOT m.archived AND $3 <> '' AND m.content ILIKE $4
                 ORDER BY m.created_at DESC, m.id DESC LIMIT 1
             ) matched ON true
             WHERE t.user_id = $1 AND t.kind = 'direct'::thread_kind
               AND ($2::uuid IS NULL OR t.project_id = $2)
               AND ($3 = '' OR t.title ILIKE $4 OR matched.excerpt IS NOT NULL)
               AND ($7::uuid IS NULL OR ((t.pinned_at IS NOT NULL), COALESCE(t.pinned_at, t.updated_at), t.id)
                                        < ($5::boolean, $6::timestamptz, $7))
             ORDER BY {THREAD_LIST_ORDER} LIMIT $8"
        );
        let rows = sqlx::query_as::<_, ThreadListItemDto>(&sql)
            .bind(user_id)
            .bind(project_id)
            .bind(search)
            .bind(pattern)
            .bind(after.as_ref().map(|cursor| cursor.pinned))
            .bind(after.as_ref().map(|cursor| cursor.at))
            .bind(after.as_ref().map(|cursor| cursor.id))
            .bind(limit + 1)
            .fetch_all(&self.pool)
            .await?;

        let mut items = rows;
        let limit = usize::try_from(limit).unwrap_or(200);
        let next_cursor = if items.len() > limit {
            items.truncate(limit);
            items
                .last()
                .map(|item| {
                    let thread = &item.thread;
                    let cursor = ThreadListCursor {
                        pinned: thread.pinned_at.is_some(),
                        at: thread.pinned_at.unwrap_or(thread.updated_at),
                        id: thread.id,
                    };
                    serde_json::to_vec(&cursor).map(hex::encode)
                })
                .transpose()?
        } else {
            None
        };
        Ok(CursorPage { items, next_cursor })
    }

    /// Lists groups with their visible conversation and run activity in one query.
    pub async fn list_bot_group_summaries(
        &self,
        user_id: UserId,
        limit: i64,
    ) -> StoreResult<Vec<BotGroupListItemDto>> {
        let query = format!(
            "SELECT {THREAD_SELECT_COLUMNS}, t.title AS name,
                    COALESCE(msg.created_at, t.created_at) AS last_activity_at,
                    {BOT_LIST_ACTIVITY_COLUMNS}
             FROM threads t {BOT_LIST_ACTIVITY_JOINS}
             WHERE t.user_id = $1 AND t.kind = 'bot_group'::thread_kind
             ORDER BY {THREAD_LIST_ORDER} LIMIT $2"
        );
        let mut groups = sqlx::query_as::<_, BotGroupListItemDto>(&query)
            .bind(user_id)
            .bind(limit.clamp(1, 200))
            .fetch_all(&self.pool)
            .await?;
        for group in &mut groups {
            tidy_preview(&mut group.activity.last_message_preview);
        }
        Ok(groups)
    }

    /// Every thread ID owned by `user_id`, used to tear down their Computers and workspaces.
    pub async fn list_thread_ids_for_user(&self, user_id: UserId) -> StoreResult<Vec<ThreadId>> {
        Ok(
            sqlx::query_scalar("SELECT id FROM threads WHERE user_id = $1")
                .bind(user_id)
                .fetch_all(&self.pool)
                .await?,
        )
    }

    /// Owner of `thread_id` without a caller-supplied ownership filter.
    pub async fn thread_owner(&self, thread_id: ThreadId) -> StoreResult<UserId> {
        sqlx::query_scalar("SELECT user_id FROM threads WHERE id = $1")
            .bind(thread_id)
            .fetch_optional(&self.pool)
            .await?
            .ok_or(StoreError::NotFound)
    }

    /// Persists the active task state of a thread owned by `user_id`, returning the new
    /// revision the caller quotes back as evidence.
    pub async fn save_task_state(
        &self,
        thread_id: ThreadId,
        user_id: UserId,
        state: &Value,
    ) -> StoreResult<i64> {
        let revision = sqlx::query_scalar(
            "UPDATE threads
             SET task_state = $3,
                 task_revision = task_revision + 1,
                 updated_at = now()
             WHERE id = $1 AND user_id = $2
             RETURNING task_revision",
        )
        .bind(thread_id)
        .bind(user_id)
        .bind(state)
        .fetch_optional(&self.pool)
        .await?
        .ok_or(StoreError::NotFound)?;
        self.thread_changed(thread_id);
        Ok(revision)
    }

    /// Active task state of `thread_id`, if the thread has one.
    pub async fn active_task_state(&self, thread_id: ThreadId) -> StoreResult<Option<Value>> {
        let state: Option<Option<Value>> =
            sqlx::query_scalar("SELECT task_state FROM threads WHERE id = $1")
                .bind(thread_id)
                .fetch_optional(&self.pool)
                .await?;
        Ok(state.flatten())
    }

    /// Names a still-untitled thread; a title the user set meanwhile wins.
    pub async fn set_automatic_title(
        &self,
        user_id: UserId,
        thread_id: ThreadId,
        title: &str,
    ) -> StoreResult<()> {
        sqlx::query(
            "UPDATE threads
             SET title = $3, title_source = 'automatic'::title_source, updated_at = now()
             WHERE id = $1 AND user_id = $2
               AND title = '' AND title_source = 'pending'::title_source",
        )
        .bind(thread_id)
        .bind(user_id)
        .bind(title)
        .execute(&self.pool)
        .await?;
        self.thread_changed(thread_id);
        Ok(())
    }

    /// Applies partial updates to a thread, rejecting client model/effort edits on Bot threads.
    pub async fn patch_thread(
        &self,
        user_id: UserId,
        thread_id: ThreadId,
        patch: &PatchThreadRequest,
    ) -> StoreResult<ThreadDto> {
        let mut tx = self.pool.begin().await?;
        let current = fetch_thread_tx(&mut tx, user_id, thread_id).await?;

        if current.kind != ThreadKind::Direct
            && (patch.model_id.is_some() || patch.effort.is_some())
        {
            return Err(StoreError::InvalidInput(ErrorCode::BotModelManaged));
        }

        let new_title = patch.title.as_deref().unwrap_or(&current.title);
        let title_source = if patch.title.is_some() {
            TitleSource::Manual
        } else {
            current.title_source
        };
        let new_model_id = match patch.model_id {
            Some(explicit) => explicit,
            None => current.model_id,
        };
        let new_effort = patch.effort.as_deref().unwrap_or(&current.effort);
        let new_computer = patch.computer_enabled.unwrap_or(current.computer_enabled);
        let new_memory = patch.memory_enabled.unwrap_or(current.memory_enabled);
        let new_pinned: Option<DateTime<Utc>> = match patch.pinned {
            Some(true) => Some(current.pinned_at.unwrap_or_else(Utc::now)),
            Some(false) => None,
            None => current.pinned_at,
        };

        sqlx::query(
            "UPDATE threads
             SET title = $3,
                 title_source = $4::title_source,
                 model_id = $5,
                 effort = $6,
                 computer_enabled = $7,
                 memory_enabled = $8,
                 pinned_at = $9,
                 version = version + 1,
                 updated_at = now()
             WHERE id = $1 AND user_id = $2",
        )
        .bind(thread_id)
        .bind(user_id)
        .bind(new_title)
        .bind(title_source)
        .bind(new_model_id)
        .bind(new_effort)
        .bind(new_computer)
        .bind(new_memory)
        .bind(new_pinned)
        .execute(&mut *tx)
        .await?;

        let updated = fetch_thread_tx(&mut tx, user_id, thread_id).await?;
        tx.commit().await?;
        self.thread_changed(thread_id);
        Ok(updated)
    }

    /// Reads the lightweight thread head (`GET /api/v1/threads/{id}/head`) inside a
    /// repeatable-read read-only transaction. Never clones process bodies (`items`).
    pub async fn get_thread_head(
        &self,
        user_id: UserId,
        thread_id: ThreadId,
    ) -> StoreResult<ThreadHeadDto> {
        let mut tx = self.pool.begin().await?;
        sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY")
            .execute(&mut *tx)
            .await?;

        let thread = fetch_thread_tx(&mut tx, user_id, thread_id).await?;

        let latest_run = sqlx::query_as::<_, RunHeadDto>(
            "SELECT id AS run_id, seq, status, updated_at
             FROM runs
             WHERE thread_id = $1 AND NOT archived AND NOT background
               AND (holds_thread OR status <> 'waiting_user'::run_status)
             ORDER BY (status IN ('running','waiting_user','waiting_resource','cancelling')) DESC,
                      created_at DESC, id DESC
             LIMIT 1",
        )
        .bind(thread_id)
        .fetch_optional(&mut *tx)
        .await?;

        let mut bot_runs = Vec::new();
        if thread.kind != ThreadKind::Direct {
            bot_runs = sqlx::query_as::<_, BotRunHeadDto>(
                "SELECT id AS run_id, seq, status, updated_at,
                        origin, origin_id, origin_name, sender_id,
                        background, waiting_prompt, decisions
                 FROM runs
                 WHERE thread_id = $1 AND NOT archived
                   AND (status = 'waiting_user'::run_status
                        OR (background AND status IN ('running','queued','waiting_resource','cancelling')))
                 ORDER BY created_at ASC, id ASC",
            )
            .bind(thread_id)
            .fetch_all(&mut *tx)
            .await?;
        }

        let queue_revision: String = sqlx::query_scalar(
            "SELECT md5(COALESCE(string_agg(id::text || ':' || seq::text, ',' ORDER BY created_at, id), ''))
             FROM runs
             WHERE thread_id = $1 AND status = 'queued'::run_status",
        )
        .bind(thread_id)
        .fetch_one(&mut *tx)
        .await?;

        tx.commit().await?;

        let history_revision = thread.updated_at.to_rfc3339();
        Ok(ThreadHeadDto {
            thread,
            latest_run,
            history_revision,
            queue_revision,
            bot_runs,
        })
    }

    /// Deletes a thread owned by `user_id`, optionally only if it is of `kind`.
    pub async fn delete_thread(
        &self,
        user_id: UserId,
        thread_id: ThreadId,
        kind: Option<ThreadKind>,
    ) -> StoreResult<()> {
        let deleted = sqlx::query(
            "DELETE FROM threads
             WHERE id = $1 AND user_id = $2 AND ($3::thread_kind IS NULL OR kind = $3)",
        )
        .bind(thread_id)
        .bind(user_id)
        .bind(kind)
        .execute(&self.pool)
        .await?;
        if deleted.rows_affected() == 0 {
            return Err(StoreError::NotFound);
        }
        self.thread_changed(thread_id);
        Ok(())
    }

    /// Current membership version of a Bot group.
    pub async fn bot_group_version(&self, user_id: UserId, group_id: ThreadId) -> StoreResult<i64> {
        sqlx::query_scalar(
            "SELECT version FROM threads
             WHERE id = $1 AND user_id = $2 AND kind = 'bot_group'::thread_kind",
        )
        .bind(group_id)
        .bind(user_id)
        .fetch_optional(&self.pool)
        .await?
        .ok_or(StoreError::NotFound)
    }
}

async fn fetch_thread_tx(
    tx: &mut Transaction<'_, Postgres>,
    user_id: UserId,
    thread_id: ThreadId,
) -> StoreResult<ThreadDto> {
    let query =
        format!("SELECT {THREAD_SELECT_COLUMNS} FROM threads t WHERE t.id = $1 AND t.user_id = $2");
    let row = sqlx::query_as::<_, ThreadDto>(&query)
        .bind(thread_id)
        .bind(user_id)
        .fetch_optional(&mut **tx)
        .await?
        .ok_or(StoreError::NotFound)?;
    Ok(row)
}
