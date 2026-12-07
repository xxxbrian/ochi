//! OpenAI Chat Completions (`open_ai`) wire protocol adapter.
//!
//! Supports full streaming SSE with:
//! - Multi-channel reasoning extraction & same-frame deduplication via [`ChatReasoningTracker`].
//! - Out-of-order / sparse-index tool call assembly via [`ToolCallAssembler`].
//! - Truncation (`finish_reason == "length"`) and `content_filter` reported as
//!   terminal [`ModelError`]s without executing partial tool calls, while still
//!   draining trailing usage frames for up to 2 seconds.
//! - Automatic stripping of incompatible opaque reasoning payloads on cross-model replay.

use std::time::Duration;

use futures_util::StreamExt;
use ochi_protocol::domain::{ReasoningControlKind, TextPhase, TokenUsage};
use serde::Deserialize;
use serde_json::{Map, Value, json};

use crate::config::ProviderConfig;
use crate::error::{
    ModelError, ModelErrorClass, classify_provider_error, classify_transport_error,
};
use crate::ir::{
    CanonicalRole, CanonicalTurn, ContentPart, ModelOrigin, ReasoningOpaque, ToolDefinition,
    project_for_provider,
};
use crate::protocol::{
    EventSink, Failure, SseLineBuffer, StreamEvent, ToolCallAssembler, TurnRequest, TurnResponse,
    finish_turn_trace, post_json, public_text_phase, read_json, set_dotted_parameter,
};
use crate::reasoning::{ChatReasoningTracker, merge_reasoning_details, merge_reasoning_value};
use crate::trace::TraceRecorder;

/// Grace window to receive a trailing usage-only SSE chunk after `length`/`content_filter`.
const TRUNCATION_USAGE_GRACE: Duration = Duration::from_secs(2);

/// Streams one `/chat/completions` attempt.
pub(crate) async fn stream(
    client: &reqwest::Client,
    config: &ProviderConfig,
    req: &TurnRequest<'_>,
    events: &mut EventSink<'_>,
) -> Result<TurnResponse, Box<Failure>> {
    let origin = config.model_origin();
    let body = build_chat_request_body(config, &origin, req, true);
    let (response, mut trace) = post_json(
        client,
        config,
        &req.trace_ctx,
        "chat/completions",
        "text/event-stream",
        &body,
    )
    .await?;
    let outcome = consume_chat_sse(response, req, &origin, events, trace.as_mut()).await;
    finish_turn_trace(trace, &outcome);
    outcome
}

/// Runs one non-streaming `/chat/completions` attempt.
pub(crate) async fn complete(
    client: &reqwest::Client,
    config: &ProviderConfig,
    req: &TurnRequest<'_>,
) -> Result<TurnResponse, Box<Failure>> {
    let origin = config.model_origin();
    let body = build_chat_request_body(config, &origin, req, false);
    let (response, mut trace) = post_json(
        client,
        config,
        &req.trace_ctx,
        "chat/completions",
        "application/json",
        &body,
    )
    .await?;
    let outcome = match read_json(response, 2 << 20, trace.as_mut()).await {
        Ok(parsed) => parse_completion(parsed, trace.as_mut()),
        Err(error) => Err(error.into()),
    };
    finish_turn_trace(trace, &outcome);
    outcome
}

fn parse_completion(
    parsed: ChatCompletionResponse,
    trace: Option<&mut TraceRecorder>,
) -> Result<TurnResponse, Box<Failure>> {
    let usage = parsed.usage.as_ref().map(ChatUsageWire::to_token_usage);
    let fail = |error, usage| Err(Box::new(Failure { error, usage }));
    if let Some(upstream) = parsed.error {
        return fail(upstream.into_model_error(trace), usage);
    }

    let choice = parsed.choices.into_iter().next();
    let finish_reason = choice.as_ref().and_then(|c| c.finish_reason.clone());
    if let Some(t) = trace {
        t.record_terminal(finish_reason.as_deref(), None, false, false);
    }
    if let Some(class) = truncation_class(finish_reason.as_deref()) {
        return fail(ModelError::new(class), usage);
    }

    let content = choice.and_then(|c| c.message.content).unwrap_or_default();
    Ok(TurnResponse {
        turn: CanonicalTurn::text(CanonicalRole::Assistant, content),
        usage,
        finish_reason,
    })
}

