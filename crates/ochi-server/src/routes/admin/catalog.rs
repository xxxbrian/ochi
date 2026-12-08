//! Advisory models.dev directory and the administrator operations that use it.

use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::Json;
use axum::extract::{Extension, Path, Query, State};
use chrono::Utc;
use ochi_protocol::domain::{ModelKind, ProviderProtocol, ReasoningControlKind};
use ochi_protocol::i18n::ErrorCode;
use ochi_protocol::ids::{ModelId, ProviderId};
use ochi_store::providers::{
    ModelImageConfig, ModelRecord, ProviderRecord, known_provider_id, model_vendor,
};
use ochi_store::{StoreError, StoreResult};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::sync::Mutex;
use url::Url;

use crate::error::{ApiError, ApiResult};
use crate::extractors::{AdminUser, ApiJson};
use crate::state::AppState;

use super::AdminModelDto;

const DIRECTORY_URL: &str = "https://models.dev/api.json";
const DIRECTORY_TTL: Duration = Duration::from_hours(6);
const RETRY_DELAY: Duration = Duration::from_secs(60);
const DIRECTORY_MAX_BYTES: usize = 20 << 20;

/// Uses a transport dedicated to the public directory, with no configured provider credentials.
#[derive(Clone)]
pub(super) struct CatalogClient {
    url: String,
    cache: Arc<Mutex<Cache>>,
}

#[derive(Default)]
struct Cache {
    result: Option<Result<Arc<Catalog>, ErrorCode>>,
    retry_at: Option<Instant>,
}

impl Default for CatalogClient {
    fn default() -> Self {
        Self {
            url: DIRECTORY_URL.to_owned(),
            cache: Arc::default(),
        }
    }
}

impl CatalogClient {
    pub(super) async fn load(&self) -> Result<Arc<Catalog>, ErrorCode> {
        let mut cache = self.cache.lock().await;
        if let Some(result) = &cache.result
            && cache.retry_at.is_some_and(|retry| Instant::now() < retry)
        {
            return result.clone();
        }
        let (result, ttl) = match self.fetch().await {
            Ok(catalog) => (Ok(Arc::new(catalog)), DIRECTORY_TTL),
            Err(code) => (
                cache
                    .result
                    .take()
                    .filter(Result::is_ok)
                    .unwrap_or(Err(code)),
                RETRY_DELAY,
            ),
        };
        cache.result = Some(result.clone());
        cache.retry_at = Some(Instant::now() + ttl);
        result
    }

    async fn fetch(&self) -> Result<Catalog, ErrorCode> {
        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(12))
            .user_agent(ochi_workspace::config::server_user_agent())
            .build()
            .map_err(|_| ErrorCode::CatalogUnavailable)?;
        let mut response = client
            .get(&self.url)
            .header("Accept", "application/json")
            .send()
            .await
            .map_err(|_| ErrorCode::CatalogUnavailable)?;
        if !response.status().is_success() {
            return Err(ErrorCode::CatalogUnavailable);
        }
        let mut bytes = Vec::new();
        while let Some(chunk) = response
            .chunk()
            .await
            .map_err(|_| ErrorCode::CatalogUnavailable)?
        {
            if bytes.len() + chunk.len() > DIRECTORY_MAX_BYTES {
                return Err(ErrorCode::CatalogInvalid);
            }
            bytes.extend_from_slice(&chunk);
        }
        Catalog::parse(&bytes)
    }
}

#[derive(Deserialize)]
struct CatalogProvider {
    #[serde(default)]
    name: String,
    #[serde(default)]
    api: Option<String>,
    #[serde(default)]
    models: BTreeMap<String, CatalogModel>,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default)]
pub(super) struct CatalogModel {
    #[serde(skip_deserializing)]
    id: String,
    #[serde(skip_deserializing)]
    provider_id: String,
    name: String,
    canonical_model_id: Option<String>,
    status: Option<String>,
    #[serde(rename = "type")]
    model_type: Option<String>,
    tool_call: Option<bool>,
    reasoning: Option<bool>,
    reasoning_options: Option<Vec<ReasoningOption>>,
    structured_output: Option<bool>,
    modalities: Option<Modalities>,
    limit: Option<Limits>,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default)]
