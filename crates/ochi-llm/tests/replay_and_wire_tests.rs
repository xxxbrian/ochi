//! Cross-model replay (`project_for_model`), wire request encoding and the small
//! protocol building blocks (`ToolCallAssembler`, `SseLineBuffer`, usage merge).

mod common;

use std::time::Duration;

use common::{TEST_API_KEY, TestResult, assistant, chat_config, responses_config, system, user};
use ochi_llm::openai_chat::build_chat_request_body;
use ochi_llm::openai_responses::build_responses_request_body;
use ochi_llm::protocol::{build_json_headers, set_dotted_parameter};
use ochi_llm::{
    CanonicalRole, CanonicalTurn, ContentPart, DEFAULT_PROVIDER_TIMEOUT, ModelErrorClass,
    ModelOrigin, ReasoningOpaque, SseLineBuffer, ToolCallAssembler, ToolCallSpec, TraceContext,
    TurnProvenance, TurnRequest, merge_usage, project_for_model, public_text_phase,
};
use ochi_protocol::domain::{ProviderProtocol, ReasoningControlKind, TextPhase, TokenUsage};
use ochi_protocol::ids::{ModelId, ProviderId};
use serde_json::{Map, Value, json};
use uuid::Uuid;

const PROVIDER_A: u128 = 0xA;
const PROVIDER_B: u128 = 0xB;
const MODEL_A: u128 = 0x1A;
const MODEL_B: u128 = 0x1B;

fn origin(protocol: ProviderProtocol, remote: &str) -> ModelOrigin {
    ModelOrigin {
        provider_id: Some(ProviderId::from_uuid(Uuid::from_u128(PROVIDER_A))),
        model_id: Some(ModelId::from_uuid(Uuid::from_u128(MODEL_A))),
        protocol,
        remote_model: remote.to_owned(),
    }
}

fn chat_opaque(origin: ModelOrigin) -> ReasoningOpaque {
    ReasoningOpaque::OpenAiChat {
        origin,
        reasoning_content: Some("because".to_owned()),
        reasoning_details: Some(json!([{"type": "reasoning.text", "text": "because"}])),
        reasoning: Some(json!("because")),
        reasoning_summary: Some(json!("short")),
    }
}

fn opaque_variants(origin: &ModelOrigin) -> Vec<ReasoningOpaque> {
    vec![
        chat_opaque(origin.clone()),
        ReasoningOpaque::OpenAiResponses {
            origin: origin.clone(),
            output_items: vec![json!({"type": "reasoning", "encrypted_content": "enc"})],
        },
        ReasoningOpaque::AnthropicThinking {
            origin: origin.clone(),
            blocks: vec![json!({"type": "thinking", "signature": "sig"})],
        },
        ReasoningOpaque::GeminiThought {
            origin: origin.clone(),
            signatures: vec![json!("thought-sig")],
        },
    ]
}

fn assistant_with(opaque: ReasoningOpaque) -> CanonicalTurn {
    let mut turn = assistant("The answer is 4.");
    turn.reasoning_opaque = Some(opaque);
    turn
}

// ── project_for_model ───────────────────────────────────────────────────────

#[test]
fn replay_requires_identical_provider_model_and_protocol() {
    let base = origin(ProviderProtocol::OpenAi, "gpt-x");
    assert!(base.matches_for_replay(&base.clone()));

    let mut other_remote = base.clone();
    "gpt-y".clone_into(&mut other_remote.remote_model);
    let mut other_protocol = base.clone();
    other_protocol.protocol = ProviderProtocol::OpenAiResponses;
    let mut other_provider = base.clone();
    other_provider.provider_id = Some(ProviderId::from_uuid(Uuid::from_u128(PROVIDER_B)));
    let mut other_model = base.clone();
    other_model.model_id = Some(ModelId::from_uuid(Uuid::from_u128(MODEL_B)));
    let mut unnamed_provider = base.clone();
    unnamed_provider.provider_id = None;

    for different in [
        other_remote,
        other_protocol,
        other_provider,
        other_model,
        unnamed_provider,
    ] {
        assert!(!base.matches_for_replay(&different), "{different:?}");
        for opaque in opaque_variants(&base) {
            assert!(opaque.is_compatible_with(&base));
            assert!(!opaque.is_compatible_with(&different));
        }
    }
}

