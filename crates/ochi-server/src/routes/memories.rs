//! Account memories, memory background jobs, verified (learned) skills and the
//! workspace reset action (`/api/v1/memories/*`, `/api/v1/verified-skills/*`,
//! `/api/v1/skills/learned/*`, `/api/v1/account/workspace/reset`).

use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::routing::{delete, get, post};
use axum::{Json, Router};
use chrono::{DateTime, Utc};
use ochi_protocol::api::{CursorPage, MemoryDto};
use ochi_protocol::domain::{
    AdmissionKind, BackgroundJobKind, BackgroundJobStatus, MemoryKind, MemoryScope, MemorySource,
};
use ochi_protocol::ids::{AssistantId, JobId, MemoryId, ProjectId, SkillId};
use ochi_store::memories::{MemoryFilter, SaveMemoryInput};
use serde::{Deserialize, Serialize};

use crate::error::ApiResult;
use crate::extractors::{ApiJson, AuthUser};
use crate::routes::util::non_empty;
use crate::state::AppState;

const MEMORY_LIST_DEFAULT_LIMIT: i64 = 200;
const MEMORY_JOB_LIST_LIMIT: i64 = 20;
const SKILL_LIST_LIMIT: i64 = 200;

/// Mounts memory, learned-skill and workspace-reset routes.
pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/v1/memories", get(list_memories).post(create_memory))
        .route("/api/v1/memories/jobs", get(list_memory_jobs))
        .route(
            "/api/v1/memories/{id}",
            axum::routing::patch(patch_memory).delete(delete_memory),
        )
        .route("/api/v1/memories/{id}/restore", post(restore_memory))
        .route("/api/v1/verified-skills", get(list_skills))
        .route("/api/v1/verified-skills/{id}", delete(delete_skill))
        .route("/api/v1/skills/learned", get(list_skills))
        .route("/api/v1/skills/learned/{id}", delete(delete_skill))
        .route("/api/v1/account/workspace/reset", post(reset_workspace))
}

// ── Memories ──────────────────────────────────────────────────────────────────

#[derive(Deserialize)]
struct ListMemoriesQuery {
    #[serde(default)]
    scope: Option<MemoryScope>,
    #[serde(default)]
    project_id: Option<ProjectId>,
    #[serde(default)]
    assistant_id: Option<AssistantId>,
    #[serde(default)]
    kind: Option<MemoryKind>,
    #[serde(default)]
    q: Option<String>,
    #[serde(default)]
    limit: Option<i64>,
}

async fn list_memories(
    State(state): State<AppState>,
    auth: AuthUser,
    Query(query): Query<ListMemoriesQuery>,
) -> ApiResult<Json<CursorPage<MemoryDto>>> {
    let items = state
        .store
        .list_memories(
            auth.user.id,
            &MemoryFilter {
                scope: query.scope,
                project_id: query.project_id,
                assistant_id: query.assistant_id,
                kind: query.kind,
                query: non_empty(query.q.as_deref()),
                limit: query.limit.unwrap_or(MEMORY_LIST_DEFAULT_LIMIT),
            },
        )
        .await?;
    Ok(Json(CursorPage {
        items,
        next_cursor: None,
    }))
}

#[derive(Deserialize)]
struct CreateMemoryRequest {
    content: String,
    #[serde(default)]
    scope: Option<MemoryScope>,
    #[serde(default)]
    project_id: Option<ProjectId>,
    #[serde(default)]
    assistant_id: Option<AssistantId>,
    #[serde(default)]
    admission: Option<AdmissionKind>,
    #[serde(default)]
    kind: Option<MemoryKind>,
}

async fn create_memory(
    State(state): State<AppState>,
    auth: AuthUser,
    ApiJson(req): ApiJson<CreateMemoryRequest>,
) -> ApiResult<(StatusCode, Json<MemoryDto>)> {
    let _guard = state.engine.accounts().begin(auth.user.id)?;
    let scope = req.scope.unwrap_or(MemoryScope::Account);
    let memory = state
        .store
        .save_memory(
            auth.user.id,
            SaveMemoryInput {
                scope,
                project_id: (scope == MemoryScope::Project)
                    .then_some(req.project_id)
                    .flatten(),
                assistant_id: (scope == MemoryScope::Assistant)
                    .then_some(req.assistant_id)
                    .flatten(),
                content: &req.content,
                admission: req.admission.unwrap_or(AdmissionKind::Curated),
                kind: req.kind.unwrap_or(MemoryKind::Fact),
                source: MemorySource::User,
                source_thread_id: None,
                source_run_id: None,
                source_excerpt: "",
                observed_at: None,
                expires_at: None,
            },
        )
        .await?;
    Ok((StatusCode::CREATED, Json(memory)))
}