/// The terminal error for a `finish_reason` that cut the response short.
fn truncation_class(finish_reason: Option<&str>) -> Option<ModelErrorClass> {
    match finish_reason {
        Some("length") => Some(ModelErrorClass::OutputLimit),
        Some("content_filter") => Some(ModelErrorClass::ContentFilter),
        _ => None,
    }
}

/// Builds the OpenAI Chat Completions JSON request body from canonical turns.
pub fn build_chat_request_body(
    config: &ProviderConfig,
    origin: &ModelOrigin,
    req: &TurnRequest<'_>,
    stream: bool,
) -> Value {
    let projected = project_for_provider(req.turns, origin, config.supports_vision);
    let messages: Vec<Value> = projected.iter().map(encode_chat_turn).collect();

    let mut body = Map::new();
    body.insert(
        "model".to_owned(),
        Value::String(config.remote_model.clone()),
    );
    body.insert("messages".to_owned(), Value::Array(messages));
    body.insert("stream".to_owned(), Value::Bool(stream));

    if stream {
        body.insert(
            "stream_options".to_owned(),
            json!({ "include_usage": true }),
        );
    }
    if !req.tools.is_empty() {
        let wire_tools: Vec<Value> = req.tools.iter().map(encode_chat_tool).collect();
        body.insert("tools".to_owned(), Value::Array(wire_tools));
    }
    // Ordinary turns pass `max_output_tokens == None` — never inject an artificial cap.
    if let Some(cap) = req.max_output_tokens
        && cap > 0
    {
        body.insert("max_tokens".to_owned(), Value::from(cap));
    }

    if !config.effort.is_empty()
        && !config.effort_parameter.is_empty()
        && let Some(ref val) = config.effort_value
    {
        set_dotted_parameter(&mut body, &config.effort_parameter, val.clone());
    }
    if config.reasoning_kind == ReasoningControlKind::Budget
        && config.reasoning_budget > 0
        && !config.effort_parameter.is_empty()
    {
        let budget_val = Value::from(config.reasoning_budget);
        let mapped = config.effort_mapping.get("budget").map_or_else(
            || budget_val.clone(),
            |tpl| substitute_budget_placeholder(tpl, config.reasoning_budget),
        );
        set_dotted_parameter(&mut body, &config.effort_parameter, mapped);
    }

    Value::Object(body)
}

fn substitute_budget_placeholder(template: &Value, budget: u32) -> Value {
    match template {
        Value::String(s) if s == "$budget" => Value::from(budget),
        Value::Array(items) => Value::Array(
            items
                .iter()
                .map(|item| substitute_budget_placeholder(item, budget))
                .collect(),
        ),
        Value::Object(map) => Value::Object(
            map.iter()
                .map(|(k, v)| (k.clone(), substitute_budget_placeholder(v, budget)))
                .collect(),
        ),
        other => other.clone(),
    }
}

fn encode_chat_tool(tool: &ToolDefinition) -> Value {
    json!({
        "type": "function",
        "function": {
            "name": tool.name,
            "description": tool.description,
            "parameters": tool.parameters,
        }
    })
}