struct ReasoningOption {
    #[serde(rename = "type")]
    kind: String,
    values: Vec<String>,
    min: Option<i32>,
    max: Option<i32>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
struct Modalities {
    input: Option<Vec<String>>,
    output: Option<Vec<String>>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
struct Limits {
    context: Option<i32>,
    output: Option<i32>,
}

type Match<'a> = (&'a CatalogModel, &'static str);

pub(super) struct Catalog {
    providers: BTreeMap<String, CatalogProvider>,
    identities: BTreeMap<String, Vec<(String, String)>>,
}

impl Catalog {
    fn parse(bytes: &[u8]) -> Result<Self, ErrorCode> {
        let mut providers: BTreeMap<String, CatalogProvider> =
            serde_json::from_slice(bytes).map_err(|_| ErrorCode::CatalogInvalid)?;
        if providers.is_empty() {
            return Err(ErrorCode::CatalogInvalid);
        }
        let mut identities: BTreeMap<_, Vec<_>> = BTreeMap::new();
        for (provider_id, provider) in &mut providers {
            for (id, model) in &mut provider.models {
                model.id.clone_from(id);
                model.provider_id.clone_from(provider_id);
                let key = normalized_id(id);
                if let Some(canonical) = model
                    .canonical_model_id
                    .as_deref()
                    .filter(|id| !id.is_empty())
                {
                    let canonical = normalized_id(canonical);
                    if canonical != key {
                        identities
                            .entry(canonical)
                            .or_default()
                            .push((provider_id.clone(), id.clone()));
                    }
                }
                identities
                    .entry(key)
                    .or_default()
                    .push((provider_id.clone(), id.clone()));
            }
        }
        Ok(Self {
            providers,
            identities,
        })
    }

    fn get(&self, provider_id: &str, model_id: &str) -> Option<&CatalogModel> {
        self.providers.get(provider_id)?.models.get(model_id)
    }

    fn provider_id<'a>(&'a self, provider: &'a ProviderRecord) -> Option<&'a str> {
        if let Some(id) =
            known_provider_id(&provider.catalog_provider_id, &provider.provider.base_url)
        {
            return Some(id);
        }
        let url = Url::parse(&provider.provider.base_url).ok()?;
        let host = url.host_str()?;
        self.providers.iter().find_map(|(id, entry)| {
            let api = Url::parse(entry.api.as_deref()?).ok()?;
            (api.host_str() == Some(host)).then_some(id.as_str())
        })
    }

    fn resolve(&self, provider: &ProviderRecord, id: &str) -> Option<Match<'_>> {
        let key = normalized_id(id);
        let vendor = model_vendor(id);
        let preferred = self.provider_id(provider);
        if let Some(exact) = preferred.and_then(|provider| self.get(provider, id)) {
            return Some((exact, "provider-exact"));
        }
        let matches = || {
            self.identities
                .get(&key)
                .into_iter()
                .flatten()
                .filter_map(|(provider, model)| self.get(provider, model))
        };
        for (provider, match_kind) in [
            (preferred, "provider-canonical"),
            (vendor, "vendor-canonical"),
        ] {
            if let Some(model) = matches()
                .filter(|model| Some(model.provider_id.as_str()) == provider)
                .min_by_key(|model| model_rank(model, id))
            {
                return Some((model, match_kind));
            }
        }
        let mut identity = None;
        let mut best = None;
        for model in matches() {
            let canonical = model
                .canonical_model_id
                .as_deref()
                .filter(|id| !id.is_empty());
            let candidate =
                canonical.map_or_else(|| normalized_id(&model.id), str::to_ascii_lowercase);
            if identity
                .as_ref()
                .is_some_and(|current| current != &candidate)
            {
                return None;
            }
            identity = Some(candidate);
            let rank = (
                vendor != Some(model.provider_id.as_str()),
                &model.provider_id,
                model_rank(model, id),
            );
            if best.as_ref().is_none_or(|(current, _)| &rank < current) {
                best = Some((rank, model));
            }
        }
        best.map(|(_, model)| (model, "catalog-exact"))
    }

