//! OpenAI Responses API (`open_ai_responses`) wire protocol adapter (`/responses`).
//!
//! Preserves encrypted reasoning items and message `phase` annotations inside
//! [`ReasoningOpaque::OpenAiResponses`] for same-model replay while stripping
//! them automatically on cross-model replay.

use std::collections::{BTreeMap, HashMap, HashSet};

use futures_util::StreamExt;
use ochi_protocol::domain::{ReasoningControlKind, ReasoningKind, TextPhase, TokenUsage};
use serde::Deserialize;
use serde_json::{Map, Value, json};

use crate::config::ProviderConfig;
use crate::error::{
    ModelError, ModelErrorClass, classify_provider_error, classify_transport_error,
};
use crate::ir::{
    CanonicalRole, CanonicalTurn, ContentPart, ModelOrigin, ReasoningOpaque, ToolCallSpec,
    ToolDefinition, project_for_provider,
};
use crate::protocol::{
    EventSink, Failure, SseLineBuffer, StreamEvent, TurnRequest, TurnResponse, finish_turn_trace,
    post_json, public_text_phase, read_json, set_dotted_parameter, validate_tool_call_identity,
};
use crate::reasoning::ResponsesReasoningTracker;
use crate::trace::TraceRecorder;

/// Streams one `/responses` attempt.
pub(crate) async fn stream(
    client: &reqwest::Client,
    config: &ProviderConfig,
    req: &TurnRequest<'_>,
    events: &mut EventSink<'_>,
) -> Result<TurnResponse, Box<Failure>> {
    let origin = config.model_origin();
    let body = build_responses_request_body(config, &origin, req, true);
    let (response, mut trace) = post_json(
        client,
        config,
        &req.trace_ctx,
        "responses",
        "text/event-stream",
        &body,
    )
    .await?;
    let outcome = consume_responses_sse(response, req, &origin, events, trace.as_mut()).await;
    finish_turn_trace(trace, &outcome);
    outcome
}

/// Runs one non-streaming `/responses` attempt.
pub(crate) async fn complete(
    client: &reqwest::Client,
    config: &ProviderConfig,
    req: &TurnRequest<'_>,
) -> Result<TurnResponse, Box<Failure>> {
    let origin = config.model_origin();
    let body = build_responses_request_body(config, &origin, req, false);
    let (response, mut trace) = post_json(
        client,
        config,
        &req.trace_ctx,
        "responses",
        "application/json",
        &body,
    )
    .await?;
    let outcome = match read_json(response, 2 << 20, trace.as_mut()).await {
        Ok(envelope) => parse_envelope(envelope, &origin, trace.as_mut()),
        Err(error) => Err(error.into()),
    };
    finish_turn_trace(trace, &outcome);
    outcome
}

fn parse_envelope(
    envelope: ResponsesEnvelope,
    origin: &ModelOrigin,
    trace: Option<&mut TraceRecorder>,
) -> Result<TurnResponse, Box<Failure>> {
    let usage = envelope.usage_dto();
    let finish_reason = envelope
        .incomplete_details
        .as_ref()
        .and_then(|d| d.reason.clone());
    if let Some(t) = trace {
        t.record_terminal(
            finish_reason.as_deref(),
            envelope.status.as_deref(),
            false,
            envelope.status.as_deref() == Some("completed"),
        );
    }
    match envelope.into_turn(origin) {
        Ok(turn) => Ok(TurnResponse {
            turn,
            usage,
            finish_reason,
        }),
        Err(error) => Err(Box::new(Failure { error, usage })),
    }
}

