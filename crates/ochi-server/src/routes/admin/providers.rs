//! Model providers: CRUD, connection tests and remote model discovery.

use std::collections::BTreeSet;
use std::time::Duration;

use axum::Json;
use axum::extract::{Extension, Path, State};
use axum::http::{HeaderName, HeaderValue, StatusCode};
use chrono::Utc;
use ochi_protocol::api::{CursorPage, ProviderDto};
use ochi_protocol::domain::ProviderProtocol;
use ochi_protocol::i18n::{ErrorCode, ErrorParam, ErrorParams, Locale};
use ochi_protocol::ids::ProviderId;
use ochi_store::providers::{ProviderRecord, SaveProviderInput};
use ochi_store::{StoreError, StoreResult};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

use crate::error::{ApiError, ApiResult};
use crate::extractors::{AdminUser, ApiJson};
use crate::state::AppState;

use super::catalog::{CatalogClient, apply_image_family};
use super::models::AdminModelDto;
use super::{clean_text, localized, page};

const PROVIDER_PROBE_MAX_SECONDS: u64 = 30;
const PROVIDER_PROBE_MAX_BYTES: usize = 8 << 20;

#[derive(Deserialize)]
pub(super) struct ProviderBody {
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    protocol: Option<ProviderProtocol>,
    #[serde(default)]
    base_url: Option<String>,
    #[serde(default)]
    api_key: Option<String>,
    #[serde(default)]
    clear_api_key: bool,
    #[serde(default)]
    enabled: Option<bool>,
    #[serde(default)]
    headers: Option<Value>,
    #[serde(default)]
    clear_headers: Vec<String>,
    #[serde(default)]
    timeout_seconds: Option<i32>,
    #[serde(default)]
    discover_models: Option<bool>,
    #[serde(default)]
    allow_no_key: Option<bool>,
    #[serde(default)]
    catalog_provider_id: Option<String>,
}

#[derive(Serialize)]
pub(super) struct AdminProviderDto {
    #[serde(flatten)]
    provider: ProviderDto,
    catalog_provider_id: String,
    header_names: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    last_test: Option<Value>,
}

pub(super) fn safe_provider_last_test(raw: &Value, locale: Locale) -> Option<Value> {
    let obj = raw.as_object()?;
    if obj.is_empty() {
        return None;
    }
    let mut out = Map::new();
    for key in [
        "ok",
        "status",
        "checked_at",
        "latency_ms",
        "model_count",
        "models",
        "error",
        "error_code",
        "error_params",
    ] {
        if let Some(value) = obj.get(key) {
            out.insert(key.to_owned(), value.clone());
        }
    }
    if let Some(code) = out
        .get("error_code")
        .cloned()
        .and_then(|value| serde_json::from_value::<ErrorCode>(value).ok())
    {
        let params = out
            .get("error_params")
            .cloned()
            .and_then(|value| serde_json::from_value::<ErrorParams>(value).ok());
        out.insert(
            "error".to_owned(),
            Value::String(localized(code, params.as_ref(), locale)),
        );
    }
    if out.is_empty() {
        None
    } else {
        Some(Value::Object(out))
    }
}

impl AdminProviderDto {
    fn for_locale(record: ProviderRecord, locale: Locale) -> Self {
        let mut header_names: Vec<_> = record
            .headers
            .as_object()
            .into_iter()
            .flat_map(|headers| headers.keys().cloned())
            .collect();
        header_names.sort_unstable();
        Self {
            provider: record.provider,
            catalog_provider_id: record.catalog_provider_id,
            header_names,
            last_test: safe_provider_last_test(&record.last_test, locale),
        }
    }
}

pub(super) async fn list_providers(
    State(state): State<AppState>,
    admin: AdminUser,
) -> ApiResult<Json<CursorPage<AdminProviderDto>>> {
    let records = state.store.list_providers().await?;
    Ok(page(
        records
            .into_iter()
            .map(|record| AdminProviderDto::for_locale(record, admin.locale))
            .collect(),
    ))
}

pub(super) fn valid_provider_url(raw: &str) -> bool {
    url::Url::parse(raw.trim()).is_ok_and(|parsed| {
        matches!(parsed.scheme(), "http" | "https")
            && parsed.host_str().is_some_and(|host| !host.is_empty())
            && parsed.username().is_empty()
            && parsed.password().is_none()
    })
}

