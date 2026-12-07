//! OpenAI Responses API: `commentary` vs `final_answer` phases, reasoning
//! summary snapshot/delta reconciliation, function calls, usage and terminal
//! failure classification.

mod common;

use common::{
    MockResponse, MockServer, TestResult, assistant, basic_turns, responses_config, run_stream,
    tool_def, user,
};
use ochi_llm::openai_responses::build_responses_request_body;
use ochi_llm::{
    LlmClient, ModelErrorClass, ReasoningOpaque, ReasoningUpdate, StreamEvent, ToolCallSpec,
    TraceContext, TurnRequest,
};
use ochi_protocol::domain::{ReasoningControlKind, ReasoningKind, TextPhase, TokenUsage};
use serde_json::{Value, json};

/// Builds `{"type": kind, ...rest}`.
fn ev(kind: &str, rest: Value) -> Value {
    let mut obj = match rest {
        Value::Object(map) => map,
        _ => serde_json::Map::new(),
    };
    obj.insert("type".to_owned(), Value::String(kind.to_owned()));
    Value::Object(obj)
}

fn completed(output: &Value) -> Value {
    ev(
        "response.completed",
        json!({"response": {"status": "completed", "output": output}}),
    )
}

fn message_item(id: &str, phase: Option<&str>, text: &str) -> Value {
    let mut item = json!({
        "type": "message", "id": id, "role": "assistant",
        "content": [{"type": "output_text", "text": text}]
    });
    if let (Some(phase), Some(obj)) = (phase, item.as_object_mut()) {
        obj.insert("phase".to_owned(), json!(phase));
    }
    item
}

fn text_delta(source: &str, phase: TextPhase, delta: &str) -> StreamEvent {
    StreamEvent::TextDelta {
        source_id: source.to_owned(),
        phase,
        delta: delta.to_owned(),
    }
}

fn phase_changed(source: &str, phase: TextPhase) -> StreamEvent {
    StreamEvent::TextPhaseChanged {
        source_id: source.to_owned(),
        phase,
    }
}

fn reasoning(id: &str, kind: ReasoningKind, text: &str, done: bool) -> StreamEvent {
    StreamEvent::Reasoning(ReasoningUpdate {
        id: id.to_owned(),
        kind,
        text: text.to_owned(),
        done,
    })
}

#[tokio::test]
async fn commentary_and_final_answer_keep_separate_identities_and_replay_items() -> TestResult {
    let output = json!([
        {"type": "message", "id": "comment-1", "provider_field": "retained",
         "content": [{"type": "output_text", "text": "Inspecting the input."}]},
        {"type": "message", "id": "answer-1",
         "content": [{"type": "output_text", "text": "Answer!"}]}
    ]);
    let server = MockServer::always(MockResponse::sse_without_done(&[
        ev(
            "response.output_item.added",
            json!({"output_index": 0, "item": {"type": "message", "id": "comment-1", "phase": "commentary"}}),
        ),
        ev(
            "response.output_text.delta",
            json!({"output_index": 0, "item_id": "comment-1", "content_index": 0, "delta": "Inspecting "}),
        ),
        ev(
            "response.output_item.done",
            json!({"output_index": 0, "item": message_item("comment-1", None, "Inspecting the input.")}),
        ),
        ev(
            "response.output_item.added",
            json!({"output_index": 1, "item": {"type": "message", "id": "answer-1", "phase": "final_answer"}}),
        ),
        ev(
            "response.output_text.delta",
            json!({"output_index": 1, "item_id": "answer-1", "content_index": 0, "delta": "Answer"}),
        ),
        completed(&output),
    ]))
    .await?;

    let run = run_stream(responses_config(&server.base_url()), &basic_turns(), &[]).await?;
    let resp = run.ok()?;

    assert_eq!(
        run.events,
        vec![
            text_delta("round-1:comment-1", TextPhase::Commentary, "Inspecting "),
            text_delta("round-1:comment-1", TextPhase::Commentary, "the input."),
            text_delta("round-1:answer-1", TextPhase::Final, "Answer"),
            text_delta("round-1:answer-1", TextPhase::Final, "!"),
        ]
    );
    // Commentary is never part of the canonical final text.
    assert_eq!(resp.turn.joined_text(), "Answer!");

    // The canonical replay keeps provider fields and the phases learned from `.added`.
    let Some(ReasoningOpaque::OpenAiResponses { output_items, .. }) = &resp.turn.reasoning_opaque
    else {
        return Err("expected Responses output items".into());
    };
    assert_eq!(output_items.len(), 2);
    assert_eq!(output_items[0]["phase"], "commentary");
    assert_eq!(output_items[0]["provider_field"], "retained");
    assert_eq!(output_items[1]["phase"], "final_answer");
    Ok(())
}

