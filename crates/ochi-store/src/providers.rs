//! Model providers, models (global ordering, default resolution, catalog refresh)
//! and singleton web-search settings.

use std::collections::HashSet;
use std::fmt;

use ochi_protocol::api::{ModelDto, ProviderDto};
use ochi_protocol::domain::{ModelKind, ProviderProtocol, ReasoningControlKind};
use ochi_protocol::i18n::ErrorCode;
use ochi_protocol::ids::{ModelId, ProviderId};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use sqlx::postgres::PgRow;
use sqlx::types::Json;
use sqlx::{FromRow, PgExecutor, Postgres, Row, Transaction};

use crate::Store;
use crate::error::{StoreError, StoreResult};

mod brands;

pub use brands::{known_provider_id, model_vendor};

/// Transaction-scoped advisory lock serializing default-model and ordering writes.
const MODEL_CATALOG_LOCK: i64 = 891_303;

/// Predicate for a model that clients may select (enabled, available, enabled provider).
const PUBLISHED_FILTER: &str = "m.enabled AND p.enabled AND m.available";

/// Positive storage sentinel used when `context_window` is unknown (`0`) so existing
/// databases with `CHECK (context_window > 0)` accept unknown-window models.
const UNKNOWN_CONTEXT_WINDOW_STORAGE: i32 = 64_000;
const UNKNOWN_CONTEXT_WINDOW_META_KEY: &str = "context_window_unknown";

const PROVIDER_LAST_TEST_KEYS: &[&str] = &[
    "ok",
    "status",
    "checked_at",
    "latency_ms",
    "model_count",
    "models",
    "error",
    "error_code",
    "error_params",
];

const MODEL_LAST_TEST_KEYS: &[&str] = &[
    "ok",
    "checked_at",
    "effort",
    "parameter_accepted",
    "artifact",
    "artifact_owner_id",
    "error",
    "error_code",
    "error_params",
    "detail",
];

const PROVIDER_COLUMNS: &str = "
    id, name, protocol, base_url, api_key, api_key <> '' AS has_api_key, enabled, headers,
    timeout_seconds, discover_models, allow_no_key, catalog_provider_id,
    last_synced_at, last_test
";

const MODEL_SELECT_COLUMNS: &str = "
    m.id, m.provider_id, p.name AS provider_name, m.name, m.remote_model,
    p.protocol AS provider_protocol, p.catalog_provider_id, p.base_url,
    m.kind, m.source, m.enabled, m.available, m.is_default, m.sort_order,
    m.context_window, m.max_output_tokens, m.supports_tools, m.supports_vision,
    m.supports_image_generation, m.structured_output,
    m.reasoning_kind, m.efforts, m.default_effort,
    m.metadata, m.last_test
";

/// Stored provider including secrets that never appear in the public [`ProviderDto`].
#[derive(Clone, FromRow)]
pub struct ProviderRecord {
    #[sqlx(flatten)]
    pub provider: ProviderDto,
    pub api_key: String,
    /// Extra request headers as a JSON object of string values.
    pub headers: Value,
    pub catalog_provider_id: String,
    pub last_test: Value,
}

impl fmt::Debug for ProviderRecord {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ProviderRecord")
            .field("provider", &self.provider)
            .field("api_key", &redacted(&self.api_key))
            .field("headers", &"<redacted>")
            .field("catalog_provider_id", &self.catalog_provider_id)
            .finish_non_exhaustive()
    }
}

/// Input for creating or updating a provider. `api_key: None` keeps the stored key.
#[derive(Clone)]
pub struct SaveProviderInput<'a> {
    pub id: Option<ProviderId>,
    pub name: &'a str,
    pub protocol: ProviderProtocol,
    pub base_url: &'a str,
    pub api_key: Option<&'a str>,
    pub enabled: bool,
    pub headers: &'a Value,
    pub timeout_seconds: i32,
    pub discover_models: bool,
    pub allow_no_key: bool,
    pub catalog_provider_id: &'a str,
}

impl fmt::Debug for SaveProviderInput<'_> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SaveProviderInput")
            .field("id", &self.id)
            .field("name", &self.name)
            .field("protocol", &self.protocol)
            .field("base_url", &self.base_url)
            .field("api_key", &self.api_key.map(redacted))
            .field("enabled", &self.enabled)
            .finish_non_exhaustive()
    }
}

/// Stored model joined with its provider name and administrator-only metadata.
#[derive(Debug, Clone)]
pub struct ModelRecord {
    pub model: ModelDto,
    pub provider_protocol: ProviderProtocol,
    pub source: String,
    pub structured_output: bool,
    /// Advisory metadata: `catalog` (directory snapshot) and `overrides` (field → admin-owned).
    pub metadata: Value,
    pub last_test: Value,
}

/// Administrator-configured defaults for the provider Images API.
#[derive(Debug, Clone, Default, Deserialize, Serialize)]
pub struct ModelImageConfig {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub size: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quality: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_format: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub background: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub supports_edit: Option<bool>,
}