fn encode_chat_turn(turn: &CanonicalTurn) -> Value {
    let mut obj = Map::new();
    let role = match turn.role {
        CanonicalRole::System => "system",
        CanonicalRole::User => "user",
        CanonicalRole::Assistant => "assistant",
        CanonicalRole::Tool => "tool",
    };
    obj.insert("role".to_owned(), Value::String(role.to_owned()));

    if !turn.parts.is_empty() {
        let has_image = turn.has_images();
        if has_image {
            let parts: Vec<Value> = turn
                .parts
                .iter()
                .map(|part| match part {
                    ContentPart::Text { text } => json!({ "type": "text", "text": text }),
                    ContentPart::ImageUrl { url, detail } => {
                        let mut img = Map::new();
                        img.insert("url".to_owned(), Value::String(url.clone()));
                        if let Some(d) = detail {
                            img.insert("detail".to_owned(), Value::String(d.clone()));
                        }
                        json!({ "type": "image_url", "image_url": Value::Object(img) })
                    }
                })
                .collect();
            obj.insert("content".to_owned(), Value::Array(parts));
        } else {
            obj.insert("content".to_owned(), Value::String(turn.joined_text()));
        }
    }

    if !turn.tool_calls.is_empty() {
        let calls: Vec<Value> = turn
            .tool_calls
            .iter()
            .map(|c| {
                json!({
                    "id": c.id,
                    "type": "function",
                    "function": {
                        "name": c.name,
                        "arguments": c.arguments,
                    }
                })
            })
            .collect();
        obj.insert("tool_calls".to_owned(), Value::Array(calls));
    }

    if let Some(ref call_id) = turn.tool_call_id {
        obj.insert("tool_call_id".to_owned(), Value::String(call_id.clone()));
    }

    // Only replay same-protocol opaque reasoning payloads (already filtered by `project_for_model`).
    if let Some(ReasoningOpaque::OpenAiChat {
        reasoning_content,
        reasoning_details,
        reasoning,
        reasoning_summary,
        ..
    }) = &turn.reasoning_opaque
    {
        if let Some(rc) = reasoning_content
            && !rc.is_empty()
        {
            obj.insert("reasoning_content".to_owned(), Value::String(rc.clone()));
        }
        if let Some(rd) = reasoning_details {
            obj.insert("reasoning_details".to_owned(), rd.clone());
        }
        if let Some(r) = reasoning {
            obj.insert("reasoning".to_owned(), r.clone());
        }
        if let Some(rs) = reasoning_summary {
            obj.insert("reasoning_summary".to_owned(), rs.clone());
        }
    }

    Value::Object(obj)
}

async fn consume_chat_sse(
    response: reqwest::Response,
    req: &TurnRequest<'_>,
    origin: &ModelOrigin,
    events: &mut EventSink<'_>,
    mut trace: Option<&mut TraceRecorder>,
) -> Result<TurnResponse, Box<Failure>> {
    let mut byte_stream = response.bytes_stream();
    let mut line_buf = SseLineBuffer::default();
    let mut state = ChatStream::new(req);

    loop {
        let next_chunk = if let Some(deadline) = state.grace_deadline {
            match tokio::time::timeout_at(deadline, byte_stream.next()).await {
                Ok(item) => item,
                Err(_) => break,
            }
        } else {
            byte_stream.next().await
        };

        let Some(chunk_res) = next_chunk else {
            if let Some(t) = trace.as_deref_mut() {
                t.record_eof();
            }
            break;
        };

        let chunk = match chunk_res {
            Ok(chunk) => chunk,
            Err(err) => {
                if let Some(t) = trace.as_deref_mut() {
                    t.record_read_error(&err.to_string());
                }
                // An already received terminal error outranks the read failure.
                if state.terminal_error.is_some() {
                    break;
                }
                return Err(state.fail(classify_transport_error(err)));
            }
        };

        if let Some(t) = trace.as_deref_mut() {
            t.record_chunk(&chunk);
        }

        for line in line_buf.push(&chunk) {
            match state.ingest_line(&line, events, trace.as_deref_mut()) {
                Ok(true) => break,
                Ok(false) => {}
                Err(error) => return Err(state.fail(error)),
            }
        }
    }

    // The last line may lack its newline, whether the stream ended or the grace period did.
    // A cut-off, unparsable tail is dropped; `into_response` judges whether the stream finished.
    if let Some(line) = line_buf.finish()
        && let Err(error) = state.ingest_line(&line, events, trace)
        && error.class != ModelErrorClass::InvalidStream
    {
        return Err(state.fail(error));
    }

    state.into_response(origin, events)
}

