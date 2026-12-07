//! Context budget thresholds (70% trigger / 55% target), the 16 384-token
//! unknown-window fallback, `ContextUsageAnchor` calibration (and when it is
//! invalidated), plus the compaction engine's continuity guarantees.

mod common;

use common::{
    MockResponse, MockServer, TestResult, assistant, chat_config, collect_diagnostics, lock,
    system, tool_def, user,
};
use ochi_llm::{
    CONTINUITY_MESSAGE_LIMIT, CONTINUITY_RESOURCE_LIMIT, CONTINUITY_TOKEN_BUDGET, CanonicalRole,
    CanonicalTurn, ContentPart, ContextBudget, ContextUsageAnchor, ESTIMATED_IMAGE_TOKENS,
    EstimateSource, LlmClient, ModelErrorClass, ProviderConfig, ReasoningOpaque, ToolCallSpec,
    TraceContext, TurnProvenance, UNKNOWN_CONTEXT_WINDOW, bounded_excerpt, compact_turns,
    compaction_continuity_notes, context_output_reserve, deterministic_summary_within,
    effective_context_window, estimate_text_tokens, estimate_tool_tokens, estimate_turn_tokens,
    is_valid_tool_boundary, token_excerpt, user_continuity_notes, validate_context_config,
};
use ochi_protocol::domain::{ProviderProtocol, ReasoningControlKind, TokenUsage};
use serde_json::{Value, json};

fn config_with_window(window: u32) -> ProviderConfig {
    let mut config = chat_config("http://unused");
    config.context_window = window;
    config
}

fn usage(input: u64) -> TokenUsage {
    TokenUsage {
        input_tokens: Some(input),
        ..TokenUsage::default()
    }
}

fn evaluate(config: &ProviderConfig, history: &[CanonicalTurn]) -> ContextBudget {
    ContextUsageAnchor::evaluate_budget(None, config, history, &[], &[])
}

// ── Window & thresholds ─────────────────────────────────────────────────────

#[test]
fn unknown_window_falls_back_to_a_conservative_16384() {
    let config = config_with_window(0);
    assert_eq!(UNKNOWN_CONTEXT_WINDOW, 16_384);
    assert_eq!(effective_context_window(&config), 16_384);

    let budget = evaluate(&config, &[]);
    assert!(budget.unknown_window);
    assert_eq!(budget.window, 16_384);
    assert_eq!(budget.output_reserve_tokens, 4_096);
    assert_eq!(budget.limit_input_tokens, 11_468, "70% of 16384");
    assert_eq!(budget.target_input_tokens, 9_011, "55% of 16384");

    let known = evaluate(&config_with_window(32_000), &[]);
    assert!(!known.unknown_window);
}

#[test]
fn compaction_triggers_at_70_percent_and_targets_55_percent() {
    let budget = evaluate(&config_with_window(100_000), &[]);
    assert_eq!(budget.window, 100_000);
    assert_eq!(budget.output_reserve_tokens, 25_000);
    assert_eq!(budget.limit_input_tokens, 70_000);
    assert_eq!(budget.target_input_tokens, 55_000);
    assert_eq!(budget.estimate_source, EstimateSource::Heuristic);
    assert_eq!(budget.usage_anchor_tokens, None);
}

#[test]
fn thresholds_never_exceed_what_the_output_reserve_leaves_for_input() {
    // A large thinking budget reserves most of a small window for output.
    let mut config = config_with_window(10_000);
    config.reasoning_kind = ReasoningControlKind::Budget;
    config.reasoning_budget = 6_000;
    assert_eq!(context_output_reserve(&config), 7_024);
    let budget = evaluate(&config, &[]);
    assert_eq!(budget.limit_input_tokens, 10_000 - 7_024 - 256);
    assert_eq!(budget.target_input_tokens, 10_000 - 7_024 - 256);

    // A known output capability caps the reserve, never raises it.
    let mut capped = config_with_window(100_000);
    capped.output_token_limit = 4_000;
    assert_eq!(context_output_reserve(&capped), 4_000);
    assert_eq!(evaluate(&capped, &[]).limit_input_tokens, 70_000);
}

#[test]
fn context_config_validation_rejects_impossible_reservations() {
    assert!(validate_context_config(&config_with_window(32_000)).is_ok());

    // Output limit must exceed the thinking budget.
    let mut config = config_with_window(32_000);
    config.reasoning_kind = ReasoningControlKind::Budget;
    config.reasoning_budget = 4_000;
    config.output_token_limit = 4_000;
    let diagnostics = collect_diagnostics(&mut config);
    let err = validate_context_config(&config).err();
    assert_eq!(err.map(|e| e.class), Some(ModelErrorClass::Configuration));
    assert_eq!(lock(&diagnostics).len(), 1);
    assert_eq!(lock(&diagnostics)[0].kind, "request_failed");

    // The thinking reservation must leave input space.
    let mut tight = config_with_window(2_000);
    tight.reasoning_kind = ReasoningControlKind::Budget;
    tight.reasoning_budget = 1_900;
    assert_eq!(
        validate_context_config(&tight).err().map(|e| e.class),
        Some(ModelErrorClass::Configuration)
    );

    // A non-budget model ignores a stale budget value entirely.
    let mut effort = config_with_window(2_000);
    effort.reasoning_kind = ReasoningControlKind::Effort;
    effort.reasoning_budget = 1_900;
    assert!(validate_context_config(&effort).is_ok());
}

