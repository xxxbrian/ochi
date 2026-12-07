//! Context budget reservation, token heuristics, and run-local provider usage
//! calibration anchors.
//!
//! Core invariants:
//! - Unknown model context window falls back conservatively to `16384`.
//! - Compaction trigger is 70% of window (bounded by `window - output_reserve - 256`).
//! - Compaction target is 55% of window (bounded by `window - output_reserve - 256`).
//! - `output_reserve_tokens` is strictly for input compaction headroom — NEVER
//!   applied as an artificial `max_tokens` cap on ordinary chat turns.
//! - Calibration anchors hash `(model, protocol, tools, history_prefix, dynamic_context)`
//!   so newly appended growth uses conservative +10% headroom while the unchanged
//!   prefix uses the provider's actual reported `input_tokens`.

use ochi_protocol::domain::{ProviderProtocol, ReasoningControlKind, TokenUsage};
use serde::Serialize;
use sha2::{Digest, Sha256};

use crate::config::ProviderConfig;
use crate::error::{Diagnostic, ModelError, ModelErrorClass};
use crate::ir::{CanonicalRole, CanonicalTurn, ContentPart, ReasoningOpaque, ToolDefinition};

/// Conservative fallback window when a model's context window is unknown (`0`).
pub const UNKNOWN_CONTEXT_WINDOW: usize = 16_384;

/// Token cost estimate assigned to each image part during context budgeting.
pub const ESTIMATED_IMAGE_TOKENS: usize = 2_000;

/// How the input token count was determined.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum EstimateSource {
    Heuristic,
    ProviderUsage,
}

/// Snapshot of estimated and calibrated input context consumption.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ContextBudget {
    pub estimate_source: EstimateSource,
    pub heuristic_input_tokens: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub usage_anchor_tokens: Option<usize>,
    pub window: usize,
    pub unknown_window: bool,
    pub system_tokens: usize,
    pub history_tokens: usize,
    pub tool_tokens: usize,
    pub dynamic_tokens: usize,
    pub output_reserve_tokens: usize,
    pub input_tokens: usize,
    pub limit_input_tokens: usize,
    pub target_input_tokens: usize,
}

/// Returns the effective context window (falling back to [`UNKNOWN_CONTEXT_WINDOW`]).
pub fn effective_context_window(config: &ProviderConfig) -> usize {
    if config.context_window > 0 {
        config.context_window as usize
    } else {
        UNKNOWN_CONTEXT_WINDOW
    }
}

/// Computes input-compaction output headroom.
///
/// This headroom ONLY controls input compaction; it never sets an artificial
/// output token cap on ordinary turns.
pub fn context_output_reserve(config: &ProviderConfig) -> usize {
    let window = effective_context_window(config);
    let mut reserve = window / 4;
    if config.reasoning_kind == ReasoningControlKind::Budget && config.reasoning_budget > 0 {
        reserve = reserve.max((config.reasoning_budget as usize).saturating_add(1024));
    }
    if config.output_token_limit > 0 {
        reserve = reserve.min(config.output_token_limit as usize);
    }
    reserve
}

/// Validates that a model's thinking budget and context window leave usable input space.
pub fn validate_context_config(config: &ProviderConfig) -> Result<(), ModelError> {
    if config.reasoning_kind == ReasoningControlKind::Budget
        && config.reasoning_budget > 0
        && config.output_token_limit > 0
        && config.reasoning_budget >= config.output_token_limit
    {
        config.emit_diagnostic(Diagnostic {
            kind: "request_failed".to_owned(),
            class: ModelErrorClass::Configuration.as_str().to_owned(),
            code: None,
            tool_index: None,
            attempt: None,
            status_code: None,
            message: Some(
                "the model output limit must exceed the selected thinking token budget".to_owned(),
            ),
            budget: None,
        });
        return Err(ModelError::new(ModelErrorClass::Configuration)
            .with_detail("output_token_limit must exceed reasoning_budget"));
    }

    if context_output_reserve(config).saturating_add(256) >= effective_context_window(config) {
        config.emit_diagnostic(Diagnostic {
            kind: "request_failed".to_owned(),
            class: ModelErrorClass::Configuration.as_str().to_owned(),
            code: None,
            tool_index: None,
            attempt: None,
            status_code: None,
            message: Some(
                "the thinking reservation leaves no input space; configure the model context window or thinking budget"
                    .to_owned(),
            ),
            budget: None,
        });
        return Err(ModelError::new(ModelErrorClass::Configuration)
            .with_detail("thinking reservation leaves no input space"));
    }
    Ok(())
}

