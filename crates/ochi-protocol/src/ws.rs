//! Multiplexed `/api/v1/ws` realtime WebSocket protocol.
//!
//! One authenticated WebSocket per client multiplexes subscriptions across any
//! number of active threads and runs. Every run stream carries monotonically
//! increasing `seq` values; a client recovering from a gap re-subscribes and
//! receives a fresh [`ServerFrame::RunSnapshot`].

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

use crate::api::{RunSnapshotDto, ThreadHeadDto};
use crate::domain::{ItemState, RunDecision, RunItem, RunPhase, TokenUsage};
use crate::i18n::{ApiErrorBody, Locale};
use crate::ids::{ArtifactId, OccurrenceId, RunId, ThreadId};

/// Protocol version spoken on `/api/v1/ws`.
pub const WS_PROTOCOL_VERSION: u16 = 1;

/// Maximum UTF-8 byte length of a single `ItemDelta` chunk (matches architecture invariant).
pub const MAX_ITEM_DELTA_BYTES: usize = 4096;

/// Frame sent from client to server over `/api/v1/ws`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ClientFrame {
    /// Initial handshake / locale negotiation (or dynamic locale update).
    Hello {
        protocol_version: u16,
        locale: Locale,
    },
    /// Subscribe to lightweight thread head updates (revisions, queue count, active runs).
    SubscribeThread { thread_id: ThreadId },
    /// Unsubscribe from thread head updates.
    UnsubscribeThread { thread_id: ThreadId },
    /// Subscribe to a specific run's live snapshot + sequenced item deltas.
    SubscribeRun {
        run_id: RunId,
        /// Optional last sequence number already applied by the client.
        /// If `None` or behind the server's ring buffer, the server sends a full snapshot first.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        after_seq: Option<i64>,
    },
    /// Unsubscribe from a run's live event stream.
    UnsubscribeRun { run_id: RunId },
    /// Client keepalive ping; server responds with [`ServerFrame::Pong`].
    Ping { nonce: u64 },
}

/// Frame sent from server to client over `/api/v1/ws`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ServerFrame {
    /// Handshake acknowledgement.
    Ready {
        protocol_version: u16,
        server_time: DateTime<Utc>,
    },
    /// Keepalive response.
    Pong { nonce: u64 },
    /// Authoritative thread head snapshot or update.
    ThreadHead { head: ThreadHeadDto },
    /// Authoritative full run snapshot (sent on subscribe or sequence gap recovery).
    RunSnapshot { snapshot: RunSnapshotDto },
    /// Introduces a new item (e.g., empty text, reasoning, or started tool call).
    ItemStarted {
        run_id: RunId,
        seq: i64,
        item: RunItem,
    },
    /// Appends up to [`MAX_ITEM_DELTA_BYTES`] UTF-8 text/reasoning delta to an existing item.
    ItemDelta {
        run_id: RunId,
        seq: i64,
        item_id: OccurrenceId,
        delta: String,
    },
    /// Updates an item's metadata, lifecycle state, or completed tool result.
    ItemUpdated {
        run_id: RunId,
        seq: i64,
        item: RunItem,
    },
    /// Marks a streaming item finished or interrupted without resending accumulated text.
    ItemStateChanged {
        run_id: RunId,
        seq: i64,
        item_id: OccurrenceId,
        state: ItemState,
    },
    /// Run lifecycle transition (e.g., `Running` -> `WaitingUser`, `Terminal`).
    RunPhaseChanged {
        run_id: RunId,
        thread_id: ThreadId,
        seq: i64,
        phase: RunPhase,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        usage: Option<TokenUsage>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        decision: Option<RunDecision>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        computer_granted: Option<bool>,
        updated_at: DateTime<Utc>,
    },
    /// New artifact published during a live run.
    RunArtifactPublished {
        run_id: RunId,
        seq: i64,
        artifact_id: ArtifactId,
    },
    /// Non-fatal protocol or subscription error frame.
    Error {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        thread_id: Option<ThreadId>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        run_id: Option<RunId>,
        error: ApiErrorBody,
    },
}
