//! Native client releases: public metadata and immutable APK downloads, plus the
//! administrator publishing routes (`/api/v1/client-releases/*` and
//! `/api/v1/admin/client-releases/*`).
//!
//! Android packages live content-addressed under `<ARTIFACTS_ROOT>/_clients/<sha256>.apk`
//! and are published atomically: the upload streams into a private temp file while being
//! hashed, is validated as a `co.bojin.ochi` APK with a monotonic `versionCode`, and only
//! then renamed into place before the release record is written.

use std::path::{Path as FsPath, PathBuf};

use axum::body::Body;
use axum::extract::{DefaultBodyLimit, Multipart, Path, State};
use axum::http::HeaderValue;
use axum::http::header::{
    CACHE_CONTROL, CONTENT_DISPOSITION, CONTENT_LENGTH, CONTENT_TYPE, ETAG, X_CONTENT_TYPE_OPTIONS,
};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post, put};
use axum::{Json, Router};
use chrono::{DateTime, Utc};
use ochi_protocol::i18n::ErrorCode;
use ochi_store::artifacts::ClientPlatform;
use ochi_workspace::config::MULTIPART_OVERHEAD_BYTES;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::io::AsyncWriteExt;
use tokio_util::io::ReaderStream;

use crate::apk::{ApkValidationError, validate_apk_file};
use crate::error::{ApiError, ApiResult};
use crate::extractors::{AdminUser, ApiJson};
use crate::state::AppState;

const CLIENTS_DIR: &str = "_clients";
const MAX_RELEASE_NOTES_CHARS: usize = 10_000;
const MAX_IOS_URL_BYTES: usize = 2048;

/// Serializes release publication, removal and download-open against each other.
static RELEASE_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// Mounts the public and administrator client-release routes.
pub fn router(max_file_bytes: u64) -> Router<AppState> {
    let body_limit = usize::try_from(max_file_bytes.saturating_add(MULTIPART_OVERHEAD_BYTES))
        .unwrap_or(usize::MAX);

    Router::new()
        .route("/api/v1/client-releases", get(public_releases))
        .route(
            "/api/v1/client-releases/android/{file}",
            get(download_android),
        )
        .route("/api/v1/admin/client-releases", get(admin_releases))
        .route("/api/v1/admin/client-releases/ios", put(update_ios))
        .route(
            "/api/v1/admin/client-releases/android",
            post(upload_android)
                .layer(DefaultBodyLimit::max(body_limit))
                .delete(delete_android),
        )
}

// ── Stored and public shapes ──────────────────────────────────────────────────

#[derive(Debug, Clone, Serialize, Deserialize)]
struct StoredAndroidRelease {
    version_name: String,
    version_code: i64,
    size_bytes: u64,
    sha256: String,
    published_at: DateTime<Utc>,
    #[serde(default)]
    release_notes: String,
}

#[derive(Serialize)]
struct AndroidReleaseDto {
    #[serde(flatten)]
    release: StoredAndroidRelease,
    download_url: String,
}

#[derive(Serialize)]
struct IosReleaseDto {
    url: String,
}

#[derive(Serialize)]
struct ClientReleasesResponse {
    android: Option<AndroidReleaseDto>,
    ios: Option<IosReleaseDto>,
}

/// The published Android package, if any. A corrupt record is an error, so it can
/// never silently bypass the version-code check of the next publication.
fn stored_android(releases: &Value) -> ApiResult<Option<StoredAndroidRelease>> {
    releases
        .get(ClientPlatform::Android.as_str())
        .filter(|value| !value.is_null())
        .map(StoredAndroidRelease::deserialize)
        .transpose()
        .map_err(|err| {
            tracing::error!(error = %err, "stored Android release is unreadable");
            ApiError::new(ErrorCode::InternalError)
        })
}

