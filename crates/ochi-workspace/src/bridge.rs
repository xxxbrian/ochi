//! Private workspace bridge HTTP client: scoped tool dispatch, interrupt-and-drain,
//! O(1)-memory streaming file transfers, owned job operations, and desktop VNC resolution.

use std::fmt;
use std::pin::Pin;
use std::sync::Arc;
use std::task::{Context, Poll};
use std::time::Duration;

use bytes::Bytes;
use futures_util::Stream;
use futures_util::stream::StreamExt;
use http::{HeaderMap, Method, StatusCode};
use ochi_protocol::ids::ThreadId;
use ochi_protocol::tools::ExecutionEnvironment;
use reqwest::header::{AUTHORIZATION, CONTENT_LENGTH, CONTENT_TYPE};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio_util::io::ReaderStream;
use tokio_util::sync::CancellationToken;
use tracing::warn;

use crate::catalog::{
    SkillsIndex, ToolDefinition, bot_definitions, compute_definitions,
    fetch_live_extension_definitions, fetch_skills_index, intrinsic_definitions,
    read_bounded_bytes,
};
use crate::config::{
    ADMIN_USER_ID, BRIDGE_ERROR_BYTES, BRIDGE_RESPONSE_BYTES, DESKTOP_VIEW_VNC_PORT,
    DESKTOP_VNC_PORT, TOOL_ENVELOPE_BYTES, compute_container_name, user_container_name,
};
use crate::docker::{JobActivity, JobInfo, new_random_hex};
use crate::error::{ToolArgumentError, WorkspaceError, WorkspaceResult};
use crate::gates::BorrowedWorkspace;
use crate::scope::{
    ExtensionAccess, RunScope, ToolCallContext, ToolResult, resolve_execution_scope,
};
use crate::{WorkspaceManager, WorkspaceManagerInner};

const STREAM_CHUNK_SIZE: usize = 64 * 1024;
const INTERRUPT_TIMEOUT: Duration = Duration::from_secs(5);
const JOB_LOOKUP_MAX_BYTES: usize = 1024 * 1024;
const LIFECYCLE_MAX_BYTES: usize = 256 * 1024;

#[derive(Deserialize)]
struct WireErrEnvelope {
    #[serde(default)]
    error: String,
}

#[derive(Deserialize)]
struct WireActivity {
    jobs: Option<Vec<JobInfo>>,
    active_calls: Option<i64>,
    idle_seconds: Option<f64>,
}

#[derive(Deserialize)]
struct WireLifecycleEnvelope {
    ok: bool,
    #[serde(default)]
    result: Value,
}

#[derive(Deserialize)]
struct WireSkillReadArg {
    #[serde(default)]
    id: String,
}

#[derive(Deserialize)]
struct WireToolEnvelope {
    #[serde(default)]
    ok: bool,
    #[serde(default)]
    result: Option<Value>,
    #[serde(default)]
    error: String,
    #[serde(default)]
    error_detail: Option<ToolArgumentError>,
    #[serde(default)]
    not_executed: bool,
    #[serde(default)]
    terminal: bool,
    #[serde(default)]
    uncertain: bool,
}

#[derive(Deserialize)]
struct WireLookupEnvelope {
    ok: bool,
    result: WireLookupResult,
}

#[derive(Deserialize)]
struct WireLookupResult {
    #[serde(default)]
    found: bool,
    #[serde(default)]
    job: Option<Value>,
}

#[derive(Deserialize)]
struct WireJobMeta {
    #[serde(default)]
    job_id: String,
    #[serde(default)]
    environment: Option<ExecutionEnvironment>,
}

/// Sized streaming body passed into [`WorkspaceManager::bridge_stream`] or [`WorkspaceManager::upload_file_stream`].
#[derive(Debug)]
pub struct StreamPayload<R> {
    pub reader: R,
    pub size: u64,
}

/// Conditional write options for [`WorkspaceManager::upload_file_stream`].
#[derive(Debug, Clone, Default)]
pub struct UploadOptions<'a> {
    pub if_missing: bool,
    pub if_digest: Option<&'a [String]>,
}

/// Response from a streaming `/file?...` request against the workspace bridge.
///
/// Retains the [`BorrowedWorkspace`] guard for the full lifetime of the stream so idle
/// reclamation cannot stop the container until the caller finishes or drops the stream.
pub struct BridgeStreamResponse {
    pub status: StatusCode,
    pub headers: HeaderMap,
    stream: Pin<Box<dyn Stream<Item = WorkspaceResult<Bytes>> + Send>>,
    _borrow: BorrowedWorkspace,
}

impl fmt::Debug for BridgeStreamResponse {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("BridgeStreamResponse")
            .field("status", &self.status)
            .field("headers", &self.headers)
            .finish_non_exhaustive()
    }
}

impl BridgeStreamResponse {
    /// Reads the next chunk from the bounded response stream.
    pub async fn next_chunk(&mut self) -> Option<WorkspaceResult<Bytes>> {
        self.stream.next().await
    }

    /// Streams all bytes into `writer` with O(1) memory overhead, returning total bytes written.
    pub async fn write_to<W: AsyncWrite + Unpin>(&mut self, mut writer: W) -> WorkspaceResult<u64> {
        let mut total = 0_u64;
        while let Some(chunk) = self.next_chunk().await {
            let bytes = chunk?;
            total = total.saturating_add(bytes.len() as u64);
            writer.write_all(&bytes).await?;
        }
        writer.flush().await?;
        Ok(total)
    }

