//! Assistants repository (implicit `main` assistant + named Bots).

use ochi_protocol::api::BotListItemDto;
use ochi_protocol::domain::{AssistantDto, AssistantKind};
use ochi_protocol::i18n::ErrorCode;
use ochi_protocol::ids::{AssistantId, ComputerId, ThreadId, UserId};
use sqlx::{FromRow, PgConnection, PgExecutor, Postgres, Transaction};

use crate::Store;
use crate::bots_collab::{BOT_LIST_ACTIVITY_COLUMNS, BOT_LIST_ACTIVITY_JOINS, tidy_preview};
use crate::error::{StoreError, StoreResult};

const MAIN_ASSISTANT_COLUMNS: &str = "id, user_id, kind, computer_id, name, description,
    NULLIF(instructions, '') AS instructions, NULLIF(avatar, '') AS avatar,
    archived_at, version, created_at, NULL::uuid AS direct_thread_id";
const BOT_DIRECTORY_COLUMNS: &str = "a.id, a.user_id, a.kind, a.computer_id, a.name,
    a.description, NULLIF(a.instructions, '') AS instructions, NULLIF(a.avatar, '') AS avatar,
    a.archived_at, a.version, a.created_at, t.id AS direct_thread_id";
const BOT_DIRECTORY_FROM: &str = "FROM assistants a LEFT JOIN threads t
    ON t.assistant_id = a.id AND t.user_id = a.user_id AND t.kind = 'bot_direct'::thread_kind";
const BOT_DIRECTORY_SCOPE: &str = "WHERE a.user_id = $1 AND a.kind = 'bot'::assistant_kind
    AND ($2 OR a.archived_at IS NULL) ORDER BY a.name ASC, a.id ASC";

/// Full stored assistant record including its private `computer_id`.
#[derive(Debug, Clone, FromRow)]
pub struct AssistantRecord {
    #[sqlx(flatten)]
    pub assistant: AssistantDto,
    pub user_id: UserId,
    pub computer_id: ComputerId,
}

/// Input for creating or updating a named Bot.
#[derive(Debug, Clone)]
pub struct SaveBotInput<'a> {
    pub bot_id: Option<AssistantId>,
    pub name: &'a str,
    pub description: &'a str,
    pub instructions: &'a str,
    pub avatar: &'a str,
    pub expected_version: Option<i64>,
}

impl Store {
    /// Ensures the account's implicit `main` assistant exists inside an active transaction,
    /// returning its [`AssistantId`].
    pub(crate) async fn ensure_main_assistant_tx(
        tx: &mut Transaction<'_, Postgres>,
        user_id: UserId,
    ) -> StoreResult<AssistantId> {
        let existing: Option<AssistantId> = sqlx::query_scalar(
            "SELECT id FROM assistants WHERE user_id = $1 AND kind = 'main'::assistant_kind",
        )
        .bind(user_id)
        .fetch_optional(&mut **tx)
        .await?;

        if let Some(id) = existing {
            return Ok(id);
        }

        Ok(Self::insert_main_assistant(tx, user_id).await?.assistant.id)
    }

    /// Returns the account's `main` assistant, auto-provisioning it if needed.
    pub async fn ensure_main_assistant(&self, user_id: UserId) -> StoreResult<AssistantRecord> {
        if let Some(assistant) = Self::find_main_assistant(&self.pool, user_id).await? {
            return Ok(assistant);
        }
        let mut conn = self.pool.acquire().await?;
        Self::insert_main_assistant(&mut conn, user_id).await
    }

    async fn find_main_assistant(
        executor: impl PgExecutor<'_>,
        user_id: UserId,
    ) -> StoreResult<Option<AssistantRecord>> {
        let query = format!(
            "SELECT {MAIN_ASSISTANT_COLUMNS}
             FROM assistants WHERE user_id = $1 AND kind = 'main'::assistant_kind"
        );
        let row = sqlx::query_as::<_, AssistantRecord>(&query)
            .bind(user_id)
            .fetch_optional(executor)
            .await?;
        Ok(row)
    }

