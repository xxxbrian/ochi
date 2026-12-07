//! `ReasoningAccumulator`, `ChatReasoningTracker` (same-frame alias
//! deduplication across `reasoning_details` / `reasoning` / `reasoning_summary` /
//! `reasoning_content`), `ResponsesReasoningTracker` and the opaque merge helpers.

mod common;

use std::collections::HashMap;

use common::{MockResponse, MockServer, TestResult, basic_turns, responses_config, run_stream};
use ochi_llm::reasoning::{merge_reasoning_details, merge_reasoning_value};
use ochi_llm::{
    ChatReasoningTracker, ReasoningAccumulator, ReasoningUpdate, ResponsesReasoningTracker,
    StreamEvent,
};
use ochi_protocol::domain::ReasoningKind;
use serde_json::{Value, json};

type Part = (ReasoningKind, String);

fn part(kind: ReasoningKind, text: &str) -> Part {
    (kind, text.to_owned())
}

/// Folds updates into `(kind, text)` parts in order of first appearance and
/// asserts the stream invariants every consumer relies on: each id keeps one
/// kind and every part's *last* update is its `done` marker.
///
/// A completed item may legitimately re-announce a few more characters than the
/// per-part `.done` snapshot carried; that reconciled suffix is delivered on the
/// same id with `done: true` (it must never open a second occurrence).
fn fold_parts(updates: &[ReasoningUpdate]) -> Vec<Part> {
    let mut order: Vec<String> = Vec::new();
    let mut parts: HashMap<String, (ReasoningKind, String, bool)> = HashMap::new();
    for upd in updates {
        let entry = parts.entry(upd.id.clone()).or_insert_with(|| {
            order.push(upd.id.clone());
            (upd.kind, String::new(), false)
        });
        assert_eq!(entry.0, upd.kind, "kind changed for {}", upd.id);
        entry.1.push_str(&upd.text);
        entry.2 = upd.done;
    }
    order
        .iter()
        .map(|id| {
            let (kind, text, done) = &parts[id];
            assert!(*done, "part {id} never finished: {updates:?}");
            (*kind, text.clone())
        })
        .collect()
}

fn reasoning_events(events: &[StreamEvent]) -> Vec<ReasoningUpdate> {
    events
        .iter()
        .filter_map(|e| match e {
            StreamEvent::Reasoning(u) => Some(u.clone()),
            _ => None,
        })
        .collect()
}

// ── ReasoningAccumulator ────────────────────────────────────────────────────

#[test]
fn reasoning_reopened_after_public_output_gets_a_new_occurrence() {
    let mut acc = ReasoningAccumulator::new("round-1");
    let mut updates = Vec::new();
    updates.extend(acc.push_delta(ReasoningKind::Reasoning, "First thought"));
    updates.extend(acc.finish_all()); // provider starts public output here
    updates.extend(acc.push_delta(ReasoningKind::Reasoning, "Second thought"));
    updates.extend(acc.push_delta(ReasoningKind::Reasoning, " continues"));
    updates.extend(acc.finish_all());

    let ids: Vec<&str> = updates.iter().map(|u| u.id.as_str()).collect();
    assert_eq!(
        ids,
        [
            "round-1:reasoning",
            "round-1:reasoning",
            "round-1:reasoning:segment-2",
            "round-1:reasoning:segment-2",
            "round-1:reasoning:segment-2",
        ]
    );
    assert!(updates[1].done && updates[4].done);
    assert!(!updates[0].done && !updates[2].done);

    // A third burst after another boundary opens segment 3.
    let third = acc.push_delta(ReasoningKind::Reasoning, "Third");
    assert_eq!(
        third.map(|u| u.id).as_deref(),
        Some("round-1:reasoning:segment-3")
    );
}

