//! Realtime stream reducer for sequenced SSE events.
//!
//! Reduces `RunSnapshot`, `ItemStarted`, `ItemDelta`, `ItemUpdated`,
//! `ItemStateChanged`, `RunPhaseChanged`, and `RunArtifactPublished` into an
//! ordered live [`RunViewState`]. Detects sequence gaps (`seq > current + 1`)
//! and emits [`StreamAction::NeedsSnapshot`] so transport recovers cleanly.
//!
//! Also provides the canonical status predicates (`is_streamable_status`,
//! `is_live_run_status`) and on-demand terminal handoff / run-detail helpers.

use chrono::{DateTime, Utc};
use ochi_protocol::api::RunSnapshotDto;
use ochi_protocol::domain::{
    ArtifactDto, ItemBody, RunDecision, RunItem, RunOrigin, RunPhase, RunStatus, TokenUsage,
    WaitingPrompt,
};
use ochi_protocol::events::ServerFrame;
use ochi_protocol::ids::{AssistantId, ModelId, OccurrenceId, RunId, ThreadId};
use serde::{Deserialize, Serialize};

/// Statuses with an active server run stream (excludes queued turns waiting to start).
pub const fn is_streamable_status(status: RunStatus) -> bool {
    matches!(
        status,
        RunStatus::Running
            | RunStatus::WaitingUser
            | RunStatus::WaitingResource
            | RunStatus::Cancelling
    )
}

/// Any non-terminal run status, including queued turns waiting to start.
pub const fn is_live_run_status(status: RunStatus) -> bool {
    matches!(status, RunStatus::Queued) || is_streamable_status(status)
}

/// Statuses that allow mid-run steering instructions (`POST /api/v1/runs/{id}/instructions`).
pub const fn can_supplement_run(status: RunStatus) -> bool {
    matches!(
        status,
        RunStatus::Running | RunStatus::WaitingUser | RunStatus::WaitingResource
    )
}

/// Live client-side representation of a single run reduced from a snapshot and events.
///
/// Mirrors [`RunSnapshotDto`] while tracking the live run `reconnecting` flag.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RunViewState {
    pub run_id: RunId,
    pub thread_id: ThreadId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub assistant_id: Option<AssistantId>,
    pub phase: RunPhase,
    pub seq: i64,
    pub origin: RunOrigin,
    pub background: bool,
    pub holds_thread: bool,
    pub items: Vec<RunItem>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_id: Option<ModelId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    pub usage: TokenUsage,
    pub computer_granted: bool,
    pub artifacts: Vec<ArtifactDto>,
    pub decisions: Vec<RunDecision>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
    /// True while the transport is recovering a gap or reconnecting its stream.
    pub reconnecting: bool,
}

impl From<RunSnapshotDto> for RunViewState {
    fn from(snapshot: RunSnapshotDto) -> Self {
        Self {
            run_id: snapshot.run_id,
            thread_id: snapshot.thread_id,
            assistant_id: snapshot.assistant_id,
            phase: snapshot.phase,
            seq: snapshot.seq,
            origin: snapshot.origin,
            background: snapshot.background,
            holds_thread: snapshot.holds_thread,
            items: snapshot.items,
            model_id: snapshot.model_id,
            model_name: snapshot.model_name,
            effort: snapshot.effort,
            usage: snapshot.usage,
            computer_granted: snapshot.computer_granted,
            artifacts: snapshot.artifacts,
            decisions: snapshot.decisions,
            created_at: snapshot.created_at,
            updated_at: snapshot.updated_at,
            reconnecting: false,
        }
    }
}

impl RunViewState {
    /// Projects the algebraic [`RunPhase`] into its flat [`RunStatus`].
    pub const fn status(&self) -> RunStatus {
        self.phase.status()
    }

    /// Returns `true` when this run has an active server stream.
    pub const fn is_streamable(&self) -> bool {
        is_streamable_status(self.status())
    }

    /// Returns `true` when this run has not yet reached a terminal outcome.
    pub const fn is_live(&self) -> bool {
        is_live_run_status(self.status())
    }

    /// Returns the active [`WaitingPrompt`] when parked in `RunPhase::WaitingUser`.
    pub const fn waiting_prompt(&self) -> Option<&WaitingPrompt> {
        match &self.phase {
            RunPhase::WaitingUser { prompt } => Some(prompt),
            _ => None,
        }
    }