/// Assistant turn being assembled from `/chat/completions` stream frames.
struct ChatStream {
    text_source_id: String,
    text_phase: TextPhase,
    text: String,
    reasoning: ChatReasoningTracker,
    calls: ToolCallAssembler,
    reasoning_content: String,
    reasoning_details: Option<Value>,
    reasoning_alias: Option<Value>,
    summary_alias: Option<Value>,
    usage: Option<TokenUsage>,
    finished: bool,
    finish_reason: Option<String>,
    terminal_error: Option<ModelError>,
    grace_deadline: Option<tokio::time::Instant>,
}

impl ChatStream {
    fn new(req: &TurnRequest<'_>) -> Self {
        Self {
            text_source_id: format!("{}:text", req.round_id),
            text_phase: public_text_phase(None, !req.tools.is_empty()),
            text: String::new(),
            reasoning: ChatReasoningTracker::new(req.round_id),
            calls: ToolCallAssembler::default(),
            reasoning_content: String::new(),
            reasoning_details: None,
            reasoning_alias: None,
            summary_alias: None,
            usage: None,
            finished: false,
            finish_reason: None,
            terminal_error: None,
            grace_deadline: None,
        }
    }

    fn fail(self, error: ModelError) -> Box<Failure> {
        Box::new(Failure {
            error,
            usage: self.usage,
        })
    }

    /// Applies one SSE line; `true` ends the processing of the current chunk.
    fn ingest_line(
        &mut self,
        line: &str,
        events: &mut EventSink<'_>,
        mut trace: Option<&mut TraceRecorder>,
    ) -> Result<bool, ModelError> {
        let Some(data) = line.strip_prefix("data:").map(str::trim) else {
            return Ok(false);
        };
        if data.is_empty() {
            return Ok(false);
        }
        if data == "[DONE]" {
            if let Some(t) = trace {
                t.record_terminal(None, None, true, false);
            }
            self.finished = true;
            return Ok(true);
        }

        let part: ChatDeltaChunk = match serde_json::from_str(data) {
            Ok(part) => part,
            // While draining usage after truncation, garbage just ends the stream.
            Err(_) if self.terminal_error.is_some() => return Ok(true),
            Err(err) => {
                return Err(ModelError::new(ModelErrorClass::InvalidStream).with_source(err));
            }
        };

        if let Some(usage) = part.usage {
            self.usage = Some(usage.to_token_usage());
        }

        if let Some(upstream) = part.error {
            let error = upstream.into_model_error(trace);
            self.terminal_error.get_or_insert(error);
            return Ok(true);
        }

        if self.finished {
            return Ok(false);
        }
        let Some(choice) = part.choices.into_iter().next() else {
            return Ok(false);
        };

        let delta = choice.delta;
        let has_content = delta.content.as_deref().is_some_and(|s| !s.is_empty());
        let has_tools = !delta.tool_calls.is_empty();
        let has_any_token = has_content
            || has_tools
            || delta
                .reasoning_content
                .as_deref()
                .is_some_and(|s| !s.is_empty())
            || delta.reasoning_details.is_some()
            || delta.reasoning.is_some()
            || delta.reasoning_summary.is_some();

        if has_any_token && let Some(t) = trace.as_deref_mut() {
            t.record_first_token();
        }

        events.reasoning(self.reasoning.ingest_delta(
            delta.reasoning_content.as_deref(),
            delta.reasoning.as_ref(),
            delta.reasoning_summary.as_ref(),
            delta.reasoning_details.as_ref(),
        ));
        if has_content || has_tools {
            events.reasoning(self.reasoning.finish_all());
        }

        if let Some(content) = delta.content
            && !content.is_empty()
        {
            self.text.push_str(&content);
            events.send(StreamEvent::TextDelta {
                source_id: self.text_source_id.clone(),
                phase: self.text_phase,
                delta: content,
            });
        }

        if let Some(rc) = delta.reasoning_content {
            self.reasoning_content.push_str(&rc);
        }
        if let Some(rd) = delta.reasoning_details {
            self.reasoning_details =
                Some(merge_reasoning_details(self.reasoning_details.take(), rd));
        }
        if let Some(r) = delta.reasoning {
            self.reasoning_alias = Some(merge_reasoning_value(self.reasoning_alias.take(), r));
        }
        if let Some(rs) = delta.reasoning_summary {
            self.summary_alias = Some(merge_reasoning_value(self.summary_alias.take(), rs));
        }

        for call in delta.tool_calls {
            self.calls.push_delta(
                call.index,
                call.id.as_deref(),
                call.kind.as_deref(),
                call.function.as_ref().and_then(|f| f.name.as_deref()),
                call.function.as_ref().and_then(|f| f.arguments.as_deref()),
            )?;
        }

        if let Some(reason) = choice.finish_reason
            && !reason.is_empty()
        {
            if let Some(t) = trace {
                t.record_terminal(Some(&reason), None, false, false);
            }
            self.finished = true;
            if let Some(class) = truncation_class(Some(&reason)) {
                self.terminal_error = Some(ModelError::new(class));
                self.grace_deadline = Some(tokio::time::Instant::now() + TRUNCATION_USAGE_GRACE);
            }
            self.finish_reason = Some(reason);
        }

        Ok(false)
    }