#[test]
fn accumulator_segments_each_kind_independently() {
    let mut acc = ReasoningAccumulator::new("p");
    let r = acc.push_delta(ReasoningKind::Reasoning, "r");
    let s = acc.push_delta(ReasoningKind::Summary, "s");
    assert_eq!(r.map(|u| u.id).as_deref(), Some("p:reasoning"));
    assert_eq!(s.map(|u| u.id).as_deref(), Some("p:summary"));
    // Finishing one kind does not reopen the other.
    let _ = acc.finish_key("reasoning");
    assert_eq!(
        acc.push_delta(ReasoningKind::Summary, "more")
            .map(|u| u.id)
            .as_deref(),
        Some("p:summary")
    );
    assert_eq!(
        acc.push_delta(ReasoningKind::Reasoning, "again")
            .map(|u| u.id)
            .as_deref(),
        Some("p:reasoning:segment-2")
    );
}

#[test]
fn accumulator_ignores_empty_text_and_finishes_each_part_once() {
    let mut acc = ReasoningAccumulator::new("p");
    assert!(acc.push_delta(ReasoningKind::Reasoning, "").is_none());
    assert!(acc.push_part(ReasoningKind::Summary, "k", "").is_none());
    assert!(acc.finish_key("missing").is_none());

    let _ = acc.push_part(ReasoningKind::Summary, "k", "x");
    assert!(!acc.is_key_done("k"));
    let done = acc.finish_key("k");
    assert_eq!(
        done,
        Some(ReasoningUpdate {
            id: "p:k".to_owned(),
            kind: ReasoningKind::Summary,
            text: String::new(),
            done: true
        })
    );
    assert!(acc.is_key_done("k"));
    assert!(
        acc.finish_key("k").is_none(),
        "done is emitted exactly once"
    );
    assert_eq!(acc.finish_all(), Vec::<ReasoningUpdate>::new());
}

#[test]
fn snapshots_emit_only_the_unseen_suffix() {
    let mut acc = ReasoningAccumulator::new("p");
    let _ = acc.push_part(ReasoningKind::Reasoning, "k", "Hello");

    let first = acc.apply_snapshot(ReasoningKind::Reasoning, "k", "Hello world", false);
    assert_eq!(first.len(), 1);
    assert_eq!(first[0].text, " world");
    assert!(!first[0].done);

    // Same snapshot again: nothing new, but `done` still closes the part.
    let closing = acc.apply_snapshot(ReasoningKind::Reasoning, "k", "Hello world", true);
    assert_eq!(closing.len(), 1);
    assert!(closing[0].done && closing[0].text.is_empty());

    // A contradictory snapshot never rewrites what was already shown.
    let mut acc = ReasoningAccumulator::new("p");
    let _ = acc.push_part(ReasoningKind::Reasoning, "k", "Hello");
    let diverged = acc.apply_snapshot(ReasoningKind::Reasoning, "k", "Goodbye!!", true);
    assert_eq!(
        diverged.len(),
        1,
        "only the done marker, no replacement text"
    );
    assert!(diverged[0].done && diverged[0].text.is_empty());

    // A snapshot for an unseen key creates the whole part.
    let created =
        ReasoningAccumulator::new("p").apply_snapshot(ReasoningKind::Summary, "new", "All", true);
    assert_eq!(created.len(), 2);
    assert_eq!(created[0].text, "All");
    assert!(created[1].done);
}

// ── ChatReasoningTracker: same-frame alias deduplication ────────────────────

fn run_chat_frames(frames: &[Value]) -> Vec<ReasoningUpdate> {
    let mut tracker = ChatReasoningTracker::new("round-1");
    let mut updates = Vec::new();
    for frame in frames {
        updates.extend(tracker.ingest_delta(
            frame.get("reasoning_content").and_then(Value::as_str),
            frame.get("reasoning"),
            frame.get("reasoning_summary"),
            frame.get("reasoning_details"),
        ));
    }
    updates.extend(tracker.finish_all());
    updates
}