#[derive(Deserialize)]
struct PatchMemoryRequest {
    content: String,
    /// Optimistic guard: the `updated_at` the client last saw.
    #[serde(default)]
    expected_updated_at: Option<DateTime<Utc>>,
    #[serde(default)]
    admission: Option<AdmissionKind>,
}

async fn patch_memory(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(memory_id): Path<MemoryId>,
    ApiJson(req): ApiJson<PatchMemoryRequest>,
) -> ApiResult<Json<MemoryDto>> {
    let _guard = state.engine.accounts().begin(auth.user.id)?;
    let memory = state
        .store
        .update_memory(
            auth.user.id,
            memory_id,
            &req.content,
            req.admission.unwrap_or(AdmissionKind::Curated),
            req.expected_updated_at,
        )
        .await?;
    Ok(Json(memory))
}

async fn delete_memory(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(memory_id): Path<MemoryId>,
) -> ApiResult<StatusCode> {
    state.store.delete_memory(auth.user.id, memory_id).await?;
    Ok(StatusCode::NO_CONTENT)
}

/// Restores a soft-deleted memory within the store's six-second undo window.
async fn restore_memory(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(memory_id): Path<MemoryId>,
) -> ApiResult<Json<MemoryDto>> {
    let memory = state.store.restore_memory(auth.user.id, memory_id).await?;
    Ok(Json(memory))
}

// ── Memory background jobs ────────────────────────────────────────────────────

#[derive(Serialize)]
struct MemoryJobDto {
    id: JobId,
    kind: BackgroundJobKind,
    status: BackgroundJobStatus,
    attempts: i32,
    updated_at: DateTime<Utc>,
}

async fn list_memory_jobs(
    State(state): State<AppState>,
    auth: AuthUser,
) -> ApiResult<Json<CursorPage<MemoryJobDto>>> {
    let jobs = state
        .store
        .list_background_jobs(auth.user.id, MEMORY_JOB_LIST_LIMIT)
        .await?;
    Ok(Json(CursorPage {
        items: jobs
            .into_iter()
            .map(|job| MemoryJobDto {
                id: job.id,
                kind: job.kind,
                status: job.status,
                attempts: job.attempts,
                updated_at: job.updated_at,
            })
            .collect(),
        next_cursor: None,
    }))
}

// ── Verified (learned) skills ─────────────────────────────────────────────────

#[derive(Serialize)]
struct LearnedSkillDto {
    id: SkillId,
    name: String,
    description: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    project_id: Option<ProjectId>,
    verified_at: DateTime<Utc>,
}

async fn list_skills(
    State(state): State<AppState>,
    auth: AuthUser,
) -> ApiResult<Json<CursorPage<LearnedSkillDto>>> {
    let items = state
        .store
        .list_all_verified_skills(auth.user.id, SKILL_LIST_LIMIT)
        .await?
        .into_iter()
        .map(|skill| LearnedSkillDto {
            id: skill.id,
            name: skill.name,
            description: skill.description,
            project_id: skill.project_id,
            verified_at: skill.created_at,
        })
        .collect();
    Ok(Json(CursorPage {
        items,
        next_cursor: None,
    }))
}

async fn delete_skill(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(skill_id): Path<SkillId>,
) -> ApiResult<StatusCode> {
    state
        .store
        .delete_verified_skill(auth.user.id, skill_id)
        .await?;
    Ok(StatusCode::NO_CONTENT)
}

// ── Workspace reset ───────────────────────────────────────────────────────────

/// Removes the account's Computer containers and volumes while preserving the
/// account, conversations and published artifacts. Refuses while work is active.
async fn reset_workspace(State(state): State<AppState>, auth: AuthUser) -> ApiResult<StatusCode> {
    let guard = state.engine.accounts().begin(auth.user.id)?;
    state
        .engine
        .reset_workspace(auth.user.id, Some(&guard))
        .await?;
    Ok(StatusCode::NO_CONTENT)
}