#[tokio::test]
async fn late_phase_resolves_the_existing_public_item_without_duplicating_text() -> TestResult {
    for with_tools in [false, true] {
        for phase in ["commentary", "final_answer"] {
            let server = MockServer::always(MockResponse::sse_without_done(&[
                ev(
                    "response.output_text.delta",
                    json!({"output_index": 2, "content_index": 0, "delta": "First "}),
                ),
                ev(
                    "response.output_item.done",
                    json!({"output_index": 2, "item": message_item("public-1", Some(phase), "First last")}),
                ),
                ev("response.completed", json!({"response": {"status": "completed"}})),
            ]))
            .await?;
            let tools = if with_tools {
                vec![tool_def("files_read")]
            } else {
                Vec::new()
            };
            let initial = if with_tools {
                TextPhase::Pending
            } else {
                TextPhase::Final
            };

            let run =
                run_stream(responses_config(&server.base_url()), &basic_turns(), &tools).await?;
            let resp = run.ok()?;
            let source = "round-1:output-2";
            if phase == "commentary" {
                assert_eq!(
                    run.events,
                    vec![
                        text_delta(source, initial, "First "),
                        phase_changed(source, TextPhase::Commentary),
                        text_delta(source, TextPhase::Commentary, "last"),
                    ],
                    "tools={with_tools}"
                );
                assert_eq!(
                    resp.turn.joined_text(),
                    "",
                    "commentary never leaks into final"
                );
            } else {
                // A late `final_answer` does not retroactively rewrite the live phase.
                assert_eq!(
                    run.events,
                    vec![
                        text_delta(source, initial, "First "),
                        text_delta(source, initial, "last"),
                    ],
                    "tools={with_tools}"
                );
                assert_eq!(resp.turn.joined_text(), "First last");
            }
        }
    }
    Ok(())
}

#[tokio::test]
async fn incomplete_unclassified_text_stays_pending_and_reports_output_limit() -> TestResult {
    let server = MockServer::always(MockResponse::sse_without_done(&[
        ev("response.output_text.delta", json!({"delta": "Partial "})),
        ev(
            "response.incomplete",
            json!({"response": {
                "status": "incomplete",
                "incomplete_details": {"reason": "max_output_tokens"},
                "output": [{"type": "message", "content": [{"type": "output_text", "text": "Partial text"}]}]
            }}),
        ),
    ]))
    .await?;
    let config = responses_config(&server.base_url());
    let run = run_stream(config.clone(), &basic_turns(), &[tool_def("files_read")]).await?;

    assert_eq!(run.err()?.class, ModelErrorClass::OutputLimit);
    // The streamed prefix and the reconciled suffix survive, never promoted to final.
    assert_eq!(run.text(), "Partial text");
    for event in &run.events {
        assert!(
            matches!(
                event,
                StreamEvent::TextDelta {
                    phase: TextPhase::Pending,
                    ..
                }
            ),
            "unclassified incomplete text must stay pending: {event:?}"
        );
    }
    assert_eq!(server.request_count(), 1);
    Ok(())
}