    pub(super) fn enrich(
        &self,
        model: &mut ModelRecord,
        provider: &ProviderRecord,
        update_name: bool,
    ) -> bool {
        let current = &model.metadata["catalog"];
        let reference = if current["match"] == "manual-catalog" {
            current["provider_id"]
                .as_str()
                .zip(current["id"].as_str())
                .and_then(|(p, m)| self.get(p, m))
                .map(|reference| (reference, "manual-catalog"))
        } else {
            self.resolve(provider, &model.model.remote_model)
        };
        if let Some(reference) = reference {
            apply(model, provider, reference, update_name);
            true
        } else if current["match"] == "manual-catalog" {
            false
        } else {
            apply_image_family(model)
        }
    }

    pub(super) fn apply_selection(
        &self,
        model: &mut ModelRecord,
        provider: &ProviderRecord,
        selection: &CatalogSelection,
    ) -> StoreResult<()> {
        if let Some(reference) = selection.find(self, provider, &model.model.remote_model)? {
            apply(model, provider, reference, true);
            Ok(())
        } else if matches!(selection, CatalogSelection::Auto) && apply_auto_image_family(model) {
            Ok(())
        } else {
            Err(StoreError::InvalidInput(ErrorCode::CatalogModelNotFound))
        }
    }
}

fn normalized_id(id: &str) -> String {
    let name = id
        .trim()
        .rsplit('/')
        .next()
        .unwrap_or_default()
        .to_ascii_lowercase();
    name.strip_suffix(":free").unwrap_or(&name).to_owned()
}

fn model_rank<'a>(model: &'a CatalogModel, remote_id: &str) -> (bool, bool, &'a str) {
    (
        !model.id.eq_ignore_ascii_case(remote_id),
        model.status.as_deref() == Some("deprecated"),
        &model.id,
    )
}

pub(super) fn is_overridden(model: &ModelRecord, key: &str) -> bool {
    model.metadata["overrides"][key].as_bool() == Some(true)
}

fn is_manual_reasoning(model: &ModelRecord) -> bool {
    is_overridden(model, "reasoning")
        || (model.metadata.get("catalog_reasoning").is_none()
            && (model.metadata.get("effort_parameter").is_some()
                || model.metadata.get("effort_value").is_some()
                || model.metadata.get("effort_mapping").is_some()
                || model.model.reasoning_kind != ReasoningControlKind::Unknown
                || !model.model.efforts.is_empty()))
}

fn apply(
    model: &mut ModelRecord,
    provider: &ProviderRecord,
    (reference, match_kind): Match<'_>,
    update_name: bool,
) {
    let value = &mut model.metadata;
    let mut snapshot = json!(reference);
    snapshot["match"] = json!(match_kind);
    snapshot["updated_at"] = json!(Utc::now());
    value["catalog"] = snapshot;
    if update_name
        && !is_overridden(model, "name")
        && !reference.name.is_empty()
        && (model.model.name.is_empty() || model.model.name == model.model.remote_model)
    {
        model.model.name.clone_from(&reference.name);
    }
    if let Some(limit) = &reference.limit {
        if !is_overridden(model, "context_window")
            && let Some(context) = limit.context.filter(|n| *n > 0)
        {
            model.model.context_window = context;
        }
        if !is_overridden(model, "max_output_tokens")
            && let Some(output) = limit.output.filter(|n| *n > 0)
        {
            model.model.max_output_tokens = output;
        }
    }
    if !is_overridden(model, "supports_tools")
        && let Some(tools) = reference.tool_call
    {
        model.model.supports_tools = tools;
    }
    if !is_overridden(model, "structured_output")
        && let Some(structured) = reference.structured_output
    {
        model.structured_output = structured;
    }
    let input = reference
        .modalities
        .as_ref()
        .and_then(|modalities| modalities.input.as_deref());
    let output = reference
        .modalities
        .as_ref()
        .and_then(|modalities| modalities.output.as_deref());
    if !is_overridden(model, "supports_vision")
        && let Some(input) = input
    {
        model.model.supports_vision = input.iter().any(|kind| kind == "image");
    }
    let image_output = output
        .map(|modes| modes.iter().any(|kind| kind == "image"))
        .or_else(|| (reference.model_type.as_deref() == Some("image")).then_some(true));
    if !is_overridden(model, "supports_image_generation")
        && let Some(image_output) = image_output
    {
        model.model.supports_image_generation = image_output;
    }
    if !is_overridden(model, "kind") && !model.model.is_default {
        let kind = match reference.model_type.as_deref() {
            Some("embedding" | "embeddings") => Some(ModelKind::Embedding),
            _ if output.is_some_and(|modes| modes.iter().any(|kind| kind == "embedding")) => {
                Some(ModelKind::Embedding)
            }
            Some("image") => Some(ModelKind::Image),
            _ if image_output == Some(true)
                && output.is_some_and(|modes| !modes.iter().any(|kind| kind == "text")) =>
            {
                Some(ModelKind::Image)
            }
            _ if output.is_some_and(|modes| modes.iter().any(|kind| kind == "text")) => {
                Some(ModelKind::Chat)
            }
            _ => None,
        };
        if let Some(kind) = kind {
            model.model.kind = kind;
        }
    }
    if !is_manual_reasoning(model) {
        apply_reasoning(model, provider, reference);
    }
    apply_image_family(model);
}

