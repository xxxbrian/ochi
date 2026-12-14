//! Comprehensive integration tests for `ochi-client-core`, covering all
//! proven invariants from `shared/conversation/presentation.test.cjs` and
//! the client architecture requirements.

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::assert_is_empty,
    reason = "a failed expectation is a failed test"
)]

use std::collections::HashMap;

use chrono::{DateTime, TimeZone, Utc};
use ochi_client_core::controller::{
    ConversationController, HISTORY_PAGE_SIZE, InstructionReceiptStatus, OwnerKey, PendingRunDto,
};
use ochi_client_core::domain_helpers::{
    AppearanceMode, ApprovalFieldKind, ClientUiPreferencesPatch, DensityMode, FileKind, LookStyle,
    MentionCandidate, PlatformSpeechCapabilities, PreferencesQueue, ResolvedDictationSource,
    append_dictation, apply_mention, bucket_threads, build_reply_target,
    chronological_group_entries, chunk_speech_markdown, classify_file, context_label,
    decision_outcome, export_transcript_markdown, file_language, file_type_label, filter_mentions,
    format_bytes, format_decision_receipt, is_same_origin, localize_approval, mention_query,
    mention_spans, move_model, needs_date_separator, opens_in_dock, parse_csv, parse_peer_reply,
    resolve_chat_model, resolve_dictation_source, run_ended_by_expiry, split_handoff,
    supports_client_model_picker, waiting_action,
};
use ochi_client_core::presentation::{
    BlockRole, DescribeHeaderInput, HeaderState, PermissionDecision, ProcessEntry,
    ProcessEntryBody, ProcessRow, QueueResource, ReasoningEntry, StepMotion, StepVisualState,
    ToolFamily, ToolStep, TranscriptItem, ViewContext, computer_queue_progress, counted_steps,
    describe_header, describe_work_status, effort_label, format_reasoning_text,
    format_step_duration, group_process_entries, group_search_sources, is_groupable_step,
    parse_search_output, permission_answer_decision, permission_decision, plan_transcript,
    process_elapsed_milliseconds, process_has_content, project_message, project_search_sources,
    public_web_url, stabilise_transcript, step_families, step_motion, step_state, tool_info,
    tool_subject, website_info,
};
use ochi_client_core::stream::{
    RunStreamReducer, StreamAction, is_live_run_status, is_streamable_status,
};
use ochi_client_core::view_model::{
    export_conversation_view, export_preferences_view, export_thread_buckets,
};
use ochi_protocol::api::{
    MessageDto, ModelDto, RunHeadDto, RunInstructionDto, RunSnapshotDto, ThreadDto, ThreadHeadDto,
    UpdatePreferencesRequest,
};
use ochi_protocol::domain::{
    ArtifactDto, DecisionOutcome, DictationMode, ItemBody, ItemState, MessageRole, ModelKind,
    ReasoningControlKind, ReasoningKind, RunDecision, RunItem, RunOrigin, RunPhase, RunStatus,
    SpeechSettings, TerminalOutcome, TextPhase, ThreadKind, TitleSource, TokenUsage,
    ToolStepOutcome, ToolStepStatus, UserPreferences, WaitAction, WaitKind, WaitingPrompt,
};
use ochi_protocol::events::ServerFrame;
use ochi_protocol::i18n::{ErrorCode, LanguagePreference, Locale};
use ochi_protocol::ids::{
    ArtifactId, AssistantId, CheckpointId, InstructionId, MessageId, ModelId, OccurrenceId,
    ProviderId, RoundId, RoutineId, RunId, ThreadId, UserId,
};
use serde_json::{Value, json};
use uuid::Uuid;

fn ts(year: i32, month: u32, day: u32, h: u32, m: u32, s: u32) -> DateTime<Utc> {
    Utc.with_ymd_and_hms(year, month, day, h, m, s)
        .single()
        .unwrap_or(DateTime::UNIX_EPOCH)
}

fn uuid_n(n: u128) -> Uuid {
    Uuid::from_u128(n)
}

fn sample_thread(id: ThreadId, kind: ThreadKind) -> ThreadDto {
    ThreadDto {
        id,
        kind,
        assistant_id: Some(AssistantId::from_uuid(uuid_n(900))),
        project_id: None,
        title: "Test thread".to_owned(),
        title_source: TitleSource::Manual,
        model_id: None,
        effort: String::new(),
        workspace_path: "/workspace".to_owned(),
        computer_enabled: false,
        memory_enabled: true,
        pinned_at: None,
        created_at: ts(2026, 11, 10, 10, 0, 0),
        updated_at: ts(2026, 11, 10, 10, 0, 0),
        latest_run_status: None,
        active_run_id: None,
        queued_count: 0,
        member_assistant_ids: Vec::new(),
    }
}

fn sample_snapshot(
    run_id: RunId,
    thread_id: ThreadId,
    seq: i64,
    phase: RunPhase,
) -> RunSnapshotDto {
    RunSnapshotDto {
        run_id,
        thread_id,
        assistant_id: None,
        phase,
        seq,
        origin: RunOrigin::Human,
        background: false,
        holds_thread: true,
        items: Vec::new(),
        model_id: None,
        model_name: Some("GPT-5".to_owned()),
        effort: Some("medium".to_owned()),
        usage: TokenUsage::default(),
        computer_granted: false,
        artifacts: Vec::new(),
        decisions: Vec::new(),
        created_at: ts(2026, 11, 10, 10, 0, 0),
        updated_at: ts(2026, 11, 10, 10, 0, 5),
    }
}

fn sample_message(
    id: MessageId,
    thread_id: ThreadId,
    role: MessageRole,
    content: &str,
    created_at: DateTime<Utc>,
) -> MessageDto {
    MessageDto {
        id,
        thread_id,
        run_id: None,
        sender_assistant_id: None,
        role,
        content: content.to_owned(),
        model_id: None,
        model_name: None,
        effort: None,
        attachments: Vec::new(),
        origin: Some(RunOrigin::Human),
        run_status: None,
        run_duration_ms: None,
        run_error_code: None,
        run_error_message: None,
        step_count: 0,
        has_reasoning: false,
        has_process: false,
        bot_suggestion: None,
        decisions: Vec::new(),
        created_at,
    }
}

fn tool_entry(
    id: &str,
    seq: i64,
    name: &str,
    status: ToolStepStatus,
    outcome: Option<ToolStepOutcome>,
    arguments: Option<Value>,
    output: Option<&str>,
) -> ProcessEntry {
    ProcessEntry {
        id: OccurrenceId::from_raw(id),
        seq,
        source_id: id.to_owned(),
        round_id: RoundId::from_raw("r1"),
        body: ProcessEntryBody::Tool {
            step: ToolStep {
                id: OccurrenceId::from_raw(id),
                name: name.to_owned(),
                status,
                outcome,
                arguments,
                output: output.map(str::to_owned),
                screenshot_artifact_id: None,
                duration_ms: None,
            },
        },
    }
}

fn reasoning_entry(id: &str, seq: i64, text: &str, done: bool) -> ProcessEntry {
    ProcessEntry {
        id: OccurrenceId::from_raw(id),
        seq,
        source_id: id.to_owned(),
        round_id: RoundId::from_raw("r1"),
        body: ProcessEntryBody::Reasoning {
            reasoning: ReasoningEntry {
                id: OccurrenceId::from_raw(id),
                kind: ReasoningKind::Reasoning,
                text: text.to_owned(),
                done,
            },
        },
    }
}

fn progress_entry(
    id: &str,
    seq: i64,
    text: &str,
    pending: bool,
    final_answer: bool,
) -> ProcessEntry {
    ProcessEntry {
        id: OccurrenceId::from_raw(id),
        seq,
        source_id: id.to_owned(),
        round_id: RoundId::from_raw("r1"),
        body: ProcessEntryBody::Progress {
            text: text.to_owned(),
            pending,
            final_answer,
        },
    }
}

fn sample_artifact(id: u128, name: &str, mime: &str) -> ArtifactDto {
    ArtifactDto {
        id: ArtifactId::from_uuid(uuid_n(id)),
        name: name.to_owned(),
        path: format!("/workspace/{name}"),
        mime_type: mime.to_owned(),
        size: 2048,
        url: format!("/api/v1/artifacts/{}/content", uuid_n(id)),
        created_at: ts(2026, 11, 10, 10, 0, 1),
        source_path: Some(format!("/workspace/{name}")),
        version: 1,
        generation: None,
    }
}

// ── 1. Controller Ownership, Adoption, Guards & Reconciliation ────────────────

fn view_context(
    thread_kind: ThreadKind,
    bot_process_visible: bool,
    now: DateTime<Utc>,
) -> ViewContext {
    ViewContext {
        thread_kind,
        bot_process_visible,
        now,
        locale: Locale::En,
    }
}

