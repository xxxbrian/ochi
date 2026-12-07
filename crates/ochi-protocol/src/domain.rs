//! Algebraic domain state machines and core value types.
//!
//! Illegal combinations are prevented by construction (e.g., terminal outcomes
//! are only representable inside [`RunPhase::Terminal`], waiting prompts only
//! inside [`RunPhase::WaitingUser`], and item payloads are tagged by [`ItemBody`]).

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::i18n::{ErrorCode, ErrorParams, LanguagePreference};
use crate::ids::{
    ArtifactId, AssistantId, CheckpointId, DeliveryId, ModelId, OccurrenceId, ProjectId,
    ProviderId, RoundId, RoutineId, ThreadId, UserId,
};

// ── Account, Assistant & Thread Identity ──────────────────────────────────────

/// Account authorization role.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[cfg_attr(
    feature = "sqlx",
    derive(sqlx::Type),
    sqlx(type_name = "user_role", rename_all = "snake_case")
)]
pub enum UserRole {
    Admin,
    #[default]
    User,
}

/// Client dictation input source preference.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[cfg_attr(
    feature = "sqlx",
    derive(sqlx::Type),
    sqlx(type_name = "dictation_mode", rename_all = "snake_case")
)]
pub enum DictationMode {
    /// Prefer on-device/system dictation when available, falling back to server transcription.
    #[default]
    Auto,
    /// Use platform-native dictation only.
    System,
    /// Always transcribe via the Ochi server speech pipeline.
    Server,
}

/// Audio output format for server read-aloud synthesis.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SpeechOutputFormat {
    #[default]
    Mp3,
    Wav,
}

/// Per-user preferences persisted in `user_preferences`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "sqlx", derive(sqlx::FromRow))]
pub struct UserPreferences {
    pub memory_enabled: bool,
    pub computer_default: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preferred_model_id: Option<ModelId>,
    pub language: LanguagePreference,
    pub dictation_mode: DictationMode,
}

impl Default for UserPreferences {
    fn default() -> Self {
        Self {
            memory_enabled: true,
            computer_default: false,
            preferred_model_id: None,
            language: LanguagePreference::System,
            dictation_mode: DictationMode::Auto,
        }
    }
}

/// Kind of assistant owned by an account.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[cfg_attr(
    feature = "sqlx",
    derive(sqlx::Type),
    sqlx(type_name = "assistant_kind", rename_all = "snake_case")
)]
pub enum AssistantKind {
    /// Implicit primary assistant (exactly one per account).
    Main,
    /// Named Bot with its own Computer, private memory, routines, and direct chat.
    Bot,
}

/// Kind of conversation thread.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[cfg_attr(
    feature = "sqlx",
    derive(sqlx::Type),
    sqlx(type_name = "thread_kind", rename_all = "snake_case")
)]
pub enum ThreadKind {
    /// Standard conversation with the account's main assistant.
    Direct,
    /// Dedicated direct conversation with a named Bot (at most one per Bot).
    BotDirect,
    /// Multi-Bot group conversation owned by an account.
    BotGroup,
}

/// Provenance of a thread's title.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[cfg_attr(
    feature = "sqlx",
    derive(sqlx::Type),
    sqlx(type_name = "title_source", rename_all = "snake_case")
)]
pub enum TitleSource {
    #[default]
    Pending,
    Automatic,
    Manual,
    Fallback,
}

/// Visible message role in a conversation projection.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[cfg_attr(
    feature = "sqlx",
    derive(sqlx::Type),
    sqlx(type_name = "message_role", rename_all = "snake_case")
)]
pub enum MessageRole {
    User,
    Assistant,
    System,
}

// ── Run Lifecycle Algebraic State Machine ─────────────────────────────────────

/// How a run originated.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "origin", rename_all = "snake_case")]
pub enum RunOrigin {
    Human,
    Handoff {
        source_thread_id: ThreadId,
    },
    Peer {
        delivery_id: DeliveryId,
        sender_assistant_id: AssistantId,
    },
    PeerReply {
        delivery_id: DeliveryId,
        sender_assistant_id: AssistantId,
    },
    Routine {
        routine_id: RoutineId,
        /// Snapshot of the routine's name at run creation; survives rename/deletion.
        origin_name: String,
    },
    Group {
        group_thread_id: ThreadId,
    },
}

/// Coarse run status tag matching PostgreSQL's `run_status` enum.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[cfg_attr(
    feature = "sqlx",
    derive(sqlx::Type),
    sqlx(type_name = "run_status", rename_all = "snake_case")
)]
pub enum RunStatus {
    Queued,
    Running,
    WaitingUser,
    WaitingResource,
    Cancelling,
    Completed,
    Cancelled,
    Failed,
    Interrupted,
}