fn apply_reasoning(model: &mut ModelRecord, provider: &ProviderRecord, reference: &CatalogModel) {
    let options = reference.reasoning_options.as_deref().unwrap_or_default();
    if reference.reasoning.is_none() && reference.reasoning_options.is_none() {
        return;
    }
    let mut efforts = Vec::new();
    let mut seen = BTreeSet::new();
    for value in options
        .iter()
        .filter(|option| option.kind == "effort")
        .flat_map(|option| &option.values)
    {
        let value = value.trim();
        if !value.is_empty() && value != "default" && seen.insert(value) {
            efforts.push(value.to_owned());
        }
    }
    let toggle = options.iter().any(|option| option.kind == "toggle");
    // The configured endpoint and protocol determine the request field.
    let openrouter = Url::parse(&provider.provider.base_url)
        .is_ok_and(|url| url.host_str() == Some("openrouter.ai"))
        || provider.catalog_provider_id == "openrouter";
    let effort_parameter = match provider.provider.protocol {
        ProviderProtocol::OpenAiResponses => Some("reasoning.effort"),
        ProviderProtocol::OpenAi if openrouter => Some("reasoning.effort"),
        ProviderProtocol::OpenAi => Some("reasoning_effort"),
        _ => None,
    };
    let (kind, parameter, mapping) = if reference.reasoning == Some(false) {
        efforts.clear();
        (ReasoningControlKind::None, "", json!({}))
    } else if let Some(parameter) = effort_parameter.filter(|_| !efforts.is_empty()) {
        let vendor = reference
            .canonical_model_id
            .as_deref()
            .and_then(model_vendor)
            .or_else(|| model_vendor(&model.model.remote_model));
        if toggle && vendor == Some("deepseek") && !seen.contains("none") {
            efforts.insert(0, "none".to_owned());
        }
        let mapping: BTreeMap<&str, &str> = efforts
            .iter()
            .map(|level| (level.as_str(), level.as_str()))
            .collect();
        (ReasoningControlKind::Effort, parameter, json!(mapping))
    } else if toggle && openrouter && provider.provider.protocol == ProviderProtocol::OpenAi {
        efforts = vec!["on".to_owned(), "off".to_owned()];
        (
            ReasoningControlKind::Toggle,
            "reasoning.enabled",
            json!({"on": true, "off": false}),
        )
    } else {
        efforts.clear();
        (ReasoningControlKind::Unknown, "", json!({}))
    };
    model.model.reasoning_kind = kind;
    if !efforts.contains(&model.model.default_effort) {
        model.model.default_effort.clear();
    }
    model.model.efforts = efforts;
    model.metadata["catalog_reasoning"] = json!(true);
    model.metadata["effort_parameter"] = json!(parameter);
    model.metadata["effort_mapping"] = mapping;
    if let Some(metadata) = model.metadata.as_object_mut() {
        for key in [
            "effort_value",
            "reasoning_budget",
            "reasoning_budget_min",
            "reasoning_budget_max",
        ] {
            metadata.remove(key);
        }
    }
}

pub(super) fn apply_auto_image_family(model: &mut ModelRecord) -> bool {
    if !apply_image_family(model) {
        return false;
    }
    model.metadata["catalog"] = json!({"match": "family", "updated_at": Utc::now()});
    true
}

