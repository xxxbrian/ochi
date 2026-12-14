//! Chronological public [`RunItem`] projection, UTF-8 delta splitting, and
//! terminal reconciliation.

use chrono::{DateTime, Utc};
use ochi_protocol::api::RunSnapshotDto;
use ochi_protocol::domain::{
    ArtifactDto, ItemBody, ItemState, ReasoningKind, RunDecision, RunItem, RunPhase, RunStatus,
    TextPhase, TokenUsage, ToolStepOutcome, ToolStepStatus,
};
use ochi_protocol::events::{MAX_ITEM_DELTA_BYTES, ServerFrame};
use ochi_protocol::ids::{ArtifactId, OccurrenceId, RoundId, RunId, ThreadId};
use serde_json::Value;

use crate::error::RuntimeError;

/// Reasoning delta submitted to [`RunProjection::append_reasoning`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReasoningDelta {
    /// Provider/stream source identity for this reasoning occurrence.
    pub source_id: String,
    /// Whether this chunk is full reasoning or a summary.
    pub kind: ReasoningKind,
    /// Incremental UTF-8 text to append (may be empty if only marking `done`).
    pub text: String,
    /// Marks all streaming occurrences with matching `(round_id, source_id)` complete.
    pub done: bool,
}

/// Tool call step update submitted to [`RunProjection::update_tool`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ToolStepUpdate {
    /// Provider call ID (the occurrence's `source_id`; may repeat in later rounds).
    pub call_id: String,
    pub name: String,
    pub status: ToolStepStatus,
    pub outcome: Option<ToolStepOutcome>,
    pub arguments: Option<Value>,
    pub output: Option<String>,
    pub screenshot_artifact_id: Option<ArtifactId>,
    pub duration_ms: Option<u64>,
}

/// Pure, in-memory chronological state machine for a single run's public projection.
///
/// Enforces:
/// - Strict monotonic `seq` assignment per emitted [`ServerFrame`].
/// - Strict `<= 4096`-byte UTF-8 boundary splitting for `ItemDelta` chunks.
/// - Round + source identity matching (never text comparison).
/// - Clean terminal reconciliation (closes streaming items as interrupted,
///   marks running tools failed, clears transient waits & computer grant).
#[derive(Debug, Clone)]
pub struct RunProjection {
    snapshot: RunSnapshotDto,
}

impl RunProjection {
    pub(crate) fn release_thread(&mut self) {
        self.snapshot.holds_thread = false;
    }

    /// Creates a new projection from an initial snapshot.
    pub fn new(snapshot: RunSnapshotDto) -> Self {
        Self { snapshot }
    }

    /// Borrows the current snapshot.
    pub const fn snapshot(&self) -> &RunSnapshotDto {
        &self.snapshot
    }

    /// Consumes the projection and returns its snapshot.
    pub fn into_snapshot(self) -> RunSnapshotDto {
        self.snapshot
    }

    /// Returns the run ID.
    pub const fn run_id(&self) -> RunId {
        self.snapshot.run_id
    }

    /// Returns the thread ID.
    pub const fn thread_id(&self) -> ThreadId {
        self.snapshot.thread_id
    }

    /// Returns the current sequence number.
    pub const fn seq(&self) -> i64 {
        self.snapshot.seq
    }

    /// Returns the current flat status.
    pub const fn status(&self) -> RunStatus {
        self.snapshot.phase.status()
    }

    /// Returns the current timestamp.
    pub const fn updated_at(&self) -> DateTime<Utc> {
        self.snapshot.updated_at
    }

    /// Replaces the snapshot (used when adopting a newer persisted snapshot).
    pub fn replace(&mut self, snapshot: RunSnapshotDto) {
        self.snapshot = reconcile_terminal(snapshot);
    }

