//! `ProviderTrace`: disabled by default (zero capture), credential/URL/body
//! redaction, 1 MiB / 2048-line caps and a sink that never blocks streaming.

mod common;

use std::fmt::Write as _;
use std::time::Duration;

use common::{
    MockResponse, MockServer, TestResult, basic_turns, chat_config, run_stream, run_stream_with,
};
use http::{HeaderMap, HeaderName, HeaderValue};
use ochi_llm::{
    ModelError, ModelErrorClass, PROVIDER_TRACE_BODY_LIMIT, PROVIDER_TRACE_CHUNK_LIMIT,
    ProviderConfig, ProviderTrace, TraceContext, TraceRecorder, TraceSink, generate_title,
};
use ochi_protocol::domain::TokenUsage;
use ochi_protocol::ids::{RunId, ThreadId};
use serde_json::{Value, json};
use tokio::sync::mpsc::Receiver;

const API_KEY: &str = "sk-test-key-123456";

fn headers(pairs: &[(&str, &str)]) -> HeaderMap {
    let mut map = HeaderMap::new();
    for (name, value) in pairs {
        if let (Ok(n), Ok(v)) = (
            HeaderName::from_bytes(name.as_bytes()),
            HeaderValue::from_str(value),
        ) {
            map.append(n, v);
        }
    }
    map
}

fn traced_config(capacity: usize) -> (ProviderConfig, Receiver<ProviderTrace>) {
    let (sink, rx) = TraceSink::channel(capacity, true);
    let mut config = chat_config("https://api.example.com/v1");
    config.trace_sink = Some(sink);
    (config, rx)
}

fn drain(rx: &mut Receiver<ProviderTrace>) -> Vec<ProviderTrace> {
    let mut out = Vec::new();
    while let Ok(t) = rx.try_recv() {
        out.push(t);
    }
    out
}

fn start(
    config: &ProviderConfig,
    url: &str,
    h: &HeaderMap,
    body: Option<&[u8]>,
) -> Result<TraceRecorder, &'static str> {
    TraceRecorder::start(config, &TraceContext::default(), "POST", url, h, body)
        .ok_or("tracing should be enabled")
}

fn one_trace(rx: &mut Receiver<ProviderTrace>) -> Result<ProviderTrace, &'static str> {
    let mut all = drain(rx);
    if all.len() == 1 {
        all.pop().ok_or("empty")
    } else {
        Err("expected exactly one trace")
    }
}

// ── Disabled by default ─────────────────────────────────────────────────────

#[test]
fn tracing_is_off_unless_an_enabled_sink_is_configured() {
    let h = headers(&[("content-type", "application/json")]);
    let ctx = TraceContext::default();
    let url = "https://api.example.com/v1/chat/completions";
    let mut config = chat_config("https://api.example.com/v1");
    assert!(TraceRecorder::start(&config, &ctx, "POST", url, &h, Some(b"{}")).is_none());

    let (sink, mut rx) = TraceSink::channel(4, false);
    config.trace_sink = Some(sink);
    assert!(TraceRecorder::start(&config, &ctx, "POST", url, &h, Some(b"{}")).is_none());
    assert!(drain(&mut rx).is_empty());
}

#[tokio::test]
async fn disabled_tracing_leaves_requests_untouched_and_captures_nothing() -> TestResult {
    let server = MockServer::always(MockResponse::sse(&[json!({"choices": [
        {"delta": {"content": "hi"}, "finish_reason": "stop"}]})]))
    .await?;
    let (sink, mut rx) = TraceSink::channel(4, false);
    let mut config = chat_config(&server.base_url());
    config.trace_sink = Some(sink); // present, but debug is never enabled

    let run = run_stream(config, &basic_turns(), &[]).await?;
    assert_eq!(run.ok()?.turn.joined_text(), "hi");
    assert!(
        drain(&mut rx).is_empty(),
        "no trace may be produced while disabled"
    );
    // The wire request is byte-identical to the one an untraced client sends.
    let req = &server.requests()[0];
    assert!(req.header("x-trace-id").is_none());
    assert_eq!(req.json()?["stream"], true);
    Ok(())
}

