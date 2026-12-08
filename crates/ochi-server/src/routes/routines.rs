//! Unified routines for the `main` assistant and named Bots
//! (`/api/v1/routines/*` plus assistant-scoped `/api/v1/bots/{id}/routines/*`).
//!
//! Both route families delegate to the same handlers: a routine always belongs to
//! exactly one assistant, and Bot-scoped paths only add an ownership check.

use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::routing::{get, post};
use axum::{Json, Router};
use chrono::{DateTime, Utc};
use ochi_engine::routines::compute_initial_next_run;
use ochi_protocol::api::{CursorPage, RoutineDto, RunSnapshotDto};
use ochi_protocol::domain::{AssistantKind, RoutineDeliveryMode, RoutineSchedule, RunStatus};
use ochi_protocol::i18n::ErrorCode;
use ochi_protocol::ids::{AssistantId, ModelId, ProjectId, RoutineId, RunId, ThreadId};
use ochi_store::routines::{RoutineRecord, RoutineRunSummary, SaveRoutineInput};
use serde::{Deserialize, Serialize};

use crate::error::{ApiError, ApiResult};
use crate::extractors::{ApiJson, AuthUser};
use crate::routes::bots::load_bot;
use crate::routes::util::{default_true, double_option};
use crate::state::AppState;

const ROUTINE_RUN_HISTORY_LIMIT: i64 = 50;

/// Mounts `/api/v1/routines/*` and `/api/v1/bots/{id}/routines/*`.
pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/v1/routines", get(list_routines).post(create_routine))
        .route(
            "/api/v1/routines/{id}",
            get(get_routine).patch(patch_routine).delete(delete_routine),
        )
        .route("/api/v1/routines/{id}/run", post(run_routine))
        .route("/api/v1/routines/{id}/runs", get(list_routine_runs))
        .route(
            "/api/v1/bots/{id}/routines",
            get(list_bot_routines).post(create_bot_routine),
        )
        .route(
            "/api/v1/bots/{id}/routines/{routine_id}",
            axum::routing::patch(patch_bot_routine).delete(delete_bot_routine),
        )
        .route(
            "/api/v1/bots/{id}/routines/{routine_id}/run",
            post(run_bot_routine),
        )
}

// ── Request / response shapes ─────────────────────────────────────────────────

#[derive(Deserialize)]
struct CreateRoutineRequest {
    /// Owning assistant; defaults to the account's `main` assistant.
    #[serde(default)]
    assistant_id: Option<AssistantId>,
    #[serde(default)]
    thread_id: Option<ThreadId>,
    #[serde(default)]
    project_id: Option<ProjectId>,
    name: String,
    prompt: String,
    schedule: RoutineSchedule,
    #[serde(default)]
    delivery_mode: RoutineDeliveryMode,
    #[serde(default)]
    model_id: Option<ModelId>,
    #[serde(default)]
    effort: String,
    #[serde(default = "default_true")]
    enabled: bool,
}

/// `Option<Option<_>>` distinguishes "leave unchanged" (absent) from "clear" (`null`).
#[derive(Deserialize)]
#[allow(clippy::option_option)]
struct PatchRoutineRequest {
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    prompt: Option<String>,
    #[serde(default)]
    schedule: Option<RoutineSchedule>,
    #[serde(default)]
    delivery_mode: Option<RoutineDeliveryMode>,
    #[serde(default, deserialize_with = "double_option")]
    thread_id: Option<Option<ThreadId>>,
    #[serde(default, deserialize_with = "double_option")]
    project_id: Option<Option<ProjectId>>,
    #[serde(default, deserialize_with = "double_option")]
    model_id: Option<Option<ModelId>>,
    #[serde(default)]
    effort: Option<String>,
    #[serde(default)]
    enabled: Option<bool>,
    #[serde(default)]
    expected_version: Option<i64>,
}

#[derive(Serialize)]
struct RoutineRunItemDto {
    run_id: RunId,
    thread_id: ThreadId,
    #[serde(skip_serializing_if = "Option::is_none")]
    origin_name: Option<String>,
    status: RunStatus,
    expired: bool,
    created_at: DateTime<Utc>,
    updated_at: DateTime<Utc>,
    #[serde(skip_serializing_if = "Option::is_none")]
    finished_at: Option<DateTime<Utc>>,
}

