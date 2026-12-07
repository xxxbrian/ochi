//! Bounded auxiliary generation helpers (titles, memory assessment, compaction
//! summaries, connection health checks) and Embeddings API (`/embeddings`).
//!
//! Auxiliary calls always strip main-turn effort/thinking budgets via
//! [`ProviderConfig::for_auxiliary`] and enforce explicit bounded output caps.

use ochi_protocol::domain::{ReasoningControlKind, TokenUsage};
use serde::Deserialize;
use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;

use crate::budget::{effective_context_window, estimate_turn_tokens, validate_context_config};
use crate::client::{LlmClient, with_retry};
use crate::config::ProviderConfig;
use crate::error::{ModelError, ModelErrorClass};
use crate::ir::{CanonicalRole, CanonicalTurn};
use crate::openai_chat::ChatUsageWire;
use crate::protocol::{Failure, post_json, read_json};
use crate::trace::TraceContext;

/// Default bounded output cap for automatic thread title generation.
pub const DEFAULT_TITLE_MAX_TOKENS: u32 = 64;

/// Default bounded output cap for memory extraction/assessment prompts.
pub const DEFAULT_MEMORY_MAX_TOKENS: u32 = 1024;

/// Runs a bounded auxiliary completion using low/minimal reasoning settings.
pub async fn complete_auxiliary(
    config: &ProviderConfig,
    system: &str,
    user: &str,
    max_tokens: Option<u32>,
    trace_ctx: TraceContext,
    cancel: Option<&CancellationToken>,
) -> Result<String, ModelError> {
    let (text, _usage) =
        complete_auxiliary_with_usage(config, system, user, max_tokens, trace_ctx, cancel).await?;
    Ok(text)
}

/// Runs a bounded auxiliary completion and returns `(trimmed_text, usage)`.
pub async fn complete_auxiliary_with_usage(
    config: &ProviderConfig,
    system: &str,
    user: &str,
    max_tokens: Option<u32>,
    trace_ctx: TraceContext,
    cancel: Option<&CancellationToken>,
) -> Result<(String, Option<TokenUsage>), ModelError> {
    let aux_cfg = config.for_auxiliary();
    complete_bounded(&aux_cfg, system, user, max_tokens, trace_ctx, cancel).await
}

/// Generates a concise thread title (bounded to [`DEFAULT_TITLE_MAX_TOKENS`]).
pub async fn generate_title(
    config: &ProviderConfig,
    system_prompt: &str,
    conversation_excerpt: &str,
    cancel: Option<&CancellationToken>,
) -> Result<(String, Option<TokenUsage>), ModelError> {
    complete_auxiliary_with_usage(
        config,
        system_prompt,
        conversation_excerpt,
        Some(DEFAULT_TITLE_MAX_TOKENS),
        TraceContext::with_purpose("title"),
        cancel,
    )
    .await
}

/// Runs a bounded memory extraction or assessment pass (bounded to [`DEFAULT_MEMORY_MAX_TOKENS`]).
pub async fn assess_memory(
    config: &ProviderConfig,
    system_prompt: &str,
    payload: &str,
    max_tokens: Option<u32>,
    cancel: Option<&CancellationToken>,
) -> Result<(String, Option<TokenUsage>), ModelError> {
    complete_auxiliary_with_usage(
        config,
        system_prompt,
        payload,
        Some(max_tokens.unwrap_or(DEFAULT_MEMORY_MAX_TOKENS)),
        TraceContext::with_purpose("memory"),
        cancel,
    )
    .await
}

/// Executes a lightweight provider connection test using the exact configured
/// model parameters (without stripping effort).
pub async fn test_completion(
    config: &ProviderConfig,
    cancel: Option<&CancellationToken>,
) -> Result<(), ModelError> {
    complete_bounded(
        config,
        "Return exactly OK. This is a connection check.",
        "OK",
        None,
        TraceContext::with_purpose("test_connection"),
        cancel,
    )
    .await?;
    Ok(())
}