fn public_view(releases: &Value) -> ApiResult<ClientReleasesResponse> {
    let android = stored_android(releases)?.map(|release| AndroidReleaseDto {
        download_url: format!("/api/v1/client-releases/android/{}.apk", release.sha256),
        release,
    });
    let ios = releases
        .get(ClientPlatform::Ios.as_str())
        .and_then(|value| value.get("url"))
        .and_then(Value::as_str)
        .filter(|url| !url.is_empty())
        .map(|url| IosReleaseDto {
            url: url.to_owned(),
        });
    Ok(ClientReleasesResponse { android, ios })
}

fn clients_root(state: &AppState) -> PathBuf {
    state.artifacts.root().join(CLIENTS_DIR)
}

fn apk_path(root: &FsPath, sha256: &str) -> PathBuf {
    root.join(format!("{sha256}.apk"))
}

/// Removes an unreferenced package file. Best-effort: nothing serves it any more.
async fn discard(path: &FsPath) {
    if let Err(err) = tokio::fs::remove_file(path).await
        && err.kind() != std::io::ErrorKind::NotFound
    {
        tracing::warn!(error = %err, path = %path.display(), "could not remove package file");
    }
}

async fn read_releases(state: &AppState) -> ApiResult<Value> {
    Ok(state.store.get_client_releases().await?)
}