#[test]
fn identical_text_mirrored_across_every_alias_is_shown_once() {
    let frame = json!({
        "reasoning_details": [{"type": "reasoning.text", "text": "Think"}],
        "reasoning": "Think",
        "reasoning_content": "Think",
    });
    let updates = run_chat_frames(&[frame]);
    let visible: Vec<&ReasoningUpdate> = updates.iter().filter(|u| !u.text.is_empty()).collect();
    assert_eq!(visible.len(), 1, "{updates:?}");
    assert_eq!(visible[0].text, "Think");
    assert_eq!(
        fold_parts(&updates),
        vec![part(ReasoningKind::Reasoning, "Think")]
    );
}

#[test]
fn same_text_in_different_kinds_is_not_an_alias() {
    // `reasoning` is full reasoning, `reasoning_summary` is a summary: both stay.
    let updates = run_chat_frames(&[json!({"reasoning": "Same", "reasoning_summary": "Same"})]);
    assert_eq!(
        fold_parts(&updates),
        vec![
            part(ReasoningKind::Reasoning, "Same"),
            part(ReasoningKind::Summary, "Same"),
        ]
    );
}

#[test]
fn ids_are_stable_scoped_and_prefixed_by_round() {
    let updates = run_chat_frames(&[
        json!({"reasoning_content": "A"}),
        json!({"reasoning_content": "B"}),
    ]);
    assert!(
        updates
            .iter()
            .all(|u| u.id == "round-1:chat-content-reasoning-1")
    );
    assert_eq!(
        fold_parts(&updates),
        vec![part(ReasoningKind::Reasoning, "AB")]
    );
}

#[test]
fn encrypted_or_unknown_detail_types_never_become_visible() {
    let updates = run_chat_frames(&[json!({"reasoning_details": [
        {"type": "reasoning.encrypted", "data": "private-value"},
        {"type": "mystery", "text": "private-value"}
    ]})]);
    assert!(updates.is_empty(), "{updates:?}");
}

