//! Error classification, `Retry-After` handling and the retry policy:
//! transient failures are retried before any output is committed, never after.

mod common;

use std::time::{Duration, Instant, SystemTime};

use common::{
    MockResponse, MockServer, TestResult, basic_turns, chat_config, collect_diagnostics, lock,
    run_stream, run_stream_with, user,
};
use ochi_llm::{
    Diagnostic, LlmClient, MAX_MODEL_ATTEMPTS, MAX_RETRY_AFTER, ModelError, ModelErrorClass,
    TraceContext, classify_http_error, classify_provider_error, parse_retry_after, retry_delay,
};
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio_util::sync::CancellationToken;

fn ok_stream(text: &str) -> MockResponse {
    MockResponse::sse(&[
        json!({"choices": [{"delta": {"content": text}, "finish_reason": null}]}),
        json!({"choices": [{"delta": {}, "finish_reason": "stop"}],
            "usage": {"prompt_tokens": 100, "completion_tokens": 5, "total_tokens": 105}}),
    ])
}

fn error_body(code: &str, message: &str) -> Value {
    json!({"error": {"code": code, "type": "provider_error", "message": message}})
}

// ── Classification (pure) ───────────────────────────────────────────────────

#[test]
fn provider_errors_are_classified_by_status_code_and_message() {
    use ModelErrorClass::{
        Authentication, Configuration, Context, Permission, RateLimit, Timeout, Unavailable,
    };
    let cases: [(u16, &str, &str, ModelErrorClass, bool); 20] = [
        (401, "", "", Authentication, false),
        (0, "authentication_error", "", Authentication, false),
        (403, "", "", Permission, false),
        (0, "permission_denied", "", Permission, false),
        (429, "", "", RateLimit, true),
        (0, "rate_limit_exceeded", "", RateLimit, true),
        (408, "", "", Timeout, true),
        (0, "request_timeout", "", Timeout, true),
        (500, "", "", Unavailable, true),
        (502, "", "", Unavailable, true),
        (503, "", "", Unavailable, true),
        (504, "", "", Unavailable, true),
        (0, "server_error", "", Unavailable, true),
        (0, "server_overloaded", "", Unavailable, true),
        (400, "context_length_exceeded", "", Context, false),
        (
            400,
            "",
            "This model's maximum context length is 8192 tokens",
            Context,
            false,
        ),
        (413, "", "too many tokens in the request", Context, false),
        (0, "", "the context window was exceeded", Context, false),
        (400, "", "bad request", Configuration, false),
        (404, "", "", Configuration, false),
    ];
    for (status, code, message, class, retryable) in cases {
        let err = classify_provider_error(status, code, message, None);
        assert_eq!(
            err.class, class,
            "status={status} code={code} msg={message}"
        );
        assert_eq!(err.retryable, retryable, "status={status} code={code}");
        assert_eq!(err.status_code, (status > 0).then_some(status));
    }
}

#[test]
fn billing_codes_win_over_rate_limit_status() {
    for code in [
        "insufficient_quota",
        "credit_balance_exhausted",
        "spend_limit_exceeded",
        "usage_limit_exceeded",
    ] {
        let err = classify_provider_error(429, code, "", None);
        assert_eq!(err.class, ModelErrorClass::Billing, "{code}");
        assert!(!err.retryable, "billing is never retried: {code}");
    }
    // 429 + a context code is a context error first.
    let ctx = classify_provider_error(429, "context_length_exceeded", "", None);
    assert_eq!(ctx.class, ModelErrorClass::Context);
}