/// Builds an OpenAI Responses API JSON request body from canonical turns.
pub fn build_responses_request_body(
    config: &ProviderConfig,
    origin: &ModelOrigin,
    req: &TurnRequest<'_>,
    stream: bool,
) -> Value {
    let projected = project_for_provider(req.turns, origin, config.supports_vision);
    let mut input: Vec<Value> = Vec::new();

    for turn in &projected {
        if let Some(ReasoningOpaque::OpenAiResponses { output_items, .. }) = &turn.reasoning_opaque
            && !output_items.is_empty()
        {
            input.extend(output_items.iter().cloned());
            continue;
        }
        if turn.role == CanonicalRole::Tool {
            let call_id = turn.tool_call_id.as_deref().unwrap_or("");
            input.push(json!({
                "type": "function_call_output",
                "call_id": call_id,
                "output": turn.joined_text(),
            }));
            continue;
        }
        let content_items = encode_responses_content(&turn.parts);
        if !content_items.is_empty() {
            let role = match turn.role {
                CanonicalRole::System => "system",
                CanonicalRole::User | CanonicalRole::Tool => "user",
                CanonicalRole::Assistant => "assistant",
            };
            input.push(json!({
                "role": role,
                "content": content_items,
            }));
        }
        for call in &turn.tool_calls {
            input.push(json!({
                "type": "function_call",
                "call_id": call.id,
                "name": call.name,
                "arguments": call.arguments,
            }));
        }
    }

    let mut body = Map::new();
    body.insert(
        "model".to_owned(),
        Value::String(config.remote_model.clone()),
    );
    body.insert("input".to_owned(), Value::Array(input));
    body.insert("stream".to_owned(), Value::Bool(stream));
    body.insert("store".to_owned(), Value::Bool(false));
    body.insert("include".to_owned(), json!(["reasoning.encrypted_content"]));

    if !req.tools.is_empty() {
        let tools: Vec<Value> = req.tools.iter().map(encode_responses_tool).collect();
        body.insert("tools".to_owned(), Value::Array(tools));
    }

    // Ordinary turns pass `max_output_tokens == None` — never inject an artificial cap.
    if let Some(cap) = req.max_output_tokens
        && cap > 0
    {
        body.insert("max_output_tokens".to_owned(), Value::from(cap));
    }

    if !config.effort.is_empty()
        && !config.effort_parameter.is_empty()
        && let Some(ref val) = config.effort_value
    {
        let path = if config.effort_parameter == "reasoning_effort" {
            "reasoning.effort"
        } else {
            &config.effort_parameter
        };
        set_dotted_parameter(&mut body, path, val.clone());
    }

    if !matches!(
        config.reasoning_kind,
        ReasoningControlKind::None | ReasoningControlKind::Unknown
    ) {
        let reasoning = body
            .entry("reasoning".to_owned())
            .or_insert_with(|| Value::Object(Map::new()));
        if let Some(obj) = reasoning.as_object_mut() {
            obj.insert("summary".to_owned(), Value::String("auto".to_owned()));
        }
    }

    Value::Object(body)
}

fn encode_responses_tool(tool: &ToolDefinition) -> Value {
    json!({
        "type": "function",
        "name": tool.name,
        "description": tool.description,
        "parameters": tool.parameters,
        "strict": false,
    })
}

fn encode_responses_content(parts: &[ContentPart]) -> Vec<Value> {
    let mut out = Vec::new();
    for part in parts {
        match part {
            ContentPart::Text { text } => {
                if !text.is_empty() {
                    out.push(json!({ "type": "input_text", "text": text }));
                }
            }
            ContentPart::ImageUrl { url, .. } => {
                out.push(json!({ "type": "input_image", "image_url": url }));
            }
        }
    }
    out
}

#[derive(Debug, Default)]
struct PublicTextTracker {
    round_id: String,
    has_tools: bool,
    items: Vec<PublicTextItem>,
    by_index: HashMap<i64, usize>,
    by_id: HashMap<String, usize>,
    current: Option<usize>,
}

#[derive(Debug)]
struct PublicTextItem {
    source_id: String,
    wire_phase: Option<String>,
    emitted_phase: Option<TextPhase>,
    parts: BTreeMap<i64, String>,
}

impl PublicTextItem {
    fn joined_text(&self) -> String {
        let mut out = String::new();
        for text in self.parts.values() {
            out.push_str(text);
        }
        out
    }
}

impl PublicTextTracker {
    fn new(round_id: &str, has_tools: bool) -> Self {
        Self {
            round_id: round_id.to_owned(),
            has_tools,
            items: Vec::new(),
            by_index: HashMap::new(),
            by_id: HashMap::new(),
            current: None,
        }
    }

