//! Administrator-owned archive import and scoped dependency preparation.

use std::io::Write;
use std::sync::Arc;
use std::time::Duration;

use axum::body::Bytes;
use axum::extract::{Extension, FromRequest, Path, Request, State};
use axum::http::Method;
use axum::response::Response;
use base64::{engine::general_purpose::STANDARD, write::EncoderWriter};
use ochi_engine::arbiter::{
    AvailabilityProbe, ResourceAdmission, ResourceArbiter, ResourceOwner, ResourceRequest,
    desktop_resource_key,
};
use ochi_protocol::i18n::ErrorCode;
use ochi_protocol::ids::{ArtifactId, RunId, ThreadId, UserId};
use ochi_protocol::tools::ExecutionEnvironment;
use ochi_workspace::{RunScope, SKILL_BUNDLE_BYTES};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use tokio::io::{AsyncRead, AsyncReadExt};
use tokio_util::sync::CancellationToken;

use super::extensions::{ExtensionLock, control_workspace, extension_response, is_safe_segment};
use crate::error::{ApiError, ApiResult};
use crate::extractors::{AdminUser, SameOriginGuard};
use crate::state::AppState;
use ochi_engine::artifacts::ArtifactError;

// The control bridge's JSON limit includes the Base64 encoding and metadata.
const CONTROL_JSON_BYTES: usize = 44 << 20;
const PREPARE_TIMEOUT_MS: u32 = 120_000;
const MAX_PREPARE_TIMEOUT_MS: u32 = 600_000;

pub(super) async fn write_payload(
    state: &AppState,
    admin: &AdminUser,
    body: Bytes,
) -> ApiResult<Vec<u8>> {
    let mut fields: Map<String, Value> =
        serde_json::from_slice(&body).map_err(|_| ApiError::new(ErrorCode::BadRequest))?;
    if fields.contains_key("bundle_base64") || fields.contains_key("path") {
        return Err(ApiError::new(ErrorCode::BadRequest));
    }
    let artifact_id = match fields.remove("artifact_id") {
        Some(Value::String(id)) if !id.is_empty() => id
            .parse::<ArtifactId>()
            .map_err(|_| ApiError::new(ErrorCode::InvalidResourceId))?,
        None | Some(Value::Null) => {
            if let Some(source) = fields.get("source").and_then(Value::as_str)
                && !source.is_empty()
                && source != "inline"
                && !["https://", "http://", "git@", "ssh://"]
                    .iter()
                    .any(|prefix| source.starts_with(prefix))
            {
                return Err(ApiError::new(ErrorCode::BadRequest));
            }
            return Ok(body.to_vec());
        }
        Some(_) => return Err(ApiError::new(ErrorCode::InvalidResourceId)),
    };

    let record = state.store.get_artifact(admin.user.id, artifact_id).await?;
    if !record.artifact.path.starts_with("/data/files/uploads/") || record.storage_key.is_empty() {
        return Err(ApiError::new(ErrorCode::BadRequest));
    }
    let (file, size) = state
        .artifacts
        .open(&record.storage_key)
        .await
        .map_err(|err| {
            let code = match err {
                ArtifactError::NotFound => ErrorCode::NotFound,
                _ => ErrorCode::InternalError,
            };
            ApiError::new(code)
        })?;

    encode_archive(fields, file, size).await
}