    /// Appends public text belonging to `(round_id, source_id)` with `phase`.
    ///
    /// If existing text items for `(round_id, source_id)` had an older phase,
    /// their phase is updated first. Oversized text is split into UTF-8 safe
    /// `<= 4096`-byte [`ServerFrame::ItemDelta`] frames.
    pub fn append_text(
        &mut self,
        round_id: &RoundId,
        source_id: &str,
        text: &str,
        phase: TextPhase,
    ) -> Result<Vec<ServerFrame>, RuntimeError> {
        if self.snapshot.phase.is_terminal() {
            return Err(RuntimeError::Cancelled);
        }
        if round_id.as_str().is_empty() || source_id.is_empty() {
            return Err(RuntimeError::InvalidInput(
                "public text requires round and source identity".to_owned(),
            ));
        }

        let mut frames = Vec::new();
        let now = Utc::now();

        // Propagate phase updates to all prior text items in the same (round, source).
        for idx in 0..self.snapshot.items.len() {
            let needs_update = matches!(
                &self.snapshot.items[idx].body,
                ItemBody::Text { phase: existing, .. } if *existing != phase
            ) && self.snapshot.items[idx].round_id == *round_id
                && self.snapshot.items[idx].source_id == source_id;

            if needs_update {
                if let ItemBody::Text {
                    phase: item_phase, ..
                } = &mut self.snapshot.items[idx].body
                {
                    *item_phase = phase;
                }
                let seq = self.bump_seq(now);
                let item = self.snapshot.items[idx].clone();
                frames.push(ServerFrame::ItemUpdated {
                    run_id: self.snapshot.run_id,
                    seq,
                    item,
                });
            }
        }

        if text.is_empty() {
            return Ok(frames);
        }

        // Reuse the latest item only if it is the immediately preceding streaming
        // text item for the exact same (round_id, source_id).
        let reuse_last = self.snapshot.items.last().is_some_and(|item| {
            matches!(item.body, ItemBody::Text { .. })
                && item.round_id == *round_id
                && item.source_id == source_id
                && item.state == ItemState::Streaming
        });

        let index = if reuse_last {
            self.snapshot.items.len() - 1
        } else {
            let item_seq = self.bump_seq(now);
            let item = RunItem {
                id: occurrence_id_for_seq(item_seq),
                seq: item_seq,
                source_id: source_id.to_owned(),
                round_id: round_id.clone(),
                state: ItemState::Streaming,
                body: ItemBody::Text {
                    phase,
                    text: String::new(),
                },
            };
            frames.push(ServerFrame::ItemStarted {
                run_id: self.snapshot.run_id,
                seq: item_seq,
                item: item.clone(),
            });
            self.snapshot.items.push(item);
            self.snapshot.items.len() - 1
        };

        self.emit_delta_chunks(index, text, now, &mut frames);
        Ok(frames)
    }