#[test]
fn controller_ownership_guards_reject_stale_responses_and_adopt_new_thread_in_place() {
    let user_a = UserId::from_uuid(uuid_n(1));
    let user_b = UserId::from_uuid(uuid_n(2));
    let thread_id = ThreadId::from_uuid(uuid_n(10));
    let run_id = RunId::from_uuid(uuid_n(20));

    let draft_owner = OwnerKey::for_draft("https://ochi.example/", Some(user_a), "draft-1");
    let mut ctrl = ConversationController::new(draft_owner.clone());
    assert_eq!(ctrl.owner().origin, "https://ochi.example");
    assert!(!ctrl.is_loading());

    // Begin creating a thread from draft and adopt it in-place without resetting generation.
    let create_guard = ctrl.begin_create_thread();
    assert!(create_guard.is_some());
    let create_guard = create_guard.unwrap_or_else(|| ctrl.current_guard());
    let gen_before = ctrl.generation();

    let created_thread = sample_thread(thread_id, ThreadKind::Direct);
    assert!(ctrl.adopt_created_thread(create_guard, created_thread));
    assert_eq!(ctrl.generation(), gen_before);
    assert_eq!(ctrl.owner().thread_id(), Some(thread_id));
    assert_eq!(ctrl.adopted_from(), Some(&draft_owner));

    // Selecting the adopted owner clears `adopted_from` without resetting state.
    let adopted_owner = OwnerKey::for_thread("https://ochi.example", Some(user_a), thread_id);
    assert!(!ctrl.select(adopted_owner));
    assert!(ctrl.adopted_from().is_none());

    // Send adds optimistic message, completes and follows live run.
    let send_guard = ctrl.begin_send(
        "pending-1",
        "Hello Ochi",
        Vec::new(),
        ts(2026, 11, 10, 10, 0, 0),
    );
    assert!(send_guard.is_some());
    assert_eq!(ctrl.optimistic_messages().len(), 1);
    let send_guard = send_guard.unwrap_or_else(|| ctrl.current_guard());
    let running_snap = sample_snapshot(run_id, thread_id, 1, RunPhase::Running);
    assert!(ctrl.finish_send(send_guard, "pending-1", running_snap, None, None));
    assert_eq!(ctrl.optimistic_messages(), []);
    assert_eq!(ctrl.run().map(|r| r.run_id), Some(run_id));

    // Take a read guard, then switch account -> old guard must be rejected.
    ctrl.set_enabled(true);
    let stale_guard = ctrl.begin_refresh(true);
    assert!(stale_guard.is_some());
    let stale_guard = stale_guard.unwrap_or_else(|| ctrl.current_guard());

    let other_account_owner = OwnerKey::for_thread("https://ochi.example", Some(user_b), thread_id);
    assert!(ctrl.select(other_account_owner));
    assert!(ctrl.run().is_none());

    let head = ThreadHeadDto {
        thread: sample_thread(thread_id, ThreadKind::Direct),
        latest_run: None,
        history_revision: "h1".to_owned(),
        queue_revision: "q1".to_owned(),
        bot_runs: Vec::new(),
    };
    let rec = ctrl.reconcile_head(stale_guard, head, false);
    assert!(!rec.accepted);
    assert!(ctrl.thread().is_none());
}

#[test]
fn controller_head_reconciliation_handles_queued_to_running_transition_and_older_history() {
    let user = UserId::from_uuid(uuid_n(1));
    let thread_id = ThreadId::from_uuid(uuid_n(10));
    let run_id = RunId::from_uuid(uuid_n(20));

    let mut ctrl = ConversationController::new(OwnerKey::for_thread(
        "https://ochi.example",
        Some(user),
        thread_id,
    ));
    ctrl.set_enabled(true);

    // 1. First head sees queued run.
    let guard1 = ctrl
        .begin_refresh(false)
        .unwrap_or_else(|| ctrl.current_guard());
    let head1 = ThreadHeadDto {
        thread: sample_thread(thread_id, ThreadKind::Direct),
        latest_run: Some(RunHeadDto {
            run_id,
            seq: 1,
            status: RunStatus::Queued,
            updated_at: ts(2026, 11, 10, 10, 0, 1),
        }),
        history_revision: "h1".to_owned(),
        queue_revision: "q1".to_owned(),
        bot_runs: Vec::new(),
    };
    let rec1 = ctrl.reconcile_head(guard1, head1, false);
    assert!(rec1.accepted);
    assert!(rec1.fetch_messages);
    assert!(rec1.fetch_queue);
    assert_eq!(rec1.fetch_run, Some(run_id));

    let queued_snap = sample_snapshot(run_id, thread_id, 1, RunPhase::Queued);
    assert_eq!(
        ctrl.apply_run_snapshot(guard1, queued_snap),
        StreamAction::Updated
    );
    assert_eq!(
        ctrl.run()
            .map(ochi_client_core::stream::RunViewState::status),
        Some(RunStatus::Queued)
    );

    // 2. Identical head while idle triggers zero redundant fetches.
    let guard2 = ctrl
        .begin_refresh(false)
        .unwrap_or_else(|| ctrl.current_guard());
    let head2 = ThreadHeadDto {
        thread: sample_thread(thread_id, ThreadKind::Direct),
        latest_run: Some(RunHeadDto {
            run_id,
            seq: 1,
            status: RunStatus::Queued,
            updated_at: ts(2026, 11, 10, 10, 0, 1),
        }),
        history_revision: "h1".to_owned(),
        queue_revision: "q1".to_owned(),
        bot_runs: Vec::new(),
    };
    let rec2 = ctrl.reconcile_head(guard2, head2, false);
    assert!(rec2.accepted);
    assert!(!rec2.fetch_messages);
    assert!(!rec2.fetch_queue);
    assert_eq!(rec2.fetch_run, None);

    // 3. Head advances queued -> running (same run_id) -> must fetch run snapshot.
    let guard3 = ctrl
        .begin_refresh(false)
        .unwrap_or_else(|| ctrl.current_guard());
    let head3 = ThreadHeadDto {
        thread: sample_thread(thread_id, ThreadKind::Direct),
        latest_run: Some(RunHeadDto {
            run_id,
            seq: 2,
            status: RunStatus::Running,
            updated_at: ts(2026, 11, 10, 10, 0, 2),
        }),
        history_revision: "h1".to_owned(),
        queue_revision: "q1".to_owned(),
        bot_runs: Vec::new(),
    };
    let rec3 = ctrl.reconcile_head(guard3, head3, false);
    assert_eq!(rec3.fetch_run, Some(run_id));
    assert_eq!(rec3.follow_run, Some(run_id));

    // 4. Preserves older history pages when merging a full tail page.
    let recent: Vec<MessageDto> = (100_u64..200)
        .map(|i| {
            sample_message(
                MessageId::from_uuid(uuid_n(u128::from(i))),
                thread_id,
                MessageRole::User,
                &format!("msg {i}"),
                ts(2026, 11, 10, 10, 0, 0)
                    + chrono::Duration::seconds(i64::try_from(i).unwrap_or(0)),
            )
        })
        .collect();
    assert_eq!(recent.len(), HISTORY_PAGE_SIZE);
    assert!(ctrl.apply_messages(guard3, recent.clone()));
    assert!(ctrl.has_older());

    let older_req = ctrl.begin_load_older();
    assert!(older_req.is_some());
    let (before_id, older_guard) = older_req.unwrap_or((MessageId::nil(), guard3));
    assert_eq!(before_id, MessageId::from_uuid(uuid_n(100)));

    let older_page: Vec<MessageDto> = (50_u64..100)
        .map(|i| {
            sample_message(
                MessageId::from_uuid(uuid_n(u128::from(i))),
                thread_id,
                MessageRole::User,
                &format!("msg {i}"),
                ts(2026, 11, 10, 10, 0, 0)
                    + chrono::Duration::seconds(i64::try_from(i).unwrap_or(0)),
            )
        })
        .collect();
    assert!(ctrl.apply_older_messages(older_guard, older_page));
    assert_eq!(ctrl.messages().len(), 150);

    // Re-applying tail page preserves the 50 older messages.
    assert!(ctrl.apply_messages(older_guard, recent));
    assert_eq!(ctrl.messages().len(), 150);

    // Applying pending queue works cleanly.
    assert!(ctrl.apply_queue(
        older_guard,
        vec![PendingRunDto {
            run_id: RunId::from_uuid(uuid_n(99)),
            thread_id,
            message: "Next turn".to_owned(),
            attachments: Vec::new(),
            created_at: ts(2026, 11, 10, 10, 5, 0),
        }]
    ));
    assert_eq!(ctrl.pending_runs().len(), 1);
}

#[test]
fn a_terminal_head_after_restart_supersedes_a_higher_in_memory_sequence() {
    let thread_id = ThreadId::from_uuid(uuid_n(10));
    let run_id = RunId::from_uuid(uuid_n(20));
    let mut ctrl = ConversationController::new(OwnerKey::for_thread(
        "https://ochi.example",
        None,
        thread_id,
    ));
    let guard = ctrl.current_guard();
    ctrl.apply_run_snapshot(
        guard,
        sample_snapshot(run_id, thread_id, 99, RunPhase::Running),
    );
    let snapshot = sample_snapshot(
        run_id,
        thread_id,
        4,
        RunPhase::Terminal {
            outcome: TerminalOutcome::Interrupted {
                code: ErrorCode::RunInterrupted,
                message: "interrupted".into(),
            },
        },
    );
    assert_eq!(
        ctrl.apply_run_snapshot(guard, snapshot.clone()),
        StreamAction::Ignored
    );
    let plan = ctrl.reconcile_head(
        guard,
        ThreadHeadDto {
            thread: sample_thread(thread_id, ThreadKind::Direct),
            latest_run: Some(RunHeadDto {
                run_id,
                seq: snapshot.seq,
                status: RunStatus::Interrupted,
                updated_at: snapshot.updated_at,
            }),
            history_revision: "after-restart".into(),
            queue_revision: String::new(),
            bot_runs: Vec::new(),
        },
        false,
    );
    assert_eq!(plan.fetch_run, Some(run_id));
    assert_eq!(plan.follow_run, None);
    assert_eq!(
        ctrl.apply_run_snapshot(guard, snapshot),
        StreamAction::Terminal {
            run_id,
            status: RunStatus::Interrupted,
        }
    );
}