impl From<RoutineRunSummary> for RoutineRunItemDto {
    fn from(summary: RoutineRunSummary) -> Self {
        let finished_at = summary.status.is_terminal().then_some(summary.updated_at);
        let origin_name = (!summary.origin_name.is_empty()).then_some(summary.origin_name);
        Self {
            run_id: summary.run_id,
            thread_id: summary.thread_id,
            origin_name,
            status: summary.status,
            expired: summary.expired,
            created_at: summary.created_at,
            updated_at: summary.updated_at,
            finished_at,
        }
    }
}

#[derive(Serialize)]
struct RunRoutineResponse {
    routine: RoutineDto,
    run: RunSnapshotDto,
    /// `false` when an outstanding run of the same routine was reused.
    created: bool,
}

#[derive(Deserialize)]
struct ListRoutinesQuery {
    #[serde(default)]
    assistant_id: Option<AssistantId>,
}

// ── Shared implementations ────────────────────────────────────────────────────

async fn list_for(
    state: &AppState,
    auth: &AuthUser,
    assistant_id: Option<AssistantId>,
) -> ApiResult<Vec<RoutineDto>> {
    let store = &state.store;

    let owners: Vec<AssistantId> = if let Some(id) = assistant_id {
        vec![id]
    } else {
        let main = store.ensure_main_assistant(auth.user.id).await?;
        let bots = store.list_bots(auth.user.id, false).await?;
        std::iter::once(main.assistant.id)
            .chain(bots.into_iter().map(|bot| bot.assistant.id))
            .collect()
    };

    let mut routines: Vec<RoutineDto> = Vec::new();
    for owner in owners {
        let records = store.list_routines(auth.user.id, owner).await?;
        routines.extend(records.into_iter().map(|record| record.routine));
    }
    routines.sort_by(|a, b| a.next_run_at.cmp(&b.next_run_at).then(a.id.cmp(&b.id)));
    Ok(routines)
}

async fn create_for(
    state: &AppState,
    auth: &AuthUser,
    assistant_id: AssistantId,
    req: CreateRoutineRequest,
) -> ApiResult<RoutineDto> {
    let assistant = state
        .store
        .get_assistant(auth.user.id, assistant_id)
        .await?;
    if assistant.assistant.kind == AssistantKind::Bot
        && (req.model_id.is_some() || !req.effort.trim().is_empty())
    {
        // Bot execution follows the administrator-managed Bot model.
        return Err(ApiError::new(ErrorCode::BotModelManaged));
    }

    let name = req.name.trim();
    let prompt = req.prompt.trim();
    if name.is_empty() || prompt.is_empty() {
        return Err(ApiError::new(ErrorCode::RoutineFieldsRequired));
    }

    let _guard = state.engine.accounts().begin(auth.user.id)?;
    let next_run_at = compute_initial_next_run(&req.schedule, Utc::now())?;
    let record = state
        .store
        .create_routine(
            auth.user.id,
            assistant_id,
            SaveRoutineInput {
                thread_id: req.thread_id,
                project_id: req.project_id,
                name,
                prompt,
                schedule: &req.schedule,
                delivery_mode: req.delivery_mode,
                model_id: req.model_id,
                effort: req.effort.trim(),
                enabled: req.enabled,
                next_run_at,
            },
        )
        .await?;
    Ok(record.routine)
}

async fn load_routine(
    state: &AppState,
    auth: &AuthUser,
    routine_id: RoutineId,
    required_owner: Option<AssistantId>,
) -> ApiResult<RoutineRecord> {
    let record = state.store.get_routine(auth.user.id, routine_id).await?;
    if required_owner.is_some_and(|owner| owner != record.routine.assistant_id) {
        return Err(ApiError::new(ErrorCode::NotFound));
    }
    Ok(record)
}