// ── Estimators ──────────────────────────────────────────────────────────────

#[test]
fn text_estimate_counts_cjk_per_character_and_ascii_per_three() {
    assert_eq!(estimate_text_tokens(""), 0);
    assert_eq!(estimate_text_tokens("a"), 1);
    assert_eq!(estimate_text_tokens("abc"), 1);
    assert_eq!(estimate_text_tokens("abcd"), 2);
    assert_eq!(estimate_text_tokens("你好"), 2);
    assert_eq!(estimate_text_tokens("ab你"), 2);
    assert_eq!(estimate_text_tokens("🙂"), 1, "one scalar value, one token");
}

#[test]
fn turn_estimates_include_images_tool_calls_and_protocol_specific_reasoning() {
    let plain = user("abcdef");
    assert_eq!(
        estimate_turn_tokens(&plain, ProviderProtocol::OpenAi),
        12 + 2
    );

    let mut with_image = user("");
    with_image
        .parts
        .push(ochi_llm::ContentPart::image_url("data:image/png;base64,AA"));
    assert_eq!(
        estimate_turn_tokens(&with_image, ProviderProtocol::OpenAi),
        12 + ESTIMATED_IMAGE_TOKENS,
        "the image data URL itself is not counted"
    );

    let mut calling = assistant("");
    calling.tool_calls = vec![ToolCallSpec {
        id: "abc".to_owned(),
        name: "read".to_owned(),
        arguments: "{}".to_owned(),
    }];
    // 12 base + id(1) + name(2) + args(1) + 12 per call.
    assert_eq!(
        estimate_turn_tokens(&calling, ProviderProtocol::OpenAi),
        12 + 1 + 2 + 1 + 12
    );
    let mut result = CanonicalTurn::tool_result("abc", "");
    result.parts.clear();
    assert_eq!(
        estimate_turn_tokens(&result, ProviderProtocol::OpenAi),
        12 + 1
    );

    // Chat reasoning replays only count on the chat protocol; Responses output
    // items replace the whole turn estimate on the Responses protocol.
    let config = chat_config("http://unused");
    let mut thinking = assistant("ok");
    thinking.reasoning_opaque = Some(ReasoningOpaque::OpenAiChat {
        origin: config.model_origin(),
        reasoning_content: Some("x".repeat(300)),
        reasoning_details: None,
        reasoning: None,
        reasoning_summary: None,
    });
    let chat = estimate_turn_tokens(&thinking, ProviderProtocol::OpenAi);
    assert_eq!(chat, 12 + 1 + 100);
    assert_eq!(
        estimate_turn_tokens(&thinking, ProviderProtocol::OpenAiResponses),
        12 + 1
    );

    let mut native = assistant("ignored");
    native.reasoning_opaque = Some(ReasoningOpaque::OpenAiResponses {
        origin: config.model_origin(),
        output_items: vec![json!({"type": "message", "text": "x".repeat(300)})],
    });
    assert!(estimate_turn_tokens(&native, ProviderProtocol::OpenAiResponses) > 100);
    assert_eq!(
        estimate_turn_tokens(&native, ProviderProtocol::OpenAi),
        12 + 3
    );
}

#[test]
fn tool_schema_estimate_is_zero_without_tools_and_grows_per_tool() {
    assert_eq!(estimate_tool_tokens(&[]), 0);
    let one = estimate_tool_tokens(&[tool_def("read")]);
    let two = estimate_tool_tokens(&[tool_def("read"), tool_def("write")]);
    assert!(one > 8);
    assert!(two > one + 8);
}

#[test]
fn budget_separates_system_history_tools_and_dynamic_tokens() {
    let config = config_with_window(32_000);
    let history = [system("sys prompt"), user("question"), assistant("answer")];
    let dynamic = [user("today is Tuesday")];
    let tools = [tool_def("read")];
    let budget = ContextUsageAnchor::evaluate_budget(None, &config, &history, &dynamic, &tools);

    let p = config.protocol;
    assert_eq!(budget.system_tokens, estimate_turn_tokens(&history[0], p));
    assert_eq!(
        budget.history_tokens,
        estimate_turn_tokens(&history[1], p) + estimate_turn_tokens(&history[2], p)
    );
    assert_eq!(budget.dynamic_tokens, estimate_turn_tokens(&dynamic[0], p));
    assert_eq!(budget.tool_tokens, estimate_tool_tokens(&tools));
    assert_eq!(
        budget.heuristic_input_tokens,
        budget.system_tokens + budget.history_tokens + budget.tool_tokens + budget.dynamic_tokens
    );
    assert_eq!(budget.input_tokens, budget.heuristic_input_tokens);
}

// ── ContextUsageAnchor ──────────────────────────────────────────────────────

fn conversation() -> Vec<CanonicalTurn> {
    vec![
        system("You are helpful."),
        user("Summarise the attached report in detail."),
        assistant("Here is the summary of the report you asked about."),
    ]
}

fn with_anchor(
    config: &ProviderConfig,
    history: &[CanonicalTurn],
    dynamic: &[CanonicalTurn],
    tools: &[ochi_llm::ToolDefinition],
) -> Option<ContextUsageAnchor> {
    ContextUsageAnchor::record(config, history, dynamic, tools, &usage(1_000))
}