    /// Consumes a short control/JSON reply from a file upload/error response (capped at 16 KiB).
    pub async fn read_reply_bytes(mut self) -> WorkspaceResult<Vec<u8>> {
        let mut buf = Vec::new();
        while let Some(chunk) = self.next_chunk().await {
            let bytes = chunk?;
            if buf.len().saturating_add(bytes.len()) > BRIDGE_ERROR_BYTES {
                return Err(WorkspaceError::PayloadTooLarge {
                    limit: BRIDGE_ERROR_BYTES as u64,
                });
            }
            buf.extend_from_slice(&bytes);
        }
        if self.status.is_client_error() || self.status.is_server_error() {
            return Err(parse_bridge_http_error(self.status, &buf));
        }
        Ok(buf)
    }
}

impl Stream for BridgeStreamResponse {
    type Item = WorkspaceResult<Bytes>;

    fn poll_next(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        self.stream.as_mut().poll_next(cx)
    }
}

/// Request parameters for explicit `files_copy` transfer between `compute` and `desktop`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CopyFileRequest {
    pub source_environment: ExecutionEnvironment,
    pub source_path: String,
    pub destination_environment: ExecutionEnvironment,
    pub destination_path: String,
    #[serde(default)]
    pub overwrite: bool,
}

/// Result returned by [`WorkspaceManager::upload_file_stream`] and [`WorkspaceManager::stage_file`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FileTransferReceipt {
    #[serde(default)]
    pub path: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub size: u64,
    #[serde(default)]
    pub source_conflict: bool,
    #[serde(default)]
    pub written: bool,
}

struct TempFileGuard {
    path: std::path::PathBuf,
}

impl Drop for TempFileGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.path);
    }
}

fn parse_bridge_http_error(status: StatusCode, body: &[u8]) -> WorkspaceError {
    let msg = serde_json::from_slice::<WireErrEnvelope>(body)
        .ok()
        .map(|e| e.error)
        .filter(|m| !m.is_empty())
        .unwrap_or_else(|| String::from_utf8_lossy(body).trim().to_owned());
    WorkspaceError::BridgeHttp {
        status: status.as_u16(),
        message: if msg.is_empty() {
            format!("workspace returned HTTP {}", status.as_u16())
        } else {
            msg
        },
    }
}

fn apply_scope_headers(
    mut req: reqwest::RequestBuilder,
    scope: Option<&RunScope>,
    access: Option<&ExtensionAccess>,
) -> WorkspaceResult<reqwest::RequestBuilder> {
    if let Some(s) = scope {
        req = req.header("X-Run-Scope", serde_json::to_string(s)?);
    }
    if let Some(ext) = access {
        ext.validate()?;
        req = req.header("X-Ochi-Extensions", serde_json::to_string(ext)?);
    }
    Ok(req)
}

impl WorkspaceManagerInner {
    fn auth_header_for(
        &self,
        scope: Option<&RunScope>,
        target_user_id: &str,
    ) -> WorkspaceResult<String> {
        let key = scope.map_or_else(
            || target_user_id.to_owned(),
            |s| s.workspace_key(target_user_id),
        );
        self.registry.bearer(&key)
    }

    pub(crate) async fn query_job_activity(
        &self,
        key: &str,
        address: &str,
    ) -> WorkspaceResult<JobActivity> {
        let raw = self
            .lifecycle_request(None, key, address, "/jobs/active", &serde_json::json!({}))
            .await?;

        let wire: WireActivity = serde_json::from_value(raw)?;
        let (Some(jobs), Some(active_calls), Some(idle_seconds)) =
            (wire.jobs, wire.active_calls, wire.idle_seconds)
        else {
            return Err(WorkspaceError::InvalidResponse(
                "invalid workspace job activity".to_owned(),
            ));
        };
        if active_calls < 0 || !idle_seconds.is_finite() || idle_seconds < 0.0 {
            return Err(WorkspaceError::InvalidResponse(
                "invalid workspace job activity".to_owned(),
            ));
        }
        Ok(JobActivity {
            jobs,
            active_calls,
            idle_seconds,
        })
    }

    pub(crate) async fn lifecycle_request(
        &self,
        scope: Option<&RunScope>,
        key: &str,
        address: &str,
        path: &str,
        body: &Value,
    ) -> WorkspaceResult<Value> {
        let url = format!("{}{}", address.trim_end_matches('/'), path);
        let mut req = self
            .bridge_client
            .post(&url)
            .timeout(self.config.bridge_timeout)
            .header(CONTENT_TYPE, "application/json")
            .header(AUTHORIZATION, self.registry.bearer(key)?)
            .json(body);
        req = apply_scope_headers(req, scope, None)?;

        let resp = req.send().await?;
        let status = resp.status();
        if status != reqwest::StatusCode::OK {
            return Err(WorkspaceError::BridgeHttp {
                status: status.as_u16(),
                message: format!("workspace lifecycle HTTP {}", status.as_u16()),
            });
        }
        let raw = read_bounded_bytes(resp, LIFECYCLE_MAX_BYTES).await?;
        let envelope: WireLifecycleEnvelope = serde_json::from_slice(&raw)?;
        if !envelope.ok {
            return Err(WorkspaceError::InvalidResponse(
                "workspace lifecycle request failed".to_owned(),
            ));
        }
        Ok(envelope.result)
    }

