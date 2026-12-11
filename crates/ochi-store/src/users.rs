//! Users, login sessions, and per-user preferences repository.

use chrono::{DateTime, Utc};
use ochi_protocol::domain::{UserDto, UserPreferences, UserRole};
use ochi_protocol::i18n::{ErrorCode, LanguagePreference};
use ochi_protocol::ids::{AssistantId, UserId};
use sqlx::{FromRow, PgConnection, Row};

use crate::Store;
use crate::error::{StoreError, StoreResult};

/// Full user record including the bcrypt password hash for authentication verification.
#[derive(Debug, Clone, FromRow)]
pub struct UserAuthRecord {
    #[sqlx(flatten)]
    pub user: UserDto,
    pub password_hash: String,
}

/// Login session row stored in `login_sessions`.
#[derive(Debug, Clone)]
pub struct LoginSessionRecord {
    pub token_hash: String,
    pub user_id: UserId,
    pub expires_at: DateTime<Utc>,
}

/// Account data returned by the bootstrap endpoint after authentication.
#[derive(Debug, Clone)]
pub struct AccountBootstrap {
    pub preferences: UserPreferences,
    pub main_assistant_id: AssistantId,
    pub bot_process_visible: bool,
}

/// Input for creating a new user account.
#[derive(Debug, Clone)]
pub struct NewUser<'a> {
    pub username: &'a str,
    pub display_name: &'a str,
    pub password_hash: &'a str,
    pub role: UserRole,
    pub enabled: bool,
}

const OTHER_ADMINS: &str =
    "SELECT count(*) FROM users WHERE id <> $1 AND role = 'admin'::user_role AND enabled";

async fn lock_user_for_admin_change(
    connection: &mut PgConnection,
    user_id: UserId,
) -> StoreResult<Option<UserDto>> {
    sqlx::query("SELECT pg_advisory_xact_lock(hashtext('ochi:user-admin'))")
        .execute(&mut *connection)
        .await?;
    Ok(sqlx::query_as(
        "SELECT id, username, display_name, role, enabled, created_at
         FROM users WHERE id = $1 FOR UPDATE",
    )
    .bind(user_id)
    .fetch_optional(connection)
    .await?)
}

async fn require_other_admin(connection: &mut PgConnection, user_id: UserId) -> StoreResult<()> {
    let others: i64 = sqlx::query_scalar(OTHER_ADMINS)
        .bind(user_id)
        .fetch_one(connection)
        .await?;
    if others == 0 {
        return Err(StoreError::Conflict(ErrorCode::LastAdminRequired));
    }
    Ok(())
}

/// Administrator changes to an account; `None` keeps the stored value.
#[derive(Debug, Clone, Default)]
pub struct UserPatch<'a> {
    pub display_name: Option<&'a str>,
    pub role: Option<UserRole>,
    pub enabled: Option<bool>,
    pub password_hash: Option<&'a str>,
}

impl Store {
    /// Creates a user, initializes default `user_preferences`, and provisions the
    /// implicit `main` assistant atomically in one transaction.
    pub async fn create_user(&self, input: NewUser<'_>) -> StoreResult<UserDto> {
        let mut tx = self.pool.begin().await?;
        let user_id = UserId::new_v7();
        let row = sqlx::query_as::<_, UserDto>(
            "INSERT INTO users (id, username, display_name, password_hash, role, enabled)
             VALUES ($1, $2, $3, $4, $5::user_role, $6)
             RETURNING id, username, display_name, role, enabled, created_at",
        )
        .bind(user_id)
        .bind(input.username)
        .bind(input.display_name)
        .bind(input.password_hash)
        .bind(input.role)
        .bind(input.enabled)
        .fetch_one(&mut *tx)
        .await
        .map_err(|e| StoreError::map_unique_violation(e, ErrorCode::Conflict))?;

        sqlx::query("INSERT INTO user_preferences (user_id) VALUES ($1)")
            .bind(user_id)
            .execute(&mut *tx)
            .await?;

        Self::ensure_main_assistant_tx(&mut tx, user_id).await?;
        tx.commit().await?;

        Ok(row)
    }

    /// Loads a user by ID.
    pub async fn get_user(&self, user_id: UserId) -> StoreResult<UserDto> {
        let row = sqlx::query_as::<_, UserDto>(
            "SELECT id, username, display_name, role, enabled, created_at
             FROM users WHERE id = $1",
        )
        .bind(user_id)
        .fetch_optional(&self.pool)
        .await?
        .ok_or(StoreError::NotFound)?;
        Ok(row)
    }