/// Ports of the Go wire fixtures (`TestChatReasoningWireFixturesPreservePartsAndReplay`).
#[test]
fn chat_reasoning_wire_fixtures_keep_distinct_parts_and_drop_mirrors() {
    let r = ReasoningKind::Reasoning;
    let s = ReasoningKind::Summary;
    let fixtures: Vec<(&str, Vec<Value>, Vec<Part>)> = vec![
        (
            "deepseek/plain-continuous-string",
            vec![
                json!({"reasoning_content": "First "}),
                json!({"reasoning_content": "thought."}),
            ],
            vec![part(r, "First thought.")],
        ),
        (
            "grok/mirrored-string-aliases",
            vec![
                json!({"reasoning_content": "Same ", "reasoning": "Same "}),
                json!({"reasoning_content": "thought.", "reasoning": "thought."}),
            ],
            vec![part(r, "Same thought.")],
        ),
        (
            "glm/structured-detail-and-mirrored-alias",
            vec![
                json!({"reasoning_content": "Full ", "reasoning_details": [
                    {"type": "reasoning.text", "id": "full-1", "index": 0, "text": "Full "},
                    {"type": "reasoning.encrypted", "id": "private-1", "data": "opaque-private-value"}]}),
                json!({"reasoning_content": "thought.", "reasoning_summary": "Short plan.",
                    "reasoning_details": [
                        {"type": "reasoning.text", "index": 0, "text": "thought.", "signature": "signed-private-value"},
                        {"type": "reasoning.summary", "id": "summary-1", "index": 1, "summary": "Short plan."}]}),
            ],
            vec![part(r, "Full thought."), part(s, "Short plan.")],
        ),
        (
            "gemini/typed-reasoning-array",
            vec![
                json!({"reasoning": [
                    {"type": "reasoning.summary", "id": "summary-1", "index": 0, "summary": "Plan "},
                    {"type": "reasoning.text", "id": "full-1", "index": 1, "text": "Detailed "}]}),
                json!({"reasoning_summary": "ready.", "reasoning": [
                    {"type": "reasoning.summary", "id": "summary-1", "summary": "ready."},
                    {"type": "reasoning.text", "index": 1, "text": "thought."}]}),
            ],
            vec![part(s, "Plan ready."), part(r, "Detailed thought.")],
        ),
        (
            "gpt/multiple-summary-identities",
            vec![
                json!({"reasoning_details": [
                    {"type": "reasoning.summary", "id": "summary-a", "index": 0, "summary": "**First "},
                    {"type": "reasoning.summary", "id": "summary-b", "index": 1, "summary": "**Second "}]}),
                json!({"reasoning_summary": "title**title**", "reasoning_details": [
                    {"type": "reasoning.summary", "index": 0, "summary": "title**"},
                    {"type": "reasoning.summary", "index": 1, "summary": "title**"}]}),
            ],
            vec![part(s, "**First title**"), part(s, "**Second title**")],
        ),
        (
            "different-channels-are-not-discarded",
            vec![json!({
                "reasoning_content": "Plain thought.",
                "reasoning": "Another thought.",
                "reasoning_details": [
                    {"type": "reasoning.text", "id": "detail-1", "index": 0, "text": "Structured thought."}]})],
            vec![
                part(r, "Structured thought."),
                part(r, "Another thought."),
                part(r, "Plain thought."),
            ],
        ),
        (
            "later-identical-text-is-not-assumed-an-alias",
            vec![
                json!({"reasoning_content": "Repeated title"}),
                json!({"reasoning_details": [
                    {"type": "reasoning.text", "id": "new-part", "index": 1, "text": "Repeated title"}]}),
            ],
            vec![part(r, "Repeated title"), part(r, "Repeated title")],
        ),
        (
            "unidentified-summary-array-retains-members",
            vec![json!({"reasoning_summary": [
                {"type": "summary_text", "text": "First title"},
                {"type": "summary_text", "text": "Second title"}]})],
            vec![part(s, "First title"), part(s, "Second title")],
        ),
        (
            "identity-metadata-can-precede-plaintext",
            vec![
                json!({"reasoning_details": [{"type": "reasoning.summary", "id": "summary-1", "index": 2}]}),
                json!({"reasoning_details": [{"type": "reasoning.summary", "summary": "First "}]}),
                json!({"reasoning_details": [
                    {"type": "reasoning.summary", "id": "summary-1", "index": 2, "summary": "title"}]}),
            ],
            vec![part(s, "First title")],
        ),
        (
            "same-frame-mirror-does-not-reuse-old-source-position",
            vec![
                json!({"reasoning_content": "First "}),
                json!({"reasoning_content": "second", "reasoning_details": [
                    {"type": "reasoning.text", "id": "r", "index": 0, "text": "second"}]}),
                json!({"reasoning_content": " third"}),
            ],
            vec![part(r, "First "), part(r, "second"), part(r, " third")],
        ),
        (
            "mirror-does-not-bridge-distinct-explicit-identities",
            vec![
                json!({"reasoning_content": "First", "reasoning_details": [
                    {"type": "reasoning.text", "id": "a", "index": 0, "text": "First"}]}),
                json!({"reasoning_content": "Second", "reasoning_details": [
                    {"type": "reasoning.text", "id": "b", "index": 1, "text": "Second"}]}),
            ],
            vec![part(r, "First"), part(r, "Second")],
        ),
        (
            "same-id-distinct-indices-are-separate",
            vec![
                json!({"reasoning_details": [
                    {"type": "reasoning.summary", "id": "r", "index": 0, "summary": "First"}]}),
                json!({"reasoning_details": [
                    {"type": "reasoning.summary", "id": "r", "index": 1, "summary": "Second"}]}),
            ],
            vec![part(s, "First"), part(s, "Second")],
        ),
        (
            "mirror-moves-anonymous-continuation-forward",
            vec![
                json!({"reasoning_content": "A"}),
                json!({"reasoning_details": [
                    {"type": "reasoning.text", "id": "d", "index": 0, "text": "B"}]}),
                json!({"reasoning_content": "C", "reasoning_details": [
                    {"type": "reasoning.text", "id": "d", "index": 0, "text": "C"}]}),
                json!({"reasoning_content": "D"}),
            ],
            vec![part(r, "A"), part(r, "BC"), part(r, "D")],
        ),
        (
            "mixed-kinds-retain-array-order",
            vec![json!({"reasoning_details": [
                {"type": "reasoning.summary", "id": "s1", "index": 0, "summary": "First"},
                {"type": "reasoning.text", "id": "r1", "index": 1, "text": "Second"},
                {"type": "reasoning.summary", "id": "s2", "index": 2, "summary": "Third"}]})],
            vec![part(s, "First"), part(r, "Second"), part(s, "Third")],
        ),
        (
            "mirrored-text-with-conflicting-identities-is-not-deduplicated",
            vec![json!({
                "reasoning_details": [{"type": "reasoning.text", "id": "a", "index": 0, "text": "Same"}],
                "reasoning": {"type": "reasoning.text", "id": "b", "index": 1, "text": "Same"}})],
            vec![part(r, "Same"), part(r, "Same")],
        ),
        (
            "suppressed-anonymous-source-does-not-end-explicit-part",
            vec![
                json!({"reasoning_content": "A", "reasoning_details": [
                    {"type": "reasoning.text", "id": "a", "index": 0, "text": "A"}]}),
                json!({"reasoning_content": "BC", "reasoning_details": [
                    {"type": "reasoning.text", "id": "a", "index": 0, "text": "B"},
                    {"type": "reasoning.text", "id": "b", "index": 1, "text": "C"}]}),
                json!({"reasoning_details": [
                    {"type": "reasoning.text", "id": "a", "index": 0, "text": "D"}]}),
            ],
            vec![part(r, "ABD"), part(r, "C")],
        ),
    ];

    for (name, frames, expected) in fixtures {
        let updates = run_chat_frames(&frames);
        assert_eq!(fold_parts(&updates), expected, "fixture {name}");
        for upd in &updates {
            assert!(
                !upd.text.contains("private-value"),
                "fixture {name}: private reasoning became renderable: {upd:?}"
            );
        }
    }
}

