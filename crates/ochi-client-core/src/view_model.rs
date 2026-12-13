//! Compact `Serialize` view-model DTOs exported across the `ochi-client-nshm`
//! boundary into the thin TSX shell (`app/`).
//!
//! Designed to minimize allocations and avoid leaking raw internal state maps
//! across JS FFI while giving the UI everything needed to render threads,
//! transcripts, rolling process headers, grouped tool rails, waiting cards,
//! decision receipts, attachments vs. live artifacts, and preferences.

use chrono::{DateTime, Utc};
use ochi_protocol::api::{MessageDto, ThreadDto};
use ochi_protocol::domain::{
    ArtifactDto, DecisionOutcome, MessageRole, RunDecision, RunOrigin, RunStatus, ThreadKind,
    ToolStepOutcome, WaitKind, WaitingPrompt,
};
use ochi_protocol::i18n::Locale;
use ochi_protocol::ids::{AssistantId, MessageId, ModelId, RunId, ThreadId};
use serde::Serialize;

use crate::controller::{ConversationController, InstructionStoreState, PendingRunDto};
use crate::domain_helpers::{
    ApprovalRequest, ClientUiPreferences, FileKind, SessionBucket, SessionBucketKey,
    bucket_threads, classify_file, file_type_label, format_bytes, format_decision_receipt,
    localize_approval, opens_in_dock, supports_client_model_picker,
};
use crate::presentation::{
    BlockRole, ComputerQueueProgress, HeaderModel, ProcessEntry, ProcessEntryBody, ProcessRow,
    SearchSource, StepMotion, StepVisualState, ToolFamily, TranscriptItem, ViewContext, WorkStatus,
    chat_message_key, computer_queue_progress, format_reasoning_text, format_step_duration,
    group_process_entries, project_message, step_state, tool_info, tool_subject,
};

/// Compact serialized representation of a file attachment or live artifact.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ArtifactView {
    pub id: String,
    pub name: String,
    pub mime_type: String,
    pub kind: FileKind,
    pub type_label: String,
    pub size_bytes: i64,
    pub size_label: String,
    pub url: String,
    pub opens_in_dock: bool,
    pub version: i32,
}

impl ArtifactView {
    /// Projects an [`ArtifactDto`] into a ready-to-render [`ArtifactView`].
    pub fn from_dto(dto: &ArtifactDto) -> Self {
        let size_u64 = u64::try_from(dto.size).unwrap_or(0);
        Self {
            id: dto.id.to_string(),
            name: dto.name.clone(),
            mime_type: dto.mime_type.clone(),
            kind: classify_file(&dto.name, &dto.mime_type),
            type_label: file_type_label(&dto.name, &dto.mime_type),
            size_bytes: dto.size,
            size_label: format_bytes(size_u64),
            url: dto.url.clone(),
            opens_in_dock: opens_in_dock(&dto.name, &dto.mime_type),
            version: dto.version,
        }
    }
}

/// Compact view of one waiting/approval card ready for TSX rendering.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct WaitingCardView {
    pub checkpoint_id: String,
    pub kind: WaitKind,
    pub question: String,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub options: Vec<String>,
    pub renewed: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<DateTime<Utc>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub approval: Option<ApprovalRequest>,
}

impl WaitingCardView {
    pub fn from_prompt(prompt: &WaitingPrompt, locale: Locale) -> Self {
        let approval = if matches!(prompt.kind, WaitKind::Approval | WaitKind::Uncertain) {
            prompt
                .action
                .as_ref()
                .map(|action| localize_approval(action, locale))
        } else {
            None
        };
        Self {
            checkpoint_id: prompt.checkpoint_id.to_string(),
            kind: prompt.kind,
            question: prompt.question.clone(),
            options: prompt.options.clone(),
            renewed: prompt.renewed,
            expires_at: prompt.expires_at,
            approval,
        }
    }
}

/// One settled wait/approval receipt ready for inline rendering.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct DecisionReceiptView {
    pub checkpoint_id: String,
    pub kind: WaitKind,
    pub outcome: DecisionOutcome,
    pub receipt_text: String,
    pub at: DateTime<Utc>,
}

