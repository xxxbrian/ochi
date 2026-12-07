#![allow(dead_code)]

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::convert::Infallible;
use std::future::Future;
use std::net::SocketAddr;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use bytes::Bytes;
use futures_util::StreamExt;
use http::{HeaderMap, Method, Request, Response, StatusCode};
use http_body_util::{BodyExt, Full, StreamBody};
use hyper::body::{Frame, Incoming};
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper_util::rt::TokioIo;
use ochi_protocol::ids::ThreadId;
use ochi_protocol::tools::WorkspaceMode;
use ochi_workspace::{
    CONTRACT_JSON, DOCKER_API_VERSION, DispatchGuard, WorkspaceConfig, WorkspaceManager,
    WorkspaceResult, contract_sha256,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::net::TcpListener;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

pub type TestResult = Result<(), Box<dyn std::error::Error + Send + Sync>>;
pub type RespBody = http_body_util::combinators::BoxBody<Bytes, Infallible>;
pub type HandlerFuture = Pin<Box<dyn Future<Output = Response<RespBody>> + Send>>;

/// The conversation shared by test scopes and their compute containers.
pub const SESSION: ThreadId = ThreadId::from_uuid(Uuid::from_u128(1));

/// Records whether a call crossed the dispatch boundary.
#[derive(Debug, Default)]
pub struct RecordingGuard(AtomicBool);

impl RecordingGuard {
    pub fn is_dispatched(&self) -> bool {
        self.0.load(Ordering::SeqCst)
    }
}

#[async_trait::async_trait]
impl DispatchGuard for RecordingGuard {
    async fn mark_dispatched(&self) -> WorkspaceResult<()> {
        self.0.store(true, Ordering::SeqCst);
        Ok(())
    }
}

pub fn full_body(bytes: impl Into<Bytes>) -> RespBody {
    Full::new(bytes.into()).boxed()
}

pub fn json_response(status: StatusCode, value: &Value) -> Response<RespBody> {
    let raw = serde_json::to_vec(value).unwrap_or_default();
    Response::builder()
        .status(status)
        .header("content-type", "application/json")
        .body(full_body(raw))
        .unwrap_or_else(|_| Response::new(full_body(Bytes::new())))
}

pub fn empty_response(status: StatusCode) -> Response<RespBody> {
    Response::builder()
        .status(status)
        .body(full_body(Bytes::new()))
        .unwrap_or_else(|_| Response::new(full_body(Bytes::new())))
}

pub fn stream_response<S>(status: StatusCode, stream: S) -> Response<RespBody>
where
    S: futures_util::Stream<Item = Result<Frame<Bytes>, Infallible>> + Send + Sync + 'static,
{
    let body = BodyExt::boxed(StreamBody::new(stream));
    Response::builder()
        .status(status)
        .body(body)
        .unwrap_or_else(|_| Response::new(full_body(Bytes::new())))
}

pub struct RunningServer {
    pub addr: SocketAddr,
    cancel: CancellationToken,
}

impl RunningServer {
    pub fn base_url(&self) -> String {
        format!("http://{}", self.addr)
    }

    pub async fn spawn<F, Fut>(handler: F) -> Result<Self, Box<dyn std::error::Error + Send + Sync>>
    where
        F: Fn(Request<Incoming>) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = Response<RespBody>> + Send + 'static,
    {
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let addr = listener.local_addr()?;
        let cancel = CancellationToken::new();
        let cancel_loop = cancel.clone();
        let handler = Arc::new(handler);

        tokio::spawn(async move {
            loop {
                tokio::select! {
                    () = cancel_loop.cancelled() => break,
                    accepted = listener.accept() => {
                        let Ok((stream, _)) = accepted else {
                            break;
                        };
                        let handler = Arc::clone(&handler);
                        let conn_cancel = cancel_loop.clone();
                        tokio::spawn(async move {
                            let io = TokioIo::new(stream);
                            let svc = service_fn(move |req| {
                                let handler = Arc::clone(&handler);
                                async move { Ok::<_, Infallible>(handler(req).await) }
                            });
                            let conn = http1::Builder::new().serve_connection(io, svc);
                            tokio::select! {
                                () = conn_cancel.cancelled() => {}
                                _ = conn => {}
                            }
                        });
                    }
                }
            }
        });

        Ok(Self { addr, cancel })
    }
}

impl Drop for RunningServer {
    fn drop(&mut self) {
        self.cancel.cancel();
    }
}

#[derive(Debug, Clone)]
pub struct MockMountPoint {
    pub typ: String,
    pub name: String,
    pub source: String,
    pub destination: String,
    pub rw: bool,
}

#[derive(Debug, Clone)]
pub struct MockContainer {
    pub id: String,
    pub name: String,
    pub image: String,
    pub image_id: String,
    pub status: String,
    pub running: bool,
    pub env: Vec<String>,
    pub user: Option<String>,
    pub labels: HashMap<String, String>,
    pub network_mode: Option<String>,
    pub shm_size: Option<i64>,
    pub mounts: Vec<MockMountPoint>,
}

#[derive(Debug, Default)]
pub struct MockDockerState {
    pub images: HashMap<String, String>,
    pub containers: BTreeMap<String, MockContainer>,
    pub volumes: BTreeSet<String>,
    pub calls: Vec<String>,
    pub fail_rm_container: HashSet<String>,
    pub fail_rm_volume: HashSet<String>,
    pub fail_stop_container: HashSet<String>,
    pub next_id: u64,
}

impl MockDockerState {
    pub fn record(&mut self, op: impl Into<String>) {
        self.calls.push(op.into());
    }

    pub fn token_for(&self, name: &str) -> Option<String> {
        let container = self.containers.get(name)?;
        container
            .env
            .iter()
            .find_map(|entry| entry.strip_prefix("OCHI_BRIDGE_TOKEN=").map(str::to_owned))
    }

    fn find_by_name_or_id(&self, name_or_id: &str) -> Option<&MockContainer> {
        self.containers
            .get(name_or_id)
            .or_else(|| self.containers.values().find(|c| c.id == name_or_id))
    }

    fn find_key_by_name_or_id(&self, name_or_id: &str) -> Option<String> {
        if self.containers.contains_key(name_or_id) {
            Some(name_or_id.to_owned())
        } else {
            self.containers
                .iter()
                .find(|(_, c)| c.id == name_or_id)
                .map(|(k, _)| k.clone())
        }
    }
}

#[derive(Debug, Deserialize)]
struct CreateBodyMount {
    #[serde(rename = "Type")]
    typ: Option<String>,
    #[serde(rename = "Source")]
    source: Option<String>,
    #[serde(rename = "Target")]
    target: Option<String>,
    #[serde(rename = "ReadOnly")]
    read_only: Option<bool>,
}

#[derive(Debug, Deserialize)]
struct CreateBodyHostConfig {
    #[serde(rename = "NetworkMode")]
    network_mode: Option<String>,
    #[serde(rename = "ShmSize")]
    shm_size: Option<i64>,
    #[serde(rename = "Mounts")]
    mounts: Option<Vec<CreateBodyMount>>,
}

#[derive(Debug, Deserialize)]
struct CreateBody {
    #[serde(rename = "Image")]
    image: Option<String>,
    #[serde(rename = "User")]
    user: Option<String>,
    #[serde(rename = "Labels")]
    labels: Option<HashMap<String, String>>,
    #[serde(rename = "Env")]
    env: Option<Vec<String>>,
    #[serde(rename = "HostConfig")]
    host_config: Option<CreateBodyHostConfig>,
}

fn percent_decode(raw: &str) -> String {
    url::form_urlencoded::parse(format!("v={raw}").as_bytes())
        .find(|(k, _)| k == "v")
        .map_or_else(|| raw.to_owned(), |(_, v)| v.into_owned())
}

fn strip_version_prefix(path: &str) -> &str {
    if let Some(rest) = path.strip_prefix("/v1.")
        && let Some((_, tail)) = rest.split_once('/')
    {
        return tail;
    }
    path.trim_start_matches('/')
}

pub struct MockDockerEngine {
    pub state: Arc<Mutex<MockDockerState>>,
    pub server: RunningServer,
}

impl MockDockerEngine {
    pub async fn start() -> Result<Self, Box<dyn std::error::Error + Send + Sync>> {
        let mut initial = MockDockerState::default();
        initial.images.insert(
            "ochi-workspace:latest".to_owned(),
            "sha256:image-v1".to_owned(),
        );
        let state = Arc::new(Mutex::new(initial));
        let state_ref = Arc::clone(&state);

        let server = RunningServer::spawn(move |req| {
            let state = Arc::clone(&state_ref);
            async move { handle_docker_request(req, &state).await }
        })
        .await?;

        Ok(Self { state, server })
    }

    pub fn connect_manager(
        &self,
        mut cfg: WorkspaceConfig,
    ) -> Result<WorkspaceManager, Box<dyn std::error::Error + Send + Sync>> {
        if cfg.image.is_empty() {
            "ochi-workspace:latest".clone_into(&mut cfg.image);
        }
        let docker =
            bollard::Docker::connect_with_http(&self.server.base_url(), 30, &DOCKER_API_VERSION)?;
        Ok(WorkspaceManager::with_docker(cfg, docker)?)
    }
}

async fn handle_docker_request(
    req: Request<Incoming>,
    state: &Arc<Mutex<MockDockerState>>,
) -> Response<RespBody> {
    let method = req.method().clone();
    let uri = req.uri().clone();
    let path = strip_version_prefix(uri.path()).to_owned();
    let query = uri.query().unwrap_or("").to_owned();

    let Ok(body_bytes) = req
        .into_body()
        .collect()
        .await
        .map(http_body_util::Collected::to_bytes)
    else {
        return json_response(StatusCode::BAD_REQUEST, &json!({"message": "invalid body"}));
    };

    let Ok(mut guard) = state.lock() else {
        return json_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            &json!({"message": "poisoned"}),
        );
    };

    if method == Method::GET && path.starts_with("images/") && path.ends_with("/json") {
        let raw_name = path.trim_start_matches("images/").trim_end_matches("/json");
        let name = percent_decode(raw_name);
        guard.record(format!("inspect_image:{name}"));
        if let Some(id) = guard.images.get(&name).cloned() {
            return json_response(StatusCode::OK, &json!({"Id": id, "RepoTags": [name]}));
        }
        return json_response(
            StatusCode::NOT_FOUND,
            &json!({"message": format!("No such image: {name}")}),
        );
    }

    if method == Method::GET && path == "containers/json" {
        guard.record("list_containers");
        let filters: HashMap<String, Vec<String>> = url::form_urlencoded::parse(query.as_bytes())
            .find(|(k, _)| k == "filters")
            .and_then(|(_, v)| serde_json::from_str(&v).ok())
            .unwrap_or_default();
        let all = url::form_urlencoded::parse(query.as_bytes())
            .any(|(k, v)| k == "all" && (v == "1" || v == "true"));

        let label_filters = filters.get("label").cloned().unwrap_or_default();
        let status_filters = filters.get("status").cloned().unwrap_or_default();
        let network_filters = filters.get("network").cloned().unwrap_or_default();

        let list: Vec<Value> = guard
            .containers
            .values()
            .filter(|c| {
                if !all && status_filters.is_empty() && !c.running {
                    return false;
                }
                if !status_filters.is_empty() && !status_filters.iter().any(|s| s == &c.status) {
                    return false;
                }
                if !network_filters.is_empty()
                    && !network_filters
                        .iter()
                        .any(|net| c.network_mode.as_ref() == Some(net))
                {
                    return false;
                }
                for lf in &label_filters {
                    let matched = match lf.split_once('=') {
                        Some((k, v)) => c.labels.get(k).is_some_and(|cv| cv == v),
                        None => c.labels.contains_key(lf),
                    };
                    if !matched {
                        return false;
                    }
                }
                true
            })
            .map(|c| {
                let mounts: Vec<Value> = c
                    .mounts
                    .iter()
                    .map(|m| {
                        json!({
                            "Type": m.typ,
                            "Name": m.name,
                            "Source": m.source,
                            "Destination": m.destination,
                            "RW": m.rw,
                        })
                    })
                    .collect();
                json!({
                    "Id": c.id,
                    "Names": [format!("/{}", c.name)],
                    "Image": c.image,
                    "ImageID": c.image_id,
                    "State": c.status,
                    "Labels": c.labels,
                    "Mounts": mounts,
                })
            })
            .collect();
        return json_response(StatusCode::OK, &Value::Array(list));
    }

    if method == Method::POST && path == "containers/create" {
        let name = url::form_urlencoded::parse(query.as_bytes())
            .find(|(k, _)| k == "name")
            .map_or_default(|(_, v)| v.into_owned());
        guard.record(format!("create_container:{name}"));
        if guard.containers.contains_key(&name) {
            return json_response(StatusCode::CONFLICT, &json!({"message": "Conflict"}));
        }
        let Ok(parsed) = serde_json::from_slice::<CreateBody>(&body_bytes) else {
            return json_response(
                StatusCode::BAD_REQUEST,
                &json!({"message": "bad create payload"}),
            );
        };
        guard.next_id += 1;
        let cid = format!("cid-{}-{name}", guard.next_id);
        let image = parsed.image.unwrap_or_default();
        let image_id = guard.images.get(&image).cloned().unwrap_or_default();
        let host = parsed.host_config;
        let network_mode = host.as_ref().and_then(|h| h.network_mode.clone());
        let shm_size = host.as_ref().and_then(|h| h.shm_size);
        let mounts: Vec<MockMountPoint> = host
            .and_then(|h| h.mounts)
            .unwrap_or_default()
            .into_iter()
            .map(|m| {
                let source = m.source.unwrap_or_default();
                let typ = m.typ.unwrap_or_else(|| "volume".to_owned());
                if typ == "volume" && !source.is_empty() {
                    guard.volumes.insert(source.clone());
                }
                MockMountPoint {
                    typ,
                    name: source.clone(),
                    source,
                    destination: m.target.unwrap_or_default(),
                    rw: !m.read_only.unwrap_or(false),
                }
            })
            .collect();

        guard.containers.insert(
            name.clone(),
            MockContainer {
                id: cid.clone(),
                name,
                image,
                image_id,
                status: "created".to_owned(),
                running: false,
                env: parsed.env.unwrap_or_default(),
                user: parsed.user,
                labels: parsed.labels.unwrap_or_default(),
                network_mode,
                shm_size,
                mounts,
            },
        );
        return json_response(StatusCode::CREATED, &json!({"Id": cid, "Warnings": []}));
    }

    if let Some(rest) = path.strip_prefix("containers/") {
        if method == Method::GET && rest.ends_with("/json") {
            let key = percent_decode(rest.trim_end_matches("/json"));
            guard.record(format!("inspect_container:{key}"));
            let Some(c) = guard.find_by_name_or_id(&key).cloned() else {
                return json_response(
                    StatusCode::NOT_FOUND,
                    &json!({"message": "No such container"}),
                );
            };
            let mounts: Vec<Value> = c
                .mounts
                .iter()
                .map(|m| {
                    json!({
                        "Type": m.typ,
                        "Name": m.name,
                        "Source": m.source,
                        "Destination": m.destination,
                        "RW": m.rw,
                    })
                })
                .collect();
            return json_response(
                StatusCode::OK,
                &json!({
                    "Id": c.id,
                    "Name": format!("/{}", c.name),
                    "Image": c.image_id,
                    "State": {
                        "Status": c.status,
                        "Running": c.running,
                    },
                    "Config": {
                        "Image": c.image,
                        "Env": c.env,
                        "User": c.user,
                        "Labels": c.labels,
                    },
                    "HostConfig": {
                        "NetworkMode": c.network_mode,
                        "ShmSize": c.shm_size,
                    },
                    "Mounts": mounts,
                }),
            );
        }

        if method == Method::POST && rest.ends_with("/start") {
            let key = percent_decode(rest.trim_end_matches("/start"));
            guard.record(format!("start_container:{key}"));
            let Some(map_key) = guard.find_key_by_name_or_id(&key) else {
                return json_response(
                    StatusCode::NOT_FOUND,
                    &json!({"message": "No such container"}),
                );
            };
            if let Some(c) = guard.containers.get_mut(&map_key) {
                c.running = true;
                "running".clone_into(&mut c.status);
            }
            return empty_response(StatusCode::NO_CONTENT);
        }

        if method == Method::POST && rest.ends_with("/stop") {
            let key = percent_decode(rest.trim_end_matches("/stop"));
            guard.record(format!("stop_container:{key}"));
            let Some(map_key) = guard.find_key_by_name_or_id(&key) else {
                return json_response(
                    StatusCode::NOT_FOUND,
                    &json!({"message": "No such container"}),
                );
            };
            if guard.fail_stop_container.contains(&map_key)
                || guard.fail_stop_container.contains(&key)
            {
                return json_response(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    &json!({"message": "injected stop error"}),
                );
            }
            if let Some(c) = guard.containers.get_mut(&map_key) {
                c.running = false;
                "exited".clone_into(&mut c.status);
            }
            return empty_response(StatusCode::NO_CONTENT);
        }

        if method == Method::DELETE {
            let key = percent_decode(rest);
            guard.record(format!("remove_container:{key}"));
            let Some(map_key) = guard.find_key_by_name_or_id(&key) else {
                return json_response(
                    StatusCode::NOT_FOUND,
                    &json!({"message": "No such container"}),
                );
            };
            if guard.fail_rm_container.contains(&map_key) || guard.fail_rm_container.contains(&key)
            {
                return json_response(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    &json!({"message": "injected remove_container error"}),
                );
            }
            guard.containers.remove(&map_key);
            return empty_response(StatusCode::NO_CONTENT);
        }
    }

    if method == Method::DELETE && path.starts_with("volumes/") {
        let name = percent_decode(path.trim_start_matches("volumes/"));
        guard.record(format!("remove_volume:{name}"));
        if guard.fail_rm_volume.contains(&name) {
            return json_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                &json!({"message": "injected remove_volume error"}),
            );
        }
        if guard.volumes.remove(&name) {
            return empty_response(StatusCode::NO_CONTENT);
        }
        return json_response(StatusCode::NOT_FOUND, &json!({"message": "No such volume"}));
    }

    json_response(
        StatusCode::NOT_FOUND,
        &json!({"message": format!("unhandled {method} {path}")}),
    )
}