#[test]
fn instruction_tracker_prevents_stale_get_from_regressing_acknowledged_receipt() {
    let user = UserId::from_uuid(uuid_n(1));
    let thread_id = ThreadId::from_uuid(uuid_n(10));
    let run_id = RunId::from_uuid(uuid_n(20));
    let instr_id = InstructionId::from_uuid(uuid_n(30));

    let mut ctrl = ConversationController::new(OwnerKey::for_thread(
        "https://ochi.example",
        Some(user),
        thread_id,
    ));

    let started_rev = ctrl.instructions().current_revision();
    assert!(
        ctrl.instructions_mut()
            .validate_outgoing("Please also check tests")
    );

    let applied_dto = RunInstructionDto {
        id: instr_id,
        run_id,
        client_key: "k1".to_owned(),
        content: "Please also check tests".to_owned(),
        canonical_seq: Some(42),
        queued_run_id: None,
        created_at: ts(2026, 11, 10, 10, 0, 2),
    };
    ctrl.instructions_mut()
        .accept_submitted(applied_dto, Some(RunStatus::Running));
    assert_eq!(
        ctrl.instructions().state().items[0].status,
        InstructionReceiptStatus::Applied
    );

    // Stale GET started before acknowledgement returns the same ID still pending.
    let stale_pending = RunInstructionDto {
        id: instr_id,
        run_id,
        client_key: "k1".to_owned(),
        content: "Please also check tests".to_owned(),
        canonical_seq: None,
        queued_run_id: None,
        created_at: ts(2026, 11, 10, 10, 0, 2),
    };
    ctrl.instructions_mut().reconcile_fetched(
        run_id,
        started_rev,
        vec![stale_pending],
        Some(RunStatus::Running),
    );
    // Must remain Applied (not regressed to Pending).
    assert_eq!(
        ctrl.instructions().state().items[0].status,
        InstructionReceiptStatus::Applied
    );
}

// ── 2. Realtime Stream Reducer & Gap Detection ────────────────────────────────

#[test]
fn stream_reducer_reduces_frames_detects_gaps_and_never_synthesizes_completion() {
    let thread_id = ThreadId::from_uuid(uuid_n(10));
    let run_id = RunId::from_uuid(uuid_n(20));
    let mut reducer = RunStreamReducer::new();

    // Status predicates match shared contract.
    for status in [
        RunStatus::Running,
        RunStatus::WaitingUser,
        RunStatus::WaitingResource,
        RunStatus::Cancelling,
    ] {
        assert!(is_streamable_status(status));
        assert!(is_live_run_status(status));
    }
    assert!(!is_streamable_status(RunStatus::Queued));
    assert!(is_live_run_status(RunStatus::Queued));
    for terminal in [
        RunStatus::Completed,
        RunStatus::Failed,
        RunStatus::Cancelled,
        RunStatus::Interrupted,
    ] {
        assert!(!is_streamable_status(terminal));
        assert!(!is_live_run_status(terminal));
    }

    // Initial snapshot at seq 1.
    let snap = sample_snapshot(run_id, thread_id, 1, RunPhase::Running);
    assert_eq!(reducer.follow_snapshot(snap), StreamAction::Updated);

    // seq 2: ItemStarted (text)
    let text_id = OccurrenceId::from_raw("t1");
    let frame_start = ServerFrame::ItemStarted {
        run_id,
        seq: 2,
        item: RunItem {
            id: text_id.clone(),
            seq: 2,
            source_id: "s1".to_owned(),
            round_id: RoundId::from_raw("r1"),
            state: ItemState::Streaming,
            body: ItemBody::Text {
                phase: TextPhase::Final,
                text: "Hello".to_owned(),
            },
        },
    };
    assert_eq!(reducer.apply_frame(&frame_start), StreamAction::Updated);

    // seq 3: ItemDelta
    let frame_delta = ServerFrame::ItemDelta {
        run_id,
        seq: 3,
        item_id: text_id.clone(),
        delta: " world!".to_owned(),
    };
    assert_eq!(reducer.apply_frame(&frame_delta), StreamAction::Updated);

    // Duplicate seq 3 is ignored.
    assert_eq!(reducer.apply_frame(&frame_delta), StreamAction::Ignored);

    // seq 4: ItemStateChanged -> Completed. Run itself MUST stay Running (no synthesized completion).
    let frame_item_done = ServerFrame::ItemStateChanged {
        run_id,
        seq: 4,
        item_id: text_id.clone(),
        state: ItemState::Completed,
    };
    assert_eq!(reducer.apply_frame(&frame_item_done), StreamAction::Updated);
    assert_eq!(
        reducer
            .current()
            .map(ochi_client_core::stream::RunViewState::status),
        Some(RunStatus::Running)
    );

    // Gap: seq 9 arrives when expecting seq 5 -> NeedsSnapshot.
    let gap_frame = ServerFrame::ItemDelta {
        run_id,
        seq: 9,
        item_id: text_id,
        delta: "!".to_owned(),
    };
    assert_eq!(
        reducer.apply_frame(&gap_frame),
        StreamAction::NeedsSnapshot {
            run_id,
            expected_seq: 5,
            received_seq: 9,
        }
    );
    assert!(reducer.current().is_some_and(|r| r.reconnecting));

    // Recovery snapshot at seq 9 clears reconnecting, then seq 10 transitions to Terminal.
    let recovery = sample_snapshot(run_id, thread_id, 9, RunPhase::Running);
    assert_eq!(
        reducer.apply_frame(&ServerFrame::RunSnapshot { snapshot: recovery }),
        StreamAction::Updated
    );
    assert!(!reducer.current().is_some_and(|r| r.reconnecting));

    let terminal_frame = ServerFrame::RunPhaseChanged {
        run_id,
        thread_id,
        seq: 10,
        phase: RunPhase::Terminal {
            outcome: TerminalOutcome::Completed,
        },
        usage: None,
        decision: None,
        computer_granted: Some(false),
        updated_at: ts(2026, 11, 10, 10, 0, 10),
    };
    assert_eq!(
        reducer.apply_frame(&terminal_frame),
        StreamAction::Terminal {
            run_id,
            status: RunStatus::Completed,
        }
    );

    // Artifact frames carry full public metadata and replace an existing id in place.
    let mut artifact = sample_artifact(7, "chart.svg", "image/svg+xml");
    assert_eq!(
        reducer.apply_frame(&ServerFrame::RunArtifactPublished {
            run_id,
            seq: 11,
            artifact: artifact.clone(),
        }),
        StreamAction::Updated
    );
    artifact.version = 2;
    assert_eq!(
        reducer.apply_frame(&ServerFrame::RunArtifactPublished {
            run_id,
            seq: 12,
            artifact,
        }),
        StreamAction::Updated
    );
    assert_eq!(
        reducer.current().map(|run| run.artifacts.len()),
        Some(1),
        "republishing the same artifact id must not duplicate it"
    );
    assert_eq!(
        reducer
            .current()
            .and_then(|run| run.artifacts.first())
            .map(|artifact| artifact.version),
        Some(2)
    );
}

// ── 3. Transcript Projection, Folding, Grouping, Headers & Bot Visibility ────

