//! Streaming event types, wire-protocol dispatch, and the HTTP exchange shared
//! by the adapters in [`crate::openai_chat`] and [`crate::openai_responses`].

use std::collections::BTreeMap;

use futures_util::StreamExt;
use ochi_protocol::domain::{ProviderProtocol, TextPhase, TokenUsage};
use serde_json::{Map, Value};
use tokio::sync::mpsc;

use crate::config::ProviderConfig;
use crate::error::{ModelError, ModelErrorClass, classify_http_error, classify_transport_error};
use crate::ir::{CanonicalTurn, ToolCallSpec, ToolDefinition};
use crate::reasoning::ReasoningUpdate;
use crate::trace::{TraceContext, TraceRecorder};
use crate::{openai_chat, openai_responses};

/// Streaming event delivered while a model turn is in flight.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum StreamEvent {
    /// Incremental visible text chunk belonging to `source_id`.
    TextDelta {
        source_id: String,
        phase: TextPhase,
        delta: String,
    },
    /// Phase promotion/demotion for an existing public text source (e.g. `Pending` -> `Commentary`).
    TextPhaseChanged { source_id: String, phase: TextPhase },
    /// Deduplicated visible reasoning or summary update.
    Reasoning(ReasoningUpdate),
}

/// Parameters for a single model turn request.
#[derive(Debug, Clone)]
pub struct TurnRequest<'a> {
    /// Round identifier prefixing emitted text and reasoning source IDs.
    pub round_id: &'a str,
    /// Full turn sequence to transmit (already projected/compacted).
    pub turns: &'a [CanonicalTurn],
    /// Tool definitions exposed on this turn.
    pub tools: &'a [ToolDefinition],
    /// Optional explicit output token cap.
    ///
    /// MUST remain `None` on ordinary chat turns (never artificially capped).
    /// Only auxiliary calls (compaction, titles, memory) set a bounded cap.
    pub max_output_tokens: Option<u32>,
    /// Trace metadata for this attempt.
    pub trace_ctx: TraceContext,
}

/// Completed model turn result.
#[derive(Debug, Clone)]
pub struct TurnResponse {
    /// Canonical assistant turn (including any protocol-specific `ReasoningOpaque`
    /// stamped with the current model origin).
    pub turn: CanonicalTurn,
    /// Provider-reported token usage for this turn (cumulative across retried attempts).
    pub usage: Option<TokenUsage>,
    /// Optional raw finish reason reported by the provider.
    pub finish_reason: Option<String>,
}

/// A failed attempt, keeping any usage the provider reported before failing.
#[derive(Debug)]
pub(crate) struct Failure {
    pub error: ModelError,
    pub usage: Option<TokenUsage>,
}

impl From<ModelError> for Box<Failure> {
    fn from(error: ModelError) -> Self {
        Self::new(Failure { error, usage: None })
    }
}

/// Event channel of one attempt, remembering whether anything reached the caller.
#[derive(Debug)]
pub(crate) struct EventSink<'a> {
    tx: Option<&'a mpsc::UnboundedSender<StreamEvent>>,
    emitted: bool,
}

impl<'a> EventSink<'a> {
    pub(crate) const fn new(tx: Option<&'a mpsc::UnboundedSender<StreamEvent>>) -> Self {
        Self { tx, emitted: false }
    }

    /// `true` once output was committed to the caller.
    pub(crate) const fn emitted(&self) -> bool {
        self.emitted
    }

    pub(crate) fn send(&mut self, event: StreamEvent) {
        if let Some(tx) = self.tx {
            self.emitted = true;
            // A dropped receiver only means the caller stopped listening.
            let _ = tx.send(event);
        }
    }

    pub(crate) fn reasoning(&mut self, updates: impl IntoIterator<Item = ReasoningUpdate>) {
        for update in updates {
            self.send(StreamEvent::Reasoning(update));
        }
    }
}

fn unsupported_protocol(protocol: ProviderProtocol) -> Box<Failure> {
    ModelError::new(ModelErrorClass::Configuration)
        .with_detail(format!("unsupported wire protocol: {protocol:?}"))
        .into()
}

