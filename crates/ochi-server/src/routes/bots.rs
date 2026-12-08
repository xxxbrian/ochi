//! Named Bots, their private memory and access grants, and multi-Bot groups
//! (`/api/v1/bots/*` and `/api/v1/bot-groups/*`).
//!
//! Thin REST layer: validation of wire shapes only; ownership, versioning and
//! scheduling rules stay inside `OchiEngine` / `Store`. Bot routines are mounted by
//! [`crate::routes::routines`].

use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::routing::{delete, get, post, put};
use axum::{Json, Router};
use ochi_protocol::api::{
    BotGroupListItemDto, BotListItemDto, CreateBotGroupRequest, CreateRunRequest, CursorPage,
    MemoryDto, MessageDto, PatchThreadRequest, RunSnapshotDto, SaveBotRequest, ThreadDto,
};
use ochi_protocol::bots::BotAvatarChoice;
use ochi_protocol::domain::{AssistantDto, AssistantKind, MemoryScope, ThreadKind};
use ochi_protocol::i18n::ErrorCode;
use ochi_protocol::ids::{ArtifactId, AssistantId, MemoryId, PluginId, ProjectId, ThreadId};
use ochi_store::assistants::AssistantRecord;
use ochi_store::memories::MemoryFilter;
use serde::{Deserialize, Serialize};

use crate::error::{ApiError, ApiResult};
use crate::extractors::{ApiJson, AuthUser};
use crate::routes::threads::delete_with_active_run;
use crate::routes::util::non_empty;
use crate::state::AppState;

const BOT_NAME_MAX_CHARS: usize = 80;
const BOT_DESCRIPTION_MAX_CHARS: usize = 1000;
const BOT_INSTRUCTIONS_MAX_BYTES: usize = 32_000;
const BOT_MEMORY_LIST_LIMIT: i64 = 200;

/// Mounts `/api/v1/bots/*` (excluding routines) and `/api/v1/bot-groups/*`.
pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/v1/bots", get(list_bots).post(create_bot))
        .route("/api/v1/bots/{id}", get(get_bot).patch(patch_bot))
        .route("/api/v1/bots/{id}/archive", post(archive_bot))
        .route("/api/v1/bots/{id}/unarchive", post(unarchive_bot))
        .route("/api/v1/bots/{id}/memory", get(list_bot_memory))
        .route(
            "/api/v1/bots/{id}/memory/{memory_id}",
            delete(delete_bot_memory),
        )
        .route("/api/v1/bots/{id}/access", get(bot_access))
        .route("/api/v1/bots/{id}/plugins/{plugin_id}", put(set_bot_plugin))
        .route(
            "/api/v1/bots/{id}/projects/{project_id}/files/{artifact_id}",
            put(set_bot_project_file),
        )
        .route("/api/v1/bot-groups", get(list_groups).post(create_group))
        .route(
            "/api/v1/bot-groups/{id}",
            get(get_group).patch(patch_group).delete(delete_group),
        )
        .route(
            "/api/v1/bot-groups/{id}/messages",
            get(list_group_messages).post(post_group_message),
        )
}

/// Loads one named Bot owned by the caller; the implicit `main` assistant is not a Bot.
pub(crate) async fn load_bot(
    state: &AppState,
    auth: &AuthUser,
    bot_id: AssistantId,
) -> ApiResult<AssistantRecord> {
    let record = state.store.get_assistant(auth.user.id, bot_id).await?;
    if record.assistant.kind != AssistantKind::Bot {
        return Err(ApiError::new(ErrorCode::NotFound));
    }
    Ok(record)
}

fn validate_bot_fields(req: &SaveBotRequest, _auth: &AuthUser) -> ApiResult<()> {
    let name = req.name.trim();
    let invalid = name.is_empty()
        || name.chars().count() > BOT_NAME_MAX_CHARS
        || req.description.chars().count() > BOT_DESCRIPTION_MAX_CHARS
        || req.instructions.len() > BOT_INSTRUCTIONS_MAX_BYTES
        || (!req.avatar.is_empty() && BotAvatarChoice::parse(&req.avatar).is_none());
    if invalid {
        return Err(ApiError::new(ErrorCode::InvalidBot));
    }
    Ok(())
}

// ── Bot directory ─────────────────────────────────────────────────────────────

#[derive(Deserialize)]
struct ListBotsQuery {
    #[serde(default)]
    include_archived: Option<String>,
    #[serde(default)]
    archived: Option<String>,
}

fn truthy(raw: Option<&str>) -> bool {
    non_empty(raw).is_some_and(|value| value == "1" || value.eq_ignore_ascii_case("true"))
}

