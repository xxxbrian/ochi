//! Site, web search and speech settings, with their test endpoints.

use axum::Json;
use axum::extract::{FromRequest, Multipart, Request, State};
use axum::http::header::{CACHE_CONTROL, CONTENT_TYPE, X_CONTENT_TYPE_OPTIONS};
use axum::http::{HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use ochi_engine::memory::enqueue_memory_reindex;
use ochi_llm::speech::{speech_media_type, synthesize_speech, transcribe_speech};
use ochi_protocol::domain::{AppSettings, ModelKind, SpeechOutputFormat};
use ochi_protocol::i18n::ErrorCode;
use ochi_protocol::ids::{ModelId, ProviderId};
use ochi_store::providers::SearchSettings;
use ochi_workspace::websearch::{SearchConfig, SearchProvider, search, validate_config};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

use crate::error::{ApiError, ApiResult};
use crate::extractors::{AdminUser, ApiJson};
use crate::routes::speech::{
    MAX_SPEECH_TEXT_HARD_LIMIT, MAX_SPEECH_UPLOAD_BYTES, build_speech_provider_config,
    invalid_speech_text, resolve_enabled_speech_provider, speech_recording_too_large,
};
use crate::routes::util::non_empty;
use crate::state::AppState;

use super::{clean_text, internal};
use ochi_engine::error::EngineError;

pub(super) async fn get_settings(
    State(state): State<AppState>,
    _admin: AdminUser,
) -> ApiResult<Json<AppSettings>> {
    Ok(Json(state.store.get_app_settings().await?))
}

/// Merges a partial settings patch (flat, or wrapped as `{"settings": {...}}`) into `current`.
/// `speech_settings` merges field-wise; `embedding_revision` and `client_releases` are
/// server-owned and never taken from the client.
pub(super) fn merge_settings(
    current: &AppSettings,
    patch: Value,
) -> Result<AppSettings, serde_json::Error> {
    let mut merged = serde_json::to_value(current)?;
    let patch_object = match patch {
        Value::Object(mut map) => match map.remove("settings") {
            Some(Value::Object(inner)) => inner,
            _ => map,
        },
        _ => Map::new(),
    };
    if let Some(target) = merged.as_object_mut() {
        for (key, value) in patch_object {
            if matches!(key.as_str(), "embedding_revision" | "client_releases") {
                continue;
            }
            match (key.as_str(), value, target.get_mut(&key)) {
                ("speech_settings", Value::Object(incoming), Some(Value::Object(existing))) => {
                    existing.extend(incoming);
                }
                (_, Value::Null, Some(_)) if key.ends_with("_model_id") => {
                    target.remove(&key);
                }
                (_, value, _) => {
                    target.insert(key, value);
                }
            }
        }
    }
    serde_json::from_value(merged)
}

pub(super) async fn ensure_model_kind(
    state: &AppState,
    _admin: &AdminUser,
    model_id: Option<ModelId>,
    kinds: &[ModelKind],
) -> ApiResult<()> {
    let Some(id) = model_id else {
        return Ok(());
    };
    let record = state
        .store
        .get_model(id)
        .await
        .map_err(|_| ApiError::new(ErrorCode::ModelSelectionInvalid))?;
    if kinds.contains(&record.model.kind) {
        Ok(())
    } else {
        Err(ApiError::new(ErrorCode::ModelKindInvalid))
    }
}

pub(super) async fn patch_settings(
    State(state): State<AppState>,
    admin: AdminUser,
    ApiJson(patch): ApiJson<Value>,
) -> ApiResult<Json<AppSettings>> {
    let current = state.store.get_app_settings().await?;
    let mut settings =
        merge_settings(&current, patch).map_err(|_| ApiError::new(ErrorCode::BadRequest))?;
    settings.client_releases = current.client_releases.clone();
    settings.embedding_revision = current.embedding_revision;
    settings.system_prompt = settings.system_prompt.trim().to_owned();
    settings.bot_effort = settings.bot_effort.trim().to_owned();

    if !(1..=256).contains(&settings.max_tool_rounds)
        || !(1..=MAX_SPEECH_TEXT_HARD_LIMIT)
            .contains(&usize::try_from(settings.speech_settings.max_text_characters).unwrap_or(0))
    {
        return Err(ApiError::new(ErrorCode::BadRequest));
    }
    ensure_model_kind(
        &state,
        &admin,
        settings.compaction_model_id,
        &[ModelKind::Chat],
    )
    .await?;
    ensure_model_kind(&state, &admin, settings.memory_model_id, &[ModelKind::Chat]).await?;
    ensure_model_kind(&state, &admin, settings.title_model_id, &[ModelKind::Chat]).await?;
    ensure_model_kind(&state, &admin, settings.bot_model_id, &[ModelKind::Chat]).await?;
    ensure_model_kind(
        &state,
        &admin,
        settings.embedding_model_id,
        &[ModelKind::Embedding],
    )
    .await?;
    ensure_model_kind(&state, &admin, settings.image_model_id, &[ModelKind::Image]).await?;
    let speech = &settings.speech_settings;
    for provider_id in [speech.dictation_provider_id, speech.read_aloud_provider_id]
        .into_iter()
        .flatten()
    {
        state
            .store
            .get_provider(provider_id)
            .await
            .map_err(|_| ApiError::new(ErrorCode::ProviderConfigurationInvalid))?;
    }

    let saved = state.engine.update_app_settings(&settings).await?;

    if saved.embedding_revision != current.embedding_revision {
        enqueue_reindex_for_all(&state).await;
    }
    Ok(Json(saved))
}

/// Re-queues memory embedding work for every account after the embedding target changed.
pub(super) async fn enqueue_reindex_for_all(state: &AppState) {
    let users = match state.store.list_users().await {
        Ok(users) => users,
        Err(err) => {
            tracing::warn!(error = %err, "could not list accounts for memory reindex");
            return;
        }
    };
    for user in users {
        if let Err(err) = enqueue_memory_reindex(&state.store, user.id).await {
            tracing::warn!(user_id = %user.id, error = %err, "could not enqueue memory reindex");
        }
    }
}

#[derive(Serialize)]
pub(super) struct SearchSettingsDto {
    enabled: bool,
    provider: String,
    base_url: String,
    has_api_key: bool,
    max_results: i32,
    timeout_seconds: i32,
}

impl From<&SearchSettings> for SearchSettingsDto {
    fn from(settings: &SearchSettings) -> Self {
        Self {
            enabled: settings.enabled,
            provider: settings.provider.clone(),
            base_url: settings.base_url.clone(),
            has_api_key: !settings.api_key.is_empty(),
            max_results: settings.max_results,
            timeout_seconds: settings.timeout_seconds,
        }
    }
}

#[derive(Debug, Clone, Copy, Default, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum ApiKeyAction {
    /// Keeps the stored key unless a non-empty `api_key` is supplied.
    #[default]
    Keep,
    Replace,
    Delete,
}