#[test]
fn projection_strips_every_incompatible_opaque_payload_and_keeps_compatible_ones() {
    let source = origin(ProviderProtocol::OpenAi, "gpt-x");
    let mut moved_model = source.clone();
    "gpt-y".clone_into(&mut moved_model.remote_model);
    let mut moved_protocol = source.clone();
    moved_protocol.protocol = ProviderProtocol::OpenAiResponses;

    for opaque in opaque_variants(&source) {
        let transcript = vec![user("2+2?"), assistant_with(opaque.clone()), user("thanks")];
        let before = transcript.clone();

        // Identical origin: the transcript is replayed verbatim.
        assert_eq!(project_for_model(&transcript, &source), before);

        for target in [&moved_model, &moved_protocol] {
            let projected = project_for_model(&transcript, target);
            assert_eq!(projected.len(), 3);
            assert!(projected.iter().all(|t| t.reasoning_opaque.is_none()));
            // Everything that is not provider-private survives untouched.
            assert_eq!(projected[1].joined_text(), "The answer is 4.");
            assert_eq!(projected[0], before[0]);
            assert_eq!(projected[2], before[2]);
        }
        // The canonical transcript itself is never mutated.
        assert_eq!(transcript, before, "projection must not mutate the source");
        assert_eq!(transcript[1].reasoning_opaque, Some(opaque));
    }
}

#[test]
fn projection_preserves_tool_groups_roles_provenance_and_sequence() {
    let source = origin(ProviderProtocol::OpenAiResponses, "gpt-x");
    let mut call_turn = assistant_with(ReasoningOpaque::OpenAiResponses {
        origin: source.clone(),
        output_items: vec![json!({"type": "function_call", "call_id": "c1"})],
    });
    call_turn.seq = Some(7);
    call_turn.tool_calls = vec![ToolCallSpec {
        id: "c1".to_owned(),
        name: "read".to_owned(),
        arguments: "{}".to_owned(),
    }];
    let mut tool_turn = CanonicalTurn::tool_result("c1", "file body");
    tool_turn.seq = Some(8);
    let mut summary = user("older context");
    summary.provenance = TurnProvenance::CompactionSummary;

    let target = origin(ProviderProtocol::OpenAi, "other");
    let projected = project_for_model(
        &[summary.clone(), call_turn.clone(), tool_turn.clone()],
        &target,
    );

    assert_eq!(projected[0], summary);
    assert_eq!(projected[1].seq, Some(7));
    assert_eq!(projected[1].tool_calls, call_turn.tool_calls);
    assert!(projected[1].reasoning_opaque.is_none());
    assert_eq!(projected[2], tool_turn);
    assert_eq!(projected[2].role, CanonicalRole::Tool);
    assert_eq!(projected[2].tool_call_id.as_deref(), Some("c1"));
}

#[test]
fn stripped_removes_only_the_opaque_payload() {
    let turn = assistant_with(chat_opaque(origin(ProviderProtocol::OpenAi, "gpt-x")));
    let stripped = turn.stripped();
    assert!(stripped.reasoning_opaque.is_none());
    assert_eq!(stripped.joined_text(), turn.joined_text());
    assert_eq!(stripped.role, turn.role);
}

#[test]
fn canonical_turn_serialises_with_a_stable_opaque_tag() -> TestResult {
    let turn = assistant_with(chat_opaque(origin(ProviderProtocol::OpenAi, "gpt-x")));
    let wire = serde_json::to_value(&turn)?;
    assert_eq!(wire["role"], "assistant");
    assert_eq!(wire["reasoning_opaque"]["kind"], "open_ai_chat");
    assert_eq!(wire["reasoning_opaque"]["origin"]["remote_model"], "gpt-x");
    let back: CanonicalTurn = serde_json::from_value(wire)?;
    assert_eq!(back, turn);

    // A plain turn omits every optional field and defaults provenance on read.
    let plain = serde_json::to_value(user("hi"))?;
    assert_eq!(
        plain,
        json!({"role": "user", "provenance": "standard",
        "parts": [{"type": "text", "text": "hi"}]})
    );
    let legacy: CanonicalTurn = serde_json::from_value(json!({"role": "user"}))?;
    assert_eq!(legacy.provenance, TurnProvenance::Standard);
    assert_eq!(legacy.parts, Vec::<ContentPart>::new());
    Ok(())
}