    fn into_response(
        mut self,
        origin: &ModelOrigin,
        events: &mut EventSink<'_>,
    ) -> Result<TurnResponse, Box<Failure>> {
        if let Some(error) = self.terminal_error.take() {
            events.reasoning(self.reasoning.finish_all());
            return Err(self.fail(error));
        }
        if !self.finished {
            return Err(self.fail(ModelError::interrupted_stream(
                "chat stream ended without finish_reason or [DONE]",
            )));
        }
        events.reasoning(self.reasoning.finish_all());

        let tool_calls = match std::mem::take(&mut self.calls).finalize() {
            Ok(calls) => calls,
            Err(error) => return Err(self.fail(error)),
        };
        if self.finish_reason.as_deref() == Some("tool_calls") && tool_calls.is_empty() {
            return Err(self.fail(ModelError::tool_protocol("missing_calls", None)));
        }

        let has_opaque = !self.reasoning_content.is_empty()
            || self.reasoning_details.is_some()
            || self.reasoning_alias.is_some()
            || self.summary_alias.is_some();
        let mut turn = CanonicalTurn::text(CanonicalRole::Assistant, self.text);
        turn.tool_calls = tool_calls;
        turn.reasoning_opaque = has_opaque.then(|| ReasoningOpaque::OpenAiChat {
            origin: origin.clone(),
            reasoning_content: (!self.reasoning_content.is_empty())
                .then_some(self.reasoning_content),
            reasoning_details: self.reasoning_details,
            reasoning: self.reasoning_alias,
            reasoning_summary: self.summary_alias,
        });

        Ok(TurnResponse {
            turn,
            usage: self.usage,
            finish_reason: self.finish_reason,
        })
    }
}

#[derive(Deserialize)]
struct ChatDeltaChunk {
    #[serde(default)]
    choices: Vec<ChatDeltaChoice>,
    #[serde(default)]
    usage: Option<ChatUsageWire>,
    #[serde(default)]
    error: Option<ChatErrorWire>,
}

