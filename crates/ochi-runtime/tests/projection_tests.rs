//! Chronological `RunItem` projection: UTF-8-safe 4096-byte delta framing,
//! `(round_id, source_id)` identity, exact frame/snapshot reconstruction,
//! terminal reconciliation and the public reply projection.

mod common;

use common::{
    TestResult, apply_frames, artifact, phase_of, round, running, seqs, snapshot, streaming,
    text_of,
};
use ochi_protocol::api::RunSnapshotDto;
use ochi_protocol::domain::{
    CancelActor, ItemBody, ItemState, ReasoningKind, RunItem, RunPhase, RunStatus, TerminalOutcome,
    TextPhase, TokenUsage, ToolStepOutcome, ToolStepStatus,
};
use ochi_protocol::events::{MAX_ITEM_DELTA_BYTES, ServerFrame};
use ochi_protocol::i18n::ErrorCode;
use ochi_protocol::ids::OccurrenceId;
use ochi_runtime::{
    ReasoningDelta, RunProjection, RuntimeError, ToolStepUpdate, accumulate_usage, public_reply,
    reconcile_terminal, split_utf8_chunks,
};
use serde_json::json;

const CAP: usize = MAX_ITEM_DELTA_BYTES;

fn tool(call_id: &str, status: ToolStepStatus) -> ToolStepUpdate {
    ToolStepUpdate {
        call_id: call_id.to_owned(),
        name: "files_read".to_owned(),
        status,
        outcome: None,
        arguments: Some(json!({"path": "/data/a.txt"})),
        output: None,
        screenshot_artifact_id: None,
        duration_ms: None,
    }
}

fn finished(call_id: &str, output: &str) -> ToolStepUpdate {
    ToolStepUpdate {
        outcome: Some(ToolStepOutcome::Success),
        output: Some(output.to_owned()),
        duration_ms: Some(12),
        ..tool(call_id, ToolStepStatus::Completed)
    }
}

fn reasoning(source: &str, text: &str, done: bool) -> ReasoningDelta {
    ReasoningDelta {
        source_id: source.to_owned(),
        kind: ReasoningKind::Reasoning,
        text: text.to_owned(),
        done,
    }
}

fn deltas(frames: &[ServerFrame]) -> Vec<&str> {
    frames
        .iter()
        .filter_map(|f| match f {
            ServerFrame::ItemDelta { delta, .. } => Some(delta.as_str()),
            _ => None,
        })
        .collect()
}

/// Deterministic mixed-width text (1-, 2-, 3- and 4-byte scalars) without a rand dependency.
fn mixed_text(chars: usize, mut seed: u64) -> String {
    const ALPHABET: [char; 6] = ['a', 'é', '中', '😀', 'z', 'ß'];
    (0..chars)
        .map(|_| {
            seed = seed
                .wrapping_mul(6_364_136_223_846_793_005)
                .wrapping_add(1_442_695_040_888_963_407);
            ALPHABET[usize::try_from(seed >> 33).unwrap_or(0) % ALPHABET.len()]
        })
        .collect()
}

// ── split_utf8_chunks ───────────────────────────────────────────────────────

#[test]
fn empty_text_has_no_chunks_and_short_text_is_one() {
    assert_eq!(split_utf8_chunks("", CAP), Vec::<&str>::new());
    assert_eq!(split_utf8_chunks("hello", CAP), ["hello"]);
    let exact = "a".repeat(CAP);
    assert_eq!(split_utf8_chunks(&exact, CAP), [exact.as_str()]);
    let over = "a".repeat(CAP + 1);
    let lens: Vec<usize> = split_utf8_chunks(&over, CAP)
        .iter()
        .map(|c| c.len())
        .collect();
    assert_eq!(lens, [CAP, 1]);
}

#[test]
fn ascii_text_splits_at_exactly_4096_bytes() {
    let text = "a".repeat(10_000);
    let lens: Vec<usize> = split_utf8_chunks(&text, CAP)
        .iter()
        .map(|c| c.len())
        .collect();
    assert_eq!(lens, [4096, 4096, 1808]);
}

#[test]
fn three_byte_cjk_never_splits_inside_a_character() {
    // 4096 is not a multiple of 3, so every full chunk backs off to 4095.
    let text = "中".repeat(3_000);
    let chunks = split_utf8_chunks(&text, CAP);
    let lens: Vec<usize> = chunks.iter().map(|c| c.len()).collect();
    assert_eq!(lens, [4095, 4095, 810]);
    assert_eq!(chunks.concat(), text);
    assert!(chunks.iter().all(|c| c.chars().all(|ch| ch == '中')));
}

