//! Domain error types for `ochi-engine`, mapping every subsystem failure to a
//! canonical [`ErrorCode`] and localized message without leaking internal causes.

use ochi_llm::error::ModelError;
use ochi_protocol::i18n::{ErrorCode, ErrorParams, Locale};
use ochi_runtime::error::RuntimeError;
use ochi_store::error::StoreError;
use ochi_workspace::error::WorkspaceError;
use ochi_workspace::websearch::SearchError;

/// Convenience result alias for engine operations.
pub type EngineResult<T> = Result<T, EngineError>;

/// Structured engine failure carrying a public [`ErrorCode`] and optional detail.
#[derive(Debug, thiserror::Error)]
pub enum EngineError {
    /// Storage layer failure.
    #[error("storage error: {0}")]
    Store(#[from] StoreError),
    /// LLM provider or protocol failure.
    #[error("model error: {0}")]
    Model(#[from] ModelError),
    /// Runtime handle or hub failure.
    #[error("runtime error: {0}")]
    Runtime(#[from] RuntimeError),
    /// Workspace container or bridge failure.
    #[error("workspace error: {0}")]
    Workspace(#[from] WorkspaceError),
    /// A workspace failure that stopped an account maintenance operation, reported
    /// under that operation's public `code`.
    #[error("{code}: {source}")]
    Maintenance {
        code: ErrorCode,
        #[source]
        source: WorkspaceError,
    },
    /// Server-side web search failure.
    #[error("search error: {0}")]
    Search(#[from] SearchError),
    /// Explicit public domain failure.
    #[error("{code}: {detail}")]
    Domain {
        code: ErrorCode,
        detail: String,
        params: Option<ErrorParams>,
    },
    /// The current Bot run durably parked waiting for human resolution.
    #[error("run parked for human checkpoint")]
    RunParked,
    /// Non-recoverable dispatch infrastructure failure (must abort the round).
    #[error("dispatch fatal: {0}")]
    DispatchFatal(String),
    /// Cooperative cancellation was triggered.
    #[error("operation cancelled")]
    Cancelled,
    /// Serialization error.
    #[error("serialization error: {0}")]
    Json(#[from] serde_json::Error),
}

impl EngineError {
    /// Creates an explicit domain error with a canonical [`ErrorCode`].
    pub fn domain(code: ErrorCode, detail: impl Into<String>) -> Self {
        Self::Domain {
            code,
            detail: detail.into(),
            params: None,
        }
    }

    /// Creates a domain error with interpolation parameters.
    pub fn domain_with_params(
        code: ErrorCode,
        detail: impl Into<String>,
        params: ErrorParams,
    ) -> Self {
        Self::Domain {
            code,
            detail: detail.into(),
            params: Some(params),
        }
    }

    /// Returns the public machine-readable [`ErrorCode`].
    pub fn error_code(&self) -> ErrorCode {
        match self {
            Self::Store(err) => err.error_code(),
            Self::Model(err) => err.error_code(),
            Self::Runtime(err) => match err {
                RuntimeError::RunExists => ErrorCode::ThreadBusy,
                RuntimeError::NotFound(_) => ErrorCode::NotFound,
                RuntimeError::Cancelled => ErrorCode::RunInterrupted,
                RuntimeError::InvalidInput(_) => ErrorCode::BadRequest,
                RuntimeError::InvalidWaitState(_) => ErrorCode::RunNotWaiting,
                RuntimeError::Shutdown => ErrorCode::ServiceUnavailable,
                RuntimeError::Persist(_) => ErrorCode::RunSaveFailed,
                RuntimeError::TimedOut => ErrorCode::RunTimeout,
            },
            Self::Workspace(err) => err.error_code(),
            Self::Search(err) => err.error_code(),
            Self::Domain { code, .. } | Self::Maintenance { code, .. } => *code,
            Self::RunParked => ErrorCode::RunNotWaiting,
            Self::DispatchFatal(_) => ErrorCode::RunFailed,
            Self::Cancelled => ErrorCode::RunInterrupted,
            Self::Json(_) => ErrorCode::InternalError,
        }
    }

    /// Returns optional interpolation parameters for public error formatting.
    pub fn error_params(&self) -> Option<ErrorParams> {
        match self {
            Self::Domain { params, .. } => params.clone(),
            Self::Search(err) => err.error_params(),
            _ => None,
        }
    }

    /// Formats a safe user-facing message for `locale`.
    pub fn public_message(&self, locale: Locale) -> String {
        let code = self.error_code();
        let params = self.error_params();
        code.format(locale, params.as_ref())
    }

    /// Returns `true` if this error represents a durable Bot park boundary.
    pub const fn is_parked(&self) -> bool {
        matches!(self, Self::RunParked)
    }

    /// Returns `true` if this error is fatal to tool dispatch and must abort the run.
    pub const fn is_dispatch_fatal(&self) -> bool {
        matches!(self, Self::DispatchFatal(_))
    }
}
