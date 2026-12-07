//! Auxiliary generation (titles, memory, connection checks), embeddings and
//! image generation: bounded output budgets, no thinking spend on helpers, and
//! no re-billing of failed billable calls.

mod common;

use base64::Engine;
use common::{MockResponse, MockServer, TestResult, chat_config, collect_diagnostics, lock};
use ochi_llm::{
    DEFAULT_MEMORY_MAX_TOKENS, DEFAULT_TITLE_MAX_TOKENS, ImageInput, ImageOptions,
    MAX_REFERENCE_IMAGES, ModelErrorClass, TraceContext, assess_memory, complete_auxiliary,
    embed_texts, generate_image, generate_title, inspect_image_bytes, test_completion,
    validate_image_model_options, validate_image_options,
};
use ochi_protocol::domain::ReasoningControlKind;
use ochi_protocol::i18n::ErrorCode;
use serde_json::{Value, json};

fn completion(text: &str) -> MockResponse {
    MockResponse::json(
        200,
        &json!({"choices": [{"message": {"content": text}, "finish_reason": "stop"}],
            "usage": {"prompt_tokens": 11, "completion_tokens": 3, "total_tokens": 14}}),
    )
}

fn no_trace() -> TraceContext {
    TraceContext::default()
}

// ── Auxiliary completions ───────────────────────────────────────────────────

#[tokio::test]
async fn titles_and_memory_use_their_own_bounded_output_caps() -> TestResult {
    let server = MockServer::always(completion("  A Title \n")).await?;
    let config = chat_config(&server.base_url());

    let (title, usage) = generate_title(&config, "Title this.", "hello there", None).await?;
    assert_eq!(title, "A Title", "output is trimmed");
    assert_eq!(usage.and_then(|u| u.total_tokens), Some(14));

    assess_memory(&config, "Extract memories.", "payload", None, None).await?;
    assess_memory(&config, "Extract memories.", "payload", Some(300), None).await?;

    let bodies: Vec<Value> = server
        .requests()
        .iter()
        .filter_map(|r| r.json().ok())
        .collect();
    assert_eq!(DEFAULT_TITLE_MAX_TOKENS, 64);
    assert_eq!(DEFAULT_MEMORY_MAX_TOKENS, 1024);
    assert_eq!(bodies[0]["max_tokens"], 64);
    assert_eq!(bodies[1]["max_tokens"], 1024);
    assert_eq!(bodies[2]["max_tokens"], 300);
    for body in &bodies {
        assert_eq!(body["stream"], false);
        assert!(body.get("stream_options").is_none());
        assert_eq!(body["messages"][0]["role"], "system");
        assert_eq!(body["messages"][1]["role"], "user");
    }
    Ok(())
}

#[tokio::test]
async fn auxiliary_calls_do_not_spend_the_main_models_thinking_effort() -> TestResult {
    let server = MockServer::always(completion("ok")).await?;
    let mut config = chat_config(&server.base_url());
    config.reasoning_kind = ReasoningControlKind::Effort;
    config.effort = "high".to_owned();
    config.effort_parameter = "reasoning.effort".to_owned();
    config.effort_value = Some(json!("high"));
    config.effort_mapping.insert("low".to_owned(), json!("low"));

    complete_auxiliary(&config, "sys", "user", Some(32), no_trace(), None).await?;
    // A connection check tests the model exactly as configured.
    test_completion(&config, None).await?;

    let bodies: Vec<Value> = server
        .requests()
        .iter()
        .filter_map(|r| r.json().ok())
        .collect();
    assert_eq!(bodies[0]["reasoning"]["effort"], "low");
    assert_eq!(bodies[1]["reasoning"]["effort"], "high");

    // Without a cheap effort mapping, helpers send no thinking parameter at all.
    let mut plain = config.clone();
    plain.effort_mapping.clear();
    complete_auxiliary(&plain, "sys", "user", Some(32), no_trace(), None).await?;
    assert!(server.requests()[2].json()?.get("reasoning").is_none());
    Ok(())
}

#[tokio::test]
async fn the_connection_check_sends_no_output_cap() -> TestResult {
    let server = MockServer::always(completion("OK")).await?;
    let mut config = chat_config(&server.base_url());
    config.output_token_limit = 4096;
    test_completion(&config, None).await?;
    let body = server.requests()[0].json()?;
    assert!(body.get("max_tokens").is_none());
    assert_eq!(body["messages"][1]["content"], "OK");
    Ok(())
}