pub(super) fn provider_api_key(value: Option<&str>, clear: bool) -> Option<&str> {
    let replacement = value.map(str::trim).filter(|key| !key.is_empty());
    match (replacement, clear) {
        (Some(key), _) => Some(key),
        (None, true) => Some(""),
        (None, false) => None,
    }
}

pub(super) fn merge_provider_headers(
    current: &mut Value,
    supplied: Option<Value>,
    clear: Vec<String>,
) -> StoreResult<()> {
    let invalid = || StoreError::InvalidInput(ErrorCode::ProviderConfigurationInvalid);
    let headers = current.as_object_mut().ok_or_else(invalid)?;
    if let Some(supplied) = supplied {
        let Value::Object(supplied) = supplied else {
            return Err(invalid());
        };
        for (name, value) in supplied {
            let text = value.as_str().ok_or_else(invalid)?;
            if HeaderName::from_bytes(name.as_bytes()).is_err()
                || HeaderValue::from_bytes(text.as_bytes()).is_err()
            {
                return Err(invalid());
            }
            if !text.trim().is_empty() {
                headers.insert(name, value);
            }
        }
    }
    for name in clear {
        headers.remove(&name);
    }
    Ok(())
}

pub(super) async fn create_provider(
    State(state): State<AppState>,
    admin: AdminUser,
    ApiJson(body): ApiJson<ProviderBody>,
) -> ApiResult<(StatusCode, Json<AdminProviderDto>)> {
    let base_url = body.base_url.as_deref().unwrap_or_default();
    if !valid_provider_url(base_url) {
        return Err(ApiError::new(ErrorCode::ProviderConfigurationInvalid));
    }
    let mut headers = Value::Object(Map::new());
    merge_provider_headers(&mut headers, body.headers, body.clear_headers)?;
    let record = state
        .store
        .save_provider(SaveProviderInput {
            id: None,
            name: body.name.as_deref().unwrap_or_default(),
            protocol: body.protocol.unwrap_or_default(),
            base_url,
            api_key: provider_api_key(body.api_key.as_deref(), body.clear_api_key),
            enabled: body.enabled.unwrap_or(true),
            headers: &headers,
            timeout_seconds: body.timeout_seconds.unwrap_or(60),
            discover_models: body.discover_models.unwrap_or(true),
            allow_no_key: body.allow_no_key.unwrap_or(false),
            catalog_provider_id: body
                .catalog_provider_id
                .as_deref()
                .unwrap_or_default()
                .trim(),
        })
        .await?;
    Ok((
        StatusCode::CREATED,
        Json(AdminProviderDto::for_locale(record, admin.locale)),
    ))
}

pub(super) async fn patch_provider(
    State(state): State<AppState>,
    admin: AdminUser,
    Path(provider_id): Path<ProviderId>,
    ApiJson(body): ApiJson<ProviderBody>,
) -> ApiResult<Json<AdminProviderDto>> {
    let record = state
        .store
        .edit_provider(provider_id, |record| {
            let provider = &mut record.provider;
            if let Some(name) = body.name {
                provider.name = name;
            }
            if let Some(base_url) = body.base_url {
                if !valid_provider_url(&base_url) {
                    return Err(StoreError::InvalidInput(
                        ErrorCode::ProviderConfigurationInvalid,
                    ));
                }
                provider.base_url = base_url;
            }
            provider.protocol = body.protocol.unwrap_or(provider.protocol);
            provider.enabled = body.enabled.unwrap_or(provider.enabled);
            provider.timeout_seconds = body.timeout_seconds.unwrap_or(provider.timeout_seconds);
            provider.discover_models = body.discover_models.unwrap_or(provider.discover_models);
            provider.allow_no_key = body.allow_no_key.unwrap_or(provider.allow_no_key);
            if let Some(catalog_id) = body.catalog_provider_id {
                record.catalog_provider_id = clean_text(&catalog_id);
            }
            if let Some(key) = provider_api_key(body.api_key.as_deref(), body.clear_api_key) {
                key.clone_into(&mut record.api_key);
            }
            merge_provider_headers(&mut record.headers, body.headers, body.clear_headers)
        })
        .await?;
    Ok(Json(AdminProviderDto::for_locale(record, admin.locale)))
}