fn evaluate_with(
    anchor: Option<&ContextUsageAnchor>,
    config: &ProviderConfig,
    history: &[CanonicalTurn],
    dynamic: &[CanonicalTurn],
    tools: &[ochi_llm::ToolDefinition],
) -> ContextBudget {
    ContextUsageAnchor::evaluate_budget(anchor, config, history, dynamic, tools)
}

#[test]
fn anchor_requires_a_positive_provider_input_count() {
    let config = config_with_window(32_000);
    let history = conversation();
    assert!(
        ContextUsageAnchor::record(&config, &history, &[], &[], &TokenUsage::default()).is_none()
    );
    assert!(ContextUsageAnchor::record(&config, &history, &[], &[], &usage(0)).is_none());
    assert!(ContextUsageAnchor::record(&config, &history, &[], &[], &usage(5)).is_some());
}

#[test]
fn anchor_uses_actual_input_and_estimates_only_the_growth() {
    let config = config_with_window(32_000);
    let history = conversation();
    let anchor = with_anchor(&config, &history, &[], &[]);

    // Unchanged input: exactly the provider's number, whatever the heuristic says.
    let same = evaluate_with(anchor.as_ref(), &config, &history, &[], &[]);
    assert_eq!(same.estimate_source, EstimateSource::ProviderUsage);
    assert_eq!(same.usage_anchor_tokens, Some(1_000));
    assert_eq!(same.input_tokens, 1_000);
    assert_ne!(same.heuristic_input_tokens, 1_000);

    // Appended turns add their heuristic cost plus 10% tokenizer headroom.
    let mut grown = history.clone();
    grown.push(user(&"another question about the report ".repeat(20)));
    grown.push(assistant("and its answer"));
    let growth = estimate_turn_tokens(&grown[3], config.protocol)
        + estimate_turn_tokens(&grown[4], config.protocol);
    let budget = evaluate_with(anchor.as_ref(), &config, &grown, &[], &[]);
    assert_eq!(budget.estimate_source, EstimateSource::ProviderUsage);
    assert_eq!(budget.input_tokens, 1_000 + growth + growth.div_ceil(10));
    assert_eq!(budget.usage_anchor_tokens, Some(1_000));
}

#[test]
fn anchor_is_invalidated_by_any_change_to_the_measured_input() {
    let config = config_with_window(32_000);
    let history = conversation();
    let tools = [tool_def("read")];
    let dynamic = [user("workspace: 3 files")];
    let anchor = with_anchor(&config, &history, &dynamic, &tools);
    assert!(anchor.is_some());
    let live = |cfg: &ProviderConfig,
                h: &[CanonicalTurn],
                d: &[CanonicalTurn],
                t: &[ochi_llm::ToolDefinition]| {
        evaluate_with(anchor.as_ref(), cfg, h, d, t).estimate_source
    };
    assert_eq!(
        live(&config, &history, &dynamic, &tools),
        EstimateSource::ProviderUsage
    );

    // An edited earlier turn (history prefix).
    let mut edited = history.clone();
    edited[1] = user("Summarise a different report.");
    assert_eq!(
        live(&config, &edited, &dynamic, &tools),
        EstimateSource::Heuristic
    );

    // History shorter than what was measured.
    assert_eq!(
        live(&config, &history[..2], &dynamic, &tools),
        EstimateSource::Heuristic
    );

    // Tool set changes.
    assert_eq!(
        live(
            &config,
            &history,
            &dynamic,
            &[tool_def("read"), tool_def("write")]
        ),
        EstimateSource::Heuristic
    );
    assert_eq!(
        live(&config, &history, &dynamic, &[]),
        EstimateSource::Heuristic
    );

    // Dynamic context changes content.
    assert_eq!(
        live(&config, &history, &[user("workspace: 4 files")], &tools),
        EstimateSource::Heuristic
    );

    // Model identity changes: remote model, base URL, protocol, effort.
    let mut other = config.clone();
    "other-model".clone_into(&mut other.remote_model);
    assert_eq!(
        live(&other, &history, &dynamic, &tools),
        EstimateSource::Heuristic
    );
    let mut moved = config.clone();
    "http://elsewhere".clone_into(&mut moved.base_url);
    assert_eq!(
        live(&moved, &history, &dynamic, &tools),
        EstimateSource::Heuristic
    );
    let mut proto = config.clone();
    proto.protocol = ProviderProtocol::OpenAiResponses;
    assert_eq!(
        live(&proto, &history, &dynamic, &tools),
        EstimateSource::Heuristic
    );
    let mut effort = config.clone();
    "high".clone_into(&mut effort.effort);
    effort.effort_value = Some(json!("high"));
    assert_eq!(
        live(&effort, &history, &dynamic, &tools),
        EstimateSource::Heuristic
    );

    // A trailing-slash difference is the same endpoint, so it stays anchored.
    let mut slash = config.clone();
    slash.base_url = format!("{}/", config.base_url);
    assert_eq!(
        live(&slash, &history, &dynamic, &tools),
        EstimateSource::ProviderUsage
    );
}