    /// Appends reasoning/summary text for `(round_id, delta.source_id)`.
    ///
    /// A new chronological occurrence is opened whenever another public item
    /// intervened, while `delta.done == true` closes every streaming occurrence
    /// for `(round_id, delta.source_id)`.
    pub fn append_reasoning(
        &mut self,
        round_id: &RoundId,
        delta: &ReasoningDelta,
    ) -> Result<Vec<ServerFrame>, RuntimeError> {
        if self.snapshot.phase.is_terminal() {
            return Err(RuntimeError::Cancelled);
        }
        if round_id.as_str().is_empty() || delta.source_id.is_empty() {
            return Err(RuntimeError::InvalidInput(
                "reasoning requires round and source identity".to_owned(),
            ));
        }

        let mut frames = Vec::new();
        let now = Utc::now();

        if !delta.text.is_empty() {
            let reuse_last = self.snapshot.items.last().is_some_and(|item| {
                matches!(item.body, ItemBody::Reasoning { .. })
                    && item.round_id == *round_id
                    && item.source_id == delta.source_id
                    && item.state == ItemState::Streaming
            });

            let index = if reuse_last {
                self.snapshot.items.len() - 1
            } else {
                let item_seq = self.bump_seq(now);
                let item = RunItem {
                    id: occurrence_id_for_seq(item_seq),
                    seq: item_seq,
                    source_id: delta.source_id.clone(),
                    round_id: round_id.clone(),
                    state: ItemState::Streaming,
                    body: ItemBody::Reasoning {
                        reasoning_kind: delta.kind,
                        text: String::new(),
                    },
                };
                frames.push(ServerFrame::ItemStarted {
                    run_id: self.snapshot.run_id,
                    seq: item_seq,
                    item: item.clone(),
                });
                self.snapshot.items.push(item);
                self.snapshot.items.len() - 1
            };

            self.emit_delta_chunks(index, &delta.text, now, &mut frames);
        }

        if delta.done {
            for idx in 0..self.snapshot.items.len() {
                let matches_source =
                    matches!(self.snapshot.items[idx].body, ItemBody::Reasoning { .. })
                        && self.snapshot.items[idx].round_id == *round_id
                        && self.snapshot.items[idx].source_id == delta.source_id
                        && self.snapshot.items[idx].state == ItemState::Streaming;

                if matches_source {
                    self.snapshot.items[idx].state = ItemState::Completed;
                    let item_id = self.snapshot.items[idx].id.clone();
                    let seq = self.bump_seq(now);
                    frames.push(ServerFrame::ItemStateChanged {
                        run_id: self.snapshot.run_id,
                        seq,
                        item_id,
                        state: ItemState::Completed,
                    });
                }
            }
        }

        Ok(frames)
    }

    /// Completes all non-tool items emitted in `round_id`.
    ///
    /// Text items not already marked [`TextPhase::Commentary`] transition to
    /// [`TextPhase::Final`] when `is_final` is true, or [`TextPhase::Commentary`]
    /// otherwise. Streaming items transition to [`ItemState::Completed`].
    pub fn end_round(
        &mut self,
        round_id: &RoundId,
        is_final: bool,
    ) -> Result<Vec<ServerFrame>, RuntimeError> {
        if self.snapshot.phase.is_terminal() {
            return Err(RuntimeError::Cancelled);
        }

        let mut frames = Vec::new();
        let now = Utc::now();
        let target_phase = if is_final {
            TextPhase::Final
        } else {
            TextPhase::Commentary
        };

        for idx in 0..self.snapshot.items.len() {
            if self.snapshot.items[idx].round_id != *round_id
                || matches!(self.snapshot.items[idx].body, ItemBody::Tool { .. })
            {
                continue;
            }

            let mut phase_changed = false;
            if let ItemBody::Text { phase, .. } = &mut self.snapshot.items[idx].body
                && *phase != TextPhase::Commentary
                && *phase != target_phase
            {
                *phase = target_phase;
                phase_changed = true;
            }

            let state_changed = self.snapshot.items[idx].state == ItemState::Streaming;
            if state_changed {
                self.snapshot.items[idx].state = ItemState::Completed;
            }

            if phase_changed {
                let seq = self.bump_seq(now);
                let item = self.snapshot.items[idx].clone();
                frames.push(ServerFrame::ItemUpdated {
                    run_id: self.snapshot.run_id,
                    seq,
                    item,
                });
            } else if state_changed {
                let seq = self.bump_seq(now);
                let item_id = self.snapshot.items[idx].id.clone();
                frames.push(ServerFrame::ItemStateChanged {
                    run_id: self.snapshot.run_id,
                    seq,
                    item_id,
                    state: ItemState::Completed,
                });
            }
        }

        Ok(frames)
    }

