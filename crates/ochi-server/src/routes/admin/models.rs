//! Published models: CRUD, ordering and connection tests.

use std::collections::HashSet;
use std::sync::Arc;

use axum::Json;
use axum::extract::{Extension, Path, State};
use axum::http::StatusCode;
use chrono::Utc;
use ochi_engine::models::provider_config_from_records;
use ochi_llm::auxiliary::{embed_texts, test_completion};
use ochi_llm::trace::TraceContext;
use ochi_protocol::api::{CursorPage, ModelDto};
use ochi_protocol::domain::{ModelKind, ReasoningControlKind};
use ochi_protocol::i18n::ErrorCode;
use ochi_protocol::ids::{ModelId, ProviderId, UserId};
use ochi_store::providers::{ModelImageConfig, ModelRecord, ProviderRecord};
use ochi_store::{StoreError, StoreResult};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::error::{ApiError, ApiResult};
use crate::extractors::{AdminUser, ApiJson};
use crate::routes::util::non_empty;
use crate::state::AppState;

use super::catalog::{self, Catalog, CatalogClient, CatalogSelection, apply_auto_image_family};
use super::images::{self, ImageConfigPatch};
use super::{clean_text, localized, page};

const FALLBACK_CONTEXT_WINDOW: i32 = 64_000;

#[derive(Serialize)]
pub(super) struct AdminModelDto {
    #[serde(flatten)]
    model: ModelDto,
    source: String,
    structured_output: bool,
    catalog: Value,
    metadata: Value,
    metadata_overrides: Value,
    image_config: ModelImageConfig,
    last_test: Value,
}

impl AdminModelDto {
    pub(super) fn for_user(record: ModelRecord, user_id: UserId) -> Self {
        let metadata = json!(record.reasoning_metadata());
        let image_config = catalog::image_config(&record);
        Self {
            model: record.model,
            source: record.source,
            structured_output: record.structured_output,
            catalog: record.metadata["catalog"].clone(),
            metadata,
            metadata_overrides: record.metadata["overrides"].clone(),
            image_config,
            last_test: images::visible_model_test(&record.last_test, user_id),
        }
    }
}

#[derive(Deserialize)]
pub(super) struct ModelBody {
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    provider_id: Option<ProviderId>,
    #[serde(default)]
    remote_model: Option<String>,
    #[serde(default)]
    kind: Option<ModelKind>,
    #[serde(default)]
    enabled: Option<bool>,
    #[serde(default)]
    available: Option<bool>,
    #[serde(default)]
    is_default: Option<bool>,
    #[serde(default)]
    context_window: Option<i32>,
    #[serde(default)]
    max_output_tokens: Option<i32>,
    #[serde(default)]
    supports_tools: Option<bool>,
    #[serde(default)]
    supports_vision: Option<bool>,
    #[serde(default)]
    supports_image_generation: Option<bool>,
    #[serde(default)]
    structured_output: Option<bool>,
    #[serde(default)]
    reasoning_kind: Option<ReasoningControlKind>,
    #[serde(default)]
    efforts: Option<Vec<String>>,
    #[serde(default)]
    default_effort: Option<String>,
    #[serde(default)]
    metadata: Option<Value>,
    image_config: Option<ImageConfigPatch>,
    catalog_selection: Option<CatalogSelection>,
}

pub(super) async fn list_models(
    State(state): State<AppState>,
    admin: AdminUser,
) -> ApiResult<Json<CursorPage<AdminModelDto>>> {
    let records = state.store.list_models().await?;
    Ok(page(
        records
            .into_iter()
            .map(|record| AdminModelDto::for_user(record, admin.user.id))
            .collect(),
    ))
}