#[test]
fn a_changing_clock_does_not_invalidate_a_semantic_anchor() {
    let config = config_with_window(32_000);
    let history = conversation();
    let mut at_noon = user("Current time: 12:00:00\nworkspace: 3 files");
    at_noon.context_signature = Some("workspace:3-files".to_owned());
    let anchor = with_anchor(&config, &history, std::slice::from_ref(&at_noon), &[]);

    // Same semantic signature, different rendered clock text.
    let mut later = user("Current time: 12:00:07\nworkspace: 3 files");
    later.context_signature = Some("workspace:3-files".to_owned());
    let stable = evaluate_with(
        anchor.as_ref(),
        &config,
        &history,
        std::slice::from_ref(&later),
        &[],
    );
    assert_eq!(stable.estimate_source, EstimateSource::ProviderUsage);

    // A genuinely different signature does invalidate it.
    let mut changed = later.clone();
    changed.context_signature = Some("workspace:4-files".to_owned());
    let invalid = evaluate_with(anchor.as_ref(), &config, &history, &[changed], &[]);
    assert_eq!(invalid.estimate_source, EstimateSource::Heuristic);

    // An empty signature falls back to hashing the full content.
    let mut unsigned = at_noon.clone();
    unsigned.context_signature = Some(String::new());
    let anchor = with_anchor(&config, &history, std::slice::from_ref(&unsigned), &[]);
    let mut other_clock = unsigned.clone();
    other_clock.parts = vec![ochi_llm::ContentPart::text("Current time: 12:00:07")];
    assert_eq!(
        evaluate_with(anchor.as_ref(), &config, &history, &[other_clock], &[]).estimate_source,
        EstimateSource::Heuristic
    );
}

#[test]
fn the_client_keeps_its_anchor_run_local_and_ignores_unusable_usage() -> TestResult {
    let config = config_with_window(32_000);
    let history = conversation();
    let mut client = LlmClient::new(config)?;
    assert!(client.usage_anchor().is_none());
    let before = client.evaluate_budget(&history, &[], &[]);
    assert_eq!(before.estimate_source, EstimateSource::Heuristic);

    client.record_usage_anchor(&history, &[], &[], &usage(900));
    assert!(client.usage_anchor().is_some());
    assert_eq!(client.evaluate_budget(&history, &[], &[]).input_tokens, 900);

    // Usage without an input count keeps the previous measurement.
    client.record_usage_anchor(&history, &[], &[], &TokenUsage::default());
    assert_eq!(client.evaluate_budget(&history, &[], &[]).input_tokens, 900);

    // A different client has no anchor: measurements never leak across runs.
    let other = LlmClient::new(config_with_window(32_000))?;
    assert!(other.usage_anchor().is_none());
    Ok(())
}

// ── Compaction fixtures ─────────────────────────────────────────────────────

/// `system` + `pairs` × (user, assistant); every turn carries its index as `seq`.
fn long_history(pairs: usize, chars: usize) -> Vec<CanonicalTurn> {
    let mut turns = vec![system("You are a careful assistant.")];
    for i in 0..pairs {
        turns.push(user(&format!(
            "user message {i}: {}",
            "lorem ipsum dolor ".repeat(chars / 18)
        )));
        turns.push(assistant(&format!(
            "assistant reply {i}: {}",
            "sit amet elit ".repeat(chars / 14)
        )));
    }
    number(turns)
}

fn number(mut turns: Vec<CanonicalTurn>) -> Vec<CanonicalTurn> {
    for (i, turn) in turns.iter_mut().enumerate() {
        turn.seq = Some(i64::try_from(i).unwrap_or(i64::MAX));
    }
    turns
}

fn summary_response(text: &str) -> MockResponse {
    MockResponse::json(
        200,
        &json!({
            "choices": [{"message": {"role": "assistant", "content": text}, "finish_reason": "stop"}],
            "usage": {"prompt_tokens": 50, "completion_tokens": 10, "total_tokens": 60}
        }),
    )
}

/// Main model with a small window so ~8k tokens of history must be compacted.
fn small_window_config() -> ProviderConfig {
    config_with_window(8_000)
}

fn roomy_aux(base_url: &str) -> ProviderConfig {
    let mut aux = chat_config(base_url);
    aux.context_window = 128_000;
    aux
}

async fn compact(
    config: &ProviderConfig,
    aux: Option<&ProviderConfig>,
    history: &[CanonicalTurn],
    previous: Option<i64>,
    force: bool,
) -> Result<ochi_llm::CompactionOutcome, ochi_llm::ContextBudgetError> {
    compact_turns(
        config,
        aux,
        None,
        history,
        &[],
        &[],
        previous,
        force,
        TraceContext::default(),
        None,
    )
    .await
}

#[tokio::test]
async fn history_under_the_limit_is_left_alone() -> TestResult {
    let server = MockServer::always(summary_response("unused")).await?;
    let config = small_window_config();
    let aux = roomy_aux(&server.base_url());
    let history = long_history(3, 200);

    let outcome = compact(&config, Some(&aux), &history, None, false).await?;
    assert!(!outcome.compacted);
    assert!(outcome.record.is_none());
    assert!(outcome.summary_usage.is_none());
    assert_eq!(outcome.projected, history);
    assert!(outcome.budget.input_tokens <= outcome.budget.limit_input_tokens);
    assert_eq!(
        server.request_count(),
        0,
        "no auxiliary call below the trigger"
    );
    Ok(())
}

