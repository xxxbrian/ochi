//! High-level retrying LLM client combining the wire protocols, calibration
//! anchor, and bounded retry/backoff policy.

use ochi_protocol::domain::TokenUsage;
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

use crate::budget::{ContextBudget, ContextUsageAnchor, validate_context_config};
use crate::config::ProviderConfig;
use crate::error::{Diagnostic, ModelError, retry_delay};
use crate::ir::{CanonicalTurn, ToolDefinition};
use crate::protocol::{
    EventSink, Failure, StreamEvent, TurnRequest, TurnResponse, complete_attempt, merge_usage,
    stream_attempt,
};
use crate::trace::TraceContext;

/// High-level LLM client for a configured provider & model.
#[derive(Debug, Clone)]
pub struct LlmClient {
    config: ProviderConfig,
    http: reqwest::Client,
    usage_anchor: Option<ContextUsageAnchor>,
}

impl LlmClient {
    /// Creates a new [`LlmClient`] after validating credentials and building its HTTP client.
    pub fn new(config: ProviderConfig) -> Result<Self, ModelError> {
        config.validate_credentials()?;
        let http = config.build_http_client()?;
        Ok(Self {
            config,
            http,
            usage_anchor: None,
        })
    }

    /// Creates an [`LlmClient`] sharing an existing `reqwest::Client` connection pool.
    pub fn with_http_client(
        config: ProviderConfig,
        http: reqwest::Client,
    ) -> Result<Self, ModelError> {
        config.validate_credentials()?;
        Ok(Self {
            config,
            http,
            usage_anchor: None,
        })
    }

    /// Borrows the underlying [`ProviderConfig`].
    pub const fn config(&self) -> &ProviderConfig {
        &self.config
    }

    /// Borrows the shared HTTP client.
    pub const fn http_client(&self) -> &reqwest::Client {
        &self.http
    }

    /// Borrows the latest run-local context usage calibration anchor, if recorded.
    pub const fn usage_anchor(&self) -> Option<&ContextUsageAnchor> {
        self.usage_anchor.as_ref()
    }

    /// Evaluates the current [`ContextBudget`] using the run-local calibration anchor.
    pub fn evaluate_budget(
        &self,
        history: &[CanonicalTurn],
        dynamic: &[CanonicalTurn],
        tools: &[ToolDefinition],
    ) -> ContextBudget {
        ContextUsageAnchor::evaluate_budget(
            self.usage_anchor.as_ref(),
            &self.config,
            history,
            dynamic,
            tools,
        )
    }

    /// Records a run-local calibration anchor from an actual provider response.
    pub fn record_usage_anchor(
        &mut self,
        history: &[CanonicalTurn],
        dynamic: &[CanonicalTurn],
        tools: &[ToolDefinition],
        usage: &TokenUsage,
    ) {
        if let Some(anchor) =
            ContextUsageAnchor::record(&self.config, history, dynamic, tools, usage)
        {
            self.usage_anchor = Some(anchor);
        }
    }

    /// Streams a model turn with automatic retry on uncommitted transient errors.
    ///
    /// Guarantees:
    /// - Ordinary turns never inject an artificial `max_tokens` cap.
    /// - Once any [`StreamEvent`] has been emitted to `events`, `committed` is
    ///   marked `true` and the attempt is NEVER auto-replayed.
    /// - Cancellation aborts the in-flight request or backoff immediately.
    pub async fn stream_turn(
        &self,
        round_id: &str,
        turns: &[CanonicalTurn],
        tools: &[ToolDefinition],
        base_trace_ctx: TraceContext,
        events: Option<mpsc::UnboundedSender<StreamEvent>>,
        cancel: Option<&CancellationToken>,
    ) -> Result<TurnResponse, ModelError> {
        validate_context_config(&self.config)?;
        let events = events.as_ref();
        let (response, failed_usage) = with_retry(&self.config, cancel, |attempt| {
            let mut trace_ctx = attempt_context(&base_trace_ctx, attempt, "chat");
            trace_ctx.round = Some(round_id.to_owned());
            let req = TurnRequest {
                round_id,
                turns,
                tools,
                max_output_tokens: None,
                trace_ctx,
            };
            async move {
                let mut sink = EventSink::new(events);
                stream_attempt(&self.http, &self.config, &req, &mut sink)
                    .await
                    .map_err(|mut failure| {
                        // A partially delivered stream must never be replayed.
                        failure.error.committed |= sink.emitted();
                        failure
                    })
            }
        })
        .await?;
        Ok(with_total_usage(response, failed_usage))
    }