#[tokio::test]
async fn item_ids_separate_unindexed_deltas() -> TestResult {
    let output = json!([
        message_item("comment-1", Some("commentary"), "Inspecting"),
        message_item("answer-1", Some("final_answer"), "Answer")
    ]);
    let server = MockServer::always(MockResponse::sse_without_done(&[
        ev(
            "response.output_text.delta",
            json!({"item_id": "comment-1", "delta": "Inspecting"}),
        ),
        ev(
            "response.output_text.delta",
            json!({"item_id": "answer-1", "delta": "Answer"}),
        ),
        completed(&output),
    ]))
    .await?;
    let config = responses_config(&server.base_url());
    let run = run_stream(config.clone(), &basic_turns(), &[tool_def("files_read")]).await?;
    let resp = run.ok()?;

    assert_eq!(
        run.events,
        vec![
            text_delta("round-1:comment-1", TextPhase::Pending, "Inspecting"),
            text_delta("round-1:answer-1", TextPhase::Pending, "Answer"),
            phase_changed("round-1:comment-1", TextPhase::Commentary),
        ]
    );
    assert_eq!(resp.turn.joined_text(), "Answer");
    Ok(())
}

#[tokio::test]
async fn refusal_text_is_public_output() -> TestResult {
    let output = json!([{"type": "message", "id": "m1",
        "content": [{"type": "refusal", "refusal": "I can't help with that."}]}]);
    let server = MockServer::always(MockResponse::sse_without_done(&[
        ev(
            "response.refusal.delta",
            json!({"output_index": 0, "item_id": "m1", "content_index": 0, "delta": "I can't "}),
        ),
        completed(&output),
    ]))
    .await?;
    let run = run_stream(responses_config(&server.base_url()), &basic_turns(), &[]).await?;
    assert_eq!(run.ok()?.turn.joined_text(), "I can't help with that.");
    assert_eq!(run.text(), "I can't help with that.");
    Ok(())
}

// ── Reasoning ───────────────────────────────────────────────────────────────

#[tokio::test]
async fn reasoning_summary_deltas_reconcile_with_done_snapshots() -> TestResult {
    let reasoning_item = json!({
        "type": "reasoning", "id": "rs-1", "encrypted_content": "enc-blob",
        "summary": [{"type": "summary_text", "text": "Thinking hard"}]
    });
    let output = json!([
        reasoning_item.clone(),
        message_item("m1", Some("final_answer"), "Done.")
    ]);
    let server = MockServer::always(MockResponse::sse_without_done(&[
        ev(
            "response.output_item.added",
            json!({"output_index": 0, "item": {"type": "reasoning", "id": "rs-1", "summary": []}}),
        ),
        ev(
            "response.reasoning_summary_text.delta",
            json!({"output_index": 0, "item_id": "rs-1", "summary_index": 0, "delta": "Think"}),
        ),
        ev(
            "response.reasoning_summary_text.delta",
            json!({"output_index": 0, "item_id": "rs-1", "summary_index": 0, "delta": "ing"}),
        ),
        // The snapshot carries the full text: only the unseen suffix is emitted.
        ev(
            "response.reasoning_summary_text.done",
            json!({"output_index": 0, "item_id": "rs-1", "summary_index": 0, "text": "Thinking hard"}),
        ),
        // The completed item re-announces everything: nothing may be duplicated.
        ev(
            "response.output_item.done",
            json!({"output_index": 0, "item": reasoning_item}),
        ),
        ev(
            "response.output_text.delta",
            json!({"output_index": 1, "item_id": "m1", "delta": "Done."}),
        ),
        completed(&output),
    ]))
    .await?;

    let run = run_stream(responses_config(&server.base_url()), &basic_turns(), &[]).await?;
    let resp = run.ok()?;

    let key = "round-1:summary-item-rs-1-0";
    assert_eq!(
        run.events,
        vec![
            reasoning(key, ReasoningKind::Summary, "Think", false),
            reasoning(key, ReasoningKind::Summary, "ing", false),
            reasoning(key, ReasoningKind::Summary, " hard", false),
            reasoning(key, ReasoningKind::Summary, "", true),
            text_delta("round-1:m1", TextPhase::Final, "Done."),
        ]
    );
    assert_eq!(resp.turn.joined_text(), "Done.");
    // Encrypted reasoning stays opaque but is retained for same-model replay.
    let Some(ReasoningOpaque::OpenAiResponses { output_items, .. }) = &resp.turn.reasoning_opaque
    else {
        return Err("expected Responses output items".into());
    };
    assert_eq!(output_items[0]["encrypted_content"], "enc-blob");
    Ok(())
}