    fn resolve(&mut self, output_index: Option<i64>, id: Option<&str>) -> usize {
        let clean_id = id.filter(|s| !s.is_empty());
        let mut found = clean_id.and_then(|i| self.by_id.get(i).copied());
        if found.is_none()
            && let Some(idx) = output_index
        {
            found = self.by_index.get(&idx).copied();
        }
        if found.is_none() && output_index.is_none() && clean_id.is_none() {
            found = self.current.or_else(|| self.by_index.get(&-1).copied());
        }

        let item_idx = if let Some(idx) = found {
            idx
        } else {
            let key = if let Some(i) = clean_id {
                i.to_owned()
            } else if let Some(idx) = output_index {
                format!("output-{idx}")
            } else {
                format!("output-{}", self.items.len())
            };
            self.items.push(PublicTextItem {
                source_id: format!("{}:{key}", self.round_id),
                wire_phase: None,
                emitted_phase: None,
                parts: BTreeMap::new(),
            });
            self.items.len() - 1
        };

        if let Some(idx) = output_index {
            self.by_index.insert(idx, item_idx);
        } else if clean_id.is_none() && self.current.is_none() {
            self.by_index.insert(-1, item_idx);
        }
        if let Some(i) = clean_id {
            self.by_id.insert(i.to_owned(), item_idx);
        }
        item_idx
    }

    fn set_phase(&mut self, item_idx: usize, wire_phase: Option<&str>, events: &mut EventSink<'_>) {
        if let Some(p) = wire_phase.filter(|s| !s.is_empty()) {
            self.items[item_idx].wire_phase = Some(p.to_owned());
        }
        if self.items[item_idx].wire_phase.as_deref() == Some("commentary")
            && let Some(emitted) = self.items[item_idx].emitted_phase
            && emitted != TextPhase::Commentary
        {
            self.items[item_idx].emitted_phase = Some(TextPhase::Commentary);
            events.send(StreamEvent::TextPhaseChanged {
                source_id: self.items[item_idx].source_id.clone(),
                phase: TextPhase::Commentary,
            });
        }
    }

    fn emit_delta(
        &mut self,
        item_idx: usize,
        content_index: i64,
        delta: &str,
        events: &mut EventSink<'_>,
    ) {
        if delta.is_empty() {
            return;
        }
        let phase = if let Some(p) = self.items[item_idx].emitted_phase {
            p
        } else {
            let p = public_text_phase(self.items[item_idx].wire_phase.as_deref(), self.has_tools);
            self.items[item_idx].emitted_phase = Some(p);
            p
        };
        self.items[item_idx]
            .parts
            .entry(content_index)
            .or_default()
            .push_str(delta);
        events.send(StreamEvent::TextDelta {
            source_id: self.items[item_idx].source_id.clone(),
            phase,
            delta: delta.to_owned(),
        });
    }

    fn complete_output_message(
        &mut self,
        output_index: Option<i64>,
        output: &ResponseOutputItem,
        events: &mut EventSink<'_>,
    ) {
        let clean_id = output.id.as_deref().filter(|s| !s.is_empty());
        if let Some(idx) = output_index
            && !self.by_index.contains_key(&idx)
            && clean_id.is_none_or(|id| !self.by_id.contains_key(id))
            && let Some(&unindexed_idx) = self.by_index.get(&-1)
            && output
                .public_text()
                .starts_with(&self.items[unindexed_idx].joined_text())
        {
            self.by_index.remove(&-1);
            self.by_index.insert(idx, unindexed_idx);
        }

        let item_idx = self.resolve(output_index, output.id.as_deref());
        self.set_phase(item_idx, output.phase.as_deref(), events);

        for (i, content) in output.content.iter().enumerate() {
            let text = match content.kind.as_deref() {
                Some("output_text") => content.text.as_deref().unwrap_or(""),
                Some("refusal") => content.refusal.as_deref().unwrap_or(""),
                _ => continue,
            };
            let content_idx = i64::try_from(i).unwrap_or(0);
            let already_len = self.items[item_idx]
                .parts
                .get(&content_idx)
                .map_or(0, String::len);
            let matches_prefix = self.items[item_idx]
                .parts
                .get(&content_idx)
                .is_none_or(|prev| text.starts_with(prev));
            if matches_prefix && text.len() > already_len {
                self.emit_delta(item_idx, content_idx, &text[already_len..], events);
            }
        }
    }