#[derive(Deserialize)]
pub(super) struct SearchBody {
    #[serde(default)]
    enabled: Option<bool>,
    #[serde(default)]
    provider: Option<SearchProvider>,
    #[serde(default)]
    base_url: Option<String>,
    #[serde(default)]
    max_results: Option<i32>,
    #[serde(default)]
    timeout_seconds: Option<i32>,
    #[serde(default)]
    api_key_action: ApiKeyAction,
    #[serde(default)]
    api_key: Option<String>,
    #[serde(default)]
    query: Option<String>,
}

/// Resolves the effective search settings from the stored value and a request body.
pub(super) fn resolve_search_settings(
    current: &SearchSettings,
    body: &SearchBody,
) -> ApiResult<SearchSettings> {
    let supplied = body
        .api_key
        .as_deref()
        .map(str::trim)
        .filter(|key| !key.is_empty());
    let api_key = match body.api_key_action {
        ApiKeyAction::Delete => String::new(),
        ApiKeyAction::Replace => supplied
            .ok_or_else(|| ApiError::new(ErrorCode::BadRequest))?
            .to_owned(),
        ApiKeyAction::Keep => supplied.map_or_else(|| current.api_key.clone(), ToOwned::to_owned),
    };
    let resolved = SearchSettings {
        enabled: body.enabled.unwrap_or(current.enabled),
        provider: body
            .provider
            .map_or_else(|| current.provider.clone(), |p| p.as_str().to_owned()),
        base_url: body
            .base_url
            .as_deref()
            .map_or_else(|| current.base_url.clone(), clean_text),
        api_key,
        max_results: body.max_results.unwrap_or(current.max_results),
        timeout_seconds: body.timeout_seconds.unwrap_or(current.timeout_seconds),
    };
    Ok(resolved)
}

pub(super) fn search_config(settings: &SearchSettings) -> ApiResult<SearchConfig> {
    let provider = serde_json::from_value(Value::String(settings.provider.clone()))
        .map_err(|err| internal("stored search provider is unknown", &err))?;
    Ok(SearchConfig {
        enabled: settings.enabled,
        provider,
        base_url: settings.base_url.clone(),
        api_key: settings.api_key.clone(),
        max_results: usize::try_from(settings.max_results).unwrap_or(0),
        timeout_seconds: u64::try_from(settings.timeout_seconds).unwrap_or(0),
    })
}