fn no_store(mut response: Response) -> Response {
    response
        .headers_mut()
        .insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

// ── Public routes ─────────────────────────────────────────────────────────────

async fn public_releases(State(state): State<AppState>) -> ApiResult<Response> {
    let releases = read_releases(&state).await?;
    Ok(no_store(Json(public_view(&releases)?).into_response()))
}

async fn download_android(
    State(state): State<AppState>,
    Path(file): Path<String>,
) -> ApiResult<Response> {
    let (opened, release) = {
        // Open under the publication lock; an already-open stream finishes even if a
        // newer package is published afterwards.
        let _lock = RELEASE_LOCK.lock().await;
        let releases = read_releases(&state).await?;
        let release = stored_android(&releases)?
            .filter(|release| file == format!("{}.apk", release.sha256))
            .ok_or_else(|| ApiError::new(ErrorCode::NotFound))?;
        let opened = tokio::fs::File::open(apk_path(&clients_root(&state), &release.sha256))
            .await
            .map_err(|_| ApiError::new(ErrorCode::ServiceUnavailable))?;
        (opened, release)
    };

    let length = opened
        .metadata()
        .await
        .map_err(|_| ApiError::new(ErrorCode::ServiceUnavailable))?
        .len();
    if length != release.size_bytes {
        return Err(ApiError::new(ErrorCode::ServiceUnavailable));
    }

    let mut response = Response::new(Body::from_stream(ReaderStream::with_capacity(
        opened,
        64 * 1024,
    )));
    let headers = response.headers_mut();
    headers.insert(
        CONTENT_TYPE,
        HeaderValue::from_static("application/vnd.android.package-archive"),
    );
    if let Ok(value) = HeaderValue::from_str(&format!(
        "attachment; filename=\"Ochi-{}.apk\"",
        release.version_code
    )) {
        headers.insert(CONTENT_DISPOSITION, value);
    }
    if let Ok(value) = HeaderValue::from_str(&length.to_string()) {
        headers.insert(CONTENT_LENGTH, value);
    }
    if let Ok(value) = HeaderValue::from_str(&format!("\"{}\"", release.sha256)) {
        headers.insert(ETAG, value);
    }
    headers.insert(X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
    headers.insert(
        CACHE_CONTROL,
        HeaderValue::from_static("public, max-age=31536000, immutable"),
    );
    Ok(response)
}

// ── Administrator routes ──────────────────────────────────────────────────────

async fn admin_releases(State(state): State<AppState>, _admin: AdminUser) -> ApiResult<Response> {
    let releases = read_releases(&state).await?;
    Ok(no_store(Json(public_view(&releases)?).into_response()))
}

#[derive(Deserialize)]
struct UpdateIosRequest {
    #[serde(default)]
    url: String,
}

async fn update_ios(
    State(state): State<AppState>,
    _admin: AdminUser,
    ApiJson(req): ApiJson<UpdateIosRequest>,
) -> ApiResult<Json<ClientReleasesResponse>> {
    let link = req.url.trim();
    let release = if link.is_empty() {
        Value::Null
    } else {
        let valid = link.len() <= MAX_IOS_URL_BYTES
            && url::Url::parse(link).is_ok_and(|parsed| {
                parsed.scheme() == "https"
                    && parsed.host_str().is_some_and(|host| !host.is_empty())
                    && parsed.username().is_empty()
                    && parsed.password().is_none()
            });
        if !valid {
            return Err(ApiError::new(ErrorCode::BadRequest));
        }
        json!({ "url": link })
    };

    let _lock = RELEASE_LOCK.lock().await;
    let updated = state
        .store
        .set_client_release(ClientPlatform::Ios, &release)
        .await?;
    Ok(Json(public_view(&updated)?))
}

async fn delete_android(
    State(state): State<AppState>,
    _admin: AdminUser,
) -> ApiResult<Json<ClientReleasesResponse>> {
    let _lock = RELEASE_LOCK.lock().await;
    let current = read_releases(&state).await?;
    let updated = state
        .store
        .set_client_release(ClientPlatform::Android, &Value::Null)
        .await?;
    if let Some(previous) = stored_android(&current)? {
        discard(&apk_path(&clients_root(&state), &previous.sha256)).await;
    }
    Ok(Json(public_view(&updated)?))
}

/// A fully received, hashed upload waiting in the private temp file.
struct ReceivedApk {
    temp_path: PathBuf,
    sha256: String,
    size: u64,
    release_notes: String,
}

async fn upload_android(
    State(state): State<AppState>,
    admin: AdminUser,
    multipart: Multipart,
) -> ApiResult<Json<ClientReleasesResponse>> {
    let root = clients_root(&state);
    tokio::fs::create_dir_all(&root)
        .await
        .map_err(|_| ApiError::new(ErrorCode::InternalError))?;

    let temp_path = root.join(format!(".upload-{}", uuid::Uuid::new_v4().simple()));
    let outcome = receive_and_publish(&state, &admin, multipart, &root, &temp_path).await;
    // After a successful publish the temp file was renamed away; this is then a no-op.
    discard(&temp_path).await;
    outcome.map(Json)
}

async fn receive_and_publish(
    state: &AppState,
    _admin: &AdminUser,
    multipart: Multipart,
    root: &FsPath,
    temp_path: &FsPath,
) -> ApiResult<ClientReleasesResponse> {
    let received = receive_upload(state, multipart, temp_path).await?;

    let _lock = RELEASE_LOCK.lock().await;
    let current = read_releases(state).await?;
    let current_android = stored_android(&current)?;
    let previous_code = current_android
        .as_ref()
        .filter(|release| release.sha256 != received.sha256)
        .map(|release| release.version_code);

    let validate_path = received.temp_path.clone();
    let info =
        tokio::task::spawn_blocking(move || validate_apk_file(&validate_path, previous_code))
            .await
            .map_err(|_| ApiError::new(ErrorCode::InternalError))?
            .map_err(|err| match err {
                ApkValidationError::NonMonotonicVersionCode { .. } => {
                    ApiError::new(ErrorCode::Conflict)
                }
                _ => ApiError::new(ErrorCode::BadRequest),
            })?;

    let final_path = apk_path(root, &received.sha256);
    let pre_existing = tokio::fs::try_exists(&final_path).await.unwrap_or(false);
    tokio::fs::rename(&received.temp_path, &final_path)
        .await
        .map_err(|_| ApiError::new(ErrorCode::InternalError))?;

    let release = StoredAndroidRelease {
        version_name: info.version_name,
        version_code: info.version_code,
        size_bytes: received.size,
        sha256: received.sha256.clone(),
        published_at: Utc::now(),
        release_notes: received.release_notes,
    };
    let release_json =
        serde_json::to_value(&release).map_err(|_| ApiError::new(ErrorCode::InternalError))?;
    let updated = match state
        .store
        .set_client_release(ClientPlatform::Android, &release_json)
        .await
    {
        Ok(updated) => updated,
        Err(err) => {
            if !pre_existing {
                discard(&final_path).await;
            }
            return Err(err.into());
        }
    };

    if let Some(previous) = current_android
        && previous.sha256 != received.sha256
    {
        discard(&apk_path(root, &previous.sha256)).await;
    }
    public_view(&updated)
}

/// Streams the multipart body: `release_notes` text and one `.apk` `file`, hashing the
/// file while it is written so memory stays O(1) regardless of package size.
async fn receive_upload(
    state: &AppState,
    mut multipart: Multipart,
    temp_path: &FsPath,
) -> ApiResult<ReceivedApk> {
    let max_bytes = state.max_file_bytes;
    let mut release_notes: Option<String> = None;
    let mut received: Option<(String, u64)> = None;

    while let Some(mut field) = multipart
        .next_field()
        .await
        .map_err(|_| ApiError::new(ErrorCode::PayloadTooLarge))?
    {
        match field.name() {
            Some("release_notes") => {
                if release_notes.is_some() || field.file_name().is_some() {
                    return Err(ApiError::new(ErrorCode::BadRequest));
                }
                let text = field
                    .text()
                    .await
                    .map_err(|_| ApiError::new(ErrorCode::BadRequest))?;
                if text.chars().count() > MAX_RELEASE_NOTES_CHARS {
                    return Err(ApiError::new(ErrorCode::BadRequest));
                }
                release_notes = Some(text);
            }
            Some("file") => {
                let is_apk = field.file_name().is_some_and(|name| {
                    FsPath::new(name)
                        .extension()
                        .is_some_and(|ext| ext.eq_ignore_ascii_case("apk"))
                });
                if received.is_some() || !is_apk {
                    return Err(ApiError::new(ErrorCode::BadRequest));
                }

                let mut file = tokio::fs::File::create(temp_path)
                    .await
                    .map_err(|_| ApiError::new(ErrorCode::InternalError))?;
                let mut hasher = Sha256::new();
                let mut size: u64 = 0;
                while let Some(chunk) = field
                    .chunk()
                    .await
                    .map_err(|_| ApiError::new(ErrorCode::PayloadTooLarge))?
                {
                    size = size.saturating_add(chunk.len() as u64);
                    if size > max_bytes {
                        return Err(ApiError::new(ErrorCode::PayloadTooLarge));
                    }
                    hasher.update(&chunk);
                    file.write_all(&chunk)
                        .await
                        .map_err(|_| ApiError::new(ErrorCode::InternalError))?;
                }
                file.sync_all()
                    .await
                    .map_err(|_| ApiError::new(ErrorCode::InternalError))?;
                received = Some((hex::encode(hasher.finalize()), size));
            }
            _ => return Err(ApiError::new(ErrorCode::BadRequest)),
        }
    }

    let Some((sha256, size)) = received else {
        return Err(ApiError::new(ErrorCode::BadRequest));
    };
    Ok(ReceivedApk {
        temp_path: temp_path.to_path_buf(),
        sha256,
        size,
        release_notes: release_notes.unwrap_or_default(),
    })
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn public_view_builds_download_url_and_ignores_null_platforms() -> ApiResult<()> {
        let releases = json!({
            "android": {
                "version_name": "1.2.0",
                "version_code": 12,
                "size_bytes": 5,
                "sha256": "abc",
                "published_at": "2026-01-01T00:00:00Z",
                "release_notes": "notes"
            },
            "ios": null
        });
        let view = public_view(&releases)?;
        let android = view.android;
        assert_eq!(
            android.map(|a| a.download_url),
            Some("/api/v1/client-releases/android/abc.apk".to_owned())
        );
        assert!(view.ios.is_none());

        let removed = json!({ "android": null, "ios": { "url": "https://apps.apple.com/x" } });
        let view = public_view(&removed)?;
        assert!(view.android.is_none());
        assert_eq!(
            view.ios.map(|i| i.url),
            Some("https://apps.apple.com/x".to_owned())
        );
        Ok(())
    }
}