#[test]
fn four_byte_emoji_pack_exactly_and_misaligned_runs_back_off() {
    let emoji = "😀".repeat(3_000);
    let lens: Vec<usize> = split_utf8_chunks(&emoji, CAP)
        .iter()
        .map(|c| c.len())
        .collect();
    assert_eq!(lens, [4096, 4096, 3808]);

    // One leading ASCII byte shifts every code point off the 4096 boundary.
    let shifted = format!("a{}", "😀".repeat(2_000));
    let chunks = split_utf8_chunks(&shifted, CAP);
    assert_eq!(chunks[0].len(), 4093);
    assert_eq!(chunks.concat(), shifted);
}

#[test]
fn a_tiny_cap_is_raised_to_hold_one_scalar_and_always_makes_progress() {
    assert_eq!(split_utf8_chunks("😀😀", 1), ["😀", "😀"]);
    assert_eq!(
        split_utf8_chunks("a😀b", 0),
        ["a", "😀", "b"],
        "a zero cap behaves as the 4-byte minimum"
    );
}

#[test]
fn chunking_invariants_hold_for_arbitrary_mixed_text() {
    for (seed, chars) in [
        (1_u64, 1),
        (2, 17),
        (3, 1_024),
        (4, 4_095),
        (5, 9_999),
        (6, 30_000),
    ] {
        let text = mixed_text(chars, seed);
        for cap in [4, 5, 63, 4096] {
            let chunks = split_utf8_chunks(&text, cap);
            assert_eq!(chunks.concat(), text, "lossless (seed {seed}, cap {cap})");
            let last = chunks.len().saturating_sub(1);
            for (i, chunk) in chunks.iter().enumerate() {
                assert!(
                    !chunk.is_empty() && chunk.len() <= cap.max(4),
                    "seed {seed} cap {cap}: {}",
                    chunk.len()
                );
                if i < last {
                    assert!(
                        chunk.len() + 4 > cap.max(4),
                        "wasteful split: {} of {cap}",
                        chunk.len()
                    );
                }
            }
        }
    }
}

// ── append_text framing ─────────────────────────────────────────────────────

#[test]
fn oversized_provider_chunks_become_bounded_utf8_deltas() {
    for (label, text) in [
        ("ascii", "a".repeat(10_000)),
        ("cjk", "你好".repeat(5_000)),
        ("emoji", "🙂".repeat(5_000)),
        ("mixed", mixed_text(20_000, 99)),
    ] {
        let mut p = RunProjection::new(running());
        let frames = p
            .append_text(&round("round-1"), "text", &text, TextPhase::Final)
            .unwrap_or_default();

        assert!(
            matches!(frames[0], ServerFrame::ItemStarted { .. }),
            "{label}"
        );
        let parts = deltas(&frames);
        assert!(parts.len() >= 2, "{label}");
        assert!(
            parts.iter().all(|d| d.len() <= CAP),
            "{label}: delta over 4096 bytes"
        );
        assert_eq!(parts.concat(), text, "{label}");
        assert_eq!(text_of(&p.snapshot().items[0]), text, "{label}");
        // One monotonic sequence number per frame, no gaps.
        let numbers = seqs(&frames);
        assert_eq!(
            numbers,
            (1..=i64::try_from(frames.len()).unwrap_or(0)).collect::<Vec<_>>(),
            "{label}"
        );
        assert_eq!(p.seq(), *numbers.last().unwrap_or(&0));
    }
}

#[test]
fn delta_frames_never_carry_the_accumulated_body() -> TestResult {
    let mut p = RunProjection::new(running());
    let r = round("round-1");
    let piece = "p".repeat(100);
    let mut largest = 0;
    for _ in 0..500 {
        for frame in p.append_text(&r, "text", &piece, TextPhase::Pending)? {
            largest = largest.max(serde_json::to_string(&frame)?.len());
        }
    }
    assert_eq!(text_of(&p.snapshot().items[0]).len(), 50_000);
    assert!(
        largest < 400,
        "a delta frame grew with the body: {largest} bytes"
    );
    Ok(())
}

#[test]
fn consecutive_chunks_of_one_source_reuse_the_streaming_item() -> TestResult {
    let mut p = RunProjection::new(running());
    let r = round("round-1");
    let first = p.append_text(&r, "text", "Hel", TextPhase::Pending)?;
    let second = p.append_text(&r, "text", "lo", TextPhase::Pending)?;

    assert!(matches!(first[0], ServerFrame::ItemStarted { .. }));
    assert_eq!(second.len(), 1);
    assert!(matches!(&second[0], ServerFrame::ItemDelta { delta, .. } if delta == "lo"));
    assert_eq!(p.snapshot().items.len(), 1);
    assert_eq!(text_of(&p.snapshot().items[0]), "Hello");
    assert_eq!(p.snapshot().items[0].id, OccurrenceId::from_raw("item-1"));
    Ok(())
}

