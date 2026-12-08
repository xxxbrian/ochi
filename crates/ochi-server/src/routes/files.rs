//! Zero-copy streaming file uploads, artifact listings, and authenticated
//! artifact content streaming (`/api/v1/files`, `/api/v1/artifacts/{id}/content`).

use std::path::Path as StdPath;

use axum::body::Body;
use axum::extract::{DefaultBodyLimit, Multipart, Path, Query, State};
use axum::http::header::{
    CACHE_CONTROL, CONTENT_DISPOSITION, CONTENT_LENGTH, CONTENT_SECURITY_POLICY, CONTENT_TYPE,
    X_CONTENT_TYPE_OPTIONS,
};
use axum::http::{HeaderValue, StatusCode};
use axum::response::Response;
use axum::routing::{get, post};
use axum::{Json, Router};
use futures_util::TryStreamExt;
use ochi_protocol::domain::ArtifactDto;
use ochi_protocol::i18n::ErrorCode;
use ochi_protocol::ids::ArtifactId;
use ochi_store::artifacts::SaveArtifactInput;
use ochi_workspace::config::MULTIPART_OVERHEAD_BYTES;
use ochi_workspace::scope::RunScope;
use serde::{Deserialize, Serialize};
use tokio_util::io::{ReaderStream, StreamReader};

use crate::error::{ApiError, ApiResult};
use crate::extractors::AuthUser;
use crate::state::AppState;
use ochi_engine::artifacts::ArtifactError;

/// Mounts `/api/v1/files` and `/api/v1/artifacts/{id}/content`.
pub fn router(max_file_bytes: u64) -> Router<AppState> {
    let body_limit = usize::try_from(max_file_bytes.saturating_add(MULTIPART_OVERHEAD_BYTES))
        .unwrap_or(usize::MAX);

    Router::new()
        .route(
            "/api/v1/files",
            post(upload_file)
                .layer(DefaultBodyLimit::max(body_limit))
                .get(list_files),
        )
        .route("/api/v1/artifacts/{id}/content", get(artifact_content))
}