    fn known_phase(&mut self, output_index: Option<i64>, id: Option<&str>) -> Option<String> {
        let idx = self.resolve(output_index, id);
        self.items[idx].wire_phase.clone()
    }
}

async fn consume_responses_sse(
    resp: reqwest::Response,
    req: &TurnRequest<'_>,
    origin: &ModelOrigin,
    events: &mut EventSink<'_>,
    mut trace: Option<&mut TraceRecorder>,
) -> Result<TurnResponse, Box<Failure>> {
    let mut byte_stream = resp.bytes_stream();
    let mut line_buf = SseLineBuffer::default();
    let mut reasoning_tracker = ResponsesReasoningTracker::new(req.round_id);
    let mut text_tracker = PublicTextTracker::new(req.round_id, !req.tools.is_empty());

    let mut done_items: HashMap<String, Value> = HashMap::new();
    let mut item_order: Vec<String> = Vec::new();
    let mut item_indexes: HashMap<String, i64> = HashMap::new();

    let mut result = ResponsesEnvelope::default();
    let mut usage: Option<TokenUsage> = None;
    let mut finished = false;
    let mut stream_err: Option<ModelError> = None;

    'outer: while let Some(chunk_res) = byte_stream.next().await {
        let chunk = match chunk_res {
            Ok(c) => c,
            Err(err) => {
                if let Some(t) = trace.as_deref_mut() {
                    t.record_read_error(&err.to_string());
                }
                return Err(Box::new(Failure {
                    error: classify_transport_error(err),
                    usage,
                }));
            }
        };

        if let Some(t) = trace.as_deref_mut() {
            t.record_chunk(&chunk);
        }

        for line in line_buf.push(&chunk) {
            let Some(raw_data) = line.strip_prefix("data:") else {
                continue;
            };
            let data = raw_data.trim();
            if data.is_empty() {
                continue;
            }
            if data == "[DONE]" {
                if let Some(t) = trace.as_deref_mut() {
                    t.record_terminal(None, None, true, false);
                }
                break 'outer;
            }

            let ev: ResponsesSseEvent = match serde_json::from_str(data) {
                Ok(e) => e,
                Err(err) => {
                    return Err(Box::new(Failure {
                        error: ModelError::new(ModelErrorClass::InvalidStream).with_source(err),
                        usage,
                    }));
                }
            };

            if let Some(resp_env) = &ev.response
                && let Some(u) = resp_env.usage_dto()
            {
                usage = Some(u);
            }

            let is_token = ev.delta.as_deref().is_some_and(|s| !s.is_empty())
                || ev.text.as_deref().is_some_and(|s| !s.is_empty())
                || ev
                    .part
                    .as_ref()
                    .and_then(|p| p.text.as_deref())
                    .is_some_and(|s| !s.is_empty())
                || (ev.kind == "response.output_item.added"
                    && ev
                        .item
                        .as_ref()
                        .and_then(|v| v.get("type").and_then(Value::as_str))
                        == Some("function_call"));

            if is_token && let Some(t) = trace.as_deref_mut() {
                t.record_first_token();
            }

            let out_idx = ev.output_index;
            let item_id = ev.item_id.as_deref();

            match ev.kind.as_str() {
                "response.reasoning_summary_text.delta" => {
                    if let Some(delta) = ev.delta.as_deref()
                        && let Some(upd) = reasoning_tracker.delta(
                            ReasoningKind::Summary,
                            out_idx,
                            item_id,
                            ev.summary_index.unwrap_or(0),
                            delta,
                        )
                    {
                        events.send(StreamEvent::Reasoning(upd));
                    }
                }
                "response.reasoning_text.delta" => {
                    if let Some(delta) = ev.delta.as_deref()
                        && let Some(upd) = reasoning_tracker.delta(
                            ReasoningKind::Reasoning,
                            out_idx,
                            item_id,
                            ev.content_index.unwrap_or(0),
                            delta,
                        )
                    {
                        events.send(StreamEvent::Reasoning(upd));
                    }
                }
                "response.reasoning_summary_text.done" => {
                    let updates = reasoning_tracker.snapshot(
                        ReasoningKind::Summary,
                        out_idx,
                        item_id,
                        ev.summary_index.unwrap_or(0),
                        ev.text.as_deref().unwrap_or(""),
                        true,
                    );
                    events.reasoning(updates);
                }
                "response.reasoning_text.done" => {
                    let updates = reasoning_tracker.snapshot(
                        ReasoningKind::Reasoning,
                        out_idx,
                        item_id,
                        ev.content_index.unwrap_or(0),
                        ev.text.as_deref().unwrap_or(""),
                        true,
                    );
                    events.reasoning(updates);
                }
                "response.reasoning_summary_part.added"
                | "response.reasoning_summary_part.done" => {
                    if let Some(part) = &ev.part
                        && part.kind.as_deref() == Some("summary_text")
                    {
                        let updates = reasoning_tracker.snapshot(
                            ReasoningKind::Summary,
                            out_idx,
                            item_id,
                            ev.summary_index.unwrap_or(0),
                            part.text.as_deref().unwrap_or(""),
                            ev.kind == "response.reasoning_summary_part.done",
                        );
                        events.reasoning(updates);
                    }
                }
                "response.content_part.added" | "response.content_part.done" => {
                    if let Some(part) = &ev.part
                        && part.kind.as_deref() == Some("reasoning_text")
                    {
                        let updates = reasoning_tracker.snapshot(
                            ReasoningKind::Reasoning,
                            out_idx,
                            item_id,
                            ev.content_index.unwrap_or(0),
                            part.text.as_deref().unwrap_or(""),
                            ev.kind == "response.content_part.done",
                        );
                        events.reasoning(updates);
                    }
                }
                "response.output_text.delta" | "response.refusal.delta" => {
                    if let Some(delta) = ev.delta.as_deref() {
                        let idx = text_tracker.resolve(out_idx, item_id);
                        text_tracker.emit_delta(idx, ev.content_index.unwrap_or(0), delta, events);
                    }
                }
                "response.output_item.added" => {
                    if let Some(raw_item) = &ev.item
                        && let Ok(parsed_item) =
                            serde_json::from_value::<ResponseOutputItem>(raw_item.clone())
                    {
                        match parsed_item.kind.as_deref() {
                            Some("message") => {
                                let idx = text_tracker.resolve(out_idx, parsed_item.id.as_deref());
                                text_tracker.current = Some(idx);
                                text_tracker.set_phase(idx, parsed_item.phase.as_deref(), events);
                            }
                            Some("reasoning") => {
                                let summaries = parsed_item.summary_texts();
                                let contents = parsed_item.reasoning_texts();
                                let updates = reasoning_tracker.apply_output_item(
                                    out_idx,
                                    parsed_item.id.as_deref(),
                                    &summaries,
                                    &contents,
                                    false,
                                );
                                events.reasoning(updates);
                            }
                            _ => {}
                        }
                    }
                }
                "response.output_item.done" => {
                    if let Some(raw_item) = ev.item
                        && let Ok(parsed_item) =
                            serde_json::from_value::<ResponseOutputItem>(raw_item.clone())
                    {
                        let key =
                            if let Some(id) = parsed_item.id.as_deref().filter(|s| !s.is_empty()) {
                                format!("id:{id}")
                            } else if let Some(idx) = out_idx {
                                format!("output:{idx}")
                            } else {
                                format!("output-unindexed-{}", item_order.len())
                            };
                        if !done_items.contains_key(&key) {
                            item_order.push(key.clone());
                        }
                        done_items.insert(key.clone(), raw_item);
                        item_indexes.insert(key, out_idx.unwrap_or(-1));

                        match parsed_item.kind.as_deref() {
                            Some("message") => {
                                text_tracker.complete_output_message(out_idx, &parsed_item, events);
                            }
                            Some("reasoning") => {
                                let summaries = parsed_item.summary_texts();
                                let contents = parsed_item.reasoning_texts();
                                let updates = reasoning_tracker.apply_output_item(
                                    out_idx,
                                    parsed_item.id.as_deref(),
                                    &summaries,
                                    &contents,
                                    true,
                                );
                                events.reasoning(updates);
                            }
                            _ => {}
                        }
                    }
                }
                "response.completed" | "response.failed" | "response.incomplete" => {
                    result = ev.response.unwrap_or_default();
                    if result.status.as_deref().unwrap_or("").is_empty() {
                        result.status = ev.kind.strip_prefix("response.").map(ToOwned::to_owned);
                    }
                    finished = true;
                    let reason = result
                        .incomplete_details
                        .as_ref()
                        .and_then(|d| d.reason.as_deref());
                    if let Some(t) = trace.as_deref_mut() {
                        t.record_terminal(
                            reason,
                            result.status.as_deref(),
                            false,
                            ev.kind == "response.completed",
                        );
                        if let Some(ref e) = result.error {
                            t.record_upstream_error(
                                e.code.as_deref(),
                                e.kind.as_deref(),
                                e.message.as_deref(),
                            );
                        }
                    }
                    // Terminal event carries usage; do not wait for EOF.
                    break 'outer;
                }
                "error" => {
                    if let Some(t) = trace.as_deref_mut() {
                        t.record_upstream_error(
                            ev.code.as_deref(),
                            ev.error_type.as_deref(),
                            ev.message.as_deref(),
                        );
                    }
                    let combined = format!(
                        "{} {}",
                        ev.code.as_deref().unwrap_or(""),
                        ev.error_type.as_deref().unwrap_or("")
                    );
                    stream_err = Some(classify_provider_error(
                        0,
                        &combined,
                        ev.message.as_deref().unwrap_or(""),
                        None,
                    ));
                    break 'outer;
                }
                _ => {}
            }
        }
    }

    if let Some(err) = stream_err {
        events.reasoning(reasoning_tracker.finish_all());
        return Err(Box::new(Failure { error: err, usage }));
    }

    if !finished {
        events.reasoning(reasoning_tracker.finish_all());
        return Err(Box::new(Failure {
            error: ModelError::interrupted_stream("responses stream ended before terminal event"),
            usage,
        }));
    }

    // Reconstruct output array from `response.output_item.done` if final envelope omitted it.
    let mut fallback_indexes: Vec<i64> = Vec::new();
    if result.output.is_empty() && !item_order.is_empty() {
        let all_indexed = item_order
            .iter()
            .all(|k| item_indexes.get(k).copied().unwrap_or(-1) >= 0);
        if all_indexed {
            item_order.sort_by_key(|k| item_indexes.get(k).copied().unwrap_or(-1));
        }
        for key in &item_order {
            if let Some(item) = done_items.remove(key) {
                result.output.push(item);
                fallback_indexes.push(item_indexes.get(key).copied().unwrap_or(-1));
            }
        }
    }

    // Ensure every output message/reasoning item had its final suffix flushed and
    // preserve phase annotations learned from `.added` events.
    for (pos, raw_item) in result.output.iter_mut().enumerate() {
        let idx = fallback_indexes
            .get(pos)
            .copied()
            .filter(|&i| i >= 0)
            .or_else(|| i64::try_from(pos).ok());
        if let Ok(parsed) = serde_json::from_value::<ResponseOutputItem>(raw_item.clone()) {
            match parsed.kind.as_deref() {
                Some("message") => {
                    text_tracker.complete_output_message(idx, &parsed, events);
                    if parsed.phase.as_deref().unwrap_or("").is_empty()
                        && let Some(known) = text_tracker.known_phase(idx, parsed.id.as_deref())
                        && let Some(obj) = raw_item.as_object_mut()
                    {
                        obj.insert("phase".to_owned(), Value::String(known));
                    }
                }
                Some("reasoning") => {
                    let summaries = parsed.summary_texts();
                    let contents = parsed.reasoning_texts();
                    let updates = reasoning_tracker.apply_output_item(
                        idx,
                        parsed.id.as_deref(),
                        &summaries,
                        &contents,
                        true,
                    );
                    events.reasoning(updates);
                }
                _ => {}
            }
        }
    }

    events.reasoning(reasoning_tracker.finish_all());

    let finish_reason = result
        .incomplete_details
        .as_ref()
        .and_then(|d| d.reason.clone());
    let turn = match result.into_turn(origin) {
        Ok(turn) => turn,
        Err(error) => return Err(Box::new(Failure { error, usage })),
    };

    Ok(TurnResponse {
        turn,
        usage,
        finish_reason,
    })
}