    /// Asks the bridge to stop the run's in-flight call. Best effort: the call itself is still
    /// awaited and reports the outcome.
    async fn send_interrupt(&self, address: &str, scope: &RunScope, target_user_id: &str) {
        if let Err(error) = self.try_interrupt(address, scope, target_user_id).await {
            warn!(%error, "failed to interrupt workspace call");
        }
    }

    async fn try_interrupt(
        &self,
        address: &str,
        scope: &RunScope,
        target_user_id: &str,
    ) -> WorkspaceResult<()> {
        let url = format!("{}/runs/interrupt", address.trim_end_matches('/'));
        let req = self
            .bridge_client
            .post(&url)
            .timeout(INTERRUPT_TIMEOUT)
            .header(CONTENT_TYPE, "application/json")
            .header(
                AUTHORIZATION,
                self.auth_header_for(Some(scope), target_user_id)?,
            )
            .body("{}");
        apply_scope_headers(req, Some(scope), None)?
            .send()
            .await?
            .error_for_status()?;
        Ok(())
    }
}

impl WorkspaceManager {
    /// Returns the currently advertised tool definitions for `user_id` under `scope` and `access`.
    ///
    /// Never provisions or starts a Docker container; reads live extension definitions only from
    /// already-running bridges and fails closed if metadata cannot verify extension status.
    pub async fn definitions(
        &self,
        user_id: &str,
        scope: Option<&RunScope>,
        access: Option<&ExtensionAccess>,
    ) -> WorkspaceResult<Vec<ToolDefinition>> {
        let mut defs = intrinsic_definitions()?;
        if let Some(s) = scope {
            if s.compute_only {
                return Ok(compute_definitions(&defs));
            }
            if s.bot {
                defs = bot_definitions(&defs);
            }
        }
        let live_ext = fetch_live_extension_definitions(
            &self.inner.bridge_client,
            &self.inner.catalog,
            &self.inner.schemas,
            |id| self.inner.resolve_catalog_address(id),
            user_id,
            scope,
            access,
        )
        .await;
        defs.extend(live_ext);
        Ok(defs)
    }

    /// Reads the bounded Skills catalog index from an already-running workspace or control bridge.
    ///
    /// Never provisions a container and denies `compute_only` scopes.
    pub async fn skills_index(
        &self,
        user_id: &str,
        scope: Option<&RunScope>,
        access: Option<&ExtensionAccess>,
    ) -> WorkspaceResult<SkillsIndex> {
        fetch_skills_index(
            &self.inner.bridge_client,
            |id| self.inner.resolve_catalog_address(id),
            user_id,
            scope,
            access,
        )
        .await
    }

    /// Borrows the user's persistent desktop container without selecting tabs or starting a browser.
    pub async fn borrow_desktop(
        &self,
        scope: Option<&RunScope>,
        user_id: &str,
    ) -> WorkspaceResult<BorrowedWorkspace> {
        self.inner.borrow(scope, user_id).await
    }

    /// Returns the private WebSocket URL while the caller holds the desktop borrow.
    pub fn desktop_ws_url(&self, desktop: &BorrowedWorkspace, control: bool) -> String {
        let container = user_container_name(desktop.key());
        let host = self.inner.config.container_hostname(&container);
        let port = if control {
            DESKTOP_VNC_PORT
        } else {
            DESKTOP_VIEW_VNC_PORT
        };
        format!("ws://{host}:{port}/websockify")
    }

    /// Performs a bounded non-file control RPC against the private bridge (`Bridge` equivalent).
    ///
    /// Refuses `/file?` routes (which must use [`Self::bridge_stream`]) and caps response payloads
    /// at [`BRIDGE_RESPONSE_BYTES`] (34 MiB).
    pub async fn bridge_request(
        &self,
        scope: Option<&RunScope>,
        access: Option<&ExtensionAccess>,
        user_id: &str,
        method: Method,
        path: &str,
        body: Option<Vec<u8>>,
    ) -> WorkspaceResult<(StatusCode, HeaderMap, Vec<u8>)> {
        if path.starts_with("/file?") {
            return Err(WorkspaceError::InvalidInput(
                "workspace files require streaming I/O".to_owned(),
            ));
        }

        let borrow = self
            .inner
            .borrow(scope, user_id)
            .await
            .map_err(WorkspaceError::not_executed)?;

        let url = format!("{}{}", borrow.address().trim_end_matches('/'), path);
        let content_type = if path.starts_with("/extensions/") {
            "application/json"
        } else {
            "application/octet-stream"
        };

        let mut req = self
            .inner
            .bridge_client
            .request(method, &url)
            .timeout(self.inner.config.bridge_timeout)
            .header(CONTENT_TYPE, content_type)
            .header(AUTHORIZATION, self.inner.auth_header_for(scope, user_id)?);
        req = apply_scope_headers(req, scope, access).map_err(WorkspaceError::not_executed)?;
        if let Some(bytes) = body {
            req = req.header(CONTENT_LENGTH, bytes.len()).body(bytes);
        } else {
            req = req.header(CONTENT_LENGTH, 0_u64);
        }

        let resp = req.send().await?;
        let status = resp.status();
        let headers = resp.headers().clone();
        let raw = read_bounded_bytes(resp, BRIDGE_RESPONSE_BYTES).await?;
        drop(borrow);
        Ok((status, headers, raw))
    }