#[test]
fn http_error_bodies_are_parsed_defensively() -> TestResult {
    let body = serde_json::to_vec(&error_body("insufficient_quota", "billing problem"))?;
    let err = classify_http_error(429, &body, Some("5"));
    assert_eq!(err.class, ModelErrorClass::Billing);
    assert_eq!(err.detail.as_deref(), Some("billing problem"));
    assert_eq!(err.retry_after, Some(Duration::from_secs(5)));

    // Numeric codes, junk bodies and empty bodies all fall back to the status.
    let numeric = classify_http_error(503, br#"{"error":{"code":503,"message":"down"}}"#, None);
    assert_eq!(numeric.class, ModelErrorClass::Unavailable);
    for junk in [&b"<html>502 Bad Gateway</html>"[..], b"", b"null", b"[]"] {
        let err = classify_http_error(502, junk, None);
        assert_eq!(err.class, ModelErrorClass::Unavailable);
        assert!(err.retryable);
    }
    let type_only = classify_http_error(
        400,
        br#"{"error":{"type":"context_window_exceeded"}}"#,
        None,
    );
    assert_eq!(type_only.class, ModelErrorClass::Context);
    Ok(())
}

#[test]
fn user_visible_messages_never_echo_provider_bodies_or_secrets() -> TestResult {
    let secret = "sk-live-VERY-SECRET";
    let body = serde_json::to_vec(&error_body("invalid_api_key", &format!("bad key {secret}")))?;
    let err = classify_http_error(401, &body, None);
    assert_eq!(err.class, ModelErrorClass::Authentication);
    assert!(!err.to_string().contains(secret), "{err}");
    assert!(!err.display_message().contains(secret));
    assert_eq!(
        err.to_string(),
        "model authentication failed; check provider credentials (HTTP 401)"
    );
    // Diagnostics are built from the same safe message.
    let diagnostic = Diagnostic::from_model_error("request_failed", 2, &err);
    let wire = serde_json::to_string(&diagnostic)?;
    assert!(!wire.contains(secret), "{wire}");
    assert_eq!(diagnostic.attempt, Some(2));
    assert_eq!(diagnostic.class, "authentication");
    assert_eq!(diagnostic.status_code, Some(401));
    assert!(
        !wire.contains("\"budget\""),
        "unset fields are omitted: {wire}"
    );
    Ok(())
}

// ── Retry-After & backoff (pure) ────────────────────────────────────────────

#[test]
fn retry_after_accepts_seconds_and_http_dates_only() {
    let now = SystemTime::UNIX_EPOCH + Duration::from_hours(500_000);
    assert_eq!(parse_retry_after("2", now), Some(Duration::from_secs(2)));
    assert_eq!(parse_retry_after(" 3 ", now), Some(Duration::from_secs(3)));
    assert_eq!(
        parse_retry_after("1.5", now),
        Some(Duration::from_millis(1500))
    );
    // Absurd delays are clamped to a day rather than overflowing.
    assert_eq!(
        parse_retry_after("9999999", now),
        Some(Duration::from_hours(24))
    );

    let future = httpdate::fmt_http_date(now + Duration::from_secs(3));
    assert_eq!(
        parse_retry_after(&future, now),
        Some(Duration::from_secs(3))
    );
    let past = httpdate::fmt_http_date(now - Duration::from_secs(3));
    assert_eq!(parse_retry_after(&past, now), None);

    for invalid in ["", "   ", "0", "-5", "soon", "NaN", "inf", "1e999"] {
        assert_eq!(parse_retry_after(invalid, now), None, "{invalid:?}");
    }
}

fn retryable_error() -> ModelError {
    classify_provider_error(503, "", "", None)
}

#[test]
fn retry_policy_allows_two_retries_and_respects_commit_and_class() {
    assert!(retry_delay(&retryable_error(), 1).is_some());
    assert!(retry_delay(&retryable_error(), 2).is_some());
    assert!(
        retry_delay(&retryable_error(), 3).is_none(),
        "attempt budget exhausted"
    );

    let mut committed = retryable_error();
    committed.committed = true;
    assert!(
        retry_delay(&committed, 1).is_none(),
        "committed output is never replayed"
    );

    for terminal in [
        ModelErrorClass::OutputLimit,
        ModelErrorClass::ContentFilter,
        ModelErrorClass::Authentication,
        ModelErrorClass::Billing,
        ModelErrorClass::Context,
        ModelErrorClass::ToolProtocol,
    ] {
        assert!(
            retry_delay(&ModelError::new(terminal), 1).is_none(),
            "{terminal:?}"
        );
    }
}

#[test]
fn backoff_grows_exponentially_with_bounded_jitter() {
    for _ in 0..200 {
        let first = retry_delay(&retryable_error(), 1).unwrap_or_default();
        assert!(
            (Duration::from_millis(500)..=Duration::from_millis(750)).contains(&first),
            "{first:?}"
        );
        let second = retry_delay(&retryable_error(), 2).unwrap_or_default();
        assert!(
            (Duration::from_millis(1000)..=Duration::from_millis(1500)).contains(&second),
            "{second:?}"
        );
    }
}

#[test]
fn retry_after_raises_the_backoff_floor_but_over_30s_is_terminal() {
    let mut short = classify_provider_error(429, "", "", Some("5"));
    assert_eq!(short.retry_after, Some(Duration::from_secs(5)));
    assert!(retry_delay(&short, 1).unwrap_or_default() >= Duration::from_secs(5));

    // Exactly the cap is still honoured; one second more is terminal, not shortened.
    short.retry_after = Some(MAX_RETRY_AFTER);
    assert_eq!(retry_delay(&short, 1), Some(MAX_RETRY_AFTER));
    short.retry_after = Some(MAX_RETRY_AFTER + Duration::from_secs(1));
    assert_eq!(retry_delay(&short, 1), None);

    // A tiny Retry-After never *lowers* the exponential backoff.
    let tiny = classify_provider_error(429, "", "", Some("0.001"));
    assert!(retry_delay(&tiny, 2).unwrap_or_default() >= Duration::from_millis(1000));
}

// ── End-to-end retry behaviour ──────────────────────────────────────────────

#[tokio::test]
async fn transient_5xx_is_retried_before_any_output_is_committed() -> TestResult {
    let server = MockServer::spawn(|n, _| {
        if n == 0 {
            MockResponse::json(503, &error_body("server_overloaded", "try later"))
        } else {
            ok_stream("recovered")
        }
    })
    .await?;
    let mut config = chat_config(&server.base_url());
    let diagnostics = collect_diagnostics(&mut config);

    let started = Instant::now();
    let run = run_stream(config, &basic_turns(), &[]).await?;
    assert_eq!(run.ok()?.turn.joined_text(), "recovered");
    assert!(
        started.elapsed() >= Duration::from_millis(500),
        "backoff was skipped"
    );
    assert_eq!(server.request_count(), 2);

    let kinds: Vec<(String, String, Option<u32>)> = lock(&diagnostics)
        .iter()
        .map(|d| (d.kind.clone(), d.class.clone(), d.attempt))
        .collect();
    assert_eq!(
        kinds,
        [(
            "request_retry".to_owned(),
            "unavailable".to_owned(),
            Some(1)
        )]
    );
    Ok(())
}

#[tokio::test]
async fn retries_are_bounded_and_the_last_error_is_reported() -> TestResult {
    let server = MockServer::always(MockResponse::json(
        502,
        &error_body("server_error", "bad gateway"),
    ))
    .await?;
    let mut config = chat_config(&server.base_url());
    let diagnostics = collect_diagnostics(&mut config);

    let run = run_stream(config, &basic_turns(), &[]).await?;
    let err = run.err()?;
    assert_eq!(err.class, ModelErrorClass::Unavailable);
    assert_eq!(err.status_code, Some(502));
    assert_eq!(server.request_count(), MAX_MODEL_ATTEMPTS as usize);

    let kinds: Vec<(String, Option<u32>)> = lock(&diagnostics)
        .iter()
        .map(|d| (d.kind.clone(), d.attempt))
        .collect();
    assert_eq!(
        kinds,
        [
            ("request_retry".to_owned(), Some(1)),
            ("request_retry".to_owned(), Some(2)),
            ("request_failed".to_owned(), Some(3)),
        ]
    );
    Ok(())
}

#[tokio::test]
async fn short_retry_after_is_honoured() -> TestResult {
    let server = MockServer::spawn(|n, _| {
        if n == 0 {
            MockResponse::json(429, &error_body("rate_limit_exceeded", "slow down"))
                .with_header("Retry-After", "1")
        } else {
            ok_stream("ready")
        }
    })
    .await?;
    let started = Instant::now();
    let run = run_stream(chat_config(&server.base_url()), &basic_turns(), &[]).await?;
    assert_eq!(run.ok()?.turn.joined_text(), "ready");
    assert!(
        started.elapsed() >= Duration::from_secs(1),
        "Retry-After not respected"
    );
    assert_eq!(server.request_count(), 2);
    Ok(())
}

#[tokio::test]
async fn long_retry_after_fails_immediately_without_sleeping_or_retrying() -> TestResult {
    let server = MockServer::always(
        MockResponse::json(429, &error_body("rate_limit_exceeded", "quota window"))
            .with_header("Retry-After", "120"),
    )
    .await?;
    let started = Instant::now();
    let run = run_stream(chat_config(&server.base_url()), &basic_turns(), &[]).await?;
    let err = run.err()?;
    assert_eq!(err.class, ModelErrorClass::RateLimit);
    assert_eq!(err.retry_after, Some(Duration::from_secs(120)));
    assert_eq!(err.status_code, Some(429));
    assert!(
        started.elapsed() < Duration::from_millis(400),
        "must not wait: {:?}",
        started.elapsed()
    );
    assert_eq!(server.request_count(), 1);
    Ok(())
}

#[tokio::test]
async fn permanent_http_errors_are_classified_once_and_never_retried() -> TestResult {
    let cases = [
        (
            401,
            error_body("invalid_api_key", "bad key"),
            ModelErrorClass::Authentication,
        ),
        (
            403,
            error_body("permission_denied", "no access"),
            ModelErrorClass::Permission,
        ),
        (
            400,
            error_body("context_length_exceeded", "too long"),
            ModelErrorClass::Context,
        ),
        (
            429,
            error_body("insufficient_quota", "pay up"),
            ModelErrorClass::Billing,
        ),
        (
            400,
            error_body("invalid_request_error", "bad param"),
            ModelErrorClass::Configuration,
        ),
        (
            404,
            json!({"detail": "no such model"}),
            ModelErrorClass::Configuration,
        ),
    ];
    for (status, body, class) in cases {
        let server = MockServer::always(MockResponse::json(status, &body)).await?;
        let run = run_stream(chat_config(&server.base_url()), &basic_turns(), &[]).await?;
        let err = run.err()?;
        assert_eq!(err.class, class, "status {status}");
        assert_eq!(err.status_code, Some(status));
        assert!(!err.retryable);
        assert_eq!(server.request_count(), 1, "status {status} was replayed");
        // The provider's raw body never reaches the user-facing message.
        assert!(!err.to_string().contains("bad key") && !err.to_string().contains("no access"));
    }
    Ok(())
}

#[tokio::test]
async fn failed_attempts_never_inflate_the_usage_of_the_successful_one() -> TestResult {
    let server = MockServer::spawn(|n, _| {
        if n == 0 {
            MockResponse::sse_raw(Vec::new())
        } else {
            ok_stream("done")
        }
    })
    .await?;
    let run = run_stream(chat_config(&server.base_url()), &basic_turns(), &[]).await?;
    let usage = run.ok()?.usage.clone();
    assert_eq!(
        usage.and_then(|u| u.input_tokens),
        Some(100),
        "anchor input must be a single attempt"
    );
    assert_eq!(server.request_count(), 2);
    Ok(())
}

#[tokio::test]
async fn non_streaming_completions_retry_transient_errors_too() -> TestResult {
    let server = MockServer::spawn(|n, _| {
        if n == 0 {
            MockResponse::status(503)
        } else {
            MockResponse::json(
                200,
                &json!({"choices": [{"message": {"content": "ok"}, "finish_reason": "stop"}]}),
            )
        }
    })
    .await?;
    let client = LlmClient::new(chat_config(&server.base_url()))?;
    let resp = client
        .complete_once_with_retry(&[user("hi")], Some(16), TraceContext::default(), None)
        .await?;
    assert_eq!(resp.turn.joined_text(), "ok");
    assert_eq!(server.request_count(), 2);
    Ok(())
}

// ── Cancellation ────────────────────────────────────────────────────────────

#[tokio::test]
async fn a_cancelled_run_never_sends_a_request() -> TestResult {
    let server = MockServer::always(ok_stream("never")).await?;
    let cancel = CancellationToken::new();
    cancel.cancel();
    let run = run_stream_with(
        chat_config(&server.base_url()),
        &basic_turns(),
        &[],
        TraceContext::default(),
        Some(&cancel),
    )
    .await?;
    assert_eq!(run.err()?.class, ModelErrorClass::Stream);
    assert_eq!(server.request_count(), 0);
    Ok(())
}

#[tokio::test]
async fn cancellation_interrupts_retry_backoff_immediately() -> TestResult {
    // A 30 s Retry-After is within the cap, so without cancellation this would block.
    let server = MockServer::always(
        MockResponse::json(429, &error_body("rate_limit_exceeded", "wait"))
            .with_header("Retry-After", "30"),
    )
    .await?;
    let cancel = CancellationToken::new();
    let trigger = cancel.clone();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(150)).await;
        trigger.cancel();
    });

    let started = Instant::now();
    let run = run_stream_with(
        chat_config(&server.base_url()),
        &basic_turns(),
        &[],
        TraceContext::default(),
        Some(&cancel),
    )
    .await?;
    assert!(run.err().is_ok(), "cancelled backoff must surface an error");
    assert!(
        started.elapsed() < Duration::from_secs(5),
        "backoff ignored cancellation"
    );
    assert_eq!(server.request_count(), 1);
    Ok(())
}