#[test]
fn round_and_source_identity_are_never_inferred_from_text() -> TestResult {
    let mut p = RunProjection::new(running());
    // Same source in two rounds, same round with two sources, identical text throughout.
    p.append_text(&round("round-1"), "text", "same", TextPhase::Pending)?;
    p.append_text(&round("round-2"), "text", "same", TextPhase::Pending)?;
    p.append_text(&round("round-2"), "other", "same", TextPhase::Pending)?;

    let items = &p.snapshot().items;
    assert_eq!(items.len(), 3);
    let identities: Vec<(&str, &str)> = items
        .iter()
        .map(|i| (i.round_id.as_str(), i.source_id.as_str()))
        .collect();
    assert_eq!(
        identities,
        [
            ("round-1", "text"),
            ("round-2", "text"),
            ("round-2", "other")
        ]
    );
    assert!(
        items
            .windows(2)
            .all(|w| w[0].id != w[1].id && w[0].seq < w[1].seq)
    );
    Ok(())
}

#[test]
fn interleaved_items_open_a_new_chronological_occurrence() -> TestResult {
    let mut p = RunProjection::new(running());
    let r = round("round-1");
    p.append_text(&r, "text", "Before ", TextPhase::Pending)?;
    p.append_reasoning(&r, &reasoning("think", "hmm", false))?;
    p.append_text(&r, "text", "after", TextPhase::Pending)?;
    p.update_tool(&r, tool("call-1", ToolStepStatus::Running), true)?;
    p.append_text(&r, "text", "!", TextPhase::Pending)?;

    let kinds: Vec<&str> = p
        .snapshot()
        .items
        .iter()
        .map(|i| match i.body {
            ItemBody::Text { .. } => "text",
            ItemBody::Reasoning { .. } => "reasoning",
            ItemBody::Tool { .. } => "tool",
        })
        .collect();
    assert_eq!(kinds, ["text", "reasoning", "text", "tool", "text"]);
    // Each occurrence keeps its own position and text.
    assert_eq!(text_of(&p.snapshot().items[0]), "Before ");
    assert_eq!(text_of(&p.snapshot().items[2]), "after");
    assert_eq!(text_of(&p.snapshot().items[4]), "!");
    Ok(())
}

#[test]
fn a_later_phase_updates_every_earlier_occurrence_of_the_source() -> TestResult {
    let mut p = RunProjection::new(running());
    let r = round("round-1");
    p.append_text(&r, "text", "one", TextPhase::Pending)?;
    p.append_reasoning(&r, &reasoning("think", "hmm", true))?;
    p.append_text(&r, "text", "two", TextPhase::Pending)?;
    p.append_text(&round("round-2"), "text", "other round", TextPhase::Pending)?;

    let before = p.seq();
    let frames = p.append_text(&r, "text", "", TextPhase::Commentary)?;
    assert_eq!(
        frames.len(),
        2,
        "one update per affected occurrence, no new item"
    );
    assert!(
        frames
            .iter()
            .all(|f| matches!(f, ServerFrame::ItemUpdated { .. }))
    );
    assert_eq!(p.seq(), before + 2);

    let phases: Vec<Option<TextPhase>> = p.snapshot().items.iter().map(phase_of).collect();
    assert_eq!(
        phases,
        [
            Some(TextPhase::Commentary),
            None,
            Some(TextPhase::Commentary),
            Some(TextPhase::Pending)
        ],
        "other rounds are untouched"
    );
    // Re-announcing the same phase is a no-op.
    assert_eq!(
        p.append_text(&r, "text", "", TextPhase::Commentary)?,
        Vec::<ServerFrame>::new()
    );
    Ok(())
}

#[test]
fn identity_is_mandatory_and_terminal_runs_reject_output() {
    let mut p = RunProjection::new(running());
    for result in [
        p.append_text(&round(""), "text", "x", TextPhase::Pending),
        p.append_text(&round("round-1"), "", "x", TextPhase::Pending),
        p.append_reasoning(&round(""), &reasoning("r", "x", false)),
        p.append_reasoning(&round("round-1"), &reasoning("", "x", false)),
    ] {
        assert!(
            matches!(result, Err(RuntimeError::InvalidInput(_))),
            "{result:?}"
        );
    }
    assert_eq!(
        p.seq(),
        0,
        "rejected input must not consume sequence numbers"
    );

    let mut done = RunProjection::new(snapshot(RunPhase::Terminal {
        outcome: TerminalOutcome::Completed,
    }));
    assert!(matches!(
        done.append_text(&round("r"), "t", "x", TextPhase::Final),
        Err(RuntimeError::Cancelled)
    ));
    assert!(matches!(
        done.append_reasoning(&round("r"), &reasoning("t", "x", false)),
        Err(RuntimeError::Cancelled)
    ));
    assert!(matches!(
        done.end_round(&round("r"), true),
        Err(RuntimeError::Cancelled)
    ));
    assert!(matches!(
        done.update_tool(&round("r"), tool("c", ToolStepStatus::Running), true),
        Err(RuntimeError::Cancelled)
    ));
    assert!(matches!(
        done.update_tool_progress("c", String::new()),
        Err(RuntimeError::Cancelled)
    ));
}

