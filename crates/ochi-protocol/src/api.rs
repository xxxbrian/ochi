//! Clean `/api/v1` REST request and response DTOs.

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::domain::{
    AdmissionKind, AppSettings, ArtifactDto, AssistantDto, ComputerPermissionAnswer, DictationMode,
    MemoryKind, MemoryScope, MemorySource, MessageRole, ModelKind, ProviderProtocol,
    ReasoningControlKind, RoutineDeliveryMode, RoutineSchedule, RunDecision, RunItem, RunOrigin,
    RunPhase, RunStatus, ThreadKind, TitleSource, TokenUsage, UserDto, UserPreferences, WaitKind,
    WaitingPrompt,
};
use crate::i18n::{ErrorCode, LanguagePreference};
use crate::ids::{
    ArtifactId, AssistantId, CheckpointId, InstructionId, MemoryId, MessageId, ModelId, PluginId,
    ProjectId, ProviderId, RoutineId, RunId, ThreadId,
};

// ── Pagination Envelope ───────────────────────────────────────────────────────

/// Cursor-paginated list response used consistently across `/api/v1`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CursorPage<T> {
    pub items: Vec<T>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_cursor: Option<String>,
}

// ── Auth & Session Bootstrap ──────────────────────────────────────────────────

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LoginRequest {
    pub username: String,
    pub password: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LoginResponse {
    pub token: String,
    pub expires_at: DateTime<Utc>,
    pub user: UserDto,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MeResponse {
    pub user: UserDto,
    pub preferences: UserPreferences,
    pub main_assistant_id: AssistantId,
    pub bot_process_visible: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct UpdatePreferencesRequest {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub memory_enabled: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub computer_default: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preferred_model_id: Option<Option<ModelId>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub language: Option<LanguagePreference>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dictation_mode: Option<DictationMode>,
}

// ── Threads, Messages & Runs ──────────────────────────────────────────────────

/// Conversation thread metadata (`direct`, `bot_direct`, or `bot_group`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "sqlx", derive(sqlx::FromRow))]
pub struct ThreadDto {
    pub id: ThreadId,
    pub kind: ThreadKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub assistant_id: Option<AssistantId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<ProjectId>,
    pub title: String,
    pub title_source: TitleSource,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_id: Option<ModelId>,
    pub effort: String,
    pub workspace_path: String,
    pub computer_enabled: bool,
    pub memory_enabled: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pinned_at: Option<DateTime<Utc>>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub latest_run_status: Option<RunStatus>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_run_id: Option<RunId>,
    pub queued_count: i64,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub member_assistant_ids: Vec<AssistantId>,
}

/// A thread list row with optional context for history and search results.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "sqlx", derive(sqlx::FromRow))]
pub struct ThreadListItemDto {
    #[serde(flatten)]
    #[cfg_attr(feature = "sqlx", sqlx(flatten))]
    pub thread: ThreadDto,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub excerpt: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_name: Option<String>,
}

/// Visible message and unfinished-run activity for a Bot sidebar row.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "sqlx", derive(sqlx::FromRow))]
pub struct BotListActivityDto {
    pub last_activity_at: DateTime<Utc>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_message_preview: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_message_role: Option<MessageRole>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub excerpt_bot_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run_status: Option<RunStatus>,
    pub waiting: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub waiting_kind: Option<WaitKind>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "sqlx", derive(sqlx::FromRow))]
pub struct BotListItemDto {
    #[serde(flatten)]
    #[cfg_attr(feature = "sqlx", sqlx(flatten))]
    pub assistant: AssistantDto,
    #[serde(flatten)]
    #[cfg_attr(feature = "sqlx", sqlx(flatten))]
    pub activity: BotListActivityDto,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "sqlx", derive(sqlx::FromRow))]
pub struct BotGroupListItemDto {
    #[serde(flatten)]
    #[cfg_attr(feature = "sqlx", sqlx(flatten))]
    pub thread: ThreadDto,
    pub name: String,
    #[serde(flatten)]
    #[cfg_attr(feature = "sqlx", sqlx(flatten))]
    pub activity: BotListActivityDto,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct CreateThreadRequest {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<ProjectId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_id: Option<ModelId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub computer_enabled: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub memory_enabled: Option<bool>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct PatchThreadRequest {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_id: Option<Option<ModelId>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub computer_enabled: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remember_computer_default: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub memory_enabled: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pinned: Option<bool>,
}

/// Lightweight run identity used in `GET /api/v1/threads/{id}/head`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "sqlx", derive(sqlx::FromRow))]
pub struct RunHeadDto {
    pub run_id: RunId,
    pub seq: i64,
    pub status: RunStatus,
    pub updated_at: DateTime<Utc>,
}

/// Lightweight Bot run head (includes active wait prompts and settled decisions).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "sqlx", derive(sqlx::FromRow))]
pub struct BotRunHeadDto {
    pub run_id: RunId,
    pub seq: i64,
    pub status: RunStatus,
    pub updated_at: DateTime<Utc>,
    #[cfg_attr(feature = "sqlx", sqlx(flatten))]
    pub origin: RunOrigin,
    pub background: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "sqlx", sqlx(json(nullable)))]
    pub waiting_prompt: Option<WaitingPrompt>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[cfg_attr(feature = "sqlx", sqlx(json))]
    pub decisions: Vec<RunDecision>,
}

/// Lightweight thread head for periodic reconciliation without cloning process bodies.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ThreadHeadDto {
    pub thread: ThreadDto,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub latest_run: Option<RunHeadDto>,
    pub history_revision: String,
    pub queue_revision: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub bot_runs: Vec<BotRunHeadDto>,
}