#[derive(Debug, Clone, Serialize)]
pub struct RecordedRequest {
    pub method: String,
    pub path: String,
    pub query: String,
    pub headers: HashMap<String, String>,
    pub body_len: usize,
    pub body_sha256: String,
}

#[derive(Debug)]
pub struct MockBridgeBehavior {
    pub mode: WorkspaceMode,
    pub health_override: Option<(StatusCode, Value)>,
    pub active_calls: i64,
    pub idle_seconds: f64,
    pub active_jobs: Vec<Value>,
    pub live_tools: Vec<Value>,
    pub skills_index: Value,
    pub expected_token: Option<String>,
    pub recorded: Vec<RecordedRequest>,
    pub stored_files: HashMap<String, Vec<u8>>,
    pub tool_delay: Duration,
    pub interrupt_delay: Duration,
    pub tool_response: Option<(StatusCode, Value)>,
    pub tool_responses_by_name: HashMap<String, (StatusCode, Value)>,
    pub lookup_job_response: Option<Value>,
    pub stream_download_bytes: Option<Vec<u8>>,
    pub stream_download_chunk_size: usize,
    pub fail_put_if_chunked: bool,
    pub force_put_header_conflict: bool,
}

impl MockBridgeBehavior {
    pub fn new(mode: WorkspaceMode) -> Self {
        Self {
            mode,
            health_override: None,
            active_calls: 0,
            idle_seconds: 1200.0,
            active_jobs: Vec::new(),
            live_tools: Vec::new(),
            skills_index: json!({"skills": [], "total": 0, "truncated": false}),
            expected_token: None,
            recorded: Vec::new(),
            stored_files: HashMap::new(),
            tool_delay: Duration::ZERO,
            interrupt_delay: Duration::from_millis(20),
            tool_response: None,
            tool_responses_by_name: HashMap::new(),
            lookup_job_response: None,
            stream_download_bytes: None,
            stream_download_chunk_size: 64 * 1024,
            fail_put_if_chunked: true,
            force_put_header_conflict: false,
        }
    }
}