/// Applies catalog defaults first, then fields explicitly supplied by the administrator.
pub(super) fn apply_model_body(
    record: &mut ModelRecord,
    provider: &ProviderRecord,
    body: ModelBody,
    catalog: Option<&Result<Arc<Catalog>, ErrorCode>>,
) -> StoreResult<()> {
    let previous_provider = record.model.provider_id;
    let previous_remote = record.model.remote_model.clone();
    if let Some(remote_model) = body.remote_model {
        record.model.remote_model = clean_text(&remote_model);
    }
    record.model.provider_id = provider.provider.id;
    if (previous_provider != record.model.provider_id
        || previous_remote != record.model.remote_model)
        && let Some(metadata) = record.metadata.as_object_mut()
    {
        metadata.remove("catalog");
        if metadata.remove("catalog_reasoning").is_some()
            && metadata
                .get("overrides")
                .and_then(|overrides| overrides["reasoning"].as_bool())
                != Some(true)
        {
            metadata.remove("effort_parameter");
            metadata.remove("effort_mapping");
            record.model.reasoning_kind = ReasoningControlKind::Unknown;
            record.model.efforts.clear();
            record.model.default_effort.clear();
        }
    }
    if let Some(is_default) = body.is_default {
        record.model.is_default = is_default;
    }
    if let Some(supplied) = body
        .metadata
        .as_ref()
        .and_then(|metadata| metadata["overrides"].as_object())
    {
        for (key, value) in supplied {
            if value.as_bool() == Some(true) {
                if !record.metadata["overrides"].is_object() {
                    record.metadata["overrides"] = json!({});
                }
                record.metadata["overrides"][key] = json!(true);
            }
        }
    }
    if let Some(selection) = body.catalog_selection {
        match catalog {
            Some(Ok(catalog)) => catalog.apply_selection(record, provider, &selection)?,
            Some(Err(_))
                if matches!(selection, CatalogSelection::Auto)
                    && apply_auto_image_family(record) => {}
            Some(Err(code)) => return Err(StoreError::InvalidInput(*code)),
            None => return Err(StoreError::InvalidInput(ErrorCode::CatalogUnavailable)),
        }
    }

    let overrides = [
        ("name", body.name.is_some()),
        ("kind", body.kind.is_some()),
        ("context_window", body.context_window.is_some_and(|n| n > 0)),
        ("max_output_tokens", body.max_output_tokens.is_some()),
        ("supports_tools", body.supports_tools.is_some()),
        ("supports_vision", body.supports_vision.is_some()),
        (
            "supports_image_generation",
            body.supports_image_generation.is_some(),
        ),
        ("structured_output", body.structured_output.is_some()),
        (
            "reasoning",
            body.reasoning_kind.is_some()
                || body.efforts.is_some()
                || body.default_effort.is_some()
                || body.metadata.as_ref().is_some_and(|metadata| {
                    [
                        "effort_parameter",
                        "effort_mapping",
                        "effort_value",
                        "reasoning_budget",
                        "reasoning_budget_min",
                        "reasoning_budget_max",
                    ]
                    .iter()
                    .any(|key| metadata.get(key).is_some())
                }),
        ),
    ];
    if let Some(metadata) = body.metadata {
        let Value::Object(metadata) = metadata else {
            return Err(StoreError::InvalidInput(ErrorCode::ModelFieldsRequired));
        };
        for (key, value) in metadata {
            if !matches!(
                key.as_str(),
                "catalog"
                    | "catalog_reasoning"
                    | "image_config"
                    | "overrides"
                    | "context_window_unknown"
            ) {
                record.metadata[&key] = value;
            }
        }
    }
    if overrides.iter().any(|(_, touched)| *touched) {
        if !record.metadata["overrides"].is_object() {
            record.metadata["overrides"] = json!({});
        }
        for (key, touched) in overrides {
            if touched {
                record.metadata["overrides"][key] = json!(true);
            }
        }
    }

    let model = &mut record.model;
    if let Some(name) = body.name {
        model.name = clean_text(&name);
    }
    if let Some(kind) = body.kind {
        model.kind = kind;
    }
    if let Some(enabled) = body.enabled {
        model.enabled = enabled;
    }
    if let Some(available) = body.available {
        model.available = available;
    }
    if let Some(context) = body.context_window {
        model.context_window = if context > 0 {
            context
        } else {
            FALLBACK_CONTEXT_WINDOW
        };
    }
    if let Some(output) = body.max_output_tokens {
        model.max_output_tokens = output;
    }
    if let Some(tools) = body.supports_tools {
        model.supports_tools = tools;
    }
    if let Some(vision) = body.supports_vision {
        model.supports_vision = vision;
    }
    if let Some(image) = body.supports_image_generation {
        model.supports_image_generation = image;
    }
    if let Some(structured) = body.structured_output {
        record.structured_output = structured;
    }
    if let Some(reasoning) = body.reasoning_kind {
        model.reasoning_kind = reasoning;
    }
    if let Some(efforts) = body.efforts {
        model.efforts = efforts;
    }
    if let Some(default) = body.default_effort {
        model.default_effort = clean_text(&default);
    }
    images::apply_config(record, body.image_config)?;
    Ok(())
}

