//! Health check, authentication, preferences, published models, and Bot display settings routes.

use axum::extract::{Query, State};
use axum::http::header::{CACHE_CONTROL, LOCATION};
use axum::http::{HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use axum_extra::extract::CookieJar;
use axum_extra::extract::cookie::{Cookie, SameSite};
use chrono::{Duration as ChronoDuration, Utc};
use ochi_protocol::api::{
    LoginRequest, LoginResponse, MeResponse, ModelDto, UpdatePreferencesRequest,
};
use ochi_protocol::domain::{ModelKind, ProviderProtocol, ReasoningControlKind, UserPreferences};
use ochi_protocol::i18n::ErrorCode;
use ochi_store::StoreError;
use ochi_store::providers::{ModelReasoningMetadata, ModelRecord};
use rand::RngCore;
use serde::{Deserialize, Serialize};
use time::Duration as CookieDuration;

use crate::error::{ApiError, ApiResult};
use crate::extractors::{
    ApiJson, AuthUser, SESSION_COOKIE_NAME, SameOriginGuard, hash_session_token,
};
use crate::state::AppState;

const LOGIN_LIFETIME_DAYS: i64 = 30;

/// Mounts `/healthz` and core auth/bootstrap `/api/v1/*` routes.
pub fn router() -> Router<AppState> {
    Router::new()
        .route("/healthz", get(healthz))
        .route("/api/v1/auth/login", post(login))
        .route("/api/v1/auth/logout", post(logout))
        .route(
            "/api/v1/auth/webview",
            get(webview_auth_get).post(webview_auth_post),
        )
        .route("/api/v1/auth/me", get(me))
        .route(
            "/api/v1/preferences",
            get(get_preferences).patch(patch_preferences),
        )
        .route("/api/v1/models", get(list_models))
        .route("/api/v1/image-models", get(list_image_models))
        .route("/api/v1/bot-settings", get(bot_settings))
}

#[derive(Serialize)]
struct HealthzResponse {
    status: &'static str,
}

async fn healthz() -> Json<HealthzResponse> {
    Json(HealthzResponse { status: "ok" })
}

async fn login(
    State(state): State<AppState>,
    jar: CookieJar,
    ApiJson(req): ApiJson<LoginRequest>,
) -> ApiResult<Response> {
    let username = req.username.trim();
    if username.is_empty() || req.password.is_empty() {
        return Err(ApiError::new(ErrorCode::InvalidCredentials));
    }

    let auth_rec = state
        .store
        .get_user_auth_by_username(username)
        .await
        .map_err(|err| match err {
            StoreError::NotFound => ApiError::new(ErrorCode::InvalidCredentials),
            err => err.into(),
        })?;

    let _guard = state.engine.accounts().begin(auth_rec.user.id)?;

    if !auth_rec.user.enabled {
        return Err(ApiError::new(ErrorCode::AccountDisabled));
    }

    let password = req.password;
    let hash = auth_rec.password_hash;
    let verified = tokio::task::spawn_blocking(move || bcrypt::verify(&password, &hash))
        .await
        .map_err(|_| ApiError::new(ErrorCode::LoginFailed))?
        .unwrap_or(false);

    if !verified {
        return Err(ApiError::new(ErrorCode::InvalidCredentials));
    }

    if let Some(prev_cookie) = jar.get(SESSION_COOKIE_NAME) {
        revoke_session(&state, prev_cookie.value()).await;
    }

    let mut raw_bytes = [0_u8; 32];
    rand::rngs::OsRng.fill_bytes(&mut raw_bytes);
    let token = hex::encode(raw_bytes);
    let token_hash = hash_session_token(&token);
    let expires_at = Utc::now() + ChronoDuration::days(LOGIN_LIFETIME_DAYS);

    state
        .store
        .create_login_session(&token_hash, auth_rec.user.id, expires_at)
        .await?;

    let cookie = build_session_cookie(token.clone(), state.secure_cookies);
    let updated_jar = jar.add(cookie);

    let payload = LoginResponse {
        token,
        expires_at,
        user: auth_rec.user,
    };

    let mut resp = (updated_jar, Json(payload)).into_response();
    resp.headers_mut()
        .insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    Ok(resp)
}

/// Revokes a replaced or signed-out session. A failure is logged and never blocks
/// the response, which must still replace or clear the client's cookie.
async fn revoke_session(state: &AppState, token: &str) {
    if let Err(err) = state
        .store
        .delete_login_session(&hash_session_token(token))
        .await
    {
        tracing::warn!(error = %err, "failed to revoke login session");
    }
}

async fn logout(
    State(state): State<AppState>,
    jar: CookieJar,
    headers: HeaderMap,
) -> ApiResult<Response> {
    if let Some(auth_val) = headers
        .get(axum::http::header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
    {
        let mut iter = auth_val.split_whitespace();
        if let (Some(scheme), Some(tok), None) = (iter.next(), iter.next(), iter.next())
            && scheme.eq_ignore_ascii_case("bearer")
            && !tok.is_empty()
        {
            revoke_session(&state, tok).await;
        }
    }
    if let Some(cookie) = jar.get(SESSION_COOKIE_NAME) {
        revoke_session(&state, cookie.value()).await;
    }

    let cleared = clear_session_cookie(state.secure_cookies);
    Ok((jar.add(cleared), StatusCode::NO_CONTENT).into_response())
}

#[derive(Deserialize)]
struct WebviewQuery {
    #[serde(default)]
    next: Option<String>,
}

async fn webview_auth_get(
    State(state): State<AppState>,
    auth: AuthUser,
    Query(query): Query<WebviewQuery>,
    jar: CookieJar,
) -> ApiResult<Response> {
    // GET bootstrap is strictly for native WebView clients presenting an explicit
    // `Authorization: Bearer` header; reject cookie-only cross-site GET CSRF.
    if !auth.via_bearer {
        return Err(ApiError::new(ErrorCode::Forbidden));
    }

    let next = query.next.as_deref().unwrap_or("");
    if !is_valid_webview_next(next) {
        return Err(ApiError::new(ErrorCode::BadRequest));
    }
    let location = HeaderValue::from_str(next).map_err(|_| ApiError::new(ErrorCode::BadRequest))?;

    let cookie = build_session_cookie(auth.raw_token, state.secure_cookies);
    let updated_jar = jar.add(cookie);
    let mut resp = (updated_jar, StatusCode::SEE_OTHER).into_response();
    resp.headers_mut().insert(LOCATION, location);
    resp.headers_mut()
        .insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    Ok(resp)
}

async fn webview_auth_post(
    State(state): State<AppState>,
    _origin: SameOriginGuard,
    auth: AuthUser,
    jar: CookieJar,
) -> ApiResult<Response> {
    let cookie = build_session_cookie(auth.raw_token, state.secure_cookies);
    let updated_jar = jar.add(cookie);
    let mut resp = (updated_jar, StatusCode::NO_CONTENT).into_response();
    resp.headers_mut()
        .insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    Ok(resp)
}

fn is_valid_webview_next(raw: &str) -> bool {
    if raw.is_empty()
        || !raw.starts_with('/')
        || raw.starts_with("//")
        || raw.contains(['\\', '\r', '\n', '\0'])
        || raw.contains("..")
    {
        return false;
    }
    let path = raw.split(['?', '#']).next().unwrap_or("");
    path.starts_with("/api/v1/")
        || path == "/computer-frame"
        || path == "/native/computer"
        || path == "/admin/providers"
}

async fn me(State(state): State<AppState>, auth: AuthUser) -> ApiResult<Json<MeResponse>> {
    let bootstrap = state.store.get_account_bootstrap(auth.user.id).await?;

    Ok(Json(MeResponse {
        user: auth.user,
        preferences: bootstrap.preferences,
        main_assistant_id: bootstrap.main_assistant_id,
        bot_process_visible: bootstrap.bot_process_visible,
    }))
}

async fn get_preferences(
    State(state): State<AppState>,
    auth: AuthUser,
) -> ApiResult<Json<UserPreferences>> {
    let prefs = state.store.get_user_preferences(auth.user.id).await?;
    Ok(Json(prefs))
}

async fn patch_preferences(
    State(state): State<AppState>,
    auth: AuthUser,
    ApiJson(req): ApiJson<UpdatePreferencesRequest>,
) -> ApiResult<Json<UserPreferences>> {
    let mut prefs = state.store.get_user_preferences(auth.user.id).await?;

    if let Some(mem) = req.memory_enabled {
        prefs.memory_enabled = mem;
    }
    if let Some(comp) = req.computer_default {
        prefs.computer_default = comp;
    }
    if let Some(model_choice) = req.preferred_model_id {
        if let Some(mid) = model_choice {
            match state.store.get_published_model(mid, ModelKind::Chat).await {
                Err(StoreError::NotFound) => return Err(ErrorCode::ModelUnavailable.into()),
                model => model?,
            };
        }
        prefs.preferred_model_id = model_choice;
    }
    if let Some(lang) = req.language {
        prefs.language = lang;
    }
    if let Some(dict) = req.dictation_mode {
        prefs.dictation_mode = dict;
    }

    let saved = state
        .store
        .save_user_preferences(auth.user.id, &prefs)
        .await?;
    Ok(Json(saved))
}

#[derive(Serialize)]
struct ModelsListResponse {
    items: Vec<ModelDto>,
    models: Vec<ModelDto>,
}

async fn list_models(
    State(state): State<AppState>,
    _auth: AuthUser,
) -> ApiResult<Json<ModelsListResponse>> {
    let records = state.store.list_published_models(ModelKind::Chat).await?;
    let list: Vec<ModelDto> = records.into_iter().map(published_model).collect();
    Ok(Json(ModelsListResponse {
        items: list.clone(),
        models: list,
    }))
}

async fn list_image_models(
    State(state): State<AppState>,
    _auth: AuthUser,
) -> ApiResult<Json<ModelsListResponse>> {
    let records = state.store.list_published_models(ModelKind::Image).await?;
    let list: Vec<ModelDto> = records.into_iter().map(published_model).collect();
    Ok(Json(ModelsListResponse {
        items: list.clone(),
        models: list,
    }))
}

fn published_model(record: ModelRecord) -> ModelDto {
    let ModelRecord {
        mut model,
        provider_protocol,
        metadata,
        ..
    } = record;
    let reasoning = ModelReasoningMetadata::from(&metadata);
    let has_reasoning_parameter = model.kind == ModelKind::Chat
        && reasoning
            .effort_parameter
            .is_some_and(|name| !name.trim().is_empty());
    if model.reasoning_kind == ReasoningControlKind::Budget
        && has_reasoning_parameter
        && provider_protocol == ProviderProtocol::OpenAi
    {
        model.reasoning_budget_min = reasoning.reasoning_budget_min.filter(|n| *n > 0);
        model.reasoning_budget_max = reasoning.reasoning_budget_max.filter(|n| *n > 0);
        model.reasoning_budget_default = reasoning.reasoning_budget.filter(|n| *n > 0);
        model.efforts.clear();
        model.default_effort.clear();
        return model;
    }

    let can_set_effort = has_reasoning_parameter
        && matches!(
            provider_protocol,
            ProviderProtocol::OpenAi | ProviderProtocol::OpenAiResponses
        )
        && matches!(
            model.reasoning_kind,
            ReasoningControlKind::Effort
                | ReasoningControlKind::Toggle
                | ReasoningControlKind::Unknown
        );
    let has_wire_value = |effort: &str| {
        can_set_effort
            && !effort.is_empty()
            && (metadata.get("effort_value").is_some()
                || reasoning
                    .effort_mapping
                    .is_some_and(|values| values.contains_key(effort)))
    };
    model.efforts.retain(|effort| has_wire_value(effort));
    if !has_wire_value(&model.default_effort) {
        model.default_effort.clear();
    }
    if model.efforts.is_empty()
        && model.default_effort.is_empty()
        && !matches!(
            model.reasoning_kind,
            ReasoningControlKind::None | ReasoningControlKind::Always
        )
    {
        model.reasoning_kind = ReasoningControlKind::Unknown;
    } else if model.reasoning_kind == ReasoningControlKind::Unknown {
        model.reasoning_kind = ReasoningControlKind::Effort;
    }
    model
}

#[derive(Serialize)]
#[allow(clippy::struct_field_names)]
struct BotSettingsPublicResponse {
    bot_model_id: Option<ochi_protocol::ids::ModelId>,
    bot_effort: String,
    bot_process_visible: bool,
}

async fn bot_settings(
    State(state): State<AppState>,
    _auth: AuthUser,
) -> ApiResult<Json<BotSettingsPublicResponse>> {
    let settings = state.store.get_app_settings().await?;
    Ok(Json(BotSettingsPublicResponse {
        bot_model_id: settings.bot_model_id,
        bot_effort: settings.bot_effort,
        bot_process_visible: settings.bot_process_visible,
    }))
}

fn build_session_cookie(token: String, secure: bool) -> Cookie<'static> {
    Cookie::build((SESSION_COOKIE_NAME, token))
        .path("/")
        .http_only(true)
        .secure(secure)
        .same_site(SameSite::Lax)
        .max_age(CookieDuration::days(LOGIN_LIFETIME_DAYS))
        .build()
}

fn clear_session_cookie(secure: bool) -> Cookie<'static> {
    Cookie::build((SESSION_COOKIE_NAME, String::new()))
        .path("/")
        .http_only(true)
        .secure(secure)
        .same_site(SameSite::Lax)
        .max_age(CookieDuration::ZERO)
        .build()
}
