//! Typed model error classification, `Retry-After` parsing, and bounded
//! exponential backoff policy.
//!
//! Guarantees:
//! - Truncation (`OutputLimit`) and `ContentFilter` are never auto-retried.
//! - Committed streams (where tokens/reasoning/tool calls were already emitted)
//!   are never auto-replayed.
//! - Long server `Retry-After` delays (> 30s) are treated as terminal for the run.

use std::time::{Duration, SystemTime};

use ochi_protocol::i18n::ErrorCode;
use rand::Rng;
use serde::Serialize;

use crate::budget::ContextBudget;

/// Maximum inference attempts per turn (initial try + 2 retries).
pub const MAX_MODEL_ATTEMPTS: u32 = 3;

/// Maximum `Retry-After` duration we will sleep for before treating rate-limiting as terminal.
pub const MAX_RETRY_AFTER: Duration = Duration::from_secs(30);

/// High-level semantic classification of a model/provider failure.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ModelErrorClass {
    Authentication,
    Permission,
    Configuration,
    Billing,
    RateLimit,
    Unavailable,
    Timeout,
    Connection,
    Context,
    Stream,
    InvalidStream,
    ToolProtocol,
    OutputLimit,
    ContentFilter,
}

impl ModelErrorClass {
    /// Returns the canonical wire/diagnostic slug matching Ochi's error catalog.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Authentication => "authentication",
            Self::Permission => "permission",
            Self::Configuration => "configuration",
            Self::Billing => "billing",
            Self::RateLimit => "rate_limit",
            Self::Unavailable => "unavailable",
            Self::Timeout => "timeout",
            Self::Connection => "connection",
            Self::Context => "context",
            Self::Stream => "stream",
            Self::InvalidStream => "invalid_stream",
            Self::ToolProtocol => "tool_protocol",
            Self::OutputLimit => "output_limit",
            Self::ContentFilter => "content_filter",
        }
    }

    /// Maps this model error class to the shared protocol [`ErrorCode`].
    pub const fn error_code(self) -> ErrorCode {
        match self {
            Self::Authentication => ErrorCode::ModelAuthentication,
            Self::Permission => ErrorCode::ModelPermission,
            Self::Configuration => ErrorCode::ProviderConfigurationInvalid,
            Self::Billing => ErrorCode::ModelBilling,
            Self::RateLimit => ErrorCode::ModelRateLimit,
            Self::Unavailable => ErrorCode::ProviderRequestFailed,
            Self::Timeout => ErrorCode::RunTimeout,
            Self::Connection => ErrorCode::ModelConnection,
            Self::Context => ErrorCode::ModelContext,
            Self::Stream | Self::InvalidStream => ErrorCode::ModelStream,
            Self::ToolProtocol => ErrorCode::ModelToolProtocol,
            Self::OutputLimit => ErrorCode::ModelOutputLimit,
            Self::ContentFilter => ErrorCode::ModelContentFilter,
        }
    }

    /// Returns a human-readable default message for diagnostics.
    pub const fn default_message(self) -> &'static str {
        match self {
            Self::Authentication => "model authentication failed; check provider credentials",
            Self::Permission => "model access was denied; check provider permissions",
            Self::Configuration => "model request or provider configuration is invalid",
            Self::Billing => "model provider usage or credit limit was reached",
            Self::RateLimit => "model provider rate limit was reached",
            Self::Unavailable => "model provider is temporarily unavailable",
            Self::Timeout => "model request timed out",
            Self::Connection => "model provider connection failed",
            Self::Context => "model context window was exceeded",
            Self::Stream => "model stream ended before completion",
            Self::InvalidStream => "model returned an invalid stream",
            Self::ToolProtocol => "model returned an invalid tool call",
            Self::OutputLimit => "model response ended with an output limit",
            Self::ContentFilter => "model response was stopped by the provider content filter",
        }
    }
}

/// Structured, typed error returned by `ochi-llm` operations.
#[derive(Debug, thiserror::Error)]
#[error("{}", self.display_message())]
pub struct ModelError {
    pub class: ModelErrorClass,
    pub code: Option<String>,
    pub tool_index: Option<usize>,
    pub status_code: Option<u16>,
    pub retry_after: Option<Duration>,
    pub retryable: bool,
    /// `true` once any output was committed to the caller; committed attempts
    /// must never be auto-replayed.
    pub committed: bool,
    pub detail: Option<String>,
    #[source]
    pub source: Option<Box<dyn std::error::Error + Send + Sync>>,
}