#[test]
fn provenance_decides_what_counts_as_a_user_request() {
    let mut turn = user("do the thing");
    assert!(turn.is_human_user_turn());
    assert!(turn.is_task_input());

    for (provenance, human, task) in [
        (TurnProvenance::CompactionSummary, false, false),
        (TurnProvenance::WorkspaceObservation, false, false),
        (TurnProvenance::RuntimeContext, false, false),
        (TurnProvenance::SteeringInstruction, false, true),
        (TurnProvenance::PeerInput, false, true),
        (TurnProvenance::RoutinePrompt, false, true),
    ] {
        turn.provenance = provenance;
        assert_eq!(turn.is_human_user_turn(), human, "{provenance:?}");
        assert_eq!(turn.is_task_input(), task, "{provenance:?}");
    }
    // Assistants are never task input, whatever their provenance.
    assert!(!assistant("x").is_task_input());
    // Empty text yields no parts at all.
    assert_eq!(
        CanonicalTurn::text(CanonicalRole::User, "").parts,
        Vec::<ContentPart>::new()
    );
}

// ── Chat wire encoding ──────────────────────────────────────────────────────

fn chat_body(
    config: &ochi_llm::ProviderConfig,
    turns: &[CanonicalTurn],
    cap: Option<u32>,
) -> Value {
    let req = TurnRequest {
        round_id: "r",
        turns,
        tools: &[],
        max_output_tokens: cap,
        trace_ctx: TraceContext::default(),
    };
    build_chat_request_body(config, &config.model_origin(), &req, true)
}

#[test]
fn chat_replays_opaque_reasoning_only_for_the_identical_origin() {
    let mut config = chat_config("http://unused");
    config.provider_id = Some(ProviderId::from_uuid(Uuid::from_u128(PROVIDER_A)));
    config.model_id = Some(ModelId::from_uuid(Uuid::from_u128(MODEL_A)));
    config.remote_model = "gpt-x".to_owned();

    let mut calling = assistant_with(chat_opaque(config.model_origin()));
    calling.tool_calls = vec![ToolCallSpec {
        id: "c1".to_owned(),
        name: "read".to_owned(),
        arguments: "{\"p\":1}".to_owned(),
    }];
    calling.parts.clear();
    let transcript = [
        user("hi"),
        calling,
        CanonicalTurn::tool_result("c1", "body"),
    ];

    let same = chat_body(&config, &transcript, None);
    let assistant_msg = &same["messages"][1];
    assert_eq!(assistant_msg["reasoning_content"], "because");
    assert_eq!(
        assistant_msg["reasoning_details"],
        json!([{"type": "reasoning.text", "text": "because"}])
    );
    assert_eq!(assistant_msg["reasoning"], "because");
    assert_eq!(assistant_msg["reasoning_summary"], "short");
    assert_eq!(assistant_msg["tool_calls"][0]["id"], "c1");
    assert_eq!(assistant_msg["tool_calls"][0]["type"], "function");
    assert_eq!(assistant_msg["tool_calls"][0]["function"]["name"], "read");
    assert!(
        assistant_msg.get("content").is_none(),
        "no empty content stub"
    );
    assert_eq!(same["messages"][2]["role"], "tool");
    assert_eq!(same["messages"][2]["tool_call_id"], "c1");

    // Switching model, provider or protocol must drop every private field.
    let mut moved = config.clone();
    "gpt-y".clone_into(&mut moved.remote_model);
    let mut other_provider = config.clone();
    other_provider.provider_id = Some(ProviderId::from_uuid(Uuid::from_u128(PROVIDER_B)));
    let mut other_protocol = config.clone();
    other_protocol.protocol = ProviderProtocol::OpenAiResponses;
    for target in [moved, other_provider, other_protocol] {
        let body = chat_body(&target, &transcript, None);
        let msg = &body["messages"][1];
        for field in [
            "reasoning_content",
            "reasoning_details",
            "reasoning",
            "reasoning_summary",
        ] {
            assert!(msg.get(field).is_none(), "{field} leaked across origins");
        }
        // The portable part of the turn is intact.
        assert_eq!(msg["tool_calls"][0]["function"]["arguments"], "{\"p\":1}");
    }
    // A Responses-origin turn is never replayed through the chat encoder either.
    let mut responses_turn = assistant("x");
    responses_turn.reasoning_opaque = Some(ReasoningOpaque::OpenAiResponses {
        origin: config.model_origin(),
        output_items: vec![json!({"type": "reasoning"})],
    });
    let body = chat_body(&config, &[responses_turn], None);
    assert!(body["messages"][0].get("reasoning").is_none());
    assert_eq!(body["messages"][0]["content"], "x");
}

