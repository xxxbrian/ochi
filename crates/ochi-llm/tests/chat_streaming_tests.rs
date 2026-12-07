//! OpenAI Chat Completions streaming: text, sparse multi-index tool calls,
//! trailing usage, truncation (`length` / `content_filter`) and protocol errors.
//!
//! Every test talks to a loopback mock provider; nothing leaves the machine.

mod common;

use std::fmt::Write as _;
use std::time::{Duration, Instant};

use common::{
    MockResponse, MockServer, TestResult, basic_turns, chat_config, collect_diagnostics, lock,
    run_stream, run_stream_with, tool_def, user,
};
use ochi_llm::{
    LlmClient, ModelErrorClass, ProviderTrace, ReasoningOpaque, ReasoningUpdate, StreamEvent,
    TraceContext, TraceSink,
};
use ochi_protocol::domain::{ReasoningKind, TextPhase, TokenUsage};
use serde_json::{Value, json};

fn delta_frame(delta: Value, finish: Option<&str>) -> Value {
    let mut frame = json!({"choices": [{"index": 0, "finish_reason": finish}]});
    frame["choices"][0]["delta"] = delta;
    frame
}

fn text_frame(text: &str) -> Value {
    delta_frame(json!({"content": text}), None)
}

fn stop_frame() -> Value {
    delta_frame(json!({}), Some("stop"))
}

fn usage_frame() -> Value {
    json!({
        "choices": [],
        "usage": {
            "prompt_tokens": 100,
            "completion_tokens": 20,
            "total_tokens": 120,
            "prompt_tokens_details": {"cached_tokens": 40},
            "completion_tokens_details": {"reasoning_tokens": 5}
        }
    })
}

fn expected_usage() -> TokenUsage {
    TokenUsage {
        input_tokens: Some(100),
        output_tokens: Some(20),
        total_tokens: Some(120),
        cached_tokens: Some(40),
        reasoning_tokens: Some(5),
    }
}

fn text_delta(source: &str, phase: TextPhase, delta: &str) -> StreamEvent {
    StreamEvent::TextDelta {
        source_id: source.to_owned(),
        phase,
        delta: delta.to_owned(),
    }
}

#[tokio::test]
async fn streams_text_and_sparse_multi_index_tool_calls_with_trailing_usage() -> TestResult {
    let server = MockServer::always(MockResponse::sse(&[
        text_frame("Inspecting "),
        text_frame("files."),
        // Index 1 arrives before index 0, and its name/arguments are fragmented.
        delta_frame(
            json!({"tool_calls": [{"index": 1, "id": "call-b", "type": "function",
                "function": {"name": "wri", "arguments": "{\"a\""}}]}),
            None,
        ),
        delta_frame(
            json!({"tool_calls": [{"index": 0, "id": "call-a", "type": "function",
                "function": {"name": "read", "arguments": "{}"}}]}),
            None,
        ),
        delta_frame(
            json!({"tool_calls": [{"index": 1, "function": {"name": "te", "arguments": ":1}"}}]}),
            Some("tool_calls"),
        ),
        usage_frame(),
    ]))
    .await?;

    let tools = [tool_def("read"), tool_def("write")];
    let run = run_stream(chat_config(&server.base_url()), &basic_turns(), &tools).await?;
    let resp = run.ok()?;

    assert_eq!(resp.turn.joined_text(), "Inspecting files.");
    assert_eq!(resp.turn.tool_calls.len(), 2);
    assert_eq!(resp.turn.tool_calls[0].id, "call-a");
    assert_eq!(resp.turn.tool_calls[0].name, "read");
    assert_eq!(resp.turn.tool_calls[0].arguments, "{}");
    assert_eq!(resp.turn.tool_calls[1].id, "call-b");
    assert_eq!(resp.turn.tool_calls[1].name, "write");
    assert_eq!(resp.turn.tool_calls[1].arguments, "{\"a\":1}");
    assert_eq!(resp.finish_reason.as_deref(), Some("tool_calls"));
    assert_eq!(resp.usage, Some(expected_usage()));
    assert!(resp.turn.reasoning_opaque.is_none());

    // With tools on offer, preamble text is not yet known to be the final answer.
    assert_eq!(
        run.events,
        vec![
            text_delta("round-1:text", TextPhase::Pending, "Inspecting "),
            text_delta("round-1:text", TextPhase::Pending, "files."),
        ]
    );
    assert_eq!(server.request_count(), 1);
    Ok(())
}