// ── ResponsesReasoningTracker ───────────────────────────────────────────────

#[test]
fn responses_tracker_binds_unindexed_deltas_to_the_item_once_it_is_named() {
    let mut t = ResponsesReasoningTracker::new("round-1");
    let mut updates = Vec::new();
    // Unnamed delta first, the item announces its index + id afterwards.
    updates.extend(t.delta(ReasoningKind::Reasoning, Some(3), None, 2, "Full "));
    updates.extend(t.apply_output_item(Some(3), Some("rs-full"), &[], &[], false));
    updates.extend(t.delta(
        ReasoningKind::Reasoning,
        None,
        Some("rs-full"),
        2,
        "thought",
    ));
    updates.extend(t.snapshot(
        ReasoningKind::Reasoning,
        None,
        Some("rs-full"),
        2,
        "Full thought.",
        true,
    ));
    updates.extend(t.finish_all());

    assert_eq!(
        fold_parts(&updates),
        vec![part(ReasoningKind::Reasoning, "Full thought.")]
    );
}

#[test]
fn responses_tracker_keeps_distinct_unindexed_item_ids_apart() {
    let mut t = ResponsesReasoningTracker::new("round-1");
    let mut updates = Vec::new();
    updates.extend(t.delta(ReasoningKind::Summary, None, Some("rs-a"), 0, "First "));
    updates.extend(t.delta(ReasoningKind::Summary, None, Some("rs-b"), 0, "Second "));
    updates.extend(t.apply_output_item(None, Some("rs-a"), &["First title"], &[], true));
    updates.extend(t.apply_output_item(None, Some("rs-b"), &["Second title"], &[], true));
    updates.extend(t.finish_all());

    assert_eq!(
        fold_parts(&updates),
        vec![
            part(ReasoningKind::Summary, "First title"),
            part(ReasoningKind::Summary, "Second title"),
        ]
    );
}