async fn patch_for(
    state: &AppState,
    auth: &AuthUser,
    routine_id: RoutineId,
    required_owner: Option<AssistantId>,
    patch: PatchRoutineRequest,
) -> ApiResult<RoutineDto> {
    let _guard = state.engine.accounts().begin(auth.user.id)?;
    let current = load_routine(state, auth, routine_id, required_owner)
        .await?
        .routine;
    let owner = state
        .store
        .get_assistant(auth.user.id, current.assistant_id)
        .await?;

    let model_id = patch.model_id.unwrap_or(current.model_id);
    let effort = patch.effort.unwrap_or_else(|| current.effort.clone());
    if owner.assistant.kind == AssistantKind::Bot
        && (model_id.is_some() || !effort.trim().is_empty())
    {
        return Err(ApiError::new(ErrorCode::BotModelManaged));
    }

    let name = patch.name.unwrap_or_else(|| current.name.clone());
    let prompt = patch.prompt.unwrap_or_else(|| current.prompt.clone());
    if name.trim().is_empty() || prompt.trim().is_empty() {
        return Err(ApiError::new(ErrorCode::RoutineFieldsRequired));
    }
    let schedule = patch.schedule.unwrap_or_else(|| current.schedule.clone());
    let enabled = patch.enabled.unwrap_or(current.enabled);

    // Mirrors the store's own "timing unchanged" rule so edits never skip or repeat a trigger.
    let timing_unchanged = schedule == current.schedule && (current.enabled || !enabled);
    let next_run_at = if timing_unchanged {
        current.next_run_at
    } else {
        compute_initial_next_run(&schedule, Utc::now())?
    };

    let record = state
        .store
        .update_routine(
            auth.user.id,
            routine_id,
            patch.expected_version.unwrap_or(current.version),
            SaveRoutineInput {
                thread_id: patch.thread_id.unwrap_or(current.thread_id),
                project_id: patch.project_id.unwrap_or(current.project_id),
                name: name.trim(),
                prompt: prompt.trim(),
                schedule: &schedule,
                delivery_mode: patch.delivery_mode.unwrap_or(current.delivery_mode),
                model_id,
                effort: effort.trim(),
                enabled,
                next_run_at,
            },
        )
        .await?;
    Ok(record.routine)
}

async fn delete_for(
    state: &AppState,
    auth: &AuthUser,
    routine_id: RoutineId,
    required_owner: Option<AssistantId>,
) -> ApiResult<StatusCode> {
    let _guard = state.engine.accounts().begin(auth.user.id)?;
    load_routine(state, auth, routine_id, required_owner).await?;
    state.store.delete_routine(auth.user.id, routine_id).await?;
    Ok(StatusCode::NO_CONTENT)
}

async fn run_for(
    state: &AppState,
    auth: &AuthUser,
    routine_id: RoutineId,
    required_owner: Option<AssistantId>,
) -> ApiResult<(StatusCode, Json<RunRoutineResponse>)> {
    load_routine(state, auth, routine_id, required_owner).await?;
    let claim = state
        .engine
        .run_routine_now(auth.user.id, routine_id)
        .await?;
    Ok((
        StatusCode::ACCEPTED,
        Json(RunRoutineResponse {
            routine: claim.routine.routine,
            run: claim.run,
            created: claim.created,
        }),
    ))
}

// ── Account-wide handlers ─────────────────────────────────────────────────────

async fn list_routines(
    State(state): State<AppState>,
    auth: AuthUser,
    Query(query): Query<ListRoutinesQuery>,
) -> ApiResult<Json<CursorPage<RoutineDto>>> {
    let items = list_for(&state, &auth, query.assistant_id).await?;
    Ok(Json(CursorPage {
        items,
        next_cursor: None,
    }))
}

async fn create_routine(
    State(state): State<AppState>,
    auth: AuthUser,
    ApiJson(req): ApiJson<CreateRoutineRequest>,
) -> ApiResult<(StatusCode, Json<RoutineDto>)> {
    let assistant_id = match req.assistant_id {
        Some(id) => id,
        None => {
            state
                .store
                .ensure_main_assistant(auth.user.id)
                .await?
                .assistant
                .id
        }
    };
    let routine = create_for(&state, &auth, assistant_id, req).await?;
    Ok((StatusCode::CREATED, Json(routine)))
}

async fn get_routine(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(routine_id): Path<RoutineId>,
) -> ApiResult<Json<RoutineDto>> {
    Ok(Json(
        load_routine(&state, &auth, routine_id, None).await?.routine,
    ))
}

async fn patch_routine(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(routine_id): Path<RoutineId>,
    ApiJson(patch): ApiJson<PatchRoutineRequest>,
) -> ApiResult<Json<RoutineDto>> {
    Ok(Json(
        patch_for(&state, &auth, routine_id, None, patch).await?,
    ))
}

