//! Thread and run events delivered over SSE.

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

use crate::api::{RunSnapshotDto, ThreadHeadDto};
use crate::domain::{ArtifactDto, ItemState, RunDecision, RunItem, RunPhase, TokenUsage};
use crate::ids::{OccurrenceId, RunId, ThreadId};

/// Maximum UTF-8 byte length of a single `ItemDelta` chunk (matches architecture invariant).
pub const MAX_ITEM_DELTA_BYTES: usize = 4096;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ServerFrame {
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
    /// New artifact published during a live run, carrying its full public metadata.
    RunArtifactPublished {
        run_id: RunId,
        seq: i64,
        artifact: ArtifactDto,
    },
}