#[test]
fn transcript_plan_folding_stabilisation_and_mixed_family_tool_grouping() {
    // 1. Unmarked final after work folds work + earlier commentary into folded block above answer.
    let unmarked = vec![
        progress_entry("p1", 1, "Checking repo", false, false),
        reasoning_entry("r1", 2, "Inspecting files", true),
        tool_entry(
            "t1",
            3,
            "files_read",
            ToolStepStatus::Completed,
            None,
            None,
            None,
        ),
        progress_entry("p2", 4, "Final unmarked answer", false, false),
    ];
    let plan = plan_transcript(&unmarked, Some(RunStatus::Completed), "");
    assert!(plan.folded);
    assert_eq!(plan.answers.len(), 1);
    assert_eq!(plan.answers[0].id.as_str(), "p2");
    assert!(matches!(
        &plan.items[0],
        TranscriptItem::Process {
            role: BlockRole::Folded,
            entries,
            ..
        } if entries.len() == 3
    ));
    assert!(matches!(&plan.items[1], TranscriptItem::Prose { key, .. } if key == "p2"));

    // 2. Commentary-only after work (work came last, no final answer): never folded.
    let commentary_only = vec![
        progress_entry("p1", 1, "Looking into it", false, false),
        tool_entry("t1", 2, "exec", ToolStepStatus::Completed, None, None, None),
    ];
    let commentary_plan = plan_transcript(&commentary_only, Some(RunStatus::Completed), "");
    assert!(!commentary_plan.folded);
    assert_eq!(commentary_plan.answers.len(), 0);

    // 3. Queued run ending in prose gets live tail process block.
    let queued_plan = plan_transcript(
        &[progress_entry("p1", 1, "Starting", false, false)],
        Some(RunStatus::Queued),
        "",
    );
    assert!(matches!(
        queued_plan.items.last(),
        Some(TranscriptItem::Process {
            key,
            role: BlockRole::Tail,
            ..
        }) if key == "process:tail"
    ));

    // 4. Failed / interrupted / cancelled runs never fold their prose.
    for status in [
        RunStatus::Failed,
        RunStatus::Interrupted,
        RunStatus::Cancelled,
    ] {
        let terminal = plan_transcript(
            &[
                progress_entry("p1", 1, "First", false, false),
                tool_entry("t1", 2, "exec", ToolStepStatus::Completed, None, None, None),
                progress_entry("p2", 3, "Answer", false, true),
            ],
            Some(status),
            "",
        );
        assert!(!terminal.folded);
        assert_eq!(terminal.items.len(), 3);
    }

    // 5. stabilise_transcript keeps unchanged settled block equal.
    let first = plan_transcript(
        &[
            tool_entry("t1", 1, "exec", ToolStepStatus::Completed, None, None, None),
            progress_entry("p1", 2, "Mid", false, false),
        ],
        Some(RunStatus::Running),
        "",
    )
    .items;
    let prev: HashMap<String, TranscriptItem> = first
        .iter()
        .map(|item| (item.key().to_owned(), item.clone()))
        .collect();
    let second = plan_transcript(
        &[
            tool_entry("t1", 1, "exec", ToolStepStatus::Completed, None, None, None),
            progress_entry("p1", 2, "Mid", false, false),
            tool_entry(
                "t2",
                3,
                "files_read",
                ToolStepStatus::Running,
                None,
                None,
                None,
            ),
        ],
        Some(RunStatus::Running),
        "",
    )
    .items;
    let stabilised = stabilise_transcript(second, &prev);
    assert_eq!(stabilised[0], first[0]);

    // 6. Mixed-family consecutive groupable executed steps collapse into one row.
    let mixed = vec![
        tool_entry(
            "t5",
            5,
            "generate_image",
            ToolStepStatus::Completed,
            None,
            None,
            None,
        ),
        tool_entry("t1", 1, "exec", ToolStepStatus::Completed, None, None, None),
        tool_entry(
            "t2",
            2,
            "files_read",
            ToolStepStatus::Completed,
            None,
            None,
            None,
        ),
        tool_entry(
            "t3",
            3,
            "web_search",
            ToolStepStatus::Completed,
            None,
            None,
            None,
        ),
        tool_entry(
            "t4",
            4,
            "browser_goto",
            ToolStepStatus::Completed,
            None,
            None,
            None,
        ),
        tool_entry(
            "t6",
            6,
            "mcp_github_search",
            ToolStepStatus::Completed,
            None,
            None,
            None,
        ),
    ];
    let rows = group_process_entries(&mixed);
    assert_eq!(rows.len(), 1);
    assert!(
        matches!(&rows[0], ProcessRow::Tools { id, entries } if id == "t1" && entries.len() == 6)
    );
    assert!(process_has_content(&mixed));

    let failed_step = ToolStep {
        id: OccurrenceId::from_raw("bad"),
        name: "exec".to_owned(),
        status: ToolStepStatus::Failed,
        outcome: Some(ToolStepOutcome::Failure),
        arguments: None,
        output: None,
        screenshot_artifact_id: None,
        duration_ms: None,
    };
    assert!(!is_groupable_step(&failed_step));
    assert_eq!(step_state(&failed_step), StepVisualState::Error);
}

#[test]
fn historical_process_summary_respects_the_bot_visibility_policy() {
    let mut message = sample_message(
        MessageId::from_uuid(uuid_n(25)),
        ThreadId::from_uuid(uuid_n(10)),
        MessageRole::Assistant,
        "Saved reply",
        ts(2026, 11, 10, 9, 30, 0),
    );
    message.run_id = Some(RunId::from_uuid(uuid_n(20)));
    message.run_status = Some(RunStatus::Completed);
    message.run_duration_ms = Some(3_000);
    message.has_reasoning = true;
    message.has_process = true;

    let project = |kind, visible| {
        project_message(
            &message,
            None,
            None,
            view_context(kind, visible, message.created_at),
        )
    };
    let direct = project(ThreadKind::Direct, false);
    let header = direct.header.expect("saved process summary");
    assert_eq!(header.label, "Thought");
    assert_eq!(header.duration, "3s");
    assert_eq!(direct.run_duration.as_deref(), Some("3s"));
    assert!(direct.transcript_items.is_empty());
    assert_eq!(direct.answer_text, "Saved reply");
    let bot_hidden = project(ThreadKind::BotDirect, false);
    assert!(bot_hidden.header.is_none());
    assert!(bot_hidden.transcript_items.is_empty());
    assert_eq!(bot_hidden.run_duration.as_deref(), Some("3s"));
    let bot_visible = project(ThreadKind::BotGroup, true);
    assert!(bot_visible.header.is_some());
    assert_eq!(bot_visible.run_duration.as_deref(), Some("3s"));

    // Older records without run_duration_ms and without a live run never fabricate duration.
    let mut older_missing = message.clone();
    older_missing.run_duration_ms = None;
    let older_bot = project_message(
        &older_missing,
        None,
        None,
        view_context(ThreadKind::BotDirect, false, older_missing.created_at),
    );
    assert!(older_bot.header.is_none());
    assert!(older_bot.run_duration.is_none());
}

#[test]
fn hidden_bot_process_projects_live_and_persisted_run_duration_in_message_view() {
    let tid = ThreadId::from_uuid(uuid_n(10));
    let live_run_id = RunId::from_uuid(uuid_n(30));
    let started_at = ts(2026, 11, 10, 9, 30, 0);
    let settled_at = ts(2026, 11, 10, 9, 30, 7);

    let mut live_msg = sample_message(
        MessageId::from_uuid(uuid_n(31)),
        tid,
        MessageRole::Assistant,
        "Live settled reply",
        started_at,
    );
    live_msg.run_id = Some(live_run_id);
    live_msg.run_status = Some(RunStatus::Completed);
    live_msg.has_process = true;
    live_msg.step_count = 1;

    let mut snap = sample_snapshot(
        live_run_id,
        tid,
        3,
        RunPhase::Terminal {
            outcome: TerminalOutcome::Completed,
        },
    );
    snap.created_at = started_at;
    snap.updated_at = settled_at;
    snap.items = vec![
        RunItem {
            id: OccurrenceId::from_raw("item-1"),
            seq: 1,
            source_id: "item-1".to_owned(),
            round_id: RoundId::from_raw("round-1"),
            state: ItemState::Completed,
            body: ItemBody::Reasoning {
                reasoning_kind: ReasoningKind::Summary,
                text: "Hidden reasoning".to_owned(),
            },
        },
        RunItem {
            id: OccurrenceId::from_raw("item-2"),
            seq: 2,
            source_id: "item-2".to_owned(),
            round_id: RoundId::from_raw("round-1"),
            state: ItemState::Completed,
            body: ItemBody::Text {
                phase: TextPhase::Final,
                text: "Live settled reply".to_owned(),
            },
        },
    ];

    let mut controller = ConversationController::new(OwnerKey::for_thread(
        "https://ochi.example",
        Some(UserId::from_uuid(uuid_n(1))),
        tid,
    ));
    let guard = controller.current_guard();
    let head = ThreadHeadDto {
        thread: sample_thread(tid, ThreadKind::BotDirect),
        latest_run: None,
        history_revision: "h1".to_owned(),
        queue_revision: "q1".to_owned(),
        bot_runs: Vec::new(),
    };
    let _ = controller.reconcile_head(guard, head, true);
    let _ = controller.apply_messages(guard, vec![live_msg]);
    let _ = controller.apply_run_snapshot(guard, snap);

    let vm = export_conversation_view(&controller, false, settled_at, Locale::En);
    let view = vm.messages.first().expect("bot message view");
    assert!(!view.show_process);
    assert!(view.process_header.is_none());
    assert!(view.transcript_blocks.is_empty());
    assert_eq!(view.run_duration.as_deref(), Some("7s"));
}