#[tokio::test]
async fn summary_parts_and_full_reasoning_text_finish_independently() -> TestResult {
    let server = MockServer::always(MockResponse::sse_without_done(&[
        ev(
            "response.output_item.added",
            json!({"output_index": 0, "item": {"type": "reasoning", "id": "rs-1"}}),
        ),
        ev(
            "response.reasoning_summary_text.delta",
            json!({"output_index": 0, "item_id": "rs-1", "summary_index": 0, "delta": "A"}),
        ),
        ev(
            "response.reasoning_summary_text.delta",
            json!({"output_index": 0, "item_id": "rs-1", "summary_index": 1, "delta": "B"}),
        ),
        ev(
            "response.reasoning_text.delta",
            json!({"output_index": 0, "item_id": "rs-1", "content_index": 0, "delta": "raw "}),
        ),
        ev(
            "response.reasoning_summary_text.done",
            json!({"output_index": 0, "item_id": "rs-1", "summary_index": 0, "text": "A"}),
        ),
        ev(
            "response.reasoning_summary_text.delta",
            json!({"output_index": 0, "item_id": "rs-1", "summary_index": 1, "delta": "C"}),
        ),
        ev(
            "response.reasoning_summary_text.done",
            json!({"output_index": 0, "item_id": "rs-1", "summary_index": 1, "text": "BC"}),
        ),
        completed(&json!([])),
    ]))
    .await?;
    let run = run_stream(responses_config(&server.base_url()), &basic_turns(), &[]).await?;
    run.ok()?;

    let s0 = "round-1:summary-item-rs-1-0";
    let s1 = "round-1:summary-item-rs-1-1";
    let r0 = "round-1:reasoning-item-rs-1-0";
    assert_eq!(
        run.events,
        vec![
            reasoning(s0, ReasoningKind::Summary, "A", false),
            reasoning(s1, ReasoningKind::Summary, "B", false),
            reasoning(r0, ReasoningKind::Reasoning, "raw ", false),
            // Part 0 finishes while part 1 and the raw text keep streaming.
            reasoning(s0, ReasoningKind::Summary, "", true),
            reasoning(s1, ReasoningKind::Summary, "C", false),
            reasoning(s1, ReasoningKind::Summary, "", true),
            // The never-closed raw reasoning is closed when the stream ends.
            reasoning(r0, ReasoningKind::Reasoning, "", true),
        ]
    );
    Ok(())
}

// ── Tool calls, usage, output reconstruction ────────────────────────────────

fn function_call(id: &str, call_id: &str, name: &str, arguments: &str) -> Value {
    json!({"type": "function_call", "id": id, "call_id": call_id, "name": name, "arguments": arguments})
}

#[tokio::test]
async fn function_calls_become_ordered_tool_calls_and_usage_is_parsed() -> TestResult {
    let output = json!([
        function_call("fc-1", "call-1", "read", "{\"p\":1}"),
        function_call("fc-2", "call-2", "write", "{}")
    ]);
    let server = MockServer::always(MockResponse::sse_without_done(&[
        ev(
            "response.output_item.added",
            json!({"output_index": 0, "item": function_call("fc-1", "call-1", "read", "")}),
        ),
        ev(
            "response.output_item.done",
            json!({"output_index": 0, "item": function_call("fc-1", "call-1", "read", "{\"p\":1}")}),
        ),
        ev(
            "response.output_item.done",
            json!({"output_index": 1, "item": function_call("fc-2", "call-2", "write", "{}")}),
        ),
        ev(
            "response.completed",
            json!({"response": {"status": "completed", "output": output,
                "usage": {"input_tokens": 50, "output_tokens": 9, "total_tokens": 59,
                    "input_tokens_details": {"cached_tokens": 30},
                    "output_tokens_details": {"reasoning_tokens": 4}}}}),
        ),
    ]))
    .await?;

    let run = run_stream(
        responses_config(&server.base_url()),
        &basic_turns(),
        &[tool_def("read"), tool_def("write")],
    )
    .await?;
    let resp = run.ok()?;
    assert_eq!(
        resp.turn.tool_calls,
        vec![
            ToolCallSpec {
                id: "call-1".to_owned(),
                name: "read".to_owned(),
                arguments: "{\"p\":1}".to_owned()
            },
            ToolCallSpec {
                id: "call-2".to_owned(),
                name: "write".to_owned(),
                arguments: "{}".to_owned()
            },
        ]
    );
    assert_eq!(
        resp.usage,
        Some(TokenUsage {
            input_tokens: Some(50),
            output_tokens: Some(9),
            total_tokens: Some(59),
            cached_tokens: Some(30),
            reasoning_tokens: Some(4),
        })
    );
    assert!(run.events.is_empty(), "tool calls carry no public text");
    Ok(())
}

