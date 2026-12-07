//! Canonical internal model conversation IR, strictly decoupled from
//! provider wire formats.
//!
//! Provider-private reasoning replay payloads (`ReasoningOpaque`) carry an
//! explicit provenance stamp (`ModelOrigin`) so cross-model or cross-protocol
//! replay always strips incompatible opaque reasoning state cleanly.

use ochi_protocol::domain::ProviderProtocol;
use ochi_protocol::ids::{ModelId, ProviderId, RoundId};
use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Canonical role of a turn in the model transcript.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CanonicalRole {
    System,
    User,
    Assistant,
    Tool,
}

/// Semantic provenance of a turn (preserved across compaction & context hashing
/// even when the wire protocol requires `role = "user"`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TurnProvenance {
    /// Standard human user or assistant turn.
    #[default]
    Standard,
    /// Compaction summary injected as continuity material (never a new user request).
    CompactionSummary,
    /// Workspace screenshot/state observation (not a human instruction).
    WorkspaceObservation,
    /// Mid-run user steering instruction.
    SteeringInstruction,
    /// Peer bot delivery or handoff input.
    PeerInput,
    /// Scheduled routine trigger prompt.
    RoutinePrompt,
    /// Dynamic runtime state injected per turn (excluded from canonical history).
    RuntimeContext,
}

/// Content part carried inside a [`CanonicalTurn`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ContentPart {
    Text {
        text: String,
    },
    ImageUrl {
        url: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        detail: Option<String>,
    },
}

impl ContentPart {
    /// Convenience constructor for a plain text part.
    pub fn text(text: impl Into<String>) -> Self {
        Self::Text { text: text.into() }
    }

    /// Convenience constructor for an image URL (including `data:` URLs).
    pub fn image_url(url: impl Into<String>) -> Self {
        Self::ImageUrl {
            url: url.into(),
            detail: None,
        }
    }
}

/// Portable tool call invocation emitted by an assistant turn.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ToolCallSpec {
    pub id: String,
    pub name: String,
    /// Raw JSON string of arguments as emitted by the model.
    pub arguments: String,
}

/// Model & protocol identity used to verify whether opaque reasoning replay
/// state is safe to send back to the upstream provider.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct ModelOrigin {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider_id: Option<ProviderId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_id: Option<ModelId>,
    pub protocol: ProviderProtocol,
    pub remote_model: String,
}

impl ModelOrigin {
    /// Returns `true` when `other` matches this exact provider/protocol/model
    /// tuple so opaque reasoning replay is valid.
    pub fn matches_for_replay(&self, other: &Self) -> bool {
        self.protocol == other.protocol
            && self.remote_model == other.remote_model
            && self.provider_id == other.provider_id
            && self.model_id == other.model_id
    }
}

/// Provider-private reasoning replay payload stored alongside a portable
/// [`CanonicalTurn`].
///
/// Stripped automatically whenever replaying to a different model or protocol.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ReasoningOpaque {
    /// OpenAI Chat Completions / relay reasoning fields (`reasoning_content`,
    /// `reasoning_details`, `reasoning`, `reasoning_summary`).
    OpenAiChat {
        origin: ModelOrigin,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reasoning_content: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reasoning_details: Option<Value>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reasoning: Option<Value>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reasoning_summary: Option<Value>,
    },
    /// OpenAI Responses API native output items (preserving encrypted reasoning
    /// tokens, item IDs, and message `phase` annotations).
    OpenAiResponses {
        origin: ModelOrigin,
        output_items: Vec<Value>,
    },
    /// Anthropic signed thinking blocks (reserved for native Anthropic adapter).
    AnthropicThinking {
        origin: ModelOrigin,
        blocks: Vec<Value>,
    },
    /// Gemini thought signatures (reserved for native Gemini adapter).
    GeminiThought {
        origin: ModelOrigin,
        signatures: Vec<Value>,
    },
}

impl ReasoningOpaque {
    /// Returns the originating model identity for this opaque replay state.
    pub const fn origin(&self) -> &ModelOrigin {
        match self {
            Self::OpenAiChat { origin, .. }
            | Self::OpenAiResponses { origin, .. }
            | Self::AnthropicThinking { origin, .. }
            | Self::GeminiThought { origin, .. } => origin,
        }
    }

    /// Returns `true` if this opaque payload may be replayed to `target`.
    pub fn is_compatible_with(&self, target: &ModelOrigin) -> bool {
        self.origin().matches_for_replay(target)
    }
}

/// Tool schema definition provided to the model.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ToolDefinition {
    pub name: String,
    pub description: String,
    pub parameters: Value,
}