impl ModelError {
    /// Constructs a non-retryable error for `class`.
    pub fn new(class: ModelErrorClass) -> Self {
        Self {
            class,
            code: None,
            tool_index: None,
            status_code: None,
            retry_after: None,
            retryable: false,
            committed: false,
            detail: None,
            source: None,
        }
    }

    /// Marks this error as eligible for automatic retry (if uncommitted).
    pub const fn retryable(mut self, yes: bool) -> Self {
        self.retryable = yes;
        self
    }

    /// Attaches an HTTP status code.
    pub const fn with_status(mut self, status: u16) -> Self {
        self.status_code = Some(status);
        self
    }

    /// Attaches a sub-code (e.g. tool protocol error code).
    pub fn with_code(mut self, code: impl Into<String>) -> Self {
        self.code = Some(code.into());
        self
    }

    /// Attaches a tool call index for tool protocol errors.
    pub const fn with_tool_index(mut self, index: Option<usize>) -> Self {
        self.tool_index = index;
        self
    }

    /// Attaches a parsed `Retry-After` delay.
    pub const fn with_retry_after(mut self, delay: Option<Duration>) -> Self {
        self.retry_after = delay;
        self
    }

    /// Attaches an explanatory detail message.
    pub fn with_detail(mut self, detail: impl Into<String>) -> Self {
        self.detail = Some(detail.into());
        self
    }

    /// Attaches an underlying source error.
    pub fn with_source(mut self, source: impl std::error::Error + Send + Sync + 'static) -> Self {
        self.source = Some(Box::new(source));
        self
    }

    /// Helper for tool protocol validation failures.
    pub fn tool_protocol(code: impl Into<String>, tool_index: Option<usize>) -> Self {
        Self::new(ModelErrorClass::ToolProtocol)
            .with_code(code)
            .with_tool_index(tool_index)
    }

    /// Helper for interrupted SSE streams (retryable before output commits).
    pub fn interrupted_stream(detail: impl Into<String>) -> Self {
        Self::new(ModelErrorClass::Stream)
            .retryable(true)
            .with_detail(detail)
    }

    /// Maps this error to its shared [`ErrorCode`].
    pub const fn error_code(&self) -> ErrorCode {
        self.class.error_code()
    }

    /// Formats a safe user/diagnostic message (never includes credentials or raw bodies).
    pub fn display_message(&self) -> String {
        let base = self.class.default_message();
        match self.status_code {
            Some(status) if status > 0 => format!("{base} (HTTP {status})"),
            _ => base.to_owned(),
        }
    }
}

/// Error returned when a prompt cannot fit within the model's context budget
/// even after safe compaction.
#[derive(Debug, Clone, thiserror::Error)]
#[error(
    "model context cannot fit the current user input, instructions and tool schemas after safe compaction (estimated input {}, available {}); shorten the current input or reduce enabled tools",
    budget.input_tokens,
    budget.limit_input_tokens
)]
pub struct ContextBudgetError {
    pub budget: ContextBudget,
}

/// Safe, redacted diagnostic event emitted by `ochi-llm` (excludes request bodies,
/// tool outputs, and credentials).
#[derive(Debug, Clone, Serialize)]
pub struct Diagnostic {
    pub kind: String,
    pub class: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_index: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub attempt: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status_code: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub budget: Option<ContextBudget>,
}

impl Diagnostic {
    /// Builds a diagnostic event from a [`ModelError`].
    pub fn from_model_error(kind: impl Into<String>, attempt: u32, err: &ModelError) -> Self {
        Self {
            kind: kind.into(),
            class: err.class.as_str().to_owned(),
            code: err.code.clone(),
            tool_index: err.tool_index,
            attempt: Some(attempt),
            status_code: err.status_code,
            message: Some(err.display_message()),
            budget: None,
        }
    }
}

/// Classifies an HTTP error response body from an OpenAI-compatible provider.
pub fn classify_http_error(
    status: u16,
    body: &[u8],
    retry_after_header: Option<&str>,
) -> ModelError {
    #[derive(serde::Deserialize)]
    struct Envelope {
        #[serde(default)]
        error: Inner,
    }
    #[derive(serde::Deserialize, Default)]
    struct Inner {
        #[serde(default)]
        code: Option<serde_json::Value>,
        #[serde(default, rename = "type")]
        kind: Option<String>,
        #[serde(default)]
        message: Option<String>,
    }

    let parsed = serde_json::from_slice::<Envelope>(body).ok();
    let code_str = parsed
        .as_ref()
        .and_then(|e| e.error.code.as_ref())
        .map_or_default(|v| match v {
            serde_json::Value::String(s) => s.clone(),
            other => other.to_string(),
        });
    let type_str = parsed
        .as_ref()
        .and_then(|e| e.error.kind.clone())
        .unwrap_or_default();
    let message = parsed
        .as_ref()
        .and_then(|e| e.error.message.clone())
        .unwrap_or_default();

    let combined_code = format!("{code_str} {type_str}");
    classify_provider_error(status, &combined_code, &message, retry_after_header)
}