#[tokio::test]
async fn over_the_limit_folds_old_turns_and_keeps_the_recent_tail_verbatim() -> TestResult {
    let server = MockServer::always(summary_response("Short summary of the earlier work.")).await?;
    let mut config = small_window_config();
    let diagnostics = collect_diagnostics(&mut config);
    let aux = roomy_aux(&server.base_url());
    let mut history = long_history(20, 600);
    let attachment = "data:image/png;base64,cHJpdmF0ZSBmaXh0dXJl";
    history[1].parts.push(ContentPart::image_url(attachment));
    let canonical = history.clone();

    let initial = evaluate(&config, &history);
    assert!(
        initial.input_tokens > initial.limit_input_tokens,
        "fixture must trigger compaction"
    );

    let outcome = compact(&config, Some(&aux), &history, Some(5), false).await?;
    assert!(outcome.compacted);
    // Canonical history is never mutated.
    assert_eq!(history, canonical);

    let projected = &outcome.projected;
    assert_eq!(projected[0], history[0], "system prompt stays first");
    assert_eq!(projected[1].role, CanonicalRole::User);
    assert_eq!(projected[1].provenance, TurnProvenance::CompactionSummary);
    assert!(
        !projected[1].is_task_input(),
        "a summary is never a new user request"
    );
    assert_eq!(projected[2].role, CanonicalRole::Assistant);
    let tail = &projected[3..];
    assert!(!tail.is_empty() && tail.len() <= 12);
    assert_eq!(
        tail,
        &history[history.len() - tail.len()..],
        "recent tail is verbatim"
    );

    let record = outcome
        .record
        .as_ref()
        .ok_or("expected a compaction record")?;
    let first_kept = history.len() - tail.len();
    let first_kept_seq = history[first_kept].seq.ok_or("seq")?;
    assert_eq!(
        record.through_seq,
        first_kept_seq - 1,
        "everything before the tail is absorbed"
    );
    assert!(
        record
            .summary
            .contains("Short summary of the earlier work.")
    );
    assert!(projected[1].joined_text().contains(&record.summary));

    // The result is measurably smaller and inside the target.
    assert!(outcome.budget.input_tokens < initial.input_tokens);
    assert!(outcome.budget.input_tokens <= outcome.budget.target_input_tokens);
    assert_eq!(outcome.summary_usage.and_then(|u| u.total_tokens), Some(60));
    assert!(
        lock(&diagnostics)
            .iter()
            .any(|d| d.kind == "context_compacted" && d.class == "history_summary")
    );

    // The auxiliary call is bounded, non-streaming, and fed stripped, source-tagged JSON.
    assert_eq!(server.request_count(), 1);
    let body = server.requests()[0].json()?;
    assert!(!body.to_string().contains(attachment));
    assert_eq!(body["stream"], false);
    let cap = body["max_tokens"].as_u64().ok_or("max_tokens")?;
    assert!((128..=2048).contains(&cap), "summary cap {cap}");
    assert_eq!(body["messages"][0]["role"], "system");
    let payload: Value =
        serde_json::from_str(body["messages"][1]["content"].as_str().ok_or("payload")?)?;
    let entries = payload.as_array().ok_or("payload array")?;
    assert_eq!(entries.len(), first_kept - 1);
    assert_eq!(entries[0]["source"], "historical_user_statement");
    assert_eq!(entries[1]["source"], "historical_assistant");
    Ok(())
}

#[tokio::test]
async fn continuity_keeps_only_the_four_latest_human_requests_verbatim() -> TestResult {
    let server = MockServer::always(summary_response("Short summary of the earlier work.")).await?;
    let config = small_window_config();
    let aux = roomy_aux(&server.base_url());
    let history = long_history(20, 600);

    let outcome = compact(&config, Some(&aux), &history, None, false).await?;
    let summary = outcome.record.ok_or("expected a record")?.summary;

    // Users are the odd indices. Find which ones were folded.
    let folded: Vec<&CanonicalTurn> = history[1..history.len() - (outcome.projected.len() - 3)]
        .iter()
        .filter(|t| t.is_human_user_turn())
        .collect();
    assert!(
        folded.len() > CONTINUITY_MESSAGE_LIMIT,
        "fixture folds more than four requests"
    );
    assert_eq!(
        summary.matches("\"quoted_user_message\"").count(),
        CONTINUITY_MESSAGE_LIMIT
    );
    for recent in &folded[folded.len() - CONTINUITY_MESSAGE_LIMIT..] {
        let quoted = serde_json::to_string(&recent.joined_text())?;
        assert!(
            summary.contains(quoted.trim_matches('"')),
            "recent request lost: {}",
            recent.joined_text()
        );
    }
    for old in &folded[..folded.len() - CONTINUITY_MESSAGE_LIMIT] {
        assert!(
            !summary.contains(&old.joined_text()),
            "older request must be summarised, not quoted"
        );
    }
    Ok(())
}