/// The administrator-visible subset of the stored provider reasoning configuration.
#[derive(Debug, Serialize)]
pub struct ModelReasoningMetadata<'a> {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub effort_parameter: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub effort_mapping: Option<&'a Map<String, Value>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reasoning_budget: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reasoning_budget_min: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reasoning_budget_max: Option<u32>,
}

impl<'a> From<&'a Value> for ModelReasoningMetadata<'a> {
    fn from(metadata: &'a Value) -> Self {
        let tokens = |key: &str| u32::try_from(metadata[key].as_u64()?).ok();
        Self {
            effort_parameter: metadata["effort_parameter"].as_str(),
            effort_mapping: metadata["effort_mapping"].as_object(),
            reasoning_budget: tokens("reasoning_budget"),
            reasoning_budget_min: tokens("reasoning_budget_min"),
            reasoning_budget_max: tokens("reasoning_budget_max"),
        }
    }
}

impl ModelRecord {
    /// Builds an unsaved model using the defaults for custom or remote entries.
    pub fn draft(
        provider_id: ProviderId,
        name: String,
        remote_model: String,
        source: &str,
    ) -> Self {
        Self {
            model: ModelDto {
                id: ModelId::nil(),
                provider_id,
                provider_name: None,
                provider_icon: None,
                icon: None,
                name,
                remote_model,
                kind: ModelKind::Chat,
                enabled: source != "remote",
                available: true,
                is_default: false,
                sort_order: 0,
                context_window: if source == "remote" { 0 } else { 64_000 },
                max_output_tokens: 0,
                supports_tools: false,
                supports_vision: false,
                supports_image_generation: false,
                reasoning_kind: ReasoningControlKind::Unknown,
                efforts: Vec::new(),
                default_effort: String::new(),
                reasoning_budget_min: None,
                reasoning_budget_max: None,
                reasoning_budget_default: None,
            },
            provider_protocol: ProviderProtocol::default(),
            source: source.to_owned(),
            structured_output: false,
            metadata: serde_json::json!({}),
            last_test: Value::Null,
        }
    }

    pub fn reasoning_metadata(&self) -> ModelReasoningMetadata<'_> {
        ModelReasoningMetadata::from(&self.metadata)
    }

    pub fn image_config(&self) -> ModelImageConfig {
        self.metadata
            .get("image_config")
            .and_then(|config| ModelImageConfig::deserialize(config).ok())
            .unwrap_or_default()
    }

    pub fn save_input(&self, creating: bool) -> SaveModelInput<'_> {
        let model = &self.model;
        SaveModelInput {
            id: (!creating).then_some(model.id),
            provider_id: model.provider_id,
            name: &model.name,
            remote_model: &model.remote_model,
            kind: model.kind,
            source: &self.source,
            enabled: model.enabled,
            available: model.available,
            is_default: model.is_default,
            context_window: model.context_window,
            max_output_tokens: model.max_output_tokens,
            supports_tools: model.supports_tools,
            supports_vision: model.supports_vision,
            supports_image_generation: model.supports_image_generation,
            structured_output: self.structured_output,
            reasoning_kind: model.reasoning_kind,
            efforts: &model.efforts,
            default_effort: &model.default_effort,
            metadata: &self.metadata,
        }
    }
}

/// Input for creating or updating a model. New models sort after explicitly ordered ones.
#[derive(Debug, Clone)]
pub struct SaveModelInput<'a> {
    pub id: Option<ModelId>,
    pub provider_id: ProviderId,
    pub name: &'a str,
    pub remote_model: &'a str,
    pub kind: ModelKind,
    pub source: &'a str,
    pub enabled: bool,
    pub available: bool,
    pub is_default: bool,
    pub context_window: i32,
    pub max_output_tokens: i32,
    pub supports_tools: bool,
    pub supports_vision: bool,
    pub supports_image_generation: bool,
    pub structured_output: bool,
    pub reasoning_kind: ReasoningControlKind,
    pub efforts: &'a [String],
    pub default_effort: &'a str,
    pub metadata: &'a Value,
}

/// Outcome of [`Store::sync_provider_models`].
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct ProviderSyncReport {
    pub imported: u64,
    pub refreshed: u64,
    pub marked_unavailable: u64,
}

/// Singleton web-search configuration (`search_settings`).
#[derive(Clone, PartialEq, Eq, FromRow)]
pub struct SearchSettings {
    pub enabled: bool,
    pub provider: String,
    pub base_url: String,
    pub api_key: String,
    pub max_results: i32,
    pub timeout_seconds: i32,
}

impl fmt::Debug for SearchSettings {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SearchSettings")
            .field("enabled", &self.enabled)
            .field("provider", &self.provider)
            .field("base_url", &self.base_url)
            .field("api_key", &redacted(&self.api_key))
            .field("max_results", &self.max_results)
            .field("timeout_seconds", &self.timeout_seconds)
            .finish()
    }
}

impl Store {
    // ── Providers ─────────────────────────────────────────────────────────────