/// Executes a single streaming turn attempt (no retry loop).
pub(crate) async fn stream_attempt(
    client: &reqwest::Client,
    config: &ProviderConfig,
    req: &TurnRequest<'_>,
    events: &mut EventSink<'_>,
) -> Result<TurnResponse, Box<Failure>> {
    match config.protocol {
        ProviderProtocol::OpenAi => openai_chat::stream(client, config, req, events).await,
        ProviderProtocol::OpenAiResponses => {
            openai_responses::stream(client, config, req, events).await
        }
        other @ (ProviderProtocol::Anthropic | ProviderProtocol::Gemini) => {
            Err(unsupported_protocol(other))
        }
    }
}

/// Executes a single non-streaming completion attempt.
pub(crate) async fn complete_attempt(
    client: &reqwest::Client,
    config: &ProviderConfig,
    req: &TurnRequest<'_>,
) -> Result<TurnResponse, Box<Failure>> {
    match config.protocol {
        ProviderProtocol::OpenAi => openai_chat::complete(client, config, req).await,
        ProviderProtocol::OpenAiResponses => openai_responses::complete(client, config, req).await,
        other @ (ProviderProtocol::Anthropic | ProviderProtocol::Gemini) => {
            Err(unsupported_protocol(other))
        }
    }
}

/// POSTs a JSON body to `{base_url}/{endpoint}`. A successful response comes with
/// its still-open trace; transport and non-2xx failures finish the trace here.
pub(crate) async fn post_json(
    client: &reqwest::Client,
    config: &ProviderConfig,
    trace_ctx: &TraceContext,
    endpoint: &str,
    accept: &'static str,
    body: &Value,
) -> Result<(reqwest::Response, Option<TraceRecorder>), ModelError> {
    let payload = serde_json::to_vec(body)
        .map_err(|err| ModelError::new(ModelErrorClass::Configuration).with_source(err))?;
    let url = format!("{}/{endpoint}", config.normalized_base_url());
    let headers = build_json_headers(config, accept)?;
    let mut trace = TraceRecorder::start(config, trace_ctx, "POST", &url, &headers, Some(&payload));
    let fail = |trace: Option<TraceRecorder>, error: ModelError| {
        if let Some(t) = trace {
            t.finish(None, Some(&error));
        }
        Err(error)
    };

    let response = match client
        .post(&url)
        .headers(headers)
        .body(payload)
        .send()
        .await
    {
        Ok(response) => response,
        Err(err) => return fail(trace, classify_transport_error(err)),
    };

    let status = response.status();
    if let Some(t) = trace.as_mut() {
        t.record_response_headers(
            status.as_u16(),
            response.headers(),
            response.content_length(),
        );
    }
    if status.is_success() {
        return Ok((response, trace));
    }

    let retry_after = response
        .headers()
        .get(http::header::RETRY_AFTER)
        .and_then(|v| v.to_str().ok())
        .map(ToOwned::to_owned);
    // The status already classifies the failure; a cut-off error body only loses detail.
    let (error_body, _) = read_bounded_body(response, 4096, trace.as_mut()).await;
    let error = classify_http_error(status.as_u16(), &error_body, retry_after.as_deref());
    fail(trace, error)
}

/// Reads at most `max_bytes` of the body, returning what arrived together with
/// the transport error that cut it short, if any.
pub(crate) async fn read_bounded_body(
    response: reqwest::Response,
    max_bytes: usize,
    mut trace: Option<&mut TraceRecorder>,
) -> (Vec<u8>, Option<reqwest::Error>) {
    let mut out = Vec::new();
    let mut stream = response.bytes_stream();
    while out.len() < max_bytes
        && let Some(chunk) = stream.next().await
    {
        let chunk = match chunk {
            Ok(chunk) => chunk,
            Err(err) => return (out, Some(err)),
        };
        if let Some(t) = trace.as_deref_mut() {
            t.record_chunk(&chunk);
        }
        let take = chunk.len().min(max_bytes - out.len());
        out.extend_from_slice(&chunk[..take]);
    }
    (out, None)
}

/// Reads and decodes a successful non-streaming JSON response.
pub(crate) async fn read_json<T: serde::de::DeserializeOwned>(
    response: reqwest::Response,
    max_bytes: usize,
    mut trace: Option<&mut TraceRecorder>,
) -> Result<T, ModelError> {
    let (body, error) = read_bounded_body(response, max_bytes, trace.as_deref_mut()).await;
    if let Some(err) = error {
        if let Some(t) = trace {
            t.record_read_error(&err.to_string());
        }
        return Err(classify_transport_error(err));
    }
    if let Some(t) = trace {
        t.record_eof();
    }
    serde_json::from_slice(&body)
        .map_err(|err| ModelError::new(ModelErrorClass::InvalidStream).with_source(err))
}