impl RunStatus {
    /// Returns `true` if this status is a terminal outcome.
    pub const fn is_terminal(self) -> bool {
        matches!(
            self,
            Self::Completed | Self::Cancelled | Self::Failed | Self::Interrupted
        )
    }

    /// Returns `true` if the run is actively executing or waiting while holding work.
    pub const fn is_active(self) -> bool {
        matches!(
            self,
            Self::Running | Self::WaitingUser | Self::WaitingResource | Self::Cancelling
        )
    }
}

/// Who initiated a run cancellation.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[cfg_attr(
    feature = "sqlx",
    derive(sqlx::Type),
    sqlx(type_name = "text", rename_all = "snake_case")
)]
pub enum CancelActor {
    User,
    Timeout,
    System,
}

/// Kind of interactive prompt holding a run in `WaitingUser`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[cfg_attr(
    feature = "sqlx",
    derive(sqlx::Type),
    sqlx(type_name = "text", rename_all = "snake_case")
)]
pub enum WaitKind {
    Question,
    ComputerPermission,
    Approval,
    Uncertain,
}

/// Interactive prompt displayed when a run is parked waiting for human input.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WaitingPrompt {
    pub checkpoint_id: CheckpointId,
    pub kind: WaitKind,
    pub question: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub options: Vec<String>,
    #[serde(default)]
    pub renewed: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<DateTime<Utc>>,
}

/// How a settled Bot wait ended, as recorded authoritatively by the server.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DecisionOutcome {
    Approved,
    Denied,
    AllowedOnce,
    AllowedChat,
    Continued,
    Stopped,
    Answered,
    Expired,
}

/// A settled wait/approval receipt preserved on messages, snapshots, and heads.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RunDecision {
    pub checkpoint_id: CheckpointId,
    pub kind: WaitKind,
    pub question: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub options: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub answer: Option<String>,
    pub outcome: DecisionOutcome,
    pub at: DateTime<Utc>,
}

/// Terminal outcome of a finished run.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "outcome", rename_all = "snake_case")]
pub enum TerminalOutcome {
    Completed,
    Cancelled {
        actor: CancelActor,
    },
    Failed {
        code: ErrorCode,
        message: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        params: Option<ErrorParams>,
    },
    Interrupted {
        code: ErrorCode,
        message: String,
    },
}

/// Algebraic lifecycle phase of a run — makes illegal states unrepresentable.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "phase", rename_all = "snake_case")]
pub enum RunPhase {
    Queued,
    Running,
    WaitingUser {
        prompt: WaitingPrompt,
    },
    WaitingResource {
        resource: String,
    },
    Cancelling {
        actor: CancelActor,
    },
    Terminal {
        #[serde(flatten)]
        outcome: TerminalOutcome,
    },
}

impl RunPhase {
    /// Projects the algebraic phase into its flat [`RunStatus`] discriminator.
    pub const fn status(&self) -> RunStatus {
        match self {
            Self::Queued => RunStatus::Queued,
            Self::Running => RunStatus::Running,
            Self::WaitingUser { .. } => RunStatus::WaitingUser,
            Self::WaitingResource { .. } => RunStatus::WaitingResource,
            Self::Cancelling { .. } => RunStatus::Cancelling,
            Self::Terminal { outcome } => match outcome {
                TerminalOutcome::Completed => RunStatus::Completed,
                TerminalOutcome::Cancelled { .. } => RunStatus::Cancelled,
                TerminalOutcome::Failed { .. } => RunStatus::Failed,
                TerminalOutcome::Interrupted { .. } => RunStatus::Interrupted,
            },
        }
    }

    /// Returns `true` when the run has reached a terminal outcome.
    pub const fn is_terminal(&self) -> bool {
        matches!(self, Self::Terminal { .. })
    }
}

/// Answer choice for a Computer permission prompt.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ComputerPermissionAnswer {
    AllowOnce,
    AllowThread,
    Deny,
}

// ── Public Run Items (Unified Ordered Stream Projection) ──────────────────────

/// Visibility/delivery phase of a public text item.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TextPhase {
    #[default]
    Pending,
    Commentary,
    Final,
}

/// Sub-kind of a public reasoning item.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ReasoningKind {
    #[default]
    Reasoning,
    Summary,
}

/// Lifecycle state of an individual public run item.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ItemState {
    #[default]
    Streaming,
    Completed,
    Interrupted,
}

/// Execution status of a tool call step.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ToolStepStatus {
    Running,
    Completed,
    Failed,
}

/// Semantic outcome of a tool invocation.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ToolStepOutcome {
    Success,
    Failure,
    NeedsUser,
    NotExecuted,
}

/// Execution state for non-replayable side-effect tracking (`run_effects`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[cfg_attr(
    feature = "sqlx",
    derive(sqlx::Type),
    sqlx(type_name = "effect_state", rename_all = "snake_case")
)]
pub enum EffectState {
    Dispatched,
    Confirmed,
    Uncertain,
}