    /// Executes a non-streaming completion with bounded retries (used by
    /// auxiliary helpers such as compaction, titles, and memory assessment).
    pub async fn complete_once_with_retry(
        &self,
        turns: &[CanonicalTurn],
        max_output_tokens: Option<u32>,
        base_trace_ctx: TraceContext,
        cancel: Option<&CancellationToken>,
    ) -> Result<TurnResponse, ModelError> {
        validate_context_config(&self.config)?;
        let (response, failed_usage) = with_retry(&self.config, cancel, |attempt| {
            let req = TurnRequest {
                round_id: "aux",
                turns,
                tools: &[],
                max_output_tokens,
                trace_ctx: attempt_context(&base_trace_ctx, attempt, "auxiliary"),
            };
            async move { complete_attempt(&self.http, &self.config, &req).await }
        })
        .await?;
        Ok(with_total_usage(response, failed_usage))
    }
}

fn attempt_context(base: &TraceContext, attempt: u32, default_purpose: &str) -> TraceContext {
    let mut ctx = base.clone();
    ctx.attempt = attempt;
    if ctx.purpose.is_empty() {
        default_purpose.clone_into(&mut ctx.purpose);
    }
    ctx
}

/// Adds the usage billed by earlier, replayed attempts to the successful response.
fn with_total_usage(mut response: TurnResponse, mut total: Option<TokenUsage>) -> TurnResponse {
    merge_usage(&mut total, response.usage.as_ref());
    response.usage = total;
    response
}

/// Runs `attempt` (numbered from 1) until it succeeds or [`retry_delay`] gives
/// up, returning its value and the usage reported by the failed attempts.
pub(crate) async fn with_retry<T, F>(
    config: &ProviderConfig,
    cancel: Option<&CancellationToken>,
    mut attempt: impl FnMut(u32) -> F,
) -> Result<(T, Option<TokenUsage>), ModelError>
where
    F: Future<Output = Result<T, Box<Failure>>>,
{
    let cancelled = || cancel.is_some_and(CancellationToken::is_cancelled);
    let mut failed_usage = None;
    let mut number = 1;
    loop {
        // Cancellation drops an in-flight attempt, which aborts its HTTP request.
        let result = match cancel {
            Some(token) => token
                .run_until_cancelled(attempt(number))
                .await
                .ok_or_else(|| ModelError::interrupted_stream("cancelled during attempt"))?,
            None => attempt(number).await,
        };
        let failure = match result {
            Ok(value) => return Ok((value, failed_usage)),
            Err(failure) => failure,
        };
        merge_usage(&mut failed_usage, failure.usage.as_ref());
        let error = failure.error;
        if cancelled() {
            return Err(error);
        }
        let delay = retry_delay(&error, number);
        let kind = if delay.is_some() {
            "request_retry"
        } else {
            "request_failed"
        };
        config.emit_diagnostic(Diagnostic::from_model_error(kind, number, &error));
        let Some(delay) = delay else {
            return Err(error);
        };
        wait_with_cancel(delay, cancel).await?;
        number += 1;
    }
}

async fn wait_with_cancel(
    delay: std::time::Duration,
    cancel: Option<&CancellationToken>,
) -> Result<(), ModelError> {
    if let Some(token) = cancel {
        tokio::select! {
            () = token.cancelled() => Err(ModelError::interrupted_stream("cancelled during retry backoff")),
            () = tokio::time::sleep(delay) => Ok(()),
        }
    } else {
        tokio::time::sleep(delay).await;
        Ok(())
    }
}