    /// Streams raw file bytes (`PUT` or `GET` `/file?...`) with O(1) memory footprint and
    /// `OCHI_MAX_FILE_BYTES` enforcement.
    ///
    /// Keeps the workspace borrowed until the returned [`BridgeStreamResponse`] is dropped.
    pub async fn bridge_stream<R>(
        &self,
        scope: Option<&RunScope>,
        access: Option<&ExtensionAccess>,
        user_id: &str,
        method: Method,
        path: &str,
        payload: Option<StreamPayload<R>>,
    ) -> WorkspaceResult<BridgeStreamResponse>
    where
        R: AsyncRead + Send + Unpin + 'static,
    {
        if !path.starts_with("/file?") {
            return Err(WorkspaceError::InvalidInput(
                "streaming I/O is restricted to workspace files".to_owned(),
            ));
        }
        let max_bytes = self.inner.config.max_file_bytes;
        if let Some(ref p) = payload
            && p.size > max_bytes
        {
            return Err(WorkspaceError::PayloadTooLarge { limit: max_bytes });
        }

        let borrow = self
            .inner
            .borrow(scope, user_id)
            .await
            .map_err(WorkspaceError::not_executed)?;

        let url = format!("{}{}", borrow.address().trim_end_matches('/'), path);
        let mut req = self
            .inner
            .stream_client
            .request(method.clone(), &url)
            .header(CONTENT_TYPE, "application/octet-stream")
            .header(AUTHORIZATION, self.inner.auth_header_for(scope, user_id)?);
        req = apply_scope_headers(req, scope, access).map_err(WorkspaceError::not_executed)?;

        if let Some(p) = payload {
            // `bridge.py` requires an exact `Content-Length` header and forbids chunked transfer.
            let limited = p.reader.take(p.size);
            let stream = ReaderStream::with_capacity(limited, STREAM_CHUNK_SIZE);
            req = req
                .header(CONTENT_LENGTH, p.size)
                .body(reqwest::Body::wrap_stream(stream));
        } else if method == Method::PUT {
            req = req.header(CONTENT_LENGTH, 0_u64);
        }

        // Bound only the initial connection + response-header exchange so 1 GiB streams can finish.
        let resp = tokio::time::timeout(self.inner.config.bridge_header_timeout, req.send())
            .await
            .map_err(|_| {
                WorkspaceError::Timeout("workspace file bridge header timeout".to_owned())
            })??;

        let status = resp.status();
        let headers = resp.headers().clone();

        if status.as_u16() < 400
            && method == Method::GET
            && let Some(content_len) = resp.content_length()
            && content_len > max_bytes
        {
            return Err(WorkspaceError::PayloadTooLarge { limit: max_bytes });
        }

        let stream = resp.bytes_stream();
        let bounded = futures_util::stream::unfold(
            (stream, 0_u64, max_bytes),
            |(mut inner, mut seen, limit)| async move {
                match inner.next().await {
                    Some(Ok(chunk)) => {
                        seen = seen.saturating_add(chunk.len() as u64);
                        if seen > limit {
                            Some((
                                Err(WorkspaceError::PayloadTooLarge { limit }),
                                (inner, seen, limit),
                            ))
                        } else {
                            Some((Ok(chunk), (inner, seen, limit)))
                        }
                    }
                    Some(Err(err)) => Some((Err(WorkspaceError::Http(err)), (inner, seen, limit))),
                    None => None,
                }
            },
        );

        Ok(BridgeStreamResponse {
            status,
            headers,
            stream: Box::pin(bounded),
            _borrow: borrow,
        })
    }

    /// Streams a file upload (`PUT /file?...`) from an [`AsyncRead`] source in O(1) memory.
    pub async fn upload_file_stream<R>(
        &self,
        scope: Option<&RunScope>,
        user_id: &str,
        dest_path: &str,
        opts: UploadOptions<'_>,
        payload: StreamPayload<R>,
    ) -> WorkspaceResult<FileTransferReceipt>
    where
        R: AsyncRead + Send + Unpin + 'static,
    {
        let route = {
            let mut ser = url::form_urlencoded::Serializer::new(String::new());
            ser.append_pair("path", dest_path);
            if opts.if_missing {
                ser.append_pair("if_missing", "1");
            }
            if let Some(digests) = opts.if_digest {
                ser.append_pair("if_digest", &digests.join(","));
            }
            format!("/file?{}", ser.finish())
        };
        let stream = self
            .bridge_stream(scope, None, user_id, Method::PUT, &route, Some(payload))
            .await?;
        let raw = stream.read_reply_bytes().await?;
        let receipt: FileTransferReceipt = serde_json::from_slice(&raw)?;
        Ok(receipt)
    }

    /// Opens a streaming file download (`GET /file?path=...`) in O(1) memory.
    pub async fn download_file_stream(
        &self,
        scope: Option<&RunScope>,
        user_id: &str,
        path: &str,
    ) -> WorkspaceResult<BridgeStreamResponse> {
        let route = {
            let mut ser = url::form_urlencoded::Serializer::new(String::new());
            ser.append_pair("path", path);
            format!("/file?{}", ser.finish())
        };
        let stream = self
            .bridge_stream(
                scope,
                None,
                user_id,
                Method::GET,
                &route,
                Option::<StreamPayload<tokio::io::Empty>>::None,
            )
            .await?;
        if stream.status.is_client_error() || stream.status.is_server_error() {
            let err = match stream.read_reply_bytes().await {
                Err(err) => err,
                Ok(_) => WorkspaceError::BridgeHttp {
                    status: StatusCode::BAD_GATEWAY.as_u16(),
                    message: "unexpected error status during download".to_owned(),
                },
            };
            return Err(err);
        }
        Ok(stream)
    }