#[test]
fn frames_reconstruct_the_snapshot_exactly() -> TestResult {
    let mut p = RunProjection::new(running());
    let (r1, r2) = (round("round-1"), round("round-2"));
    let mut frames = Vec::new();

    frames.extend(p.append_reasoning(&r1, &reasoning("think", "plan the work", false))?);
    frames.extend(p.append_text(&r1, "text", "Checking ", TextPhase::Pending)?);
    frames.extend(p.append_text(&r1, "text", "wörld 😀", TextPhase::Pending)?);
    frames.extend(p.update_tool(&r1, tool("call-1", ToolStepStatus::Running), true)?);
    frames.push(p.update_tool_progress("call-1", "partial output".to_owned())?);
    frames.extend(p.update_tool(&r1, finished("call-1", "file body"), true)?);
    frames.extend(p.append_reasoning(&r1, &reasoning("think", "", true))?);
    frames.extend(p.end_round(&r1, false)?);
    frames.extend(p.append_text(&r2, "text", &mixed_text(9_000, 7), TextPhase::Pending)?);
    frames.extend(p.append_text(&r2, "text", "", TextPhase::Final)?);
    frames.extend(p.end_round(&r2, true)?);
    frames.push(p.add_usage(&TokenUsage {
        input_tokens: Some(3),
        ..TokenUsage::default()
    }));

    let mut rebuilt: Vec<RunItem> = Vec::new();
    apply_frames(&mut rebuilt, &frames);
    assert_eq!(rebuilt, p.snapshot().items);

    let numbers = seqs(&frames);
    assert_eq!(
        numbers,
        (1..=p.seq()).collect::<Vec<_>>(),
        "gap-free, strictly increasing"
    );
    Ok(())
}

// ── Reasoning ───────────────────────────────────────────────────────────────

#[test]
fn reasoning_done_closes_only_matching_streaming_occurrences() -> TestResult {
    let mut p = RunProjection::new(running());
    let r = round("round-1");
    p.append_reasoning(&r, &reasoning("a", "first", false))?;
    p.append_reasoning(&r, &reasoning("b", "other", false))?;
    p.append_reasoning(&round("round-2"), &reasoning("a", "other round", false))?;

    let frames = p.append_reasoning(&r, &reasoning("a", "", true))?;
    assert_eq!(frames.len(), 1);
    assert!(matches!(
        frames[0],
        ServerFrame::ItemStateChanged {
            state: ItemState::Completed,
            ..
        }
    ));
    let states: Vec<ItemState> = p.snapshot().items.iter().map(|i| i.state).collect();
    assert_eq!(
        states,
        [
            ItemState::Completed,
            ItemState::Streaming,
            ItemState::Streaming
        ]
    );

    // Once closed, further text for the source opens a fresh occurrence.
    p.append_reasoning(&r, &reasoning("a", "again", false))?;
    assert_eq!(p.snapshot().items.len(), 4);
    assert_eq!(text_of(&p.snapshot().items[0]), "first");
    Ok(())
}

#[test]
fn reasoning_keeps_its_kind_per_occurrence() -> TestResult {
    let mut p = RunProjection::new(running());
    let r = round("round-1");
    p.append_reasoning(
        &r,
        &ReasoningDelta {
            kind: ReasoningKind::Summary,
            ..reasoning("s", "short", false)
        },
    )?;
    p.append_reasoning(&r, &reasoning("t", "long", false))?;
    let kinds: Vec<ReasoningKind> = p
        .snapshot()
        .items
        .iter()
        .filter_map(|i| match i.body {
            ItemBody::Reasoning { reasoning_kind, .. } => Some(reasoning_kind),
            _ => None,
        })
        .collect();
    assert_eq!(kinds, [ReasoningKind::Summary, ReasoningKind::Reasoning]);
    Ok(())
}

// ── end_round ───────────────────────────────────────────────────────────────