    /// Lists every provider in creation order.
    pub async fn list_providers(&self) -> StoreResult<Vec<ProviderRecord>> {
        let rows = sqlx::query_as::<_, ProviderRecord>(&format!(
            "SELECT {PROVIDER_COLUMNS} FROM providers ORDER BY created_at ASC, id ASC"
        ))
        .fetch_all(&self.pool)
        .await?;
        Ok(rows)
    }

    /// Loads one provider.
    pub async fn get_provider(&self, provider_id: ProviderId) -> StoreResult<ProviderRecord> {
        let row = sqlx::query_as::<_, ProviderRecord>(&format!(
            "SELECT {PROVIDER_COLUMNS} FROM providers WHERE id = $1"
        ))
        .bind(provider_id)
        .fetch_optional(&self.pool)
        .await?
        .ok_or(StoreError::NotFound)?;
        Ok(row)
    }

    /// Creates or fully updates a provider, replacing its header map.
    pub async fn save_provider(&self, input: SaveProviderInput<'_>) -> StoreResult<ProviderRecord> {
        if let Some(provider_id) = input.id {
            return update_provider(&self.pool, provider_id, input).await;
        }
        validate_provider(&input)?;
        let base_url = input.base_url.trim().trim_end_matches('/');
        let row = sqlx::query_as::<_, ProviderRecord>(&format!(
            "INSERT INTO providers (
                 id, name, protocol, base_url, api_key, enabled, headers,
                 timeout_seconds, discover_models, allow_no_key, catalog_provider_id
             ) VALUES ($1, $2, $3::provider_protocol, $4, $5, $6, $7, $8, $9, $10, $11)
             RETURNING {PROVIDER_COLUMNS}"
        ))
        .bind(ProviderId::new_v7())
        .bind(input.name.trim())
        .bind(input.protocol)
        .bind(base_url)
        .bind(input.api_key.unwrap_or(""))
        .bind(input.enabled)
        .bind(input.headers)
        .bind(input.timeout_seconds)
        .bind(input.discover_models)
        .bind(input.allow_no_key)
        .bind(input.catalog_provider_id)
        .fetch_one(&self.pool)
        .await?;
        Ok(row)
    }

    /// Edits the latest provider configuration under a row lock.
    pub async fn edit_provider(
        &self,
        provider_id: ProviderId,
        edit: impl FnOnce(&mut ProviderRecord) -> StoreResult<()>,
    ) -> StoreResult<ProviderRecord> {
        let mut tx = self.pool.begin().await?;
        let row = sqlx::query_as::<_, ProviderRecord>(&format!(
            "SELECT {PROVIDER_COLUMNS} FROM providers WHERE id = $1 FOR UPDATE"
        ))
        .bind(provider_id)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or(StoreError::NotFound)?;
        let mut record = row;
        edit(&mut record)?;
        let current = &record.provider;
        let record = update_provider(
            &mut *tx,
            provider_id,
            SaveProviderInput {
                id: Some(provider_id),
                name: &current.name,
                protocol: current.protocol,
                base_url: &current.base_url,
                api_key: Some(&record.api_key),
                enabled: current.enabled,
                headers: &record.headers,
                timeout_seconds: current.timeout_seconds,
                discover_models: current.discover_models,
                allow_no_key: current.allow_no_key,
                catalog_provider_id: &record.catalog_provider_id,
            },
        )
        .await?;
        tx.commit().await?;
        Ok(record)
    }

    /// Deletes a provider; its models are removed and app-level model slots fall back to NULL.
    pub async fn delete_provider(&self, provider_id: ProviderId) -> StoreResult<()> {
        let deleted = sqlx::query("DELETE FROM providers WHERE id = $1")
            .bind(provider_id)
            .execute(&self.pool)
            .await?;
        if deleted.rows_affected() == 0 {
            return Err(StoreError::NotFound);
        }
        Ok(())
    }

    /// Persists the latest connection-test result of a provider.
    pub async fn save_provider_test(
        &self,
        provider_id: ProviderId,
        result: &Value,
    ) -> StoreResult<()> {
        let sanitized = sanitize_last_test(result, PROVIDER_LAST_TEST_KEYS);
        let updated = sqlx::query("UPDATE providers SET last_test = $2 WHERE id = $1")
            .bind(provider_id)
            .bind(&sanitized)
            .execute(&self.pool)
            .await?;
        if updated.rows_affected() == 0 {
            return Err(StoreError::NotFound);
        }
        Ok(())
    }

    /// Inserts the deployment-configured provider and default chat model only when no
    /// provider exists yet, so administrator edits always win over environment values.
    /// Returns `true` when a provider was created.
    pub async fn bootstrap_provider(
        &self,
        base_url: &str,
        api_key: &str,
        model_name: &str,
    ) -> StoreResult<bool> {
        let (base_url, model_name) = (base_url.trim().trim_end_matches('/'), model_name.trim());
        if base_url.is_empty() || api_key.is_empty() || model_name.is_empty() {
            return Ok(false);
        }

        let mut tx = self.pool.begin().await?;
        lock_model_catalog(&mut tx).await?;
        let exists: bool = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM providers)")
            .fetch_one(&mut *tx)
            .await?;
        if exists {
            return Ok(false);
        }

        let provider_id = ProviderId::new_v7();
        sqlx::query(
            "INSERT INTO providers (id, name, base_url, api_key)
             VALUES ($1, 'Default provider', $2, $3)",
        )
        .bind(provider_id)
        .bind(base_url)
        .bind(api_key)
        .execute(&mut *tx)
        .await?;

        // Capability options are not invented from a model's marketing name.
        sqlx::query(
            "INSERT INTO models (id, provider_id, name, remote_model, is_default)
             VALUES ($1, $2, $3, $3, true)",
        )
        .bind(ModelId::new_v7())
        .bind(provider_id)
        .bind(model_name)
        .execute(&mut *tx)
        .await?;

        tx.commit().await?;
        Ok(true)
    }

    // ── Models ────────────────────────────────────────────────────────────────

    /// Lists every model (all kinds, including unpublished ones) in global order.
    pub async fn list_models(&self) -> StoreResult<Vec<ModelRecord>> {
        let rows = sqlx::query_as::<_, ModelRecord>(&format!(
            "SELECT {MODEL_SELECT_COLUMNS}
             FROM models m JOIN providers p ON p.id = m.provider_id
             ORDER BY m.sort_order ASC, m.created_at ASC, m.id ASC"
        ))
        .fetch_all(&self.pool)
        .await?;
        Ok(rows)
    }

    /// Lists models of `kind` that clients may select, in global order.
    /// Image models must additionally support image generation.
    pub async fn list_published_models(&self, kind: ModelKind) -> StoreResult<Vec<ModelRecord>> {
        let rows = sqlx::query_as::<_, ModelRecord>(&format!(
            "SELECT {MODEL_SELECT_COLUMNS}
             FROM models m JOIN providers p ON p.id = m.provider_id
             WHERE {PUBLISHED_FILTER} AND m.kind = $1::model_kind
               AND ($1 <> 'image' OR m.supports_image_generation)
             ORDER BY m.sort_order ASC, m.created_at ASC, m.id ASC"
        ))
        .bind(kind)
        .fetch_all(&self.pool)
        .await?;
        Ok(rows)
    }

    /// Loads one model regardless of publication state.
    pub async fn get_model(&self, model_id: ModelId) -> StoreResult<ModelRecord> {
        let row = sqlx::query_as::<_, ModelRecord>(&format!(
            "SELECT {MODEL_SELECT_COLUMNS}
             FROM models m JOIN providers p ON p.id = m.provider_id
             WHERE m.id = $1"
        ))
        .bind(model_id)
        .fetch_optional(&self.pool)
        .await?
        .ok_or(StoreError::NotFound)?;
        Ok(row)
    }

    /// Loads a model only when it is a published model of `kind`.
    pub async fn get_published_model(
        &self,
        model_id: ModelId,
        kind: ModelKind,
    ) -> StoreResult<ModelRecord> {
        let row = sqlx::query_as::<_, ModelRecord>(&format!(
            "SELECT {MODEL_SELECT_COLUMNS}
             FROM models m JOIN providers p ON p.id = m.provider_id
             WHERE m.id = $1 AND {PUBLISHED_FILTER} AND m.kind = $2::model_kind"
        ))
        .bind(model_id)
        .bind(kind)
        .fetch_optional(&self.pool)
        .await?
        .ok_or(StoreError::InvalidInput(ErrorCode::ModelUnavailable))?;
        Ok(row)
    }

    /// Resolves the chat model for a new ordinary conversation: the caller's preferred model
    /// while it stays published, then the administrator default, then the first published
    /// chat model in global order.
    pub async fn resolve_chat_model(&self, preferred: Option<ModelId>) -> StoreResult<ModelRecord> {
        let row = sqlx::query_as::<_, ModelRecord>(&format!(
            "SELECT {MODEL_SELECT_COLUMNS}
             FROM models m JOIN providers p ON p.id = m.provider_id
             WHERE {PUBLISHED_FILTER} AND m.kind = 'chat'::model_kind
             ORDER BY COALESCE(m.id = $1, false) DESC, m.is_default DESC,
                      m.sort_order ASC, m.created_at ASC, m.id ASC
             LIMIT 1"
        ))
        .bind(preferred)
        .fetch_optional(&self.pool)
        .await?
        .ok_or(StoreError::InvalidInput(
            ErrorCode::DefaultChatModelRequired,
        ))?;
        Ok(row)
    }

    /// Resolves the chat model for Bot admission. The administrator's Bot model is
    /// authoritative: an unpublished choice fails explicitly instead of falling back,
    /// and an empty choice follows the published default chat model.
    pub async fn resolve_bot_chat_model(&self) -> StoreResult<ModelRecord> {
        let configured: Option<ModelId> =
            sqlx::query_scalar("SELECT bot_model_id FROM app_settings WHERE id = true")
                .fetch_one(&self.pool)
                .await?;
        match configured {
            Some(model_id) => self.get_published_model(model_id, ModelKind::Chat).await,
            None => self.resolve_chat_model(None).await,
        }
    }

    /// Creates or updates a model. Setting `is_default` atomically demotes the previous default.
    pub async fn save_model(&self, input: SaveModelInput<'_>) -> StoreResult<ModelRecord> {
        let mut tx = self.pool.begin().await?;
        lock_model_catalog(&mut tx).await?;
        let id = write_model(&mut tx, input).await?;
        let record = load_model(&mut tx, id).await?;
        tx.commit().await?;
        Ok(record)
    }

    /// Applies a change to the current model under the same lock as model order and sync.
    pub async fn edit_model(
        &self,
        model_id: ModelId,
        provider_id: Option<ProviderId>,
        edit: impl FnOnce(&mut ModelRecord, &ProviderRecord) -> StoreResult<()>,
    ) -> StoreResult<ModelRecord> {
        let mut tx = self.pool.begin().await?;
        lock_model_catalog(&mut tx).await?;
        let mut record = load_model(&mut tx, model_id).await?;
        let provider =
            load_provider(&mut tx, provider_id.unwrap_or(record.model.provider_id)).await?;
        edit(&mut record, &provider)?;
        write_model(&mut tx, record.save_input(false)).await?;
        let record = load_model(&mut tx, model_id).await?;
        tx.commit().await?;
        Ok(record)
    }

    /// Deletes a model; slots referencing it (settings, preferences, threads) fall back to NULL.
    pub async fn delete_model(&self, model_id: ModelId) -> StoreResult<()> {
        let deleted = sqlx::query("DELETE FROM models WHERE id = $1")
            .bind(model_id)
            .execute(&self.pool)
            .await?;
        if deleted.rows_affected() == 0 {
            return Err(StoreError::NotFound);
        }
        Ok(())
    }

    /// Persists the latest connection-test result of a model.
    pub async fn save_model_test(&self, model_id: ModelId, result: &Value) -> StoreResult<()> {
        let sanitized = sanitize_last_test(result, MODEL_LAST_TEST_KEYS);
        let updated = sqlx::query("UPDATE models SET last_test = $2 WHERE id = $1")
            .bind(model_id)
            .bind(&sanitized)
            .execute(&self.pool)
            .await?;
        if updated.rows_affected() == 0 {
            return Err(StoreError::NotFound);
        }
        Ok(())
    }

    /// Applies the global published chat-model order and default (`PUT /models/order`).
    ///
    /// `ordered` must list exactly the currently published chat models; any drift since the
    /// administrator opened the editor fails with [`ErrorCode::ModelOrderChanged`]. The
    /// default must be one of them. Unpublished models keep their position.
    pub async fn save_model_order(
        &self,
        ordered: &[ModelId],
        default_model: Option<ModelId>,
    ) -> StoreResult<()> {
        let mut tx = self.pool.begin().await?;
        lock_model_catalog(&mut tx).await?;

        let current: Vec<ModelId> = sqlx::query_scalar(&format!(
            "SELECT m.id
             FROM models m JOIN providers p ON p.id = m.provider_id
             WHERE {PUBLISHED_FILTER} AND m.kind = 'chat'::model_kind
             FOR UPDATE OF m"
        ))
        .fetch_all(&mut *tx)
        .await?;

        let current_set: HashSet<ModelId> = current.iter().copied().collect();
        let ordered_set: HashSet<ModelId> = ordered.iter().copied().collect();
        if ordered.len() != current.len() || ordered_set != current_set {
            return Err(StoreError::Conflict(ErrorCode::ModelOrderChanged));
        }
        let default_valid = match default_model {
            Some(id) => current_set.contains(&id),
            None => current.is_empty(),
        };
        if !default_valid {
            return Err(StoreError::InvalidInput(ErrorCode::ModelSelectionInvalid));
        }

        clear_default_chat_model(&mut tx).await?;
        sqlx::query(
            "UPDATE models m
             SET sort_order = (o.pos - 1)::integer,
                 is_default = COALESCE(m.id = $2, false)
             FROM unnest($1::uuid[]) WITH ORDINALITY AS o(id, pos)
             WHERE m.id = o.id",
        )
        .bind(ordered)
        .bind(default_model)
        .execute(&mut *tx)
        .await?;

        tx.commit().await?;
        Ok(())
    }

    /// Applies advisory metadata atomically to the provider's current models.
    pub async fn refresh_provider_model_metadata(
        &self,
        provider_id: ProviderId,
        apply: impl Fn(&mut ModelRecord, &ProviderRecord) -> bool,
    ) -> StoreResult<(usize, usize)> {
        let mut tx = self.pool.begin().await?;
        lock_model_catalog(&mut tx).await?;
        let provider = load_provider(&mut tx, provider_id).await?;
        let models = load_provider_models(&mut tx, provider_id).await?;
        let mut matched = 0;
        let total = models.len();
        for mut model in models {
            if apply(&mut model, &provider) {
                write_model(&mut tx, model.save_input(false)).await?;
                matched += 1;
            }
        }
        tx.commit().await?;
        Ok((matched, total - matched))
    }

    /// Reconciles remote availability and optionally enriches matching rows.
    /// Imported models are disabled and missing remote rows stay in the catalog.
    pub async fn sync_provider_models(
        &self,
        probed: &ProviderRecord,
        remote: &[String],
        apply: impl Fn(&mut ModelRecord, &ProviderRecord),
    ) -> StoreResult<ProviderSyncReport> {
        let provider_id = probed.provider.id;
        let mut tx = self.pool.begin().await?;
        lock_model_catalog(&mut tx).await?;
        let provider = load_provider(&mut tx, provider_id).await?;
        if !provider.provider.discover_models
            || provider.provider.base_url != probed.provider.base_url
            || provider.provider.protocol != probed.provider.protocol
            || provider.api_key != probed.api_key
            || provider.headers != probed.headers
        {
            return Err(StoreError::InvalidInput(ErrorCode::ProviderSyncFailed));
        }

        let mut report = ProviderSyncReport::default();
        let seen: HashSet<&str> = remote.iter().map(String::as_str).collect();
        let mut stored = HashSet::new();
        for mut model in load_provider_models(&mut tx, provider_id).await? {
            if seen.contains(model.model.remote_model.as_str()) {
                if stored.insert(model.model.remote_model.clone()) {
                    report.refreshed += 1;
                }
                model.model.available = true;
                apply(&mut model, &provider);
            } else if model.source == "remote" && model.model.available {
                model.model.available = false;
                report.marked_unavailable += 1;
            } else {
                continue;
            }
            write_model(&mut tx, model.save_input(false)).await?;
        }
        for remote_id in remote {
            if !stored.insert(remote_id.clone()) {
                continue;
            }
            let mut model =
                ModelRecord::draft(provider_id, remote_id.clone(), remote_id.clone(), "remote");
            apply(&mut model, &provider);
            write_model(&mut tx, model.save_input(true)).await?;
            report.imported += 1;
        }
        sqlx::query("UPDATE providers SET last_synced_at = now() WHERE id = $1")
            .bind(provider_id)
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        Ok(report)
    }

    /// Reads the singleton web-search settings, creating the row with defaults if missing.
    pub async fn get_search_settings(&self) -> StoreResult<SearchSettings> {
        let row = sqlx::query_as::<_, SearchSettings>(
            "INSERT INTO search_settings (id) VALUES (true)
             ON CONFLICT (id) DO UPDATE SET id = EXCLUDED.id
             RETURNING enabled, provider, base_url, api_key, max_results, timeout_seconds",
        )
        .fetch_one(&self.pool)
        .await?;
        Ok(row)
    }

    /// Persists the singleton web-search settings.
    pub async fn save_search_settings(
        &self,
        settings: &SearchSettings,
    ) -> StoreResult<SearchSettings> {
        if !(1..=20).contains(&settings.max_results)
            || !(3..=60).contains(&settings.timeout_seconds)
        {
            return Err(StoreError::InvalidInput(ErrorCode::BadRequest));
        }
        let row = sqlx::query_as::<_, SearchSettings>(
            "INSERT INTO search_settings (
                 id, enabled, provider, base_url, api_key, max_results, timeout_seconds, updated_at
             ) VALUES (true, $1, $2, $3, $4, $5, $6, now())
             ON CONFLICT (id) DO UPDATE SET
                 enabled = EXCLUDED.enabled,
                 provider = EXCLUDED.provider,
                 base_url = EXCLUDED.base_url,
                 api_key = EXCLUDED.api_key,
                 max_results = EXCLUDED.max_results,
                 timeout_seconds = EXCLUDED.timeout_seconds,
                 updated_at = now()
             RETURNING enabled, provider, base_url, api_key, max_results, timeout_seconds",
        )
        .bind(settings.enabled)
        .bind(&settings.provider)
        .bind(&settings.base_url)
        .bind(&settings.api_key)
        .bind(settings.max_results)
        .bind(settings.timeout_seconds)
        .fetch_one(&self.pool)
        .await?;
        Ok(row)
    }
}