pub(super) async fn get_search(
    State(state): State<AppState>,
    _admin: AdminUser,
) -> ApiResult<Json<SearchSettingsDto>> {
    let settings = state.store.get_search_settings().await?;
    Ok(Json(SearchSettingsDto::from(&settings)))
}

pub(super) async fn patch_search(
    State(state): State<AppState>,
    _admin: AdminUser,
    ApiJson(body): ApiJson<SearchBody>,
) -> ApiResult<Json<SearchSettingsDto>> {
    let current = state.store.get_search_settings().await?;
    let resolved = resolve_search_settings(&current, &body)?;
    validate_config(&search_config(&resolved)?).map_err(|err| err.error_code())?;
    let saved = state.store.save_search_settings(&resolved).await?;
    Ok(Json(SearchSettingsDto::from(&saved)))
}

pub(super) async fn test_search(
    State(state): State<AppState>,
    _admin: AdminUser,
    ApiJson(body): ApiJson<SearchBody>,
) -> ApiResult<Json<Value>> {
    let current = state.store.get_search_settings().await?;
    let resolved = resolve_search_settings(&current, &body)?;
    let mut config = search_config(&resolved)?;
    // A test query runs against the unsaved form, even while search is switched off.
    config.enabled = true;
    let query = body.query.as_deref().unwrap_or("");
    let response = search(&config, query, None)
        .await
        .map_err(EngineError::from)?;
    Ok(Json(
        serde_json::to_value(response).map_err(|_| ApiError::new(ErrorCode::InternalError))?,
    ))
}

#[derive(Deserialize)]
pub(super) struct SynthesisTestBody {
    #[serde(default)]
    provider_id: Option<String>,
    model: String,
    voice: String,
    #[serde(default, alias = "format")]
    output_format: Option<SpeechOutputFormat>,
    #[serde(default)]
    max_text_characters: Option<usize>,
    text: String,
}

pub(super) fn parse_provider_ref(raw: Option<&str>) -> ApiResult<ProviderId> {
    non_empty(raw)
        .and_then(|text| text.parse::<ProviderId>().ok())
        .ok_or_else(|| ApiError::new(ErrorCode::SpeechUnavailable))
}