/// Finishes an attempt's trace with the outcome of reading its response.
pub(crate) fn finish_turn_trace(
    trace: Option<TraceRecorder>,
    outcome: &Result<TurnResponse, Box<Failure>>,
) {
    let Some(trace) = trace else {
        return;
    };
    match outcome {
        Ok(response) => trace.finish(response.usage.as_ref(), None),
        Err(failure) => trace.finish(failure.usage.as_ref(), Some(&failure.error)),
    }
}

/// Determines the initial public text phase for a streamed message chunk.
pub fn public_text_phase(wire_phase: Option<&str>, has_tools: bool) -> TextPhase {
    match wire_phase {
        Some("commentary") => TextPhase::Commentary,
        Some("final_answer") => TextPhase::Final,
        _ => {
            if has_tools {
                TextPhase::Pending
            } else {
                TextPhase::Final
            }
        }
    }
}

/// Sets a dotted path (e.g. `"reasoning.effort"`) inside a JSON object map.
pub fn set_dotted_parameter(root: &mut Map<String, Value>, path: &str, value: Value) {
    fn insert_recursive(map: &mut Map<String, Value>, segments: &[&str], value: Value) {
        match segments {
            [] => {}
            [last] => {
                map.insert((*last).to_owned(), value);
            }
            [first, rest @ ..] => {
                let entry = map
                    .entry((*first).to_owned())
                    .or_insert_with(|| Value::Object(Map::new()));
                if !entry.is_object() {
                    *entry = Value::Object(Map::new());
                }
                if let Value::Object(child) = entry {
                    insert_recursive(child, rest, value);
                }
            }
        }
    }
    let segments: Vec<&str> = path.split('.').filter(|s| !s.is_empty()).collect();
    insert_recursive(root, &segments, value);
}

/// Accumulates tool call deltas arriving out-of-order or with gaps in `index`.
#[derive(Debug, Default)]
pub struct ToolCallAssembler {
    calls: BTreeMap<usize, ToolCallSpec>,
    seen_ids: BTreeMap<String, usize>,
}

impl ToolCallAssembler {
    pub fn push_delta(
        &mut self,
        index: Option<i64>,
        id: Option<&str>,
        call_type: Option<&str>,
        name_delta: Option<&str>,
        args_delta: Option<&str>,
    ) -> Result<(), ModelError> {
        let Some(raw_idx) = index else {
            return Err(ModelError::tool_protocol("missing_index", None));
        };
        let Ok(idx) = usize::try_from(raw_idx) else {
            return Err(ModelError::tool_protocol("invalid_index", None));
        };
        if let Some(t) = call_type
            && !t.is_empty()
            && t != "function"
        {
            return Err(ModelError::tool_protocol("unsupported_type", Some(idx)));
        }

        let entry = self.calls.entry(idx).or_insert_with(|| ToolCallSpec {
            id: String::new(),
            name: String::new(),
            arguments: String::new(),
        });

        if let Some(call_id) = id
            && !call_id.is_empty()
        {
            if !entry.id.is_empty() && entry.id != call_id {
                return Err(ModelError::tool_protocol("conflicting_id", Some(idx)));
            }
            if let Some(&prev_idx) = self.seen_ids.get(call_id)
                && prev_idx != idx
            {
                return Err(ModelError::tool_protocol("duplicate_id", Some(idx)));
            }
            call_id.clone_into(&mut entry.id);
            self.seen_ids.insert(call_id.to_owned(), idx);
        }

        if let Some(name) = name_delta {
            entry.name.push_str(name);
        }
        if let Some(args) = args_delta {
            entry.arguments.push_str(args);
        }
        Ok(())
    }

    pub fn finalize(self) -> Result<Vec<ToolCallSpec>, ModelError> {
        let mut out = Vec::with_capacity(self.calls.len());
        let mut ids = std::collections::HashSet::with_capacity(self.calls.len());
        for (idx, call) in self.calls {
            validate_tool_call_identity(&call, Some(idx), &mut ids)?;
            out.push(call);
        }
        Ok(out)
    }
}