#[tokio::test]
async fn text_is_final_without_tools_and_pending_with_tools() -> TestResult {
    for (with_tools, expected) in [(false, TextPhase::Final), (true, TextPhase::Pending)] {
        let server = MockServer::always(MockResponse::sse(&[
            text_frame("Inspecting "),
            text_frame("the input."),
            stop_frame(),
        ]))
        .await?;
        let tools = if with_tools {
            vec![tool_def("files_read")]
        } else {
            Vec::new()
        };
        let run = run_stream(chat_config(&server.base_url()), &basic_turns(), &tools).await?;
        assert_eq!(run.ok()?.turn.joined_text(), "Inspecting the input.");
        assert_eq!(
            run.events,
            vec![
                text_delta("round-1:text", expected, "Inspecting "),
                text_delta("round-1:text", expected, "the input."),
            ],
            "with_tools={with_tools}"
        );
    }
    Ok(())
}

#[tokio::test]
async fn request_carries_auth_stream_options_tools_and_no_artificial_output_cap() -> TestResult {
    let server = MockServer::always(MockResponse::sse(&[text_frame("ok"), stop_frame()])).await?;
    let mut config = chat_config(&server.base_url());
    // A known output capability and window must only influence compaction headroom.
    config.output_token_limit = 4096;
    config.context_window = 32_000;
    config
        .headers
        .insert("X-Relay-Org".to_owned(), "acme".to_owned());

    let tools = [tool_def("read")];
    let run = run_stream(config, &basic_turns(), &tools).await?;
    run.ok()?;

    let requests = server.requests();
    assert_eq!(requests.len(), 1);
    let req = &requests[0];
    assert_eq!(req.method, "POST");
    assert_eq!(req.path, "/chat/completions");
    assert_eq!(
        req.header("authorization"),
        Some("Bearer sk-test-key-123456")
    );
    assert_eq!(req.header("accept"), Some("text/event-stream"));
    assert_eq!(req.header("content-type"), Some("application/json"));
    assert_eq!(req.header("x-relay-org"), Some("acme"));
    assert_eq!(req.header("user-agent"), Some("Ochi/0.1"));

    let body = req.json()?;
    assert_eq!(body["model"], "fixture-model");
    assert_eq!(body["stream"], true);
    assert_eq!(body["stream_options"], json!({"include_usage": true}));
    assert_eq!(body["messages"][0]["role"], "system");
    assert_eq!(body["messages"][1]["role"], "user");
    assert_eq!(body["tools"][0]["type"], "function");
    assert_eq!(body["tools"][0]["function"]["name"], "read");
    for key in ["max_tokens", "max_completion_tokens", "max_output_tokens"] {
        assert!(body.get(key).is_none(), "ordinary turns must not set {key}");
    }
    Ok(())
}

#[tokio::test]
async fn keyless_providers_send_no_authorization_header() -> TestResult {
    let server = MockServer::always(MockResponse::sse(&[text_frame("ok"), stop_frame()])).await?;
    let mut config = chat_config(&server.base_url());
    config.api_key.clear();
    config.allow_no_key = true;
    run_stream(config, &basic_turns(), &[]).await?.ok()?;
    assert!(server.requests()[0].header("authorization").is_none());
    Ok(())
}

#[tokio::test]
async fn usage_falls_back_to_deepseek_cache_hit_tokens() -> TestResult {
    let server = MockServer::always(MockResponse::sse(&[
        text_frame("ok"),
        stop_frame(),
        json!({"choices": [], "usage": {"prompt_tokens": 7, "completion_tokens": 3,
            "total_tokens": 10, "prompt_cache_hit_tokens": 5}}),
    ]))
    .await?;
    let run = run_stream(chat_config(&server.base_url()), &basic_turns(), &[]).await?;
    assert_eq!(
        run.ok()?.usage,
        Some(TokenUsage {
            input_tokens: Some(7),
            output_tokens: Some(3),
            total_tokens: Some(10),
            cached_tokens: Some(5),
            reasoning_tokens: None,
        })
    );
    Ok(())
}