#[derive(Deserialize, Default)]
struct ResponsesEnvelope {
    #[serde(default)]
    status: Option<String>,
    #[serde(default)]
    output: Vec<Value>,
    #[serde(default)]
    error: Option<ResponsesErrorWire>,
    #[serde(default)]
    incomplete_details: Option<IncompleteDetailsWire>,
    #[serde(default)]
    usage: Option<ResponsesUsageWire>,
}

impl ResponsesEnvelope {
    fn usage_dto(&self) -> Option<TokenUsage> {
        let u = self.usage.as_ref()?;
        Some(TokenUsage {
            input_tokens: u.input_tokens,
            output_tokens: u.output_tokens,
            total_tokens: u.total_tokens,
            cached_tokens: u
                .input_tokens_details
                .as_ref()
                .and_then(|d| d.cached_tokens),
            reasoning_tokens: u
                .output_tokens_details
                .as_ref()
                .and_then(|d| d.reasoning_tokens),
        })
    }

    fn into_turn(self, origin: &ModelOrigin) -> Result<CanonicalTurn, ModelError> {
        if let Some(err) = self.error {
            let combined = format!(
                "{} {}",
                err.code.as_deref().unwrap_or(""),
                err.kind.as_deref().unwrap_or("")
            );
            return Err(classify_provider_error(
                0,
                &combined,
                err.message.as_deref().unwrap_or(""),
                None,
            ));
        }

        if matches!(self.status.as_deref(), Some("failed" | "incomplete")) {
            let reason = self
                .incomplete_details
                .as_ref()
                .and_then(|d| d.reason.as_deref())
                .or(self.status.as_deref())
                .unwrap_or("failed");
            let class = match reason {
                "max_output_tokens" => ModelErrorClass::OutputLimit,
                "content_filter" => ModelErrorClass::ContentFilter,
                _ => ModelErrorClass::Configuration,
            };
            return Err(ModelError::new(class).with_detail(reason.to_owned()));
        }

        let mut text = String::new();
        let mut calls = Vec::new();
        let mut seen_ids = HashSet::new();

        for (index, raw) in self.output.iter().enumerate() {
            let item: ResponseOutputItem = serde_json::from_value(raw.clone())
                .map_err(|err| ModelError::new(ModelErrorClass::InvalidStream).with_source(err))?;
            match item.kind.as_deref() {
                Some("message") => {
                    if item.phase.as_deref() == Some("commentary") {
                        continue;
                    }
                    text.push_str(&item.public_text());
                }
                Some("function_call") => {
                    let call = ToolCallSpec {
                        id: item.call_id.unwrap_or_default(),
                        name: item.name.unwrap_or_default(),
                        arguments: item.arguments.unwrap_or_default(),
                    };
                    validate_tool_call_identity(&call, Some(index), &mut seen_ids)?;
                    calls.push(call);
                }
                _ => {}
            }
        }

        let mut turn = CanonicalTurn::text(CanonicalRole::Assistant, text);
        turn.tool_calls = calls;
        if !self.output.is_empty() {
            turn.reasoning_opaque = Some(ReasoningOpaque::OpenAiResponses {
                origin: origin.clone(),
                output_items: self.output,
            });
        }
        Ok(turn)
    }
}