async fn load_provider(
    tx: &mut Transaction<'_, Postgres>,
    provider_id: ProviderId,
) -> StoreResult<ProviderRecord> {
    let row = sqlx::query_as::<_, ProviderRecord>(&format!(
        "SELECT {PROVIDER_COLUMNS} FROM providers WHERE id = $1 FOR UPDATE"
    ))
    .bind(provider_id)
    .fetch_optional(&mut **tx)
    .await?
    .ok_or(StoreError::NotFound)?;
    Ok(row)
}

async fn load_model(
    tx: &mut Transaction<'_, Postgres>,
    model_id: ModelId,
) -> StoreResult<ModelRecord> {
    let row = sqlx::query_as::<_, ModelRecord>(&format!(
        "SELECT {MODEL_SELECT_COLUMNS} FROM models m JOIN providers p ON p.id = m.provider_id
         WHERE m.id = $1"
    ))
    .bind(model_id)
    .fetch_optional(&mut **tx)
    .await?
    .ok_or(StoreError::NotFound)?;
    Ok(row)
}

async fn load_provider_models(
    tx: &mut Transaction<'_, Postgres>,
    provider_id: ProviderId,
) -> StoreResult<Vec<ModelRecord>> {
    let rows = sqlx::query_as::<_, ModelRecord>(&format!(
        "SELECT {MODEL_SELECT_COLUMNS} FROM models m JOIN providers p ON p.id = m.provider_id
         WHERE m.provider_id = $1"
    ))
    .bind(provider_id)
    .fetch_all(&mut **tx)
    .await?;
    Ok(rows)
}