#[tokio::test]
async fn frames_after_the_terminal_choice_never_become_visible() -> TestResult {
    let server = MockServer::always(MockResponse::sse(&[
        text_frame("final"),
        stop_frame(),
        text_frame(" must-not-show"),
        usage_frame(),
    ]))
    .await?;
    let run = run_stream(chat_config(&server.base_url()), &basic_turns(), &[]).await?;
    let resp = run.ok()?;
    assert_eq!(resp.turn.joined_text(), "final");
    assert_eq!(run.text(), "final");
    // ...but the trailing usage-only chunk is still honoured.
    assert_eq!(resp.usage, Some(expected_usage()));
    Ok(())
}

// ── Truncation / content filter ─────────────────────────────────────────────

fn truncation_body(finish: &str, trailer: &str, inline_usage: bool) -> String {
    let mut terminal = delta_frame(
        json!({
            "content": "last",
            "reasoning_content": "tail",
            "tool_calls": [{"index": 0, "id": "not-safe", "type": "function",
                "function": {"name": "files_read", "arguments": "{\"path\":\"hel"}}]
        }),
        Some(finish),
    );
    if inline_usage && let Some(obj) = terminal.as_object_mut() {
        obj.insert("usage".to_owned(), usage_frame()["usage"].clone());
    }
    let mut body = common::sse_body(&[
        delta_frame(
            json!({"content": "prefix ", "reasoning_content": "first "}),
            None,
        ),
        terminal,
        // No output after the terminal choice may become visible.
        text_frame("must not show"),
    ]);
    body.push_str(trailer);
    body
}

#[tokio::test]
async fn length_and_content_filter_retain_partial_output_and_never_replay() -> TestResult {
    let usage_then_done = format!("data: {}\n\ndata: [DONE]\n\n", usage_frame());
    let cases: [(&str, ModelErrorClass, String, bool); 5] = [
        (
            "length",
            ModelErrorClass::OutputLimit,
            usage_then_done.clone(),
            false,
        ),
        (
            "content_filter",
            ModelErrorClass::ContentFilter,
            usage_then_done,
            false,
        ),
        ("length", ModelErrorClass::OutputLimit, String::new(), true),
        (
            "length",
            ModelErrorClass::OutputLimit,
            "data: invalid-json\n\n".to_owned(),
            true,
        ),
        (
            "content_filter",
            ModelErrorClass::ContentFilter,
            "data: [DONE]\n\n".to_owned(),
            true,
        ),
    ];

    for (finish, class, trailer, inline_usage) in cases {
        let server = MockServer::always(MockResponse::sse_raw(truncation_body(
            finish,
            &trailer,
            inline_usage,
        )))
        .await?;
        let (sink, mut traces) = TraceSink::channel(8, true);
        let mut config = chat_config(&server.base_url());
        config.trace_sink = Some(sink);
        let diagnostics = collect_diagnostics(&mut config);

        let run = run_stream(config, &basic_turns(), &[tool_def("files_read")]).await?;
        let err = run.err()?;
        assert_eq!(err.class, class, "{finish}");
        assert!(!err.retryable, "{finish} must never be auto-retried");
        assert!(err.committed, "{finish}: output was already emitted");

        // The terminal delta is kept; the post-terminal delta is not.
        assert_eq!(run.text(), "prefix last", "{finish}");
        let reasoning: String = run
            .events
            .iter()
            .filter_map(|e| match e {
                StreamEvent::Reasoning(u) => Some(u.text.as_str()),
                _ => None,
            })
            .collect();
        assert_eq!(reasoning, "first tail", "{finish}");
        assert!(
            run.events
                .iter()
                .all(|e| matches!(e, StreamEvent::TextDelta { .. } | StreamEvent::Reasoning(_))),
            "an incomplete tool call must never surface"
        );
        // Truncation and filtering are terminal: no second request, no retry diagnostic.
        assert_eq!(server.request_count(), 1, "{finish}: auto-replayed");
        assert!(lock(&diagnostics).iter().all(|d| d.kind != "request_retry"));

        // The trailing usage is still drained into the trace.
        let trace: ProviderTrace = traces.try_recv()?;
        assert_eq!(trace.usage, Some(expected_usage()), "{finish}: usage lost");
        assert_eq!(trace.finish_reason.as_deref(), Some(finish));
        assert_eq!(trace.error_class.as_deref(), Some(class.as_str()));
    }
    Ok(())
}

