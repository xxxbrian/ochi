//! Administrator plugin catalog (`plugins`, `plugin_components`) and `plugin_grants`.
//!
//! `plugin_grants` serves two owners in one table: rows with a NULL `assistant_id` are the
//! account's optional-plugin toggles, rows with an `assistant_id` are explicit Bot
//! assignments. Mandatory default plugins cannot be switched off by users, and a Bot only
//! uses a plugin that is enabled, available to the account, *and* assigned to that Bot.

use std::collections::HashSet;

use chrono::{DateTime, Utc};
use ochi_protocol::api::PluginDto;
use ochi_protocol::i18n::ErrorCode;
use ochi_protocol::ids::{AssistantId, PluginId, UserId};
use sqlx::{FromRow, Postgres, Transaction};

use crate::Store;
use crate::error::{StoreError, StoreResult};

const PLUGIN_NAME_MAX_CHARS: usize = 100;
const PLUGIN_DESCRIPTION_MAX_BYTES: usize = 4000;
const PLUGIN_COMPONENT_MAX: usize = 64;

/// Catalog-wide lock key: ownership and mandatory-enable checks cannot race catalog writes.
const PLUGIN_CATALOG_LOCK_NAMESPACE: i32 = 1_868_786_025;

const PLUGIN_SELECT_COLUMNS: &str = "
    p.id, p.name, p.description, p.enabled, p.default_enabled,
    ARRAY(SELECT c.component_id FROM plugin_components c
          WHERE c.plugin_id = p.id AND c.kind = 'skills'::plugin_component_kind
          ORDER BY c.component_id) AS skill_ids,
    ARRAY(SELECT c.component_id FROM plugin_components c
          WHERE c.plugin_id = p.id AND c.kind = 'mcp'::plugin_component_kind
          ORDER BY c.component_id) AS mcp_ids,
    p.created_at, p.updated_at
";

/// Kind of component a plugin bundles.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, sqlx::Type)]
#[sqlx(type_name = "plugin_component_kind", rename_all = "snake_case")]
pub enum PluginComponentKind {
    Skills,
    Mcp,
}

/// Stored plugin definition with its component identifiers.
#[derive(Debug, Clone, PartialEq, Eq, FromRow)]
pub struct PluginRecord {
    pub id: PluginId,
    pub name: String,
    pub description: String,
    pub enabled: bool,
    pub default_enabled: bool,
    pub skill_ids: Vec<String>,
    pub mcp_ids: Vec<String>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

impl PluginRecord {
    /// Projects the record into its public DTO for a viewer with `effective_enabled` state.
    pub fn to_dto(&self, effective_enabled: bool) -> PluginDto {
        PluginDto {
            id: self.id.clone(),
            name: self.name.clone(),
            description: self.description.clone(),
            enabled: self.enabled,
            default_enabled: self.default_enabled,
            effective_enabled,
            skill_ids: self.skill_ids.clone(),
            mcp_ids: self.mcp_ids.clone(),
        }
    }
}

/// A plugin as one account sees it.
#[derive(Debug, Clone, PartialEq, Eq, FromRow)]
pub struct UserPluginRecord {
    #[sqlx(flatten)]
    pub plugin: PluginRecord,
    pub effective_enabled: bool,
    /// Mandatory default plugins cannot be disabled by users.
    pub locked: bool,
}

/// Input for creating or replacing a plugin definition.
#[derive(Debug, Clone)]
pub struct SavePluginInput<'a> {
    pub id: &'a str,
    pub name: &'a str,
    pub description: &'a str,
    pub enabled: bool,
    pub default_enabled: bool,
    pub skill_ids: &'a [String],
    pub mcp_ids: &'a [String],
}

/// Component identifiers a user (and optionally one Bot) may currently use.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct EffectivePluginComponents {
    pub skill_ids: Vec<String>,
    pub mcp_ids: Vec<String>,
}

impl Store {
    // ── Administrator catalog ─────────────────────────────────────────────────

    /// Lists every plugin (including disabled ones) ordered by name.
    pub async fn list_plugins(&self) -> StoreResult<Vec<PluginRecord>> {
        let rows = sqlx::query_as::<_, PluginRecord>(&format!(
            "SELECT {PLUGIN_SELECT_COLUMNS} FROM plugins p ORDER BY lower(p.name) ASC, p.id ASC"
        ))
        .fetch_all(&self.pool)
        .await?;
        Ok(rows)
    }

    /// Loads one plugin definition.
    pub async fn get_plugin(&self, plugin_id: &PluginId) -> StoreResult<PluginRecord> {
        let row = sqlx::query_as::<_, PluginRecord>(&format!(
            "SELECT {PLUGIN_SELECT_COLUMNS} FROM plugins p WHERE p.id = $1"
        ))
        .bind(plugin_id)
        .fetch_optional(&self.pool)
        .await?
        .ok_or(StoreError::NotFound)?;
        Ok(row)
    }