#[test]
fn end_round_finalises_text_phase_and_completes_streaming_items() -> TestResult {
    let mut p = RunProjection::new(running());
    let (r1, r2) = (round("round-1"), round("round-2"));
    p.append_text(&r1, "pending", "a", TextPhase::Pending)?;
    p.append_text(&r1, "commentary", "b", TextPhase::Commentary)?;
    p.append_reasoning(&r1, &reasoning("think", "c", false))?;
    p.update_tool(&r1, tool("call-1", ToolStepStatus::Running), true)?;
    p.append_text(&r2, "text", "d", TextPhase::Pending)?;

    // A tool-calling round: undecided text is commentary, tools keep running.
    let frames = p.end_round(&r1, false)?;
    let items = &p.snapshot().items;
    assert_eq!(phase_of(&items[0]), Some(TextPhase::Commentary));
    assert_eq!(items[0].state, ItemState::Completed);
    assert_eq!(items[2].state, ItemState::Completed);
    assert_eq!(
        items[3].state,
        ItemState::Streaming,
        "running tools are not closed by a round end"
    );
    assert_eq!(
        items[4].state,
        ItemState::Streaming,
        "other rounds are untouched"
    );
    // Phase changes carry the item; pure state changes do not.
    assert!(matches!(frames[0], ServerFrame::ItemUpdated { .. }));
    assert!(
        frames
            .iter()
            .any(|f| matches!(f, ServerFrame::ItemStateChanged { .. }))
    );

    // The final round promotes undecided text, but never rewrites commentary.
    p.end_round(&r2, true)?;
    assert_eq!(phase_of(&p.snapshot().items[4]), Some(TextPhase::Final));
    let mut again = RunProjection::new(running());
    again.append_text(&r1, "commentary", "b", TextPhase::Commentary)?;
    again.end_round(&r1, true)?;
    assert_eq!(
        phase_of(&again.snapshot().items[0]),
        Some(TextPhase::Commentary)
    );
    // Ending a round twice changes nothing.
    assert_eq!(again.end_round(&r1, true)?, Vec::<ServerFrame>::new());
    Ok(())
}

// ── Tools ───────────────────────────────────────────────────────────────────

#[test]
fn a_tool_occurrence_moves_from_running_to_completed_in_place() -> TestResult {
    let mut p = RunProjection::new(running());
    let r = round("round-1");
    let started = p.update_tool(&r, tool("call-1", ToolStepStatus::Running), true)?;
    assert!(
        matches!(&started[0], ServerFrame::ItemStarted { item, .. } if item.state == ItemState::Streaming)
    );

    let done = p.update_tool(&r, finished("call-1", "ok"), true)?;
    assert!(
        matches!(&done[0], ServerFrame::ItemUpdated { item, .. } if item.state == ItemState::Completed)
    );
    assert_eq!(p.snapshot().items.len(), 1);
    match &p.snapshot().items[0].body {
        ItemBody::Tool {
            status,
            outcome,
            output,
            duration_ms,
            ..
        } => {
            assert_eq!(*status, ToolStepStatus::Completed);
            assert_eq!(*outcome, Some(ToolStepOutcome::Success));
            assert_eq!(output.as_deref(), Some("ok"));
            assert_eq!(*duration_ms, Some(12));
        }
        other => return Err(format!("expected a tool item, got {other:?}").into()),
    }
    Ok(())
}

#[test]
fn a_provider_tool_id_reused_in_another_round_keeps_both_occurrences() -> TestResult {
    let mut p = RunProjection::new(running());
    p.update_tool(&round("round-1"), finished("call-1", "first"), true)?;
    p.update_tool(
        &round("round-2"),
        tool("call-1", ToolStepStatus::Running),
        true,
    )?;
    assert_eq!(p.snapshot().items.len(), 2);

    // Progress only ever lands on the live (running) occurrence.
    p.update_tool_progress("call-1", "streaming...".to_owned())?;
    let outputs: Vec<Option<&str>> = p
        .snapshot()
        .items
        .iter()
        .map(|i| match &i.body {
            ItemBody::Tool { output, .. } => output.as_deref(),
            _ => None,
        })
        .collect();
    assert_eq!(outputs, [Some("first"), Some("streaming...")]);

    p.update_tool(&round("round-2"), finished("call-1", "second"), true)?;
    assert!(
        matches!(
            p.update_tool_progress("call-1", "late".to_owned()),
            Err(RuntimeError::InvalidInput(message))
                if message == "tool has no running occurrence"
        ),
        "a completed occurrence is never matched again"
    );
    assert!(matches!(
        p.update_tool_progress("", String::new()),
        Err(RuntimeError::InvalidInput(message)) if message == "tool progress requires source identity"
    ));
    Ok(())
}