    /// Provisions a missing main assistant and returns the winning row for concurrent callers.
    pub(crate) async fn insert_main_assistant(
        conn: &mut PgConnection,
        user_id: UserId,
    ) -> StoreResult<AssistantRecord> {
        let query = format!(
            "INSERT INTO assistants (id, user_id, kind, computer_id)
             VALUES ($1, $2, $3::assistant_kind, $4)
             ON CONFLICT DO NOTHING
             RETURNING {MAIN_ASSISTANT_COLUMNS}"
        );
        let row = sqlx::query_as::<_, AssistantRecord>(&query)
            .bind(AssistantId::new_v7())
            .bind(user_id)
            .bind(AssistantKind::Main)
            .bind(format!("main-{}", user_id.as_uuid().simple()))
            .fetch_optional(&mut *conn)
            .await?;
        if let Some(assistant) = row {
            return Ok(assistant);
        }

        // A concurrent insert can collide on both the main-assistant and computer-ID indexes.
        // A new statement sees the winning row even if it was invisible to the insert snapshot.
        Self::find_main_assistant(conn, user_id)
            .await?
            .ok_or(StoreError::Conflict(ErrorCode::Conflict))
    }

    /// Creates a new named Bot (with its own `computer_id` and dedicated `bot_direct` thread)
    /// or updates an existing Bot with optimistic version checking.
    pub async fn save_bot(
        &self,
        user_id: UserId,
        input: SaveBotInput<'_>,
    ) -> StoreResult<AssistantRecord> {
        let mut tx = self.pool.begin().await?;

        let bot_id = if let Some(existing_id) = input.bot_id {
            let expected = input
                .expected_version
                .ok_or(StoreError::InvalidInput(ErrorCode::BotChanged))?;
            let updated = sqlx::query(
                "UPDATE assistants
                 SET name = $3,
                     description = $4,
                     instructions = $5,
                     avatar = $6,
                     version = version + 1
                 WHERE id = $1 AND user_id = $2
                   AND kind = 'bot'::assistant_kind
                   AND archived_at IS NULL
                   AND version = $7",
            )
            .bind(existing_id)
            .bind(user_id)
            .bind(input.name)
            .bind(input.description)
            .bind(input.instructions)
            .bind(input.avatar)
            .bind(expected)
            .execute(&mut *tx)
            .await?;

            if updated.rows_affected() == 0 {
                return Err(StoreError::Conflict(ErrorCode::BotChanged));
            }
            existing_id
        } else {
            let new_bot_id = AssistantId::new_v7();
            let computer_id = format!("bot-{}", new_bot_id.as_uuid().simple());
            sqlx::query(
                "INSERT INTO assistants (id, user_id, kind, computer_id, name, description, instructions, avatar)
                 VALUES ($1, $2, 'bot'::assistant_kind, $3, $4, $5, $6, $7)",
            )
            .bind(new_bot_id)
            .bind(user_id)
            .bind(computer_id)
            .bind(input.name)
            .bind(input.description)
            .bind(input.instructions)
            .bind(input.avatar)
            .execute(&mut *tx)
            .await?;

            // Provision the Bot's single dedicated direct thread atomically.
            let thread_id = ThreadId::new_v7();
            sqlx::query(
                "INSERT INTO threads (id, user_id, kind, assistant_id, title, title_source, computer_enabled)
                 VALUES ($1, $2, 'bot_direct'::thread_kind, $3, $4, 'manual'::title_source, true)",
            )
            .bind(thread_id)
            .bind(user_id)
            .bind(new_bot_id)
            .bind(input.name)
            .execute(&mut *tx)
            .await?;

            new_bot_id
        };

        let row = sqlx::query_as::<_, AssistantRecord>(&format!(
            "SELECT {BOT_DIRECTORY_COLUMNS} {BOT_DIRECTORY_FROM}
                 WHERE a.id = $1 AND a.user_id = $2"
        ))
        .bind(bot_id)
        .bind(user_id)
        .fetch_one(&mut *tx)
        .await?;

        tx.commit().await?;
        Ok(row)
    }