async fn encode_archive(
    mut fields: Map<String, Value>,
    reader: impl AsyncRead + Unpin,
    size: u64,
) -> ApiResult<Vec<u8>> {
    let too_large = || ApiError::new(ErrorCode::PayloadTooLarge);
    let internal = |err: std::io::Error| super::internal("failed to encode skill archive", &err);
    if size > SKILL_BUNDLE_BYTES as u64 {
        return Err(too_large());
    }
    if size == 0 {
        return Err(ApiError::new(ErrorCode::BadRequest));
    }

    // An explicit source selects the bridge's reinstall branch on PATCH. An archive
    // replaces the old content, and must not inherit a previous repository's ref or subdir.
    fields.insert("source".to_owned(), Value::from("bundle"));
    fields.entry("ref").or_insert_with(|| Value::from(""));
    fields.entry("subdir").or_insert_with(|| Value::from(""));
    fields.remove("content");
    let mut body = serde_json::to_vec(&fields)
        .map_err(|err| super::internal("failed to serialize skill request", &err))?;
    body.pop();
    body.extend_from_slice(b",\"bundle_base64\":\"");
    let encoded_len = usize::try_from(size).map_err(|_| too_large())?.div_ceil(3) * 4;
    if body.len() + encoded_len + 2 > CONTROL_JSON_BYTES {
        return Err(too_large());
    }
    body.reserve_exact(encoded_len + 2);

    // Put each chunk straight into the JSON request. Only the bridge's encoded
    // payload is buffered in full, and the bridge never receives a disk path.
    let mut encoder = EncoderWriter::new(body, &STANDARD);
    let mut reader = reader.take(size + 1);
    let mut buffer = vec![0; 64 * 1024];
    let mut read = 0;
    loop {
        let count = reader.read(&mut buffer).await.map_err(internal)?;
        if count == 0 {
            break;
        }
        read += count as u64;
        if read > size {
            return Err(too_large());
        }
        encoder.write_all(&buffer[..count]).map_err(internal)?;
    }
    if read != size {
        return Err(ApiError::new(ErrorCode::InternalError));
    }
    let mut body = encoder.finish().map_err(internal)?;
    body.extend_from_slice(b"\"}");
    Ok(body)
}

#[derive(Deserialize, Serialize)]
struct Preparation {
    #[serde(skip_serializing)]
    user_id: Option<String>,
    command: String,
    #[serde(default = "prepare_timeout_ms")]
    timeout_ms: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    env: Option<std::collections::BTreeMap<String, String>>,
}

const fn prepare_timeout_ms() -> u32 {
    PREPARE_TIMEOUT_MS
}