async fn upload_file(
    State(state): State<AppState>,
    auth: AuthUser,
    mut multipart: Multipart,
) -> ApiResult<(StatusCode, Json<ArtifactDto>)> {
    let _guard = state.engine.accounts().begin(auth.user.id)?;

    let mut uploaded: Option<(String, String, String, String, u64)> = None;

    while let Some(field) = multipart
        .next_field()
        .await
        .map_err(|_| ApiError::new(ErrorCode::PayloadTooLarge))?
    {
        if field.name() != Some("file") || uploaded.is_some() {
            if let Some((_, _, _, key, _)) = uploaded {
                state.artifacts.remove(&key).await;
            }
            return Err(ApiError::new(ErrorCode::FileRequired));
        }

        let raw_filename = field.file_name().unwrap_or("").trim().to_owned();
        if raw_filename.is_empty() {
            return Err(ApiError::new(ErrorCode::FileRequired));
        }
        let clean_name = sanitize_filename(&raw_filename);
        let declared_mime = field.content_type().map(ToOwned::to_owned);

        let upload_id = ArtifactId::new_v7();
        let logical_path = format!("/data/files/uploads/{upload_id}/{clean_name}");

        let byte_stream = field.map_err(std::io::Error::other);
        let reader = StreamReader::new(byte_stream);

        let (storage_key, size) = match state
            .artifacts
            .store_stream(auth.user.id, &logical_path, reader)
            .await
        {
            Ok(pair) => pair,
            Err(ArtifactError::TooLarge) => {
                return Err(ApiError::new(ErrorCode::PayloadTooLarge));
            }
            Err(_) => {
                return Err(ApiError::new(ErrorCode::BadRequest));
            }
        };

        let mime_type = mime_guess::from_path(&clean_name)
            .first_raw()
            .map(ToOwned::to_owned)
            .or(declared_mime)
            .unwrap_or_else(|| "application/octet-stream".to_owned());

        uploaded = Some((clean_name, logical_path, mime_type, storage_key, size));
    }

    let Some((name, path, mime_type, storage_key, size)) = uploaded else {
        return Err(ApiError::new(ErrorCode::FileRequired));
    };

    let size_i64 = i64::try_from(size).map_err(|_| ApiError::new(ErrorCode::PayloadTooLarge))?;

    let main_assistant = state.store.ensure_main_assistant(auth.user.id).await?;

    let saved = state
        .store
        .save_artifact(SaveArtifactInput {
            user_id: auth.user.id,
            thread_id: None,
            run_id: None,
            computer_id: main_assistant.computer_id.as_str(),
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

#[derive(Deserialize)]
struct ListFilesQuery {
    #[serde(default)]
    limit: Option<i64>,
}

#[derive(Serialize)]
struct ListFilesResponse {
    files: Vec<ArtifactDto>,
}

async fn list_files(
    State(state): State<AppState>,
    auth: AuthUser,
    Query(query): Query<ListFilesQuery>,
) -> ApiResult<Json<ListFilesResponse>> {
    let limit = query.limit.unwrap_or(100).clamp(1, 200);
    let records = state.store.list_artifacts(auth.user.id, limit).await?;
    Ok(Json(ListFilesResponse {
        files: records.into_iter().map(|r| r.artifact).collect(),
    }))
}

#[derive(Deserialize)]
struct ContentQuery {
    #[serde(default)]
    download: Option<String>,
}

async fn artifact_content(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(artifact_id): Path<ArtifactId>,
    Query(query): Query<ContentQuery>,
) -> ApiResult<Response> {
    let record = state.store.get_artifact(auth.user.id, artifact_id).await?;

    let force_download =
        query.download.as_deref() == Some("1") || query.download.as_deref() == Some("true");
    let mime = safe_content_type(&record.artifact.mime_type);
    let disposition = build_content_disposition(&record.artifact.name, &mime, force_download);

    if !record.storage_key.is_empty() {
        let (file, len) =
            state
                .artifacts
                .open(&record.storage_key)
                .await
                .map_err(|err| match err {
                    ArtifactError::NotFound => ApiError::new(ErrorCode::NotFound),
                    ArtifactError::TooLarge => ApiError::new(ErrorCode::PayloadTooLarge),
                    err => {
                        tracing::error!(error = %err, "failed to open stored artifact");
                        ApiError::new(ErrorCode::InternalError)
                    }
                })?;

        let stream = ReaderStream::with_capacity(file, 64 * 1024);
        let body = Body::from_stream(stream);
        return Ok(build_artifact_response(
            body,
            &mime,
            &disposition,
            Some(len),
        ));
    }

    // Fallback: stream directly from the owning workspace bridge in O(1) memory.
    let Some(ws) = state.workspace() else {
        return Err(ApiError::new(ErrorCode::NotFound));
    };

    let scope = RunScope {
        user_id: auth.user.id.to_string(),
        workspace_id: record.computer_id.clone(),
        bot: ochi_workspace::config::is_bot_computer_id(&record.computer_id),
        ..Default::default()
    };

    let bridge_stream = ws
        .download_file_stream(
            Some(&scope),
            &auth.user.id.to_string(),
            &record.artifact.path,
        )
        .await?;

    let content_len = bridge_stream
        .headers
        .get(CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.parse::<u64>().ok());

    let mapped = bridge_stream.map_err(std::io::Error::other);
    let body = Body::from_stream(mapped);
    Ok(build_artifact_response(
        body,
        &mime,
        &disposition,
        content_len,
    ))
}

fn build_artifact_response(
    body: Body,
    mime: &str,
    disposition: &str,
    content_length: Option<u64>,
) -> Response {
    let mut resp = Response::new(body);
    *resp.status_mut() = StatusCode::OK;
    let headers = resp.headers_mut();

    if let Ok(val) = HeaderValue::from_str(mime) {
        headers.insert(CONTENT_TYPE, val);
    } else {
        headers.insert(
            CONTENT_TYPE,
            HeaderValue::from_static("application/octet-stream"),
        );
    }
    if let Ok(val) = HeaderValue::from_str(disposition) {
        headers.insert(CONTENT_DISPOSITION, val);
    }
    if let Some(len) = content_length
        && let Ok(val) = HeaderValue::from_str(&len.to_string())
    {
        headers.insert(CONTENT_LENGTH, val);
    }
    headers.insert(X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
    headers.insert(CACHE_CONTROL, HeaderValue::from_static("private, no-store"));
    headers.insert(
        CONTENT_SECURITY_POLICY,
        HeaderValue::from_static("default-src 'none'; sandbox"),
    );
    resp
}

pub(crate) fn sanitize_filename(raw: &str) -> String {
    let replaced = raw.replace('\\', "/");
    let base = StdPath::new(&replaced)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("attachment")
        .trim();
    let clean: String = base
        .chars()
        .filter(|c| !c.is_control() && *c != '/' && *c != '\\')
        .collect();
    if clean.is_empty() || clean == "." || clean == ".." {
        "attachment".to_owned()
    } else {
        clean
    }
}

fn safe_content_type(raw: &str) -> String {
    let base = raw
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    if base.is_empty()
        || base.contains("html")
        || base.contains("svg")
        || base.contains("javascript")
        || base.contains("ecmascript")
    {
        "application/octet-stream".to_owned()
    } else {
        base
    }
}

fn build_content_disposition(name: &str, safe_mime: &str, force_download: bool) -> String {
    let inline_ok = !force_download
        && (safe_mime.starts_with("image/")
            || safe_mime.starts_with("audio/")
            || safe_mime.starts_with("video/")
            || safe_mime == "application/pdf"
            || safe_mime == "text/plain");
    let kind = if inline_ok { "inline" } else { "attachment" };
    let escaped: String = sanitize_filename(name)
        .chars()
        .map(|c| if c == '"' || c == '\\' { '_' } else { c })
        .collect();
    format!("{kind}; filename=\"{escaped}\"")
}
