//! Typed error definitions for `ochi-store`.

use ochi_protocol::i18n::ErrorCode;

/// Result alias used throughout `ochi-store`.
pub type StoreResult<T> = Result<T, StoreError>;

/// Errors returned by database operations.
#[derive(Debug, thiserror::Error)]
pub enum StoreError {
    /// Entity was not found or is not owned by the caller.
    #[error("resource not found")]
    NotFound,

    /// Conflict with current state (e.g., active foreground run, version mismatch, unique constraint).
    #[error("state conflict: {0}")]
    Conflict(ErrorCode),

    /// Caller supplied invalid input data for a store operation.
    #[error("invalid store input: {0}")]
    InvalidInput(ErrorCode),

    /// Failed to serialize or deserialize a JSON column.
    #[error("json codec error: {0}")]
    Json(#[from] serde_json::Error),

    /// Underlying PostgreSQL / `sqlx` driver error.
    #[error("database error: {0}")]
    Database(#[from] sqlx::Error),
}

impl StoreError {
    /// Maps a [`StoreError`] onto a stable public [`ErrorCode`].
    pub const fn error_code(&self) -> ErrorCode {
        match self {
            Self::NotFound => ErrorCode::NotFound,
            Self::Conflict(code) | Self::InvalidInput(code) => *code,
            Self::Json(_) | Self::Database(_) => ErrorCode::InternalError,
        }
    }

    /// Maps PostgreSQL unique violation (`23505`) to a domain conflict code.
    pub fn map_unique_violation(err: sqlx::Error, conflict_code: ErrorCode) -> Self {
        if let sqlx::Error::Database(ref db_err) = err
            && db_err.code().as_deref() == Some("23505")
        {
            return Self::Conflict(conflict_code);
        }
        Self::Database(err)
    }

    /// Maps PostgreSQL check violation (`23514`) to a domain input error code.
    pub fn map_check_violation(err: sqlx::Error, invalid_code: ErrorCode) -> Self {
        if let sqlx::Error::Database(ref db_err) = err
            && db_err.code().as_deref() == Some("23514")
        {
            return Self::InvalidInput(invalid_code);
        }
        Self::Database(err)
    }

    /// Maps PostgreSQL foreign-key violation (`23503`) to a domain input error code.
    pub fn map_foreign_key_violation(err: sqlx::Error, invalid_code: ErrorCode) -> Self {
        if let sqlx::Error::Database(ref db_err) = err
            && db_err.code().as_deref() == Some("23503")
        {
            return Self::InvalidInput(invalid_code);
        }
        Self::Database(err)
    }
}