#[test]
fn cancelling_allows_finishing_a_running_tool_but_not_starting_one() -> TestResult {
    let mut p = RunProjection::new(running());
    let r = round("round-1");
    p.update_tool(&r, tool("call-1", ToolStepStatus::Running), true)?;
    p.set_phase(
        RunPhase::Cancelling {
            actor: CancelActor::User,
        },
        None,
        None,
    );

    // The real outcome of work already in flight is preserved...
    p.update_tool(&r, finished("call-1", "done despite cancel"), false)?;
    // ...but nothing new may begin, and an unknown tool cannot be "finished".
    assert!(matches!(
        p.update_tool(&r, tool("call-2", ToolStepStatus::Running), false),
        Err(RuntimeError::Cancelled)
    ));
    assert!(matches!(
        p.update_tool(&r, finished("call-3", "x"), false),
        Err(RuntimeError::Cancelled)
    ));
    // Restarting the finished tool counts as new work too.
    assert!(matches!(
        p.update_tool(&r, tool("call-1", ToolStepStatus::Running), false),
        Err(RuntimeError::Cancelled)
    ));
    assert_eq!(p.snapshot().items.len(), 1);

    p.set_phase(
        RunPhase::Terminal {
            outcome: TerminalOutcome::Cancelled {
                actor: CancelActor::User,
            },
        },
        None,
        None,
    );
    match &p.snapshot().items[0].body {
        ItemBody::Tool { status, .. } => assert_eq!(*status, ToolStepStatus::Completed),
        other => return Err(format!("expected a tool item, got {other:?}").into()),
    }
    assert_eq!(p.snapshot().items[0].state, ItemState::Completed);
    Ok(())
}

// ── Terminal reconciliation ─────────────────────────────────────────────────

#[test]
fn terminal_phase_closes_streaming_items_as_interrupted_without_promoting_text() -> TestResult {
    let mut p = RunProjection::new(running());
    let r = round("round-1");
    p.append_text(&r, "text", "partial answer", TextPhase::Pending)?;
    p.append_reasoning(&r, &reasoning("think", "hmm", false))?;
    p.update_tool(&r, tool("call-1", ToolStepStatus::Running), true)?;
    p.update_tool(&r, finished("call-2", "ok"), true)?;
    p.set_phase(RunPhase::Running, None, Some(true));
    assert!(p.snapshot().computer_granted);
    assert_eq!(streaming(&p.snapshot().items), 3);

    let outcome = TerminalOutcome::Interrupted {
        code: ErrorCode::RunInterrupted,
        message: "interrupted".to_owned(),
    };
    let frames = p.set_phase(RunPhase::Terminal { outcome }, None, None);

    // Three closures (text, reasoning, running tool) then the terminal phase frame.
    assert_eq!(frames.len(), 4);
    assert!(matches!(
        &frames[0],
        ServerFrame::ItemStateChanged {
            state: ItemState::Interrupted,
            ..
        }
    ));
    assert!(
        matches!(&frames[2], ServerFrame::ItemUpdated { item, .. } if item.state == ItemState::Interrupted)
    );
    assert!(matches!(
        &frames[3],
        ServerFrame::RunPhaseChanged {
            phase: RunPhase::Terminal { .. },
            ..
        }
    ));
    assert_eq!(
        seqs(&frames),
        [p.seq() - 3, p.seq() - 2, p.seq() - 1, p.seq()]
    );

    let snap = p.snapshot();
    assert_eq!(snap.phase.status(), RunStatus::Interrupted);
    assert!(
        !snap.computer_granted,
        "a finished run never keeps its computer grant"
    );
    assert_eq!(snap.items[0].state, ItemState::Interrupted);
    assert_eq!(
        phase_of(&snap.items[0]),
        Some(TextPhase::Pending),
        "interrupted text never becomes final"
    );
    assert_eq!(snap.items[1].state, ItemState::Interrupted);
    match &snap.items[2].body {
        ItemBody::Tool {
            status, outcome, ..
        } => {
            assert_eq!(
                *status,
                ToolStepStatus::Failed,
                "a tool that never reported cannot be 'running'"
            );
            assert_eq!(*outcome, Some(ToolStepOutcome::Failure));
        }
        other => return Err(format!("expected a tool item, got {other:?}").into()),
    }
    assert_eq!(
        snap.items[3].state,
        ItemState::Completed,
        "finished tools are untouched"
    );
    Ok(())
}