/// Conservative token estimator (not a provider tokenizer).
///
/// Non-ASCII characters are counted as 1 token each; ASCII receives at most
/// 3 characters per token (`ceil(ascii / 3)`).
pub fn estimate_text_tokens(text: &str) -> usize {
    let mut ascii = 0usize;
    let mut non_ascii = 0usize;
    for ch in text.chars() {
        if ch.is_ascii() {
            ascii += 1;
        } else {
            non_ascii += 1;
        }
    }
    ascii.div_ceil(3).saturating_add(non_ascii)
}

/// Estimates token usage of the tool schema list.
pub fn estimate_tool_tokens(tools: &[ToolDefinition]) -> usize {
    if tools.is_empty() {
        return 0;
    }
    let json = serde_json::to_string(tools).unwrap_or_default();
    estimate_text_tokens(&json).saturating_add(8 * tools.len())
}

/// Estimates token usage of a single [`CanonicalTurn`] for a target protocol.
pub fn estimate_turn_tokens(turn: &CanonicalTurn, protocol: ProviderProtocol) -> usize {
    if protocol == ProviderProtocol::OpenAiResponses
        && let Some(ReasoningOpaque::OpenAiResponses { output_items, .. }) = &turn.reasoning_opaque
        && !output_items.is_empty()
    {
        let raw = serde_json::to_string(output_items).unwrap_or_default();
        return estimate_text_tokens(&raw).saturating_add(12);
    }

    let mut tokens = 12usize;
    let mut images = 0usize;
    for part in &turn.parts {
        match part {
            ContentPart::Text { text } => {
                tokens = tokens.saturating_add(estimate_text_tokens(text));
            }
            ContentPart::ImageUrl { .. } => {
                images += 1;
            }
        }
    }
    for call in &turn.tool_calls {
        tokens = tokens
            .saturating_add(estimate_text_tokens(&call.id))
            .saturating_add(estimate_text_tokens(&call.name))
            .saturating_add(estimate_text_tokens(&call.arguments))
            .saturating_add(12);
    }
    if let Some(ref call_id) = turn.tool_call_id {
        tokens = tokens.saturating_add(estimate_text_tokens(call_id));
    }
    if protocol == ProviderProtocol::OpenAi
        && let Some(ReasoningOpaque::OpenAiChat {
            reasoning_content,
            reasoning_details,
            reasoning,
            reasoning_summary,
            ..
        }) = &turn.reasoning_opaque
    {
        if let Some(rc) = reasoning_content {
            tokens = tokens.saturating_add(estimate_text_tokens(rc));
        }
        for val in [reasoning_details, reasoning, reasoning_summary]
            .into_iter()
            .flatten()
        {
            let s = serde_json::to_string(val).unwrap_or_default();
            tokens = tokens.saturating_add(estimate_text_tokens(&s));
        }
    }

    tokens.saturating_add(images.saturating_mul(ESTIMATED_IMAGE_TOKENS))
}

/// Run-local calibration anchor recorded after an actual provider request returns
/// authoritative `input_tokens` usage.
///
/// Stores only 32-byte SHA-256 digests so it never retains a second copy of the
/// conversation transcript.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ContextUsageAnchor {
    model_hash: [u8; 32],
    tools_hash: [u8; 32],
    history_hash: [u8; 32],
    dynamic_hash: [u8; 32],
    history_len: usize,
    heuristic_input: usize,
    prompt_tokens: usize,
}

impl ContextUsageAnchor {
    /// Records a calibration anchor from a completed provider call.
    ///
    /// Returns `None` if `usage` lacks a positive `input_tokens` count.
    pub fn record(
        config: &ProviderConfig,
        history: &[CanonicalTurn],
        dynamic: &[CanonicalTurn],
        tools: &[ToolDefinition],
        usage: &TokenUsage,
    ) -> Option<Self> {
        let prompt_tokens = usize::try_from(usage.input_tokens?).ok()?;
        if prompt_tokens == 0 {
            return None;
        }
        let mut heuristic_input = estimate_tool_tokens(tools);
        for turn in history.iter().chain(dynamic.iter()) {
            heuristic_input =
                heuristic_input.saturating_add(estimate_turn_tokens(turn, config.protocol));
        }
        Some(Self {
            model_hash: hash_model_identity(config),
            tools_hash: hash_json(tools),
            history_hash: hash_json(history),
            dynamic_hash: hash_dynamic_context(dynamic),
            history_len: history.len(),
            heuristic_input,
            prompt_tokens,
        })
    }

