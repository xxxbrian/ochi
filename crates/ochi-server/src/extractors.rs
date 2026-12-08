//! Axum request extractors for authentication (`AuthUser`, `AdminUser`),
//! session token hashing, and the JSON body extractor (`ApiJson`).

use axum::Json;
use axum::extract::{FromRequest, FromRequestParts, Request};
use axum::http::StatusCode;
use axum::http::header::{ACCEPT_LANGUAGE, AUTHORIZATION, HOST, ORIGIN};
use axum::http::request::Parts;
use axum_extra::extract::CookieJar;
use ochi_protocol::domain::{UserDto, UserRole};
use ochi_protocol::i18n::{ErrorCode, Locale};
use ochi_store::StoreError;
use serde::de::DeserializeOwned;
use sha2::{Digest, Sha256};

use crate::error::{ApiError, LocaleSlot};
use crate::state::AppState;

/// Session cookie name shared with Web and native WebView bridges.
pub const SESSION_COOKIE_NAME: &str = "ochi_session";

/// SHA-256 hex digest of a raw session bearer/cookie token.
pub fn hash_session_token(raw: &str) -> String {
    let digest = Sha256::digest(raw.as_bytes());
    hex::encode(digest)
}

/// Extracts the raw session token from `Authorization: Bearer <token>` (taking
/// precedence for native clients) or the `ochi_session` cookie.
pub fn extract_raw_token(parts: &Parts) -> Option<String> {
    if let Some(auth_val) = parts.headers.get(AUTHORIZATION)
        && let Ok(text) = auth_val.to_str()
    {
        let mut iter = text.split_whitespace();
        if let (Some(scheme), Some(tok), None) = (iter.next(), iter.next(), iter.next())
            && scheme.eq_ignore_ascii_case("bearer")
            && !tok.is_empty()
        {
            return Some(tok.to_owned());
        }
        // Explicit Authorization header with non-Bearer scheme must not fall back to cookie.
        return None;
    }

    let jar = CookieJar::from_headers(&parts.headers);
    jar.get(SESSION_COOKIE_NAME)
        .map(|c| c.value().to_owned())
        .filter(|v| !v.is_empty())
}

/// Verifies `Origin` matches `Host` when `Origin` is present (CSRF defense for
/// cookie-authenticated WebSocket upgrades and desktop control mutations).
pub fn is_same_origin(parts: &Parts) -> bool {
    let Some(origin) = parts.headers.get(ORIGIN).and_then(|v| v.to_str().ok()) else {
        return true;
    };
    let Some(host) = parts.headers.get(HOST).and_then(|v| v.to_str().ok()) else {
        return false;
    };
    let Ok(parsed) = url::Url::parse(origin) else {
        return false;
    };
    let Some(origin_host) = parsed.host_str() else {
        return false;
    };
    let origin_authority = match parsed.port() {
        Some(port) => format!("{origin_host}:{port}"),
        None => origin_host.to_owned(),
    };
    origin_authority.eq_ignore_ascii_case(host)
}

/// [`axum::Json`] request body whose rejections keep the `{code, message}` error contract.
#[derive(Debug, Clone, Copy)]
pub struct ApiJson<T>(pub T);

impl<S, T> FromRequest<S> for ApiJson<T>
where
    T: DeserializeOwned,
    S: Send + Sync,
{
    type Rejection = ApiError;

    async fn from_request(request: Request, state: &S) -> Result<Self, Self::Rejection> {
        match Json::<T>::from_request(request, state).await {
            Ok(Json(body)) => Ok(Self(body)),
            Err(rejection) if rejection.status() == StatusCode::PAYLOAD_TOO_LARGE => {
                Err(ErrorCode::PayloadTooLarge.into())
            }
            Err(_) => Err(ErrorCode::BadRequest.into()),
        }
    }
}

/// Authenticated user resolved from `Authorization: Bearer` or `ochi_session` cookie.
#[derive(Clone)]
pub struct AuthUser {
    pub user: UserDto,
    pub locale: Locale,
    pub raw_token: String,
    pub token_hash: String,
    pub via_bearer: bool,
}

impl std::fmt::Debug for AuthUser {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("AuthUser")
            .field("user", &self.user)
            .field("locale", &self.locale)
            .field(
                "raw_token",
                &if self.raw_token.is_empty() {
                    ""
                } else {
                    "<redacted>"
                },
            )
            .field("token_hash", &self.token_hash)
            .field("via_bearer", &self.via_bearer)
            .finish()
    }
}

/// Rejects cross-origin browser requests (`Origin` header present and not matching `Host`).
#[derive(Debug, Clone, Copy)]
pub struct SameOriginGuard;

impl FromRequestParts<AppState> for SameOriginGuard {
    type Rejection = ApiError;

    fn from_request_parts(
        parts: &mut Parts,
        _state: &AppState,
    ) -> impl std::future::Future<Output = Result<Self, Self::Rejection>> + Send {
        if !is_same_origin(parts) {
            return std::future::ready(Err(ApiError::new(ErrorCode::Forbidden)));
        }
        std::future::ready(Ok(Self))
    }
}

impl FromRequestParts<AppState> for AuthUser {
    type Rejection = ApiError;

    async fn from_request_parts(
        parts: &mut Parts,
        state: &AppState,
    ) -> Result<Self, Self::Rejection> {
        let via_bearer = parts.headers.contains_key(AUTHORIZATION);
        let Some(raw_token) = extract_raw_token(parts) else {
            return Err(ErrorCode::Unauthenticated.into());
        };
        let token_hash = hash_session_token(&raw_token);
        let (user, language) = state
            .store
            .resolve_login_session_with_language(&token_hash)
            .await
            .map_err(|err| match err {
                StoreError::NotFound => ApiError::new(ErrorCode::Unauthenticated),
                err => err.into(),
            })?;
        let locale = language.resolve(
            parts
                .headers
                .get(ACCEPT_LANGUAGE)
                .and_then(|v| v.to_str().ok())
                .unwrap_or(""),
        );
        // A disabled account's preference no longer applies; answer in the request locale.
        if !user.enabled {
            return Err(ErrorCode::AccountDisabled.into());
        }
        if let Some(slot) = parts.extensions.get::<LocaleSlot>() {
            slot.set(locale);
        }

        Ok(Self {
            user,
            locale,
            raw_token,
            token_hash,
            via_bearer,
        })
    }
}

/// Authenticated administrator user (`role == UserRole::Admin`).
#[derive(Debug, Clone)]
pub struct AdminUser(pub AuthUser);

impl std::ops::Deref for AdminUser {
    type Target = AuthUser;

    fn deref(&self) -> &Self::Target {
        &self.0
    }
}

impl FromRequestParts<AppState> for AdminUser {
    type Rejection = ApiError;

    async fn from_request_parts(
        parts: &mut Parts,
        state: &AppState,
    ) -> Result<Self, Self::Rejection> {
        let auth = AuthUser::from_request_parts(parts, state).await?;
        if auth.user.role != UserRole::Admin {
            return Err(ErrorCode::AdminRequired.into());
        }
        Ok(Self(auth))
    }
}