async fn complete_bounded(
    config: &ProviderConfig,
    system: &str,
    user: &str,
    max_tokens: Option<u32>,
    trace_ctx: TraceContext,
    cancel: Option<&CancellationToken>,
) -> Result<(String, Option<TokenUsage>), ModelError> {
    validate_context_config(config)?;
    let turns = vec![
        CanonicalTurn::text(CanonicalRole::System, system),
        CanonicalTurn::text(CanonicalRole::User, user),
    ];

    let mut available = effective_context_window(config).saturating_sub(256);
    for turn in &turns {
        available = available.saturating_sub(estimate_turn_tokens(turn, config.protocol));
    }
    if available == 0 {
        return Err(ModelError::new(ModelErrorClass::Configuration)
            .with_detail("auxiliary prompt exceeds model context window"));
    }

    let capped = max_tokens.map(|requested| {
        let mut cap = (requested as usize).min(available);
        if config.output_token_limit > 0 {
            cap = cap.min(config.output_token_limit as usize);
        }
        u32::try_from(cap).unwrap_or(u32::MAX)
    });

    if config.reasoning_kind == ReasoningControlKind::Budget
        && config.reasoning_budget > 0
        && let Some(cap) = capped
        && cap > 0
        && cap <= config.reasoning_budget
    {
        return Err(ModelError::new(ModelErrorClass::Configuration)
            .with_detail("auxiliary output cap must exceed reasoning budget"));
    }

    let client = LlmClient::new(config.clone())?;
    let resp = client
        .complete_once_with_retry(&turns, capped, trace_ctx, cancel)
        .await?;
    let text = resp.turn.joined_text();
    let trimmed = text.trim().to_owned();
    if trimmed.is_empty() {
        return Err(ModelError::new(ModelErrorClass::InvalidStream)
            .with_detail("auxiliary model returned no content"));
    }
    Ok((trimmed, resp.usage))
}

/// Calls the OpenAI-compatible Embeddings API (`/embeddings`) with bounded retries.
pub async fn embed_texts(
    config: &ProviderConfig,
    texts: &[String],
    mut trace_ctx: TraceContext,
    cancel: Option<&CancellationToken>,
) -> Result<(Vec<Vec<f32>>, Option<TokenUsage>), ModelError> {
    if texts.is_empty() {
        return Ok((Vec::new(), None));
    }
    config.validate_credentials()?;
    if trace_ctx.purpose.is_empty() {
        "embedding".clone_into(&mut trace_ctx.purpose);
    }

    let http = config.build_http_client()?;
    let body = json!({
        "model": config.remote_model,
        "input": texts,
        "encoding_format": "float",
    });

    let (embedded, _) = with_retry(config, cancel, |attempt| {
        let mut attempt_ctx = trace_ctx.clone();
        attempt_ctx.attempt = attempt;
        let (http, body) = (&http, &body);
        async move { embed_once(http, config, &attempt_ctx, body, texts.len()).await }
    })
    .await?;
    Ok(embedded)
}

async fn embed_once(
    http: &reqwest::Client,
    config: &ProviderConfig,
    trace_ctx: &TraceContext,
    body: &Value,
    expected: usize,
) -> Result<(Vec<Vec<f32>>, Option<TokenUsage>), Box<Failure>> {
    let (response, mut trace) = post_json(
        http,
        config,
        trace_ctx,
        "embeddings",
        "application/json",
        body,
    )
    .await?;
    let parsed = read_json::<EmbeddingsResponse>(response, 16 << 20, trace.as_mut()).await;
    let (vectors, usage) = match parsed {
        Ok(parsed) => (
            ordered_vectors(parsed.data, expected),
            parsed.usage.as_ref().map(ChatUsageWire::to_token_usage),
        ),
        Err(error) => (Err(error), None),
    };
    if let Some(t) = trace {
        t.finish(usage.as_ref(), vectors.as_ref().err());
    }
    match vectors {
        Ok(vectors) => Ok((vectors, usage)),
        Err(error) => Err(Box::new(Failure { error, usage })),
    }
}

/// Places the returned vectors by index, requiring exactly one per input.
fn ordered_vectors(
    items: Vec<EmbeddingItem>,
    expected: usize,
) -> Result<Vec<Vec<f32>>, ModelError> {
    let invalid =
        |detail: &str| ModelError::new(ModelErrorClass::InvalidStream).with_detail(detail);
    if items.len() != expected {
        return Err(invalid("embedding model returned incomplete vectors"));
    }
    let mut vectors = vec![Vec::new(); expected];
    for item in items {
        match vectors.get_mut(item.index) {
            Some(slot) if slot.is_empty() && !item.embedding.is_empty() => *slot = item.embedding,
            _ => return Err(invalid("embedding model returned invalid vector indices")),
        }
    }
    Ok(vectors)
}

#[derive(Deserialize)]
struct EmbeddingsResponse {
    #[serde(default)]
    usage: Option<ChatUsageWire>,
    #[serde(default)]
    data: Vec<EmbeddingItem>,
}

#[derive(Deserialize)]
struct EmbeddingItem {
    index: usize,
    embedding: Vec<f32>,
}