    /// Computes a [`ContextBudget`] for `(history, dynamic, tools)`, applying
    /// calibration when `anchor` matches the model, tools, history prefix, and
    /// dynamic context hashes.
    pub fn evaluate_budget(
        anchor: Option<&Self>,
        config: &ProviderConfig,
        history: &[CanonicalTurn],
        dynamic: &[CanonicalTurn],
        tools: &[ToolDefinition],
    ) -> ContextBudget {
        let window = effective_context_window(config);
        let output_reserve_tokens = context_output_reserve(config);
        let max_safe = window.saturating_sub(output_reserve_tokens.saturating_add(256));
        let limit_input_tokens = (window * 7 / 10).min(max_safe);
        let target_input_tokens = (window * 55 / 100).min(max_safe);

        let mut system_tokens = 0usize;
        let mut history_tokens = 0usize;
        for (idx, turn) in history.iter().enumerate() {
            let t = estimate_turn_tokens(turn, config.protocol);
            if idx == 0 && turn.role == CanonicalRole::System {
                system_tokens = system_tokens.saturating_add(t);
            } else {
                history_tokens = history_tokens.saturating_add(t);
            }
        }
        let mut dynamic_tokens = 0usize;
        for turn in dynamic {
            dynamic_tokens =
                dynamic_tokens.saturating_add(estimate_turn_tokens(turn, config.protocol));
        }
        let tool_tokens = estimate_tool_tokens(tools);
        let heuristic_input_tokens = system_tokens
            .saturating_add(history_tokens)
            .saturating_add(tool_tokens)
            .saturating_add(dynamic_tokens);

        let mut budget = ContextBudget {
            estimate_source: EstimateSource::Heuristic,
            heuristic_input_tokens,
            usage_anchor_tokens: None,
            window,
            unknown_window: config.context_window == 0,
            system_tokens,
            history_tokens,
            tool_tokens,
            dynamic_tokens,
            output_reserve_tokens,
            input_tokens: heuristic_input_tokens,
            limit_input_tokens,
            target_input_tokens,
        };

        if let Some(a) = anchor
            && history.len() >= a.history_len
            && a.model_hash == hash_model_identity(config)
            && a.tools_hash == hash_json(tools)
            && a.history_hash == hash_json(&history[..a.history_len])
            && a.dynamic_hash == hash_dynamic_context(dynamic)
        {
            let growth = budget
                .heuristic_input_tokens
                .saturating_sub(a.heuristic_input);
            // Newly appended content still uses an estimate: add +10% headroom for tokenizer variance.
            let increment = growth.saturating_add(growth.div_ceil(10));
            budget.input_tokens = a.prompt_tokens.saturating_add(increment);
            budget.estimate_source = EstimateSource::ProviderUsage;
            budget.usage_anchor_tokens = Some(a.prompt_tokens);
        }

        budget
    }
}

fn hash_json<T: Serialize + ?Sized>(value: &T) -> [u8; 32] {
    let bytes = serde_json::to_vec(value).unwrap_or_default();
    let digest = Sha256::digest(&bytes);
    let mut out = [0u8; 32];
    out.copy_from_slice(&digest);
    out
}

fn hash_model_identity(config: &ProviderConfig) -> [u8; 32] {
    #[derive(Serialize)]
    struct Key<'a> {
        provider_id: Option<ochi_protocol::ids::ProviderId>,
        model_id: Option<ochi_protocol::ids::ModelId>,
        base_url: &'a str,
        remote_model: &'a str,
        protocol: ProviderProtocol,
        effort: &'a str,
        effort_value: &'a Option<serde_json::Value>,
    }
    hash_json(&Key {
        provider_id: config.provider_id,
        model_id: config.model_id,
        base_url: config.normalized_base_url(),
        remote_model: &config.remote_model,
        protocol: config.protocol,
        effort: &config.effort,
        effort_value: &config.effort_value,
    })
}

fn hash_dynamic_context(dynamic: &[CanonicalTurn]) -> [u8; 32] {
    #[derive(Serialize)]
    enum Entry<'a> {
        Signature(&'a str),
        Turn(&'a CanonicalTurn),
    }
    let entries: Vec<Entry<'_>> = dynamic
        .iter()
        .map(|turn| match turn.context_signature.as_deref() {
            Some(sig) if !sig.is_empty() => Entry::Signature(sig),
            _ => Entry::Turn(turn),
        })
        .collect();
    hash_json(&entries)
}