#[tokio::test]
async fn unusable_auxiliary_summaries_fall_back_to_a_deterministic_one() -> TestResult {
    let history = {
        let mut turns = long_history(20, 600);
        turns[2] = assistant(
            "Saved the report to /data/report.csv and https://example.com/files/a.pdf, done.",
        );
        turns
    };
    let cases: Vec<(&str, MockResponse)> = vec![
        (
            "http error",
            MockResponse::json(400, &json!({"error": {"message": "bad"}})),
        ),
        ("empty", summary_response("   ")),
        (
            "truncated marker",
            summary_response("partial summary [truncated]"),
        ),
        ("oversized", summary_response(&"x ".repeat(20_000))),
    ];

    for (label, response) in cases {
        let server = MockServer::always(response).await?;
        let mut config = small_window_config();
        let diagnostics = collect_diagnostics(&mut config);
        let aux = roomy_aux(&server.base_url());

        let outcome = compact(&config, Some(&aux), &history, None, false).await?;
        assert!(outcome.compacted, "{label}");
        assert!(
            lock(&diagnostics)
                .iter()
                .any(|d| d.kind == "compaction_fallback"),
            "{label}"
        );
        let record = outcome.record.ok_or("record")?;
        // Original paths and links survive verbatim, never paraphrased.
        assert!(
            record.summary.contains("/data/report.csv"),
            "{label}: {}",
            record.summary
        );
        assert!(
            record.summary.contains("https://example.com/files/a.pdf"),
            "{label}"
        );
        assert!(
            outcome.budget.input_tokens <= outcome.budget.target_input_tokens,
            "{label}"
        );
    }
    Ok(())
}

#[tokio::test]
async fn auxiliary_model_with_too_small_a_window_is_skipped() -> TestResult {
    let server = MockServer::always(summary_response("never requested")).await?;
    let config = small_window_config();
    // The payload alone would not fit this auxiliary window.
    let mut aux = chat_config(&server.base_url());
    aux.context_window = 2_000;
    let outcome = compact(&config, Some(&aux), &long_history(20, 600), None, false).await?;
    assert!(outcome.compacted);
    assert_eq!(server.request_count(), 0);
    Ok(())
}

#[tokio::test]
async fn protected_input_that_cannot_fit_is_a_typed_budget_error() -> TestResult {
    let server = MockServer::always(summary_response("unused")).await?;
    let mut config = small_window_config();
    let diagnostics = collect_diagnostics(&mut config);
    let aux = roomy_aux(&server.base_url());
    // The current request alone is larger than the whole window.
    let history = number(vec![system("sys"), user(&"word ".repeat(30_000))]);

    let err = compact(&config, Some(&aux), &history, None, false)
        .await
        .err()
        .ok_or("expected a budget error")?;
    assert!(err.budget.input_tokens > err.budget.limit_input_tokens);
    assert!(
        err.to_string()
            .contains("cannot fit the current user input")
    );
    assert_eq!(server.request_count(), 0);
    assert!(
        lock(&diagnostics)
            .iter()
            .any(|d| d.kind == "context_budget_exceeded" && d.class == "protected_input")
    );
    Ok(())
}

#[tokio::test]
async fn forced_compaction_shrinks_even_below_the_trigger() -> TestResult {
    let server = MockServer::always(summary_response("Short summary of the earlier work.")).await?;
    let config = small_window_config();
    let aux = roomy_aux(&server.base_url());
    // ~4.8k tokens: below the 5.6k trigger, so an ordinary pass leaves it alone.
    let history = long_history(12, 560);
    let initial = evaluate(&config, &history);
    assert!(initial.input_tokens <= initial.limit_input_tokens);
    assert!(
        !compact(&config, Some(&aux), &history, None, false)
            .await?
            .compacted
    );

    // After an upstream context error, force a measurable shrink to 60%.
    let outcome = compact(&config, Some(&aux), &history, None, true).await?;
    assert!(outcome.compacted);
    assert!(outcome.budget.input_tokens < initial.input_tokens);
    assert!(outcome.budget.input_tokens <= initial.input_tokens * 6 / 10);
    Ok(())
}

fn tool_cycle(i: usize, output_chars: usize) -> Vec<CanonicalTurn> {
    let mut call = assistant(&format!("calling tool {i}"));
    call.tool_calls = vec![ToolCallSpec {
        id: format!("call-{i}"),
        name: "read".to_owned(),
        arguments: format!("{{\"path\":\"/data/f{i}.txt\"}}"),
    }];
    vec![
        user(&format!(
            "request {i}: {}",
            "please inspect the file ".repeat(output_chars / 90)
        )),
        call,
        CanonicalTurn::tool_result(
            format!("call-{i}"),
            "file body line ".repeat(output_chars / 15),
        ),
    ]
}

fn assert_tool_groups_intact(turns: &[CanonicalTurn]) {
    for (idx, turn) in turns.iter().enumerate() {
        if turn.role == CanonicalRole::Tool {
            let id = turn.tool_call_id.as_deref().unwrap_or_default();
            assert!(
                turns[..idx]
                    .iter()
                    .rev()
                    .any(|t| t.tool_calls.iter().any(|c| c.id == id)),
                "orphan tool result {id} at {idx}"
            );
        }
        for call in &turn.tool_calls {
            assert!(
                turns[idx + 1..]
                    .iter()
                    .any(|t| t.role == CanonicalRole::Tool
                        && t.tool_call_id.as_deref() == Some(call.id.as_str())),
                "tool call {} lost its result",
                call.id
            );
        }
    }
}