async fn delete_routine(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(routine_id): Path<RoutineId>,
) -> ApiResult<StatusCode> {
    delete_for(&state, &auth, routine_id, None).await
}

async fn run_routine(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(routine_id): Path<RoutineId>,
) -> ApiResult<(StatusCode, Json<RunRoutineResponse>)> {
    run_for(&state, &auth, routine_id, None).await
}

async fn list_routine_runs(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(routine_id): Path<RoutineId>,
) -> ApiResult<Json<CursorPage<RoutineRunItemDto>>> {
    let runs = state
        .store
        .list_routine_runs(auth.user.id, routine_id, ROUTINE_RUN_HISTORY_LIMIT)
        .await?;
    Ok(Json(CursorPage {
        items: runs.into_iter().map(RoutineRunItemDto::from).collect(),
        next_cursor: None,
    }))
}

// ── Bot-scoped handlers ───────────────────────────────────────────────────────

async fn list_bot_routines(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(bot_id): Path<AssistantId>,
) -> ApiResult<Json<CursorPage<RoutineDto>>> {
    load_bot(&state, &auth, bot_id).await?;
    let items = list_for(&state, &auth, Some(bot_id)).await?;
    Ok(Json(CursorPage {
        items,
        next_cursor: None,
    }))
}

async fn create_bot_routine(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(bot_id): Path<AssistantId>,
    ApiJson(req): ApiJson<CreateRoutineRequest>,
) -> ApiResult<(StatusCode, Json<RoutineDto>)> {
    load_bot(&state, &auth, bot_id).await?;
    let routine = create_for(&state, &auth, bot_id, req).await?;
    Ok((StatusCode::CREATED, Json(routine)))
}

async fn patch_bot_routine(
    State(state): State<AppState>,
    auth: AuthUser,
    Path((bot_id, routine_id)): Path<(AssistantId, RoutineId)>,
    ApiJson(patch): ApiJson<PatchRoutineRequest>,
) -> ApiResult<Json<RoutineDto>> {
    load_bot(&state, &auth, bot_id).await?;
    Ok(Json(
        patch_for(&state, &auth, routine_id, Some(bot_id), patch).await?,
    ))
}

async fn delete_bot_routine(
    State(state): State<AppState>,
    auth: AuthUser,
    Path((bot_id, routine_id)): Path<(AssistantId, RoutineId)>,
) -> ApiResult<StatusCode> {
    load_bot(&state, &auth, bot_id).await?;
    delete_for(&state, &auth, routine_id, Some(bot_id)).await
}

async fn run_bot_routine(
    State(state): State<AppState>,
    auth: AuthUser,
    Path((bot_id, routine_id)): Path<(AssistantId, RoutineId)>,
) -> ApiResult<(StatusCode, Json<RunRoutineResponse>)> {
    load_bot(&state, &auth, bot_id).await?;
    run_for(&state, &auth, routine_id, Some(bot_id)).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn patch_distinguishes_clearing_from_leaving_unchanged() {
        let untouched: Result<PatchRoutineRequest, _> = serde_json::from_str(r#"{"name": "n"}"#);
        let untouched = untouched.ok();
        assert!(untouched.as_ref().is_some_and(|p| p.model_id.is_none()));
        assert!(untouched.as_ref().is_some_and(|p| p.thread_id.is_none()));

        let cleared: Result<PatchRoutineRequest, _> =
            serde_json::from_str(r#"{"model_id": null, "project_id": null}"#);
        let cleared = cleared.ok();
        assert!(cleared.as_ref().is_some_and(|p| p.model_id == Some(None)));
        assert!(cleared.as_ref().is_some_and(|p| p.project_id == Some(None)));
    }

    #[test]
    fn create_defaults_to_enabled_alongside_delivery() {
        let req: Result<CreateRoutineRequest, _> = serde_json::from_str(
            r#"{"name": "Digest", "prompt": "Summarize", "schedule": {"recurrence": "interval", "interval_minutes": 60}}"#,
        );
        let req = req.ok();
        assert!(req.as_ref().is_some_and(|r| r.enabled));
        assert!(
            req.as_ref()
                .is_some_and(|r| r.delivery_mode == RoutineDeliveryMode::Alongside)
        );
        assert!(req.as_ref().is_some_and(|r| r.assistant_id.is_none()));
    }
}