    /// Stages a file into the workspace if missing (`PUT /file?if_missing=1&path=...`).
    pub async fn stage_file<R>(
        &self,
        scope: Option<&RunScope>,
        user_id: &str,
        dest_path: &str,
        payload: StreamPayload<R>,
    ) -> WorkspaceResult<FileTransferReceipt>
    where
        R: AsyncRead + Send + Unpin + 'static,
    {
        self.upload_file_stream(
            scope,
            user_id,
            dest_path,
            UploadOptions {
                if_missing: true,
                if_digest: None,
            },
            payload,
        )
        .await
    }

    /// Copies one file explicitly between `compute` and `desktop` environments using a bounded
    /// temporary file stream (O(1) memory) without publishing an artifact.
    pub async fn copy_file(
        &self,
        ctx: &ToolCallContext,
        user_id: &str,
        req: &CopyFileRequest,
    ) -> WorkspaceResult<ToolResult> {
        if req.source_environment == req.destination_environment {
            return Err(WorkspaceError::not_executed_msg(
                "files_copy requires different source and destination environments",
            ));
        }
        if ctx.scope.bot {
            return Err(WorkspaceError::not_executed_msg(
                "this Bot uses its dedicated Computer and does not support files_copy",
            ));
        }
        if ctx.scope.session_id.is_none() {
            return Err(WorkspaceError::not_executed_msg(
                "files_copy requires a conversation scope",
            ));
        }

        let mut source_scope = ctx.scope.clone();
        source_scope.execution_environment = Some(req.source_environment);
        source_scope.compute_only = req.source_environment == ExecutionEnvironment::Compute;

        let mut dest_scope = ctx.scope.clone();
        dest_scope.execution_environment = Some(req.destination_environment);
        dest_scope.compute_only = req.destination_environment == ExecutionEnvironment::Compute;

        let mut download = self
            .download_file_stream(Some(&source_scope), user_id, &req.source_path)
            .await
            .map_err(WorkspaceError::not_executed)?;

        let temp_path = std::env::temp_dir().join(format!("ochi-copy-{}", new_random_hex(12)));
        let _temp_guard = TempFileGuard {
            path: temp_path.clone(),
        };
        let mut temp_file = tokio::fs::File::create(&temp_path)
            .await
            .map_err(|err| WorkspaceError::not_executed(err.into()))?;
        let size = download
            .write_to(&mut temp_file)
            .await
            .map_err(WorkspaceError::not_executed)?;
        drop(download);
        drop(temp_file);

        if size > self.inner.config.max_file_bytes {
            return Err(WorkspaceError::not_executed(
                WorkspaceError::PayloadTooLarge {
                    limit: self.inner.config.max_file_bytes,
                },
            ));
        }

        if let Some(guard) = &ctx.dispatch_guard {
            guard.mark_dispatched().await?;
        }

        let read_file = tokio::fs::File::open(&temp_path).await?;
        let route = {
            let mut ser = url::form_urlencoded::Serializer::new(String::new());
            ser.append_pair("path", &req.destination_path);
            if !req.overwrite {
                ser.append_pair("if_missing", "1");
            }
            format!("/file?{}", ser.finish())
        };

        let stream = self
            .bridge_stream(
                Some(&dest_scope),
                None,
                user_id,
                Method::PUT,
                &route,
                Some(StreamPayload {
                    reader: read_file,
                    size,
                }),
            )
            .await?;
        let status = stream.status;
        let raw = match stream.read_reply_bytes().await {
            Ok(bytes) => bytes,
            Err(err) => {
                if matches!(status.as_u16(), 400 | 403 | 404 | 413) {
                    return Err(WorkspaceError::not_executed(err));
                }
                return Err(err);
            }
        };

        let mut result: Map<String, Value> = serde_json::from_slice(&raw).map_err(|_| {
            WorkspaceError::InvalidResponse(
                "workspace returned an invalid file transfer result".to_owned(),
            )
        })?;
        result.insert(
            "source_environment".to_owned(),
            serde_json::to_value(req.source_environment)?,
        );
        result.insert(
            "destination_environment".to_owned(),
            serde_json::to_value(req.destination_environment)?,
        );
        result.insert(
            "source_path".to_owned(),
            Value::String(req.source_path.clone()),
        );
        let written = result.get("written").and_then(Value::as_bool) != Some(false);
        let message = if written {
            "The selected file was copied. No artifact was published."
        } else {
            "The destination already exists and was preserved. The source file was not copied. Use overwrite only if replacing it is intended."
        };
        result.insert("message".to_owned(), Value::String(message.to_owned()));

        Ok(ToolResult {
            output: serde_json::to_string(&result)?,
            ..Default::default()
        })
    }