#[test]
fn responses_tracker_new_added_item_does_not_adopt_a_completed_anonymous_one() {
    let mut t = ResponsesReasoningTracker::new("round-1");
    let mut updates = Vec::new();
    updates.extend(t.delta(ReasoningKind::Summary, None, None, 0, "First"));
    updates.extend(t.snapshot(ReasoningKind::Summary, None, None, 0, "First", true));
    updates.extend(t.apply_output_item(None, None, &[], &[], true));
    updates.extend(t.apply_output_item(Some(1), Some("rs-second"), &[], &[], false));
    updates.extend(t.delta(
        ReasoningKind::Summary,
        Some(1),
        Some("rs-second"),
        0,
        "Second",
    ));
    updates.extend(t.finish_all());

    assert_eq!(
        fold_parts(&updates),
        vec![
            part(ReasoningKind::Summary, "First"),
            part(ReasoningKind::Summary, "Second"),
        ]
    );
}

#[test]
fn responses_tracker_finishes_parts_independently_until_the_item_is_done() {
    let mut t = ResponsesReasoningTracker::new("round-1");
    let _ = t.apply_output_item(Some(0), Some("rs"), &[], &[], false);
    let a = t.delta(ReasoningKind::Summary, Some(0), Some("rs"), 0, "A");
    let b = t.delta(ReasoningKind::Summary, Some(0), Some("rs"), 1, "B");
    let (a, b) = (a.map(|u| u.id), b.map(|u| u.id));
    assert_ne!(a, b, "summary parts are separate occurrences");

    let closed = t.snapshot(ReasoningKind::Summary, Some(0), Some("rs"), 0, "A", true);
    assert_eq!(closed.iter().filter(|u| u.done).count(), 1);
    assert_eq!(closed.iter().find(|u| u.done).map(|u| u.id.clone()), a);

    // The completed item closes whatever is still open, and only that.
    let rest = t.apply_output_item(Some(0), Some("rs"), &["A", "B!"], &[], true);
    let finished: Vec<_> = rest
        .iter()
        .filter(|u| u.done)
        .map(|u| u.id.clone())
        .collect();
    assert_eq!(finished, vec![b.clone().unwrap_or_default()]);
    assert!(
        rest.iter().any(|u| u.text == "!"),
        "reconciled suffix: {rest:?}"
    );
    assert_eq!(t.finish_all(), Vec::<ReasoningUpdate>::new());
}

// ── Responses reasoning over the wire ───────────────────────────────────────

fn ev(kind: &str, rest: Value) -> Value {
    let mut obj = match rest {
        Value::Object(map) => map,
        _ => serde_json::Map::new(),
    };
    obj.insert("type".to_owned(), json!(kind));
    Value::Object(obj)
}

#[tokio::test]
async fn responses_reasoning_item_aliases_and_done_snapshots_stay_one_part() -> TestResult {
    let server = MockServer::always(MockResponse::sse_without_done(&[
        ev(
            "response.reasoning_text.delta",
            json!({"output_index": 3, "content_index": 0, "delta": "Full "}),
        ),
        ev(
            "response.output_item.added",
            json!({"output_index": 3, "item": {"type": "reasoning", "id": "rs-full"}}),
        ),
        ev(
            "response.reasoning_text.delta",
            json!({"item_id": "rs-full", "content_index": 0, "delta": "thought"}),
        ),
        ev(
            "response.reasoning_text.done",
            json!({"item_id": "rs-full", "content_index": 0, "text": "Full thought."}),
        ),
        ev(
            "response.output_item.done",
            json!({"output_index": 3, "item": {
                "type": "reasoning", "id": "rs-full", "encrypted_content": "opaque-replay",
                "provider_extension": "retained",
                "content": [{"type": "reasoning_text", "text": "Full thought. Done."}]}}),
        ),
        ev(
            "response.completed",
            json!({"response": {"status": "completed"}}),
        ),
    ]))
    .await?;
    let config = responses_config(&server.base_url());
    let run = run_stream(config.clone(), &basic_turns(), &[]).await?;
    let resp = run.ok()?;

    assert_eq!(
        fold_parts(&reasoning_events(&run.events)),
        vec![part(ReasoningKind::Reasoning, "Full thought. Done.")]
    );
    // The native item is kept verbatim for same-model replay.
    let replay = serde_json::to_string(&resp.turn.reasoning_opaque)?;
    for retained in ["rs-full", "opaque-replay", "provider_extension"] {
        assert!(
            replay.contains(retained),
            "replay lost {retained}: {replay}"
        );
    }
    Ok(())
}