async fn list_bots(
    State(state): State<AppState>,
    auth: AuthUser,
    Query(query): Query<ListBotsQuery>,
) -> ApiResult<Json<CursorPage<BotListItemDto>>> {
    let include_archived =
        truthy(query.include_archived.as_deref()) || truthy(query.archived.as_deref());
    let items = state
        .store
        .list_bot_summaries(auth.user.id, include_archived)
        .await?;
    Ok(Json(CursorPage {
        items,
        next_cursor: None,
    }))
}

async fn create_bot(
    State(state): State<AppState>,
    auth: AuthUser,
    ApiJson(mut req): ApiJson<SaveBotRequest>,
) -> ApiResult<(StatusCode, Json<AssistantDto>)> {
    req.name = req.name.trim().to_owned();
    req.expected_version = None;
    validate_bot_fields(&req, &auth)?;
    let bot = state.engine.save_bot(auth.user.id, None, &req).await?;
    Ok((StatusCode::CREATED, Json(bot)))
}

async fn get_bot(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(bot_id): Path<AssistantId>,
) -> ApiResult<Json<AssistantDto>> {
    Ok(Json(load_bot(&state, &auth, bot_id).await?.assistant))
}

#[derive(Deserialize)]
struct PatchBotRequest {
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    description: Option<String>,
    #[serde(default)]
    instructions: Option<String>,
    #[serde(default)]
    avatar: Option<String>,
    #[serde(default)]
    expected_version: Option<i64>,
    #[serde(default)]
    archived: Option<bool>,
}

async fn patch_bot(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(bot_id): Path<AssistantId>,
    ApiJson(patch): ApiJson<PatchBotRequest>,
) -> ApiResult<Json<AssistantDto>> {
    let mut current = load_bot(&state, &auth, bot_id).await?.assistant;
    if let Some(expected) = patch.expected_version
        && expected != current.version
    {
        return Err(ApiError::new(ErrorCode::BotChanged));
    }

    // Unarchive first if caller asked to restore alongside profile updates.
    if patch.archived == Some(false) && current.archived_at.is_some() {
        current = set_archived(&state, &auth, bot_id, false).await?;
    }

    let profile_changed = patch
        .name
        .as_deref()
        .is_some_and(|n| n.trim() != current.name)
        || patch
            .description
            .as_deref()
            .is_some_and(|d| d != current.description)
        || patch
            .instructions
            .as_deref()
            .is_some_and(|i| i != current.instructions.as_deref().unwrap_or(""))
        || patch
            .avatar
            .as_deref()
            .is_some_and(|a| a != current.avatar.as_deref().unwrap_or(""));

    if profile_changed || patch.archived.is_none() {
        let req = SaveBotRequest {
            name: patch
                .name
                .map_or(current.name.clone(), |name| name.trim().to_owned()),
            description: patch
                .description
                .unwrap_or_else(|| current.description.clone()),
            instructions: patch
                .instructions
                .unwrap_or_else(|| current.instructions.clone().unwrap_or_default()),
            avatar: patch
                .avatar
                .unwrap_or_else(|| current.avatar.clone().unwrap_or_default()),
            expected_version: Some(current.version),
        };
        validate_bot_fields(&req, &auth)?;
        current = state
            .engine
            .save_bot(auth.user.id, Some(bot_id), &req)
            .await?;
    }

    if patch.archived == Some(true) && current.archived_at.is_none() {
        current = set_archived(&state, &auth, bot_id, true).await?;
    }

    Ok(Json(current))
}

async fn archive_bot(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(bot_id): Path<AssistantId>,
) -> ApiResult<Json<AssistantDto>> {
    set_archived(&state, &auth, bot_id, true).await.map(Json)
}

async fn unarchive_bot(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(bot_id): Path<AssistantId>,
) -> ApiResult<Json<AssistantDto>> {
    set_archived(&state, &auth, bot_id, false).await.map(Json)
}

/// Archives or restores a Bot. Archived Bots stop receiving routines, deliveries and
/// group membership; their Computer, memory and conversation stay intact. Idempotent.
async fn set_archived(
    state: &AppState,
    auth: &AuthUser,
    bot_id: AssistantId,
    archive: bool,
) -> ApiResult<AssistantDto> {
    let _guard = state.engine.accounts().begin(auth.user.id)?;
    let current = load_bot(state, auth, bot_id).await?.assistant;
    if current.archived_at.is_some() == archive {
        return Ok(current);
    }

    state
        .store
        .set_bot_archived(auth.user.id, bot_id, archive)
        .await?;
    Ok(load_bot(state, auth, bot_id).await?.assistant)
}