impl DecisionReceiptView {
    pub fn from_decision(decision: &RunDecision, locale: Locale) -> Self {
        Self {
            checkpoint_id: decision.checkpoint_id.to_string(),
            kind: decision.kind,
            outcome: decision.outcome,
            receipt_text: format_decision_receipt(decision, locale),
            at: decision.at,
        }
    }
}

/// Compact view of one process step or reasoning item inside an expanded rail.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
#[allow(
    clippy::large_enum_variant,
    reason = "built once per row and serialized immediately"
)]
pub enum ProcessItemView {
    Progress {
        id: String,
        text: String,
    },
    Reasoning {
        id: String,
        text: String,
        done: bool,
        motion: StepMotion,
    },
    Tool {
        id: String,
        name: String,
        label: String,
        running_label: String,
        subject: String,
        family: ToolFamily,
        hue: u16,
        motion: StepMotion,
        state: StepVisualState,
        #[serde(skip_serializing_if = "Option::is_none")]
        queue: Option<ComputerQueueProgress>,
        #[serde(skip_serializing_if = "Option::is_none")]
        duration_label: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        screenshot_artifact_id: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        arguments: Option<serde_json::Value>,
        #[serde(skip_serializing_if = "Option::is_none")]
        output: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        outcome: Option<ToolStepOutcome>,
    },
}

impl ProcessItemView {
    pub fn from_entry(entry: &ProcessEntry, locale: Locale) -> Self {
        match &entry.body {
            ProcessEntryBody::Progress { text, .. } => Self::Progress {
                id: entry.id.as_str().to_owned(),
                text: text.clone(),
            },
            ProcessEntryBody::Reasoning { reasoning } => Self::Reasoning {
                id: entry.id.as_str().to_owned(),
                text: format_reasoning_text(&reasoning.text),
                done: reasoning.done,
                motion: StepMotion::Glow,
            },
            ProcessEntryBody::Tool { step } => {
                let info = tool_info(&step.name, locale);
                Self::Tool {
                    id: step.id.as_str().to_owned(),
                    name: step.name.clone(),
                    label: info.label,
                    running_label: info.running,
                    subject: tool_subject(step),
                    family: info.family,
                    hue: info.hue,
                    motion: info.motion,
                    state: step_state(step),
                    queue: computer_queue_progress(step),
                    duration_label: step.duration_ms.map(format_step_duration),
                    screenshot_artifact_id: step.screenshot_artifact_id.map(|id| id.to_string()),
                    arguments: step.arguments.clone(),
                    output: step.output.clone(),
                    outcome: step.outcome,
                }
            }
        }
    }
}

/// Compact row inside an expanded process block (single item or collapsed consecutive tool group).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
#[allow(
    clippy::large_enum_variant,
    reason = "built once per row and serialized immediately"
)]
pub enum ProcessRowView {
    Entry {
        id: String,
        item: ProcessItemView,
    },
    ToolGroup {
        id: String,
        count: usize,
        motion: StepMotion,
        items: Vec<ProcessItemView>,
    },
}

impl ProcessRowView {
    pub fn from_row(row: &ProcessRow, locale: Locale) -> Self {
        match row {
            ProcessRow::Entry { id, entry } => Self::Entry {
                id: id.clone(),
                item: ProcessItemView::from_entry(entry, locale),
            },
            ProcessRow::Tools { id, entries } => Self::ToolGroup {
                id: id.clone(),
                count: entries.len(),
                motion: StepMotion::Stack,
                items: entries
                    .iter()
                    .map(|entry| ProcessItemView::from_entry(entry, locale))
                    .collect(),
            },
        }
    }
}

/// Compact transcript block rendered inside a message bubble.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum TranscriptBlockView {
    Prose {
        key: String,
        text: String,
        streaming: bool,
    },
    Process {
        key: String,
        role: BlockRole,
        rows: Vec<ProcessRowView>,
    },
}

impl TranscriptBlockView {
    pub fn from_item(item: &TranscriptItem, locale: Locale) -> Self {
        match item {
            TranscriptItem::Prose {
                key,
                entry,
                streaming,
            } => Self::Prose {
                key: key.clone(),
                text: entry.progress_text().unwrap_or("").to_owned(),
                streaming: *streaming,
            },
            TranscriptItem::Process { key, role, entries } => {
                let grouped = group_process_entries(entries);
                Self::Process {
                    key: key.clone(),
                    role: *role,
                    rows: grouped
                        .iter()
                        .map(|row| ProcessRowView::from_row(row, locale))
                        .collect(),
                }
            }
        }
    }
}