    /// Creates a plugin and its components atomically.
    pub async fn create_plugin(&self, input: SavePluginInput<'_>) -> StoreResult<PluginRecord> {
        validate_plugin(&input)?;
        let mut tx = self.pool.begin().await?;
        lock_plugin_catalog(&mut tx).await?;
        sqlx::query(
            "INSERT INTO plugins (id, name, description, enabled, default_enabled)
             VALUES ($1, $2, $3, $4, $5)",
        )
        .bind(input.id)
        .bind(input.name.trim())
        .bind(input.description.trim())
        .bind(input.enabled)
        .bind(input.default_enabled)
        .execute(&mut *tx)
        .await
        .map_err(|e| StoreError::map_unique_violation(e, ErrorCode::Conflict))?;
        write_plugin_components(&mut tx, &input).await?;
        let record = fetch_plugin_tx(&mut tx, input.id).await?;
        tx.commit().await?;
        Ok(record)
    }

    /// Replaces a plugin definition and its full component set atomically.
    pub async fn update_plugin(&self, input: SavePluginInput<'_>) -> StoreResult<PluginRecord> {
        validate_plugin(&input)?;
        let mut tx = self.pool.begin().await?;
        lock_plugin_catalog(&mut tx).await?;
        let updated = sqlx::query(
            "UPDATE plugins
             SET name = $2, description = $3, enabled = $4, default_enabled = $5, updated_at = now()
             WHERE id = $1",
        )
        .bind(input.id)
        .bind(input.name.trim())
        .bind(input.description.trim())
        .bind(input.enabled)
        .bind(input.default_enabled)
        .execute(&mut *tx)
        .await?;
        if updated.rows_affected() == 0 {
            return Err(StoreError::NotFound);
        }
        sqlx::query("DELETE FROM plugin_components WHERE plugin_id = $1")
            .bind(input.id)
            .execute(&mut *tx)
            .await?;
        write_plugin_components(&mut tx, &input).await?;
        let record = fetch_plugin_tx(&mut tx, input.id).await?;
        tx.commit().await?;
        Ok(record)
    }

    /// Deletes a plugin; its components and every user/Bot grant cascade with it.
    pub async fn delete_plugin(&self, plugin_id: &PluginId) -> StoreResult<()> {
        let mut tx = self.pool.begin().await?;
        lock_plugin_catalog(&mut tx).await?;
        let deleted = sqlx::query("DELETE FROM plugins WHERE id = $1")
            .bind(plugin_id)
            .execute(&mut *tx)
            .await?;
        if deleted.rows_affected() == 0 {
            return Err(StoreError::NotFound);
        }
        tx.commit().await?;
        Ok(())
    }

    /// Resolves the plugin owning a skill or MCP component, if any.
    pub async fn plugin_for_component(
        &self,
        kind: PluginComponentKind,
        component_id: &str,
    ) -> StoreResult<Option<PluginId>> {
        Ok(sqlx::query_scalar(
            "SELECT plugin_id FROM plugin_components
             WHERE kind = $1::plugin_component_kind AND component_id = $2",
        )
        .bind(kind)
        .bind(component_id)
        .fetch_optional(&self.pool)
        .await?)
    }

    // ── Per-user optional plugins ─────────────────────────────────────────────

    /// Lists the enabled plugins with the account's effective state.
    pub async fn list_user_plugins(&self, user_id: UserId) -> StoreResult<Vec<UserPluginRecord>> {
        Ok(sqlx::query_as(&format!(
            "SELECT {PLUGIN_SELECT_COLUMNS},
                    (p.default_enabled OR COALESCE(g.enabled, false)) AS effective_enabled,
                    p.default_enabled AS locked
             FROM plugins p
             LEFT JOIN plugin_grants g
                    ON g.plugin_id = p.id AND g.user_id = $1 AND g.assistant_id IS NULL
             WHERE p.enabled
             ORDER BY lower(p.name) ASC, p.id ASC"
        ))
        .bind(user_id)
        .fetch_all(&self.pool)
        .await?)
    }

