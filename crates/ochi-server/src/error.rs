//! Localized API error responses (`{ code, message, params? }` + `Content-Language`
//! + `Vary: Accept-Language`).
//!
//! Handlers only choose a code; [`localize_errors`] renders the message in the
//! request's locale (the account preference once [`crate::extractors::AuthUser`]
//! has resolved it).

use std::sync::{Arc, OnceLock};

use axum::Json;
use axum::extract::Request;
use axum::http::header::{ACCEPT_LANGUAGE, CONTENT_LANGUAGE, VARY};
use axum::http::{HeaderValue, StatusCode};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use ochi_engine::artifacts::ArtifactError;
use ochi_engine::error::EngineError;
use ochi_llm::speech::SpeechError;
use ochi_protocol::i18n::{ApiErrorBody, ErrorCode, ErrorParams, Locale};
use ochi_store::error::StoreError;
use ochi_workspace::error::WorkspaceError;

/// Structured HTTP API error rendered as localized `{ code, message, params? }`.
#[derive(Debug, Clone)]
pub struct ApiError {
    pub status: StatusCode,
    pub code: ErrorCode,
    pub params: Option<ErrorParams>,
}

impl ApiError {
    /// Creates an error with the default HTTP status for `code`.
    pub fn new(code: ErrorCode) -> Self {
        Self {
            status: StatusCode::from_u16(code.http_status())
                .unwrap_or(StatusCode::INTERNAL_SERVER_ERROR),
            code,
            params: None,
        }
    }

    /// Creates an error with interpolation parameters.
    pub fn with_params(code: ErrorCode, params: ErrorParams) -> Self {
        Self {
            params: Some(params),
            ..Self::new(code)
        }
    }

    /// Overrides the HTTP status code.
    pub fn with_status(mut self, status: StatusCode) -> Self {
        self.status = status;
        self
    }

    fn render(&self, locale: Locale) -> Response {
        let body = ApiErrorBody::localized(self.code, locale, self.params.clone());
        let mut response = (self.status, Json(body)).into_response();
        let headers = response.headers_mut();
        headers.insert(CONTENT_LANGUAGE, HeaderValue::from_static(locale.tag()));
        headers.insert(VARY, HeaderValue::from_static("Accept-Language"));
        response
    }
}

impl From<ErrorCode> for ApiError {
    fn from(code: ErrorCode) -> Self {
        Self::new(code)
    }
}

impl From<EngineError> for ApiError {
    fn from(err: EngineError) -> Self {
        let code = err.error_code();
        if code == ErrorCode::InternalError {
            tracing::error!(error = %err, "request failed");
        }
        Self {
            params: err.error_params(),
            ..Self::new(code)
        }
    }
}

impl From<StoreError> for ApiError {
    fn from(err: StoreError) -> Self {
        EngineError::from(err).into()
    }
}

impl From<WorkspaceError> for ApiError {
    fn from(err: WorkspaceError) -> Self {
        EngineError::from(err).into()
    }
}

impl From<ArtifactError> for ApiError {
    fn from(err: ArtifactError) -> Self {
        EngineError::from(err).into()
    }
}

impl From<SpeechError> for ApiError {
    fn from(err: SpeechError) -> Self {
        Self {
            params: err.params,
            ..Self::new(err.code)
        }
    }
}

/// Request-scoped locale, refined by the authentication extractor.
#[derive(Debug, Clone, Default)]
pub(crate) struct LocaleSlot(Arc<OnceLock<Locale>>);

impl LocaleSlot {
    pub(crate) fn set(&self, locale: Locale) {
        // The first authenticated extraction of a request decides; later ones agree.
        let _ = self.0.set(locale);
    }
}

/// Middleware that renders any [`ApiError`] response in the request's locale.
pub async fn localize_errors(mut request: Request, next: Next) -> Response {
    let negotiated = Locale::negotiate(
        request
            .headers()
            .get(ACCEPT_LANGUAGE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or(""),
    );
    let slot = LocaleSlot::default();
    request.extensions_mut().insert(slot.clone());
    let mut response = next.run(request).await;
    match response.extensions_mut().remove::<ApiError>() {
        Some(error) => error.render(slot.0.get().copied().unwrap_or(negotiated)),
        None => response,
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let mut response = self.render(Locale::En);
        response.extensions_mut().insert(self);
        response
    }
}

/// Convenience result alias for HTTP handlers.
pub type ApiResult<T> = Result<T, ApiError>;