pub(super) async fn delete_provider(
    State(state): State<AppState>,
    _admin: AdminUser,
    Path(provider_id): Path<ProviderId>,
) -> ApiResult<StatusCode> {
    state.store.delete_provider(provider_id).await?;
    Ok(StatusCode::NO_CONTENT)
}

/// Failure of a model-list probe, carrying a public code and optional parameters.
#[derive(Debug)]
pub(super) struct ProbeError {
    code: ErrorCode,
    params: Option<ErrorParams>,
    status: Option<u16>,
}

impl ProbeError {
    const fn new(code: ErrorCode) -> Self {
        Self {
            code,
            params: None,
            status: None,
        }
    }
}

impl From<ProbeError> for ApiError {
    fn from(err: ProbeError) -> Self {
        Self {
            params: err.params,
            ..Self::new(err.code)
        }
    }
}

/// Extracts a sorted, unique list of model ids from an OpenAI-style (`data[].id`) or
/// Gemini-style (`models[].name`) model list response.
pub(super) fn parse_model_ids(body: &Value) -> Vec<String> {
    let mut ids = BTreeSet::new();
    for key in ["data", "models"] {
        let Some(items) = body.get(key).and_then(Value::as_array) else {
            continue;
        };
        for item in items {
            let raw = item
                .get("id")
                .and_then(Value::as_str)
                .or_else(|| item.get("name").and_then(Value::as_str));
            if let Some(raw) = raw {
                let id = raw.trim().trim_start_matches("models/").trim();
                if !id.is_empty() {
                    ids.insert(id.to_owned());
                }
            }
        }
    }
    ids.into_iter().collect()
}

/// Lists the provider's remote model ids with one bounded `GET {base_url}/models`.
pub(super) async fn probe_provider_models(
    provider: &ProviderRecord,
) -> Result<(u16, Vec<String>), ProbeError> {
    let seconds = u64::try_from(provider.provider.timeout_seconds)
        .unwrap_or(PROVIDER_PROBE_MAX_SECONDS)
        .clamp(5, PROVIDER_PROBE_MAX_SECONDS);
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(seconds))
        .user_agent(ochi_workspace::config::server_user_agent())
        .build()
        .map_err(|_| ProbeError::new(ErrorCode::ProviderConnectionFailed))?;

    let url = format!(
        "{}/models",
        provider.provider.base_url.trim_end_matches('/')
    );
    let mut request = client.get(url).header("Accept", "application/json");
    if !provider.api_key.is_empty() {
        request = match provider.provider.protocol {
            ProviderProtocol::Anthropic => request
                .header("x-api-key", &provider.api_key)
                .header("anthropic-version", "2023-06-01"),
            ProviderProtocol::Gemini => request.header("x-goog-api-key", &provider.api_key),
            ProviderProtocol::OpenAi | ProviderProtocol::OpenAiResponses => {
                request.bearer_auth(&provider.api_key)
            }
        };
    }
    for (key, value) in string_headers(&provider.headers) {
        request = request.header(key, value);
    }

    let mut response = request
        .send()
        .await
        .map_err(|_| ProbeError::new(ErrorCode::ProviderConnectionFailed))?;
    let status = response.status().as_u16();
    if !response.status().is_success() {
        let mut params = ErrorParams::new();
        params.insert("status".to_owned(), ErrorParam::from(status));
        return Err(ProbeError {
            code: ErrorCode::ProviderModelListRejected,
            params: Some(params),
            status: Some(status),
        });
    }

    let mut body: Vec<u8> = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| ProbeError::new(ErrorCode::ProviderConnectionFailed))?
    {
        if body.len() + chunk.len() > PROVIDER_PROBE_MAX_BYTES {
            return Err(ProbeError {
                status: Some(status),
                ..ProbeError::new(ErrorCode::ProviderRequestFailed)
            });
        }
        body.extend_from_slice(&chunk);
    }
    let parsed: Value = serde_json::from_slice(&body).map_err(|_| ProbeError {
        status: Some(status),
        ..ProbeError::new(ErrorCode::ProviderRequestFailed)
    })?;
    Ok((status, parse_model_ids(&parsed)))
}