// ── Private Bot memory ────────────────────────────────────────────────────────

async fn list_bot_memory(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(bot_id): Path<AssistantId>,
) -> ApiResult<Json<CursorPage<MemoryDto>>> {
    load_bot(&state, &auth, bot_id).await?;
    let items = state
        .store
        .list_memories(
            auth.user.id,
            &MemoryFilter {
                scope: Some(MemoryScope::Assistant),
                assistant_id: Some(bot_id),
                limit: BOT_MEMORY_LIST_LIMIT,
                ..MemoryFilter::default()
            },
        )
        .await?;
    Ok(Json(CursorPage {
        items,
        next_cursor: None,
    }))
}

async fn delete_bot_memory(
    State(state): State<AppState>,
    auth: AuthUser,
    Path((bot_id, memory_id)): Path<(AssistantId, MemoryId)>,
) -> ApiResult<StatusCode> {
    load_bot(&state, &auth, bot_id).await?;
    let memory = state.store.get_memory(auth.user.id, memory_id).await?;
    if memory.scope != MemoryScope::Assistant || memory.assistant_id != Some(bot_id) {
        return Err(ApiError::new(ErrorCode::InvalidBotMemory));
    }
    state.store.delete_memory(auth.user.id, memory_id).await?;
    Ok(StatusCode::NO_CONTENT)
}

// ── Access grants ─────────────────────────────────────────────────────────────

#[derive(Serialize)]
struct ProjectFileGrantDto {
    project_id: ProjectId,
    artifact_id: ArtifactId,
    name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    version: Option<i32>,
}

#[derive(Serialize)]
struct BotAccessDto {
    plugins: Vec<PluginId>,
    files: Vec<ProjectFileGrantDto>,
}

async fn read_access(
    state: &AppState,
    auth: &AuthUser,
    bot_id: AssistantId,
) -> ApiResult<BotAccessDto> {
    let plugins = state.store.list_bot_plugins(auth.user.id, bot_id).await?;
    let files = state
        .store
        .list_bot_project_files(auth.user.id, bot_id)
        .await?
        .into_iter()
        .map(|file| ProjectFileGrantDto {
            project_id: file.project_id,
            artifact_id: file.artifact_id,
            name: file.name,
            version: None,
        })
        .collect();
    Ok(BotAccessDto { plugins, files })
}

async fn bot_access(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(bot_id): Path<AssistantId>,
) -> ApiResult<Json<BotAccessDto>> {
    load_bot(&state, &auth, bot_id).await?;
    Ok(Json(read_access(&state, &auth, bot_id).await?))
}

#[derive(Deserialize)]
struct EnabledRequest {
    enabled: bool,
}

async fn set_bot_plugin(
    State(state): State<AppState>,
    auth: AuthUser,
    Path((bot_id, plugin_id)): Path<(AssistantId, PluginId)>,
    ApiJson(req): ApiJson<EnabledRequest>,
) -> ApiResult<Json<BotAccessDto>> {
    let _guard = state.engine.accounts().begin(auth.user.id)?;
    load_bot(&state, &auth, bot_id).await?;
    state
        .store
        .set_bot_plugin(auth.user.id, bot_id, &plugin_id, req.enabled)
        .await?;
    Ok(Json(read_access(&state, &auth, bot_id).await?))
}

async fn set_bot_project_file(
    State(state): State<AppState>,
    auth: AuthUser,
    Path((bot_id, project_id, artifact_id)): Path<(AssistantId, ProjectId, ArtifactId)>,
    ApiJson(req): ApiJson<EnabledRequest>,
) -> ApiResult<Json<BotAccessDto>> {
    let _guard = state.engine.accounts().begin(auth.user.id)?;
    load_bot(&state, &auth, bot_id).await?;
    if req.enabled {
        state
            .store
            .grant_project_file_to_bot(auth.user.id, bot_id, project_id, artifact_id)
            .await
    } else {
        state
            .store
            .revoke_project_file_from_bot(auth.user.id, bot_id, project_id, artifact_id)
            .await
    }?;
    Ok(Json(read_access(&state, &auth, bot_id).await?))
}

// ── Bot groups ────────────────────────────────────────────────────────────────

const GROUP_LIST_LIMIT: i64 = 200;

#[derive(Serialize)]
struct BotGroupDto {
    #[serde(flatten)]
    thread: ThreadDto,
    name: String,
}

impl From<ThreadDto> for BotGroupDto {
    fn from(thread: ThreadDto) -> Self {
        let name = thread.title.clone();
        Self { thread, name }
    }
}