/// Validates that a tool call has a non-empty unique ID and non-empty function name.
pub fn validate_tool_call_identity<S: std::hash::BuildHasher>(
    call: &ToolCallSpec,
    index: Option<usize>,
    seen: &mut std::collections::HashSet<String, S>,
) -> Result<(), ModelError> {
    if call.id.trim().is_empty() {
        return Err(ModelError::tool_protocol("missing_id", index));
    }
    if !seen.insert(call.id.clone()) {
        return Err(ModelError::tool_protocol("duplicate_id", index));
    }
    if call.name.trim().is_empty() {
        return Err(ModelError::tool_protocol("missing_name", index));
    }
    Ok(())
}

/// Merges additive usage snapshots from retried attempts into `total`.
pub fn merge_usage(total: &mut Option<TokenUsage>, next: Option<&TokenUsage>) {
    fn add(dst: &mut Option<u64>, src: Option<u64>) {
        if let Some(v) = src {
            *dst = Some(dst.unwrap_or(0).saturating_add(v));
        }
    }
    let Some(u) = next else {
        return;
    };
    let dst = total.get_or_insert_with(TokenUsage::default);
    add(&mut dst.input_tokens, u.input_tokens);
    add(&mut dst.output_tokens, u.output_tokens);
    add(&mut dst.total_tokens, u.total_tokens);
    add(&mut dst.cached_tokens, u.cached_tokens);
    add(&mut dst.reasoning_tokens, u.reasoning_tokens);
}

/// Incremental UTF-8 SSE line decoder handling arbitrarily split TCP chunks and
/// both `\n` and `\r\n` line endings cleanly.
#[derive(Debug, Default)]
pub struct SseLineBuffer {
    buf: Vec<u8>,
}

impl SseLineBuffer {
    /// Pushes raw bytes and returns every complete line (without trailing `\r\n` or `\n`).
    pub fn push(&mut self, chunk: &[u8]) -> Vec<String> {
        self.buf.extend_from_slice(chunk);
        let mut lines = Vec::new();
        let mut start = 0usize;
        while let Some(rel) = self.buf[start..].iter().position(|&b| b == b'\n') {
            let end = start + rel;
            let slice = if end > start && self.buf[end - 1] == b'\r' {
                &self.buf[start..end - 1]
            } else {
                &self.buf[start..end]
            };
            lines.push(String::from_utf8_lossy(slice).into_owned());
            start = end + 1;
        }
        if start > 0 {
            self.buf.drain(..start);
        }
        lines
    }

    /// Flushes any trailing unterminated line at EOF.
    pub fn finish(&mut self) -> Option<String> {
        if self.buf.is_empty() {
            return None;
        }
        let mut slice = self.buf.as_slice();
        if slice.ends_with(b"\r") {
            slice = &slice[..slice.len() - 1];
        }
        let line = String::from_utf8_lossy(slice).into_owned();
        self.buf.clear();
        Some(line)
    }
}

/// Builds standard JSON request headers for a provider POST call.
pub fn build_json_headers(
    config: &ProviderConfig,
    accept: &'static str,
) -> Result<http::HeaderMap, ModelError> {
    let mut headers = http::HeaderMap::new();
    headers.insert(
        http::header::USER_AGENT,
        http::HeaderValue::from_static(crate::config::USER_AGENT),
    );
    headers.insert(
        http::header::CONTENT_TYPE,
        http::HeaderValue::from_static("application/json"),
    );
    headers.insert(http::header::ACCEPT, http::HeaderValue::from_static(accept));
    if !config.api_key.is_empty() {
        let bearer = format!("Bearer {}", config.api_key);
        let val = http::HeaderValue::from_str(&bearer)
            .map_err(|err| ModelError::new(ModelErrorClass::Configuration).with_source(err))?;
        headers.insert(http::header::AUTHORIZATION, val);
    }
    for (k, v) in &config.headers {
        let name = http::header::HeaderName::from_bytes(k.as_bytes())
            .map_err(|err| ModelError::new(ModelErrorClass::Configuration).with_source(err))?;
        let val = http::HeaderValue::from_str(v)
            .map_err(|err| ModelError::new(ModelErrorClass::Configuration).with_source(err))?;
        headers.insert(name, val);
    }
    Ok(headers)
}
