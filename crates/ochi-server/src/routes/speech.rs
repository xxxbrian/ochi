//! Speech dictation (STT) and read-aloud synthesis (TTS) endpoints:
//! - `GET /api/v1/speech/capabilities`
//! - `POST /api/v1/speech/transcribe` (<= 10 MiB multipart)
//! - `POST /api/v1/speech/synthesize` (1..=2000 chars -> audio bytes)

use std::collections::BTreeMap;

use axum::extract::{DefaultBodyLimit, Multipart, State};
use axum::http::header::{CACHE_CONTROL, CONTENT_TYPE, X_CONTENT_TYPE_OPTIONS};
use axum::http::{HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use ochi_llm::config::ProviderConfig;
use ochi_llm::speech::{speech_media_type, synthesize_speech, transcribe_speech};
use ochi_protocol::domain::{ReasoningControlKind, SpeechOutputFormat};
use ochi_protocol::i18n::{ErrorCode, ErrorParams};
use ochi_protocol::ids::ProviderId;
use ochi_store::StoreError;
use ochi_store::providers::ProviderRecord;
use serde::{Deserialize, Serialize};

use crate::error::{ApiError, ApiResult};
use crate::extractors::{ApiJson, AuthUser};
use crate::state::AppState;

const MAX_RECORDING_SECONDS: u32 = 90;
pub(super) const MAX_SPEECH_UPLOAD_BYTES: usize = 10 << 20;
pub(super) const MAX_SPEECH_MULTIPART_BODY: usize = MAX_SPEECH_UPLOAD_BYTES + (256 << 10);
pub(super) const MAX_SPEECH_TEXT_HARD_LIMIT: usize = 2000;

pub(super) fn speech_recording_too_large() -> ApiError {
    ApiError::with_params(
        ErrorCode::SpeechRecordingTooLarge,
        ErrorParams::from([(
            "max".to_owned(),
            format!("{} MiB", MAX_SPEECH_UPLOAD_BYTES >> 20).into(),
        )]),
    )
}

pub(super) fn invalid_speech_text(max_chars: usize) -> ApiError {
    ApiError::with_params(
        ErrorCode::SpeechTextInvalid,
        ErrorParams::from([("max".to_owned(), max_chars.into())]),
    )
}

/// Mounts `/api/v1/speech/*`.
pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/v1/speech/capabilities", get(capabilities))
        .route(
            "/api/v1/speech/transcribe",
            post(transcribe).layer(DefaultBodyLimit::max(MAX_SPEECH_MULTIPART_BODY)),
        )
        .route("/api/v1/speech/synthesize", post(synthesize))
}

#[derive(Serialize)]
struct SpeechCapabilitiesResponse {
    dictation: bool,
    read_aloud: bool,
    max_recording_seconds: u32,
    max_upload_bytes: usize,
    max_text_characters: u32,
}

async fn capabilities(State(state): State<AppState>, _auth: AuthUser) -> ApiResult<Response> {
    let settings = state.store.get_app_settings().await?;
    let speech = &settings.speech_settings;

    let dictation = if speech.dictation_enabled
        && !speech.dictation_model.trim().is_empty()
        && let Some(pid) = speech.dictation_provider_id
    {
        speech_provider_usable(&state, pid).await?
    } else {
        false
    };

    let read_aloud = if speech.read_aloud_enabled
        && !speech.read_aloud_model.trim().is_empty()
        && !speech.read_aloud_voice.trim().is_empty()
        && let Some(pid) = speech.read_aloud_provider_id
    {
        speech_provider_usable(&state, pid).await?
    } else {
        false
    };

    let payload = SpeechCapabilitiesResponse {
        dictation,
        read_aloud,
        max_recording_seconds: MAX_RECORDING_SECONDS,
        max_upload_bytes: MAX_SPEECH_UPLOAD_BYTES,
        // The hard limit is a small constant.
        #[allow(clippy::cast_possible_truncation)]
        max_text_characters: speech
            .max_text_characters
            .clamp(1, MAX_SPEECH_TEXT_HARD_LIMIT as u32),
    };

    let mut resp = Json(payload).into_response();
    resp.headers_mut()
        .insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    Ok(resp)
}

#[derive(Serialize)]
struct TranscribeResponse {
    text: String,
}

async fn transcribe(
    State(state): State<AppState>,
    _auth: AuthUser,
    mut multipart: Multipart,
) -> ApiResult<Json<TranscribeResponse>> {
    let settings = state.store.get_app_settings().await?;
    let speech = &settings.speech_settings;

    let provider_id = speech
        .dictation_provider_id
        .filter(|_| speech.dictation_enabled && !speech.dictation_model.trim().is_empty())
        .ok_or_else(|| ApiError::new(ErrorCode::SpeechUnavailable))?;
    let provider = resolve_enabled_speech_provider(&state, provider_id).await?;

    let mut audio_bytes: Option<Vec<u8>> = None;
    while let Some(field) = multipart
        .next_field()
        .await
        .map_err(|_| speech_recording_too_large())?
    {
        if matches!(field.name(), Some("file" | "audio" | "recording")) && audio_bytes.is_none() {
            let bytes = field
                .bytes()
                .await
                .map_err(|_| speech_recording_too_large())?;
            if bytes.len() > MAX_SPEECH_UPLOAD_BYTES {
                return Err(speech_recording_too_large());
            }
            audio_bytes = Some(bytes.to_vec());
        }
    }

    let recording = audio_bytes
        .filter(|b| !b.is_empty())
        .ok_or_else(|| ApiError::new(ErrorCode::SpeechRecordingRequired))?;

    let config = build_speech_provider_config(&state, &provider, &speech.dictation_model);
    let text = transcribe_speech(&config, &recording).await?;

    Ok(Json(TranscribeResponse { text }))
}