#[tokio::test]
async fn truncation_usage_drain_is_bounded_by_a_grace_window() -> TestResult {
    // The provider keeps the connection open after the terminal chunk.
    let server = MockServer::always(
        MockResponse::sse_without_done(&[json!({
            "choices": [{"delta": {"content": "last"}, "finish_reason": "length"}],
            "usage": usage_frame()["usage"].clone()
        })])
        .hold_open(),
    )
    .await?;

    let started = Instant::now();
    let run = run_stream(chat_config(&server.base_url()), &basic_turns(), &[]).await?;
    let elapsed = started.elapsed();

    assert_eq!(run.err()?.class, ModelErrorClass::OutputLimit);
    assert_eq!(run.text(), "last");
    assert!(
        elapsed < Duration::from_secs(6),
        "usage drain must not hang on an open connection (took {elapsed:?})"
    );
    assert_eq!(server.request_count(), 1);
    Ok(())
}

// ── Incomplete / dropped streams ────────────────────────────────────────────

#[tokio::test]
async fn stream_without_terminator_after_output_is_not_success_and_not_replayed() -> TestResult {
    let server = MockServer::always(MockResponse::sse_without_done(&[text_frame("par")])).await?;
    let mut config = chat_config(&server.base_url());
    let diagnostics = collect_diagnostics(&mut config);

    let run = run_stream(config, &basic_turns(), &[]).await?;
    let err = run.err()?;
    assert_eq!(err.class, ModelErrorClass::Stream);
    assert!(err.retryable, "stream errors are retryable in principle...");
    assert!(err.committed, "...but not once output was emitted");
    assert_eq!(run.text(), "par");
    assert_eq!(server.request_count(), 1);
    assert!(
        lock(&diagnostics)
            .iter()
            .any(|d| d.kind == "request_failed")
    );
    Ok(())
}

#[tokio::test]
async fn stream_dropped_before_any_output_is_retried_transparently() -> TestResult {
    let server = MockServer::spawn(|n, _| {
        if n == 0 {
            // Connection ends immediately: no frames, no terminator.
            MockResponse::sse_raw(Vec::new())
        } else {
            MockResponse::sse(&[text_frame("recovered"), stop_frame()])
        }
    })
    .await?;
    let mut config = chat_config(&server.base_url());
    let diagnostics = collect_diagnostics(&mut config);

    let run = run_stream(config, &basic_turns(), &[]).await?;
    assert_eq!(run.ok()?.turn.joined_text(), "recovered");
    assert_eq!(server.request_count(), 2);
    // Only the successful attempt's text reached the consumer.
    assert_eq!(run.text(), "recovered");
    let retry = lock(&diagnostics)
        .iter()
        .find(|d| d.kind == "request_retry")
        .map(|d| (d.class.clone(), d.attempt));
    assert_eq!(retry, Some(("stream".to_owned(), Some(1))));
    Ok(())
}

#[tokio::test]
async fn invalid_json_frame_is_an_invalid_stream_error() -> TestResult {
    let server = MockServer::always(MockResponse::sse_raw(
        "data: {\"choices\":[{\"delta\":{\"content\":\"ok\"}}]}\n\ndata: {not json\n\n",
    ))
    .await?;
    let run = run_stream(chat_config(&server.base_url()), &basic_turns(), &[]).await?;
    let err = run.err()?;
    assert_eq!(err.class, ModelErrorClass::InvalidStream);
    assert!(!err.retryable);
    assert_eq!(server.request_count(), 1);
    Ok(())
}

#[tokio::test]
async fn upstream_error_frame_keeps_classification_and_trace_usage() -> TestResult {
    let server = MockServer::always(MockResponse::sse_raw(format!(
        "data: {}\n\n",
        json!({"error": {"code": "insufficient_quota", "message": "billing"},
            "usage": usage_frame()["usage"].clone()})
    )))
    .await?;
    let (sink, mut traces) = TraceSink::channel(4, true);
    let mut config = chat_config(&server.base_url());
    config.trace_sink = Some(sink);

    let run = run_stream(config, &basic_turns(), &[]).await?;
    let err = run.err()?;
    assert_eq!(err.class, ModelErrorClass::Billing);
    assert!(!err.retryable);
    assert_eq!(server.request_count(), 1);

    let trace = traces.try_recv()?;
    assert_eq!(trace.usage, Some(expected_usage()));
    assert_eq!(
        trace.upstream_error_code.as_deref(),
        Some("insufficient_quota")
    );
    Ok(())
}