pub(super) async fn prepare(
    State(state): State<AppState>,
    admin: AdminUser,
    _origin: SameOriginGuard,
    Extension(extensions): Extension<ExtensionLock>,
    Path(id): Path<String>,
    request: Request,
) -> ApiResult<Response> {
    if !is_safe_segment(&id) {
        return Err(ApiError::new(ErrorCode::InvalidResourceId));
    }
    let workspace = control_workspace(&state)?.clone();
    let body = Bytes::from_request(request, &state)
        .await
        .map_err(|_| ApiError::new(ErrorCode::PayloadTooLarge))?;
    let input: Preparation =
        serde_json::from_slice(&body).map_err(|_| ApiError::new(ErrorCode::BadRequest))?;
    if input.command.trim().is_empty() || input.timeout_ms > MAX_PREPARE_TIMEOUT_MS {
        return Err(ApiError::new(ErrorCode::BadRequest));
    }
    let user_id = match input.user_id.as_deref().filter(|id| !id.is_empty()) {
        Some(id) => id
            .parse::<UserId>()
            .map_err(|_| ApiError::new(ErrorCode::InvalidResourceId))?,
        None => admin.user.id,
    };
    let payload = serde_json::to_vec(&input)
        .map_err(|err| super::internal("failed to serialize preparation", &err))?;

    let catalog = extensions.0.lock_owned().await;
    if state.store.has_unfinished_runs(None).await? {
        return Err(ApiError::new(ErrorCode::WorkspaceBusy));
    }
    let account = state.engine.accounts().begin(user_id)?;
    state.store.get_user(user_id).await?;
    let computer_id = state
        .store
        .ensure_main_assistant(user_id)
        .await?
        .computer_id;

    let arbiter = state.engine.arbiter().clone();
    let run_id = RunId::new_v7();
    let thread_id = ThreadId::new_v7();
    let scope = RunScope {
        user_id: user_id.to_string(),
        workspace_id: computer_id.to_string(),
        session_id: Some(thread_id),
        run_id: Some(run_id),
        execution_environment: Some(ExecutionEnvironment::Desktop),
        ..Default::default()
    };
    let available: AvailabilityProbe = Arc::new({
        let workspace = workspace.clone();
        let computer_id = computer_id.clone();
        move || {
            let workspace = workspace.clone();
            let computer_id = computer_id.clone();
            Box::pin(async move {
                let jobs = tokio::time::timeout(
                    Duration::from_secs(2),
                    workspace.active_jobs(computer_id.as_str()),
                )
                .await
                .map_err(|_| {
                    ochi_workspace::WorkspaceError::Timeout("job activity".to_owned())
                })??;
                Ok(!jobs
                    .iter()
                    .any(|job| job.resource_claims.iter().any(|key| key == "desktop")))
            })
        }
    });
    let cancel = CancellationToken::new();
    let _cancel_on_disconnect = cancel.clone().drop_guard();

    // Cancel a pending admission when the request is dropped. Once dispatched, the
    // private Job must finish or drain before the account and desktop leases are released.
    tokio::spawn(async move {
        let (_catalog, _account) = (catalog, account);
        let admission = arbiter
            .acquire(ResourceRequest {
                owner: ResourceOwner::Run {
                    user_id,
                    thread_id,
                    run_id,
                },
                keys: vec![desktop_resource_key(&computer_id)],
                request_id: None,
                checkpoint_duration: None,
                no_checkpoint: true,
                guard: None,
                available: Some(available),
                on_state: None,
                cancel: cancel.clone(),
            })
            .await?;
        if cancel.is_cancelled() || !matches!(admission, ResourceAdmission::Granted { .. }) {
            release_preparation(&arbiter, run_id).await;
            return Err(ApiError::new(ErrorCode::ComputerWaitCancelled));
        }

        let result = workspace
            .extension_request(
                Some(&scope),
                None,
                &scope.user_id,
                Method::POST,
                &format!("skills/{id}/install"),
                Some(payload),
            )
            .await;
        if !matches!(
            tokio::time::timeout(Duration::from_secs(10), workspace.finish_run(&scope, false))
                .await,
            Ok(Ok(()))
        ) {
            tracing::warn!(%run_id, "could not finish Skill preparation workspace scope");
        }
        release_preparation(&arbiter, run_id).await;
        let (status, _, reply) = result?;
        Ok(extension_response(status, reply))
    })
    .await
    .map_err(|err| super::internal("skill preparation task failed", &err))?
}

/// Best-effort: the preparation's own outcome is what the caller needs.
async fn release_preparation(arbiter: &ResourceArbiter, run_id: RunId) {
    if let Err(err) = arbiter.release_run(run_id).await {
        tracing::warn!(%run_id, error = %err, "could not release the desktop lease");
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;
    use base64::Engine;
    use serde_json::json;

    #[tokio::test]
    async fn archive_payload_accepts_the_skill_limit_and_selects_replacement() {
        let size = SKILL_BUNDLE_BYTES as u64;
        let fields = Map::from_iter([
            ("enabled".to_owned(), json!(false)),
            ("source".to_owned(), json!("https://source.invalid/old")),
            ("content".to_owned(), json!("old SKILL.md")),
        ]);
        let body = encode_archive(fields, tokio::io::repeat(0xA5).take(size), size)
            .await
            .unwrap();
        assert!(body.len() > super::super::EXTENSION_BODY_MAX_BYTES);
        assert!(body.len() < CONTROL_JSON_BYTES);
        let json: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(json["source"], "bundle");
        assert_eq!(json["enabled"], false);
        assert_eq!(json["ref"], "");
        assert_eq!(json["subdir"], "");
        assert!(json.get("content").is_none());
        let archive = STANDARD
            .decode(json["bundle_base64"].as_str().unwrap())
            .unwrap();
        assert_eq!(archive.len(), SKILL_BUNDLE_BYTES);
        assert!(archive.iter().all(|byte| *byte == 0xA5));

        let oversized = encode_archive(Map::new(), tokio::io::empty(), size + 1)
            .await
            .unwrap_err();
        assert_eq!(oversized.code, ErrorCode::PayloadTooLarge);
    }
}
