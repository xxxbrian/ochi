//! Pre-encoded, zero-copy shared event envelopes for WebSocket and SSE fanout.

use std::sync::Arc;

use ochi_protocol::ws::ServerFrame;

/// A [`ServerFrame`] paired with its serialized UTF-8 JSON bytes.
///
/// Broadcast channels carry `Arc<EncodedEvent>`, so N subscribers across
/// WebSocket and SSE connections share both the structured frame and the
/// serialized wire bytes without cloning or re-encoding per subscriber.
#[derive(Debug)]
pub struct EncodedEvent {
    seq: Option<i64>,
    frame: ServerFrame,
    json: Arc<str>,
}

impl EncodedEvent {
    /// Serializes a [`ServerFrame`] once into a shared [`Arc<Self>`].
    pub fn encode(frame: ServerFrame) -> Result<Arc<Self>, serde_json::Error> {
        let seq = frame_seq(&frame);
        let serialized = serde_json::to_string(&frame)?;
        Ok(Arc::new(Self {
            seq,
            frame,
            json: Arc::from(serialized),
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

    /// Borrows the pre-serialized JSON representation suitable for WS text frames or SSE `data:`.
    pub fn as_json(&self) -> &str {
        &self.json
    }

    /// Clones the shared `Arc<str>` handle (O(1) atomic increment, zero payload copy).
    pub fn json_arc(&self) -> Arc<str> {
        Arc::clone(&self.json)
    }

    /// Formats this event as a complete Server-Sent Events frame (`id:` + `data:`).
    pub fn to_sse_frame(&self) -> String {
        if let Some(seq) = self.seq {
            format!("id: {seq}\ndata: {}\n\n", self.json)
        } else {
            format!("data: {}\n\n", self.json)
        }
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
        ServerFrame::Ready { .. }
        | ServerFrame::Pong { .. }
        | ServerFrame::ThreadHead { .. }
        | ServerFrame::Error { .. } => None,
    }
}