#[derive(Deserialize)]
struct SynthesizeRequest {
    text: String,
    #[serde(default)]
    format: Option<SpeechOutputFormat>,
}

async fn synthesize(
    State(state): State<AppState>,
    _auth: AuthUser,
    ApiJson(req): ApiJson<SynthesizeRequest>,
) -> ApiResult<Response> {
    let settings = state.store.get_app_settings().await?;
    let speech = &settings.speech_settings;

    let provider_id = speech
        .read_aloud_provider_id
        .filter(|_| {
            speech.read_aloud_enabled
                && !speech.read_aloud_model.trim().is_empty()
                && !speech.read_aloud_voice.trim().is_empty()
        })
        .ok_or_else(|| ApiError::new(ErrorCode::SpeechUnavailable))?;
    let provider = resolve_enabled_speech_provider(&state, provider_id).await?;

    let text = req.text.trim();
    let max_chars = usize::try_from(speech.max_text_characters)
        .unwrap_or(MAX_SPEECH_TEXT_HARD_LIMIT)
        .clamp(1, MAX_SPEECH_TEXT_HARD_LIMIT);
    let char_count = text.chars().count();
    if char_count == 0 || char_count > max_chars {
        return Err(invalid_speech_text(max_chars));
    }

    let format = req.format.unwrap_or(speech.read_aloud_format);
    let config = build_speech_provider_config(&state, &provider, &speech.read_aloud_model);
    let audio = synthesize_speech(&config, speech.read_aloud_voice.trim(), text, format).await?;

    let mut resp = (StatusCode::OK, audio).into_response();
    let headers = resp.headers_mut();
    headers.insert(
        CONTENT_TYPE,
        HeaderValue::from_static(speech_media_type(format)),
    );
    headers.insert(CACHE_CONTROL, HeaderValue::from_static("private, no-store"));
    headers.insert(X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
    Ok(resp)
}

async fn speech_provider_usable(state: &AppState, provider_id: ProviderId) -> ApiResult<bool> {
    match resolve_enabled_speech_provider(state, provider_id).await {
        Ok(_) => Ok(true),
        Err(err) if err.code == ErrorCode::SpeechUnavailable => Ok(false),
        Err(err) => Err(err),
    }
}

/// The provider if it exists, is enabled and is usable; otherwise `SpeechUnavailable`.
pub(crate) async fn resolve_enabled_speech_provider(
    state: &AppState,
    provider_id: ProviderId,
) -> ApiResult<ProviderRecord> {
    let unavailable = || ApiError::new(ErrorCode::SpeechUnavailable);
    let record = match state.store.get_provider(provider_id).await {
        Err(StoreError::NotFound) => return Err(unavailable()),
        record => record?,
    };
    let keyless = record.api_key.is_empty() && !record.provider.allow_no_key;
    if !record.provider.enabled || keyless {
        return Err(unavailable());
    }
    Ok(record)
}

pub(crate) fn build_speech_provider_config(
    state: &AppState,
    provider: &ProviderRecord,
    remote_model: &str,
) -> ProviderConfig {
    let mut headers = BTreeMap::new();
    if let Some(obj) = provider.headers.as_object() {
        for (k, v) in obj {
            if let Some(s) = v.as_str() {
                headers.insert(k.clone(), s.to_owned());
            }
        }
    }

    let timeout_seconds = u32::try_from(provider.provider.timeout_seconds.max(5)).unwrap_or(120);
    let cfg = ProviderConfig {
        base_url: provider.provider.base_url.clone(),
        protocol: provider.provider.protocol,
        api_key: provider.api_key.clone(),
        remote_model: remote_model.trim().to_owned(),
        model_id: None,
        provider_id: Some(provider.provider.id),
        headers,
        timeout_seconds,
        allow_no_key: provider.provider.allow_no_key,
        effort: String::new(),
        effort_parameter: String::new(),
        effort_value: None,
        effort_mapping: BTreeMap::new(),
        reasoning_kind: ReasoningControlKind::None,
        reasoning_budget: 0,
        reasoning_budget_min: 0,
        reasoning_budget_max: 0,
        context_window: 0,
        output_token_limit: 0,
        supports_tools: false,
        supports_vision: false,
        observe_diagnostic: None,
        trace_sink: None,
    };
    state.engine.traces().attach(cfg)
}