#[derive(Deserialize)]
struct ResponsesErrorWire {
    #[serde(default)]
    message: Option<String>,
    #[serde(default)]
    code: Option<String>,
    #[serde(default, rename = "type")]
    kind: Option<String>,
}

#[derive(Deserialize)]
struct IncompleteDetailsWire {
    #[serde(default)]
    reason: Option<String>,
}

#[derive(Deserialize)]
struct ResponsesUsageWire {
    #[serde(default)]
    input_tokens: Option<u64>,
    #[serde(default)]
    output_tokens: Option<u64>,
    #[serde(default)]
    total_tokens: Option<u64>,
    #[serde(default)]
    input_tokens_details: Option<ResponsesInputTokensDetails>,
    #[serde(default)]
    output_tokens_details: Option<ResponsesOutputTokensDetails>,
}

#[derive(Deserialize)]
struct ResponsesInputTokensDetails {
    #[serde(default)]
    cached_tokens: Option<u64>,
}

#[derive(Deserialize)]
struct ResponsesOutputTokensDetails {
    #[serde(default)]
    reasoning_tokens: Option<u64>,
}

#[derive(Deserialize)]
struct ResponsesSseEvent {
    #[serde(default, rename = "type")]
    kind: String,
    #[serde(default)]
    delta: Option<String>,
    #[serde(default)]
    text: Option<String>,
    #[serde(default)]
    output_index: Option<i64>,
    #[serde(default)]
    item_id: Option<String>,
    #[serde(default)]
    summary_index: Option<i64>,
    #[serde(default)]
    content_index: Option<i64>,
    #[serde(default)]
    part: Option<ResponsesPartWire>,
    #[serde(default)]
    item: Option<Value>,
    #[serde(default)]
    response: Option<ResponsesEnvelope>,
    #[serde(default)]
    message: Option<String>,
    #[serde(default)]
    code: Option<String>,
    #[serde(default)]
    error_type: Option<String>,
}