/// Classifies an upstream provider error from HTTP status + error code/type + message.
pub fn classify_provider_error(
    status: u16,
    code: &str,
    message: &str,
    retry_after_header: Option<&str>,
) -> ModelError {
    let code_lc = code.to_ascii_lowercase();
    let msg_lc = message.to_ascii_lowercase();
    let retry_after = retry_after_header.and_then(|v| parse_retry_after(v, SystemTime::now()));

    let (class, retryable) = if code_lc.contains("context_length_exceeded")
        || code_lc.contains("context_window_exceeded")
        || ((status == 400 || status == 413 || status == 0)
            && (msg_lc.contains("maximum context length")
                || msg_lc.contains("context window")
                || msg_lc.contains("too many tokens")))
    {
        (ModelErrorClass::Context, false)
    } else if code_lc.contains("insufficient_quota")
        || code_lc.contains("credit_balance_exhausted")
        || code_lc.contains("spend_limit_exceeded")
        || code_lc.contains("usage_limit_exceeded")
    {
        (ModelErrorClass::Billing, false)
    } else if status == 401 || code_lc.contains("authentication_error") {
        (ModelErrorClass::Authentication, false)
    } else if status == 403 || code_lc.contains("permission_denied") {
        (ModelErrorClass::Permission, false)
    } else if status == 429 || code_lc.contains("rate_limit_exceeded") {
        (ModelErrorClass::RateLimit, true)
    } else if status == 408 || code_lc.contains("request_timeout") {
        (ModelErrorClass::Timeout, true)
    } else if matches!(status, 500 | 502 | 503 | 504)
        || code_lc.contains("server_error")
        || code_lc.contains("server_overloaded")
        || code_lc.contains("internal_error")
    {
        (ModelErrorClass::Unavailable, true)
    } else {
        (ModelErrorClass::Configuration, false)
    };

    let mut err = ModelError::new(class)
        .retryable(retryable)
        .with_retry_after(retry_after);
    if status > 0 {
        err = err.with_status(status);
    }
    if !message.is_empty() {
        err = err.with_detail(message.to_owned());
    }
    err
}

/// Classifies a `reqwest` transport error into a typed [`ModelError`].
pub fn classify_transport_error(err: reqwest::Error) -> ModelError {
    if err.is_timeout() {
        return ModelError::new(ModelErrorClass::Timeout)
            .retryable(true)
            .with_source(err);
    }
    let text = err.to_string().to_ascii_lowercase();
    if text.contains("certificate") || text.contains("invalid peer") || text.contains("tls") {
        return ModelError::new(ModelErrorClass::Configuration).with_source(err);
    }
    ModelError::new(ModelErrorClass::Connection)
        .retryable(true)
        .with_source(err)
}

/// Parses an HTTP `Retry-After` header (either positive delta seconds or HTTP-date).
pub fn parse_retry_after(raw: &str, now: SystemTime) -> Option<Duration> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Ok(seconds) = trimmed.parse::<f64>()
        && seconds.is_finite()
        && seconds > 0.0
    {
        let capped = seconds.min(86_400.0);
        return Some(Duration::from_secs_f64(capped));
    }
    if let Ok(target) = httpdate::parse_http_date(trimmed)
        && let Ok(delta) = target.duration_since(now)
        && !delta.is_zero()
    {
        return Some(delta);
    }
    None
}

/// Computes the backoff delay for `attempt` (1-indexed), or `None` if the
/// error must not be retried.
pub fn retry_delay(err: &ModelError, attempt: u32) -> Option<Duration> {
    if attempt >= MAX_MODEL_ATTEMPTS || !err.retryable || err.committed {
        return None;
    }
    if let Some(ra) = err.retry_after
        && ra > MAX_RETRY_AFTER
    {
        // A long server delay is terminal for this run, never shortened or ignored.
        return None;
    }

    let shift = attempt.saturating_sub(1).min(6);
    let base_ms = 500_u64.saturating_mul(1_u64 << shift);
    let jitter_max = (base_ms / 2).saturating_add(1);
    let jitter = rand::rng().random_range(0..jitter_max);
    let mut delay = Duration::from_millis(base_ms.saturating_add(jitter));
    if let Some(ra) = err.retry_after
        && delay < ra
    {
        delay = ra;
    }
    Some(delay)
}