#[test]
fn chat_encodes_images_as_parts_and_empty_reasoning_content_is_omitted() {
    let mut config = chat_config("http://unused");
    config.supports_vision = true;
    let mut with_image = user("look");
    with_image.parts.push(ContentPart::ImageUrl {
        url: "data:image/png;base64,AAAA".to_owned(),
        detail: Some("low".to_owned()),
    });
    let mut thought = assistant("done");
    thought.reasoning_opaque = Some(ReasoningOpaque::OpenAiChat {
        origin: config.model_origin(),
        reasoning_content: Some(String::new()),
        reasoning_details: None,
        reasoning: None,
        reasoning_summary: None,
    });

    let turns = [system("s"), with_image, thought];
    let body = chat_body(&config, &turns, None);
    assert_eq!(body["messages"][0]["content"], "s");
    assert_eq!(
        body["messages"][1]["content"],
        json!([
            {"type": "text", "text": "look"},
            {"type": "image_url", "image_url": {"url": "data:image/png;base64,AAAA", "detail": "low"}}
        ])
    );
    assert!(body["messages"][2].get("reasoning_content").is_none());

    config.supports_vision = false;
    let body = chat_body(&config, &turns, None);
    assert_eq!(body["messages"][1]["content"], "look");
    assert!(turns[1].has_images());
}

#[test]
fn chat_output_cap_is_explicit_only() {
    let config = chat_config("http://unused");
    assert!(
        chat_body(&config, &[user("x")], None)
            .get("max_tokens")
            .is_none()
    );
    assert!(
        chat_body(&config, &[user("x")], Some(0))
            .get("max_tokens")
            .is_none()
    );
    assert_eq!(chat_body(&config, &[user("x")], Some(64))["max_tokens"], 64);
}

#[test]
fn chat_effort_and_budget_parameters_use_their_dotted_paths() {
    let mut config = chat_config("http://unused");
    config.reasoning_kind = ReasoningControlKind::Effort;
    config.effort = "high".to_owned();
    config.effort_parameter = "reasoning.effort".to_owned();
    config.effort_value = Some(json!("high"));
    assert_eq!(
        chat_body(&config, &[user("x")], None)["reasoning"]["effort"],
        "high"
    );

    // An effort without a resolved wire value sends nothing.
    config.effort_value = None;
    assert!(
        chat_body(&config, &[user("x")], None)
            .get("reasoning")
            .is_none()
    );

    // Budget models substitute `$budget` anywhere in their mapping template.
    let mut budget = chat_config("http://unused");
    budget.reasoning_kind = ReasoningControlKind::Budget;
    budget.reasoning_budget = 2048;
    budget.effort_parameter = "thinking".to_owned();
    budget.effort_mapping.insert(
        "budget".to_owned(),
        json!({"type": "enabled", "budget_tokens": "$budget", "nested": ["$budget", "keep"]}),
    );
    assert_eq!(
        chat_body(&budget, &[user("x")], None)["thinking"],
        json!({"type": "enabled", "budget_tokens": 2048, "nested": [2048, "keep"]})
    );
    // Without a template the raw budget is sent.
    budget.effort_mapping.clear();
    assert_eq!(chat_body(&budget, &[user("x")], None)["thinking"], 2048);
}

// ── Responses wire encoding ─────────────────────────────────────────────────

fn responses_body(config: &ochi_llm::ProviderConfig, turns: &[CanonicalTurn]) -> Value {
    let req = TurnRequest {
        round_id: "r",
        turns,
        tools: &[],
        max_output_tokens: None,
        trace_ctx: TraceContext::default(),
    };
    build_responses_request_body(config, &config.model_origin(), &req, true)
}