#[derive(Deserialize)]
struct ChatDeltaChoice {
    #[serde(default)]
    delta: ChatDeltaBody,
    #[serde(default)]
    finish_reason: Option<String>,
}

#[derive(Deserialize, Default)]
struct ChatDeltaBody {
    #[serde(default)]
    content: Option<String>,
    #[serde(default)]
    reasoning_content: Option<String>,
    #[serde(default)]
    reasoning_details: Option<Value>,
    #[serde(default)]
    reasoning: Option<Value>,
    #[serde(default)]
    reasoning_summary: Option<Value>,
    #[serde(default)]
    tool_calls: Vec<ChatToolCallDelta>,
}

#[derive(Deserialize)]
struct ChatToolCallDelta {
    #[serde(default)]
    index: Option<i64>,
    #[serde(default)]
    id: Option<String>,
    #[serde(default, rename = "type")]
    kind: Option<String>,
    #[serde(default)]
    function: Option<ChatFunctionDelta>,
}

#[derive(Deserialize)]
struct ChatFunctionDelta {
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    arguments: Option<String>,
}

#[derive(Deserialize)]
struct ChatCompletionResponse {
    #[serde(default)]
    choices: Vec<ChatCompletionChoice>,
    #[serde(default)]
    usage: Option<ChatUsageWire>,
    #[serde(default)]
    error: Option<ChatErrorWire>,
}

#[derive(Deserialize)]
struct ChatCompletionChoice {
    #[serde(default)]
    finish_reason: Option<String>,
    #[serde(default)]
    message: ChatCompletionMessage,
}

#[derive(Deserialize, Default)]
struct ChatCompletionMessage {
    #[serde(default)]
    content: Option<String>,
}

#[derive(Deserialize)]
struct ChatErrorWire {
    #[serde(default)]
    message: Option<String>,
    #[serde(default)]
    code: Option<String>,
    #[serde(default, rename = "type")]
    kind: Option<String>,
}

impl ChatErrorWire {
    fn into_model_error(self, trace: Option<&mut TraceRecorder>) -> ModelError {
        if let Some(t) = trace {
            t.record_upstream_error(
                self.code.as_deref(),
                self.kind.as_deref(),
                self.message.as_deref(),
            );
        }
        let code = format!(
            "{} {}",
            self.code.as_deref().unwrap_or(""),
            self.kind.as_deref().unwrap_or("")
        );
        classify_provider_error(0, &code, self.message.as_deref().unwrap_or(""), None)
    }
}

#[derive(Deserialize)]
pub(crate) struct ChatUsageWire {
    #[serde(default)]
    prompt_tokens: Option<u64>,
    #[serde(default)]
    completion_tokens: Option<u64>,
    #[serde(default)]
    total_tokens: Option<u64>,
    #[serde(default)]
    prompt_cache_hit_tokens: Option<u64>,
    #[serde(default)]
    prompt_tokens_details: Option<ChatPromptTokensDetails>,
    #[serde(default)]
    completion_tokens_details: Option<ChatCompletionTokensDetails>,
}

#[derive(Deserialize)]
struct ChatPromptTokensDetails {
    #[serde(default)]
    cached_tokens: Option<u64>,
}

#[derive(Deserialize)]
struct ChatCompletionTokensDetails {
    #[serde(default)]
    reasoning_tokens: Option<u64>,
}

impl ChatUsageWire {
    pub(crate) fn to_token_usage(&self) -> TokenUsage {
        let cached = self
            .prompt_tokens_details
            .as_ref()
            .and_then(|d| d.cached_tokens)
            .or(self.prompt_cache_hit_tokens);
        let reasoning = self
            .completion_tokens_details
            .as_ref()
            .and_then(|d| d.reasoning_tokens);
        TokenUsage {
            input_tokens: self.prompt_tokens,
            output_tokens: self.completion_tokens,
            total_tokens: self.total_tokens,
            cached_tokens: cached,
            reasoning_tokens: reasoning,
        }
    }
}
