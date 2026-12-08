//! Projects, their conversations and file materials (`/api/v1/projects/*`).
//!
//! A project's files are the artifacts reachable through its conversations plus the
//! materials uploaded directly into it. Uploads are stored once under the project's
//! workspace path (`<workspace_path>/uploads/<upload-id>/<name>`) on the account's main
//! Computer namespace, so only those directly uploaded materials can be removed here;
//! both conversation artifacts and direct project uploads can be granted to Bots.

use axum::extract::{DefaultBodyLimit, Multipart, Path, State};
use axum::http::StatusCode;
use axum::routing::{delete, get};
use axum::{Json, Router};
use futures_util::TryStreamExt;
use ochi_protocol::api::{CursorPage, ThreadDto};
use ochi_protocol::domain::{ArtifactDto, ProjectDto};
use ochi_protocol::i18n::ErrorCode;
use ochi_protocol::ids::{ArtifactId, ProjectId};
use ochi_store::artifacts::SaveArtifactInput;
use ochi_workspace::config::MULTIPART_OVERHEAD_BYTES;
use serde::{Deserialize, Serialize};
use tokio_util::io::StreamReader;

use crate::error::{ApiError, ApiResult};
use crate::extractors::{ApiJson, AuthUser};
use crate::routes::files::sanitize_filename;
use crate::state::AppState;
use ochi_engine::artifacts::ArtifactError;

const PROJECT_THREAD_LIMIT: i64 = 50;

/// Mounts `/api/v1/projects/*`.
pub fn router(max_file_bytes: u64) -> Router<AppState> {
    let body_limit = usize::try_from(max_file_bytes.saturating_add(MULTIPART_OVERHEAD_BYTES))
        .unwrap_or(usize::MAX);

    Router::new()
        .route("/api/v1/projects", get(list_projects).post(create_project))
        .route(
            "/api/v1/projects/{id}",
            get(get_project).patch(patch_project).delete(delete_project),
        )
        .route(
            "/api/v1/projects/{id}/files",
            get(list_files)
                .post(upload_file)
                .layer(DefaultBodyLimit::max(body_limit)),
        )
        .route(
            "/api/v1/projects/{id}/files/{artifact_id}",
            delete(delete_file),
        )
}

// ── Projects ──────────────────────────────────────────────────────────────────

async fn list_projects(
    State(state): State<AppState>,
    auth: AuthUser,
) -> ApiResult<Json<CursorPage<ProjectDto>>> {
    let items = state.store.list_projects(auth.user.id).await?;
    Ok(Json(CursorPage {
        items,
        next_cursor: None,
    }))
}

#[derive(Deserialize)]
struct CreateProjectRequest {
    name: String,
    #[serde(default)]
    instructions: String,
}

async fn create_project(
    State(state): State<AppState>,
    auth: AuthUser,
    ApiJson(req): ApiJson<CreateProjectRequest>,
) -> ApiResult<(StatusCode, Json<ProjectDto>)> {
    let _guard = state.engine.accounts().begin(auth.user.id)?;
    let project = state
        .store
        .create_project(auth.user.id, &req.name, req.instructions.trim())
        .await?;
    Ok((StatusCode::CREATED, Json(project)))
}

#[derive(Serialize)]
struct ProjectDetailDto {
    #[serde(flatten)]
    project: ProjectDto,
    threads: Vec<ThreadDto>,
    files: Vec<ArtifactDto>,
}

async fn get_project(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(project_id): Path<ProjectId>,
) -> ApiResult<Json<ProjectDetailDto>> {
    let project = state.store.get_project(auth.user.id, project_id).await?;

    let threads = state
        .store
        .list_project_threads(auth.user.id, project_id, PROJECT_THREAD_LIMIT)
        .await?;

    let files = project_files(&state, &auth, &project).await?;
    Ok(Json(ProjectDetailDto {
        project,
        threads,
        files,
    }))
}

#[derive(Deserialize)]
struct PatchProjectRequest {
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    instructions: Option<String>,
}

async fn patch_project(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(project_id): Path<ProjectId>,
    ApiJson(req): ApiJson<PatchProjectRequest>,
) -> ApiResult<Json<ProjectDto>> {
    let _guard = state.engine.accounts().begin(auth.user.id)?;
    let current = state.store.get_project(auth.user.id, project_id).await?;
    let name = req.name.as_deref().unwrap_or(&current.name);
    let instructions = req
        .instructions
        .as_deref()
        .map_or(current.instructions.as_str(), str::trim);
    let updated = state
        .store
        .update_project(auth.user.id, project_id, name, instructions)
        .await?;
    Ok(Json(updated))
}

async fn delete_project(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(project_id): Path<ProjectId>,
) -> ApiResult<StatusCode> {
    let _guard = state.engine.accounts().begin(auth.user.id)?;
    state.store.delete_project(auth.user.id, project_id).await?;
    Ok(StatusCode::NO_CONTENT)
}