#[test]
fn responses_replays_native_output_items_only_for_the_identical_origin() {
    let mut config = responses_config("http://unused");
    config.provider_id = Some(ProviderId::from_uuid(Uuid::from_u128(PROVIDER_A)));
    config.model_id = Some(ModelId::from_uuid(Uuid::from_u128(MODEL_A)));
    config.remote_model = "gpt-x".to_owned();

    let items = vec![
        json!({"type": "reasoning", "id": "rs-1", "encrypted_content": "enc-blob"}),
        json!({"type": "message", "id": "m1", "phase": "final_answer",
            "content": [{"type": "output_text", "text": "4"}]}),
        json!({"type": "function_call", "call_id": "c1", "name": "read", "arguments": "{}"}),
    ];
    let mut turn = assistant("4");
    turn.tool_calls = vec![ToolCallSpec {
        id: "c1".to_owned(),
        name: "read".to_owned(),
        arguments: "{}".to_owned(),
    }];
    turn.reasoning_opaque = Some(ReasoningOpaque::OpenAiResponses {
        origin: config.model_origin(),
        output_items: items.clone(),
    });
    let transcript = [user("2+2?"), turn];

    // Same origin: the native items are injected verbatim, with no duplicate tool call.
    let same = responses_body(&config, &transcript);
    let input = same["input"].as_array().cloned().unwrap_or_default();
    assert_eq!(input.len(), 1 + items.len());
    assert_eq!(&input[1..], items.as_slice());

    // Different model: only portable content remains, no encrypted state.
    let mut moved = config.clone();
    "gpt-y".clone_into(&mut moved.remote_model);
    let body = responses_body(&moved, &transcript);
    let text = body.to_string();
    assert!(
        !text.contains("enc-blob"),
        "encrypted reasoning leaked: {text}"
    );
    assert!(!text.contains("rs-1"));
    let input = body["input"].as_array().cloned().unwrap_or_default();
    assert_eq!(input.len(), 3);
    assert_eq!(input[1]["role"], "assistant");
    assert_eq!(input[2]["type"], "function_call");
    assert_eq!(input[2]["call_id"], "c1");
}

#[test]
fn a_chat_origin_turn_is_not_replayed_through_the_responses_encoder() {
    let config = responses_config("http://unused");
    let mut chat_origin = config.model_origin();
    chat_origin.protocol = ProviderProtocol::OpenAi;
    let turn = assistant_with(chat_opaque(chat_origin));

    let body = responses_body(&config, &[turn]);
    let input = body["input"].as_array().cloned().unwrap_or_default();
    assert_eq!(input.len(), 1);
    assert_eq!(input[0]["role"], "assistant");
    assert!(!body.to_string().contains("because"));
}

#[test]
fn responses_encodes_images_and_skips_empty_text() {
    let mut config = responses_config("http://unused");
    config.supports_vision = true;
    let mut turn = user("see");
    turn.parts.push(ContentPart::text(""));
    turn.parts
        .push(ContentPart::image_url("data:image/png;base64,AAAA"));
    let turns = [turn, CanonicalTurn::text(CanonicalRole::Assistant, "")];
    let body = responses_body(&config, &turns);
    let input = body["input"].as_array().cloned().unwrap_or_default();
    assert_eq!(input.len(), 1, "a turn with no content is dropped");
    assert_eq!(
        input[0]["content"],
        json!([
            {"type": "input_text", "text": "see"},
            {"type": "input_image", "image_url": "data:image/png;base64,AAAA"}
        ])
    );

    config.supports_vision = false;
    let body = responses_body(&config, &turns);
    assert_eq!(
        body["input"][0]["content"],
        json!([{"type": "input_text", "text": "see"}])
    );
    assert!(turns[0].has_images());
}

// ── Protocol building blocks ────────────────────────────────────────────────

