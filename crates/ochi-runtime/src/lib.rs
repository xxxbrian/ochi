//! Lock-minimal, zero-copy live run runtime hub for Ochi.
//!
//! Coordinates live run projections, lock-free `/head` watch channels, shared
//! `Arc<EncodedEvent>` broadcast fanout across WebSocket/SSE subscribers,
//! chronological 4096-byte UTF-8 delta splitting, and graceful `Drain` /
//! `Shutdown` via `CancellationToken` + `TaskTracker`.

pub mod error;
pub mod event;
pub mod handle;
pub mod hub;
pub mod projection;

pub use error::RuntimeError;
pub use event::{EncodedEvent, frame_seq};
pub use handle::{
    DEFAULT_BROADCAST_CAPACITY, DEFAULT_REPLAY_BUFFER, RunHandle, RunSubscription, WaitResolution,
    computer_permission_decision, validate_computer_permission_answer,
};
pub use hub::{RunHub, RunHubConfig};
pub use projection::{
    ReasoningDelta, RunProjection, ToolStepUpdate, accumulate_usage, public_reply,
    reconcile_terminal, split_utf8_chunks,
};