/// Payload of a single public [`RunItem`], cleanly tagged so text/reasoning/tool
/// fields never collide or require optional soup.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ItemBody {
    Text {
        phase: TextPhase,
        text: String,
    },
    Reasoning {
        reasoning_kind: ReasoningKind,
        text: String,
    },
    Tool {
        name: String,
        status: ToolStepStatus,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        outcome: Option<ToolStepOutcome>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        arguments: Option<Value>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        output: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        screenshot_artifact_id: Option<ArtifactId>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        duration_ms: Option<u64>,
    },
}

/// One ordered public item belonging to a run's live or persisted timeline.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RunItem {
    pub id: OccurrenceId,
    pub seq: i64,
    pub source_id: String,
    pub round_id: RoundId,
    pub state: ItemState,
    #[serde(flatten)]
    pub body: ItemBody,
}

// ── Token Usage & Model Metadata ──────────────────────────────────────────────

/// Token accounting reported by model providers.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct TokenUsage {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub total_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cached_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning_tokens: Option<u64>,
}

/// Model category.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[cfg_attr(
    feature = "sqlx",
    derive(sqlx::Type),
    sqlx(type_name = "model_kind", rename_all = "snake_case")
)]
pub enum ModelKind {
    #[default]
    Chat,
    Embedding,
    Image,
}

/// How a model expresses reasoning/thinking configuration.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[cfg_attr(
    feature = "sqlx",
    derive(sqlx::Type),
    sqlx(type_name = "reasoning_control_kind", rename_all = "snake_case")
)]
pub enum ReasoningControlKind {
    #[default]
    Unknown,
    None,
    Effort,
    Toggle,
    Budget,
    Always,
}

/// Provider wire protocol family.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[cfg_attr(
    feature = "sqlx",
    derive(sqlx::Type),
    sqlx(type_name = "provider_protocol", rename_all = "snake_case")
)]
pub enum ProviderProtocol {
    #[default]
    OpenAi,
    OpenAiResponses,
    Anthropic,
    Gemini,
}

// ── Scoped Memory & Unified Routines ──────────────────────────────────────────

/// Ownership scope of a memory entry in the unified `memories` table.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[cfg_attr(
    feature = "sqlx",
    derive(sqlx::Type),
    sqlx(type_name = "memory_scope", rename_all = "snake_case")
)]
pub enum MemoryScope {
    Account,
    Project,
    Assistant,
}

/// Admission tier governing memory recall priority and retention.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[cfg_attr(
    feature = "sqlx",
    derive(sqlx::Type),
    sqlx(type_name = "memory_admission", rename_all = "snake_case")
)]
pub enum AdmissionKind {
    Curated,
    Durable,
    #[default]
    Episodic,
}

/// Semantic kind of memory content.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[cfg_attr(
    feature = "sqlx",
    derive(sqlx::Type),
    sqlx(type_name = "memory_kind", rename_all = "snake_case")
)]
pub enum MemoryKind {
    #[default]
    Fact,
    Preference,
    ThreadSummary,
    ProjectSummary,
}

/// Origin of a memory entry.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[cfg_attr(
    feature = "sqlx",
    derive(sqlx::Type),
    sqlx(type_name = "memory_source", rename_all = "snake_case")
)]
pub enum MemorySource {
    #[default]
    User,
    Automatic,
    Agent,
}

/// Recurrence schedule for a unified routine (owned by `main` or `bot`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "recurrence", rename_all = "snake_case")]
pub enum RoutineSchedule {
    Interval {
        interval_minutes: u32,
    },
    Once {
        run_at: DateTime<Utc>,
    },
    Daily {
        time_of_day: String,
        timezone: String,
    },
    Weekly {
        time_of_day: String,
        /// ISO weekdays 1 (Monday) ..= 7 (Sunday).
        weekdays: Vec<u8>,
        timezone: String,
    },
}

/// How a routine executes relative to its assistant's conversation thread.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[cfg_attr(
    feature = "sqlx",
    derive(sqlx::Type),
    sqlx(type_name = "routine_delivery_mode", rename_all = "snake_case")
)]
pub enum RoutineDeliveryMode {
    /// Run alongside chat in a private segment and post the result (default).
    #[default]
    Alongside,
    /// Enter the thread's serialized chat queue.
    InChat,
}

/// Kind of background job in the unified `background_jobs` table.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[cfg_attr(
    feature = "sqlx",
    derive(sqlx::Type),
    sqlx(type_name = "background_job_kind", rename_all = "snake_case")
)]
pub enum BackgroundJobKind {
    MemoryExtract,
    MemoryReindex,
}