#[test]
fn public_text_phase_depends_on_wire_phase_then_tool_availability() {
    assert_eq!(
        public_text_phase(Some("commentary"), false),
        TextPhase::Commentary
    );
    assert_eq!(
        public_text_phase(Some("commentary"), true),
        TextPhase::Commentary
    );
    assert_eq!(
        public_text_phase(Some("final_answer"), true),
        TextPhase::Final
    );
    assert_eq!(public_text_phase(None, false), TextPhase::Final);
    assert_eq!(public_text_phase(None, true), TextPhase::Pending);
    assert_eq!(
        public_text_phase(Some("unknown-phase"), true),
        TextPhase::Pending
    );
}

#[test]
fn tool_call_assembler_orders_by_index_and_concatenates_fragments() -> TestResult {
    let mut asm = ToolCallAssembler::default();
    asm.push_delta(
        Some(5),
        Some("c5"),
        Some("function"),
        Some("wri"),
        Some("{\"a\""),
    )?;
    asm.push_delta(Some(0), Some("c0"), None, Some("read"), Some("{}"))?;
    asm.push_delta(Some(5), None, Some(""), Some("te"), Some(":1}"))?;
    let calls = asm.finalize()?;
    assert_eq!(
        calls,
        vec![
            ToolCallSpec {
                id: "c0".to_owned(),
                name: "read".to_owned(),
                arguments: "{}".to_owned()
            },
            ToolCallSpec {
                id: "c5".to_owned(),
                name: "write".to_owned(),
                arguments: "{\"a\":1}".to_owned()
            },
        ]
    );
    // Re-announcing the same id on the same index is harmless.
    let mut again = ToolCallAssembler::default();
    again.push_delta(Some(0), Some("c0"), None, Some("read"), None)?;
    again.push_delta(Some(0), Some("c0"), None, None, Some("{}"))?;
    assert_eq!(again.finalize()?[0].arguments, "{}");
    // Nothing assembled is a valid (empty) result.
    assert_eq!(
        ToolCallAssembler::default().finalize()?,
        Vec::<ToolCallSpec>::new()
    );
    Ok(())
}

#[test]
fn sse_line_buffer_handles_split_chunks_crlf_and_split_utf8() {
    let mut buf = SseLineBuffer::default();
    let payload = "data: 你好\r\n\r\ndata: tail";
    let bytes = payload.as_bytes();
    let mut lines = Vec::new();
    // Feed one byte at a time so multi-byte code points are split across pushes.
    for byte in bytes {
        lines.extend(buf.push(std::slice::from_ref(byte)));
    }
    assert_eq!(lines, vec!["data: 你好".to_owned(), String::new()]);
    assert_eq!(buf.finish().as_deref(), Some("data: tail"));
    assert_eq!(buf.finish(), None, "finish drains the buffer");

    let mut mixed = SseLineBuffer::default();
    assert_eq!(
        mixed.push(b"a\nb\r\nc"),
        vec!["a".to_owned(), "b".to_owned()]
    );
    assert_eq!(mixed.push(b"\r\n"), vec!["c".to_owned()]);

    // A lone trailing `\r` at EOF is stripped; invalid UTF-8 never panics.
    let mut tail = SseLineBuffer::default();
    assert_eq!(tail.push(b"x\xff\r"), Vec::<String>::new());
    assert_eq!(tail.finish().as_deref(), Some("x\u{fffd}"));
}

#[test]
fn merge_usage_is_additive_saturating_and_tracks_missing_fields() {
    let mut total: Option<TokenUsage> = None;
    merge_usage(&mut total, None);
    assert_eq!(total, None);

    merge_usage(
        &mut total,
        Some(&TokenUsage {
            input_tokens: Some(10),
            output_tokens: Some(2),
            ..TokenUsage::default()
        }),
    );
    merge_usage(
        &mut total,
        Some(&TokenUsage {
            input_tokens: Some(5),
            cached_tokens: Some(3),
            reasoning_tokens: Some(u64::MAX),
            ..TokenUsage::default()
        }),
    );
    merge_usage(
        &mut total,
        Some(&TokenUsage {
            reasoning_tokens: Some(9),
            ..TokenUsage::default()
        }),
    );
    assert_eq!(
        total,
        Some(TokenUsage {
            input_tokens: Some(15),
            output_tokens: Some(2),
            total_tokens: None,
            cached_tokens: Some(3),
            reasoning_tokens: Some(u64::MAX),
        })
    );
}