async fn write_model(
    tx: &mut Transaction<'_, Postgres>,
    input: SaveModelInput<'_>,
) -> StoreResult<ModelId> {
    validate_model(&input)?;
    let source = if input.source.is_empty() {
        "custom"
    } else {
        input.source
    };
    let mut metadata = input.metadata.clone();
    let storage_context_window = encode_context_window(input.context_window, &mut metadata);

    if input.is_default {
        clear_default_chat_model(tx).await?;
    }

    let model_id = if let Some(model_id) = input.id {
        let updated = sqlx::query(
            "UPDATE models
                 SET provider_id = $2, name = $3, remote_model = $4, kind = $5::model_kind,
                     source = $6, enabled = $7, available = $8, is_default = $9,
                     context_window = $10, max_output_tokens = $11, supports_tools = $12,
                     supports_vision = $13, supports_image_generation = $14,
                     structured_output = $15, reasoning_kind = $16::reasoning_control_kind,
                     efforts = $17, default_effort = $18, metadata = $19
                 WHERE id = $1",
        )
        .bind(model_id)
        .bind(input.provider_id)
        .bind(input.name.trim())
        .bind(input.remote_model.trim())
        .bind(input.kind)
        .bind(source)
        .bind(input.enabled)
        .bind(input.available)
        .bind(input.is_default)
        .bind(storage_context_window)
        .bind(input.max_output_tokens)
        .bind(input.supports_tools)
        .bind(input.supports_vision)
        .bind(input.supports_image_generation)
        .bind(input.structured_output)
        .bind(input.reasoning_kind)
        .bind(Json(input.efforts))
        .bind(input.default_effort)
        .bind(&metadata)
        .execute(&mut **tx)
        .await
        .map_err(|e| {
            StoreError::map_foreign_key_violation(e, ErrorCode::ProviderConfigurationInvalid)
        })?;
        if updated.rows_affected() == 0 {
            return Err(StoreError::NotFound);
        }
        model_id
    } else {
        let model_id = ModelId::new_v7();
        sqlx::query(
            "INSERT INTO models (
                     id, provider_id, name, remote_model, kind, source, enabled, available,
                     is_default, context_window, max_output_tokens, supports_tools,
                     supports_vision, supports_image_generation, structured_output,
                     reasoning_kind, efforts, default_effort, metadata
                 ) VALUES (
                     $1, $2, $3, $4, $5::model_kind, $6, $7, $8,
                     $9, $10, $11, $12,
                     $13, $14, $15,
                     $16::reasoning_control_kind, $17, $18, $19
                 )",
        )
        .bind(model_id)
        .bind(input.provider_id)
        .bind(input.name.trim())
        .bind(input.remote_model.trim())
        .bind(input.kind)
        .bind(source)
        .bind(input.enabled)
        .bind(input.available)
        .bind(input.is_default)
        .bind(storage_context_window)
        .bind(input.max_output_tokens)
        .bind(input.supports_tools)
        .bind(input.supports_vision)
        .bind(input.supports_image_generation)
        .bind(input.structured_output)
        .bind(input.reasoning_kind)
        .bind(Json(input.efforts))
        .bind(input.default_effort)
        .bind(&metadata)
        .execute(&mut **tx)
        .await
        .map_err(|e| {
            StoreError::map_foreign_key_violation(e, ErrorCode::ProviderConfigurationInvalid)
        })?;
        model_id
    };

    Ok(model_id)
}