    /// Creates or updates a tool invocation occurrence scoped to `(round_id, update.call_id)`.
    pub fn update_tool(
        &mut self,
        round_id: &RoundId,
        update: ToolStepUpdate,
        allow_finish_while_cancelling: bool,
    ) -> Result<Vec<ServerFrame>, RuntimeError> {
        if self.snapshot.phase.is_terminal() {
            return Err(RuntimeError::Cancelled);
        }
        if round_id.as_str().is_empty() || update.call_id.is_empty() {
            return Err(RuntimeError::InvalidInput(
                "tool requires round and source identity".to_owned(),
            ));
        }

        let existing_idx = self.snapshot.items.iter().position(|item| {
            matches!(item.body, ItemBody::Tool { .. })
                && item.round_id == *round_id
                && item.source_id == update.call_id
        });

        if !allow_finish_while_cancelling {
            let existing_running = existing_idx.is_some_and(|idx| {
                matches!(
                    self.snapshot.items[idx].body,
                    ItemBody::Tool {
                        status: ToolStepStatus::Running,
                        ..
                    }
                )
            });
            if matches!(self.snapshot.phase, RunPhase::Cancelling { .. })
                && (!existing_running || update.status == ToolStepStatus::Running)
            {
                return Err(RuntimeError::Cancelled);
            }
        }

        let now = Utc::now();
        let state = if update.status == ToolStepStatus::Running {
            ItemState::Streaming
        } else {
            ItemState::Completed
        };

        let body = ItemBody::Tool {
            name: update.name,
            status: update.status,
            outcome: update.outcome,
            arguments: update.arguments,
            output: update.output,
            screenshot_artifact_id: update.screenshot_artifact_id,
            duration_ms: update.duration_ms,
        };

        let mut frames = Vec::new();
        if let Some(idx) = existing_idx {
            self.snapshot.items[idx].state = state;
            self.snapshot.items[idx].body = body;
            let seq = self.bump_seq(now);
            let item = self.snapshot.items[idx].clone();
            frames.push(ServerFrame::ItemUpdated {
                run_id: self.snapshot.run_id,
                seq,
                item,
            });
        } else {
            let item_seq = self.bump_seq(now);
            let item = RunItem {
                id: occurrence_id_for_seq(item_seq),
                seq: item_seq,
                source_id: update.call_id,
                round_id: round_id.clone(),
                state,
                body,
            };
            frames.push(ServerFrame::ItemStarted {
                run_id: self.snapshot.run_id,
                seq: item_seq,
                item: item.clone(),
            });
            self.snapshot.items.push(item);
        }

        Ok(frames)
    }

    /// Updates the live output of the most recent running tool occurrence matching `source_id`.
    ///
    /// Provider call IDs can repeat across rounds, so completed occurrences are never matched.
    pub fn update_tool_progress(
        &mut self,
        source_id: &str,
        output: String,
    ) -> Result<ServerFrame, RuntimeError> {
        if self.snapshot.phase.is_terminal() {
            return Err(RuntimeError::Cancelled);
        }
        if source_id.is_empty() {
            return Err(RuntimeError::InvalidInput(
                "tool progress requires source identity".to_owned(),
            ));
        }

        let idx = self
            .snapshot
            .items
            .iter()
            .rposition(|item| {
                item.source_id == source_id
                    && matches!(
                        item.body,
                        ItemBody::Tool {
                            status: ToolStepStatus::Running,
                            ..
                        }
                    )
            })
            .ok_or_else(|| {
                RuntimeError::InvalidInput("tool has no running occurrence".to_owned())
            })?;

        if let ItemBody::Tool {
            output: slot_output,
            ..
        } = &mut self.snapshot.items[idx].body
        {
            *slot_output = Some(output);
        }

        let seq = self.bump_seq(Utc::now());
        let item = self.snapshot.items[idx].clone();
        Ok(ServerFrame::ItemUpdated {
            run_id: self.snapshot.run_id,
            seq,
            item,
        })
    }

    /// Accumulates token usage into the run snapshot and emits a phase/usage update frame.
    pub fn add_usage(&mut self, delta: &TokenUsage) -> ServerFrame {
        accumulate_usage(&mut self.snapshot.usage, delta);
        let now = Utc::now();
        let seq = self.bump_seq(now);
        ServerFrame::RunPhaseChanged {
            run_id: self.snapshot.run_id,
            thread_id: self.snapshot.thread_id,
            seq,
            phase: self.snapshot.phase.clone(),
            usage: Some(self.snapshot.usage.clone()),
            decision: None,
            computer_granted: None,
            updated_at: now,
        }
    }