#[test]
fn counted_steps_tool_subject_headers_search_sources_and_bot_process_visibility() {
    // 1. Canonical countedSteps matches shared rule.
    let entries = vec![
        tool_entry(
            "ok",
            1,
            "exec",
            ToolStepStatus::Completed,
            Some(ToolStepOutcome::Success),
            None,
            None,
        ),
        tool_entry(
            "running",
            2,
            "web_search",
            ToolStepStatus::Running,
            None,
            None,
            None,
        ),
        tool_entry(
            "failed",
            3,
            "files_read",
            ToolStepStatus::Failed,
            Some(ToolStepOutcome::Failure),
            None,
            None,
        ),
        tool_entry(
            "req",
            4,
            "request_user_input",
            ToolStepStatus::Completed,
            Some(ToolStepOutcome::Success),
            None,
            None,
        ),
        tool_entry(
            "cq",
            5,
            "computer_queue",
            ToolStepStatus::Completed,
            Some(ToolStepOutcome::Success),
            None,
            None,
        ),
        tool_entry(
            "not_exec",
            6,
            "exec",
            ToolStepStatus::Completed,
            Some(ToolStepOutcome::NotExecuted),
            None,
            Some("{\"executed\":true}"),
        ),
        tool_entry(
            "json_false",
            7,
            "computer_click",
            ToolStepStatus::Completed,
            None,
            None,
            Some("  {\"executed\": false, \"status\": \"paused\"}"),
        ),
        tool_entry(
            "json_true",
            8,
            "computer_click",
            ToolStepStatus::Completed,
            None,
            None,
            Some("{\"executed\": true}"),
        ),
    ];
    let ids: Vec<&str> = counted_steps(&entries)
        .iter()
        .map(|s| s.id.as_str())
        .collect();
    assert_eq!(ids, vec!["ok", "running", "failed", "json_true"]);
    assert_eq!(step_families(&counted_steps(&entries), 6).len(), 4);

    // 2. tool_subject covers priority keys, coordinates, paths, and unknown humanization.
    let click_step = ToolStep {
        id: OccurrenceId::from_raw("c"),
        name: "computer_click".to_owned(),
        status: ToolStepStatus::Completed,
        outcome: None,
        arguments: Some(json!({ "x": 120, "y": 340 })),
        output: None,
        screenshot_artifact_id: None,
        duration_ms: Some(1500),
    };
    assert_eq!(tool_subject(&click_step), "(120, 340)");
    assert_eq!(format_step_duration(1500), "1.5s");
    assert_eq!(format_step_duration(420), "420ms");

    let mcp_step = ToolStep {
        id: OccurrenceId::from_raw("m"),
        name: "mcp_github_list_issues".to_owned(),
        status: ToolStepStatus::Completed,
        outcome: None,
        arguments: Some(json!({})),
        output: None,
        screenshot_artifact_id: None,
        duration_ms: None,
    };
    assert_eq!(tool_subject(&mcp_step), "github list issues");
    assert!(!tool_info("mcp_github_list_issues", Locale::En).known);
    assert_eq!(
        step_motion("web_fetch", ToolFamily::Search),
        StepMotion::Ripple
    );
    assert_eq!(ToolFamily::Terminal.hue_degrees(), 155);

    // 3. describe_header rolls per phase, not per token, and handles computer queue waits.
    let think1 = describe_header(
        &DescribeHeaderInput {
            status: Some(RunStatus::Running),
            active: true,
            entries: &[reasoning_entry("r1", 1, "Token 1", false)],
            waiting_kind: None,
            resource: None,
            duration_ms: Some(1_000),
            expired: false,
        },
        Locale::En,
    );
    let think2 = describe_header(
        &DescribeHeaderInput {
            status: Some(RunStatus::Running),
            active: true,
            entries: &[reasoning_entry("r1", 1, "Token 1 + more", false)],
            waiting_kind: None,
            resource: None,
            duration_ms: Some(2_000),
            expired: false,
        },
        Locale::En,
    );
    assert_eq!(think1.id, "think");
    assert_eq!(think2.id, "think");
    assert_eq!(think1.label, "Thinking");

    let queue_entry = tool_entry(
        "q1",
        1,
        "computer_queue",
        ToolStepStatus::Running,
        None,
        None,
        Some(
            r#"{"executed":false,"status":"waiting","resource":"project","request_id":"req-1","active_wait_ms":5000,"waiting_ahead":1}"#,
        ),
    );
    let queue_progress = queue_entry.as_step().and_then(computer_queue_progress);
    assert!(queue_progress.is_some());
    assert_eq!(
        queue_progress
            .as_ref()
            .map(ochi_client_core::presentation::ComputerQueueProgress::resource),
        Some(QueueResource::Project)
    );
    let wait_header = describe_header(
        &DescribeHeaderInput {
            status: Some(RunStatus::WaitingResource),
            active: true,
            entries: &[queue_entry],
            waiting_kind: None,
            resource: Some("project:p1"),
            duration_ms: Some(5_000),
            expired: false,
        },
        Locale::En,
    );
    assert_eq!(wait_header.state, HeaderState::Waiting);
    assert_eq!(wait_header.id, "wait:Waiting for workspace");

    // 4. Bot process visibility off strips steps/reasoning, keeps answer, status, waiting card,
    //    routine header, attachments vs. live artifacts separately.
    let thread_id = ThreadId::from_uuid(uuid_n(10));
    let run_id = RunId::from_uuid(uuid_n(20));
    let mut msg = sample_message(
        MessageId::from_uuid(uuid_n(30)),
        thread_id,
        MessageRole::Assistant,
        "Routine result",
        ts(2026, 11, 10, 9, 30, 0),
    );
    msg.run_id = Some(run_id);
    msg.origin = Some(RunOrigin::Routine {
        routine_id: RoutineId::from_uuid(uuid_n(40)),
        origin_name: "Morning Digest".to_owned(),
    });
    msg.run_status = Some(RunStatus::WaitingUser);
    msg.attachments = vec![sample_artifact(100, "attached.txt", "text/plain")];

    let mut snap = sample_snapshot(
        run_id,
        thread_id,
        5,
        RunPhase::WaitingUser {
            prompt: WaitingPrompt {
                checkpoint_id: CheckpointId::from_uuid(uuid_n(50)),
                kind: WaitKind::Approval,
                question: "Generate image requires your approval before it runs.".to_owned(),
                options: vec!["approve".to_owned(), "deny".to_owned()],
                renewed: false,
                expires_at: None,
                action: Some(WaitAction {
                    tool: "generate_image".to_owned(),
                    arguments: json!({"prompt": "a cat"}),
                }),
            },
        },
    );
    snap.origin = msg.origin.clone().unwrap_or(RunOrigin::Human);
    snap.items.push(RunItem {
        id: OccurrenceId::from_raw("step-1"),
        seq: 2,
        source_id: "s1".to_owned(),
        round_id: RoundId::from_raw("r1"),
        state: ItemState::Completed,
        body: ItemBody::Tool {
            name: "exec".to_owned(),
            status: ToolStepStatus::Completed,
            outcome: Some(ToolStepOutcome::Success),
            arguments: Some(json!({"command": "ls"})),
            output: Some("ok".to_owned()),
            screenshot_artifact_id: None,
            duration_ms: Some(100),
        },
    });
    snap.artifacts = vec![sample_artifact(101, "live-chart.svg", "image/svg+xml")];

    let live_view = ochi_client_core::stream::RunViewState::from(snap);
    let hidden = project_message(
        &msg,
        Some(&live_view),
        Some("09:30"),
        view_context(ThreadKind::BotDirect, false, ts(2026, 11, 10, 9, 31, 0)),
    );
    assert!(!hidden.show_process);
    assert_eq!(hidden.transcript_items.len(), 0);
    assert!(hidden.header.is_none());
    assert_eq!(
        hidden.work_status.as_ref().map(|w| w.label.as_str()),
        Some("Awaiting reply")
    );
    assert!(hidden.waiting_prompt.is_some());
    assert_eq!(
        hidden.routine_header.as_deref(),
        Some("Routine · Morning Digest · 09:30")
    );
    assert_eq!(hidden.attachments.len(), 1);
    assert_eq!(hidden.live_artifacts.len(), 1);
    assert_ne!(hidden.attachments[0].id, hidden.live_artifacts[0].id);

    // With bot_process_visible = true, process header & steps appear.
    let visible = project_message(
        &msg,
        Some(&live_view),
        Some("09:30"),
        view_context(ThreadKind::BotDirect, true, ts(2026, 11, 10, 9, 31, 0)),
    );
    assert!(visible.show_process);
    assert_ne!(visible.transcript_items.len(), 0);
    assert!(visible.header.is_some());
    assert!(visible.work_status.is_none());

    // 5. Web search URL validation, website grouping, entry clock, timing & reasoning labels.
    assert!(public_web_url("http://127.0.0.1/x").is_none());
    assert!(public_web_url("https://user:pass@example.com").is_none());
    assert!(public_web_url("https://internal.local/doc").is_none());
    assert_eq!(
        website_info("https://www.example.com/a").map(|w| w.host),
        Some("example.com".to_owned())
    );
    let search_step = ToolStep {
        id: OccurrenceId::from_raw("ws"),
        name: "web_search".to_owned(),
        status: ToolStepStatus::Completed,
        outcome: Some(ToolStepOutcome::Success),
        arguments: Some(json!({"query": "rust wasm"})),
        output: Some(
            json!({
                "results": [
                    { "url": "https://example.com/1", "title": "One" },
                    { "url": "https://example.com/2", "title": "Two" },
                    { "url": "http://192.168.1.1/secret", "title": "Blocked" },
                    { "url": "https://example.com/1", "title": "Duplicate" }
                ]
            })
            .to_string(),
        ),
        screenshot_artifact_id: None,
        duration_ms: None,
    };
    let parsed_search = parse_search_output(&search_step, 60);
    assert!(parsed_search.is_some());
    let parsed_search = parsed_search.unwrap_or(ochi_client_core::presentation::SearchOutput {
        query: String::new(),
        results: Vec::new(),
    });
    assert_eq!(parsed_search.query, "rust wasm");
    assert_eq!(parsed_search.results.len(), 2);
    let grouped_sources = group_search_sources(&parsed_search.results);
    assert_eq!(grouped_sources.len(), 1);
    assert_eq!(grouped_sources[0].results.len(), 2);

    // Tool results project into the strip's deduplicated, validated source list.
    let search_entries = vec![ProcessEntry {
        id: OccurrenceId::from_raw("ws"),
        seq: 3,
        source_id: "ws".to_owned(),
        round_id: RoundId::from_raw("r1"),
        body: ProcessEntryBody::Tool { step: search_step },
    }];
    let projected_sources = project_search_sources(&search_entries);
    assert_eq!(projected_sources.len(), 2);
    assert_eq!(projected_sources[0].host.as_deref(), Some("example.com"));
    assert!(
        projected_sources
            .iter()
            .all(|source| source.url.starts_with("https://example.com/"))
    );

    assert_eq!(
        process_elapsed_milliseconds(
            Some(ts(2026, 11, 10, 10, 0, 0)),
            Some(ts(2026, 11, 10, 10, 0, 10)),
            false,
            ts(2026, 11, 10, 12, 0, 0),
        ),
        Some(10_000)
    );

    // Reasoning labels & permission decisions
    assert_eq!(effort_label("", Locale::ZhTw), "提供者預設");
    assert_eq!(effort_label("xhigh", Locale::ZhTw), "極高");
    assert_eq!(
        effort_label("budget:2048", Locale::ZhTw),
        "思考預算 · 2,048 tokens"
    );
    assert_eq!(
        format_reasoning_text("**Plan** **Verify**"),
        "**Plan**\n\n**Verify**"
    );
    assert_eq!(
        permission_answer_decision("allow_session"),
        PermissionDecision::Conversation
    );
    let perm_step = ToolStep {
        id: OccurrenceId::from_raw("p"),
        name: "request_computer_permission".to_owned(),
        status: ToolStepStatus::Completed,
        outcome: None,
        arguments: None,
        output: Some("Allowed for this turn only.".to_owned()),
        screenshot_artifact_id: None,
        duration_ms: None,
    };
    assert_eq!(
        permission_decision(&perm_step),
        Some(PermissionDecision::Once)
    );
    assert!(
        describe_work_status(Some(RunStatus::Completed), None, None, false, Locale::En).is_none()
    );
}