// ── Tool protocol validation ────────────────────────────────────────────────

fn tool_delta(calls: Value, finish: Option<&str>) -> Value {
    let mut delta = serde_json::Map::new();
    delta.insert("tool_calls".to_owned(), calls);
    delta_frame(Value::Object(delta), finish)
}

#[tokio::test]
async fn tool_protocol_violations_are_typed_and_never_retried() -> TestResult {
    let cases: Vec<(&str, Vec<Value>, &str, Option<usize>)> = vec![
        (
            "missing index",
            vec![tool_delta(
                json!([{"id": "a", "function": {"name": "read", "arguments": "{}"}}]),
                None,
            )],
            "missing_index",
            None,
        ),
        (
            "negative index",
            vec![tool_delta(
                json!([{"index": -1, "id": "a", "function": {"name": "read"}}]),
                None,
            )],
            "invalid_index",
            None,
        ),
        (
            "duplicate id across indexes",
            vec![
                tool_delta(
                    json!([{"index": 0, "id": "dup", "function": {"name": "read"}}]),
                    None,
                ),
                tool_delta(
                    json!([{"index": 1, "id": "dup", "function": {"name": "read"}}]),
                    None,
                ),
            ],
            "duplicate_id",
            Some(1),
        ),
        (
            "conflicting id on one index",
            vec![
                tool_delta(
                    json!([{"index": 0, "id": "a", "function": {"name": "read"}}]),
                    None,
                ),
                tool_delta(json!([{"index": 0, "id": "b"}]), None),
            ],
            "conflicting_id",
            Some(0),
        ),
        (
            "unsupported call type",
            vec![tool_delta(
                json!([{"index": 0, "id": "a", "type": "custom", "function": {"name": "read"}}]),
                None,
            )],
            "unsupported_type",
            Some(0),
        ),
        (
            "missing id",
            vec![tool_delta(
                json!([{"index": 0, "function": {"name": "read", "arguments": "{}"}}]),
                Some("tool_calls"),
            )],
            "missing_id",
            Some(0),
        ),
        (
            "missing name",
            vec![tool_delta(
                json!([{"index": 0, "id": "a", "function": {"arguments": "{}"}}]),
                Some("tool_calls"),
            )],
            "missing_name",
            Some(0),
        ),
        (
            "finish_reason tool_calls without calls",
            vec![delta_frame(json!({}), Some("tool_calls"))],
            "missing_calls",
            None,
        ),
    ];

    for (label, frames, code, index) in cases {
        let server = MockServer::always(MockResponse::sse(&frames)).await?;
        let run = run_stream(
            chat_config(&server.base_url()),
            &basic_turns(),
            &[tool_def("read")],
        )
        .await?;
        let err = run.err()?;
        assert_eq!(err.class, ModelErrorClass::ToolProtocol, "{label}");
        assert_eq!(err.code.as_deref(), Some(code), "{label}");
        assert_eq!(err.tool_index, index, "{label}");
        assert!(!err.retryable, "{label}");
        assert_eq!(server.request_count(), 1, "{label}: must not be replayed");
    }
    Ok(())
}

// ── Reasoning fields ────────────────────────────────────────────────────────