    /// Records a newly published artifact on the run snapshot and returns its broadcast frame.
    pub fn publish_artifact(&mut self, artifact: ArtifactDto) -> ServerFrame {
        let artifact_id = artifact.id;
        if let Some(existing) = self
            .snapshot
            .artifacts
            .iter_mut()
            .find(|a| a.id == artifact_id)
        {
            *existing = artifact.clone();
        } else {
            self.snapshot.artifacts.push(artifact.clone());
        }
        let seq = self.bump_seq(Utc::now());
        ServerFrame::RunArtifactPublished {
            run_id: self.snapshot.run_id,
            seq,
            artifact,
        }
    }

    /// Transitions the run's lifecycle phase (optionally attaching a settled decision).
    pub fn set_phase(
        &mut self,
        phase: RunPhase,
        decision: Option<RunDecision>,
        computer_granted: Option<bool>,
    ) -> Vec<ServerFrame> {
        let now = Utc::now();
        let mut frames = Vec::new();

        let prev_computer_granted = self.snapshot.computer_granted;
        if let Some(granted) = computer_granted {
            self.snapshot.computer_granted = granted;
        }
        if let Some(ref d) = decision {
            self.snapshot.decisions.push(d.clone());
        }

        if phase.is_terminal() {
            self.release_thread();
            self.snapshot.computer_granted = false;
            let closed = close_streaming_items(&mut self.snapshot.items);
            for closed_item in closed {
                let seq = self.bump_seq(now);
                if matches!(closed_item.body, ItemBody::Tool { .. }) {
                    frames.push(ServerFrame::ItemUpdated {
                        run_id: self.snapshot.run_id,
                        seq,
                        item: closed_item,
                    });
                } else {
                    frames.push(ServerFrame::ItemStateChanged {
                        run_id: self.snapshot.run_id,
                        seq,
                        item_id: closed_item.id,
                        state: closed_item.state,
                    });
                }
            }
        }

        let emitted_computer_granted = if computer_granted.is_some()
            || self.snapshot.computer_granted != prev_computer_granted
        {
            Some(self.snapshot.computer_granted)
        } else {
            None
        };

        self.snapshot.phase = phase.clone();
        let seq = self.bump_seq(now);
        frames.push(ServerFrame::RunPhaseChanged {
            run_id: self.snapshot.run_id,
            thread_id: self.snapshot.thread_id,
            seq,
            phase,
            usage: Some(self.snapshot.usage.clone()),
            decision,
            computer_granted: emitted_computer_granted,
            updated_at: now,
        });
        frames
    }

    fn bump_seq(&mut self, now: DateTime<Utc>) -> i64 {
        self.snapshot.seq += 1;
        self.snapshot.updated_at = now;
        self.snapshot.seq
    }

    fn emit_delta_chunks(
        &mut self,
        item_index: usize,
        text: &str,
        now: DateTime<Utc>,
        frames: &mut Vec<ServerFrame>,
    ) {
        let item_id = self.snapshot.items[item_index].id.clone();
        for chunk in split_utf8_chunks(text, MAX_ITEM_DELTA_BYTES) {
            match &mut self.snapshot.items[item_index].body {
                ItemBody::Text { text: buf, .. } | ItemBody::Reasoning { text: buf, .. } => {
                    buf.push_str(chunk);
                }
                ItemBody::Tool { .. } => {}
            }
            let seq = self.bump_seq(now);
            frames.push(ServerFrame::ItemDelta {
                run_id: self.snapshot.run_id,
                seq,
                item_id: item_id.clone(),
                delta: chunk.to_owned(),
            });
        }
    }
}