#[test]
fn restoring_a_terminal_snapshot_reconciles_leaked_streaming_state() {
    let mut dirty = snapshot(RunPhase::Terminal {
        outcome: TerminalOutcome::Completed,
    });
    dirty.computer_granted = true;
    let mut p = RunProjection::new(running());
    let _ = p.append_text(&round("r"), "t", "x", TextPhase::Pending);
    dirty.items = p.snapshot().items.clone();

    let clean = reconcile_terminal(dirty);
    assert!(!clean.computer_granted);
    assert_eq!(clean.items[0].state, ItemState::Interrupted);

    // A live run is left exactly as it was.
    let mut live = running();
    live.computer_granted = true;
    live.items = p.snapshot().items.clone();
    let untouched = reconcile_terminal(live.clone());
    assert_eq!(untouched.items, live.items);
    assert!(untouched.computer_granted);

    // `replace` reconciles too.
    let mut replaced = RunProjection::new(running());
    let mut terminal = snapshot(RunPhase::Terminal {
        outcome: TerminalOutcome::Completed,
    });
    terminal.items = p.snapshot().items.clone();
    replaced.replace(terminal);
    assert_eq!(streaming(&replaced.snapshot().items), 0);
}

#[test]
fn phases_report_their_flat_status() {
    for (phase, status, terminal) in [
        (RunPhase::Queued, RunStatus::Queued, false),
        (RunPhase::Running, RunStatus::Running, false),
        (
            RunPhase::WaitingResource {
                resource: "desktop".to_owned(),
            },
            RunStatus::WaitingResource,
            false,
        ),
        (
            RunPhase::Cancelling {
                actor: CancelActor::Timeout,
            },
            RunStatus::Cancelling,
            false,
        ),
        (
            RunPhase::Terminal {
                outcome: TerminalOutcome::Completed,
            },
            RunStatus::Completed,
            true,
        ),
        (
            RunPhase::Terminal {
                outcome: TerminalOutcome::Cancelled {
                    actor: CancelActor::System,
                },
            },
            RunStatus::Cancelled,
            true,
        ),
    ] {
        assert_eq!(phase.status(), status);
        assert_eq!(phase.is_terminal(), terminal);
        assert_eq!(RunProjection::new(snapshot(phase)).status(), status);
    }
}

// ── public_reply ────────────────────────────────────────────────────────────

fn text_item(
    seq: i64,
    round_id: &str,
    source: &str,
    phase: TextPhase,
    state: ItemState,
    text: &str,
) -> RunItem {
    RunItem {
        id: OccurrenceId::from_raw(format!("item-{seq}")),
        seq,
        source_id: source.to_owned(),
        round_id: round(round_id),
        state,
        body: ItemBody::Text {
            phase,
            text: text.to_owned(),
        },
    }
}

fn with_items(phase: RunPhase, items: Vec<RunItem>) -> RunSnapshotDto {
    RunSnapshotDto {
        items,
        ..snapshot(phase)
    }
}

fn done() -> RunPhase {
    RunPhase::Terminal {
        outcome: TerminalOutcome::Completed,
    }
}

#[test]
fn a_completed_reply_keeps_only_final_text_when_any_exists() {
    let snap = with_items(
        done(),
        vec![
            text_item(
                1,
                "r1",
                "text",
                TextPhase::Commentary,
                ItemState::Completed,
                "Let me look.",
            ),
            text_item(
                2,
                "r2",
                "text",
                TextPhase::Final,
                ItemState::Completed,
                "The answer is 4.",
            ),
            text_item(
                3,
                "r3",
                "stray",
                TextPhase::Pending,
                ItemState::Completed,
                "stale pending",
            ),
        ],
    );
    assert_eq!(public_reply(&snap), "The answer is 4.");
}

#[test]
fn a_completed_run_without_final_text_keeps_its_progress() {
    let snap = with_items(
        done(),
        vec![
            text_item(
                1,
                "r1",
                "text",
                TextPhase::Commentary,
                ItemState::Completed,
                "Progress note.",
            ),
            text_item(
                2,
                "r2",
                "text",
                TextPhase::Pending,
                ItemState::Completed,
                "Unclassified text.",
            ),
        ],
    );
    assert_eq!(public_reply(&snap), "Progress note.\n\nUnclassified text.");

    // Whitespace-only finals do not count as a final answer.
    let blank_final = with_items(
        done(),
        vec![
            text_item(
                1,
                "r1",
                "text",
                TextPhase::Commentary,
                ItemState::Completed,
                "Kept.",
            ),
            text_item(
                2,
                "r2",
                "text",
                TextPhase::Final,
                ItemState::Completed,
                "   \n",
            ),
        ],
    );
    assert_eq!(public_reply(&blank_final), "Kept.");
}

