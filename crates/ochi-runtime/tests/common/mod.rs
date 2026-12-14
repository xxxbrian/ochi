//! Shared builders and helpers for the `ochi-runtime` integration tests.

#![allow(dead_code)]

use std::time::Duration;

use chrono::{DateTime, Utc};
use ochi_protocol::api::{RunHeadDto, RunSnapshotDto};
use ochi_protocol::domain::{
    ArtifactDto, ItemBody, ItemState, RunItem, RunOrigin, RunPhase, RunStatus, TextPhase,
    TokenUsage, WaitKind, WaitingPrompt,
};
use ochi_protocol::events::ServerFrame;
use ochi_protocol::ids::{ArtifactId, CheckpointId, RoundId, RunId, ThreadId};
use ochi_runtime::{EncodedEvent, RunHandle};
use tokio::sync::{broadcast, watch};

pub type TestResult = Result<(), Box<dyn std::error::Error + Send + Sync>>;

/// A fresh snapshot in `phase` on its own thread (foreground, thread-holding).
pub fn snapshot(phase: RunPhase) -> RunSnapshotDto {
    let now = Utc::now();
    RunSnapshotDto {
        run_id: RunId::new_v4(),
        thread_id: ThreadId::new_v4(),
        assistant_id: None,
        phase,
        seq: 0,
        origin: RunOrigin::Human,
        background: false,
        holds_thread: true,
        items: Vec::new(),
        model_id: None,
        model_name: None,
        effort: None,
        usage: TokenUsage::default(),
        computer_granted: false,
        artifacts: Vec::new(),
        decisions: Vec::new(),
        created_at: now,
        updated_at: now,
    }
}

pub fn running() -> RunSnapshotDto {
    snapshot(RunPhase::Running)
}

/// A running snapshot on an existing thread.
pub fn running_on(thread: ThreadId) -> RunSnapshotDto {
    RunSnapshotDto {
        thread_id: thread,
        ..running()
    }
}

/// A background run: never holds the thread's execution slot.
pub fn background_on(thread: ThreadId) -> RunSnapshotDto {
    RunSnapshotDto {
        thread_id: thread,
        background: true,
        holds_thread: false,
        ..running()
    }
}

pub fn round(id: &str) -> RoundId {
    RoundId::from_raw(id)
}

pub fn prompt(kind: WaitKind) -> WaitingPrompt {
    WaitingPrompt {
        checkpoint_id: CheckpointId::new_v4(),
        kind,
        question: "Allow computer access?".to_owned(),
        options: vec!["allow_once".to_owned(), "deny".to_owned()],
        renewed: false,
        expires_at: None,
        action: None,
    }
}

pub fn artifact(name: &str) -> ArtifactDto {
    ArtifactDto {
        id: ArtifactId::new_v4(),
        name: name.to_owned(),
        path: format!("/data/{name}"),
        mime_type: "text/plain".to_owned(),
        size: 3,
        url: format!("/api/files/{name}"),
        created_at: Utc::now(),
        source_path: None,
        version: 1,
        generation: None,
    }
}

pub fn text_of(item: &RunItem) -> &str {
    match &item.body {
        ItemBody::Text { text, .. } | ItemBody::Reasoning { text, .. } => text,
        ItemBody::Tool { .. } => "",
    }
}

pub fn phase_of(item: &RunItem) -> Option<TextPhase> {
    match &item.body {
        ItemBody::Text { phase, .. } => Some(*phase),
        _ => None,
    }
}

/// Replays wire frames onto `items`, exactly as a client reducer would.
pub fn apply_frames(items: &mut Vec<RunItem>, frames: &[ServerFrame]) {
    for frame in frames {
        match frame {
            ServerFrame::ItemStarted { item, .. } => items.push(item.clone()),
            ServerFrame::ItemDelta { item_id, delta, .. } => {
                if let Some(target) = items.iter_mut().find(|i| &i.id == item_id)
                    && let ItemBody::Text { text, .. } | ItemBody::Reasoning { text, .. } =
                        &mut target.body
                {
                    text.push_str(delta);
                }
            }
            ServerFrame::ItemUpdated { item, .. } => {
                if let Some(target) = items.iter_mut().find(|i| i.id == item.id) {
                    *target = item.clone();
                }
            }
            ServerFrame::ItemStateChanged { item_id, state, .. } => {
                if let Some(target) = items.iter_mut().find(|i| &i.id == item_id) {
                    target.state = *state;
                }
            }
            _ => {}
        }
    }
}

pub fn seqs(frames: &[ServerFrame]) -> Vec<i64> {
    frames.iter().filter_map(ochi_runtime::frame_seq).collect()
}

pub fn streaming(items: &[RunItem]) -> usize {
    items
        .iter()
        .filter(|i| i.state == ItemState::Streaming)
        .count()
}

pub fn updated_before(minutes: i64) -> DateTime<Utc> {
    Utc::now() - chrono::Duration::minutes(minutes)
}

/// Waits (bounded) until `head` reports `status`.
pub async fn wait_for_status(
    rx: &mut watch::Receiver<RunHeadDto>,
    status: RunStatus,
) -> Result<RunHeadDto, &'static str> {
    let wait = async {
        loop {
            let head = rx.borrow_and_update().clone();
            if head.status == status {
                return Ok(head);
            }
            if rx.changed().await.is_err() {
                return Err("head channel closed");
            }
        }
    };
    tokio::time::timeout(Duration::from_secs(5), wait)
        .await
        .map_err(|_| "timed out waiting for run status")?
}

/// Drains everything currently buffered on a broadcast receiver.
pub fn drain_events(
    rx: &mut broadcast::Receiver<std::sync::Arc<EncodedEvent>>,
) -> Vec<std::sync::Arc<EncodedEvent>> {
    let mut out = Vec::new();
    while let Ok(ev) = rx.try_recv() {
        out.push(ev);
    }
    out
}

pub fn frames_of(events: &[std::sync::Arc<EncodedEvent>]) -> Vec<ServerFrame> {
    events.iter().map(|e| e.frame().clone()).collect()
}

/// Appends `n` single-character text deltas to `source`.
pub fn append_n(
    handle: &RunHandle,
    round_id: &RoundId,
    source: &str,
    n: usize,
) -> Result<(), ochi_runtime::RuntimeError> {
    for _ in 0..n {
        handle.append_text(round_id, source, "x", TextPhase::Pending)?;
    }
    Ok(())
}