// ── Redaction ───────────────────────────────────────────────────────────────

#[test]
fn credentials_in_headers_urls_and_bodies_never_reach_the_trace() -> TestResult {
    let (mut config, mut rx) = traced_config(4);
    config
        .headers
        .insert("X-Custom-Token".to_owned(), "tok-ABC123".to_owned());
    config
        .headers
        .insert("OpenAI-Organization".to_owned(), "org-public".to_owned());

    let url = "https://user:pw0rd@api.example.com/v1/chat/completions?api_key=urlsecret&alt=json&sig=zzz9";
    let request_headers = headers(&[
        ("authorization", &format!("Bearer {API_KEY}")),
        ("x-custom-token", "tok-ABC123"),
        ("content-type", "application/json"),
        ("openai-organization", "org-public"),
        ("cookie", "session=abc123; theme=dark"),
    ]);
    let body = json!({
        "model": "m",
        "stream": true,
        "messages": [{"role": "user",
            "content": "password: \"hunter2\" and Bearer abc.def-ghi plus data:image/png;base64,QUJDREVGR0g= end"}],
        "api_key": "body-secret",
        "image_url": "data:image/png;base64,QUJD",
        "nested": "{\"token\":\"inner-secret\"}"
    });
    let body_bytes = serde_json::to_vec(&body)?;

    let recorder = start(&config, url, &request_headers, Some(&body_bytes))?;
    recorder.finish(None, None);
    let trace = one_trace(&mut rx)?;

    assert_eq!(trace.request_headers["authorization"], ["[REDACTED]"]);
    assert_eq!(trace.request_headers["x-custom-token"], ["[REDACTED]"]);
    assert_eq!(trace.request_headers["cookie"], ["[REDACTED]"]);
    assert_eq!(trace.request_headers["content-type"], ["application/json"]);
    assert_eq!(trace.request_headers["openai-organization"], ["org-public"]);

    assert!(
        trace.url.contains("api.example.com/v1/chat/completions"),
        "{}",
        trace.url
    );
    assert!(
        trace.url.contains("alt=json"),
        "non-sensitive query kept: {}",
        trace.url
    );
    assert!(trace.url.contains("REDACTED"), "{}", trace.url);

    let captured: Value =
        serde_json::from_str(trace.request_body.as_deref().ok_or("request body")?)?;
    assert_eq!(captured["model"], "m");
    assert_eq!(captured["api_key"], "[REDACTED]");
    assert_eq!(captured["image_url"], "[binary payload omitted]");
    assert_eq!(
        captured["messages"][0]["content"],
        "password: [REDACTED] and Bearer [REDACTED] plus [binary image omitted] end"
    );
    assert_eq!(captured["nested"], "{\"token\":\"[REDACTED]\"}");
    assert!(trace.redacted && !trace.truncated);
    assert!(trace.stream);
    assert_eq!(trace.request_bytes, body_bytes.len() as u64);

    let wire = serde_json::to_string(&trace)?;
    for secret in [
        API_KEY,
        "tok-ABC123",
        "pw0rd",
        "urlsecret",
        "zzz9",
        "body-secret",
        "inner-secret",
        "hunter2",
        "abc.def-ghi",
        "abc123",
        "QUJDREVGR0g",
    ] {
        assert!(
            !wire.contains(secret),
            "{secret} leaked into the trace: {wire}"
        );
    }
    Ok(())
}