    /// Returns the waited resource identifier when parked in `RunPhase::WaitingResource`.
    pub fn waiting_resource(&self) -> Option<&str> {
        match &self.phase {
            RunPhase::WaitingResource { resource } => Some(resource.as_str()),
            _ => None,
        }
    }
}

/// Directive returned by [`RunStreamReducer`] after applying a frame or lifecycle event.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "action", rename_all = "snake_case")]
pub enum StreamAction {
    /// Frame was ignored (duplicate/stale `seq`, mismatched `run_id`/`thread_id`, or non-run frame).
    Ignored,
    /// State was updated and the run remains in its current stream lifecycle.
    Updated,
    /// State transitioned to a terminal phase; caller should close stream and refresh history.
    Terminal {
        run_id: RunId,
        #[serde(rename = "terminal_status")]
        status: RunStatus,
    },
    /// Non-contiguous `seq` detected. Reopen the run stream without a cursor.
    NeedsSnapshot {
        run_id: RunId,
        expected_seq: i64,
        received_seq: i64,
    },
}

/// Deterministic, transport-free reducer for one followed run stream.
///
/// Never synthesizes terminal completion from text or tool outputs: only a
/// `RunSnapshot` or `RunPhaseChanged` carrying `RunPhase::Terminal` transitions
/// the run into a terminal outcome.
#[derive(Debug, Clone, Default)]
pub struct RunStreamReducer {
    live: Option<RunViewState>,
}

impl RunStreamReducer {
    /// Creates an empty reducer following no run.
    pub const fn new() -> Self {
        Self { live: None }
    }

    /// Returns the currently followed run state, if any.
    pub const fn current(&self) -> Option<&RunViewState> {
        self.live.as_ref()
    }

    pub fn mark_connected(&mut self) {
        if let Some(run) = &mut self.live {
            run.reconnecting = false;
        }
    }

    /// Marks the stream transport disconnected/recovering.
    pub fn mark_reconnecting(&mut self) {
        if let Some(run) = &mut self.live {
            run.reconnecting = true;
        }
    }

    /// Clears the followed run completely.
    pub fn clear(&mut self) {
        self.live = None;
    }

    /// Adopts an authoritative [`RunSnapshotDto`] (from initial fetch, send response,
    /// gap recovery, or `ServerFrame::RunSnapshot`).
    ///
    /// Ignores snapshots that regress `seq` for the same `(run_id, thread_id)`.
    pub fn follow_snapshot(&mut self, snapshot: RunSnapshotDto) -> StreamAction {
        if let Some(existing) = &self.live {
            let same_run =
                existing.run_id == snapshot.run_id && existing.thread_id == snapshot.thread_id;
            if same_run && snapshot.seq < existing.seq {
                return StreamAction::Ignored;
            }
        }

        let was_live = self.live.as_ref().is_some_and(|run| {
            run.run_id == snapshot.run_id && run.thread_id == snapshot.thread_id && run.is_live()
        });
        let run_id = snapshot.run_id;
        let status = snapshot.phase.status();
        let next = RunViewState::from(snapshot);
        self.live = Some(next);

        if status.is_terminal() && was_live {
            StreamAction::Terminal { run_id, status }
        } else {
            StreamAction::Updated
        }
    }