/// Compact serialized view of one visible message in a conversation transcript.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct MessageView {
    pub key: String,
    pub id: MessageId,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub run_id: Option<RunId>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sender_assistant_id: Option<AssistantId>,
    pub role: MessageRole,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub origin: Option<RunOrigin>,
    pub answer_text: String,
    pub copy_text: String,
    pub show_process: bool,
    pub needs_terminal_snapshot: bool,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub transcript_blocks: Vec<TranscriptBlockView>,
    /// Validated, deduplicated web-search sources for the sources strip.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub search_sources: Vec<SearchSource>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub process_header: Option<HeaderModel>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub work_status: Option<WorkStatus>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub waiting_card: Option<WaitingCardView>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub decisions: Vec<DecisionReceiptView>,
    /// Persisted message attachments.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub attachments: Vec<ArtifactView>,
    /// Live artifacts produced by an active run snapshot (distinct from persisted attachments).
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub live_artifacts: Vec<ArtifactView>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub routine_header: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_message: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub run_duration: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub run_status: Option<RunStatus>,
    pub is_live: bool,
    pub created_at: DateTime<Utc>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct BotWaitView {
    pub run_id: RunId,
    pub card: WaitingCardView,
}

/// Complete serializable snapshot of one conversation for the TSX shell.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ConversationViewModel {
    pub owner_key: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub thread_id: Option<ThreadId>,
    pub thread_kind: ThreadKind,
    pub supports_model_picker: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model_id: Option<ModelId>,
    pub effort: String,
    pub computer_enabled: bool,
    pub memory_enabled: bool,
    pub loading: bool,
    pub posting: bool,
    pub loading_older: bool,
    pub has_older: bool,
    pub reconnecting: bool,
    pub can_supplement: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    pub messages: Vec<MessageView>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub pending_runs: Vec<PendingRunDto>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub bot_waits: Vec<BotWaitView>,
    pub instructions: InstructionStoreState,
}

/// Exports a [`ConversationController`] into a compact [`ConversationViewModel`]
/// ready to serialize across FFI into the thin TSX shell.
pub fn export_conversation_view(
    controller: &ConversationController,
    bot_process_visible: bool,
    now: DateTime<Utc>,
    locale: Locale,
) -> ConversationViewModel {
    let thread = controller.thread();
    let thread_kind = thread.map_or(ThreadKind::Direct, |t| t.kind);
    let visible = controller.visible_messages();
    let live_run = controller.run();

    let view = ViewContext {
        thread_kind,
        bot_process_visible,
        now,
        locale,
    };

    let messages: Vec<_> = visible
        .iter()
        .map(|msg| {
            let is_assistant = msg.role == MessageRole::Assistant;
            build_message_view(msg, if is_assistant { live_run } else { None }, view)
        })
        .collect();

    let bot_waits = controller
        .bot_runs()
        .iter()
        .filter_map(|run| {
            let prompt = run.waiting_prompt.as_ref()?;
            if messages
                .iter()
                .any(|message| message.run_id == Some(run.run_id) && message.waiting_card.is_some())
            {
                return None;
            }
            Some(BotWaitView {
                run_id: run.run_id,
                card: WaitingCardView::from_prompt(prompt, locale),
            })
        })
        .collect();

    ConversationViewModel {
        owner_key: controller.owner().canonical_key(),
        thread_id: controller.owner().thread_id(),
        thread_kind,
        supports_model_picker: supports_client_model_picker(thread_kind),
        title: thread.map(|t| t.title.clone()),
        model_id: thread.and_then(|t| t.model_id),
        effort: thread.map_or_else(String::new, |t| t.effort.clone()),
        computer_enabled: thread.is_some_and(|t| t.computer_enabled),
        memory_enabled: thread.is_none_or(|t| t.memory_enabled),
        loading: controller.is_loading(),
        posting: controller.is_posting(),
        loading_older: controller.is_loading_older(),
        has_older: controller.has_older(),
        reconnecting: controller.is_reconnecting(),
        can_supplement: controller.can_supplement(),
        error: controller.error().map(str::to_owned),
        messages,
        pending_runs: controller.pending_runs().to_vec(),
        bot_waits,
        instructions: controller.instructions().state().clone(),
    }
}