#[test]
fn provider_responses_and_errors_that_echo_credentials_are_redacted() -> TestResult {
    let (config, mut rx) = traced_config(4);
    let url = "https://api.example.com/v1/chat/completions";
    let request_headers = headers(&[("authorization", &format!("Bearer {API_KEY}"))]);
    let mut recorder = start(&config, url, &request_headers, Some(br#"{"model":"m"}"#))?;

    let response_headers = headers(&[
        ("content-type", "application/json"),
        ("x-request-id", "req_abc"),
        ("set-cookie", "sid=xyz789; HttpOnly"),
    ]);
    recorder.record_response_headers(401, &response_headers, None);
    let body = json!({"error": {
        "message": format!("Incorrect API key provided: {API_KEY}."),
        "code": "invalid_api_key", "token": "leak-1"}});
    recorder.record_chunk(&serde_json::to_vec(&body)?);
    recorder.record_upstream_error(
        Some("invalid_api_key"),
        None,
        Some(&format!("bad key {API_KEY}")),
    );
    let err = ModelError::new(ModelErrorClass::Authentication)
        .with_status(401)
        .with_detail(format!("bad key {API_KEY} sid=xyz789"));
    recorder.finish(None, Some(&err));

    let trace = one_trace(&mut rx)?;
    assert_eq!(trace.status_code, Some(401));
    assert_eq!(trace.request_id.as_deref(), Some("req_abc"));
    assert_eq!(trace.error_class.as_deref(), Some("authentication"));
    assert_eq!(trace.response_headers["set-cookie"], ["[REDACTED]"]);
    assert_eq!(trace.response_headers["x-request-id"], ["req_abc"]);
    let echoed: Value =
        serde_json::from_str(trace.response_body.as_deref().ok_or("response body")?)?;
    assert_eq!(echoed["error"]["token"], "[REDACTED]");

    let wire = serde_json::to_string(&trace)?;
    for secret in [API_KEY, "leak-1", "xyz789"] {
        assert!(!wire.contains(secret), "{secret} leaked: {wire}");
    }
    assert_eq!(
        trace.upstream_error_code.as_deref(),
        Some("invalid_api_key")
    );
    Ok(())
}

#[test]
fn binary_payloads_are_omitted_instead_of_captured() -> TestResult {
    // Multipart request (image upload) and image response.
    let (config, mut rx) = traced_config(8);
    let multipart = headers(&[("content-type", "multipart/form-data; boundary=xyz")]);
    let mut recorder = start(
        &config,
        "https://h/v1/images/edits",
        &multipart,
        Some(b"--xyz\r\nPNG-BYTES"),
    )?;
    recorder.record_response_headers(200, &headers(&[("content-type", "image/png")]), Some(100));
    recorder.record_chunk(&[0x89; 100]);
    recorder.finish(None, None);
    let trace = one_trace(&mut rx)?;
    assert_eq!(
        trace.request_body.as_deref(),
        Some("[multipart payload omitted]")
    );
    assert_eq!(
        trace.response_body.as_deref(),
        Some("[binary payload omitted]")
    );
    assert_eq!(trace.response_bytes, 100);
    assert_eq!(trace.captured_bytes, 0);
    assert_eq!(trace.purpose, "image");
    assert!(trace.redacted);

    // Embedded base64 in JSON responses.
    let mut recorder = start(
        &config,
        "https://h/v1/images/generations",
        &headers(&[("content-type", "application/json")]),
        Some(b"{}"),
    )?;
    recorder.record_response_headers(200, &headers(&[("content-type", "application/json")]), None);
    let payload = json!({"data": [{"b64_json": "AAAA".repeat(100), "revised_prompt": "a cat",
        "embedding": [0.1, 0.2]}], "usage": {"total_tokens": 3}});
    recorder.record_chunk(&serde_json::to_vec(&payload)?);
    recorder.finish(None, None);
    let trace = one_trace(&mut rx)?;
    let body: Value = serde_json::from_str(trace.response_body.as_deref().ok_or("body")?)?;
    assert_eq!(body["data"][0]["b64_json"], "[binary payload omitted]");
    assert_eq!(body["data"][0]["embedding"], "[binary payload omitted]");
    assert_eq!(body["data"][0]["revised_prompt"], "a cat");
    assert_eq!(body["usage"]["total_tokens"], 3);

    // Audio traffic is never captured, even if the content type were missing.
    let ctx = TraceContext::with_purpose("speech");
    let mut recorder = TraceRecorder::start(
        &config,
        &ctx,
        "POST",
        "https://h/v1/audio/speech",
        &HeaderMap::new(),
        Some(b"{}"),
    )
    .ok_or("enabled")?;
    recorder.record_response_headers(200, &HeaderMap::new(), None);
    recorder.record_chunk(b"ID3\x04binary-audio");
    recorder.finish(None, None);
    let trace = one_trace(&mut rx)?;
    assert_eq!(
        trace.response_body.as_deref(),
        Some("[binary payload omitted]")
    );
    assert_eq!(trace.purpose, "speech");
    Ok(())
}

#[test]
fn unquoted_credential_assignments_in_free_text_are_redacted() -> TestResult {
    let (config, mut rx) = traced_config(2);
    for (input, secret) in [
        ("password: hunter2 tail", "hunter2"),
        ("password=hunter2&x=1", "hunter2"),
        ("api_key=abc123 done", "abc123"),
        ("cookie: sid=zzz; other=1", "zzz"),
        ("access_token=tok_1234 end", "tok_1234"),
    ] {
        let body = serde_json::to_vec(&json!({ "m": input }))?;
        start(
            &config,
            "https://h/v1/chat/completions",
            &HeaderMap::new(),
            Some(&body),
        )?
        .finish(None, None);
        let trace = one_trace(&mut rx)?;
        let captured = trace.request_body.ok_or("request body was not captured")?;
        assert!(
            !captured.contains(secret),
            "{secret} leaked from {input:?}: {captured}"
        );
    }
    Ok(())
}

// ── Caps ────────────────────────────────────────────────────────────────────

#[test]
fn response_bodies_are_capped_at_one_mebibyte_but_fully_counted() -> TestResult {
    let (config, mut rx) = traced_config(2);
    let mut recorder = start(
        &config,
        "https://h/v1/chat/completions",
        &headers(&[("content-type", "application/json")]),
        Some(b"{}"),
    )?;
    recorder.record_response_headers(200, &headers(&[("content-type", "application/json")]), None);
    let chunk = vec![b'a'; PROVIDER_TRACE_BODY_LIMIT / 2];
    for _ in 0..3 {
        recorder.record_chunk(&chunk);
    }
    recorder.finish(None, None);
    let trace = one_trace(&mut rx)?;
    assert_eq!(trace.captured_bytes, PROVIDER_TRACE_BODY_LIMIT);
    assert_eq!(
        trace.response_bytes,
        (PROVIDER_TRACE_BODY_LIMIT / 2 * 3) as u64
    );
    assert!(trace.response_truncated && trace.truncated);
    assert_eq!(
        trace.response_body.as_deref(),
        Some("[incomplete response body exceeds debug capture limit]")
    );
    Ok(())
}

#[test]
fn oversized_request_bodies_are_replaced_by_a_marker() -> TestResult {
    let (config, mut rx) = traced_config(2);
    let big = vec![b'x'; PROVIDER_TRACE_BODY_LIMIT + 1];
    let recorder = start(
        &config,
        "https://h/v1/chat/completions",
        &headers(&[("content-type", "application/json")]),
        Some(&big),
    )?;
    recorder.finish(None, None);
    let trace = one_trace(&mut rx)?;
    assert_eq!(
        trace.request_body.as_deref(),
        Some("[request body exceeds debug capture limit]")
    );
    assert_eq!(trace.request_bytes, big.len() as u64);
    assert!(trace.request_truncated && trace.truncated && !trace.response_truncated);
    Ok(())
}

fn sse_recorder(config: &ProviderConfig) -> Result<TraceRecorder, &'static str> {
    let mut recorder = start(
        config,
        "https://h/v1/chat/completions",
        &headers(&[("content-type", "application/json")]),
        Some(br#"{"stream":true}"#),
    )?;
    recorder.record_response_headers(
        200,
        &headers(&[("content-type", "text/event-stream")]),
        None,
    );
    Ok(recorder)
}

#[test]
fn streams_are_capped_at_2048_ordered_lines() -> TestResult {
    let (config, mut rx) = traced_config(2);
    let mut recorder = sse_recorder(&config)?;
    let body = (0..3_000).fold(String::new(), |mut acc, i| {
        let _ = writeln!(acc, "data: {{\"n\":{i}}}");
        acc
    });
    recorder.record_chunk(body.as_bytes());
    recorder.finish(None, None);

    let trace = one_trace(&mut rx)?;
    assert_eq!(trace.stream_chunks.len(), PROVIDER_TRACE_CHUNK_LIMIT);
    assert!(trace.response_truncated && trace.truncated);
    assert_eq!(
        trace.response_bytes,
        body.len() as u64,
        "the real size is still reported"
    );
    for (i, chunk) in trace.stream_chunks.iter().enumerate() {
        assert_eq!(chunk.sequence as usize, i + 1);
        assert!(chunk.data.starts_with("data:"));
        assert!(
            chunk.data.contains(&format!("\"n\":{i}}}")),
            "{i}: {}",
            chunk.data
        );
        assert!(chunk.at_ms >= 0);
    }
    assert!(
        trace
            .stream_chunks
            .windows(2)
            .all(|w| w[0].at_ms <= w[1].at_ms)
    );
    assert!(
        trace.response_body.is_none(),
        "streams keep chunks, not a body"
    );
    Ok(())
}

#[test]
fn tiny_reads_do_not_consume_the_chunk_budget() -> TestResult {
    let (config, mut rx) = traced_config(2);
    let mut recorder = sse_recorder(&config)?;
    let wire = b"data: {\"a\":1}\n\ndata: [DONE]\n\n";
    for byte in wire {
        recorder.record_chunk(std::slice::from_ref(byte));
    }
    recorder.finish(None, None);

    let trace = one_trace(&mut rx)?;
    let lines: Vec<&str> = trace
        .stream_chunks
        .iter()
        .map(|c| c.data.as_str())
        .collect();
    assert_eq!(lines, ["data:{\"a\":1}\n", "\n", "data: [DONE]\n", "\n"]);
    assert!(trace.saw_done);
    assert!(!trace.response_truncated);
    assert_eq!(trace.response_bytes, wire.len() as u64);
    Ok(())
}

#[test]
fn secrets_inside_sse_data_lines_are_redacted() -> TestResult {
    let (config, mut rx) = traced_config(2);
    let mut recorder = sse_recorder(&config)?;
    recorder.record_chunk(b": comment mentioning Bearer abc123token\n");
    recorder.record_chunk(b"data: {\"api_key\":\"leak-2\",\"choices\":[]}\n\n");
    recorder.finish(None, None);
    let trace = one_trace(&mut rx)?;
    let wire = serde_json::to_string(&trace.stream_chunks)?;
    assert!(
        !wire.contains("leak-2") && !wire.contains("abc123token"),
        "{wire}"
    );
    assert!(wire.contains("[REDACTED]"));
    Ok(())
}

// ── Bookkeeping ─────────────────────────────────────────────────────────────

#[test]
fn purpose_defaults_from_the_endpoint_and_attempt_is_at_least_one() -> TestResult {
    let (config, mut rx) = traced_config(8);
    let cases = [
        ("https://h/v1/embeddings", "embedding"),
        ("https://h/v1/images/generations", "image"),
        ("https://h/v1/audio/transcriptions", "speech"),
        ("https://h/v1/chat/completions", "chat"),
    ];
    for (url, purpose) in cases {
        let recorder = TraceRecorder::start(
            &config,
            &TraceContext::default(),
            "POST",
            url,
            &HeaderMap::new(),
            None,
        )
        .ok_or("enabled")?;
        recorder.finish(None, None);
        let trace = one_trace(&mut rx)?;
        assert_eq!(trace.purpose, purpose, "{url}");
        assert_eq!(trace.attempt, 1, "attempt 0 is clamped");
        assert_eq!(trace.method, "POST");
    }
    Ok(())
}

#[test]
fn timing_usage_and_error_fields_are_filled_on_finish() -> TestResult {
    let (config, mut rx) = traced_config(4);
    let ctx = TraceContext {
        run_id: Some(RunId::new_v4()),
        thread_id: Some(ThreadId::new_v4()),
        round: Some("round-3".to_owned()),
        attempt: 2,
        purpose: "title".to_owned(),
    };
    let mut recorder = TraceRecorder::start(
        &config,
        &ctx,
        "POST",
        "https://h/v1/chat/completions",
        &HeaderMap::new(),
        Some(br#"{"stream":false}"#),
    )
    .ok_or("enabled")?;
    recorder.record_response_headers(200, &headers(&[("content-type", "application/json")]), None);
    recorder.record_chunk(br#"{"choices":[]}"#);
    recorder.record_eof();
    recorder.record_terminal(Some("stop"), Some("completed"), false, true);
    let usage = TokenUsage {
        input_tokens: Some(9),
        total_tokens: Some(12),
        ..TokenUsage::default()
    };
    recorder.finish(Some(&usage), None);

    let trace = one_trace(&mut rx)?;
    assert_eq!(trace.run_id, ctx.run_id);
    assert_eq!(trace.thread_id, ctx.thread_id);
    assert_eq!(
        (
            trace.round.as_deref(),
            trace.attempt,
            trace.purpose.as_str()
        ),
        (Some("round-3"), 2, "title")
    );
    assert_eq!(trace.usage, Some(usage));
    assert_eq!(trace.finish_reason.as_deref(), Some("stop"));
    assert_eq!(trace.response_status.as_deref(), Some("completed"));
    assert!(trace.saw_eof && trace.saw_completed && !trace.saw_done);
    assert!(trace.finished_at >= trace.started_at);
    assert!(trace.duration_ms >= 0 && trace.ttfb_ms.is_some());
    // A non-streaming success reports "time to first token" as the body arrival.
    assert!(trace.first_token_at.is_some() && trace.ttft_ms.is_some());
    assert!(trace.error_class.is_none());

    // The record survives a JSON round trip (it is stored and shown to admins).
    let wire = serde_json::to_value(&trace)?;
    let back: ProviderTrace = serde_json::from_value(wire.clone())?;
    assert_eq!(serde_json::to_value(&back)?, wire);
    Ok(())
}

// ── Sink behaviour ──────────────────────────────────────────────────────────

#[test]
fn a_saturated_sink_drops_new_traces_instead_of_blocking() -> TestResult {
    let (mut config, mut rx) = traced_config(2);
    for _ in 0..5 {
        start(
            &config,
            "https://h/v1/chat/completions",
            &HeaderMap::new(),
            None,
        )?
        .finish(None, None);
    }
    assert_eq!(
        drain(&mut rx).len(),
        2,
        "overflow is dropped, never queued unboundedly"
    );

    // Draining frees capacity again.
    start(
        &config,
        "https://h/v1/chat/completions",
        &HeaderMap::new(),
        None,
    )?
    .finish(None, None);
    assert_eq!(drain(&mut rx).len(), 1);

    // A zero-capacity request is rounded up to one slot.
    let (sink, mut tiny) = TraceSink::channel(0, true);
    config.trace_sink = Some(sink);
    for _ in 0..3 {
        start(
            &config,
            "https://h/v1/chat/completions",
            &HeaderMap::new(),
            None,
        )?
        .finish(None, None);
    }
    assert_eq!(drain(&mut tiny).len(), 1);
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn streaming_never_waits_on_a_full_trace_sink() -> TestResult {
    let server = MockServer::always(MockResponse::sse(&[json!({"choices": [
        {"delta": {"content": "hi"}, "finish_reason": "stop"}]})]))
    .await?;
    let (sink, mut rx) = TraceSink::channel(1, true);
    let mut config = chat_config(&server.base_url());
    config.trace_sink = Some(sink);

    // Nobody drains the receiver: the second and third traces find the queue full.
    let all = async {
        for _ in 0..3 {
            let run = run_stream(config.clone(), &basic_turns(), &[]).await?;
            run.ok()?;
        }
        Ok::<(), Box<dyn std::error::Error + Send + Sync>>(())
    };
    tokio::time::timeout(Duration::from_secs(10), all)
        .await
        .map_err(|_| "streaming stalled on a saturated trace sink")??;
    assert_eq!(server.request_count(), 3);
    assert_eq!(drain(&mut rx).len(), 1);
    Ok(())
}

// ── End to end ──────────────────────────────────────────────────────────────

#[tokio::test]
async fn a_chat_stream_is_traced_in_wire_order_with_usage_and_semantic_completion() -> TestResult {
    let server = MockServer::always(
        MockResponse::sse(&[
            json!({"choices": [{"delta": {"content": "Hel"}, "finish_reason": null}]}),
            json!({"choices": [{"delta": {"content": "lo"}, "finish_reason": null}]}),
            json!({"choices": [{"delta": {}, "finish_reason": "stop"}],
            "usage": {"prompt_tokens": 7, "completion_tokens": 2, "total_tokens": 9}}),
        ])
        .with_header("X-Request-Id", "req-42"),
    )
    .await?;
    let (mut config, mut rx) = traced_config(4);
    config.base_url = server.base_url();
    let ctx = TraceContext {
        run_id: Some(RunId::new_v4()),
        thread_id: Some(ThreadId::new_v4()),
        ..TraceContext::default()
    };

    let run = run_stream_with(config, &basic_turns(), &[], ctx.clone(), None).await?;
    run.ok()?;
    let trace = one_trace(&mut rx)?;

    assert_eq!(trace.run_id, ctx.run_id);
    assert_eq!(trace.thread_id, ctx.thread_id);
    assert_eq!(
        (
            trace.purpose.as_str(),
            trace.attempt,
            trace.round.as_deref()
        ),
        ("chat", 1, Some("round-1"))
    );
    assert_eq!(trace.model, "fixture-model");
    assert!(trace.url.ends_with("/chat/completions"));
    assert!(trace.stream);
    assert_eq!(trace.status_code, Some(200));
    assert_eq!(trace.request_id.as_deref(), Some("req-42"));
    assert_eq!(trace.request_headers["authorization"], ["[REDACTED]"]);
    assert!(
        trace
            .request_body
            .as_deref()
            .is_some_and(|b| b.contains("fixture-model") && !b.contains(API_KEY))
    );

    assert!(trace.saw_done && trace.saw_eof);
    assert_eq!(trace.finish_reason.as_deref(), Some("stop"));
    assert_eq!(trace.usage.as_ref().and_then(|u| u.total_tokens), Some(9));
    assert!(trace.error.is_none() && trace.error_class.is_none());
    assert!(trace.first_byte_at.is_some() && trace.first_token_at.is_some());
    assert!(trace.ttft_ms >= trace.ttfb_ms);

    // Four data lines, each followed by its blank separator, in wire order.
    assert_eq!(trace.stream_chunks.len(), 8);
    assert!(
        trace
            .stream_chunks
            .iter()
            .enumerate()
            .all(|(i, c)| c.sequence as usize == i + 1)
    );
    assert!(trace.stream_chunks[0].data.contains("Hel"));
    assert!(trace.stream_chunks[2].data.contains("lo"));
    assert_eq!(trace.stream_chunks[6].data, "data: [DONE]\n");
    assert!(
        trace
            .stream_chunks
            .windows(2)
            .all(|w| w[0].at_ms <= w[1].at_ms)
    );
    Ok(())
}

#[tokio::test]
async fn http_failures_and_retries_produce_one_trace_per_attempt() -> TestResult {
    let server = MockServer::spawn(|n, _| {
        if n == 0 {
            MockResponse::json(
                503,
                &json!({"error": {"code": "server_overloaded", "message": "busy"}}),
            )
        } else {
            MockResponse::sse(&[
                json!({"choices": [{"delta": {"content": "ok"}, "finish_reason": "stop"}]}),
            ])
        }
    })
    .await?;
    let (mut config, mut rx) = traced_config(8);
    config.base_url = server.base_url();

    run_stream(config, &basic_turns(), &[]).await?.ok()?;
    let traces = drain(&mut rx);
    assert_eq!(traces.len(), 2);
    assert_eq!((traces[0].attempt, traces[0].status_code), (1, Some(503)));
    assert_eq!(traces[0].error_class.as_deref(), Some("unavailable"));
    assert!(
        traces[0]
            .response_body
            .as_deref()
            .is_some_and(|b| b.contains("busy"))
    );
    assert_eq!((traces[1].attempt, traces[1].status_code), (2, Some(200)));
    assert!(traces[1].error_class.is_none());
    Ok(())
}

#[tokio::test]
async fn the_debug_switch_is_checked_at_the_start_of_every_attempt() -> TestResult {
    for (before, after) in [(false, true), (true, false)] {
        let (sink, mut rx) = TraceSink::channel(8, before);
        let toggle = sink.clone();
        let server = MockServer::spawn(move |n, _| {
            if n == 0 {
                // The operator toggles tracing while the first attempt is in flight.
                toggle.set_enabled(after);
                MockResponse::status(503)
            } else {
                MockResponse::sse(&[
                    json!({"choices": [{"delta": {"content": "ok"}, "finish_reason": "stop"}]}),
                ])
            }
        })
        .await?;
        let mut config = chat_config(&server.base_url());
        config.trace_sink = Some(sink);

        run_stream(config, &basic_turns(), &[]).await?.ok()?;
        let attempts: Vec<u32> = drain(&mut rx).iter().map(|t| t.attempt).collect();
        let expected: Vec<u32> = if before { vec![1] } else { vec![2] };
        assert_eq!(attempts, expected, "before={before} after={after}");
    }
    Ok(())
}

#[tokio::test]
async fn auxiliary_calls_are_traced_with_their_own_purpose() -> TestResult {
    let server = MockServer::always(MockResponse::json(
        200,
        &json!({"choices": [{"message": {"content": "A title"}, "finish_reason": "stop"}],
            "usage": {"prompt_tokens": 4, "completion_tokens": 2, "total_tokens": 6}}),
    ))
    .await?;
    let (mut config, mut rx) = traced_config(4);
    config.base_url = server.base_url();

    let (title, usage) = generate_title(&config, "Title the chat.", "hello", None).await?;
    assert_eq!(title, "A title");
    assert_eq!(usage.and_then(|u| u.total_tokens), Some(6));
    let trace = one_trace(&mut rx)?;
    assert_eq!(trace.purpose, "title");
    assert!(!trace.stream);
    assert_eq!(trace.usage.and_then(|u| u.total_tokens), Some(6));
    // Non-streaming traces keep the (redacted) JSON body instead of chunks.
    assert_eq!(trace.stream_chunks, Vec::new());
    assert!(
        trace
            .response_body
            .as_deref()
            .is_some_and(|b| b.contains("A title"))
    );
    Ok(())
}