async fn lock_model_catalog(tx: &mut Transaction<'_, Postgres>) -> StoreResult<()> {
    sqlx::query("SELECT pg_advisory_xact_lock($1)")
        .bind(MODEL_CATALOG_LOCK)
        .execute(&mut **tx)
        .await?;
    Ok(())
}

/// Frees the single default-chat slot guarded by `models_one_default_chat_idx`.
async fn clear_default_chat_model(tx: &mut Transaction<'_, Postgres>) -> StoreResult<()> {
    sqlx::query(
        "UPDATE models SET is_default = false WHERE is_default AND kind = 'chat'::model_kind",
    )
    .execute(&mut **tx)
    .await?;
    Ok(())
}

fn redacted(secret: &str) -> &'static str {
    if secret.is_empty() {
        "<empty>"
    } else {
        "<redacted>"
    }
}

async fn update_provider(
    executor: impl PgExecutor<'_>,
    provider_id: ProviderId,
    input: SaveProviderInput<'_>,
) -> StoreResult<ProviderRecord> {
    validate_provider(&input)?;
    let row = sqlx::query_as::<_, ProviderRecord>(&format!(
        "UPDATE providers
         SET name = $2, protocol = $3::provider_protocol, base_url = $4,
             api_key = COALESCE($5, api_key), enabled = $6, headers = $7,
             timeout_seconds = $8, discover_models = $9, allow_no_key = $10,
             catalog_provider_id = $11
         WHERE id = $1
         RETURNING {PROVIDER_COLUMNS}"
    ))
    .bind(provider_id)
    .bind(input.name.trim())
    .bind(input.protocol)
    .bind(input.base_url.trim().trim_end_matches('/'))
    .bind(input.api_key)
    .bind(input.enabled)
    .bind(input.headers)
    .bind(input.timeout_seconds)
    .bind(input.discover_models)
    .bind(input.allow_no_key)
    .bind(input.catalog_provider_id)
    .fetch_optional(executor)
    .await?
    .ok_or(StoreError::NotFound)?;
    Ok(row)
}