#[tokio::test]
async fn auxiliary_caps_are_clamped_to_the_output_limit_and_remaining_window() -> TestResult {
    let server = MockServer::always(completion("ok")).await?;

    let mut limited = chat_config(&server.base_url());
    limited.output_token_limit = 100;
    complete_auxiliary(&limited, "sys", "hi", Some(1024), no_trace(), None).await?;

    // window 600 - 256 safety margin - the two prompt turns (13 tokens each).
    let mut small = chat_config(&server.base_url());
    small.context_window = 600;
    complete_auxiliary(&small, "sys", "hi", Some(1024), no_trace(), None).await?;

    let bodies: Vec<Value> = server
        .requests()
        .iter()
        .filter_map(|r| r.json().ok())
        .collect();
    assert_eq!(bodies[0]["max_tokens"], 100);
    assert_eq!(bodies[1]["max_tokens"], 600 - 256 - 26);
    Ok(())
}

#[tokio::test]
async fn invalid_auxiliary_budgets_fail_before_any_request() -> TestResult {
    let server = MockServer::always(completion("never")).await?;

    // Prompt larger than the whole window: rejected, never truncated or sent.
    let mut tiny = chat_config(&server.base_url());
    tiny.context_window = 1_000;
    let err = complete_auxiliary(
        &tiny,
        "sys",
        &"word ".repeat(3_000),
        Some(64),
        no_trace(),
        None,
    )
    .await
    .err()
    .ok_or("expected rejection")?;
    assert_eq!(err.class, ModelErrorClass::Configuration);

    // Output cap that cannot exceed the (minimum) thinking budget.
    let mut budget = chat_config(&server.base_url());
    budget.reasoning_kind = ReasoningControlKind::Budget;
    budget.reasoning_budget = 4_000;
    budget.reasoning_budget_min = 1_024;
    let err = complete_auxiliary(&budget, "sys", "hi", Some(512), no_trace(), None)
        .await
        .err()
        .ok_or("expected rejection")?;
    assert_eq!(err.class, ModelErrorClass::Configuration);

    // A thinking budget at or above the output capability is invalid up front.
    let mut impossible = chat_config(&server.base_url());
    impossible.reasoning_kind = ReasoningControlKind::Budget;
    impossible.reasoning_budget = 4_000;
    impossible.output_token_limit = 4_000;
    let err = test_completion(&impossible, None)
        .await
        .err()
        .ok_or("expected rejection")?;
    assert_eq!(err.class, ModelErrorClass::Configuration);

    assert_eq!(
        server.request_count(),
        0,
        "no invalid request may reach the provider"
    );
    Ok(())
}

#[tokio::test]
async fn an_empty_auxiliary_answer_is_an_error_not_an_empty_success() -> TestResult {
    let server = MockServer::always(completion("   \n")).await?;
    let err = complete_auxiliary(
        &chat_config(&server.base_url()),
        "sys",
        "hi",
        Some(32),
        no_trace(),
        None,
    )
    .await
    .err()
    .ok_or("expected an error")?;
    assert_eq!(err.class, ModelErrorClass::InvalidStream);
    assert_eq!(server.request_count(), 1, "an empty answer is not retried");
    Ok(())
}

// ── Embeddings ──────────────────────────────────────────────────────────────

fn embeddings(data: &Value) -> MockResponse {
    MockResponse::json(
        200,
        &json!({"data": data, "usage": {"prompt_tokens": 4, "total_tokens": 4}}),
    )
}

#[tokio::test]
async fn embeddings_are_returned_in_input_order_whatever_the_provider_order() -> TestResult {
    let server = MockServer::always(embeddings(&json!([
        {"index": 1, "embedding": [0.3]},
        {"index": 0, "embedding": [0.1, 0.2]}
    ])))
    .await?;
    let config = chat_config(&server.base_url());
    let texts = vec!["first".to_owned(), "second".to_owned()];

    let (vectors, usage) = embed_texts(&config, &texts, no_trace(), None).await?;
    assert_eq!(vectors, vec![vec![0.1_f32, 0.2], vec![0.3]]);
    assert_eq!(usage.and_then(|u| u.input_tokens), Some(4));

    let req = &server.requests()[0];
    assert_eq!(req.path, "/embeddings");
    assert_eq!(
        req.json()?,
        json!({"model": "fixture-model", "input": ["first", "second"], "encoding_format": "float"})
    );
    Ok(())
}