/// Visible message projection stored in `messages`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "sqlx", derive(sqlx::FromRow))]
pub struct MessageDto {
    pub id: MessageId,
    pub thread_id: ThreadId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run_id: Option<RunId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sender_assistant_id: Option<AssistantId>,
    pub role: MessageRole,
    pub content: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_id: Option<ModelId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[cfg_attr(feature = "sqlx", sqlx(json))]
    pub attachments: Vec<ArtifactDto>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "sqlx", sqlx(skip))]
    pub origin: Option<RunOrigin>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run_status: Option<RunStatus>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "sqlx", sqlx(skip))]
    pub run_duration_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run_error_code: Option<ErrorCode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run_error_message: Option<String>,
    #[cfg_attr(feature = "sqlx", sqlx(skip))]
    pub step_count: u32,
    #[cfg_attr(feature = "sqlx", sqlx(skip))]
    pub has_reasoning: bool,
    #[cfg_attr(feature = "sqlx", sqlx(skip))]
    pub has_process: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bot_suggestion: Option<AssistantId>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[cfg_attr(feature = "sqlx", sqlx(json))]
    pub decisions: Vec<RunDecision>,
    pub created_at: DateTime<Utc>,
}

/// Full live or persisted snapshot of an execution run.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "sqlx", derive(sqlx::FromRow))]
pub struct RunSnapshotDto {
    pub run_id: RunId,
    pub thread_id: ThreadId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub assistant_id: Option<AssistantId>,
    #[cfg_attr(feature = "sqlx", sqlx(flatten))]
    pub phase: RunPhase,
    pub seq: i64,
    #[cfg_attr(feature = "sqlx", sqlx(flatten))]
    pub origin: RunOrigin,
    pub background: bool,
    pub holds_thread: bool,
    #[cfg_attr(feature = "sqlx", sqlx(json))]
    pub items: Vec<RunItem>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_id: Option<ModelId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    #[serde(default)]
    #[cfg_attr(feature = "sqlx", sqlx(json))]
    pub usage: TokenUsage,
    pub computer_granted: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[cfg_attr(feature = "sqlx", sqlx(json))]
    pub artifacts: Vec<ArtifactDto>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[cfg_attr(feature = "sqlx", sqlx(json))]
    pub decisions: Vec<RunDecision>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

/// Request payload to enqueue a new user turn in a thread (`POST /api/v1/threads/{id}/runs`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CreateRunRequest {
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_id: Option<ModelId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub budget_tokens: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning_enabled: Option<bool>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub attachment_ids: Vec<ArtifactId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub edit_message_id: Option<MessageId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retry_run_id: Option<RunId>,
    #[serde(default)]
    pub stop_current: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timezone: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub handoff_source_thread_id: Option<ThreadId>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub handoff_source_message_ids: Vec<MessageId>,
}

/// Pending input as shown by a conversation's queue controls.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "sqlx", derive(sqlx::FromRow))]
pub struct QueuedRunItemDto {
    pub run_id: RunId,
    pub thread_id: ThreadId,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_id: Option<ModelId>,
    pub effort: String,
    #[cfg_attr(feature = "sqlx", sqlx(json))]
    pub attachment_ids: Vec<ArtifactId>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[cfg_attr(feature = "sqlx", sqlx(json))]
    pub attachments: Vec<ArtifactDto>,
    pub created_at: DateTime<Utc>,
}