#[tokio::test]
async fn output_is_reconstructed_in_index_order_when_the_envelope_omits_it() -> TestResult {
    let server = MockServer::always(MockResponse::sse_without_done(&[
        ev(
            "response.output_item.done",
            json!({"output_index": 1, "item": function_call("fc-b", "call-b", "write", "{}")}),
        ),
        ev(
            "response.output_item.done",
            json!({"output_index": 0, "item": function_call("fc-a", "call-a", "read", "{}")}),
        ),
        ev(
            "response.completed",
            json!({"response": {"status": "completed"}}),
        ),
    ]))
    .await?;
    let run = run_stream(responses_config(&server.base_url()), &basic_turns(), &[]).await?;
    let ids: Vec<&str> = run
        .ok()?
        .turn
        .tool_calls
        .iter()
        .map(|c| c.id.as_str())
        .collect();
    assert_eq!(ids, ["call-a", "call-b"]);
    Ok(())
}

#[tokio::test]
async fn invalid_function_call_identities_are_tool_protocol_errors() -> TestResult {
    let cases = [
        (
            "duplicate",
            json!([
                function_call("a", "same", "read", "{}"),
                function_call("b", "same", "read", "{}")
            ]),
            "duplicate_id",
        ),
        (
            "missing call id",
            json!([{"type": "function_call", "id": "a", "name": "read", "arguments": "{}"}]),
            "missing_id",
        ),
        (
            "missing name",
            json!([{"type": "function_call", "id": "a", "call_id": "c", "arguments": "{}"}]),
            "missing_name",
        ),
    ];
    for (label, output, code) in cases {
        let server =
            MockServer::always(MockResponse::sse_without_done(&[completed(&output)])).await?;
        let config = responses_config(&server.base_url());
        let run = run_stream(config.clone(), &basic_turns(), &[tool_def("read")]).await?;
        let err = run.err()?;
        assert_eq!(err.class, ModelErrorClass::ToolProtocol, "{label}");
        assert_eq!(err.code.as_deref(), Some(code), "{label}");
    }
    Ok(())
}

// ── Terminal failures & truncated streams ───────────────────────────────────

#[tokio::test]
async fn terminal_and_error_events_are_classified() -> TestResult {
    let cases: Vec<(&str, Value, ModelErrorClass, bool)> = vec![
        (
            "failed billing",
            ev(
                "response.failed",
                json!({"response": {"status": "failed",
                    "error": {"code": "insufficient_quota", "message": "billing"}}}),
            ),
            ModelErrorClass::Billing,
            false,
        ),
        (
            "failed unavailable, status omitted",
            ev(
                "response.failed",
                json!({"response": {"error": {"code": "server_error", "message": "down"}}}),
            ),
            ModelErrorClass::Unavailable,
            true,
        ),
        (
            "incomplete content filter",
            ev(
                "response.incomplete",
                json!({"response": {"status": "incomplete",
                    "incomplete_details": {"reason": "content_filter"}}}),
            ),
            ModelErrorClass::ContentFilter,
            false,
        ),
        (
            "incomplete output limit, status omitted",
            ev(
                "response.incomplete",
                json!({"response": {"incomplete_details": {"reason": "max_output_tokens"}}}),
            ),
            ModelErrorClass::OutputLimit,
            false,
        ),
        (
            "failed without detail",
            ev("response.failed", json!({"response": {"status": "failed"}})),
            ModelErrorClass::Configuration,
            false,
        ),
        (
            "error event rate limit",
            ev(
                "error",
                json!({"code": "rate_limit_exceeded", "message": "slow down"}),
            ),
            ModelErrorClass::RateLimit,
            true,
        ),
        (
            "error event context",
            ev(
                "error",
                json!({"code": "context_length_exceeded", "message": "too long"}),
            ),
            ModelErrorClass::Context,
            false,
        ),
    ];

    for (label, terminal, class, retryable) in cases {
        let server = MockServer::always(MockResponse::sse_without_done(&[terminal])).await?;
        let config = responses_config(&server.base_url());
        let run = run_stream(config.clone(), &basic_turns(), &[]).await?;
        let err = run.err()?;
        assert_eq!(err.class, class, "{label}");
        assert_eq!(err.retryable, retryable, "{label}");
    }
    Ok(())
}