pub(super) async fn run_synthesis_test(
    state: &AppState,
    body: SynthesisTestBody,
) -> ApiResult<Response> {
    let provider_id = parse_provider_ref(body.provider_id.as_deref())?;
    let provider = resolve_enabled_speech_provider(state, provider_id).await?;
    let model = body.model.trim();
    let voice = body.voice.trim();
    if model.is_empty() || voice.is_empty() {
        return Err(ApiError::new(ErrorCode::SpeechUnavailable));
    }
    let text = body.text.trim();
    let max_chars = body
        .max_text_characters
        .unwrap_or(MAX_SPEECH_TEXT_HARD_LIMIT)
        .clamp(1, MAX_SPEECH_TEXT_HARD_LIMIT);
    let count = text.chars().count();
    if count == 0 || count > max_chars {
        return Err(invalid_speech_text(max_chars));
    }

    let format = body.output_format.unwrap_or_default();
    let config = build_speech_provider_config(state, &provider, model);
    let audio = synthesize_speech(&config, voice, text, format).await?;

    let mut response = (StatusCode::OK, audio).into_response();
    let headers = response.headers_mut();
    headers.insert(
        CONTENT_TYPE,
        HeaderValue::from_static(speech_media_type(format)),
    );
    headers.insert(CACHE_CONTROL, HeaderValue::from_static("private, no-store"));
    headers.insert(X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
    Ok(response)
}

pub(super) async fn test_synthesis(
    State(state): State<AppState>,
    _admin: AdminUser,
    ApiJson(body): ApiJson<SynthesisTestBody>,
) -> ApiResult<Response> {
    run_synthesis_test(&state, body).await
}

pub(super) async fn run_transcription_test(
    state: &AppState,
    mut multipart: Multipart,
) -> ApiResult<Json<Value>> {
    let mut provider_ref: Option<String> = None;
    let mut model: Option<String> = None;
    let mut audio: Option<Vec<u8>> = None;

    while let Some(field) = multipart
        .next_field()
        .await
        .map_err(|_| speech_recording_too_large())?
    {
        match field.name() {
            Some("provider_id") => {
                provider_ref = Some(
                    field
                        .text()
                        .await
                        .map_err(|_| ApiError::new(ErrorCode::BadRequest))?,
                );
            }
            Some("model") => {
                model = Some(
                    field
                        .text()
                        .await
                        .map_err(|_| ApiError::new(ErrorCode::BadRequest))?,
                );
            }
            Some("file" | "audio" | "recording") if audio.is_none() => {
                let bytes = field
                    .bytes()
                    .await
                    .map_err(|_| speech_recording_too_large())?;
                if bytes.len() > MAX_SPEECH_UPLOAD_BYTES {
                    return Err(speech_recording_too_large());
                }
                audio = Some(bytes.to_vec());
            }
            _ => {}
        }
    }

    let provider_id = parse_provider_ref(provider_ref.as_deref())?;
    let provider = resolve_enabled_speech_provider(state, provider_id).await?;
    let model = model
        .as_deref()
        .map(str::trim)
        .filter(|m| !m.is_empty())
        .ok_or_else(|| ApiError::new(ErrorCode::SpeechUnavailable))?;
    let recording = audio
        .filter(|bytes| !bytes.is_empty())
        .ok_or_else(|| ApiError::new(ErrorCode::SpeechRecordingRequired))?;

    let config = build_speech_provider_config(state, &provider, model);
    let text = transcribe_speech(&config, &recording).await?;
    Ok(Json(json!({ "text": text })))
}

pub(super) async fn test_transcription(
    State(state): State<AppState>,
    _admin: AdminUser,
    multipart: Multipart,
) -> ApiResult<Json<Value>> {
    run_transcription_test(&state, multipart).await
}

/// Combined speech test: multipart bodies run a transcription test, JSON bodies a
/// synthesis test.
pub(super) async fn speech_test(
    State(state): State<AppState>,
    _admin: AdminUser,
    request: Request,
) -> ApiResult<Response> {
    let is_multipart = request
        .headers()
        .get(CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| value.to_ascii_lowercase().starts_with("multipart/"));
    if is_multipart {
        let multipart = Multipart::from_request(request, &state)
            .await
            .map_err(|_| ApiError::new(ErrorCode::BadRequest))?;
        return Ok(run_transcription_test(&state, multipart)
            .await?
            .into_response());
    }
    let Json(body) = Json::<SynthesisTestBody>::from_request(request, &state)
        .await
        .map_err(|_| ApiError::new(ErrorCode::BadRequest))?;
    run_synthesis_test(&state, body).await
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn settings_merge_is_partial_and_protects_server_owned_fields() -> serde_json::Result<()> {
        let current = AppSettings {
            system_prompt: "keep".to_owned(),
            embedding_revision: 3,
            client_releases: json!({"android": {"version_code": 1}}),
            ..AppSettings::default()
        };
        let patch = json!({
            "settings": {
                "max_tool_rounds": 12,
                "embedding_revision": 99,
                "client_releases": {},
                "speech_settings": {"dictation_enabled": true}
            }
        });
        let merged = merge_settings(&current, patch)?;
        assert_eq!(merged.max_tool_rounds, 12);
        assert_eq!(merged.system_prompt, "keep");
        assert_eq!(merged.embedding_revision, 3);
        assert_eq!(merged.client_releases, current.client_releases);
        assert!(merged.speech_settings.dictation_enabled);
        assert_eq!(
            merged.speech_settings.max_text_characters,
            current.speech_settings.max_text_characters
        );
        Ok(())
    }

    #[test]
    fn settings_merge_clears_model_slots_on_null() -> serde_json::Result<()> {
        let current = AppSettings {
            title_model_id: Some(ModelId::new_v4()),
            ..AppSettings::default()
        };
        let merged = merge_settings(&current, json!({"title_model_id": null}))?;
        assert!(merged.title_model_id.is_none());
        Ok(())
    }

    #[test]
    fn search_key_action_controls_credential() {
        let current = SearchSettings {
            enabled: false,
            provider: "exa".to_owned(),
            base_url: "https://api.exa.ai".to_owned(),
            api_key: "stored".to_owned(),
            max_results: 5,
            timeout_seconds: 15,
        };
        let body = |action: ApiKeyAction, key: Option<&str>| SearchBody {
            enabled: None,
            provider: None,
            base_url: None,
            max_results: None,
            timeout_seconds: None,
            api_key_action: action,
            api_key: key.map(ToOwned::to_owned),
            query: None,
        };

        let keep = resolve_search_settings(&current, &body(ApiKeyAction::Keep, None));
        assert_eq!(keep.map(|s| s.api_key).ok(), Some("stored".to_owned()));
        let delete = resolve_search_settings(&current, &body(ApiKeyAction::Delete, None));
        assert_eq!(delete.map(|s| s.api_key).ok(), Some(String::new()));
        let replace =
            resolve_search_settings(&current, &body(ApiKeyAction::Replace, Some(" new ")));
        assert_eq!(replace.map(|s| s.api_key).ok(), Some("new".to_owned()));
        assert!(resolve_search_settings(&current, &body(ApiKeyAction::Replace, None)).is_err());
    }
}