pub struct MockBridgeServer {
    pub state: Arc<Mutex<MockBridgeBehavior>>,
    pub server: RunningServer,
}

impl MockBridgeServer {
    pub async fn start(
        mode: WorkspaceMode,
    ) -> Result<Self, Box<dyn std::error::Error + Send + Sync>> {
        let state = Arc::new(Mutex::new(MockBridgeBehavior::new(mode)));
        let state_ref = Arc::clone(&state);
        let server = RunningServer::spawn(move |req| {
            let state = Arc::clone(&state_ref);
            async move { handle_bridge_request(req, &state).await }
        })
        .await?;
        Ok(Self { state, server })
    }

    pub fn base_url(&self) -> String {
        self.server.base_url()
    }
}

fn header_map_to_lower(headers: &HeaderMap) -> HashMap<String, String> {
    let mut out = HashMap::new();
    for (k, v) in headers {
        if let Ok(val) = v.to_str() {
            out.insert(k.as_str().to_ascii_lowercase(), val.to_owned());
        }
    }
    out
}

async fn handle_bridge_request(
    req: Request<Incoming>,
    state: &Arc<Mutex<MockBridgeBehavior>>,
) -> Response<RespBody> {
    let method = req.method().clone();
    let uri = req.uri().clone();
    let path = uri.path().to_owned();
    let query = uri.query().unwrap_or("").to_owned();
    let headers = header_map_to_lower(req.headers());

    if method == Method::PUT && path == "/file" {
        let (fail_chunked, expected_token, file_path, if_missing) = {
            let Ok(guard) = state.lock() else {
                return empty_response(StatusCode::INTERNAL_SERVER_ERROR);
            };
            let file_path = url::form_urlencoded::parse(query.as_bytes())
                .find(|(k, _)| k == "path")
                .map_or_default(|(_, v)| v.into_owned());
            let if_missing = url::form_urlencoded::parse(query.as_bytes())
                .any(|(k, v)| k == "if_missing" && v == "1");
            (
                guard.fail_put_if_chunked,
                guard.expected_token.clone(),
                file_path,
                if_missing,
            )
        };
        if let Some(expected) = expected_token {
            let got = headers.get("authorization").map(String::as_str);
            let want = format!("Bearer {expected}");
            if got != Some(want.as_str()) {
                return json_response(StatusCode::UNAUTHORIZED, &json!({"error": "unauthorized"}));
            }
        }
        if fail_chunked && headers.contains_key("transfer-encoding") {
            return json_response(
                StatusCode::LENGTH_REQUIRED,
                &json!({"error": "chunked encoding forbidden"}),
            );
        }
        if fail_chunked && !headers.contains_key("content-length") {
            return json_response(
                StatusCode::LENGTH_REQUIRED,
                &json!({"error": "missing content-length"}),
            );
        }

        // Stream request body incrementally in O(1) memory while hashing and keeping up to 4 MiB for small verification.
        let mut body = req.into_body();
        let mut hasher = Sha256::new();
        let mut total_len = 0_usize;
        let mut small_buf = Vec::new();
        while let Some(frame_res) = body.frame().await {
            let Ok(frame) = frame_res else {
                return json_response(
                    StatusCode::BAD_REQUEST,
                    &json!({"error": "stream read failed"}),
                );
            };
            if let Ok(chunk) = frame.into_data() {
                total_len += chunk.len();
                hasher.update(&chunk);
                if total_len <= 4 * 1024 * 1024 {
                    small_buf.extend_from_slice(&chunk);
                } else {
                    small_buf.clear();
                }
            }
        }
        let digest = hex::encode(hasher.finalize());
        if let Ok(mut guard) = state.lock() {
            guard.recorded.push(RecordedRequest {
                method: method.to_string(),
                path,
                query,
                headers,
                body_len: total_len,
                body_sha256: digest,
            });
            if if_missing && guard.stored_files.contains_key(&file_path) {
                return json_response(
                    StatusCode::CONFLICT,
                    &json!({"path": file_path, "name": file_path, "size": total_len, "source_conflict": true}),
                );
            }
            if !small_buf.is_empty() || total_len == 0 {
                guard.stored_files.insert(file_path.clone(), small_buf);
            }
        }
        return json_response(
            StatusCode::OK,
            &json!({"path": file_path, "name": file_path, "size": total_len}),
        );
    }

    let Ok(body_bytes) = req
        .into_body()
        .collect()
        .await
        .map(http_body_util::Collected::to_bytes)
    else {
        return json_response(StatusCode::BAD_REQUEST, &json!({"error": "invalid body"}));
    };
    let body_sha256 = hex::encode(Sha256::digest(&body_bytes));

    let (
        auth_ok,
        health_override,
        mode,
        active_jobs,
        active_calls,
        idle_seconds,
        live_tools,
        skills_index,
        tool_delay,
        interrupt_delay,
        tool_response,
        tool_responses_by_name,
        lookup_resp,
        stored_download,
        stream_download,
        chunk_size,
    ) = {
        let Ok(mut guard) = state.lock() else {
            return empty_response(StatusCode::INTERNAL_SERVER_ERROR);
        };
        guard.recorded.push(RecordedRequest {
            method: method.to_string(),
            path: path.clone(),
            query: query.clone(),
            headers: headers.clone(),
            body_len: body_bytes.len(),
            body_sha256,
        });
        let auth_ok = match &guard.expected_token {
            None => true,
            Some(tok) => {
                headers.get("authorization").map(String::as_str)
                    == Some(format!("Bearer {tok}").as_str())
            }
        };
        let dl_path = url::form_urlencoded::parse(query.as_bytes())
            .find(|(k, _)| k == "path")
            .map_or_default(|(_, v)| v.into_owned());
        (
            auth_ok,
            guard.health_override.clone(),
            guard.mode,
            guard.active_jobs.clone(),
            guard.active_calls,
            guard.idle_seconds,
            guard.live_tools.clone(),
            guard.skills_index.clone(),
            guard.tool_delay,
            guard.interrupt_delay,
            guard.tool_response.clone(),
            guard.tool_responses_by_name.clone(),
            guard.lookup_job_response.clone(),
            guard.stored_files.get(&dl_path).cloned(),
            guard.stream_download_bytes.clone(),
            guard.stream_download_chunk_size.max(1024),
        )
    };

    if method == Method::GET && path == "/health" {
        if let Some((status, val)) = health_override {
            return json_response(status, &val);
        }
        let contract_val: Value = serde_json::from_slice(CONTRACT_JSON).unwrap_or_default();
        let mode_str = match mode {
            WorkspaceMode::Control => "control",
            WorkspaceMode::Compute => "compute",
            WorkspaceMode::Workspace => "workspace",
        };
        return json_response(
            StatusCode::OK,
            &json!({
                "status": "ok",
                "protocol": contract_val["protocol"],
                "revision": contract_val["revision"],
                "contract_sha256": contract_sha256(),
                "mode": mode_str,
                "capabilities": contract_val["capabilities"],
            }),
        );
    }

    if !auth_ok && path != "/tools" && path != "/skills/index" {
        return json_response(StatusCode::UNAUTHORIZED, &json!({"error": "unauthorized"}));
    }

    if method == Method::GET && path == "/tools" {
        return json_response(StatusCode::OK, &Value::Array(live_tools));
    }
    if method == Method::GET && path == "/skills/index" {
        return json_response(StatusCode::OK, &skills_index);
    }

    if method == Method::GET && path == "/file" {
        let data = stream_download.or(stored_download);
        let Some(bytes) = data else {
            return json_response(StatusCode::NOT_FOUND, &json!({"error": "file not found"}));
        };
        let chunks: Vec<Bytes> = bytes
            .chunks(chunk_size)
            .map(Bytes::copy_from_slice)
            .collect();
        let s = futures_util::stream::iter(chunks).map(|b| Ok::<_, Infallible>(Frame::data(b)));
        return stream_response(StatusCode::OK, s);
    }

    if method == Method::POST && path == "/jobs/active" {
        return json_response(
            StatusCode::OK,
            &json!({
                "ok": true,
                "result": {
                    "jobs": active_jobs,
                    "active_calls": active_calls,
                    "idle_seconds": idle_seconds,
                }
            }),
        );
    }

    if method == Method::POST && path == "/jobs/by-occurrence" {
        if let Some(val) = lookup_resp {
            return json_response(StatusCode::OK, &val);
        }
        return json_response(
            StatusCode::OK,
            &json!({"ok": true, "result": {"found": false}}),
        );
    }

    if method == Method::POST
        && (path == "/runs/finish"
            || path == "/jobs/cancel-session"
            || path == "/jobs/cancel-computer")
    {
        return json_response(StatusCode::OK, &json!({"ok": true}));
    }

    if method == Method::POST && path == "/runs/interrupt" {
        if !interrupt_delay.is_zero() {
            tokio::time::sleep(interrupt_delay).await;
        }
        return json_response(StatusCode::OK, &json!({"ok": true}));
    }

    if method == Method::POST
        && let Some(raw_tool_name) = path.strip_prefix("/tools/")
    {
        let tool_name = percent_decode(raw_tool_name);
        if !tool_delay.is_zero() {
            tokio::time::sleep(tool_delay).await;
        }
        if let Some((status, val)) = tool_responses_by_name.get(&tool_name) {
            return json_response(*status, val);
        }
        if let Some((status, val)) = tool_response {
            return json_response(status, &val);
        }
        return json_response(
            StatusCode::OK,
            &json!({"ok": true, "result": {"output": "ok"}}),
        );
    }

    json_response(
        StatusCode::NOT_FOUND,
        &json!({"error": format!("unhandled {method} {path}")}),
    )
}