pub(super) async fn create_model(
    State(state): State<AppState>,
    admin: AdminUser,
    Extension(catalog): Extension<CatalogClient>,
    ApiJson(body): ApiJson<ModelBody>,
) -> ApiResult<(StatusCode, Json<AdminModelDto>)> {
    let provider_id = body
        .provider_id
        .ok_or_else(|| ApiError::new(ErrorCode::ModelFieldsRequired))?;
    let provider = state.store.get_provider(provider_id).await?;
    let remote = body.remote_model.as_deref().map_or_default(clean_text);
    let name = if body.catalog_selection.is_some() {
        remote.clone()
    } else {
        String::new()
    };
    let catalog = if body.catalog_selection.is_some() {
        Some(catalog.load().await)
    } else {
        None
    };
    let mut record = ModelRecord::draft(provider_id, name, remote, "custom");
    apply_model_body(&mut record, &provider, body, catalog.as_ref())?;
    let record = state.store.save_model(record.save_input(true)).await?;
    Ok((
        StatusCode::CREATED,
        Json(AdminModelDto::for_user(record, admin.user.id)),
    ))
}

pub(super) async fn patch_model(
    State(state): State<AppState>,
    admin: AdminUser,
    Extension(catalog): Extension<CatalogClient>,
    Path(model_id): Path<ModelId>,
    ApiJson(body): ApiJson<ModelBody>,
) -> ApiResult<Json<AdminModelDto>> {
    let catalog = if body.catalog_selection.is_some() {
        Some(catalog.load().await)
    } else {
        None
    };
    let record = state
        .store
        .edit_model(model_id, body.provider_id, |record, provider| {
            apply_model_body(record, provider, body, catalog.as_ref())
        })
        .await?;
    Ok(Json(AdminModelDto::for_user(record, admin.user.id)))
}

pub(super) async fn delete_model(
    State(state): State<AppState>,
    _admin: AdminUser,
    Path(model_id): Path<ModelId>,
) -> ApiResult<StatusCode> {
    state.store.delete_model(model_id).await?;
    Ok(StatusCode::NO_CONTENT)
}

pub(super) async fn test_model(
    State(state): State<AppState>,
    admin: AdminUser,
    Path(model_id): Path<ModelId>,
) -> ApiResult<Json<Value>> {
    let model = state.store.get_model(model_id).await?;
    let provider = state.store.get_provider(model.model.provider_id).await?;
    if model.model.kind == ModelKind::Image {
        return images::test_model(&state, &admin, &provider, &model).await;
    }
    let config = state.engine.traces().attach(provider_config_from_records(
        &provider,
        &model,
        &model.model.default_effort,
    ));

    let outcome = if model.model.kind == ModelKind::Embedding {
        embed_texts(
            &config,
            &["connection check".to_owned()],
            TraceContext::with_purpose("test_connection"),
            None,
        )
        .await
        .map(|_| ())
    } else {
        test_completion(&config, None).await
    };

    let checked_at = Utc::now();
    let result = match outcome {
        Ok(()) => json!({
            "ok": true,
            "checked_at": checked_at,
            "parameter_accepted": !config.effort.is_empty(),
        }),
        Err(err) => {
            let code = err.error_code();
            json!({
                "ok": false,
                "checked_at": checked_at,
                "parameter_accepted": false,
                "error": localized(code, None, admin.locale),
                "error_code": code,
                "detail": err.display_message(),
            })
        }
    };
    state.store.save_model_test(model_id, &result).await?;
    Ok(Json(result))
}

#[derive(Deserialize)]
pub(super) struct ModelOrderBody {
    model_ids: Vec<ModelId>,
    #[serde(default)]
    default_model_id: Option<String>,
}

pub(super) async fn save_model_order(
    State(state): State<AppState>,
    _admin: AdminUser,
    ApiJson(body): ApiJson<ModelOrderBody>,
) -> ApiResult<StatusCode> {
    let default_model = match non_empty(body.default_model_id.as_deref()) {
        None => None,
        Some(raw) => Some(
            raw.parse::<ModelId>()
                .map_err(|_| ApiError::new(ErrorCode::ModelSelectionInvalid))?,
        ),
    };

    // The page lists every model; only published chat models participate in the order.
    let published: HashSet<ModelId> = state
        .store
        .list_published_models(ModelKind::Chat)
        .await?
        .into_iter()
        .map(|record| record.model.id)
        .collect();
    let mut seen = HashSet::new();
    let ordered: Vec<ModelId> = body
        .model_ids
        .into_iter()
        .filter(|id| published.contains(id) && seen.insert(*id))
        .collect();

    state
        .store
        .save_model_order(&ordered, default_model)
        .await?;
    Ok(StatusCode::NO_CONTENT)
}