    /// Dispatches a scoped tool invocation to the appropriate container (`workspace`, `compute`,
    /// or `control`), enforcing extension allowlists, strict schema validation, dispatch guard
    /// persistence, and interrupt-and-drain cancellation semantics.
    pub async fn call_tool(
        &self,
        mut ctx: ToolCallContext,
        user_id: &str,
        name: &str,
        raw_args: &[u8],
    ) -> WorkspaceResult<ToolResult> {
        let is_extension_call = matches!(name, "skills_list" | "skills_read" | "tool_search")
            || name.starts_with("mcp_");
        if is_extension_call {
            if ctx.scope.run_id.is_some() && ctx.extension_access.is_none() {
                return Err(WorkspaceError::not_executed(
                    WorkspaceError::PermissionDenied(
                        "extension access has not been resolved for this user".to_owned(),
                    ),
                ));
            }
            if name == "skills_read"
                && let Some(access) = &ctx.extension_access
                && let Ok(arg) = serde_json::from_slice::<WireSkillReadArg>(raw_args)
                && !access.allows_skill(&arg.id)
            {
                return Err(WorkspaceError::not_executed(
                    WorkspaceError::PermissionDenied(
                        "skill is unavailable or disabled for this user".to_owned(),
                    ),
                ));
            }
        }

        let definitions = self
            .definitions(user_id, Some(&ctx.scope), ctx.extension_access.as_ref())
            .await
            .map_err(WorkspaceError::not_executed)?;

        let definition = definitions
            .iter()
            .find(|def| def.name == name)
            .ok_or_else(|| {
                WorkspaceError::not_executed_msg("tool is unavailable or has not been discovered")
            })?;

        self.inner
            .schemas
            .validate_arguments(&definition.name, &definition.parameters, raw_args)
            .map_err(|err| WorkspaceError::not_executed(err.into()))?;

        ctx.scope = resolve_execution_scope(ctx.scope, name, raw_args)?;

        let target_id = if name == "tool_search" || name.starts_with("mcp_") {
            ADMIN_USER_ID
        } else {
            user_id
        };

        let borrow = self
            .inner
            .borrow(Some(&ctx.scope), target_id)
            .await
            .map_err(WorkspaceError::not_executed)?;

        if ctx
            .cancel
            .as_ref()
            .is_some_and(CancellationToken::is_cancelled)
        {
            return Err(WorkspaceError::not_executed(WorkspaceError::Cancelled));
        }

        let interruptible =
            name == "exec" || name.starts_with("browser_") || name.starts_with("computer_");
        if interruptible && ctx.scope.run_id.is_some() {
            ctx.scope.operation_id = new_random_hex(16);
        }

        let escaped_name: String = url::form_urlencoded::byte_serialize(name.as_bytes()).collect();
        let url = format!(
            "{}/tools/{escaped_name}",
            borrow.address().trim_end_matches('/')
        );
        let req = self
            .inner
            .bridge_client
            .post(&url)
            .timeout(self.inner.config.bridge_timeout)
            .header(CONTENT_TYPE, "application/json")
            .header(
                AUTHORIZATION,
                self.inner
                    .auth_header_for(Some(&ctx.scope), target_id)
                    .map_err(WorkspaceError::not_executed)?,
            )
            .body(raw_args.to_vec());
        let req = apply_scope_headers(req, Some(&ctx.scope), ctx.extension_access.as_ref())
            .map_err(WorkspaceError::not_executed)?;

        if let Some(guard) = &ctx.dispatch_guard {
            guard.mark_dispatched().await?;
        }

        // Keep awaiting the in-flight bridge call even after cancellation fires so the
        // container drains the interrupted operation before `borrow` releases the desktop.
        let resp = if interruptible && ctx.scope.run_id.is_some() {
            if let Some(cancel) = ctx.cancel.clone() {
                let inner = Arc::clone(&self.inner);
                let interrupt_scope = ctx.scope.clone();
                let address = borrow.address().to_owned();
                let target_owned = target_id.to_owned();
                let watcher = tokio::spawn(async move {
                    cancel.cancelled().await;
                    inner
                        .send_interrupt(&address, &interrupt_scope, &target_owned)
                        .await;
                });
                let result = req.send().await;
                watcher.abort();
                result?
            } else {
                req.send().await?
            }
        } else {
            req.send().await?
        };

        let status = resp.status();
        let raw_envelope = read_bounded_bytes(resp, TOOL_ENVELOPE_BYTES).await?;
        drop(borrow);

        let envelope: WireToolEnvelope = serde_json::from_slice(&raw_envelope)?;
        if !envelope.ok {
            if let Some(detail) = envelope.error_detail {
                return Err(WorkspaceError::not_executed(WorkspaceError::Validation(
                    detail,
                )));
            }
            let msg = if envelope.error.is_empty() {
                format!("workspace returned HTTP {}", status.as_u16())
            } else {
                envelope.error
            };
            if envelope.not_executed || matches!(status.as_u16(), 400 | 403 | 404) {
                return Err(WorkspaceError::not_executed(WorkspaceError::BridgeHttp {
                    status: status.as_u16(),
                    message: msg,
                }));
            }
            if envelope.terminal && !envelope.uncertain {
                return Err(WorkspaceError::ToolFailed(msg));
            }
            return Err(WorkspaceError::UncertainOutcome(msg));
        }

        let Some(mut result_val) = envelope.result.filter(|v| !v.is_null()) else {
            return Err(WorkspaceError::InvalidResponse(
                "workspace returned an invalid tool result".to_owned(),
            ));
        };
        if status != reqwest::StatusCode::OK {
            return Err(WorkspaceError::InvalidResponse(
                "workspace returned an invalid tool result".to_owned(),
            ));
        }

        if name == "tool_search" {
            let encoded_result = serde_json::to_vec(&result_val)?;
            result_val = self.inner.catalog.record_discovery(
                Some(&ctx.scope),
                user_id,
                &encoded_result,
                &self.inner.schemas,
            )?;
        }

        let mut screenshot = None;
        if let Some(obj) = result_val.as_object_mut() {
            if let Some(nested_img) = obj.get_mut("image").and_then(Value::as_object_mut) {
                let mime = nested_img
                    .get("mime_type")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_owned();
                let data = nested_img
                    .remove("data")
                    .and_then(|v| v.as_str().map(str::to_owned))
                    .unwrap_or_default();
                if !data.is_empty() {
                    screenshot = Some(format!("data:{mime};base64,{data}"));
                }
            } else if obj
                .get("data")
                .and_then(Value::as_str)
                .is_some_and(|s| !s.is_empty())
            {
                let mime = obj
                    .get("mime_type")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_owned();
                let data = obj
                    .remove("data")
                    .and_then(|v| v.as_str().map(str::to_owned))
                    .unwrap_or_default();
                if !data.is_empty() {
                    screenshot = Some(format!("data:{mime};base64,{data}"));
                }
            }
        }

        Ok(ToolResult {
            output: serde_json::to_string(&result_val)?,
            screenshot,
            replan: false,
            not_executed: false,
        })
    }