fn validate_provider(input: &SaveProviderInput<'_>) -> StoreResult<()> {
    let headers_valid = input
        .headers
        .as_object()
        .is_some_and(|map| map.values().all(Value::is_string));
    if input.name.trim().is_empty()
        || input.base_url.trim().is_empty()
        || !(5..=3600).contains(&input.timeout_seconds)
        || !headers_valid
    {
        return Err(StoreError::InvalidInput(
            ErrorCode::ProviderConfigurationInvalid,
        ));
    }
    Ok(())
}

fn validate_model(input: &SaveModelInput<'_>) -> StoreResult<()> {
    if input.name.trim().is_empty()
        || input.remote_model.trim().is_empty()
        || input.context_window < 0
        || input.max_output_tokens < 0
        || !input.metadata.is_object()
    {
        return Err(StoreError::InvalidInput(ErrorCode::ModelFieldsRequired));
    }
    if input.is_default && input.kind != ModelKind::Chat {
        return Err(StoreError::InvalidInput(ErrorCode::ModelKindInvalid));
    }
    if !input.default_effort.is_empty()
        && !input
            .efforts
            .iter()
            .any(|effort| effort == input.default_effort)
    {
        return Err(StoreError::InvalidInput(ErrorCode::ReasoningUnsupported));
    }
    Ok(())
}