// ── 4. Domain Helpers: Bucketing, Preferences, Models, Speech, Files, Bots ────

#[test]
fn session_bucketing_preferences_queue_and_model_resolution() {
    let now = ts(2026, 11, 20, 12, 0, 0);
    let make_thread = |id: u128, updated: DateTime<Utc>, pinned: bool| {
        let mut t = sample_thread(ThreadId::from_uuid(uuid_n(id)), ThreadKind::Direct);
        t.updated_at = updated;
        if pinned {
            t.pinned_at = Some(now);
        }
        t
    };
    let threads = vec![
        make_thread(1, ts(2026, 10, 1, 9, 0, 0), true), // Pinned (even though old)
        make_thread(2, ts(2026, 11, 20, 8, 0, 0), false), // Today
        make_thread(3, ts(2026, 11, 19, 8, 0, 0), false), // Yesterday
        make_thread(4, ts(2026, 11, 15, 8, 0, 0), false), // Last 7 Days
        make_thread(5, ts(2026, 11, 1, 8, 0, 0), false), // Last 30 Days
        make_thread(6, ts(2026, 9, 1, 8, 0, 0), false), // Older
    ];
    let buckets = bucket_threads(&threads, now, 0);
    let keys: Vec<_> = buckets.iter().map(|b| b.key).collect();
    assert_eq!(
        keys,
        vec![
            ochi_client_core::domain_helpers::SessionBucketKey::Pinned,
            ochi_client_core::domain_helpers::SessionBucketKey::Today,
            ochi_client_core::domain_helpers::SessionBucketKey::Yesterday,
            ochi_client_core::domain_helpers::SessionBucketKey::Last7Days,
            ochi_client_core::domain_helpers::SessionBucketKey::Last30Days,
            ochi_client_core::domain_helpers::SessionBucketKey::Older,
        ]
    );
    let exported_buckets = export_thread_buckets(&threads, now, 0);
    assert_eq!(exported_buckets.len(), 6);
    assert!(exported_buckets[0].items[0].pinned);

    // PreferencesQueue serializes server writes and clamps font scale.
    let user = UserId::from_uuid(uuid_n(7));
    let mut prefs = PreferencesQueue::new(Some(user));
    prefs.update_ui(&ClientUiPreferencesPatch {
        appearance: Some(AppearanceMode::Dark),
        look: Some(LookStyle::Quiet),
        font_scale_pct: Some(150), // Clamped to 125
        density: Some(DensityMode::Compact),
        reduced_motion: Some(true),
        preferred_effort: Some(Some("high".to_owned())),
    });
    assert_eq!(prefs.ui().font_scale_pct, 125);
    assert_eq!(prefs.ui().look, LookStyle::Quiet);

    let load_epoch = prefs.begin_load();
    assert!(load_epoch.is_some());
    assert!(prefs.finish_load(load_epoch.unwrap_or(0), UserPreferences::default()));

    let w1 = prefs.enqueue_account_patch(UpdatePreferencesRequest {
        language: Some(LanguagePreference::ZhCn),
        ..Default::default()
    });
    let w2 = prefs.enqueue_account_patch(UpdatePreferencesRequest {
        dictation_mode: Some(DictationMode::Server),
        ..Default::default()
    });
    assert!(w1.is_some());
    assert!(w2.is_none()); // Serialized behind w1!

    // Optimistic state reflects BOTH w1 and w2 immediately.
    let eff = prefs.effective_account();
    assert_eq!(
        eff.as_ref().map(|p| p.language),
        Some(LanguagePreference::ZhCn)
    );
    assert_eq!(
        eff.as_ref().map(|p| p.dictation_mode),
        Some(DictationMode::Server)
    );

    // Confirming w1 immediately dispatches w2.
    let w1 = w1.unwrap_or(ochi_client_core::domain_helpers::PendingPreferenceWrite {
        write_id: 0,
        epoch: 0,
        patch: UpdatePreferencesRequest::default(),
    });
    let confirmed_1 = UserPreferences {
        language: LanguagePreference::ZhCn,
        ..Default::default()
    };
    let next = prefs.confirm_write(w1.epoch, w1.write_id, confirmed_1);
    assert!(next.is_some());

    let prefs_vm = export_preferences_view(&prefs, "en-US");
    assert_eq!(prefs_vm.resolved_locale, Locale::ZhCn);

    // Model ordering & fallback + bot exclusion.
    let m1 = ModelDto {
        id: ModelId::from_uuid(uuid_n(101)),
        provider_id: ProviderId::from_uuid(uuid_n(1)),
        provider_name: None,
        provider_icon: None,
        icon: None,
        name: "Alpha".to_owned(),
        remote_model: "alpha".to_owned(),
        kind: ModelKind::Chat,
        enabled: true,
        available: true,
        is_default: false,
        sort_order: 2,
        context_window: 128_000,
        max_output_tokens: 8_192,
        supports_tools: true,
        supports_vision: true,
        supports_image_generation: false,
        reasoning_kind: ReasoningControlKind::Effort,
        efforts: vec!["low".to_owned(), "high".to_owned()],
        default_effort: "low".to_owned(),
        reasoning_budget_min: None,
        reasoning_budget_max: None,
        reasoning_budget_default: None,
    };
    let mut m2 = m1.clone();
    m2.id = ModelId::from_uuid(uuid_n(102));
    m2.name = "Beta".to_owned();
    m2.is_default = true;
    m2.sort_order = 1;

    let models = vec![m1.clone(), m2.clone()];
    assert!(supports_client_model_picker(ThreadKind::Direct));
    assert!(!supports_client_model_picker(ThreadKind::BotDirect));
    assert!(!supports_client_model_picker(ThreadKind::BotGroup));
    assert_eq!(
        resolve_chat_model(ThreadKind::Direct, &models, None).map(|m| m.id),
        Some(m2.id)
    );
    assert_eq!(
        resolve_chat_model(ThreadKind::Direct, &models, Some(m1.id)).map(|m| m.id),
        Some(m1.id)
    );
    assert!(resolve_chat_model(ThreadKind::BotDirect, &models, Some(m1.id)).is_none());
    assert_eq!(move_model(&["a", "b", "c"], &"c", -1), vec!["a", "c", "b"]);
    assert_eq!(context_label(128_000), "128K");
    assert_eq!(context_label(1_500_000), "1.5M");
}