#[test]
fn an_interrupted_partial_reply_is_preserved_in_full_and_never_dropped_as_commentary() {
    for outcome in [
        TerminalOutcome::Interrupted {
            code: ErrorCode::RunInterrupted,
            message: "m".to_owned(),
        },
        TerminalOutcome::Failed {
            code: ErrorCode::RunFailed,
            message: "m".to_owned(),
            params: None,
        },
        TerminalOutcome::Cancelled {
            actor: CancelActor::User,
        },
    ] {
        let snap = with_items(
            RunPhase::Terminal { outcome },
            vec![
                text_item(
                    1,
                    "r1",
                    "text",
                    TextPhase::Commentary,
                    ItemState::Completed,
                    "Looking around.",
                ),
                text_item(
                    2,
                    "r2",
                    "text",
                    TextPhase::Final,
                    ItemState::Interrupted,
                    "Half an answ",
                ),
            ],
        );
        assert_eq!(public_reply(&snap), "Looking around.\n\nHalf an answ");
    }
    // Running snapshots (e.g. a mid-run poll) show everything so far.
    let live = with_items(
        RunPhase::Running,
        vec![
            text_item(
                1,
                "r1",
                "text",
                TextPhase::Commentary,
                ItemState::Completed,
                "a",
            ),
            text_item(
                2,
                "r1",
                "other",
                TextPhase::Final,
                ItemState::Streaming,
                "b",
            ),
        ],
    );
    assert_eq!(public_reply(&live), "a\n\nb");
}

#[test]
fn adjacent_occurrences_of_one_source_are_joined_verbatim_across_interleaved_reasoning()
-> TestResult {
    let mut p = RunProjection::new(running());
    let r = round("round-1");
    p.append_text(&r, "text", "```rust\nlet x =", TextPhase::Final)?;
    p.append_reasoning(&r, &reasoning("think", "what next?", true))?;
    p.append_text(&r, "text", " 1;\n```", TextPhase::Final)?;
    p.append_text(&round("round-2"), "text", "Done.", TextPhase::Final)?;

    let mut snap = p.snapshot().clone();
    snap.phase = done();
    assert_eq!(
        public_reply(&snap),
        "```rust\nlet x = 1;\n```\n\nDone.",
        "same (round, source) joins without a separator; distinct blocks get a blank line"
    );
    Ok(())
}

// ── Usage & artifacts ───────────────────────────────────────────────────────

#[test]
fn usage_accumulates_additively_and_keeps_unreported_fields_absent() {
    let mut total = TokenUsage::default();
    accumulate_usage(
        &mut total,
        &TokenUsage {
            input_tokens: Some(10),
            output_tokens: Some(2),
            ..TokenUsage::default()
        },
    );
    accumulate_usage(
        &mut total,
        &TokenUsage {
            input_tokens: Some(5),
            cached_tokens: Some(4),
            ..TokenUsage::default()
        },
    );
    accumulate_usage(
        &mut total,
        &TokenUsage {
            reasoning_tokens: Some(u64::MAX),
            ..TokenUsage::default()
        },
    );
    accumulate_usage(
        &mut total,
        &TokenUsage {
            reasoning_tokens: Some(9),
            ..TokenUsage::default()
        },
    );
    assert_eq!(
        total,
        TokenUsage {
            input_tokens: Some(15),
            output_tokens: Some(2),
            total_tokens: None,
            cached_tokens: Some(4),
            reasoning_tokens: Some(u64::MAX),
        }
    );
}

#[test]
fn usage_and_artifact_updates_are_sequenced_frames() {
    let mut p = RunProjection::new(running());
    let frame = p.add_usage(&TokenUsage {
        total_tokens: Some(7),
        ..TokenUsage::default()
    });
    assert!(
        matches!(&frame, ServerFrame::RunPhaseChanged { seq: 1, usage: Some(u), .. } if u.total_tokens == Some(7))
    );
    p.add_usage(&TokenUsage {
        total_tokens: Some(3),
        ..TokenUsage::default()
    });
    assert_eq!(p.snapshot().usage.total_tokens, Some(10));

    let mut first = artifact("report.txt");
    let published = p.publish_artifact(first.clone());
    assert!(
        matches!(&published, ServerFrame::RunArtifactPublished { seq: 3, artifact, .. } if artifact.id == first.id)
    );
    assert_eq!(
        match &published {
            ServerFrame::RunArtifactPublished { artifact, .. } => artifact.version,
            _ => 0,
        },
        1,
        "the publish frame carries the full public artifact metadata"
    );
    // Re-publishing the same artifact replaces it (new version) rather than duplicating.
    first.version = 2;
    p.publish_artifact(first.clone());
    p.publish_artifact(artifact("other.txt"));
    assert_eq!(p.snapshot().artifacts.len(), 2);
    assert_eq!(p.snapshot().artifacts[0].version, 2);
    assert_eq!(p.seq(), 5);
}