pub(super) async fn test_provider(
    State(state): State<AppState>,
    admin: AdminUser,
    Path(provider_id): Path<ProviderId>,
) -> ApiResult<Json<Value>> {
    let provider = state.store.get_provider(provider_id).await?;
    let checked_at = Utc::now();
    let started = std::time::Instant::now();
    let probe = probe_provider_models(&provider).await;
    let latency_ms = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);
    let result = match probe {
        Ok((status, models)) => json!({
            "ok": true,
            "status": status,
            "checked_at": checked_at,
            "latency_ms": latency_ms,
            "model_count": models.len(),
            "models": models,
        }),
        Err(err) => {
            let mut value = json!({
                "ok": false,
                "status": err.status.unwrap_or(0),
                "checked_at": checked_at,
                "latency_ms": latency_ms,
                "model_count": 0,
                "models": [],
                "error": localized(err.code, err.params.as_ref(), admin.locale),
                "error_code": err.code,
            });
            if let (Some(params), Some(object)) = (err.params.as_ref(), value.as_object_mut()) {
                object.insert("error_params".to_owned(), json!(params));
            }
            value
        }
    };
    state.store.save_provider_test(provider_id, &result).await?;
    Ok(Json(result))
}

pub(super) async fn discover_provider_models(
    State(state): State<AppState>,
    _admin: AdminUser,
    Path(provider_id): Path<ProviderId>,
) -> ApiResult<Json<Value>> {
    let provider = state.store.get_provider(provider_id).await?;
    let (status, models) = probe_provider_models(&provider).await?;
    Ok(Json(
        json!({ "ok": true, "status": status, "models": models }),
    ))
}

pub(super) async fn sync_provider_models(
    State(state): State<AppState>,
    admin: AdminUser,
    Extension(catalog): Extension<CatalogClient>,
    Path(provider_id): Path<ProviderId>,
) -> ApiResult<Json<Value>> {
    let provider = state.store.get_provider(provider_id).await?;
    if !provider.provider.discover_models {
        return Err(ApiError::new(ErrorCode::ProviderSyncFailed));
    }
    let (_, remote_ids) = probe_provider_models(&provider).await?;

    let catalog = catalog.load().await.ok();
    let report = state
        .store
        .sync_provider_models(&provider, &remote_ids, |model, provider| {
            if let Some(catalog) = &catalog {
                catalog.enrich(model, provider, true);
            } else if model.metadata["catalog"]["match"] != "manual-catalog" {
                apply_image_family(model);
            }
        })
        .await?;

    let models: Vec<AdminModelDto> = state
        .store
        .list_models()
        .await?
        .into_iter()
        .filter(|record| record.model.provider_id == provider_id)
        .map(|record| AdminModelDto::for_user(record, admin.user.id))
        .collect();
    Ok(Json(json!({
        "imported": report.imported,
        "refreshed": report.refreshed,
        "unavailable": report.marked_unavailable,
        "models": models,
    })))
}

fn string_headers(value: &Value) -> Vec<(String, String)> {
    value.as_object().map_or_default(|map| {
        map.iter()
            .filter_map(|(k, v)| v.as_str().map(|s| (k.clone(), s.to_owned())))
            .collect()
    })
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn model_ids_support_openai_and_gemini_listings() {
        let openai =
            json!({"data": [{"id": " gpt-b "}, {"id": "gpt-a"}, {"id": "gpt-a"}, {"id": ""}]});
        assert_eq!(parse_model_ids(&openai), vec!["gpt-a", "gpt-b"]);

        let gemini =
            json!({"models": [{"name": "models/gemini-pro"}, {"name": "models/gemini-flash"}]});
        assert_eq!(parse_model_ids(&gemini), vec!["gemini-flash", "gemini-pro"]);

        assert_eq!(
            parse_model_ids(&json!({"unexpected": true})),
            Vec::<String>::new()
        );
    }

    #[test]
    fn provider_urls_must_be_plain_http() {
        assert!(valid_provider_url("https://api.openai.com/v1"));
        assert!(valid_provider_url("http://localhost:11434/v1"));
        assert!(!valid_provider_url("ftp://example.com"));
        assert!(!valid_provider_url("https://user:pw@example.com"));
        assert!(!valid_provider_url("not a url"));
    }
}