/// Splits `text` into contiguous UTF-8 slices where each slice is at most `max_bytes`
/// bytes and never cuts inside a multi-byte UTF-8 code point.
pub fn split_utf8_chunks(mut text: &str, max_bytes: usize) -> Vec<&str> {
    // At least one UTF-8 code point always fits, so every iteration makes progress.
    let cap = max_bytes.max(4);
    let mut chunks = Vec::with_capacity(text.len() / cap + 1);
    while !text.is_empty() {
        let (head, tail) = text.split_at(text.floor_char_boundary(cap));
        chunks.push(head);
        text = tail;
    }
    chunks
}

/// Reconciles a terminal snapshot so no streaming item, running tool, or
/// computer grant leaks past completion.
pub fn reconcile_terminal(mut snapshot: RunSnapshotDto) -> RunSnapshotDto {
    if snapshot.phase.is_terminal() {
        let _ = close_streaming_items(&mut snapshot.items);
        snapshot.computer_granted = false;
    }
    snapshot
}

/// Projects the visible public assistant reply text from a run snapshot.
///
/// Adjacent text occurrences sharing `(source_id, round_id)` are concatenated
/// verbatim (preserving code/math split by intervening reasoning), while distinct
/// blocks are separated by blank lines. Completed runs with non-empty `Final`
/// text omit `Commentary`/`Pending` items.
pub fn public_reply(snapshot: &RunSnapshotDto) -> String {
    struct Block<'a> {
        source: &'a str,
        round: &'a str,
        text: String,
    }

    let final_only = snapshot.phase.status() == RunStatus::Completed;
    let has_final = snapshot.items.iter().any(|item| {
        matches!(
            &item.body,
            ItemBody::Text {
                phase: TextPhase::Final,
                text,
            } if !text.trim().is_empty()
        )
    });

    let mut blocks: Vec<Block<'_>> = Vec::new();
    for item in &snapshot.items {
        let ItemBody::Text { phase, text } = &item.body else {
            continue;
        };
        if final_only && has_final && *phase != TextPhase::Final {
            continue;
        }
        if let Some(last) = blocks.last_mut()
            && last.source == item.source_id
            && last.round == item.round_id.as_str()
        {
            last.text.push_str(text);
        } else {
            blocks.push(Block {
                source: &item.source_id,
                round: item.round_id.as_str(),
                text: text.clone(),
            });
        }
    }

    blocks
        .into_iter()
        .map(|b| b.text)
        .filter(|t| !t.trim().is_empty())
        .collect::<Vec<_>>()
        .join("\n\n")
}

/// Accumulates additive token usage fields cleanly.
pub fn accumulate_usage(target: &mut TokenUsage, delta: &TokenUsage) {
    fn add_opt(dst: &mut Option<u64>, src: Option<u64>) {
        if let Some(v) = src {
            *dst = Some(dst.unwrap_or(0).saturating_add(v));
        }
    }
    add_opt(&mut target.input_tokens, delta.input_tokens);
    add_opt(&mut target.output_tokens, delta.output_tokens);
    add_opt(&mut target.total_tokens, delta.total_tokens);
    add_opt(&mut target.cached_tokens, delta.cached_tokens);
    add_opt(&mut target.reasoning_tokens, delta.reasoning_tokens);
}

fn close_streaming_items(items: &mut [RunItem]) -> Vec<RunItem> {
    let mut updated = Vec::new();
    for item in items {
        if item.state != ItemState::Streaming {
            continue;
        }
        item.state = ItemState::Interrupted;
        if let ItemBody::Tool {
            status, outcome, ..
        } = &mut item.body
            && *status == ToolStepStatus::Running
        {
            *status = ToolStepStatus::Failed;
            *outcome = Some(ToolStepOutcome::Failure);
        }
        updated.push(item.clone());
    }
    updated
}

fn occurrence_id_for_seq(seq: i64) -> OccurrenceId {
    OccurrenceId::from_raw(format!("item-{seq}"))
}