    /// Applies one realtime [`ServerFrame`] to the followed run.
    pub fn apply_frame(&mut self, frame: &ServerFrame) -> StreamAction {
        match frame {
            ServerFrame::RunSnapshot { snapshot } => self.apply_snapshot_frame(snapshot),
            ServerFrame::ItemStarted { run_id, seq, item } => {
                self.apply_sequenced(*run_id, *seq, None, |run| {
                    if !run.items.iter().any(|existing| existing.id == item.id) {
                        run.items.push(item.clone());
                    }
                })
            }
            ServerFrame::ItemDelta {
                run_id,
                seq,
                item_id,
                delta,
            } => self.apply_sequenced(*run_id, *seq, None, |run| {
                append_item_delta(&mut run.items, item_id, delta);
            }),
            ServerFrame::ItemUpdated { run_id, seq, item } => {
                self.apply_sequenced(*run_id, *seq, None, |run| {
                    upsert_item(&mut run.items, item.clone());
                })
            }
            ServerFrame::ItemStateChanged {
                run_id,
                seq,
                item_id,
                state,
            } => self.apply_sequenced(*run_id, *seq, None, |run| {
                if let Some(existing) = run.items.iter_mut().find(|item| &item.id == item_id) {
                    existing.state = *state;
                }
            }),
            ServerFrame::RunPhaseChanged {
                run_id,
                thread_id,
                seq,
                phase,
                usage,
                decision,
                computer_granted,
                updated_at,
            } => {
                let Some(current) = self.live.as_ref() else {
                    return StreamAction::Ignored;
                };
                if current.run_id != *run_id || current.thread_id != *thread_id {
                    return StreamAction::Ignored;
                }
                let action = self.apply_sequenced(*run_id, *seq, Some(*updated_at), |run| {
                    run.phase = phase.clone();
                    if let Some(next_usage) = usage {
                        run.usage = next_usage.clone();
                    }
                    if let Some(settled) = decision {
                        record_decision(&mut run.decisions, settled.clone());
                    }
                    if let Some(granted) = computer_granted {
                        run.computer_granted = *granted;
                    } else if phase.is_terminal() {
                        run.computer_granted = false;
                    }
                });
                match action {
                    StreamAction::Updated if phase.is_terminal() => StreamAction::Terminal {
                        run_id: *run_id,
                        status: phase.status(),
                    },
                    other => other,
                }
            }
            ServerFrame::RunArtifactPublished {
                run_id,
                seq,
                artifact,
            } => self.apply_sequenced(*run_id, *seq, None, |run| {
                if let Some(existing) = run.artifacts.iter_mut().find(|a| a.id == artifact.id) {
                    *existing = artifact.clone();
                } else {
                    run.artifacts.push(artifact.clone());
                }
            }),
            ServerFrame::ThreadHead { .. } => StreamAction::Ignored,
        }
    }

    fn apply_snapshot_frame(&mut self, snapshot: &RunSnapshotDto) -> StreamAction {
        let Some(existing) = &self.live else {
            return self.follow_snapshot(snapshot.clone());
        };
        if existing.run_id != snapshot.run_id || existing.thread_id != snapshot.thread_id {
            return StreamAction::Ignored;
        }
        if snapshot.seq < existing.seq {
            return StreamAction::Ignored;
        }
        self.replace_snapshot(snapshot.clone())
    }

    pub(crate) fn replace_snapshot(&mut self, snapshot: RunSnapshotDto) -> StreamAction {
        let run_id = snapshot.run_id;
        let status = snapshot.phase.status();
        self.live = Some(RunViewState::from(snapshot));

        if status.is_terminal() {
            StreamAction::Terminal { run_id, status }
        } else {
            StreamAction::Updated
        }
    }

    fn apply_sequenced<F>(
        &mut self,
        run_id: RunId,
        seq: i64,
        updated_at: Option<DateTime<Utc>>,
        mutate: F,
    ) -> StreamAction
    where
        F: FnOnce(&mut RunViewState),
    {
        let Some(run) = &mut self.live else {
            return StreamAction::Ignored;
        };
        if run.run_id != run_id {
            return StreamAction::Ignored;
        }
        if seq <= run.seq {
            return StreamAction::Ignored;
        }
        let expected_seq = run.seq.saturating_add(1);
        if seq != expected_seq {
            run.reconnecting = true;
            return StreamAction::NeedsSnapshot {
                run_id,
                expected_seq,
                received_seq: seq,
            };
        }

        run.seq = seq;
        if let Some(ts) = updated_at {
            run.updated_at = ts;
        }
        mutate(run);
        StreamAction::Updated
    }
}

fn append_item_delta(items: &mut [RunItem], item_id: &OccurrenceId, delta: &str) {
    let Some(item) = items.iter_mut().find(|item| &item.id == item_id) else {
        return;
    };
    match &mut item.body {
        ItemBody::Text { text, .. } | ItemBody::Reasoning { text, .. } => {
            text.push_str(delta);
        }
        ItemBody::Tool { output, .. } => {
            output.get_or_insert_with(String::new).push_str(delta);
        }
    }
}

fn upsert_item(items: &mut Vec<RunItem>, incoming: RunItem) {
    if let Some(existing) = items.iter_mut().find(|item| item.id == incoming.id) {
        *existing = incoming;
    } else {
        items.push(incoming);
    }
}

fn record_decision(decisions: &mut Vec<RunDecision>, decision: RunDecision) {
    if let Some(existing) = decisions
        .iter_mut()
        .find(|d| d.checkpoint_id == decision.checkpoint_id)
    {
        *existing = decision;
    } else {
        decisions.push(decision);
    }
}