#[tokio::test]
async fn mirrored_reasoning_aliases_stream_once_and_stay_replayable() -> TestResult {
    let server = MockServer::always(MockResponse::sse(&[
        delta_frame(
            json!({"reasoning_content": "First ", "reasoning": "First "}),
            None,
        ),
        delta_frame(
            json!({"reasoning_content": "thought.", "reasoning": "thought."}),
            None,
        ),
        delta_frame(json!({"content": "Answer"}), None),
        stop_frame(),
    ]))
    .await?;
    let config = chat_config(&server.base_url());
    let origin = config.model_origin();
    let run = run_stream(config, &basic_turns(), &[]).await?;
    let resp = run.ok()?;

    let id = "round-1:chat-reasoning-reasoning-1".to_owned();
    assert_eq!(
        run.events,
        vec![
            StreamEvent::Reasoning(ReasoningUpdate {
                id: id.clone(),
                kind: ReasoningKind::Reasoning,
                text: "First ".to_owned(),
                done: false,
            }),
            StreamEvent::Reasoning(ReasoningUpdate {
                id: id.clone(),
                kind: ReasoningKind::Reasoning,
                text: "thought.".to_owned(),
                done: false,
            }),
            // Visible answer text closes the reasoning occurrence first.
            StreamEvent::Reasoning(ReasoningUpdate {
                id,
                kind: ReasoningKind::Reasoning,
                text: String::new(),
                done: true,
            }),
            text_delta("round-1:text", TextPhase::Final, "Answer"),
        ]
    );
    assert_eq!(
        resp.turn.reasoning_opaque,
        Some(ReasoningOpaque::OpenAiChat {
            origin,
            reasoning_content: Some("First thought.".to_owned()),
            reasoning_details: None,
            reasoning: Some(json!("First thought.")),
            reasoning_summary: None,
        })
    );
    Ok(())
}

#[tokio::test]
async fn structured_reasoning_details_are_merged_without_losing_opaque_fields() -> TestResult {
    let server = MockServer::always(MockResponse::sse(&[
        delta_frame(
            json!({"reasoning_details": [
                {"type": "reasoning.text", "id": "full-1", "index": 0, "text": "Full "},
                {"type": "reasoning.encrypted", "id": "private-1", "data": "opaque-private-value"}
            ]}),
            None,
        ),
        delta_frame(
            json!({"reasoning_details": [
                {"type": "reasoning.text", "index": 0, "text": "thought.", "signature": "signed-private-value"}
            ]}),
            None,
        ),
        delta_frame(json!({"content": "Answer"}), Some("stop")),
    ]))
    .await?;
    let run = run_stream(chat_config(&server.base_url()), &basic_turns(), &[]).await?;
    let resp = run.ok()?;

    // Only plaintext reasoning is visible; the encrypted blob never is.
    let visible: String = run
        .events
        .iter()
        .filter_map(|e| match e {
            StreamEvent::Reasoning(u) => Some(u.text.as_str()),
            _ => None,
        })
        .collect();
    assert_eq!(visible, "Full thought.");

    let Some(ReasoningOpaque::OpenAiChat {
        reasoning_details, ..
    }) = &resp.turn.reasoning_opaque
    else {
        return Err("expected chat opaque reasoning".into());
    };
    assert_eq!(
        reasoning_details.as_ref(),
        Some(&json!([
            {"type": "reasoning.text", "id": "full-1", "index": 0,
             "text": "Full thought.", "signature": "signed-private-value"},
            {"type": "reasoning.encrypted", "id": "private-1", "data": "opaque-private-value"}
        ]))
    );
    Ok(())
}

// ── SSE framing robustness ──────────────────────────────────────────────────

#[tokio::test]
async fn sse_framing_survives_tiny_chunks_crlf_comments_and_multibyte_text() -> TestResult {
    let mut body = String::from(": keep-alive comment\r\n\r\nevent: message\r\n");
    for frame in [text_frame("你好，"), text_frame("世界🙂"), stop_frame()] {
        // `data:` without the optional space, CRLF line endings.
        let _ = write!(body, "data:{frame}\r\n\r\n");
    }
    body.push_str("data: [DONE]\r\n\r\n");

    let server = MockServer::always(MockResponse::sse_raw(body).split_into(5)).await?;
    let run = run_stream(chat_config(&server.base_url()), &basic_turns(), &[]).await?;
    assert_eq!(run.ok()?.turn.joined_text(), "你好，世界🙂");
    assert_eq!(run.text(), "你好，世界🙂");
    Ok(())
}

#[tokio::test]
async fn unterminated_final_line_is_still_processed_at_eof() -> TestResult {
    // The very last frame has no trailing newline at all.
    let body = format!(
        "data: {}\n\ndata: {}",
        text_frame("tail"),
        delta_frame(json!({}), Some("stop"))
    );
    let server = MockServer::always(MockResponse::sse_raw(body)).await?;
    let run = run_stream(chat_config(&server.base_url()), &basic_turns(), &[]).await?;
    assert_eq!(run.ok()?.turn.joined_text(), "tail");
    Ok(())
}