#[tokio::test]
async fn compaction_never_splits_a_tool_call_group() -> TestResult {
    let server = MockServer::always(summary_response("Short summary of the earlier work.")).await?;
    let config = small_window_config();
    let aux = roomy_aux(&server.base_url());

    // Shift the turn count so the natural "last 12 turns" cut lands on a user
    // turn, an assistant tool call and a tool result in turn.
    let mut landed_on: Vec<CanonicalRole> = Vec::new();
    for shift in 0..3 {
        let mut turns = vec![system("sys")];
        for i in 0..10 {
            turns.extend(tool_cycle(i, 1_400));
        }
        for i in 0..shift {
            turns.push(user(&format!("short aside {i}")));
            turns.push(assistant(&format!("ack {i}")));
        }
        turns.push(user("final request: wrap it all up"));
        turns.push(assistant("wrapped up"));
        let history = number(turns);
        let budget = evaluate(&config, &history);
        assert!(
            budget.input_tokens > budget.limit_input_tokens,
            "shift={shift}"
        );
        landed_on.push(history[history.len() - 12].role);

        let outcome = compact(&config, Some(&aux), &history, None, false).await?;
        assert!(outcome.compacted, "shift={shift}");
        let tail = &outcome.projected[3..];
        assert_tool_groups_intact(tail);
        // Oversized tool output is excerpted in the projection, but identity,
        // order and call/result pairing of the retained turns are untouched.
        let identity =
            |t: &CanonicalTurn| (t.seq, t.role, t.tool_call_id.clone(), t.tool_calls.clone());
        let kept: Vec<_> = tail.iter().map(identity).collect();
        let original: Vec<_> = history[history.len() - tail.len()..]
            .iter()
            .map(identity)
            .collect();
        assert_eq!(kept, original, "shift={shift}");
        assert!(
            is_valid_tool_boundary(&history, history.len() - tail.len()),
            "shift={shift}"
        );
    }
    // The fixture really exercised a cut inside a group (a tool result) as well as clean ones.
    for role in [
        CanonicalRole::Tool,
        CanonicalRole::Assistant,
        CanonicalRole::User,
    ] {
        assert!(
            landed_on.contains(&role),
            "cut never landed on {role:?}: {landed_on:?}"
        );
    }
    Ok(())
}

#[tokio::test]
async fn the_current_human_request_survives_a_long_tool_loop() -> TestResult {
    let server = MockServer::always(summary_response("Short summary of the earlier work.")).await?;
    let config = small_window_config();
    let aux = roomy_aux(&server.base_url());

    let mut turns = vec![system("sys")];
    turns.extend(long_history(3, 200).into_iter().skip(1));
    let marker = "THE CURRENT REQUEST: migrate the database";
    turns.push(user(marker));
    // Far more tool results than any tail can hold, so the cut lands past the request.
    for i in 0..40 {
        let mut call = assistant("");
        call.tool_calls = vec![ToolCallSpec {
            id: format!("loop-{i}"),
            name: "read".to_owned(),
            arguments: "{}".to_owned(),
        }];
        turns.push(call);
        turns.push(CanonicalTurn::tool_result(
            format!("loop-{i}"),
            "output line ".repeat(180),
        ));
    }
    let history = number(turns);
    assert!(
        evaluate(&config, &history).input_tokens > evaluate(&config, &history).limit_input_tokens
    );

    let outcome = compact(&config, Some(&aux), &history, None, false).await?;
    assert!(outcome.compacted);
    // The summary scaffold is followed directly by the verbatim live request, even
    // though the retained tail starts well after it.
    assert_eq!(outcome.projected[3].joined_text(), marker);
    assert!(outcome.projected[3].is_human_user_turn());
    let tail_start = history.len() - (outcome.projected.len() - 4);
    assert!(
        tail_start > 7,
        "the cut must fall after the live request (cut={tail_start})"
    );
    assert_tool_groups_intact(&outcome.projected[3..]);
    Ok(())
}

// ── Compaction helpers ──────────────────────────────────────────────────────

#[test]
fn tool_boundaries_must_not_separate_calls_from_their_results() {
    let mut call = assistant("calling");
    call.tool_calls = vec![
        ToolCallSpec {
            id: "a".to_owned(),
            name: "read".to_owned(),
            arguments: "{}".to_owned(),
        },
        ToolCallSpec {
            id: "b".to_owned(),
            name: "read".to_owned(),
            arguments: "{}".to_owned(),
        },
    ];
    let turns = [
        system("sys"),
        user("go"),
        call,
        CanonicalTurn::tool_result("a", "A"),
        CanonicalTurn::tool_result("b", "B"),
        user("next"),
    ];
    let valid: Vec<bool> = (0..=7)
        .map(|cut| is_valid_tool_boundary(&turns, cut))
        .collect();
    // cut:    0     1     2     3      4      5     6     7(out of range)
    assert_eq!(valid, [true, true, true, false, false, true, true, true]);
}

#[test]
fn user_continuity_quotes_at_most_four_recent_human_requests_in_order() -> TestResult {
    let mut turns = vec![system("sys")];
    for i in 0..8 {
        turns.push(user(&format!("request number {i}")));
        turns.push(assistant(&format!("reply {i}")));
    }
    let mut observation = user("screenshot of the desktop");
    observation.provenance = TurnProvenance::WorkspaceObservation;
    let mut summary = user("older summary");
    summary.provenance = TurnProvenance::CompactionSummary;
    turns.push(observation);
    turns.push(summary);
    turns.push(user("   "));
    let turns = number(turns);

    let notes = user_continuity_notes(&turns);
    assert!(notes.starts_with("历史用户连续性记录"));
    let json_start = notes.find('[').ok_or("no json payload")?;
    let quotes: Vec<Value> = serde_json::from_str(&notes[json_start..])?;
    let texts: Vec<&str> = quotes
        .iter()
        .filter_map(|q| q["quoted_user_message"].as_str())
        .collect();
    assert_eq!(
        texts,
        [
            "request number 4",
            "request number 5",
            "request number 6",
            "request number 7"
        ]
    );
    assert_eq!(quotes[3]["source_seq"], 15);

    assert_eq!(user_continuity_notes(&[system("s"), assistant("a")]), "");
    Ok(())
}