#[tokio::test]
async fn failed_terminal_event_keeps_known_usage_in_the_trace() -> TestResult {
    let server = MockServer::always(MockResponse::sse_without_done(&[
        ev(
            "response.output_text.delta",
            json!({"output_index": 0, "item_id": "m1", "delta": "partial"}),
        ),
        ev(
            "response.failed",
            json!({"response": {"status": "failed",
                "error": {"code": "insufficient_quota", "message": "billing"},
                "usage": {"input_tokens": 3, "output_tokens": 1, "total_tokens": 4}}}),
        ),
    ]))
    .await?;
    let (sink, mut traces) = ochi_llm::TraceSink::channel(2, true);
    let mut config = responses_config(&server.base_url());
    config.trace_sink = Some(sink);

    let run = run_stream(config, &basic_turns(), &[]).await?;
    assert_eq!(run.err()?.class, ModelErrorClass::Billing);
    assert_eq!(run.text(), "partial");
    // Output was committed, so the failure is final: exactly one request.
    assert_eq!(server.request_count(), 1);
    let trace = traces.try_recv()?;
    assert_eq!(trace.usage.and_then(|u| u.total_tokens), Some(4));
    assert_eq!(trace.upstream_error.as_deref(), Some("billing"));
    Ok(())
}

#[tokio::test]
async fn stream_ending_before_a_terminal_event_is_interrupted_not_success() -> TestResult {
    for body in [
        // EOF with no terminal event at all.
        common::sse_body(&[ev(
            "response.output_text.delta",
            json!({"output_index": 0, "item_id": "m1", "delta": "par"}),
        )]),
        // `[DONE]` is not a substitute for `response.completed`.
        "data: [DONE]\n\n".to_owned(),
    ] {
        let server = MockServer::always(MockResponse::sse_raw(body)).await?;
        let config = responses_config(&server.base_url());
        let run = run_stream(config.clone(), &basic_turns(), &[]).await?;
        let err = run.err()?;
        assert_eq!(err.class, ModelErrorClass::Stream);
        assert!(err.retryable);
    }
    Ok(())
}

#[tokio::test]
async fn invalid_json_event_is_an_invalid_stream() -> TestResult {
    let server = MockServer::always(MockResponse::sse_raw("data: {nope\n\n")).await?;
    let config = responses_config(&server.base_url());
    let run = run_stream(config.clone(), &basic_turns(), &[]).await?;
    assert_eq!(run.err()?.class, ModelErrorClass::InvalidStream);
    Ok(())
}

// ── Request construction ────────────────────────────────────────────────────

#[tokio::test]
async fn request_targets_responses_endpoint_and_never_caps_ordinary_output() -> TestResult {
    let server = MockServer::always(MockResponse::sse_without_done(&[completed(&json!([
        message_item("m1", None, "ok")
    ]))]))
    .await?;
    let mut config = responses_config(&server.base_url());
    config.output_token_limit = 8192;
    run_stream(config, &basic_turns(), &[tool_def("read")])
        .await?
        .ok()?;

    let req = &server.requests()[0];
    assert_eq!(req.path, "/responses");
    assert_eq!(
        req.header("authorization"),
        Some("Bearer sk-test-key-123456")
    );
    assert_eq!(req.header("accept"), Some("text/event-stream"));
    let body = req.json()?;
    assert_eq!(body["stream"], true);
    assert_eq!(body["store"], false);
    assert_eq!(body["include"], json!(["reasoning.encrypted_content"]));
    assert_eq!(body["tools"][0]["type"], "function");
    assert_eq!(body["tools"][0]["strict"], false);
    assert!(body.get("max_output_tokens").is_none());
    assert!(body.get("max_tokens").is_none());
    Ok(())
}