async fn load_group(state: &AppState, auth: &AuthUser, group_id: ThreadId) -> ApiResult<ThreadDto> {
    let thread = state.store.get_thread(auth.user.id, group_id).await?;
    if thread.kind != ThreadKind::BotGroup {
        return Err(ApiError::new(ErrorCode::NotFound));
    }
    Ok(thread)
}

async fn list_groups(
    State(state): State<AppState>,
    auth: AuthUser,
) -> ApiResult<Json<CursorPage<BotGroupListItemDto>>> {
    let items = state
        .store
        .list_bot_group_summaries(auth.user.id, GROUP_LIST_LIMIT)
        .await?;
    Ok(Json(CursorPage {
        items,
        next_cursor: None,
    }))
}

async fn get_group(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(group_id): Path<ThreadId>,
) -> ApiResult<Json<BotGroupDto>> {
    Ok(Json(BotGroupDto::from(
        load_group(&state, &auth, group_id).await?,
    )))
}

async fn create_group(
    State(state): State<AppState>,
    auth: AuthUser,
    ApiJson(req): ApiJson<CreateBotGroupRequest>,
) -> ApiResult<(StatusCode, Json<BotGroupDto>)> {
    let thread = state.engine.create_bot_group(auth.user.id, &req).await?;
    Ok((StatusCode::CREATED, Json(BotGroupDto::from(thread))))
}

#[derive(Deserialize)]
struct PatchGroupRequest {
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    member_assistant_ids: Option<Vec<AssistantId>>,
    #[serde(default)]
    expected_version: Option<i64>,
}

async fn patch_group(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(group_id): Path<ThreadId>,
    ApiJson(req): ApiJson<PatchGroupRequest>,
) -> ApiResult<Json<BotGroupDto>> {
    let _guard = state.engine.accounts().begin(auth.user.id)?;
    load_group(&state, &auth, group_id).await?;

    let new_name = req.name.as_deref().map(str::trim);
    if new_name.is_some_and(str::is_empty) {
        return Err(ApiError::new(ErrorCode::InvalidBotGroup));
    }

    if let Some(members) = &req.member_assistant_ids {
        let version = match req.expected_version {
            Some(version) => version,
            None => {
                state
                    .store
                    .bot_group_version(auth.user.id, group_id)
                    .await?
            }
        };
        state
            .store
            .replace_bot_group_members(auth.user.id, group_id, version, members)
            .await?;
    }

    if let Some(name) = new_name {
        state
            .store
            .patch_thread(
                auth.user.id,
                group_id,
                &PatchThreadRequest {
                    title: Some(name.to_owned()),
                    ..PatchThreadRequest::default()
                },
            )
            .await?;
    }

    Ok(Json(BotGroupDto::from(
        load_group(&state, &auth, group_id).await?,
    )))
}

async fn delete_group(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(group_id): Path<ThreadId>,
) -> ApiResult<StatusCode> {
    let _guard = state.engine.accounts().begin(auth.user.id)?;
    load_group(&state, &auth, group_id).await?;

    delete_with_active_run(&state, auth.user.id, group_id, Some(ThreadKind::BotGroup)).await?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
struct GroupMessagesQuery {
    #[serde(default)]
    limit: Option<i64>,
}

async fn list_group_messages(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(group_id): Path<ThreadId>,
    Query(query): Query<GroupMessagesQuery>,
) -> ApiResult<Json<CursorPage<MessageDto>>> {
    load_group(&state, &auth, group_id).await?;
    let limit = query.limit.unwrap_or(200).clamp(1, 500);
    let items = state.store.list_messages(group_id, limit).await?;
    Ok(Json(CursorPage {
        items,
        next_cursor: None,
    }))
}

#[derive(Deserialize)]
struct GroupTurnQuery {
    #[serde(default)]
    reply_to_assistant_id: Option<AssistantId>,
}

#[derive(Serialize)]
struct GroupTurnResponse {
    runs: Vec<RunSnapshotDto>,
    #[serde(skip_serializing_if = "Option::is_none")]
    run: Option<RunSnapshotDto>,
}

async fn post_group_message(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(group_id): Path<ThreadId>,
    Query(query): Query<GroupTurnQuery>,
    ApiJson(req): ApiJson<CreateRunRequest>,
) -> ApiResult<(StatusCode, Json<GroupTurnResponse>)> {
    load_group(&state, &auth, group_id).await?;
    let runs = state
        .engine
        .submit_turn(auth.user.id, group_id, &req, query.reply_to_assistant_id)
        .await?;
    let first = runs.first().cloned();
    Ok((
        StatusCode::ACCEPTED,
        Json(GroupTurnResponse { runs, run: first }),
    ))
}