#[tokio::test]
async fn empty_embedding_batches_send_nothing() -> TestResult {
    let server = MockServer::always(embeddings(&json!([]))).await?;
    let (vectors, usage) =
        embed_texts(&chat_config(&server.base_url()), &[], no_trace(), None).await?;
    assert!(vectors.is_empty() && usage.is_none());
    assert_eq!(server.request_count(), 0);
    Ok(())
}

#[tokio::test]
async fn malformed_embedding_responses_are_invalid_streams() -> TestResult {
    let texts = vec!["a".to_owned(), "b".to_owned()];
    let cases = [
        ("too few vectors", json!([{"index": 0, "embedding": [1.0]}])),
        (
            "index out of range",
            json!([{"index": 0, "embedding": [1.0]}, {"index": 5, "embedding": [1.0]}]),
        ),
        (
            "duplicate index",
            json!([{"index": 0, "embedding": [1.0]}, {"index": 0, "embedding": [2.0]}]),
        ),
        (
            "empty vector",
            json!([{"index": 0, "embedding": [1.0]}, {"index": 1, "embedding": []}]),
        ),
    ];
    for (label, data) in cases {
        let server = MockServer::always(embeddings(&data)).await?;
        let err = embed_texts(&chat_config(&server.base_url()), &texts, no_trace(), None)
            .await
            .err()
            .ok_or(label)?;
        assert_eq!(err.class, ModelErrorClass::InvalidStream, "{label}");
        assert_eq!(server.request_count(), 1, "{label}: not retried");
    }
    Ok(())
}

#[tokio::test]
async fn embeddings_retry_transient_errors_but_not_permanent_ones() -> TestResult {
    let flaky = MockServer::spawn(|n, _| {
        if n == 0 {
            MockResponse::status(503)
        } else {
            embeddings(&json!([{"index": 0, "embedding": [1.0]}]))
        }
    })
    .await?;
    let mut config = chat_config(&flaky.base_url());
    let diagnostics = collect_diagnostics(&mut config);
    let (vectors, _) = embed_texts(&config, &["x".to_owned()], no_trace(), None).await?;
    assert_eq!(vectors.len(), 1);
    assert_eq!(flaky.request_count(), 2);
    assert!(lock(&diagnostics).iter().any(|d| d.kind == "request_retry"));

    let denied = MockServer::always(MockResponse::json(
        401,
        &json!({"error": {"message": "no"}}),
    ))
    .await?;
    let err = embed_texts(
        &chat_config(&denied.base_url()),
        &["x".to_owned()],
        no_trace(),
        None,
    )
    .await
    .err()
    .ok_or("expected 401")?;
    assert_eq!(err.class, ModelErrorClass::Authentication);
    assert_eq!(denied.request_count(), 1);

    let mut keyless = chat_config("http://127.0.0.1:9");
    keyless.api_key.clear();
    let err = embed_texts(&keyless, &["x".to_owned()], no_trace(), None)
        .await
        .err()
        .ok_or("expected a configuration error")?;
    assert_eq!(err.class, ModelErrorClass::Configuration);
    Ok(())
}

// ── Images ──────────────────────────────────────────────────────────────────

fn png(width: u32, height: u32) -> Vec<u8> {
    let mut out = b"\x89PNG\r\n\x1a\n".to_vec();
    out.extend_from_slice(&13_u32.to_be_bytes());
    out.extend_from_slice(b"IHDR");
    out.extend_from_slice(&width.to_be_bytes());
    out.extend_from_slice(&height.to_be_bytes());
    out.extend_from_slice(&[8, 6, 0, 0, 0]);
    out
}

fn webp_vp8x(width: u32, height: u32) -> Vec<u8> {
    let mut out = b"RIFF\x1a\0\0\0WEBPVP8X".to_vec();
    out.extend_from_slice(&10_u32.to_le_bytes());
    out.extend_from_slice(&[0, 0, 0, 0]);
    out.extend_from_slice(&(width - 1).to_le_bytes()[..3]);
    out.extend_from_slice(&(height - 1).to_le_bytes()[..3]);
    out
}