fn build_message_view(
    msg: &MessageDto,
    live_run: Option<&crate::stream::RunViewState>,
    view: ViewContext,
) -> MessageView {
    let routine_time = matches!(msg.origin, Some(RunOrigin::Routine { .. }))
        .then(|| msg.created_at.format("%H:%M").to_string());
    let projected = project_message(msg, live_run, routine_time.as_deref(), view);
    let locale = view.locale;

    let transcript_blocks = projected
        .transcript_items
        .iter()
        .map(|item| TranscriptBlockView::from_item(item, locale))
        .collect();

    let waiting_card = projected
        .waiting_prompt
        .as_ref()
        .map(|p| WaitingCardView::from_prompt(p, locale));

    let decisions = projected
        .decisions
        .iter()
        .map(|d| DecisionReceiptView::from_decision(d, locale))
        .collect();

    let attachments = projected
        .attachments
        .iter()
        .map(ArtifactView::from_dto)
        .collect();

    let live_artifacts = projected
        .live_artifacts
        .iter()
        .map(ArtifactView::from_dto)
        .collect();

    MessageView {
        key: chat_message_key(msg),
        id: msg.id,
        run_id: msg.run_id,
        sender_assistant_id: msg.sender_assistant_id,
        role: msg.role,
        origin: msg.origin.clone(),
        answer_text: projected.answer_text,
        copy_text: projected.copy_text,
        show_process: projected.show_process,
        needs_terminal_snapshot: projected.needs_terminal_snapshot,
        transcript_blocks,
        search_sources: projected.search_sources,
        process_header: projected.header,
        work_status: projected.work_status,
        waiting_card,
        decisions,
        attachments,
        live_artifacts,
        routine_header: projected.routine_header,
        error_message: projected.error_message,
        model_name: msg.model_name.clone(),
        effort: msg.effort.clone(),
        run_duration: projected.run_duration,
        run_status: msg.run_status,
        is_live: projected.is_live,
        created_at: msg.created_at,
    }
}

/// Compact sidebar thread row ready for TSX list rendering.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ThreadListItemView {
    pub id: ThreadId,
    pub kind: ThreadKind,
    pub title: String,
    pub pinned: bool,
    pub active: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub latest_run_status: Option<RunStatus>,
    pub queued_count: i64,
    pub updated_at: DateTime<Utc>,
}

/// Compact sidebar section bucket.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ThreadBucketView {
    pub key: SessionBucketKey,
    pub items: Vec<ThreadListItemView>,
}

/// Exports a thread list into pinned-first calendar-day sidebar buckets.
pub fn export_thread_buckets(
    threads: &[ThreadDto],
    now_utc: DateTime<Utc>,
    utc_offset_minutes: i32,
) -> Vec<ThreadBucketView> {
    let buckets: Vec<SessionBucket<ThreadDto>> =
        bucket_threads(threads, now_utc, utc_offset_minutes);
    buckets
        .into_iter()
        .map(|bucket| ThreadBucketView {
            key: bucket.key,
            items: bucket
                .items
                .into_iter()
                .map(|t| ThreadListItemView {
                    id: t.id,
                    kind: t.kind,
                    title: t.title,
                    pinned: t.pinned_at.is_some(),
                    active: t.latest_run_status.is_some_and(RunStatus::is_active),
                    latest_run_status: t.latest_run_status,
                    queued_count: t.queued_count,
                    updated_at: t.updated_at,
                })
                .collect(),
        })
        .collect()
}

/// Combined preferences view exported to settings screens.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct PreferencesViewModel {
    pub loading: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    pub ui: ClientUiPreferences,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub account: Option<ochi_protocol::domain::UserPreferences>,
    pub resolved_locale: Locale,
}

/// Exports the current state of a [`crate::domain_helpers::PreferencesQueue`].
pub fn export_preferences_view(
    queue: &crate::domain_helpers::PreferencesQueue,
    system_accept_language: &str,
) -> PreferencesViewModel {
    PreferencesViewModel {
        loading: queue.is_loading(),
        error: queue.error().map(str::to_owned),
        ui: queue.ui().clone(),
        account: queue.effective_account(),
        resolved_locale: queue.resolved_locale(system_accept_language),
    }
}