    /// Switches an optional plugin on or off for the account. Mandatory defaults are locked.
    pub async fn set_user_plugin(
        &self,
        user_id: UserId,
        plugin_id: &PluginId,
        enabled: bool,
    ) -> StoreResult<UserPluginRecord> {
        let mut tx = self.pool.begin().await?;
        lock_plugin_catalog(&mut tx).await?;
        let row = sqlx::query_as::<_, PluginRecord>(&format!(
            "SELECT {PLUGIN_SELECT_COLUMNS} FROM plugins p WHERE p.id = $1 AND p.enabled"
        ))
        .bind(plugin_id)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or(StoreError::NotFound)?;
        let plugin = row;
        if plugin.default_enabled && !enabled {
            return Err(StoreError::Conflict(ErrorCode::PluginLocked));
        }

        sqlx::query(
            "INSERT INTO plugin_grants (user_id, assistant_id, plugin_id, enabled)
             VALUES ($1, NULL, $2, $3)
             ON CONFLICT (user_id, assistant_id, plugin_id)
             DO UPDATE SET enabled = EXCLUDED.enabled, updated_at = now()",
        )
        .bind(user_id)
        .bind(plugin_id)
        .bind(enabled)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;

        Ok(UserPluginRecord {
            effective_enabled: enabled || plugin.default_enabled,
            locked: plugin.default_enabled,
            plugin,
        })
    }

    // ── Per-Bot assignments ───────────────────────────────────────────────────

    /// Lists the plugin ids explicitly assigned to a Bot.
    pub async fn list_bot_plugins(
        &self,
        user_id: UserId,
        bot_id: AssistantId,
    ) -> StoreResult<Vec<PluginId>> {
        self.get_assistant(user_id, bot_id).await?;
        Ok(sqlx::query_scalar(
            "SELECT plugin_id FROM plugin_grants
             WHERE user_id = $1 AND assistant_id = $2 AND enabled
             ORDER BY plugin_id ASC",
        )
        .bind(user_id)
        .bind(bot_id)
        .fetch_all(&self.pool)
        .await?)
    }

    /// Assigns or removes a plugin on an active Bot. Assignment requires the plugin to be
    /// enabled and available to the account (mandatory default or user-enabled). The Bot's
    /// version advances so parked runs notice the changed authority.
    pub async fn set_bot_plugin(
        &self,
        user_id: UserId,
        bot_id: AssistantId,
        plugin_id: &PluginId,
        enabled: bool,
    ) -> StoreResult<()> {
        let mut tx = self.pool.begin().await?;
        lock_plugin_catalog(&mut tx).await?;
        let touched = sqlx::query(
            "UPDATE assistants SET version = version + 1
             WHERE id = $1 AND user_id = $2 AND kind = 'bot'::assistant_kind
               AND archived_at IS NULL",
        )
        .bind(bot_id)
        .bind(user_id)
        .execute(&mut *tx)
        .await?;
        if touched.rows_affected() == 0 {
            return Err(StoreError::NotFound);
        }

        if enabled {
            let granted = sqlx::query(
                "INSERT INTO plugin_grants (user_id, assistant_id, plugin_id)
                 SELECT $1, $2, p.id
                 FROM plugins p
                 LEFT JOIN plugin_grants u
                        ON u.plugin_id = p.id AND u.user_id = $1 AND u.assistant_id IS NULL
                 WHERE p.id = $3 AND p.enabled AND (p.default_enabled OR COALESCE(u.enabled, false))
                 ON CONFLICT (user_id, assistant_id, plugin_id)
                 DO UPDATE SET enabled = true, updated_at = now()",
            )
            .bind(user_id)
            .bind(bot_id)
            .bind(plugin_id)
            .execute(&mut *tx)
            .await?;
            if granted.rows_affected() == 0 {
                // An existing assignment stays idempotent even if availability lapsed since.
                let already: bool = sqlx::query_scalar(
                    "SELECT EXISTS(SELECT 1 FROM plugin_grants
                                   WHERE user_id = $1 AND assistant_id = $2 AND plugin_id = $3)",
                )
                .bind(user_id)
                .bind(bot_id)
                .bind(plugin_id)
                .fetch_one(&mut *tx)
                .await?;
                if !already {
                    return Err(StoreError::InvalidInput(ErrorCode::PluginUnavailable));
                }
            }
        } else {
            sqlx::query(
                "DELETE FROM plugin_grants
                 WHERE user_id = $1 AND assistant_id = $2 AND plugin_id = $3",
            )
            .bind(user_id)
            .bind(bot_id)
            .bind(plugin_id)
            .execute(&mut *tx)
            .await?;
        }
        tx.commit().await?;
        Ok(())
    }

    // ── Dispatch-time policy ──────────────────────────────────────────────────

    /// Returns the skill and MCP component ids currently usable by the account. With
    /// `bot_id`, a plugin must additionally be explicitly assigned to that active Bot.
    /// Discovery and dispatch both call this, so policy changes apply immediately.
    pub async fn effective_plugin_components(
        &self,
        user_id: UserId,
        bot_id: Option<AssistantId>,
    ) -> StoreResult<EffectivePluginComponents> {
        let rows = sqlx::query_as::<_, (PluginComponentKind, String)>(
            "SELECT c.kind, c.component_id
             FROM plugin_components c
             JOIN plugins p ON p.id = c.plugin_id
             LEFT JOIN plugin_grants u
                    ON u.plugin_id = p.id AND u.user_id = $1 AND u.assistant_id IS NULL
             WHERE p.enabled AND (p.default_enabled OR COALESCE(u.enabled, false))
               AND ($2::uuid IS NULL OR EXISTS (
                   SELECT 1 FROM plugin_grants g
                   JOIN assistants a ON a.id = g.assistant_id
                   WHERE a.id = $2 AND a.kind = 'bot'::assistant_kind AND a.user_id = $1
                     AND a.archived_at IS NULL AND g.plugin_id = p.id AND g.enabled
               ))
             ORDER BY c.kind ASC, c.component_id ASC",
        )
        .bind(user_id)
        .bind(bot_id)
        .fetch_all(&self.pool)
        .await?;

        let mut components = EffectivePluginComponents::default();
        for (kind, component_id) in rows {
            match kind {
                PluginComponentKind::Skills => components.skill_ids.push(component_id),
                PluginComponentKind::Mcp => components.mcp_ids.push(component_id),
            }
        }
        Ok(components)
    }
}