#[derive(Deserialize)]
struct ResponsesPartWire {
    #[serde(default, rename = "type")]
    kind: Option<String>,
    #[serde(default)]
    text: Option<String>,
}

#[derive(Deserialize, Default)]
struct ResponseOutputItem {
    #[serde(default)]
    id: Option<String>,
    #[serde(default, rename = "type")]
    kind: Option<String>,
    #[serde(default)]
    phase: Option<String>,
    #[serde(default)]
    call_id: Option<String>,
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    arguments: Option<String>,
    #[serde(default)]
    content: Vec<ResponseOutputContent>,
    #[serde(default)]
    summary: Vec<ResponseOutputSummary>,
}

impl ResponseOutputItem {
    fn public_text(&self) -> String {
        let mut out = String::new();
        for c in &self.content {
            match c.kind.as_deref() {
                Some("output_text") => {
                    if let Some(t) = &c.text {
                        out.push_str(t);
                    }
                }
                Some("refusal") => {
                    if let Some(r) = &c.refusal {
                        out.push_str(r);
                    }
                }
                _ => {}
            }
        }
        out
    }

    fn summary_texts(&self) -> Vec<&str> {
        self.summary
            .iter()
            .filter(|s| s.kind.as_deref() == Some("summary_text"))
            .filter_map(|s| s.text.as_deref())
            .collect()
    }

    fn reasoning_texts(&self) -> Vec<&str> {
        self.content
            .iter()
            .filter(|c| c.kind.as_deref() == Some("reasoning_text"))
            .filter_map(|c| c.text.as_deref())
            .collect()
    }
}

#[derive(Deserialize)]
struct ResponseOutputContent {
    #[serde(default, rename = "type")]
    kind: Option<String>,
    #[serde(default)]
    text: Option<String>,
    #[serde(default)]
    refusal: Option<String>,
}

#[derive(Deserialize)]
struct ResponseOutputSummary {
    #[serde(default, rename = "type")]
    kind: Option<String>,
    #[serde(default)]
    text: Option<String>,
}