/// One turn in the canonical conversation transcript.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CanonicalTurn {
    /// Optional canonical sequence number from persistent storage.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub seq: Option<i64>,
    /// Optional round identifier grouping assistant + tool turns.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub round_id: Option<RoundId>,
    pub role: CanonicalRole,
    #[serde(default)]
    pub provenance: TurnProvenance,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub parts: Vec<ContentPart>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub tool_calls: Vec<ToolCallSpec>,
    /// Present when `role == CanonicalRole::Tool`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_call_id: Option<String>,
    /// Optional stable context signature (excluding wall-clock time) used by
    /// context usage calibration.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_signature: Option<String>,
    /// Provider-private reasoning replay payload; automatically stripped on
    /// cross-model or cross-protocol replay.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning_opaque: Option<ReasoningOpaque>,
}

impl CanonicalTurn {
    /// Creates a plain text turn with [`TurnProvenance::Standard`].
    pub fn text(role: CanonicalRole, text: impl Into<String>) -> Self {
        let s = text.into();
        let parts = if s.is_empty() {
            Vec::new()
        } else {
            vec![ContentPart::Text { text: s }]
        };
        Self {
            seq: None,
            round_id: None,
            role,
            provenance: TurnProvenance::Standard,
            parts,
            tool_calls: Vec::new(),
            tool_call_id: None,
            context_signature: None,
            reasoning_opaque: None,
        }
    }

    /// Creates a tool result turn linked to `tool_call_id`.
    pub fn tool_result(tool_call_id: impl Into<String>, output: impl Into<String>) -> Self {
        Self {
            seq: None,
            round_id: None,
            role: CanonicalRole::Tool,
            provenance: TurnProvenance::Standard,
            parts: vec![ContentPart::Text {
                text: output.into(),
            }],
            tool_calls: Vec::new(),
            tool_call_id: Some(tool_call_id.into()),
            context_signature: None,
            reasoning_opaque: None,
        }
    }

    /// Concatenates all text parts of this turn.
    pub fn joined_text(&self) -> String {
        let mut out = String::new();
        for part in &self.parts {
            if let ContentPart::Text { text } = part {
                out.push_str(text);
            }
        }
        out
    }

    /// Returns `true` when this turn contains at least one image part.
    pub fn has_images(&self) -> bool {
        self.parts
            .iter()
            .any(|p| matches!(p, ContentPart::ImageUrl { .. }))
    }

    /// Returns `true` when this turn is a real human user request (not a summary,
    /// workspace observation, peer input, or routine trigger).
    pub const fn is_human_user_turn(&self) -> bool {
        matches!(self.role, CanonicalRole::User)
            && matches!(self.provenance, TurnProvenance::Standard)
    }

    /// Returns `true` when this turn is a task-driving user input (human,
    /// steering, peer, or routine — excluding compaction summaries and workspace
    /// observations).
    pub const fn is_task_input(&self) -> bool {
        matches!(self.role, CanonicalRole::User)
            && !matches!(
                self.provenance,
                TurnProvenance::CompactionSummary
                    | TurnProvenance::WorkspaceObservation
                    | TurnProvenance::RuntimeContext
            )
    }

    /// Returns a cloned turn stripped of any provider-private reasoning payload
    /// that does not match `target`.
    pub fn for_model(&self, target: &ModelOrigin) -> Self {
        let mut cloned = self.clone();
        if let Some(ref opaque) = cloned.reasoning_opaque
            && !opaque.is_compatible_with(target)
        {
            cloned.reasoning_opaque = None;
        }
        cloned
    }

    /// Returns a cloned turn with all provider-private reasoning payloads removed.
    pub fn stripped(&self) -> Self {
        let mut cloned = self.clone();
        cloned.reasoning_opaque = None;
        cloned
    }
}

/// Projects a canonical transcript for replay against `target`, stripping every
/// incompatible `ReasoningOpaque` payload while leaving the source slice untouched.
pub fn project_for_model(turns: &[CanonicalTurn], target: &ModelOrigin) -> Vec<CanonicalTurn> {
    turns.iter().map(|t| t.for_model(target)).collect()
}

/// Applies the target's image capability only to the outbound transcript.
pub(crate) fn project_for_provider(
    turns: &[CanonicalTurn],
    target: &ModelOrigin,
    supports_vision: bool,
) -> Vec<CanonicalTurn> {
    let mut projected = project_for_model(turns, target);
    if !supports_vision {
        projected.retain_mut(|turn| {
            if !turn.has_images() {
                return true;
            }
            turn.parts
                .retain(|part| matches!(part, ContentPart::Text { .. }));
            !turn.parts.is_empty() || turn.role != CanonicalRole::User
        });
    }
    projected
}
