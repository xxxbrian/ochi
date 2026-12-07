//! Typed error definitions and tool-dispatch outcome classification.

use std::fmt;

use ochi_protocol::i18n::ErrorCode;
use serde::{Deserialize, Serialize};

/// Result alias used throughout `ochi-workspace`.
pub type WorkspaceResult<T> = Result<T, WorkspaceError>;

/// Why a tool schema or its arguments were refused; shared with the bridge's `error_detail`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ToolArgumentCode {
    InvalidArguments,
    InvalidSchema,
    UnsupportedSchema,
}

impl fmt::Display for ToolArgumentCode {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        // The serde name is the wire string.
        self.serialize(f)
    }
}

/// Structured validation or schema contract error returned for tool calls.
///
/// Allows the agent loop to hand a correctable error back to the model without
/// conflating pre-dispatch refusal with an executed operation or transient transport failure.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, thiserror::Error)]
#[error("{code} at {path}: {message}")]
pub struct ToolArgumentError {
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub tool: String,
    pub code: ToolArgumentCode,
    pub path: String,
    pub message: String,
}

impl ToolArgumentError {
    /// Constructs a new [`ToolArgumentError`].
    pub fn new(
        code: ToolArgumentCode,
        path: impl Into<String>,
        message: impl Into<String>,
    ) -> Self {
        Self {
            tool: String::new(),
            code,
            path: path.into(),
            message: message.into(),
        }
    }

    /// Attaches the tool name to this error.
    pub fn with_tool(mut self, tool: impl Into<String>) -> Self {
        self.tool = tool.into();
        self
    }
}

/// Errors returned by Docker lifecycle, private bridge, schema validation, and web search operations.
#[derive(Debug, thiserror::Error)]
pub enum WorkspaceError {
    /// Bridge `/health` contract did not match expected protocol, revision 6, mode, capabilities, or SHA-256.
    #[error("workspace contract mismatch: {0}")]
    ContractMismatch(String),

    /// A workspace or account still has active borrowed requests, live Jobs, or running work.
    #[error("workspace is busy: {0}")]
    WorkspaceBusy(String),

    /// Account or workspace removal was refused because active work or unmapped resources exist.
    #[error("user workspace has active work")]
    UserBusy,