fn image_family(remote: &str) -> Option<String> {
    let family = normalized_id(remote);
    (family.starts_with("gpt-image")
        || matches!(
            family.as_str(),
            "chatgpt-image-latest" | "dall-e-2" | "dall-e-3"
        ))
    .then_some(family)
}

pub(super) fn image_config(record: &ModelRecord) -> ModelImageConfig {
    let mut config = record.image_config();
    config.supports_edit = config
        .supports_edit
        .or_else(|| image_family(&record.model.remote_model).map(|family| family != "dall-e-3"));
    config
}

pub(super) fn apply_image_family(model: &mut ModelRecord) -> bool {
    let Some(family) = image_family(&model.model.remote_model) else {
        return false;
    };
    if !is_overridden(model, "kind") && !model.model.is_default {
        model.model.kind = ModelKind::Image;
    }
    if !is_overridden(model, "supports_image_generation") {
        model.model.supports_image_generation = true;
    }
    if !is_overridden(model, "supports_vision")
        && model.metadata["catalog"]["modalities"]["input"].is_null()
    {
        model.model.supports_vision = family != "dall-e-3";
    }
    if !is_overridden(model, "supports_tools") && model.metadata["catalog"]["tool_call"].is_null() {
        model.model.supports_tools = false;
    }
    if !is_manual_reasoning(model) && model.model.reasoning_kind == ReasoningControlKind::Unknown {
        model.model.reasoning_kind = ReasoningControlKind::None;
        model.metadata["catalog_reasoning"] = json!(true);
    }
    if model.metadata["catalog"]["id"].is_null() {
        model.metadata["catalog"] = json!({"match": "family", "updated_at": Utc::now()});
    }
    true
}

#[derive(Deserialize)]
#[serde(tag = "mode", rename_all = "snake_case")]
pub(super) enum CatalogSelection {
    Auto,
    Selected {
        catalog_provider_id: String,
        catalog_model_id: String,
    },
}

impl CatalogSelection {
    fn find<'a>(
        &self,
        catalog: &'a Catalog,
        provider: &ProviderRecord,
        model: &str,
    ) -> StoreResult<Option<Match<'a>>> {
        match self {
            Self::Auto => Ok(catalog.resolve(provider, model)),
            Self::Selected {
                catalog_provider_id,
                catalog_model_id,
            } => catalog
                .get(catalog_provider_id, catalog_model_id)
                .map(|reference| Some((reference, "manual-catalog")))
                .ok_or(StoreError::InvalidInput(ErrorCode::CatalogModelNotFound)),
        }
    }
}

#[derive(Serialize)]
pub(super) struct CatalogProviderSummary<'a> {
    id: &'a str,
    name: &'a str,
    model_count: usize,
}

pub(super) async fn browse_providers(
    _admin: AdminUser,
    Extension(catalog): Extension<CatalogClient>,
) -> ApiResult<Json<Value>> {
    let catalog = catalog.load().await?;
    let mut providers: Vec<_> = catalog
        .providers
        .iter()
        .map(|(id, item)| CatalogProviderSummary {
            id,
            name: &item.name,
            model_count: item.models.len(),
        })
        .collect();
    providers.sort_by(|a, b| {
        a.name
            .to_lowercase()
            .cmp(&b.name.to_lowercase())
            .then(a.id.cmp(b.id))
    });
    Ok(Json(json!(providers)))
}

#[derive(Deserialize)]
pub(super) struct SearchQuery {
    provider: String,
    #[serde(default)]
    q: String,
}

pub(super) async fn search_models(
    _admin: AdminUser,
    Extension(catalog): Extension<CatalogClient>,
    Query(query): Query<SearchQuery>,
) -> ApiResult<Json<Value>> {
    let catalog = catalog.load().await?;
    let provider = catalog
        .providers
        .get(query.provider.trim())
        .ok_or_else(|| ApiError::new(ErrorCode::CatalogProviderNotFound))?;
    let query = query.q.trim().to_lowercase();
    let models: Vec<_> = provider
        .models
        .values()
        .filter(|model| {
            query.is_empty()
                || model.id.to_lowercase().contains(&query)
                || model.name.to_lowercase().contains(&query)
        })
        .collect();
    Ok(Json(json!(models)))
}