/// Answer submitted for a waiting run checkpoint (`POST /api/v1/runs/{id}/respond`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum RespondToRunRequest {
    Question {
        checkpoint_id: CheckpointId,
        answer: String,
    },
    ComputerPermission {
        checkpoint_id: CheckpointId,
        choice: ComputerPermissionAnswer,
    },
    Approval {
        checkpoint_id: CheckpointId,
        approved: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        note: Option<String>,
    },
    UncertainAck {
        checkpoint_id: CheckpointId,
        continue_run: bool,
    },
}

/// Mid-run steering instruction (`POST /api/v1/runs/{id}/instructions`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CreateInstructionRequest {
    pub client_key: String,
    pub content: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "sqlx", derive(sqlx::FromRow))]
pub struct RunInstructionDto {
    pub id: InstructionId,
    pub run_id: RunId,
    pub client_key: String,
    pub content: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub canonical_seq: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub queued_run_id: Option<RunId>,
    pub created_at: DateTime<Utc>,
}

// ── Bots, Routines & Memories ─────────────────────────────────────────────────

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SaveBotRequest {
    pub name: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub instructions: String,
    #[serde(default)]
    pub avatar: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected_version: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CreateBotGroupRequest {
    pub name: String,
    pub member_assistant_ids: Vec<AssistantId>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "sqlx", derive(sqlx::FromRow))]
pub struct RoutineDto {
    pub id: RoutineId,
    pub assistant_id: AssistantId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thread_id: Option<ThreadId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<ProjectId>,
    pub name: String,
    pub prompt: String,
    #[cfg_attr(feature = "sqlx", sqlx(json))]
    pub schedule: RoutineSchedule,
    pub delivery_mode: RoutineDeliveryMode,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_id: Option<ModelId>,
    pub effort: String,
    pub enabled: bool,
    pub next_run_at: DateTime<Utc>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_run_at: Option<DateTime<Utc>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_run_id: Option<RunId>,
    #[serde(default)]
    pub execution_count: i64,
    pub version: i64,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "sqlx", derive(sqlx::FromRow))]
pub struct MemoryDto {
    pub id: MemoryId,
    pub scope: MemoryScope,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<ProjectId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub assistant_id: Option<AssistantId>,
    pub content: String,
    pub admission: AdmissionKind,
    pub kind: MemoryKind,
    pub source: MemorySource,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_thread_id: Option<ThreadId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_run_id: Option<RunId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_excerpt: Option<String>,
    pub has_embedding: bool,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

// ── Providers, Models, Plugins & Admin Settings ───────────────────────────────

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "sqlx", derive(sqlx::FromRow))]
pub struct ProviderDto {
    pub id: ProviderId,
    pub name: String,
    pub protocol: ProviderProtocol,
    pub base_url: String,
    pub enabled: bool,
    pub has_api_key: bool,
    pub timeout_seconds: i32,
    pub discover_models: bool,
    pub allow_no_key: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_synced_at: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "sqlx", derive(sqlx::FromRow))]
pub struct ModelDto {
    pub id: ModelId,
    pub provider_id: ProviderId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "sqlx", sqlx(skip))]
    pub provider_icon: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "sqlx", sqlx(skip))]
    pub icon: Option<String>,
    pub name: String,
    pub remote_model: String,
    pub kind: ModelKind,
    pub enabled: bool,
    pub available: bool,
    pub is_default: bool,
    pub sort_order: i32,
    #[cfg_attr(feature = "sqlx", sqlx(skip))]
    pub context_window: i32,
    pub max_output_tokens: i32,
    pub supports_tools: bool,
    pub supports_vision: bool,
    pub supports_image_generation: bool,
    pub reasoning_kind: ReasoningControlKind,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[cfg_attr(feature = "sqlx", sqlx(json))]
    pub efforts: Vec<String>,
    pub default_effort: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "sqlx", sqlx(skip))]
    pub reasoning_budget_min: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "sqlx", sqlx(skip))]
    pub reasoning_budget_max: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "sqlx", sqlx(skip))]
    pub reasoning_budget_default: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PluginDto {
    pub id: PluginId,
    pub name: String,
    pub description: String,
    pub enabled: bool,
    pub default_enabled: bool,
    pub effective_enabled: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub skill_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub mcp_ids: Vec<String>,
}

/// Site-wide settings update payload for administrators (`PATCH /api/v1/admin/settings`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UpdateAppSettingsRequest {
    pub settings: AppSettings,
}

/// Generic envelope for tool schema/metadata queries if returned by API.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorkspaceStatusDto {
    pub available: bool,
    pub control_enabled: bool,
    pub view_only: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner_thread_id: Option<ThreadId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner_run_id: Option<RunId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub metadata: Option<Value>,
}