#[tokio::test]
async fn responses_summary_parts_finish_independently_of_public_output() -> TestResult {
    let server = MockServer::always(MockResponse::sse_without_done(&[
        ev(
            "response.output_item.added",
            json!({"output_index": 0, "item": {"type": "reasoning", "id": "rs-summary"}}),
        ),
        ev(
            "response.reasoning_summary_part.added",
            json!({"item_id": "rs-summary", "summary_index": 0,
                "part": {"type": "summary_text", "text": ""}}),
        ),
        ev(
            "response.reasoning_summary_text.delta",
            json!({"item_id": "rs-summary", "summary_index": 0, "delta": "**First "}),
        ),
        ev(
            "response.reasoning_summary_text.delta",
            json!({"item_id": "rs-summary", "summary_index": 1, "delta": "**Second "}),
        ),
        ev(
            "response.reasoning_summary_text.done",
            json!({"item_id": "rs-summary", "summary_index": 0, "text": "**First title**"}),
        ),
        // Public output starting must not end the still-streaming second summary.
        ev(
            "response.output_text.delta",
            json!({"output_index": 1, "item_id": "answer-1", "delta": "Answer"}),
        ),
        ev(
            "response.reasoning_summary_text.delta",
            json!({"item_id": "rs-summary", "summary_index": 1, "delta": "title"}),
        ),
        ev(
            "response.reasoning_summary_part.done",
            json!({"item_id": "rs-summary", "summary_index": 1,
                "part": {"type": "summary_text", "text": "**Second title**"}}),
        ),
        ev(
            "response.completed",
            json!({"response": {"status": "completed", "output": [
                {"type": "reasoning", "id": "rs-summary", "encrypted_content": "opaque-replay",
                 "summary": [{"type": "summary_text", "text": "**First title**!"},
                             {"type": "summary_text", "text": "**Second title**"}]},
                {"type": "message", "id": "answer-1", "phase": "final_answer",
                 "content": [{"type": "output_text", "text": "Answer"}]}]}}),
        ),
    ]))
    .await?;
    let config = responses_config(&server.base_url());
    let run = run_stream(config.clone(), &basic_turns(), &[]).await?;
    run.ok()?;

    let updates = reasoning_events(&run.events);
    assert_eq!(
        fold_parts(&updates),
        vec![
            part(ReasoningKind::Summary, "**First title**!"),
            part(ReasoningKind::Summary, "**Second title**"),
        ]
    );
    assert!(
        updates.iter().all(|u| !(u.text == "title" && u.done)),
        "the answer starting must not close a summary part early: {updates:?}"
    );
    Ok(())
}

#[tokio::test]
async fn responses_unindexed_reasoning_items_do_not_overwrite_each_other() -> TestResult {
    let server = MockServer::always(MockResponse::sse_without_done(&[
        ev(
            "response.reasoning_summary_text.delta",
            json!({"item_id": "rs-a", "summary_index": 0, "delta": "First "}),
        ),
        ev(
            "response.reasoning_summary_text.delta",
            json!({"item_id": "rs-b", "summary_index": 0, "delta": "Second "}),
        ),
        ev(
            "response.output_item.done",
            json!({"item": {"type": "reasoning", "id": "rs-a",
                "summary": [{"type": "summary_text", "text": "First title"}]}}),
        ),
        ev(
            "response.output_item.done",
            json!({"item": {"type": "reasoning", "id": "rs-b",
                "summary": [{"type": "summary_text", "text": "Second title"}]}}),
        ),
        ev(
            "response.completed",
            json!({"response": {"status": "completed"}}),
        ),
    ]))
    .await?;
    let config = responses_config(&server.base_url());
    let run = run_stream(config.clone(), &basic_turns(), &[]).await?;
    let resp = run.ok()?;

    assert_eq!(
        fold_parts(&reasoning_events(&run.events)),
        vec![
            part(ReasoningKind::Summary, "First title"),
            part(ReasoningKind::Summary, "Second title"),
        ]
    );
    let Some(ochi_llm::ReasoningOpaque::OpenAiResponses { output_items, .. }) =
        &resp.turn.reasoning_opaque
    else {
        return Err("expected native output items".into());
    };
    assert_eq!(
        output_items.len(),
        2,
        "completed items overwrote one another"
    );
    Ok(())
}