impl<'r> FromRow<'r, PgRow> for ModelRecord {
    /// Decodes a row selected with [`MODEL_SELECT_COLUMNS`], deriving the brand icons and
    /// the context window from its provider and metadata.
    fn from_row(row: &'r PgRow) -> sqlx::Result<Self> {
        let mut model = ModelDto::from_row(row)?;
        let mut metadata: Value = row.try_get("metadata")?;
        model.context_window = decode_context_window(row.try_get("context_window")?, &mut metadata);
        model.provider_icon = brands::provider_brand_icon(
            row.try_get("provider_name")?,
            row.try_get("catalog_provider_id")?,
            row.try_get("base_url")?,
        )
        .map(str::to_owned);
        model.icon =
            brands::model_brand_icon(&metadata["catalog"], &model.remote_model).map(str::to_owned);

        Ok(Self {
            model,
            provider_protocol: row.try_get("provider_protocol")?,
            source: row.try_get("source")?,
            structured_output: row.try_get("structured_output")?,
            metadata,
            last_test: row.try_get("last_test")?,
        })
    }
}

fn encode_context_window(context_window: i32, metadata: &mut Value) -> i32 {
    if context_window == 0 {
        if let Some(obj) = metadata.as_object_mut() {
            obj.insert(
                UNKNOWN_CONTEXT_WINDOW_META_KEY.to_owned(),
                Value::Bool(true),
            );
        }
        UNKNOWN_CONTEXT_WINDOW_STORAGE
    } else {
        if let Some(obj) = metadata.as_object_mut() {
            obj.remove(UNKNOWN_CONTEXT_WINDOW_META_KEY);
        }
        context_window
    }
}

fn decode_context_window(stored: i32, metadata: &mut Value) -> i32 {
    let is_unknown = metadata
        .as_object_mut()
        .and_then(|obj| obj.remove(UNKNOWN_CONTEXT_WINDOW_META_KEY))
        .and_then(|value| value.as_bool())
        == Some(true);
    if is_unknown { 0 } else { stored }
}

fn sanitize_last_test(raw: &Value, allowed_keys: &[&str]) -> Value {
    let Some(obj) = raw.as_object() else {
        return Value::Object(Map::new());
    };
    let mut out = Map::new();
    for &key in allowed_keys {
        if let Some(value) = obj.get(key) {
            out.insert(key.to_owned(), value.clone());
        }
    }
    Value::Object(out)
}