#[derive(Deserialize)]
pub(super) struct ResolveQuery {
    provider_id: ProviderId,
    model: String,
    model_id: Option<ModelId>,
    catalog_provider_id: Option<String>,
    catalog_model_id: Option<String>,
}

pub(super) async fn resolve_metadata(
    State(state): State<AppState>,
    _admin: AdminUser,
    Extension(catalog): Extension<CatalogClient>,
    Query(query): Query<ResolveQuery>,
) -> ApiResult<Json<Value>> {
    let remote_id = query.model.trim();
    let selection = match (query.catalog_provider_id, query.catalog_model_id) {
        (Some(catalog_provider_id), Some(catalog_model_id)) => CatalogSelection::Selected {
            catalog_provider_id,
            catalog_model_id,
        },
        (None, None) if !remote_id.is_empty() => CatalogSelection::Auto,
        _ => return Err(ApiError::new(ErrorCode::ModelFieldsRequired)),
    };
    let provider = state.store.get_provider(query.provider_id).await?;
    let mut model = if let Some(model_id) = query.model_id {
        let model = state.store.get_model(model_id).await?;
        if model.model.provider_id != query.provider_id || model.model.remote_model != remote_id {
            return Err(ApiError::new(ErrorCode::ModelFieldsRequired));
        }
        model
    } else {
        ModelRecord::draft(
            query.provider_id,
            remote_id.to_owned(),
            remote_id.to_owned(),
            "custom",
        )
    };
    match catalog.load().await {
        Ok(catalog) => match catalog.apply_selection(&mut model, &provider, &selection) {
            Ok(()) => Ok(Json(preview(&model))),
            Err(StoreError::InvalidInput(ErrorCode::CatalogModelNotFound))
                if matches!(selection, CatalogSelection::Auto) =>
            {
                Ok(Json(json!({"matched": false})))
            }
            Err(err) => Err(err.into()),
        },
        Err(_)
            if matches!(selection, CatalogSelection::Auto)
                && apply_auto_image_family(&mut model) =>
        {
            Ok(Json(preview(&model)))
        }
        Err(code) => Err(ApiError::new(code)),
    }
}

fn preview(record: &ModelRecord) -> Value {
    let model = &record.model;
    json!({
        "matched": true,
        "metadata_match": record.metadata["catalog"]["match"],
        "reference": record.metadata["catalog"],
        "capabilities": {
            "name": model.name,
            "kind": model.kind,
            "context_window": model.context_window,
            "max_output_tokens": model.max_output_tokens,
            "supports_tools": model.supports_tools,
            "supports_vision": model.supports_vision,
            "supports_image_generation": model.supports_image_generation,
            "image_config": image_config(record),
            "structured_output": record.structured_output,
            "reasoning_kind": model.reasoning_kind,
            "efforts": model.efforts,
            "default_effort": model.default_effort,
            "metadata": record.reasoning_metadata(),
        },
    })
}

pub(super) async fn apply_model_catalog(
    State(state): State<AppState>,
    admin: AdminUser,
    Extension(catalog): Extension<CatalogClient>,
    Path(model_id): Path<ModelId>,
    ApiJson(selection): ApiJson<CatalogSelection>,
) -> ApiResult<Json<AdminModelDto>> {
    let catalog = catalog.load().await;
    let record = state
        .store
        .edit_model(model_id, None, |model, provider| match &catalog {
            Ok(catalog) => catalog.apply_selection(model, provider, &selection),
            Err(_)
                if matches!(selection, CatalogSelection::Auto)
                    && apply_auto_image_family(model) =>
            {
                Ok(())
            }
            Err(code) => Err(StoreError::InvalidInput(*code)),
        })
        .await?;
    Ok(Json(AdminModelDto::for_user(record, admin.user.id)))
}

pub(super) async fn refresh_provider_metadata(
    State(state): State<AppState>,
    _admin: AdminUser,
    Extension(catalog): Extension<CatalogClient>,
    Path(provider_id): Path<ProviderId>,
) -> ApiResult<Json<Value>> {
    let catalog = catalog.load().await?;
    let (matched, unmatched) = state
        .store
        .refresh_provider_model_metadata(provider_id, |model, provider| {
            catalog.enrich(model, provider, false)
        })
        .await?;
    Ok(Json(json!({"matched": matched, "unmatched": unmatched})))
}

#[cfg(test)]
mod tests;