// ── Transport failures ──────────────────────────────────────────────────────

#[tokio::test]
async fn connection_refused_is_a_retryable_connection_error() -> TestResult {
    // Bind then drop to obtain a port that is guaranteed to refuse connections.
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let addr = listener.local_addr()?;
    drop(listener);

    let config = chat_config(&format!("http://{addr}"));
    let run = run_stream(config.clone(), &basic_turns(), &[]).await?;
    let err = run.err()?;
    assert_eq!(err.class, ModelErrorClass::Connection);
    assert!(err.retryable);
    assert!(
        err.source.is_some(),
        "the transport cause is preserved for diagnostics"
    );
    Ok(())
}

#[tokio::test]
async fn a_stalled_stream_times_out_and_is_not_replayed_after_output() -> TestResult {
    let server = MockServer::always(
        MockResponse::sse_without_done(&[json!({"choices": [{"delta": {"content": "partial"}}]})])
            .hold_open(),
    )
    .await?;
    let mut config = chat_config(&server.base_url());
    config.timeout_seconds = 1;

    let run = run_stream(config, &basic_turns(), &[]).await?;
    let err = run.err()?;
    assert_eq!(err.class, ModelErrorClass::Timeout);
    assert!(err.committed, "partial text was already delivered");
    assert_eq!(run.text(), "partial");
    assert_eq!(
        server.request_count(),
        1,
        "a committed stream must not be replayed"
    );
    Ok(())
}

#[tokio::test]
async fn unconfigured_clients_are_rejected_before_any_io() {
    let mut config = chat_config("http://127.0.0.1:1");
    config.api_key.clear();
    assert_eq!(
        LlmClient::new(config.clone()).err().map(|e| e.class),
        Some(ModelErrorClass::Configuration)
    );
    // Unsupported wire protocols fail fast too (not enabled yet).
    config.allow_no_key = true;
    config.protocol = ochi_protocol::domain::ProviderProtocol::Anthropic;
    let client = LlmClient::new(config);
    let streaming = match client {
        Ok(c) => c
            .stream_turn(
                "r",
                &basic_turns(),
                &[],
                TraceContext::default(),
                None,
                None,
            )
            .await
            .err()
            .map(|e| e.class),
        Err(e) => Some(e.class),
    };
    assert_eq!(streaming, Some(ModelErrorClass::Configuration));
}