    /// Lists all named Bots owned by `user_id`.
    pub async fn list_bots(
        &self,
        user_id: UserId,
        include_archived: bool,
    ) -> StoreResult<Vec<AssistantRecord>> {
        let query =
            format!("SELECT {BOT_DIRECTORY_COLUMNS} {BOT_DIRECTORY_FROM} {BOT_DIRECTORY_SCOPE}");
        let rows = sqlx::query_as::<_, AssistantRecord>(&query)
            .bind(user_id)
            .bind(include_archived)
            .fetch_all(&self.pool)
            .await?;

        Ok(rows)
    }

    /// Lists named Bots with private, direct-chat activity for the authenticated owner's UI.
    pub async fn list_bot_summaries(
        &self,
        user_id: UserId,
        include_archived: bool,
    ) -> StoreResult<Vec<BotListItemDto>> {
        let query = format!(
            "SELECT {BOT_DIRECTORY_COLUMNS},
                    COALESCE(GREATEST(msg.created_at, activity.last_run_at), a.created_at) AS last_activity_at,
                    {BOT_LIST_ACTIVITY_COLUMNS}
             {BOT_DIRECTORY_FROM} {BOT_LIST_ACTIVITY_JOINS} {BOT_DIRECTORY_SCOPE}"
        );
        let mut bots = sqlx::query_as::<_, BotListItemDto>(&query)
            .bind(user_id)
            .bind(include_archived)
            .fetch_all(&self.pool)
            .await?;
        for bot in &mut bots {
            tidy_preview(&mut bot.activity.last_message_preview);
        }
        Ok(bots)
    }

    /// Loads one assistant owned by `user_id`.
    pub async fn get_assistant(
        &self,
        user_id: UserId,
        assistant_id: AssistantId,
    ) -> StoreResult<AssistantRecord> {
        let row = sqlx::query_as::<_, AssistantRecord>(&format!(
            "SELECT {BOT_DIRECTORY_COLUMNS} {BOT_DIRECTORY_FROM}
                 WHERE a.id = $1 AND a.user_id = $2"
        ))
        .bind(assistant_id)
        .bind(user_id)
        .fetch_optional(&self.pool)
        .await?
        .ok_or(StoreError::NotFound)?;

        Ok(row)
    }

    /// Archives or restores a Bot. Fails with `BotChanged` if it is not in the opposite state.
    pub async fn set_bot_archived(
        &self,
        user_id: UserId,
        bot_id: AssistantId,
        archived: bool,
    ) -> StoreResult<()> {
        let updated = sqlx::query(
            "UPDATE assistants
             SET archived_at = CASE WHEN $3 THEN now() END, version = version + 1
             WHERE id = $1 AND user_id = $2 AND kind = 'bot'::assistant_kind
               AND (archived_at IS NULL) = $3",
        )
        .bind(bot_id)
        .bind(user_id)
        .bind(archived)
        .execute(&self.pool)
        .await?;
        if updated.rows_affected() == 0 {
            return Err(StoreError::Conflict(ErrorCode::BotChanged));
        }
        Ok(())
    }

    /// `(computer_id, owner)` of every account's main Computer except `excluded`, oldest first.
    pub async fn list_main_computers(&self, excluded: &str) -> StoreResult<Vec<(String, UserId)>> {
        Ok(sqlx::query_as(
            "SELECT computer_id, user_id FROM assistants
             WHERE kind = 'main'::assistant_kind AND computer_id <> $1
             ORDER BY created_at ASC, id ASC",
        )
        .bind(excluded)
        .fetch_all(&self.pool)
        .await?)
    }

    /// Account owning the Computer `computer_id`.
    pub async fn computer_owner(&self, computer_id: &str) -> StoreResult<UserId> {
        sqlx::query_scalar("SELECT user_id FROM assistants WHERE computer_id = $1")
            .bind(computer_id)
            .fetch_optional(&self.pool)
            .await?
            .ok_or(StoreError::NotFound)
    }

    /// Account whose *main* Computer is `computer_id`.
    pub async fn main_computer_owner(&self, computer_id: &str) -> StoreResult<UserId> {
        sqlx::query_scalar(
            "SELECT user_id FROM assistants
             WHERE computer_id = $1 AND kind = 'main'::assistant_kind",
        )
        .bind(computer_id)
        .fetch_optional(&self.pool)
        .await?
        .ok_or(StoreError::NotFound)
    }
}
