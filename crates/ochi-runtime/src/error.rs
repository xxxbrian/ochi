//! Error types for the live run runtime hub.

use std::error::Error;

use ochi_protocol::ids::RunId;

/// Boxed cause carried by [`RuntimeError::Persist`].
///
/// Persistence hooks may return any `std::error::Error`, so the runtime keeps
/// the original error (and its source chain) instead of flattening it to a
/// message and depending on a concrete store type.
pub type PersistCause = Box<dyn Error + Send + Sync>;

/// Errors returned by [`crate::RunHub`] and [`crate::RunHandle`] operations.
#[derive(Debug, thiserror::Error)]
pub enum RuntimeError {
    /// The hub is draining or shutting down and cannot admit new runs.
    #[error("runtime hub is shutting down")]
    Shutdown,
    /// A run with the same ID is already executing, or the thread already holds an active run.
    #[error("active run already exists")]
    RunExists,
    /// The requested run is not present in the hub.
    #[error("run {0} not found")]
    NotFound(RunId),
    /// The run has already been cancelled or reached a terminal state.
    #[error("run is cancelled or already terminal")]
    Cancelled,
    /// Invalid item identity, phase, or state update.
    #[error("invalid runtime update: {0}")]
    InvalidInput(String),
    /// The run is not currently waiting on user input, or the choice is invalid.
    #[error("invalid wait state transition: {0}")]
    InvalidWaitState(String),
    /// A caller-supplied persistence hook failed.
    #[error("persistence failed: {0}")]
    Persist(#[source] PersistCause),
    /// Drain or shutdown timed out before all tasks finished.
    #[error("runtime shutdown timed out")]
    TimedOut,
}