async fn lock_plugin_catalog(tx: &mut Transaction<'_, Postgres>) -> StoreResult<()> {
    sqlx::query("SELECT pg_advisory_xact_lock(hashtext(current_schema()), $1)")
        .bind(PLUGIN_CATALOG_LOCK_NAMESPACE)
        .execute(&mut **tx)
        .await?;
    Ok(())
}

async fn write_plugin_components(
    tx: &mut Transaction<'_, Postgres>,
    input: &SavePluginInput<'_>,
) -> StoreResult<()> {
    for (kind, ids) in [
        (PluginComponentKind::Skills, input.skill_ids),
        (PluginComponentKind::Mcp, input.mcp_ids),
    ] {
        for component_id in ids {
            sqlx::query(
                "INSERT INTO plugin_components (plugin_id, kind, component_id)
                 VALUES ($1, $2::plugin_component_kind, $3)",
            )
            .bind(input.id)
            .bind(kind)
            .bind(component_id)
            .execute(&mut **tx)
            .await
            .map_err(|e| StoreError::map_unique_violation(e, ErrorCode::Conflict))?;
        }
    }
    Ok(())
}

async fn fetch_plugin_tx(
    tx: &mut Transaction<'_, Postgres>,
    plugin_id: &str,
) -> StoreResult<PluginRecord> {
    let row = sqlx::query_as::<_, PluginRecord>(&format!(
        "SELECT {PLUGIN_SELECT_COLUMNS} FROM plugins p WHERE p.id = $1"
    ))
    .bind(plugin_id)
    .fetch_optional(&mut **tx)
    .await?
    .ok_or(StoreError::NotFound)?;
    Ok(row)
}

/// Validates the catalog constraints that mirror `plugins` / `plugin_components` checks.
fn validate_plugin(input: &SavePluginInput<'_>) -> StoreResult<()> {
    if !is_slug(input.id) {
        return Err(StoreError::InvalidInput(ErrorCode::PluginIdInvalid));
    }
    let name = input.name.trim();
    if name.is_empty() || name.chars().count() > PLUGIN_NAME_MAX_CHARS {
        return Err(StoreError::InvalidInput(ErrorCode::PluginNameInvalid));
    }
    let component_count = input.skill_ids.len() + input.mcp_ids.len();
    if input.description.trim().len() > PLUGIN_DESCRIPTION_MAX_BYTES
        || !(1..=PLUGIN_COMPONENT_MAX).contains(&component_count)
    {
        return Err(StoreError::InvalidInput(ErrorCode::BadRequest));
    }
    for ids in [input.skill_ids, input.mcp_ids] {
        let mut seen = HashSet::with_capacity(ids.len());
        if !ids
            .iter()
            .all(|id| is_component_id(id) && seen.insert(id.as_str()))
        {
            return Err(StoreError::InvalidInput(ErrorCode::BadRequest));
        }
    }
    Ok(())
}

/// Matches `^[a-z0-9][a-z0-9_-]{0,63}$` (plugin ids and verified skill names).
pub(crate) fn is_slug(value: &str) -> bool {
    let mut chars = value.chars();
    value.len() <= 64
        && chars
            .next()
            .is_some_and(|first| first.is_ascii_lowercase() || first.is_ascii_digit())
        && chars.all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_' || c == '-')
}

/// Matches `^[a-zA-Z0-9_-]{1,64}$`.
fn is_component_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 64
        && value
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
}