fn jpeg(width: u16, height: u16) -> Vec<u8> {
    let mut out = vec![0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00]; // SOI + APP0 stub
    out.extend_from_slice(&[0xff, 0xc0, 0x00, 0x11, 0x08]);
    out.extend_from_slice(&height.to_be_bytes());
    out.extend_from_slice(&width.to_be_bytes());
    out.extend_from_slice(&[0x03, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
    out
}

fn b64(bytes: &[u8]) -> String {
    base64::engine::general_purpose::STANDARD.encode(bytes)
}

fn options(prompt: &str) -> ImageOptions {
    ImageOptions {
        prompt: prompt.to_owned(),
        ..ImageOptions::default()
    }
}

#[test]
fn image_formats_are_identified_from_their_headers() {
    assert_eq!(
        inspect_image_bytes(&png(640, 480)).ok(),
        Some(("image/png", "png", 640, 480))
    );
    assert_eq!(
        inspect_image_bytes(&webp_vp8x(640, 480)).ok(),
        Some(("image/webp", "webp", 640, 480))
    );
    assert_eq!(
        inspect_image_bytes(&jpeg(800, 600)).ok(),
        Some(("image/jpeg", "jpeg", 800, 600))
    );

    for (label, bytes) in [
        ("empty", Vec::new()),
        ("text", b"<html>not an image</html>".to_vec()),
        ("png with zero width", png(0, 10)),
        ("truncated png", png(10, 10)[..20].to_vec()),
        ("jpeg without a frame header", vec![0xff, 0xd8, 0xff, 0xd9]),
    ] {
        let err = inspect_image_bytes(&bytes).err();
        assert_eq!(
            err.map(|e| e.code),
            Some(ErrorCode::ProviderRequestFailed),
            "{label}"
        );
    }
}

#[test]
fn image_options_are_validated_before_dispatch() {
    let ok = |size: &str| {
        validate_image_options(&ImageOptions {
            size: Some(size.to_owned()),
            ..options("p")
        })
        .is_ok()
    };
    assert!(ok("1024x1024") && ok("auto") && ok(""));
    assert!(!ok("1024") && !ok("0x10") && !ok("abc") && !ok("8193x1024") && !ok("8192x8192"));

    let with = |f: fn(&mut ImageOptions)| {
        let mut o = options("p");
        f(&mut o);
        validate_image_options(&o).is_ok()
    };
    assert!(with(|o| o.quality = Some("hd".to_owned())));
    assert!(!with(|o| o.quality = Some("ultra".to_owned())));
    assert!(with(|o| o.output_format = Some("webp".to_owned())));
    assert!(!with(|o| o.output_format = Some("gif".to_owned())));
    assert!(!with(|o| o.background = Some("neon".to_owned())));
    assert!(
        !with(|o| {
            o.output_format = Some("jpeg".to_owned());
            o.background = Some("transparent".to_owned());
        }),
        "JPEG cannot be transparent"
    );
}

#[test]
fn model_specific_image_constraints_are_enforced() {
    let sized = |size: &str, quality: Option<&str>| ImageOptions {
        size: Some(size.to_owned()),
        quality: quality.map(ToOwned::to_owned),
        ..options("p")
    };
    let gpt = |size: &str, quality: Option<&str>| {
        validate_image_model_options("gpt-image-2", &sized(size, quality)).is_ok()
    };
    assert!(gpt("1024x1024", Some("high")) && gpt("1536x1024", None));
    assert!(!gpt("1000x1000", None), "multiples of 16 only");
    assert!(!gpt("4096x1024", None), "max edge 3840");
    assert!(!gpt("3840x1024", None), "aspect ratio at most 3:1");
    assert!(!gpt("512x512", None), "minimum pixel count");
    assert!(
        !gpt("1024x1024", Some("hd")),
        "quality names differ per model"
    );
    // A vendor prefix does not hide the model family.
    assert!(validate_image_model_options("relay/gpt-image-2", &sized("1000x1000", None)).is_err());

    let png_only = ImageOptions {
        output_format: Some("webp".to_owned()),
        ..options("p")
    };
    assert!(validate_image_model_options("dall-e-3", &png_only).is_err());
    assert!(validate_image_model_options("gpt-image-1", &png_only).is_ok());
    let edit = ImageOptions {
        images: vec![ImageInput {
            name: "a.png".to_owned(),
            mime_type: "image/png".to_owned(),
            data: png(8, 8),
        }],
        ..options("p")
    };
    assert!(
        validate_image_model_options("dall-e-3", &edit).is_err(),
        "dall-e-3 cannot edit"
    );
    assert!(validate_image_model_options("dall-e-2", &edit).is_ok());
}

#[tokio::test]
async fn image_generation_uses_the_dedicated_endpoint_and_verifies_real_bytes() -> TestResult {
    let server = MockServer::always(MockResponse::json(
        200,
        &json!({"data": [{"b64_json": b64(&png(512, 256)), "revised_prompt": "a fluffy cat"}],
            "size": "512x256", "quality": "high",
            "usage": {"input_tokens": 5, "output_tokens": 7, "total_tokens": 12}}),
    ))
    .await?;
    let mut config = chat_config(&server.base_url());
    "gpt-image-1".clone_into(&mut config.remote_model);
    let opts = ImageOptions {
        prompt: "  a cat  ".to_owned(),
        size: Some("512x256".to_owned()),
        quality: Some("high".to_owned()),
        output_format: Some("png".to_owned()),
        background: Some("opaque".to_owned()),
        images: Vec::new(),
    };

    let image = generate_image(&config, &opts, TraceContext::default()).await?;
    assert_eq!((image.width, image.height), (512, 256));
    assert_eq!(
        (image.mime_type.as_str(), image.extension.as_str()),
        ("image/png", "png")
    );
    assert_eq!(image.revised_prompt.as_deref(), Some("a fluffy cat"));
    assert_eq!(image.usage.and_then(|u| u.total_tokens), Some(12));
    assert_eq!(image.data, png(512, 256));

    let req = &server.requests()[0];
    assert_eq!(req.path, "/images/generations");
    assert_eq!(
        req.header("authorization"),
        Some("Bearer sk-test-key-123456")
    );
    assert_eq!(
        req.json()?,
        json!({"n": 1, "model": "gpt-image-1", "prompt": "a cat", "size": "512x256",
            "quality": "high", "output_format": "png", "background": "opaque"})
    );
    Ok(())
}

#[tokio::test]
async fn image_edits_upload_reference_bytes_as_multipart() -> TestResult {
    let server = MockServer::always(MockResponse::json(
        200,
        &json!({"data": [{"b64_json": b64(&png(64, 64))}]}),
    ))
    .await?;
    let mut config = chat_config(&server.base_url());
    "gpt-image-1".clone_into(&mut config.remote_model);
    let opts = ImageOptions {
        images: vec![ImageInput {
            name: "ref".to_owned(),
            mime_type: "image/png".to_owned(),
            data: png(8, 8),
        }],
        ..options("make it blue")
    };
    generate_image(&config, &opts, TraceContext::default()).await?;

    let req = &server.requests()[0];
    assert_eq!(req.path, "/images/edits");
    assert!(
        req.header("content-type")
            .is_some_and(|c| c.starts_with("multipart/form-data"))
    );
    let body = req.body_text();
    assert!(
        body.contains("name=\"image[]\"") && body.contains("filename=\"reference-1.png\""),
        "{body}"
    );
    assert!(body.contains("Content-Type: image/png") && body.contains("make it blue"));
    Ok(())
}

#[tokio::test]
async fn url_downloads_never_receive_provider_credentials() -> TestResult {
    let cdn = MockServer::always(MockResponse::bytes(200, "image/png", png(32, 32))).await?;
    let api = MockServer::always(MockResponse::json(
        200,
        &json!({"data": [{"url": format!("{}/img.png", cdn.base_url())}]}),
    ))
    .await?;
    let mut config = chat_config(&api.base_url());
    config
        .headers
        .insert("X-Relay-Secret".to_owned(), "relay-secret".to_owned());

    let image = generate_image(&config, &options("a dog"), TraceContext::default()).await?;
    assert_eq!((image.width, image.height), (32, 32));

    let download = &cdn.requests()[0];
    assert_eq!(
        (download.method.as_str(), download.path.as_str()),
        ("GET", "/img.png")
    );
    assert!(download.header("authorization").is_none());
    assert!(download.header("x-relay-secret").is_none());
    assert!(
        !download
            .headers
            .iter()
            .any(|(_, v)| v.contains("sk-test-key") || v.contains("relay-secret"))
    );
    Ok(())
}

#[tokio::test]
async fn failed_image_calls_are_not_rebilled_and_report_whether_they_may_have_billed() -> TestResult
{
    // A deterministic 4xx is a definite failure; nothing was created.
    let rejected = MockServer::always(MockResponse::json(
        400,
        &json!({"error": {"message": "bad prompt"}}),
    ))
    .await?;
    let err = generate_image(
        &chat_config(&rejected.base_url()),
        &options("x"),
        TraceContext::default(),
    )
    .await
    .err()
    .ok_or("expected 400")?;
    assert_eq!(err.code, ErrorCode::ImageProviderHttpError);
    assert!(err.definite_failure);
    assert_eq!(rejected.request_count(), 1);

    // A 5xx may have produced (and billed) an image: uncertain, and never retried.
    let broken = MockServer::always(MockResponse::status(502)).await?;
    let err = generate_image(
        &chat_config(&broken.base_url()),
        &options("x"),
        TraceContext::default(),
    )
    .await
    .err()
    .ok_or("expected 502")?;
    assert!(!err.definite_failure);
    assert_eq!(
        broken.request_count(),
        1,
        "billable creation is never replayed"
    );

    // Garbage in a 200 response is uncertain too, but not retried either.
    let garbage = MockServer::always(MockResponse::bytes(
        200,
        "application/json",
        b"{nope".to_vec(),
    ))
    .await?;
    let err = generate_image(
        &chat_config(&garbage.base_url()),
        &options("x"),
        TraceContext::default(),
    )
    .await
    .err()
    .ok_or("expected invalid json")?;
    assert!(!err.definite_failure);
    assert_eq!(garbage.request_count(), 1);

    let redirect = MockServer::always(
        MockResponse::status(307).with_header("Location", "/other/images/generations"),
    )
    .await?;
    let err = generate_image(
        &chat_config(&redirect.base_url()),
        &options("x"),
        TraceContext::default(),
    )
    .await
    .err()
    .ok_or("expected an error for the redirect")?;
    assert_eq!(err.code, ErrorCode::ImageProviderHttpError);
    assert!(!err.definite_failure);
    assert_eq!(redirect.request_count(), 1);
    Ok(())
}

#[tokio::test]
async fn invalid_image_requests_never_reach_the_provider() -> TestResult {
    let server = MockServer::always(MockResponse::json(200, &json!({"data": []}))).await?;
    let config = chat_config(&server.base_url());

    let cases: Vec<(&str, ImageOptions, ErrorCode)> = vec![
        (
            "empty prompt",
            options("   "),
            ErrorCode::ProviderConfigurationInvalid,
        ),
        (
            "oversized prompt",
            options(&"x".repeat(32_001)),
            ErrorCode::ProviderConfigurationInvalid,
        ),
        (
            "bad size",
            ImageOptions {
                size: Some("huge".to_owned()),
                ..options("x")
            },
            ErrorCode::ProviderConfigurationInvalid,
        ),
        (
            "too many references",
            ImageOptions {
                images: (0..=MAX_REFERENCE_IMAGES)
                    .map(|i| ImageInput {
                        name: format!("{i}"),
                        mime_type: "image/png".to_owned(),
                        data: png(8, 8),
                    })
                    .collect(),
                ..options("x")
            },
            ErrorCode::ProviderConfigurationInvalid,
        ),
        (
            "reference is not an image",
            ImageOptions {
                images: vec![ImageInput {
                    name: "r".to_owned(),
                    mime_type: "image/png".to_owned(),
                    data: b"plain".to_vec(),
                }],
                ..options("x")
            },
            ErrorCode::ProviderRequestFailed,
        ),
    ];
    for (label, opts, code) in cases {
        let err = generate_image(&config, &opts, TraceContext::default())
            .await
            .err()
            .ok_or(label)?;
        assert_eq!(err.code, code, "{label}");
        assert!(err.definite_failure, "{label}");
    }

    let mut keyless = config.clone();
    keyless.api_key.clear();
    let err = generate_image(&keyless, &options("x"), TraceContext::default())
        .await
        .err()
        .ok_or("expected unconfigured")?;
    assert_eq!(err.code, ErrorCode::ImageModelUnconfigured);
    assert_eq!(server.request_count(), 0);
    Ok(())
}