// ── Project files ─────────────────────────────────────────────────────────────

/// Artifacts reachable through the project's conversations plus its direct uploads.
async fn project_files(
    state: &AppState,
    auth: &AuthUser,
    project: &ProjectDto,
) -> ApiResult<Vec<ArtifactDto>> {
    Ok(state
        .store
        .list_project_artifacts(auth.user.id, project.id)
        .await?)
}

async fn list_files(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(project_id): Path<ProjectId>,
) -> ApiResult<Json<CursorPage<ArtifactDto>>> {
    let project = state.store.get_project(auth.user.id, project_id).await?;
    let items = project_files(&state, &auth, &project).await?;
    Ok(Json(CursorPage {
        items,
        next_cursor: None,
    }))
}

async fn upload_file(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(project_id): Path<ProjectId>,
    mut multipart: Multipart,
) -> ApiResult<(StatusCode, Json<ArtifactDto>)> {
    let _guard = state.engine.accounts().begin(auth.user.id)?;
    let project = state.store.get_project(auth.user.id, project_id).await?;
    let main = state.store.ensure_main_assistant(auth.user.id).await?;

    let mut stored: Option<(String, String, String, String, u64)> = None;
    while let Some(field) = multipart
        .next_field()
        .await
        .map_err(|_| ApiError::new(ErrorCode::PayloadTooLarge))?
    {
        if field.name() != Some("file") || stored.is_some() {
            if let Some((_, _, _, key, _)) = stored.take() {
                state.artifacts.remove(&key).await;
            }
            return Err(ApiError::new(ErrorCode::FileRequired));
        }
        let raw_filename = field.file_name().unwrap_or("").trim().to_owned();
        if raw_filename.is_empty() {
            return Err(ApiError::new(ErrorCode::FileRequired));
        }
        let name = sanitize_filename(&raw_filename);
        let declared_mime = field.content_type().map(ToOwned::to_owned);
        let logical_path = format!(
            "{}/uploads/{}/{name}",
            project.workspace_path,
            ArtifactId::new_v7()
        );

        let reader = StreamReader::new(field.map_err(std::io::Error::other));
        let (storage_key, size) = match state
            .artifacts
            .store_stream(auth.user.id, &logical_path, reader)
            .await
        {
            Ok(pair) => pair,
            Err(ArtifactError::TooLarge) => {
                return Err(ApiError::new(ErrorCode::PayloadTooLarge));
            }
            Err(_) => return Err(ApiError::new(ErrorCode::BadRequest)),
        };
        let mime_type = mime_guess::from_path(&name)
            .first_raw()
            .map(ToOwned::to_owned)
            .or(declared_mime)
            .unwrap_or_else(|| "application/octet-stream".to_owned());
        stored = Some((name, logical_path, mime_type, storage_key, size));
    }

    let Some((name, path, mime_type, storage_key, size)) = stored else {
        return Err(ApiError::new(ErrorCode::FileRequired));
    };
    let size_i64 = i64::try_from(size).map_err(|_| ApiError::new(ErrorCode::PayloadTooLarge))?;

    let saved = state
        .store
        .save_artifact(SaveArtifactInput {
            user_id: auth.user.id,
            thread_id: None,
            run_id: None,
            computer_id: main.computer_id.as_str(),
            name: &name,
            path: &path,
            source_path: &path,
            storage_key: &storage_key,
            mime_type: &mime_type,
            size: size_i64,
            generation: None,
        })
        .await;
    match saved {
        Ok(record) => Ok((StatusCode::CREATED, Json(record.artifact))),
        Err(err) => {
            state.artifacts.remove(&storage_key).await;
            Err(err.into())
        }
    }
}

async fn delete_file(
    State(state): State<AppState>,
    auth: AuthUser,
    Path((project_id, artifact_id)): Path<(ProjectId, ArtifactId)>,
) -> ApiResult<StatusCode> {
    let _guard = state.engine.accounts().begin(auth.user.id)?;
    let project = state.store.get_project(auth.user.id, project_id).await?;
    let main = state.store.ensure_main_assistant(auth.user.id).await?;

    let removed = state
        .store
        .delete_project_upload(
            auth.user.id,
            project.id,
            main.computer_id.as_str(),
            artifact_id,
        )
        .await?;

    if let Some(storage_key) = removed {
        if !storage_key.is_empty() {
            state.artifacts.remove(&storage_key).await;
        }
        return Ok(StatusCode::NO_CONTENT);
    }

    // Files that come from the project's conversations belong to those chats.
    let reachable = state
        .store
        .list_project_files(auth.user.id, project_id)
        .await?
        .iter()
        .any(|file| file.artifact_id == artifact_id);
    let code = if reachable {
        ErrorCode::Forbidden
    } else {
        ErrorCode::NotFound
    };
    Err(ApiError::new(code))
}