    /// Queries the bridge's authoritative running-job registry without creating or starting a container.
    pub async fn active_jobs(&self, computer_or_user_id: &str) -> WorkspaceResult<Vec<JobInfo>> {
        let name = user_container_name(computer_or_user_id);
        let Some(address) = self
            .inner
            .existing_bridge(&name, computer_or_user_id)
            .await?
        else {
            return Ok(Vec::new());
        };
        let state = self
            .inner
            .query_job_activity(computer_or_user_id, &address)
            .await?;
        Ok(state.jobs)
    }

    /// Queries `POST /jobs/by-occurrence` on the target environment bridge to recover an
    /// already-dispatched `exec` job receipt without respawning an uncertain command.
    pub async fn lookup_job_by_occurrence(
        &self,
        scope: &RunScope,
        occurrence: &str,
    ) -> WorkspaceResult<Option<ToolResult>> {
        if scope.user_id.is_empty()
            || scope.session_id.is_none()
            || scope.run_id.is_none()
            || occurrence.is_empty()
        {
            return Ok(None);
        }

        let mut target = scope.clone();
        target.operation_id.clear();
        let target_env = target.execution_environment.unwrap_or({
            if target.compute_only && !target.bot {
                ExecutionEnvironment::Compute
            } else {
                ExecutionEnvironment::Desktop
            }
        });
        target.execution_environment = Some(target_env);
        target.compute_only = target_env == ExecutionEnvironment::Compute;

        let borrow = self.inner.borrow(Some(&target), &target.user_id).await?;
        let url = format!(
            "{}/jobs/by-occurrence",
            borrow.address().trim_end_matches('/')
        );
        let req_body = serde_json::json!({
            "occurrence": occurrence,
            "environment": target_env,
        });
        let req = self
            .inner
            .bridge_client
            .post(&url)
            .timeout(self.inner.config.bridge_timeout)
            .header(CONTENT_TYPE, "application/json")
            .header(
                AUTHORIZATION,
                self.inner.auth_header_for(Some(&target), &target.user_id)?,
            )
            .json(&req_body);
        let req = apply_scope_headers(req, Some(&target), None)?;
        let resp = req.send().await?;
        let status = resp.status();
        if status != reqwest::StatusCode::OK {
            return Err(WorkspaceError::BridgeHttp {
                status: status.as_u16(),
                message: format!("workspace job lookup HTTP {}", status.as_u16()),
            });
        }
        let raw = read_bounded_bytes(resp, JOB_LOOKUP_MAX_BYTES).await?;
        drop(borrow);

        let envelope: WireLookupEnvelope = serde_json::from_slice(&raw)?;
        if !envelope.ok || !envelope.result.found {
            return Ok(None);
        }
        let Some(job_val) = envelope.result.job else {
            return Ok(None);
        };
        let Ok(meta) = serde_json::from_value::<WireJobMeta>(job_val.clone()) else {
            return Ok(None);
        };
        if meta.job_id.is_empty() || meta.environment != Some(target_env) {
            return Ok(None);
        }
        Ok(Some(ToolResult {
            output: serde_json::to_string(&job_val)?,
            ..Default::default()
        }))
    }

    /// Notifies running containers (desktop and/or compute) that a run has finished (`POST /runs/finish`).
    ///
    /// Never creates or starts stopped containers.
    pub async fn finish_run(&self, scope: &RunScope, cancel_services: bool) -> WorkspaceResult<()> {
        let mut base = scope.clone();
        base.operation_id.clear();
        let targets: &[bool] = if base.bot { &[false] } else { &[false, true] };
        let mut errs = Vec::new();
        for &compute in targets {
            let mut current = base.clone();
            current.compute_only = compute;
            current.execution_environment = Some(if compute {
                ExecutionEnvironment::Compute
            } else {
                ExecutionEnvironment::Desktop
            });
            let (key, name) = if compute {
                // Only a conversation scope has an isolated compute container.
                let Some(session) = current.session_id else {
                    continue;
                };
                let c = compute_container_name(&current.user_id, session);
                (c.clone(), c)
            } else {
                let cid = current.computer_id().to_owned();
                let n = user_container_name(&cid);
                (cid, n)
            };

            match self.inner.existing_bridge(&name, &key).await {
                Ok(Some(address)) => {
                    if let Err(err) = self
                        .inner
                        .lifecycle_request(
                            Some(&current),
                            &key,
                            &address,
                            "/runs/finish",
                            &serde_json::json!({ "cancel_services": cancel_services }),
                        )
                        .await
                    {
                        errs.push(err.to_string());
                    }
                }
                Ok(None) => {}
                Err(err) => errs.push(err.to_string()),
            }
        }
        if errs.is_empty() {
            Ok(())
        } else {
            Err(WorkspaceError::InvalidResponse(errs.join("; ")))
        }
    }