#[test]
fn speech_chunking_dictation_files_csv_markdown_export_and_mentions() {
    // 1. Speech chunker strips fenced code blocks, images, links, and splits within max chars.
    let md = "# Summary\n\nHere is **important** [documentation](https://example.com/docs).\n\n```rust\nfn main() { println!(\"skip me\"); }\n```\n\n| Key | Val |\n| --- | --- |\n| A | 1 |\n";
    let chunks = chunk_speech_markdown(md, 60);
    assert_ne!(chunks.len(), 0);
    let joined = chunks.join(" ");
    assert!(joined.contains("Summary"));
    assert!(joined.contains("important documentation."));
    assert!(!joined.contains("skip me"));
    assert!(!joined.contains("https://example.com"));
    assert!(chunks.iter().all(|c| c.chars().count() <= 60));

    // Literal math/tilde markers survive, and indented code blocks stay silent.
    let literal = chunk_speech_markdown(
        "Multiply 2 * 3 and wait ~5 minutes.\n\n    let hidden = true;\n\nVisible text.",
        200,
    )
    .join(" ");
    assert!(literal.contains("2 * 3"));
    assert!(literal.contains("~5 minutes"));
    assert!(!literal.contains("hidden"));
    assert!(literal.contains("Visible text."));
    assert_eq!(append_dictation("Hello", "world"), "Hello\nworld");

    // 2. Dictation mode resolver.
    let server_on = SpeechSettings {
        dictation_enabled: true,
        ..Default::default()
    };
    let server_off = SpeechSettings::default();
    assert_eq!(
        resolve_dictation_source(
            DictationMode::Auto,
            PlatformSpeechCapabilities {
                system_dictation_available: false,
                microphone_recording_available: true,
            },
            &server_on,
        ),
        ResolvedDictationSource::Server
    );
    assert_eq!(
        resolve_dictation_source(
            DictationMode::Auto,
            PlatformSpeechCapabilities {
                system_dictation_available: true,
                microphone_recording_available: true,
            },
            &server_on,
        ),
        ResolvedDictationSource::System
    );
    assert_eq!(
        resolve_dictation_source(
            DictationMode::Server,
            PlatformSpeechCapabilities {
                system_dictation_available: true,
                microphone_recording_available: true,
            },
            &server_off,
        ),
        ResolvedDictationSource::Unavailable
    );

    // 3. File classification, CSV parser, bytes formatting & Markdown transcript export.
    assert_eq!(classify_file("table.csv", "text/plain"), FileKind::Csv);
    assert_eq!(classify_file("icon.svg", "image/svg+xml"), FileKind::Svg);
    assert_eq!(
        classify_file("main.rs", "application/octet-stream"),
        FileKind::Code
    );
    assert_eq!(classify_file("notes.txt", "text/plain"), FileKind::Text);
    assert_eq!(
        classify_file("archive.bin", "application/octet-stream"),
        FileKind::Binary
    );
    assert_eq!(file_language("main.rs"), "rust");
    assert_eq!(file_type_label("icon.svg", "image/svg+xml"), "SVG");
    assert!(opens_in_dock("icon.svg", "image/svg+xml"));
    assert!(!opens_in_dock("notes.txt", "text/plain"));
    assert_eq!(format_bytes(512), "512 B");
    assert_eq!(format_bytes(1_536), "1.5 KB");
    assert!(is_same_origin(
        "/api/v1/artifacts/1/content",
        "https://ochi.example/chat"
    ));
    assert!(!is_same_origin(
        "https://evil.example/x",
        "https://ochi.example/chat"
    ));

    let csv = parse_csv("\u{feff}name,note\r\n\"Alice\",\"hi, \"\"there\"\"\"\r\nBob,ok\n");
    assert_eq!(
        csv,
        vec![
            vec!["name", "note"],
            vec!["Alice", "hi, \"there\""],
            vec!["Bob", "ok"],
        ]
    );

    let thread_id = ThreadId::from_uuid(uuid_n(1));
    let exported_md = export_transcript_markdown(
        "Design Chat",
        &[
            sample_message(
                MessageId::from_uuid(uuid_n(1)),
                thread_id,
                MessageRole::User,
                "Hi!",
                ts(2026, 11, 10, 10, 0, 0),
            ),
            sample_message(
                MessageId::from_uuid(uuid_n(2)),
                thread_id,
                MessageRole::Assistant,
                "Hello there.",
                ts(2026, 11, 10, 10, 0, 1),
            ),
        ],
        "You",
        "Assistant",
    );
    assert!(exported_md.contains("# Design Chat"));
    assert!(exported_md.contains("## You\n\nHi!"));
    assert!(exported_md.contains("## Assistant\n\nHello there."));

    // 4. Bot @mentions, reply targets, handoffs, peer replies & waiting decisions.
    let q = mention_query("Hello @Al", "Hello @Al".len());
    assert!(q.is_some());
    let q = q.unwrap_or(ochi_client_core::domain_helpers::MentionQuery {
        start_byte: 0,
        end_byte: 0,
        query: String::new(),
    });
    assert_eq!(q.query, "Al");

    let candidates = vec![
        MentionCandidate {
            id: "b1".to_owned(),
            name: "Alice".to_owned(),
            description: None,
        },
        MentionCandidate {
            id: "b2".to_owned(),
            name: "Bob".to_owned(),
            description: None,
        },
    ];
    let filtered = filter_mentions(&candidates, "al", "Everyone");
    assert_eq!(filtered.len(), 1);
    assert_eq!(filtered[0].name, "Alice");

    let (applied_text, caret) = apply_mention("Hello @Al", &q, "Alice");
    assert_eq!(applied_text, "Hello @Alice ");
    assert_eq!(caret, "Hello @Alice ".len());

    let spans = mention_spans("Ask @Alice and @everyone!", &["Alice"]);
    assert_eq!(spans.len(), 5);
    assert_eq!(spans[1].mention.as_deref(), Some("Alice"));
    assert_eq!(spans[3].mention.as_deref(), Some("everyone"));

    let reply_chip = build_reply_target("m1", "Alice", None, "Line one\n\nLine   two", 12);
    assert_eq!(reply_chip.excerpt, "Line one Li…");

    let (prompt, excerpts) = split_handoff(
        "Summarize\n\nSelected excerpts from another conversation, provided for this request:\n[\"user: A\",\"assistant: B\"]",
    );
    assert_eq!(prompt, "Summarize");
    assert_eq!(excerpts.len(), 2);

    let peer = parse_peer_reply("Result for request run-42 (completed).\nAll green");
    assert!(peer.is_some());
    assert_eq!(peer.as_ref().map(|p| p.status.as_str()), Some("completed"));

    let approval = localize_approval(
        &WaitAction {
            tool: "memory_save".to_owned(),
            arguments: json!({"content":"Use Rust","source_excerpt":"Use Rust"}),
        },
        Locale::ZhCn,
    );
    assert_eq!(approval.fields.len(), 2);
    assert!(approval.fields.iter().any(|field| field.label == "摘录"));

    let command = "x".repeat(600);
    let exec = localize_approval(
        &WaitAction {
            tool: "exec".to_owned(),
            arguments: json!({"command": command, "stdout": null, "env": {"A": "B"}}),
        },
        Locale::En,
    );
    let field = |key: &str| {
        exec.fields
            .iter()
            .find(|field| field.key == key)
            .expect("field")
    };
    assert_eq!(
        field("command").value.len(),
        600,
        "long arguments stay complete"
    );
    assert!(field("command").long);
    assert_eq!(field("stdout").kind, ApprovalFieldKind::Empty);
    assert_eq!(field("env").kind, ApprovalFieldKind::Json);

    let action = waiting_action(
        WaitKind::Approval,
        Some(&WaitAction {
            tool: "mcp_gmail_send_message".to_owned(),
            arguments: json!({}),
        }),
        Locale::En,
    );
    assert_eq!(action.label, "Gmail · Send message");
    assert_eq!(
        decision_outcome(WaitKind::Approval, "approve"),
        DecisionOutcome::Approved
    );
    let decision = RunDecision {
        checkpoint_id: CheckpointId::from_uuid(uuid_n(77)),
        kind: WaitKind::Approval,
        question: "generate_image\n{}".to_owned(),
        options: Vec::new(),
        answer: Some("approve".to_owned()),
        outcome: DecisionOutcome::Approved,
        at: ts(2026, 11, 10, 10, 0, 5),
        action: Some(WaitAction {
            tool: "generate_image".to_owned(),
            arguments: json!({}),
        }),
    };
    assert_eq!(
        format_decision_receipt(&decision, Locale::En),
        "Approved · Generate image"
    );
    let expired_decision = RunDecision {
        outcome: DecisionOutcome::Expired,
        ..decision
    };
    assert!(run_ended_by_expiry(
        RunStatus::Cancelled,
        &[expired_decision]
    ));

    assert!(needs_date_separator(
        Some(ts(2026, 11, 10, 10, 0, 0)),
        ts(2026, 11, 10, 10, 20, 0),
        0,
        15,
    ));
    let ordered_group = chronological_group_entries(
        &[
            ("bot", ts(2026, 11, 10, 10, 0, 0), true),
            ("human", ts(2026, 11, 10, 10, 0, 0), false),
        ],
        |item| (item.1, item.2),
    );
    assert_eq!(ordered_group[0].0, "human");

    // 5. Conversation view model serializes cleanly to JSON for NSH FFI boundary.
    let now = ts(2026, 11, 10, 10, 0, 0);
    let mut ctrl = ConversationController::new(OwnerKey::for_thread(
        "https://ochi.example",
        Some(UserId::from_uuid(uuid_n(1))),
        thread_id,
    ));
    let guard = ctrl.current_guard();
    let head = ThreadHeadDto {
        thread: sample_thread(thread_id, ThreadKind::Direct),
        latest_run: None,
        history_revision: "h1".to_owned(),
        queue_revision: "q1".to_owned(),
        bot_runs: Vec::new(),
    };
    let _ = ctrl.reconcile_head(guard, head, true);
    let _ = ctrl.apply_messages(
        guard,
        vec![sample_message(
            MessageId::from_uuid(uuid_n(1)),
            thread_id,
            MessageRole::Assistant,
            "Ready!",
            ts(2026, 11, 10, 10, 0, 0),
        )],
    );
    let vm = export_conversation_view(&ctrl, false, now, Locale::En);
    let serialized = serde_json::to_string(&vm);
    assert!(serialized.is_ok());
    assert_eq!(vm.messages.len(), 1);
    assert_eq!(vm.messages[0].answer_text, "Ready!");

    // Ensure ErrorCode is wired cleanly.
    let _ = ErrorCode::InternalError;
}

