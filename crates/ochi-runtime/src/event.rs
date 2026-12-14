//! Pre-encoded event envelopes shared by SSE subscribers.

use std::sync::Arc;

use ochi_protocol::events::ServerFrame;

/// A [`ServerFrame`] paired with its serialized UTF-8 JSON bytes.
///
/// Broadcast channels carry `Arc<EncodedEvent>` so subscribers share the serialized bytes.
#[derive(Debug)]
pub struct EncodedEvent {
    seq: Option<i64>,
    frame: ServerFrame,
    json: String,
}

impl EncodedEvent {
    /// Serializes a [`ServerFrame`] once into a shared [`Arc<Self>`].
    pub fn encode(frame: ServerFrame) -> Result<Arc<Self>, serde_json::Error> {
        let seq = frame_seq(&frame);
        let serialized = serde_json::to_string(&frame)?;
        Ok(Arc::new(Self {
            seq,
            frame,
            json: serialized,
        }))
    }

    /// Returns the monotonic run sequence number carried by this frame, if any.
    pub const fn seq(&self) -> Option<i64> {
        self.seq
    }

    /// Borrows the underlying structured [`ServerFrame`].
    pub const fn frame(&self) -> &ServerFrame {
        &self.frame
    }

    /// Borrows the pre-serialized JSON representation for SSE `data:`.
    pub fn as_json(&self) -> &str {
        &self.json
    }
}

/// Extracts the run sequence number from a [`ServerFrame`] when present.
pub const fn frame_seq(frame: &ServerFrame) -> Option<i64> {
    match frame {
        ServerFrame::RunSnapshot { snapshot } => Some(snapshot.seq),
        ServerFrame::ItemStarted { seq, .. }
        | ServerFrame::ItemDelta { seq, .. }
        | ServerFrame::ItemUpdated { seq, .. }
        | ServerFrame::ItemStateChanged { seq, .. }
        | ServerFrame::RunPhaseChanged { seq, .. }
        | ServerFrame::RunArtifactPublished { seq, .. } => Some(*seq),
        ServerFrame::ThreadHead { .. } => None,
    }
}