    /// Reports whether an account row exists, without treating absence as a lookup failure.
    pub async fn account_exists(&self, user_id: UserId) -> StoreResult<bool> {
        Ok(
            sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM users WHERE id = $1)")
                .bind(user_id)
                .fetch_one(&self.pool)
                .await?,
        )
    }

    /// Number of queued, running, or waiting turns across every thread the user owns.
    /// Account maintenance refuses to proceed while this is non-zero.
    pub async fn count_active_runs_for_user(&self, user_id: UserId) -> StoreResult<i64> {
        Ok(sqlx::query_scalar(
            "SELECT COUNT(*) FROM runs r
             JOIN threads t ON t.id = r.thread_id
             WHERE t.user_id = $1
               AND r.status IN ('queued'::run_status, 'running'::run_status,
                                'waiting_user'::run_status, 'waiting_resource'::run_status,
                                'cancelling'::run_status)",
        )
        .bind(user_id)
        .fetch_one(&self.pool)
        .await?)
    }

    /// Number of enabled administrators other than `user_id`.
    pub async fn count_other_enabled_admins(&self, user_id: UserId) -> StoreResult<i64> {
        Ok(sqlx::query_scalar(OTHER_ADMINS)
            .bind(user_id)
            .fetch_one(&self.pool)
            .await?)
    }

    /// Deletes an account under the `ochi:user-admin` advisory lock used by [`Store::update_user`],
    /// re-verifying the last-enabled-administrator invariant inside the transaction.
    ///
    /// Returns [`StoreError::Conflict`] with `LastAdminRequired` when the account is the last
    /// enabled administrator, and [`StoreError::NotFound`] when the row disappeared.
    pub async fn delete_user_exclusive(&self, user_id: UserId) -> StoreResult<()> {
        let mut tx = self.pool.begin().await?;
        let current = lock_user_for_admin_change(&mut tx, user_id)
            .await?
            .ok_or(StoreError::NotFound)?;

        if current.role == UserRole::Admin && current.enabled {
            require_other_admin(&mut tx, user_id).await?;
        }

        sqlx::query("DELETE FROM users WHERE id = $1")
            .bind(user_id)
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        Ok(())
    }

    /// Loads a user plus bcrypt hash by username for login verification.
    pub async fn get_user_auth_by_username(&self, username: &str) -> StoreResult<UserAuthRecord> {
        sqlx::query_as::<_, UserAuthRecord>(
            "SELECT id, username, display_name, password_hash, role, enabled, created_at
             FROM users WHERE username = $1",
        )
        .bind(username)
        .fetch_optional(&self.pool)
        .await?
        .ok_or(StoreError::NotFound)
    }

    /// Persists a hashed bearer token session.
    pub async fn create_login_session(
        &self,
        token_hash: &str,
        user_id: UserId,
        expires_at: DateTime<Utc>,
    ) -> StoreResult<LoginSessionRecord> {
        sqlx::query(
            "INSERT INTO login_sessions (token_hash, user_id, expires_at)
             VALUES ($1, $2, $3)",
        )
        .bind(token_hash)
        .bind(user_id)
        .bind(expires_at)
        .execute(&self.pool)
        .await?;

        Ok(LoginSessionRecord {
            token_hash: token_hash.to_owned(),
            user_id,
            expires_at,
        })
    }

    /// Resolves a valid, non-expired login session into its owning user.
    pub async fn resolve_login_session(&self, token_hash: &str) -> StoreResult<UserDto> {
        let (user, _) = self.resolve_login_session_with_language(token_hash).await?;
        Ok(user)
    }

    /// Resolves the current user and language in one read. Accounts without preferences use the
    /// system language until a preferences row is created.
    pub async fn resolve_login_session_with_language(
        &self,
        token_hash: &str,
    ) -> StoreResult<(UserDto, LanguagePreference)> {
        let row = sqlx::query(
            "SELECT u.id, u.username, u.display_name, u.role, u.enabled, u.created_at,
                    p.language
             FROM login_sessions s
             JOIN users u ON u.id = s.user_id
             LEFT JOIN user_preferences p ON p.user_id = u.id
             WHERE s.token_hash = $1 AND s.expires_at > now()",
        )
        .bind(token_hash)
        .fetch_optional(&self.pool)
        .await?
        .ok_or(StoreError::NotFound)?;

        let language: Option<LanguagePreference> = row.try_get("language")?;
        Ok((UserDto::from_row(&row)?, language.unwrap_or_default()))
    }

    /// Revokes a single login session token hash.
    pub async fn delete_login_session(&self, token_hash: &str) -> StoreResult<()> {
        sqlx::query("DELETE FROM login_sessions WHERE token_hash = $1")
            .bind(token_hash)
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    /// Reads the account bootstrap projection in one statement and provisions missing defaults.
    pub async fn get_account_bootstrap(&self, user_id: UserId) -> StoreResult<AccountBootstrap> {
        let row = sqlx::query(
            "SELECT p.user_id IS NOT NULL AS has_preferences, p.memory_enabled, p.computer_default,
                    p.preferred_model_id, p.language, p.dictation_mode,
                    a.id AS main_assistant_id,
                    COALESCE(s.bot_process_visible, false) AS bot_process_visible
             FROM users u
             LEFT JOIN user_preferences p ON p.user_id = u.id
             LEFT JOIN assistants a ON a.user_id = u.id AND a.kind = 'main'::assistant_kind
             LEFT JOIN app_settings s ON s.id = true
             WHERE u.id = $1",
        )
        .bind(user_id)
        .fetch_optional(&self.pool)
        .await?
        .ok_or(StoreError::NotFound)?;

        let preferences = if row.try_get("has_preferences")? {
            UserPreferences::from_row(&row)?
        } else {
            self.get_user_preferences(user_id).await?
        };
        let main_assistant_id = if let Some(id) = row.try_get("main_assistant_id")? {
            id
        } else {
            let mut conn = self.pool.acquire().await?;
            Self::insert_main_assistant(&mut conn, user_id)
                .await?
                .assistant
                .id
        };

        Ok(AccountBootstrap {
            preferences,
            main_assistant_id,
            bot_process_visible: row.try_get("bot_process_visible")?,
        })
    }

    /// Reads per-user preferences, inserting defaults if absent.
    pub async fn get_user_preferences(&self, user_id: UserId) -> StoreResult<UserPreferences> {
        Ok(sqlx::query_as(
            "INSERT INTO user_preferences (user_id) VALUES ($1)
             ON CONFLICT (user_id) DO UPDATE SET user_id = EXCLUDED.user_id
             RETURNING memory_enabled, computer_default, preferred_model_id,
                       language, dictation_mode",
        )
        .bind(user_id)
        .fetch_one(&self.pool)
        .await?)
    }

    /// Updates per-user preferences and bumps `memory_revision` when `memory_enabled` changes.
    pub async fn save_user_preferences(
        &self,
        user_id: UserId,
        prefs: &UserPreferences,
    ) -> StoreResult<UserPreferences> {
        let row = sqlx::query_as::<_, UserPreferences>(
            "INSERT INTO user_preferences (
                 user_id, memory_enabled, computer_default, preferred_model_id,
                 language, dictation_mode, updated_at
             ) VALUES ($1, $2, $3, $4, $5, $6::dictation_mode, now())
             ON CONFLICT (user_id) DO UPDATE SET
                 memory_revision = CASE
                     WHEN user_preferences.memory_enabled <> EXCLUDED.memory_enabled
                     THEN user_preferences.memory_revision + 1
                     ELSE user_preferences.memory_revision
                 END,
                 memory_enabled = EXCLUDED.memory_enabled,
                 computer_default = EXCLUDED.computer_default,
                 preferred_model_id = EXCLUDED.preferred_model_id,
                 language = EXCLUDED.language,
                 dictation_mode = EXCLUDED.dictation_mode,
                 updated_at = now()
             RETURNING memory_enabled, computer_default, preferred_model_id,
                       language, dictation_mode",
        )
        .bind(user_id)
        .bind(prefs.memory_enabled)
        .bind(prefs.computer_default)
        .bind(prefs.preferred_model_id)
        .bind(prefs.language)
        .bind(prefs.dictation_mode)
        .fetch_one(&self.pool)
        .await?;

        Ok(row)
    }

    /// Every account, oldest first.
    pub async fn list_users(&self) -> StoreResult<Vec<UserDto>> {
        Ok(sqlx::query_as::<_, UserDto>(
            "SELECT id, username, display_name, role, enabled, created_at
             FROM users ORDER BY created_at ASC, username ASC",
        )
        .fetch_all(&self.pool)
        .await?)
    }

    /// Number of accounts.
    pub async fn count_users(&self) -> StoreResult<i64> {
        Ok(sqlx::query_scalar("SELECT count(*) FROM users")
            .fetch_one(&self.pool)
            .await?)
    }

    /// Applies an administrator patch, refusing to remove the last enabled administrator.
    /// A new password or disabling the account revokes its login sessions.
    pub async fn update_user(&self, user_id: UserId, patch: UserPatch<'_>) -> StoreResult<UserDto> {
        let mut tx = self.pool.begin().await?;
        let current = lock_user_for_admin_change(&mut tx, user_id)
            .await?
            .ok_or(StoreError::InvalidInput(ErrorCode::UserNotFound))?;
        let role = patch.role.unwrap_or(current.role);
        let enabled = patch.enabled.unwrap_or(current.enabled);

        let loses_admin = current.role == UserRole::Admin
            && current.enabled
            && !(role == UserRole::Admin && enabled);
        if loses_admin {
            require_other_admin(&mut tx, user_id).await?;
        }

        let updated = sqlx::query_as::<_, UserDto>(
            "UPDATE users
             SET display_name = COALESCE($2, display_name), role = $3::user_role, enabled = $4,
                 password_hash = COALESCE($5, password_hash)
             WHERE id = $1
             RETURNING id, username, display_name, role, enabled, created_at",
        )
        .bind(user_id)
        .bind(patch.display_name)
        .bind(role)
        .bind(enabled)
        .bind(patch.password_hash)
        .fetch_one(&mut *tx)
        .await?;

        if patch.password_hash.is_some() || !enabled {
            sqlx::query("DELETE FROM login_sessions WHERE user_id = $1")
                .bind(user_id)
                .execute(&mut *tx)
                .await?;
        }
        tx.commit().await?;
        Ok(updated)
    }
}