/// Lifecycle state of a background job.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[cfg_attr(
    feature = "sqlx",
    derive(sqlx::Type),
    sqlx(type_name = "background_job_status", rename_all = "snake_case")
)]
pub enum BackgroundJobStatus {
    #[default]
    Queued,
    Leased,
    Completed,
    Skipped,
    Failed,
}

// ── Shared Entity Summaries Referenced Across DTOs ────────────────────────────

/// Published or uploaded file artifact.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "sqlx", derive(sqlx::FromRow))]
pub struct ArtifactDto {
    pub id: ArtifactId,
    pub name: String,
    pub path: String,
    pub mime_type: String,
    pub size: i64,
    #[cfg_attr(feature = "sqlx", sqlx(skip))]
    pub url: String,
    pub created_at: DateTime<Utc>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_path: Option<String>,
    pub version: i32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub generation: Option<Value>,
}

/// Signed-in user account summary.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "sqlx", derive(sqlx::FromRow))]
pub struct UserDto {
    pub id: UserId,
    pub username: String,
    pub display_name: String,
    pub role: UserRole,
    pub enabled: bool,
    pub created_at: DateTime<Utc>,
}

/// Assistant summary (either the account's main assistant or a named Bot).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "sqlx", derive(sqlx::FromRow))]
pub struct AssistantDto {
    pub id: AssistantId,
    pub kind: AssistantKind,
    pub name: String,
    pub description: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub instructions: Option<String>,
    /// Stored `"shape:color"` choice; clients derive a stable look from `id` when empty/absent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub avatar: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub direct_thread_id: Option<ThreadId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub archived_at: Option<DateTime<Utc>>,
    pub version: i64,
    pub created_at: DateTime<Utc>,
}

/// Site-wide speech configuration persisted inside `app_settings`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SpeechSettings {
    pub dictation_enabled: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dictation_provider_id: Option<ProviderId>,
    #[serde(default)]
    pub dictation_model: String,
    pub read_aloud_enabled: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub read_aloud_provider_id: Option<ProviderId>,
    #[serde(default)]
    pub read_aloud_model: String,
    #[serde(default)]
    pub read_aloud_voice: String,
    #[serde(default)]
    pub read_aloud_format: SpeechOutputFormat,
    #[serde(default = "default_max_speech_chars")]
    pub max_text_characters: u32,
}

const fn default_max_speech_chars() -> u32 {
    2000
}

impl Default for SpeechSettings {
    fn default() -> Self {
        Self {
            dictation_enabled: false,
            dictation_provider_id: None,
            dictation_model: String::new(),
            read_aloud_enabled: false,
            read_aloud_provider_id: None,
            read_aloud_model: String::new(),
            read_aloud_voice: String::new(),
            read_aloud_format: SpeechOutputFormat::Mp3,
            max_text_characters: default_max_speech_chars(),
        }
    }
}

/// The stored form: a fresh row holds `{}`, meaning all defaults; anything else must decode.
#[cfg(feature = "sqlx")]
impl TryFrom<sqlx::types::Json<Value>> for SpeechSettings {
    type Error = serde_json::Error;

    fn try_from(sqlx::types::Json(stored): sqlx::types::Json<Value>) -> Result<Self, Self::Error> {
        if stored.as_object().is_some_and(serde_json::Map::is_empty) {
            return Ok(Self::default());
        }
        serde_json::from_value(stored)
    }
}

/// Site-wide administrator application settings (`app_settings`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "sqlx", derive(sqlx::FromRow))]
pub struct AppSettings {
    pub system_prompt: String,
    pub max_tool_rounds: i32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub compaction_model_id: Option<ModelId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub memory_model_id: Option<ModelId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub embedding_model_id: Option<ModelId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title_model_id: Option<ModelId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image_model_id: Option<ModelId>,
    pub debug_mode: bool,
    pub embedding_revision: i64,
    #[cfg_attr(feature = "sqlx", sqlx(try_from = "sqlx::types::Json<Value>"))]
    pub speech_settings: SpeechSettings,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bot_model_id: Option<ModelId>,
    pub bot_effort: String,
    pub bot_process_visible: bool,
    pub client_releases: Value,
}

impl Default for AppSettings {
    fn default() -> Self {
        Self {
            system_prompt: String::new(),
            max_tool_rounds: 48,
            compaction_model_id: None,
            memory_model_id: None,
            embedding_model_id: None,
            title_model_id: None,
            image_model_id: None,
            debug_mode: false,
            embedding_revision: 1,
            speech_settings: SpeechSettings::default(),
            bot_model_id: None,
            bot_effort: String::new(),
            bot_process_visible: false,
            client_releases: Value::Object(serde_json::Map::new()),
        }
    }
}

/// Project summary.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "sqlx", derive(sqlx::FromRow))]
pub struct ProjectDto {
    pub id: ProjectId,
    pub name: String,
    pub instructions: String,
    pub workspace_path: String,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thread_count: Option<i64>,
}