// ── Opaque replay merge helpers ─────────────────────────────────────────────

#[test]
fn detail_fragments_with_the_same_identity_concatenate_and_keep_every_field() {
    let merged = merge_reasoning_details(
        Some(json!([
            {"type": "reasoning.text", "id": "r1", "index": 0, "text": "First ",
             "signature": "signed-a", "provider_extension": "a"},
            {"type": "reasoning.summary", "id": "s1", "index": 1, "summary": "A"}
        ])),
        json!([
            {"type": "reasoning.text", "id": "r1", "index": 0, "text": "second",
             "signature": "signed-b", "provider_extension": "b"},
            {"type": "reasoning.summary", "id": "s1", "index": 1, "summary": "B"}
        ]),
    );
    let items = merged.as_array().cloned().unwrap_or_default();
    // Conflicting opaque fields are never overwritten: the fragments stay separate.
    let text = merged.to_string();
    for retained in [
        "signed-a",
        "signed-b",
        "\"provider_extension\":\"a\"",
        "\"provider_extension\":\"b\"",
    ] {
        assert!(
            text.contains(retained),
            "merge discarded {retained}: {text}"
        );
    }
    assert!(text.contains("\"summary\":\"AB\""), "{text}");
    assert_eq!(items.len(), 3, "{text}");
}

#[test]
fn compatible_detail_fragments_merge_and_adopt_missing_fields() {
    let merged = merge_reasoning_details(
        Some(json!([{"type": "reasoning.text", "id": "r1", "index": 0, "text": "A"}])),
        json!([{"type": "reasoning.text", "index": 0, "text": "B", "signature": "sig"}]),
    );
    assert_eq!(
        merged,
        json!([{"type": "reasoning.text", "id": "r1", "index": 0, "text": "AB", "signature": "sig"}])
    );

    // Different identities never merge; opaque types are appended untouched.
    let separate = merge_reasoning_details(
        Some(json!([{"type": "reasoning.text", "id": "a", "index": 0, "text": "A"}])),
        json!([
            {"type": "reasoning.text", "id": "b", "index": 1, "text": "B"},
            {"type": "reasoning.encrypted", "data": "blob"}
        ]),
    );
    assert_eq!(separate.as_array().map(Vec::len), Some(3));

    // Non-array fragments replace rather than corrupt the accumulator.
    assert_eq!(
        merge_reasoning_details(Some(json!([1])), json!("raw")),
        json!("raw")
    );
}

#[test]
fn alias_values_concatenate_strings_and_merge_single_objects() {
    assert_eq!(merge_reasoning_value(None, json!("a")), json!("a"));
    assert_eq!(
        merge_reasoning_value(Some(json!("a")), json!("b")),
        json!("ab")
    );
    assert_eq!(
        merge_reasoning_value(Some(Value::Null), json!("x")),
        json!("x")
    );

    let first = merge_reasoning_value(
        None,
        json!({"type": "reasoning.text", "id": "r1", "text": "First ", "signature": "signed-a"}),
    );
    let merged = merge_reasoning_value(
        Some(first),
        json!({"type": "reasoning.text", "id": "r1", "text": "last", "provider_extension": "retained"}),
    );
    assert_eq!(merged["text"], "First last");
    assert_eq!(merged["signature"], "signed-a");
    assert_eq!(merged["provider_extension"], "retained");
    assert!(
        merged.is_object(),
        "a single-object alias stays an object: {merged}"
    );
}