    /// Cancels all jobs owned by `session_id` across both the persistent workspace and isolated compute
    /// without starting stopped containers.
    pub async fn cancel_session_jobs(
        &self,
        user_id: &str,
        session_id: ThreadId,
        computer_id: Option<&str>,
    ) -> WorkspaceResult<()> {
        let mut errs = Vec::new();
        for compute in [false, true] {
            if let Err(err) = self
                .cancel_target_jobs(user_id, session_id, computer_id, compute)
                .await
            {
                errs.push(err.to_string());
            }
        }
        if errs.is_empty() {
            Ok(())
        } else {
            Err(WorkspaceError::InvalidResponse(errs.join("; ")))
        }
    }

    /// Cancels only persistent desktop jobs for `session_id`; isolated computation continues.
    pub async fn cancel_computer_jobs(
        &self,
        user_id: &str,
        session_id: ThreadId,
        computer_id: Option<&str>,
    ) -> WorkspaceResult<()> {
        self.cancel_target_jobs(user_id, session_id, computer_id, false)
            .await
    }

    async fn cancel_target_jobs(
        &self,
        user_id: &str,
        session_id: ThreadId,
        computer_id: Option<&str>,
        compute: bool,
    ) -> WorkspaceResult<()> {
        let mut scope = RunScope {
            user_id: user_id.to_owned(),
            session_id: Some(session_id),
            workspace_id: computer_id.unwrap_or(user_id).to_owned(),
            compute_only: compute,
            execution_environment: Some(if compute {
                ExecutionEnvironment::Compute
            } else {
                ExecutionEnvironment::Desktop
            }),
            ..Default::default()
        };
        if compute {
            scope.workspace_id = user_id.to_owned();
        }
        let (key, name) = if compute {
            let c = compute_container_name(user_id, session_id);
            (c.clone(), c)
        } else {
            let cid = scope.computer_id().to_owned();
            let n = user_container_name(&cid);
            (cid, n)
        };
        let Some(address) = self.inner.existing_bridge(&name, &key).await? else {
            return Ok(());
        };
        self.inner
            .lifecycle_request(
                Some(&scope),
                &key,
                &address,
                "/jobs/cancel-session",
                &serde_json::json!({}),
            )
            .await?;
        Ok(())
    }

    /// Routes an administrator extension management call to `/extensions/{relative_path}` on the
    /// singleton control container (or a user workspace for `/install`).
    pub async fn extension_request(
        &self,
        scope: Option<&RunScope>,
        access: Option<&ExtensionAccess>,
        target_user_id: &str,
        method: Method,
        relative_path: &str,
        body: Option<Vec<u8>>,
    ) -> WorkspaceResult<(StatusCode, HeaderMap, Vec<u8>)> {
        let trimmed = relative_path.trim_start_matches('/');
        let route = format!("/extensions/{trimmed}");
        self.bridge_request(scope, access, target_user_id, method, &route, body)
            .await
    }

    /// Publishes an immutable copy of a workspace file via `POST /publish`.
    pub async fn publish_file(
        &self,
        scope: &RunScope,
        user_id: &str,
        path: &str,
    ) -> WorkspaceResult<Value> {
        let body = serde_json::to_vec(&serde_json::json!({ "path": path }))?;
        let (status, _, raw) = self
            .bridge_request(
                Some(scope),
                None,
                user_id,
                Method::POST,
                "/publish",
                Some(body),
            )
            .await?;
        if status.is_client_error() || status.is_server_error() {
            return Err(parse_bridge_http_error(status, &raw));
        }
        Ok(serde_json::from_slice(&raw)?)
    }

    /// Initializes the working directory inside the target workspace (`POST /workspace/init`).
    pub async fn init_workspace(&self, scope: &RunScope, user_id: &str) -> WorkspaceResult<Value> {
        let (status, _, raw) = self
            .bridge_request(
                Some(scope),
                None,
                user_id,
                Method::POST,
                "/workspace/init",
                Some(b"{}".to_vec()),
            )
            .await?;
        if status.is_client_error() || status.is_server_error() {
            return Err(parse_bridge_http_error(status, &raw));
        }
        Ok(serde_json::from_slice(&raw)?)
    }

    /// Activates the desktop browser/display state (`POST /desktop/activate`).
    pub async fn activate_desktop(
        &self,
        scope: &RunScope,
        user_id: &str,
    ) -> WorkspaceResult<Value> {
        let (status, _, raw) = self
            .bridge_request(
                Some(scope),
                None,
                user_id,
                Method::POST,
                "/desktop/activate",
                Some(b"{}".to_vec()),
            )
            .await?;
        if status.is_client_error() || status.is_server_error() {
            return Err(parse_bridge_http_error(status, &raw));
        }
        Ok(serde_json::from_slice(&raw)?)
    }
}