fn body_for(config: &ochi_llm::ProviderConfig, cap: Option<u32>) -> Value {
    let turns = vec![
        common::system("be brief"),
        user("hi"),
        assistant("calling"),
        ochi_llm::CanonicalTurn::tool_result("call-1", "output"),
    ];
    let req = TurnRequest {
        round_id: "r",
        turns: &turns,
        tools: &[],
        max_output_tokens: cap,
        trace_ctx: TraceContext::default(),
    };
    build_responses_request_body(config, &config.model_origin(), &req, false)
}

#[test]
fn request_body_encodes_roles_tool_results_effort_and_caps() {
    let mut config = responses_config("http://unused");
    config.reasoning_kind = ReasoningControlKind::Effort;
    config.effort = "high".to_owned();
    config.effort_parameter = "reasoning_effort".to_owned();
    config.effort_value = Some(json!("high"));

    let body = body_for(&config, None);
    assert_eq!(body["stream"], false);
    assert_eq!(
        body["reasoning"],
        json!({"effort": "high", "summary": "auto"})
    );
    assert!(body.get("max_output_tokens").is_none());

    let input = body["input"].as_array().cloned().unwrap_or_default();
    assert_eq!(input[0]["role"], "system");
    assert_eq!(
        input[0]["content"][0],
        json!({"type": "input_text", "text": "be brief"})
    );
    assert_eq!(input[1]["role"], "user");
    assert_eq!(input[2]["role"], "assistant");
    assert_eq!(
        input[3],
        json!({"type": "function_call_output", "call_id": "call-1", "output": "output"})
    );

    // Only bounded auxiliary calls pass an explicit cap; zero means "no cap".
    assert_eq!(body_for(&config, Some(256))["max_output_tokens"], 256);
    assert!(
        body_for(&config, Some(0))
            .get("max_output_tokens")
            .is_none()
    );

    // Models without reasoning controls get no reasoning block at all.
    config.reasoning_kind = ReasoningControlKind::None;
    config.effort.clear();
    assert!(body_for(&config, None).get("reasoning").is_none());
}

#[tokio::test]
async fn non_streaming_completion_skips_commentary_and_reports_truncation() -> TestResult {
    let ok = json!({
        "status": "completed",
        "output": [
            message_item("c", Some("commentary"), "thinking out loud"),
            message_item("a", Some("final_answer"), "Hello")
        ],
        "usage": {"input_tokens": 4, "output_tokens": 2, "total_tokens": 6}
    });
    let server = MockServer::always(MockResponse::json(200, &ok)).await?;
    let client = LlmClient::new(responses_config(&server.base_url()))?;
    let resp = client
        .complete_once_with_retry(&basic_turns(), Some(32), TraceContext::default(), None)
        .await?;
    assert_eq!(resp.turn.joined_text(), "Hello");
    assert_eq!(resp.usage.and_then(|u| u.total_tokens), Some(6));
    let body = server.requests()[0].json()?;
    assert_eq!(body["max_output_tokens"], 32);
    assert_eq!(body["stream"], false);

    let truncated = MockServer::always(MockResponse::json(
        200,
        &json!({"status": "incomplete", "incomplete_details": {"reason": "max_output_tokens"},
            "output": []}),
    ))
    .await?;
    let client = LlmClient::new(responses_config(&truncated.base_url()))?;
    let err = client
        .complete_once_with_retry(&basic_turns(), None, TraceContext::default(), None)
        .await
        .err()
        .ok_or("expected truncation error")?;
    assert_eq!(err.class, ModelErrorClass::OutputLimit);
    assert_eq!(truncated.request_count(), 1);
    Ok(())
}