#[test]
fn dotted_parameters_create_and_replace_nested_objects() {
    let mut root = Map::new();
    set_dotted_parameter(&mut root, "reasoning.effort", json!("high"));
    set_dotted_parameter(&mut root, "reasoning.summary", json!("auto"));
    set_dotted_parameter(&mut root, "top", json!(1));
    set_dotted_parameter(&mut root, "", json!("ignored"));
    assert_eq!(
        Value::Object(root.clone()),
        json!({"reasoning": {"effort": "high", "summary": "auto"}, "top": 1})
    );
    // A scalar in the way is replaced by an object rather than panicking.
    set_dotted_parameter(&mut root, "top.inner", json!(true));
    assert_eq!(root["top"], json!({"inner": true}));
}

#[test]
fn json_headers_authenticate_and_apply_custom_headers() -> TestResult {
    let mut config = chat_config("http://unused");
    config.headers.insert("X-Relay".to_owned(), "a".to_owned());
    let headers = build_json_headers(&config, "text/event-stream")?;
    assert_eq!(
        headers["authorization"],
        format!("Bearer {TEST_API_KEY}").as_str()
    );
    assert_eq!(headers["accept"], "text/event-stream");
    assert_eq!(headers["content-type"], "application/json");
    assert_eq!(headers["x-relay"], "a");

    config.api_key.clear();
    assert!(
        build_json_headers(&config, "application/json")?
            .get("authorization")
            .is_none()
    );

    config
        .headers
        .insert("bad header".to_owned(), "x".to_owned());
    assert_eq!(
        build_json_headers(&config, "application/json")
            .err()
            .map(|e| e.class),
        Some(ModelErrorClass::Configuration)
    );
    Ok(())
}

// ── Provider configuration ──────────────────────────────────────────────────

#[test]
fn provider_config_validation_and_normalisation() {
    let mut config = chat_config("http://host/v1///");
    assert_eq!(config.normalized_base_url(), "http://host/v1");
    assert!(config.validate_credentials().is_ok());

    config.api_key.clear();
    assert!(
        config.validate_credentials().is_err(),
        "key required by default"
    );
    config.allow_no_key = true;
    assert!(config.validate_credentials().is_ok());

    config.remote_model = "   ".to_owned();
    assert!(config.validate_credentials().is_err());
    config.remote_model = "m".to_owned();
    config.base_url = "///".to_owned();
    assert!(config.validate_credentials().is_err());

    let mut timed = chat_config("http://host");
    timed.timeout_seconds = 0;
    assert_eq!(timed.timeout(), DEFAULT_PROVIDER_TIMEOUT);
    timed.timeout_seconds = 7;
    assert_eq!(timed.timeout(), Duration::from_secs(7));
}

#[test]
fn provider_config_debug_never_prints_the_api_key() {
    let config = chat_config("http://host");
    let printed = format!("{config:?}");
    assert!(!printed.contains(TEST_API_KEY));
    assert!(printed.contains("has_api_key"));
}

#[test]
fn auxiliary_config_prefers_the_cheapest_effort_and_drops_the_budget() {
    let mut config = chat_config("http://host");
    config.effort = "high".to_owned();
    config.effort_value = Some(json!("high"));
    config.reasoning_kind = ReasoningControlKind::Budget;
    config.reasoning_budget = 8000;
    config.reasoning_budget_min = 1024;
    config.effort_mapping.insert("low".to_owned(), json!("low"));
    config
        .effort_mapping
        .insert("minimal".to_owned(), json!("minimal"));

    let aux = config.for_auxiliary();
    // `low` outranks `minimal` in the relay-friendly preference order.
    assert_eq!(aux.effort, "low");
    assert_eq!(aux.effort_value, Some(json!("low")));
    assert_eq!(aux.reasoning_budget, 1024);
    // The main-turn config is untouched.
    assert_eq!(config.effort, "high");
    assert_eq!(config.reasoning_budget, 8000);

    let mut plain = chat_config("http://host");
    plain.effort = "high".to_owned();
    plain.effort_value = Some(json!("high"));
    let aux = plain.for_auxiliary();
    assert!(aux.effort.is_empty() && aux.effort_value.is_none());
}