#[test]
fn export_transcript_keeps_visible_messages_and_attachment_names() {
    let thread_id = ThreadId::from_uuid(uuid_n(1));
    let now = ts(2026, 11, 10, 10, 0, 0);
    let system = sample_message(
        MessageId::from_uuid(uuid_n(1)),
        thread_id,
        MessageRole::System,
        "Private instructions",
        now,
    );
    let mut upload = sample_message(
        MessageId::from_uuid(uuid_n(2)),
        thread_id,
        MessageRole::User,
        "  ",
        now,
    );
    upload
        .attachments
        .push(sample_artifact(1, "数据.csv", "text/csv"));
    let mut reply = sample_message(
        MessageId::from_uuid(uuid_n(3)),
        thread_id,
        MessageRole::Assistant,
        "  已分析。  ",
        now,
    );
    reply.model_name = Some("Model A".to_owned());
    reply
        .attachments
        .push(sample_artifact(2, "报告.md", "text/markdown"));
    let unnamed_reply = sample_message(
        MessageId::from_uuid(uuid_n(4)),
        thread_id,
        MessageRole::Assistant,
        "已完成。",
        now,
    );

    assert_eq!(
        export_transcript_markdown(
            "分析",
            &[system, upload, reply, unnamed_reply],
            "你",
            "助手",
        ),
        "# 分析\n\n## 你\n\n- 数据.csv\n\n## Model A\n\n已分析。\n\n- 报告.md\n\n## 助手\n\n已完成。\n",
    );
}

#[test]
fn user_message_sharing_run_id_with_live_or_completed_run_never_shows_assistant_reply() {
    let thread_id = ThreadId::from_uuid(uuid_n(70));
    let run_1 = RunId::from_uuid(uuid_n(71));
    let run_2 = RunId::from_uuid(uuid_n(72));
    let now = ts(2026, 12, 7, 10, 0, 0);

    let mut ctrl = ConversationController::new(OwnerKey::for_thread(
        "https://ochi.example",
        Some(UserId::from_uuid(uuid_n(1))),
        thread_id,
    ));
    let guard = ctrl.current_guard();
    let head = ThreadHeadDto {
        thread: sample_thread(thread_id, ThreadKind::Direct),
        latest_run: None,
        history_revision: "h2".to_owned(),
        queue_revision: "q1".to_owned(),
        bot_runs: Vec::new(),
    };
    let _ = ctrl.reconcile_head(guard, head, true);

    let mut user_1 = sample_message(
        MessageId::from_uuid(uuid_n(81)),
        thread_id,
        MessageRole::User,
        "First user prompt",
        now,
    );
    user_1.run_id = Some(run_1);
    let mut assistant_1 = sample_message(
        MessageId::from_uuid(uuid_n(82)),
        thread_id,
        MessageRole::Assistant,
        "First assistant reply",
        now,
    );
    assistant_1.run_id = Some(run_1);
    assistant_1.run_status = Some(RunStatus::Completed);

    let mut user_2 = sample_message(
        MessageId::from_uuid(uuid_n(83)),
        thread_id,
        MessageRole::User,
        "Second user prompt",
        now,
    );
    user_2.run_id = Some(run_2);
    let mut assistant_2 = sample_message(
        MessageId::from_uuid(uuid_n(84)),
        thread_id,
        MessageRole::Assistant,
        "Second assistant reply",
        now,
    );
    assistant_2.run_id = Some(run_2);
    assistant_2.run_status = Some(RunStatus::Completed);

    let mut snap = sample_snapshot(
        run_2,
        thread_id,
        4,
        RunPhase::Terminal {
            outcome: ochi_protocol::domain::TerminalOutcome::Completed,
        },
    );
    snap.items.push(RunItem {
        id: OccurrenceId::from_raw("demo-r1/text-0"),
        seq: 2,
        source_id: "demo-r1/text-0".to_owned(),
        round_id: RoundId::from_raw("demo-r1"),
        state: ItemState::Completed,
        body: ItemBody::Text {
            text: "Second assistant reply".to_owned(),
            phase: TextPhase::Final,
        },
    });
    let _ = ctrl.apply_run_snapshot(guard, snap);
    let _ = ctrl.apply_messages(guard, vec![user_1, assistant_1, user_2, assistant_2]);

    let vm = export_conversation_view(&ctrl, false, now, Locale::En);
    assert_eq!(vm.messages.len(), 4);
    assert_eq!(vm.messages[0].role, MessageRole::User);
    assert_eq!(vm.messages[0].answer_text, "First user prompt");
    assert_eq!(vm.messages[1].role, MessageRole::Assistant);
    assert_eq!(vm.messages[1].answer_text, "First assistant reply");
    assert_eq!(vm.messages[2].role, MessageRole::User);
    assert_eq!(vm.messages[2].answer_text, "Second user prompt");
    assert_eq!(vm.messages[2].copy_text, "Second user prompt");
    assert!(!vm.messages[2].is_live);
    assert!(!vm.messages[2].show_process);
    assert_eq!(vm.messages[2].transcript_blocks.len(), 0);
    assert_eq!(vm.messages[3].role, MessageRole::Assistant);
    assert_eq!(vm.messages[3].answer_text, "Second assistant reply");
}

#[test]
fn attachment_only_user_message_survives_finish_send_and_reload_projection() {
    let now = Utc.with_ymd_and_hms(2026, 12, 9, 16, 0, 0).unwrap();
    let thread_id = ThreadId::new_v7();
    let user_id = UserId::new_v7();
    let run_id = RunId::new_v7();
    let artifact_id = ArtifactId::new_v7();
    let artifact = ArtifactDto {
        id: artifact_id,
        name: "qa-version-notes.txt".to_owned(),
        path: format!("/data/files/uploads/{artifact_id}/qa-version-notes.txt"),
        mime_type: "text/plain".to_owned(),
        size: 65,
        url: format!("/api/v1/artifacts/{artifact_id}/content"),
        created_at: now,
        source_path: None,
        version: 1,
        generation: None,
    };

    let owner = OwnerKey::for_thread("http://127.0.0.1:18250", Some(user_id), thread_id);
    let mut ctrl = ConversationController::new(owner.clone());
    let guard = ctrl
        .begin_send("msg-1", "", vec![artifact.clone()], now)
        .unwrap();
    let vm_opt = export_conversation_view(&ctrl, false, now, Locale::En);
    assert_eq!(vm_opt.messages.len(), 1);
    assert_eq!(vm_opt.messages[0].role, MessageRole::User);
    assert_eq!(vm_opt.messages[0].answer_text, "");
    assert_eq!(vm_opt.messages[0].attachments.len(), 1);
    assert_eq!(
        vm_opt.messages[0].attachments[0].name,
        "qa-version-notes.txt"
    );

    let snap = sample_snapshot(
        run_id,
        thread_id,
        1,
        RunPhase::Terminal {
            outcome: ochi_protocol::domain::TerminalOutcome::Completed,
        },
    );
    assert!(ctrl.finish_send(guard, "msg-1", snap, None, None));

    // Reload into a fresh controller.
    let mut reloaded = ConversationController::new(owner);
    let rguard = reloaded.begin_refresh(true).unwrap();
    let head = ThreadHeadDto {
        thread: ThreadDto {
            id: thread_id,
            kind: ThreadKind::Direct,
            assistant_id: None,
            project_id: None,
            title: String::new(),
            title_source: ochi_protocol::domain::TitleSource::Pending,
            model_id: None,
            effort: String::new(),
            workspace_path: String::new(),
            computer_enabled: false,
            memory_enabled: true,
            pinned_at: None,
            created_at: now,
            updated_at: now,
            latest_run_status: Some(RunStatus::Completed),
            active_run_id: None,
            queued_count: 0,
            member_assistant_ids: Vec::new(),
        },
        latest_run: Some(RunHeadDto {
            run_id,
            seq: 1,
            status: RunStatus::Completed,
            updated_at: now,
        }),
        history_revision: now.to_rfc3339(),
        queue_revision: String::new(),
        bot_runs: Vec::new(),
    };
    let plan = reloaded.reconcile_head(rguard, head, true);
    assert!(plan.fetch_messages);

    let mut user_msg = sample_message(MessageId::new_v7(), thread_id, MessageRole::User, "", now);
    user_msg.run_id = Some(run_id);
    user_msg.run_status = Some(RunStatus::Completed);
    user_msg.origin = Some(RunOrigin::Human);
    user_msg.attachments = vec![artifact];
    assert!(reloaded.apply_messages(rguard, vec![user_msg]));

    let vm_reloaded = export_conversation_view(&reloaded, false, now, Locale::En);
    assert_eq!(vm_reloaded.messages.len(), 1);
    assert_eq!(vm_reloaded.messages[0].role, MessageRole::User);
    assert_eq!(vm_reloaded.messages[0].answer_text, "");
    assert_eq!(vm_reloaded.messages[0].attachments.len(), 1);
    assert_eq!(
        vm_reloaded.messages[0].attachments[0].name,
        "qa-version-notes.txt"
    );
}

#[test]
fn process_item_view_preserves_tool_arguments_output_and_outcome() {
    let run_id = RunId::from_uuid(uuid_n(42));
    let output = json!({
        "source_run_id": run_id.to_string(),
        "objective": "Use the task_update tool to track this work",
        "status": "active",
        "revision": 1
    })
    .to_string();
    let args = json!({
        "objective": "Use the task_update tool to track this work",
        "constraints": []
    });
    let entry = tool_entry(
        "step-task-update",
        1,
        "task_update",
        ToolStepStatus::Completed,
        Some(ToolStepOutcome::Success),
        Some(args.clone()),
        Some(&output),
    );
    let view = ochi_client_core::view_model::ProcessItemView::from_entry(&entry, Locale::En);
    let serialized = serde_json::to_value(&view).unwrap();
    assert_eq!(serialized["kind"], "tool");
    assert_eq!(serialized["name"], "task_update");
    assert_eq!(serialized["arguments"], args);
    assert_eq!(serialized["output"], output);
    assert_eq!(serialized["outcome"], "success");
}