// ── Non-streaming completions ───────────────────────────────────────────────

fn completion_json(content: &str, finish: &str) -> Value {
    json!({
        "choices": [{"message": {"role": "assistant", "content": content}, "finish_reason": finish}],
        "usage": {"prompt_tokens": 9, "completion_tokens": 2, "total_tokens": 11}
    })
}

#[tokio::test]
async fn non_streaming_completion_applies_only_the_requested_output_cap() -> TestResult {
    let server =
        MockServer::always(MockResponse::json(200, &completion_json("Hello", "stop"))).await?;
    let client = LlmClient::new(chat_config(&server.base_url()))?;

    let capped = client
        .complete_once_with_retry(&basic_turns(), Some(64), TraceContext::default(), None)
        .await?;
    assert_eq!(capped.turn.joined_text(), "Hello");
    assert_eq!(capped.usage.as_ref().and_then(|u| u.total_tokens), Some(11));
    let uncapped = client
        .complete_once_with_retry(&basic_turns(), None, TraceContext::default(), None)
        .await?;
    assert_eq!(uncapped.turn.joined_text(), "Hello");

    let requests = server.requests();
    assert_eq!(requests[0].header("accept"), Some("application/json"));
    let first = requests[0].json()?;
    assert_eq!(first["stream"], false);
    assert!(first.get("stream_options").is_none());
    assert_eq!(first["max_tokens"], 64);
    assert!(requests[1].json()?.get("max_tokens").is_none());
    Ok(())
}

#[tokio::test]
async fn non_streaming_truncation_and_filter_are_terminal() -> TestResult {
    for (finish, class) in [
        ("length", ModelErrorClass::OutputLimit),
        ("content_filter", ModelErrorClass::ContentFilter),
    ] {
        let server =
            MockServer::always(MockResponse::json(200, &completion_json("cut", finish))).await?;
        let client = LlmClient::new(chat_config(&server.base_url()))?;
        let err = client
            .complete_once_with_retry(&[user("hi")], Some(8), TraceContext::default(), None)
            .await
            .err()
            .ok_or("expected an error")?;
        assert_eq!(err.class, class);
        assert_eq!(server.request_count(), 1, "{finish} must not be replayed");
    }
    Ok(())
}

#[tokio::test]
async fn non_streaming_envelope_error_and_garbage_are_classified() -> TestResult {
    let envelope = MockServer::always(MockResponse::json(
        200,
        &json!({"error": {"code": "context_length_exceeded", "message": "too long"}}),
    ))
    .await?;
    let client = LlmClient::new(chat_config(&envelope.base_url()))?;
    let err = client
        .complete_once_with_retry(&[user("hi")], None, TraceContext::default(), None)
        .await
        .err()
        .ok_or("expected an error")?;
    assert_eq!(err.class, ModelErrorClass::Context);

    let garbage = MockServer::always(MockResponse::bytes(
        200,
        "application/json",
        b"<html>".to_vec(),
    ))
    .await?;
    let client = LlmClient::new(chat_config(&garbage.base_url()))?;
    let err = client
        .complete_once_with_retry(&[user("hi")], None, TraceContext::default(), None)
        .await
        .err()
        .ok_or("expected an error")?;
    assert_eq!(err.class, ModelErrorClass::InvalidStream);
    Ok(())
}

#[tokio::test]
async fn trace_context_is_stamped_with_round_attempt_and_default_purpose() -> TestResult {
    let server = MockServer::always(MockResponse::sse(&[text_frame("ok"), stop_frame()])).await?;
    let (sink, mut traces) = TraceSink::channel(4, true);
    let mut config = chat_config(&server.base_url());
    config.trace_sink = Some(sink);

    run_stream_with(config, &basic_turns(), &[], TraceContext::default(), None)
        .await?
        .ok()?;
    let trace = traces.try_recv()?;
    assert_eq!(trace.purpose, "chat");
    assert_eq!(trace.round.as_deref(), Some("round-1"));
    assert_eq!(trace.attempt, 1);
    assert!(trace.stream);
    Ok(())
}