    /// Failure proven to have occurred before the tool's underlying effect could start.
    #[error("{0}")]
    NotExecuted(#[source] Box<WorkspaceError>),

    /// Acknowledged terminal tool failure returned by the workspace bridge.
    #[error("{0}")]
    ToolFailed(String),

    /// Ambiguous or interrupted outcome after a tool crossed its dispatch boundary.
    #[error("{0}")]
    UncertainOutcome(String),

    /// Durable effect tracking failed at the dispatch boundary; transport was not started.
    #[error("tool dispatch persistence failed: {0}")]
    DispatchFatal(String),

    /// Tool schema or argument validation failure.
    #[error("{0}")]
    Validation(#[from] ToolArgumentError),

    /// Permission or scope boundary refusal.
    #[error("{0}")]
    PermissionDenied(String),

    /// Invalid scope, container target, or input argument.
    #[error("{0}")]
    InvalidInput(String),

    /// Transfer exceeded `OCHI_MAX_FILE_BYTES` or bounded bridge response cap.
    #[error("transfer exceeds size limit ({limit} bytes)")]
    PayloadTooLarge { limit: u64 },

    /// HTTP error status from the private workspace bridge.
    #[error("workspace bridge returned HTTP {status}: {message}")]
    BridgeHttp { status: u16, message: String },

    /// Invalid or malformed response from Docker or the workspace bridge.
    #[error("invalid workspace response: {0}")]
    InvalidResponse(String),

    /// Operation was cancelled before completion.
    #[error("workspace operation cancelled")]
    Cancelled,

    /// Operation exceeded its configured readiness or RPC deadline.
    #[error("workspace operation timed out: {0}")]
    Timeout(String),

    /// Underlying Docker Engine (`bollard`) failure.
    #[error("docker engine error: {0}")]
    Docker(#[from] bollard::errors::Error),

    /// Underlying HTTP client (`reqwest`) failure.
    #[error("http transport error: {0}")]
    Http(#[from] reqwest::Error),

    /// JSON serialization/deserialization failure.
    #[error("json error: {0}")]
    Json(#[from] serde_json::Error),

    /// Local filesystem / streaming I/O failure.
    #[error("i/o error: {0}")]
    Io(#[from] std::io::Error),

    /// URL parsing error.
    #[error("invalid url: {0}")]
    Url(#[from] url::ParseError),
}

impl WorkspaceError {
    /// Wraps an error as proven not to have executed (`ErrToolNotExecuted` semantics).
    pub fn not_executed(err: Self) -> Self {
        match err {
            Self::DispatchFatal(_) | Self::NotExecuted(_) => err,
            other => Self::NotExecuted(Box::new(other)),
        }
    }

    /// Convenience constructor for a pre-dispatch `NotExecuted` invalid-input error.
    pub fn not_executed_msg(message: impl Into<String>) -> Self {
        Self::NotExecuted(Box::new(Self::InvalidInput(message.into())))
    }

    /// Returns `true` when this error proves the tool never started execution.
    pub const fn is_not_executed(&self) -> bool {
        matches!(self, Self::NotExecuted(_) | Self::Validation(_))
    }

    /// Returns `true` when this error is an acknowledged terminal tool failure.
    pub const fn is_tool_failed(&self) -> bool {
        matches!(self, Self::ToolFailed(_))
    }

    /// Returns `true` when this error represents a contract mismatch requiring workspace rebuild.
    pub fn is_contract_mismatch(&self) -> bool {
        match self {
            Self::ContractMismatch(_) => true,
            Self::NotExecuted(inner) => inner.is_contract_mismatch(),
            _ => false,
        }
    }

    /// Returns `true` when the workspace or user is busy with active requests or jobs.
    pub fn is_busy(&self) -> bool {
        match self {
            Self::WorkspaceBusy(_) | Self::UserBusy => true,
            Self::NotExecuted(inner) => inner.is_busy(),
            _ => false,
        }
    }

    /// Extracts an underlying [`ToolArgumentError`] if this error (or a wrapped `NotExecuted`) is one.
    pub fn as_tool_argument_error(&self) -> Option<&ToolArgumentError> {
        match self {
            Self::Validation(err) => Some(err),
            Self::NotExecuted(inner) => inner.as_tool_argument_error(),
            _ => None,
        }
    }

    /// Maps this error to a stable public [`ErrorCode`].
    pub fn error_code(&self) -> ErrorCode {
        match self {
            Self::ContractMismatch(_) => ErrorCode::WorkspaceContractChanged,
            Self::WorkspaceBusy(_) | Self::UserBusy => ErrorCode::WorkspaceBusy,
            Self::NotExecuted(inner) => inner.error_code(),
            Self::PermissionDenied(_) => ErrorCode::ComputerPermissionRequired,
            Self::PayloadTooLarge { .. } => ErrorCode::PayloadTooLarge,
            Self::Timeout(_) => ErrorCode::RunTimeout,
            Self::Cancelled => ErrorCode::ComputerWaitCancelled,
            Self::InvalidInput(_) | Self::Validation(_) | Self::Url(_) => ErrorCode::BadRequest,
            Self::Docker(_)
            | Self::Http(_)
            | Self::BridgeHttp { .. }
            | Self::InvalidResponse(_) => ErrorCode::ComputerConnectionFailed,
            Self::ToolFailed(_)
            | Self::UncertainOutcome(_)
            | Self::DispatchFatal(_)
            | Self::Json(_)
            | Self::Io(_) => ErrorCode::InternalError,
        }
    }
}