#[test]
fn user_continuity_respects_the_1200_token_budget() -> TestResult {
    let turns: Vec<CanonicalTurn> = (0..10)
        .map(|i| {
            user(&format!(
                "long request {i}: {}",
                "padding words here ".repeat(400)
            ))
        })
        .collect();
    let notes = user_continuity_notes(&turns);
    let json_start = notes.find('[').ok_or("no json payload")?;
    let quotes: Vec<Value> = serde_json::from_str(&notes[json_start..])?;
    assert!(!quotes.is_empty() && quotes.len() <= CONTINUITY_MESSAGE_LIMIT);
    let quoted_tokens: usize = quotes
        .iter()
        .filter_map(|q| q["quoted_user_message"].as_str())
        .map(estimate_text_tokens)
        .sum();
    assert!(
        quoted_tokens <= CONTINUITY_TOKEN_BUDGET,
        "quoted {quoted_tokens} tokens"
    );
    // Long messages are excerpted (head + tail), not dropped silently.
    assert!(
        quotes[0]["quoted_user_message"]
            .as_str()
            .is_some_and(|t| t.contains("[中间输出省略]"))
    );
    // The newest request is always the last quote.
    assert!(
        quotes
            .last()
            .and_then(|q| q["quoted_user_message"].as_str())
            .is_some_and(|t| t.starts_with("long request 9"))
    );
    Ok(())
}

#[test]
fn continuity_notes_preserve_paths_and_links_verbatim_once() -> TestResult {
    let turns = number(vec![
        user("see https://example.com/doc?id=7&x=1, and /data/a.txt."),
        assistant("saved /api/files/abc123 and /data/a.txt; (https://example.com/doc?id=7&x=1)"),
    ]);
    let notes = compaction_continuity_notes(&turns);
    let marker = "资源";
    let tail = &notes[notes.find(marker).ok_or("no resource section")?..];
    let start = tail.find('[').ok_or("no array")?;
    let mut resources: Vec<String> = serde_json::from_str(&tail[start..])?;
    resources.sort();
    assert_eq!(
        resources,
        [
            "/api/files/abc123",
            "/data/a.txt",
            "https://example.com/doc?id=7&x=1"
        ],
        "deduplicated, trailing punctuation trimmed, query kept verbatim"
    );

    // Resource count is bounded.
    let many: Vec<CanonicalTurn> = (0..40)
        .map(|i| assistant(&format!("file /data/f{i}.txt")))
        .collect();
    let notes = compaction_continuity_notes(&many);
    let start = notes.find('[').ok_or("no array")?;
    let bounded: Vec<String> = serde_json::from_str(&notes[start..])?;
    assert_eq!(bounded.len(), CONTINUITY_RESOURCE_LIMIT);
    assert_eq!(bounded[0], "/data/f39.txt", "newest resources win");
    Ok(())
}

#[test]
fn excerpts_keep_head_and_tail_and_respect_unicode() {
    assert_eq!(bounded_excerpt("short", 100), "short");
    let text: String = ('a'..='z').cycle().take(300).collect();
    let excerpt = bounded_excerpt(&text, 90);
    assert!(excerpt.starts_with(&text[..60]));
    assert!(excerpt.ends_with(&text[text.len() - 30..]));
    assert!(excerpt.contains("[中间输出省略]"));

    // Multi-byte text is cut on scalar boundaries (this would panic otherwise).
    let cjk = "你好世界".repeat(100);
    let cut = bounded_excerpt(&cjk, 31);
    assert!(cut.chars().filter(|c| !c.is_ascii()).count() >= 30);

    assert_eq!(token_excerpt("tiny", 50), "tiny");
    let long = "word ".repeat(2_000);
    let bounded = token_excerpt(&long, 200);
    assert!(estimate_text_tokens(&bounded) <= 200);
    assert!(bounded.contains("[中间输出省略]"));
}

#[test]
fn deterministic_summary_is_bounded_and_keeps_resources_and_tool_results() {
    let mut call = assistant("publishing");
    call.tool_calls = vec![ToolCallSpec {
        id: "p1".to_owned(),
        name: "publish_file".to_owned(),
        arguments: "{\"path\":\"/data/out.pdf\"}".to_owned(),
    }];
    let turns = [
        user("make a report"),
        call,
        CanonicalTurn::tool_result("p1", "{\"url\":\"/api/files/xyz\",\"exit_code\":0}"),
        assistant(&"filler sentence. ".repeat(2_000)),
    ];
    let summary = deterministic_summary_within(&turns, 400);
    assert!(
        estimate_text_tokens(&summary) <= 400,
        "{} tokens",
        estimate_text_tokens(&summary)
    );
    assert!(summary.contains("/data/out.pdf"));
    assert!(summary.contains("/api/files/xyz"));
}
