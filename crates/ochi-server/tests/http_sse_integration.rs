//! `ochi-server` over real sockets: the production Axum router bound to `127.0.0.1:0`, backed by a
//! real `Store` and `OchiEngine` (`RunnerMode::Demo`) against real PostgreSQL, plus a loopback
//! OpenAI-compatible provider for the calls that still reach a model in demo mode (model list,
//! connection test, automatic titles).
//!
//! Realtime is REST + SSE only: `GET /api/v1/threads/{id}/events` streams authoritative thread
//! heads, `GET /api/v1/runs/{id}/events` streams sequenced run frames until the run is terminal.
//!
//! * Database tests carry `#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]`; the shared store
//!   harness refuses any database other than `ochi_process_qa`, uses one `qa_test_<uuid>` schema
//!   per test and drops it with `CASCADE` (also when a test panics). Running one without the
//!   variable fails loudly.
//! * The real Docker socket is never touched. The Computer wait test supplies an isolated
//!   socket path and cancels before the workspace is needed.
//! * Nothing leaves the loopback interface. Waiting is polling for a condition, never a fixed
//!   sleep that an assertion depends on.
//!
//! Tests named `bug_*` are regression pins for reported defects; they state the intended
//! behaviour.

#![allow(clippy::unwrap_used, clippy::expect_used)]

#[path = "../../ochi-store/tests/common/mod.rs"]
mod pg;

use std::future::Future;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use axum::extract::Query;
use axum::routing::{get, post};
use axum::{Json, Router};
use ochi_engine::agent_loop::RunnerMode;
use ochi_engine::{EngineConfig, OchiEngine};
use ochi_protocol::api::ThreadHeadDto;
use ochi_protocol::domain::{ItemBody, RunStatus, UserRole};
use ochi_protocol::events::ServerFrame;
use ochi_server::routes::build_router;
use ochi_server::selfupdate::{BuildIdentity, SelfUpdateConfig, SelfUpdateManager};
use ochi_server::state::{AppState, ArtifactDiskStore};
use ochi_store::users::NewUser;
use pg::{TestDb, TestResult};
use reqwest::header::{CONTENT_TYPE, HeaderMap};
use reqwest::{Method, StatusCode};
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio::task::JoinHandle;
use uuid::Uuid;

const PATIENCE: Duration = Duration::from_secs(60);
const POLL_INTERVAL: Duration = Duration::from_millis(25);
const PASSWORD: &str = "qa-password-123";
const MOCK_TITLE: &str = "Loopback provider title";
const MAX_FILE_BYTES: u64 = 8 * 1024 * 1024;

// ── Harness ─────────────────────────────────────────────────────────────────

/// Loopback OpenAI-compatible provider recording every completion request body.
struct MockProvider {
    base_url: String,
    completions: Arc<Mutex<Vec<Value>>>,
    task: JoinHandle<()>,
}

impl MockProvider {
    async fn start() -> TestResult<Self> {
        let completions: Arc<Mutex<Vec<Value>>> = Arc::default();
        let seen = Arc::clone(&completions);
        let app = Router::new()
            .route(
                "/models",
                get(|| async { Json(json!({ "data": [{ "id": "mock-b" }, { "id": "mock-a" }] })) }),
            )
            .route(
                "/search",
                get(|Query(query): Query<std::collections::HashMap<String, String>>| async move {
                    if query.get("q").is_some_and(|term| term == "offline") {
                        (StatusCode::SERVICE_UNAVAILABLE, "unavailable")
                    } else {
                        (StatusCode::OK, "invalid results")
                    }
                }),
            )
            .route(
                "/chat/completions",
                post(move |Json(body): Json<Value>| async move {
                    seen.lock()
                        .unwrap_or_else(PoisonError::into_inner)
                        .push(body);
                    Json(json!({
                        "choices": [{ "message": { "content": MOCK_TITLE }, "finish_reason": "stop" }],
                        "usage": { "prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2 }
                    }))
                }),
            );
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let base_url = format!("http://{}", listener.local_addr()?);
        let task = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        Ok(Self {
            base_url,
            completions,
            task,
        })
    }

    fn completion_count(&self) -> usize {
        self.completions
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .len()
    }
}

#[derive(Debug, Clone)]
struct Account {
    id: String,
    username: String,
    token: String,
}

struct Server {
    db: TestDb,
    engine: OchiEngine,
    addr: String,
    http: reqwest::Client,
    stream_http: reqwest::Client,
    mock: MockProvider,
    serve: JoinHandle<()>,
    admin: Account,
    artifacts: tempfile::TempDir,
}

impl Server {
    async fn start() -> TestResult<Self> {
        Self::start_with_workspace(None).await
    }

    async fn start_with_workspace(
        workspace: Option<ochi_workspace::WorkspaceManager>,
    ) -> TestResult<Self> {
        let db = TestDb::acquire().await?;
        let store = db.store().clone();
        let artifacts = tempfile::tempdir()?;
        let engine = OchiEngine::start(
            store.clone(),
            workspace,
            EngineConfig {
                runner_mode: RunnerMode::Demo,
                artifacts_root: artifacts.path().to_path_buf(),
                ..EngineConfig::default()
            },
        )
        .await?;
        let updater = Arc::new(SelfUpdateManager::new(SelfUpdateConfig {
            current: BuildIdentity {
                version: "0.0.0-qa".to_owned(),
                revision: "qa".to_owned(),
                built_at: String::new(),
                schema_sha256: ochi_store::Store::schema_sha256(),
                workspace_contract_sha256: ochi_workspace::contract_sha256().clone(),
            },
            release_build: false,
            embedded_web: false,
            manifest_url: String::new(),
            target_path: None,
            os: std::env::consts::OS.to_owned(),
            arch: std::env::consts::ARCH.to_owned(),
            restart_notify: Arc::new(tokio::sync::Notify::new()),
        })?);
        let state = AppState {
            engine: engine.clone(),
            store,
            artifacts: ArtifactDiskStore::new(artifacts.path().to_path_buf(), MAX_FILE_BYTES),
            updater,
            secure_cookies: false,
            max_file_bytes: MAX_FILE_BYTES,
        };
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let addr = listener.local_addr()?.to_string();
        let app = build_router(state);
        let serve = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let mut server = Self {
            db,
            engine,
            addr,
            http: reqwest::Client::builder().timeout(PATIENCE).build()?,
            stream_http: reqwest::Client::builder()
                .connect_timeout(Duration::from_secs(10))
                .build()?,
            mock: MockProvider::start().await?,
            serve,
            admin: Account {
                id: String::new(),
                username: String::new(),
                token: String::new(),
            },
            artifacts,
        };
        server.admin = server.account("root", UserRole::Admin).await?;
        Ok(server)
    }

    async fn teardown(self) -> TestResult {
        self.serve.abort();
        self.engine.shutdown(Some(Duration::from_secs(10))).await;
        self.mock.task.abort();
        self.db.teardown().await
    }

    fn url(&self, path: &str) -> String {
        format!("http://{}{path}", self.addr)
    }

    /// Seeds an account with a cheap bcrypt hash and signs in through the real login route.
    async fn account(&self, username: &str, role: UserRole) -> TestResult<Account> {
        let hash = bcrypt::hash(PASSWORD, 4)?;
        let user = self
            .db
            .store()
            .create_user(NewUser {
                username,
                display_name: username,
                password_hash: &hash,
                role,
                enabled: true,
            })
            .await?;
        let token = self.login(username, PASSWORD).await?;
        Ok(Account {
            id: user.id.to_string(),
            username: username.to_owned(),
            token,
        })
    }

    async fn login(&self, username: &str, password: &str) -> TestResult<String> {
        let body = self
            .call(
                Method::POST,
                "/api/v1/auth/login",
                None,
                Some(json!({ "username": username, "password": password })),
            )
            .await?
            .expect(StatusCode::OK)?;
        text(&body, "token")
    }

    async fn send(&self, request: reqwest::RequestBuilder) -> TestResult<Reply> {
        let response = request.send().await?;
        let status = response.status();
        let headers = response.headers().clone();
        let bytes = response.bytes().await?.to_vec();
        // Only JSON replies have a body to inspect; a malformed one must not pass as `null`.
        let is_json = headers
            .get(CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .is_some_and(|value| value.starts_with("application/json"));
        let body = if is_json {
            serde_json::from_slice(&bytes)?
        } else {
            Value::Null
        };
        Ok(Reply {
            status,
            headers,
            bytes,
            body,
        })
    }

    async fn call(
        &self,
        method: Method,
        path: &str,
        token: Option<&str>,
        body: Option<Value>,
    ) -> TestResult<Reply> {
        let mut request = self.http.request(method, self.url(path));
        if let Some(token) = token {
            request = request.bearer_auth(token);
        }
        if let Some(body) = body {
            request = request.json(&body);
        }
        self.send(request).await
    }

    /// A GET carrying extra request headers (e.g. a resume cursor or a session cookie).
    async fn call_with_headers(
        &self,
        method: Method,
        path: &str,
        token: Option<&str>,
        headers: &[(&'static str, &str)],
    ) -> TestResult<Reply> {
        let mut request = self.http.request(method, self.url(path));
        if let Some(token) = token {
            request = request.bearer_auth(token);
        }
        for (name, value) in headers {
            request = request.header(*name, *value);
        }
        self.send(request).await
    }

    async fn get_ok(&self, who: &Account, path: &str) -> TestResult<Value> {
        self.call(Method::GET, path, Some(&who.token), None)
            .await?
            .expect(StatusCode::OK)
    }

    async fn post(&self, who: &Account, path: &str, body: Value) -> TestResult<Reply> {
        self.call(Method::POST, path, Some(&who.token), Some(body))
            .await
    }

    /// Streams a single-field multipart upload to `path` in small chunks.
    async fn upload(
        &self,
        who: &Account,
        path: &str,
        filename: &str,
        content: &[u8],
    ) -> TestResult<Reply> {
        let boundary = format!("qa-boundary-{}", Uuid::new_v4().simple());
        let mut body = format!(
            "--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; \
filename=\"{filename}\"\r\nContent-Type: application/octet-stream\r\n\r\n"
        )
        .into_bytes();
        body.extend_from_slice(content);
        body.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());
        let chunks: Vec<Result<Vec<u8>, std::io::Error>> =
            body.chunks(7_000).map(|chunk| Ok(chunk.to_vec())).collect();
        let request = self
            .http
            .post(self.url(path))
            .bearer_auth(&who.token)
            .header(
                "content-type",
                format!("multipart/form-data; boundary={boundary}"),
            )
            .body(reqwest::Body::wrap_stream(futures_util::stream::iter(
                chunks,
            )));
        self.send(request).await
    }

    /// Creates a provider on the loopback mock and one published default chat model.
    async fn seed_chat_model(&self) -> TestResult<(String, String)> {
        let provider = self
            .post(
                &self.admin,
                "/api/v1/admin/providers",
                json!({
                "name": "Loopback",
                "base_url": self.mock.base_url,
                "api_key": "sk-qa-fixture",
                "discover_models": false,
                }),
            )
            .await?
            .expect(StatusCode::CREATED)?;
        let provider_id = text(&provider, "id")?;
        let model = self
            .post(
                &self.admin,
                "/api/v1/admin/models",
                json!({
                "provider_id": provider_id,
                "name": "Mock chat",
                "remote_model": "mock-chat",
                "is_default": true,
                }),
            )
            .await?
            .expect(StatusCode::CREATED)?;
        Ok((provider_id, text(&model, "id")?))
    }

    async fn new_thread(&self, who: &Account) -> TestResult<String> {
        let thread = self
            .post(who, "/api/v1/threads", json!({}))
            .await?
            .expect(StatusCode::CREATED)?;
        text(&thread, "id")
    }

    async fn submit(&self, who: &Account, thread: &str, message: &str) -> TestResult<Value> {
        let body = self
            .post(
                who,
                &format!("/api/v1/threads/{thread}/runs"),
                json!({ "message": message }),
            )
            .await?
            .expect(StatusCode::ACCEPTED)?;
        Ok(body["run"].clone())
    }

    async fn run_status(&self, who: &Account, run: &str) -> TestResult<String> {
        let snapshot = self.get_ok(who, &format!("/api/v1/runs/{run}")).await?;
        // `phase` is `{ phase, outcome? }`; terminal runs are told apart by `outcome`.
        let phase = &snapshot["phase"];
        Ok(phase["outcome"]
            .as_str()
            .or_else(|| phase["phase"].as_str())
            .ok_or("run snapshot has no phase")?
            .to_owned())
    }

    async fn wait_completed(&self, who: &Account, run: &str) -> TestResult {
        eventually(&format!("run {run} to complete"), || async {
            Ok(self.run_status(who, run).await? == "completed")
        })
        .await
    }

    /// Opens an SSE stream with a bearer token. Unlike [`Self::call`] this client has no total
    /// timeout, because a live stream stays open until the test drops it or the run terminates.
    async fn events(&self, token: Option<&str>, path: &str) -> TestResult<EventStream> {
        let mut request = self.stream_http.get(self.url(path));
        if let Some(token) = token {
            request = request.bearer_auth(token);
        }
        self.open_events(request).await
    }

    /// Sends a prepared GET (e.g. cookie-authenticated) and returns the open stream.
    async fn open_events(&self, request: reqwest::RequestBuilder) -> TestResult<EventStream> {
        let response = request.send().await?;
        let status = response.status();
        let headers = response.headers().clone();
        Ok(EventStream {
            status,
            headers,
            response,
            buffer: String::new(),
        })
    }
}

#[cfg(unix)]
#[tokio::test]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn computer_cancel_wait_removes_only_the_authenticated_takeover_ticket() -> TestResult {
    use ochi_engine::arbiter::{
        ResourceAdmission, ResourceOwner, ResourceRequest, desktop_resource_key,
    };
    use ochi_protocol::ids::{RunId, ThreadId, UserId};
    use tokio_util::sync::CancellationToken;

    let socket_dir = tempfile::tempdir_in("/tmp")?;
    let socket = socket_dir.path().join("fixture.sock");
    // The queued takeover is cancelled before any Docker or bridge operation can run.
    let _socket = tokio::net::UnixListener::bind(&socket)?;
    let workspace = ochi_workspace::WorkspaceManager::connect(ochi_workspace::WorkspaceConfig {
        socket: socket.to_string_lossy().into_owned(),
        ..Default::default()
    })?;
    let server = Server::start_with_workspace(Some(workspace)).await?;
    let user_id: UserId = server.admin.id.parse()?;
    let computer = server
        .db
        .store()
        .ensure_main_assistant(user_id)
        .await?
        .computer_id;
    let key = desktop_resource_key(&computer);
    let owner = ResourceOwner::Run {
        user_id,
        thread_id: ThreadId::new_v7(),
        run_id: RunId::new_v7(),
    };
    let arbiter = server.engine.arbiter();
    let lease = arbiter
        .acquire(ResourceRequest {
            owner: owner.clone(),
            keys: vec![key.clone()],
            request_id: None,
            checkpoint_duration: None,
            no_checkpoint: true,
            guard: None,
            available: None,
            on_state: None,
            cancel: CancellationToken::new(),
        })
        .await?;
    assert!(matches!(lease, ResourceAdmission::Granted { .. }));

    let status_path = "/api/v1/computer/state?control_id=fixture-takeover";
    let cancel_path = "/api/v1/computer/control/cancel";
    let takeover = tokio::spawn(
        server
            .http
            .post(server.url("/api/v1/computer/control"))
            .bearer_auth(&server.admin.token)
            .json(&json!({ "enabled": true, "control_id": "fixture-takeover" }))
            .send(),
    );
    eventually(
        "manual takeover to appear in the Computer state",
        || async { Ok(server.get_ok(&server.admin, status_path).await?["queue"].is_object()) },
    )
    .await?;
    let queue = server.get_ok(&server.admin, status_path).await?["queue"].clone();
    assert_eq!(queue["waiting_ahead"], 0);
    assert!(queue["active_wait_ms"].as_u64().is_some());
    assert!(queue["observed_at"].as_str().is_some());

    let cancel_body =
        json!({ "control_id": "fixture-takeover", "request_id": queue["request_id"] });
    let stranger = server
        .account("other-computer-user", UserRole::User)
        .await?;
    assert_eq!(
        server
            .post(&stranger, cancel_path, cancel_body.clone())
            .await?
            .status,
        StatusCode::CONFLICT
    );
    assert!(server.get_ok(&stranger, status_path).await?["queue"].is_null());
    assert_eq!(
        server
            .post(&server.admin, cancel_path, cancel_body)
            .await?
            .status,
        StatusCode::NO_CONTENT
    );
    let cancelled = tokio::time::timeout(Duration::from_secs(5), takeover).await???;
    assert_eq!(cancelled.status(), StatusCode::CONFLICT);
    assert_eq!(
        cancelled.json::<Value>().await?["code"],
        "computer_wait_cancelled"
    );
    assert!(server.get_ok(&server.admin, status_path).await?["queue"].is_null());

    let disconnected_path = "/api/v1/computer/state?control_id=disconnected-viewer";
    let disconnected = tokio::spawn(
        server
            .http
            .post(server.url("/api/v1/computer/control"))
            .bearer_auth(&server.admin.token)
            .json(&json!({ "enabled": true, "control_id": "disconnected-viewer" }))
            .send(),
    );
    eventually("the second manual takeover to enter the queue", || async {
        Ok(server.get_ok(&server.admin, disconnected_path).await?["queue"].is_object())
    })
    .await?;
    disconnected.abort();
    eventually(
        "a disconnected manual takeover to leave the queue",
        || async { Ok(server.get_ok(&server.admin, disconnected_path).await?["queue"].is_null()) },
    )
    .await?;
    assert_eq!(arbiter.owner_of(&key).await?, Some(owner.clone()));
    arbiter.release_owner(owner).await?;
    server.teardown().await
}

struct Reply {
    status: StatusCode,
    headers: HeaderMap,
    bytes: Vec<u8>,
    body: Value,
}

impl Reply {
    fn expect(self, status: StatusCode) -> TestResult<Value> {
        if self.status == status {
            Ok(self.body)
        } else {
            Err(format!(
                "expected {status}, got {}: {}",
                self.status,
                String::from_utf8_lossy(&self.bytes)
            )
            .into())
        }
    }

    /// Asserts a localized API error body with the given status and stable code.
    fn expect_error(self, status: StatusCode, code: &str) -> TestResult<Value> {
        let body = self.expect(status)?;
        assert_eq!(body["code"], code, "{body}");
        assert!(
            body["message"].as_str().is_some_and(|m| !m.is_empty()),
            "{body}"
        );
        Ok(body)
    }

    fn header(&self, name: &str) -> &str {
        self.headers
            .get(name)
            .and_then(|v| v.to_str().ok())
            .unwrap_or_default()
    }
}

/// One open `text/event-stream` connection, read incrementally.
///
/// A live stream never ends on its own, so every read has its own deadline; dropping the value
/// closes the connection exactly like a client disconnect.
struct EventStream {
    status: StatusCode,
    headers: HeaderMap,
    response: reqwest::Response,
    buffer: String,
}

impl EventStream {
    fn header(&self, name: &str) -> &str {
        self.headers
            .get(name)
            .and_then(|v| v.to_str().ok())
            .unwrap_or_default()
    }

    /// Asserts the response opened as a live SSE stream with intermediate buffering disabled.
    fn expect_stream(&self) {
        assert_eq!(self.status, StatusCode::OK);
        assert!(
            self.header("content-type").starts_with("text/event-stream"),
            "unexpected content type: {}",
            self.header("content-type")
        );
        assert_eq!(self.header("cache-control"), "no-cache");
        assert_eq!(self.header("x-accel-buffering"), "no");
    }

    /// Reads the next event, skipping keep-alive comments and blank separators.
    async fn next(&mut self) -> TestResult<(Option<i64>, ServerFrame)> {
        loop {
            if let Some(end) = self.buffer.find("\n\n") {
                let block = self.buffer[..end].to_owned();
                self.buffer.drain(..end + 2);
                if let Some(event) = parse_sse_block(&block)? {
                    return Ok(event);
                }
                continue;
            }
            let chunk = tokio::time::timeout(PATIENCE, self.response.chunk())
                .await
                .map_err(|_| "timed out waiting for an SSE event")??
                .ok_or("SSE stream closed")?;
            self.buffer.push_str(&String::from_utf8(chunk.to_vec())?);
        }
    }

    /// Reads the next frame and requires it to be a thread head (that stream carries heads only).
    async fn next_head(&mut self) -> TestResult<ThreadHeadDto> {
        let (id, frame) = self.next().await?;
        assert!(id.is_none(), "thread heads carry no SSE id: {frame:?}");
        match frame {
            ServerFrame::ThreadHead { head } => Ok(head),
            other => Err(format!("expected a thread head, got {other:?}").into()),
        }
    }
}

async fn eventually<F, Fut>(what: &str, mut probe: F) -> TestResult
where
    F: FnMut() -> Fut,
    Fut: Future<Output = TestResult<bool>>,
{
    let deadline = tokio::time::Instant::now() + PATIENCE;
    loop {
        if probe().await? {
            return Ok(());
        }
        if tokio::time::Instant::now() >= deadline {
            return Err(format!("timed out waiting for: {what}").into());
        }
        tokio::time::sleep(POLL_INTERVAL).await;
    }
}

fn text(value: &Value, key: &str) -> TestResult<String> {
    Ok(value[key]
        .as_str()
        .ok_or_else(|| format!("missing string `{key}` in {value}"))?
        .to_owned())
}

fn items(value: &Value) -> TestResult<&Vec<Value>> {
    Ok(value["items"]
        .as_array()
        .ok_or_else(|| format!("missing `items` in {value}"))?)
}

fn ids(values: &[Value]) -> Vec<String> {
    values
        .iter()
        .filter_map(|v| v["id"].as_str().map(str::to_owned))
        .collect()
}

/// A prompt long enough that the demo runner (24 bytes every 15 ms) streams it for seconds.
fn slow_prompt(bytes: usize) -> String {
    "hold the thread ".repeat(bytes / 16)
}

fn terminal_status(frame: &ServerFrame) -> Option<RunStatus> {
    let status = match frame {
        ServerFrame::RunPhaseChanged { phase, .. } => phase.status(),
        ServerFrame::RunSnapshot { snapshot } => snapshot.phase.status(),
        _ => return None,
    };
    status.is_terminal().then_some(status)
}

/// The `seq` an SSE `id:` line must carry for a sequenced run frame.
fn sse_seq(frame: &ServerFrame) -> Option<i64> {
    match frame {
        ServerFrame::RunSnapshot { snapshot } => Some(snapshot.seq),
        ServerFrame::ItemStarted { seq, .. }
        | ServerFrame::ItemDelta { seq, .. }
        | ServerFrame::ItemUpdated { seq, .. }
        | ServerFrame::ItemStateChanged { seq, .. }
        | ServerFrame::RunPhaseChanged { seq, .. }
        | ServerFrame::RunArtifactPublished { seq, .. } => Some(*seq),
        ServerFrame::ThreadHead { .. } => None,
    }
}

// ── Auth & preferences ──────────────────────────────────────────────────────

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn auth_sessions_admin_gate_and_localized_errors() -> TestResult {
    let server = Server::start().await?;

    let health = server
        .call(Method::GET, "/healthz", None, None)
        .await?
        .expect(StatusCode::OK)?;
    assert_eq!(health, json!({ "status": "ok" }));

    server
        .call(Method::GET, "/api/v1/auth/me", None, None)
        .await?
        .expect_error(StatusCode::UNAUTHORIZED, "unauthenticated")?;
    server
        .call(
            Method::POST,
            "/api/v1/auth/login",
            None,
            Some(json!({ "username": "root", "password": "wrong-password" })),
        )
        .await?
        .expect_error(StatusCode::UNAUTHORIZED, "invalid_credentials")?;

    // Login yields both a bearer token and an HttpOnly cookie carrying the same session.
    let login = server
        .call(
            Method::POST,
            "/api/v1/auth/login",
            None,
            Some(json!({ "username": "root", "password": PASSWORD })),
        )
        .await?;
    let set_cookie = login.header("set-cookie").to_owned();
    assert_eq!(login.header("cache-control"), "no-store");
    let login_body = login.expect(StatusCode::OK)?;
    let token = text(&login_body, "token")?;
    assert_eq!(login_body["user"]["username"], "root");
    assert!(
        set_cookie.starts_with(&format!("ochi_session={token};")),
        "{set_cookie}"
    );
    assert!(set_cookie.contains("HttpOnly"), "{set_cookie}");
    assert!(set_cookie.contains("SameSite=Lax"), "{set_cookie}");
    let cookie = format!("ochi_session={token}");

    let with_cookie = server
        .send(
            server
                .http
                .get(server.url("/api/v1/auth/me"))
                .header("cookie", &cookie),
        )
        .await?
        .expect(StatusCode::OK)?;
    let with_bearer = server
        .call(Method::GET, "/api/v1/auth/me", Some(&token), None)
        .await?
        .expect(StatusCode::OK)?;
    assert_eq!(with_cookie, with_bearer);
    assert_eq!(with_bearer["user"]["role"], "admin");
    assert!(with_bearer["main_assistant_id"].is_string());
    assert_eq!(with_bearer["bot_process_visible"], false);

    // A non-Bearer Authorization header must not silently fall back to the cookie.
    server
        .send(
            server
                .http
                .get(server.url("/api/v1/auth/me"))
                .header("cookie", &cookie)
                .header("authorization", "Basic cm9vdDp4"),
        )
        .await?
        .expect_error(StatusCode::UNAUTHORIZED, "unauthenticated")?;

    // SSE streams require the same session as the REST API and are never anonymous.
    let thread = server.new_thread(&server.admin).await?;
    for path in [
        format!("/api/v1/threads/{thread}/events"),
        format!("/api/v1/runs/{}/events", Uuid::new_v4()),
    ] {
        server
            .call(Method::GET, &path, None, None)
            .await?
            .expect_error(StatusCode::UNAUTHORIZED, "unauthenticated")?;
    }
    let mut heads = server
        .open_events(
            server
                .stream_http
                .get(server.url(&format!("/api/v1/threads/{thread}/events")))
                .header("cookie", &cookie),
        )
        .await?;
    heads.expect_stream();
    heads.next_head().await?;

    // Non-admins are rejected on every admin surface.
    let member = server.account("member", UserRole::User).await?;
    for path in [
        "/api/v1/admin/health",
        "/api/v1/admin/users",
        "/api/v1/admin/providers",
        "/api/v1/admin/models",
        "/api/v1/admin/settings",
    ] {
        server
            .call(Method::GET, path, Some(&member.token), None)
            .await?
            .expect_error(StatusCode::FORBIDDEN, "admin_required")?;
        server
            .call(Method::GET, path, None, None)
            .await?
            .expect_error(StatusCode::UNAUTHORIZED, "unauthenticated")?;
    }

    // Errors follow Accept-Language and advertise it.
    let english = server
        .call(
            Method::GET,
            "/api/v1/admin/users",
            Some(&member.token),
            None,
        )
        .await?;
    assert_eq!(english.header("content-language"), "en");
    let english = english.expect_error(StatusCode::FORBIDDEN, "admin_required")?;
    for path_and_token in [
        ("/api/v1/admin/users", Some(member.token.as_str())),
        ("/api/v1/auth/me", None),
    ] {
        let mut request = server
            .http
            .get(server.url(path_and_token.0))
            .header("accept-language", "zh-CN");
        if let Some(token) = path_and_token.1 {
            request = request.bearer_auth(token);
        }
        let reply = server.send(request).await?;
        assert_eq!(reply.header("content-language"), "zh-CN");
        assert!(
            reply
                .header("vary")
                .to_ascii_lowercase()
                .contains("accept-language")
        );
        let message = text(&reply.body, "message")?;
        assert!(
            message
                .chars()
                .any(|c| ('\u{4e00}'..='\u{9fff}').contains(&c)),
            "expected a Chinese message, got {message}"
        );
        assert_ne!(message, text(&english, "message")?);
    }

    // Logout revokes the session for both transports and clears the cookie.
    let logout = server
        .send(
            server
                .http
                .post(server.url("/api/v1/auth/logout"))
                .header("cookie", &cookie),
        )
        .await?;
    assert_eq!(logout.status, StatusCode::NO_CONTENT);
    assert!(
        logout.header("set-cookie").contains("Max-Age=0"),
        "{}",
        logout.header("set-cookie")
    );
    server
        .call(Method::GET, "/api/v1/auth/me", Some(&token), None)
        .await?
        .expect_error(StatusCode::UNAUTHORIZED, "unauthenticated")?;

    // Bearer logout revokes only the presented session.
    let second = server.login("member", PASSWORD).await?;
    server
        .call(Method::POST, "/api/v1/auth/logout", Some(&second), None)
        .await?
        .expect(StatusCode::NO_CONTENT)?;
    server
        .call(Method::GET, "/api/v1/auth/me", Some(&second), None)
        .await?
        .expect_error(StatusCode::UNAUTHORIZED, "unauthenticated")?;
    server.get_ok(&member, "/api/v1/auth/me").await?;

    server.teardown().await
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn preferences_round_trip_including_dictation_mode() -> TestResult {
    let server = Server::start().await?;
    let who = server.account("pref", UserRole::User).await?;

    let initial = server.get_ok(&who, "/api/v1/preferences").await?;
    assert_eq!(initial["dictation_mode"], "auto");
    assert_eq!(initial["language"], "system");

    for mode in ["system", "server", "auto", "server"] {
        let saved = server
            .call(
                Method::PATCH,
                "/api/v1/preferences",
                Some(&who.token),
                Some(json!({ "dictation_mode": mode })),
            )
            .await?
            .expect(StatusCode::OK)?;
        assert_eq!(saved["dictation_mode"], mode);
        let read = server.get_ok(&who, "/api/v1/preferences").await?;
        assert_eq!(read, saved);
    }

    // A partial patch leaves the other fields alone and is visible on `/auth/me`.
    let saved = server
        .call(
            Method::PATCH,
            "/api/v1/preferences",
            Some(&who.token),
            Some(json!({ "memory_enabled": false, "language": "zh-CN" })),
        )
        .await?
        .expect(StatusCode::OK)?;
    assert_eq!(saved["memory_enabled"], false);
    assert_eq!(saved["language"], "zh-CN");
    assert_eq!(saved["dictation_mode"], "server");
    let me = server.get_ok(&who, "/api/v1/auth/me").await?;
    assert_eq!(me["preferences"], saved);

    // The stored language preference outranks the request header for authenticated errors.
    let reply = server
        .send(
            server
                .http
                .get(server.url("/api/v1/admin/users"))
                .bearer_auth(&who.token)
                .header("accept-language", "en"),
        )
        .await?;
    assert_eq!(reply.header("content-language"), "zh-CN");

    let invalid = server
        .call(
            Method::PATCH,
            "/api/v1/preferences",
            Some(&who.token),
            Some(json!({ "dictation_mode": "telepathy" })),
        )
        .await?;
    assert!(invalid.status.is_client_error(), "{}", invalid.status);
    let read = server.get_ok(&who, "/api/v1/preferences").await?;
    assert_eq!(read["dictation_mode"], "server");

    server.teardown().await
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn auth_bootstrap_reads_existing_rows_without_waiting_for_writers() -> TestResult {
    let server = Server::start().await?;
    let who = server
        .account("read-only-bootstrap", UserRole::User)
        .await?;
    let mut writer = server.db.pool().begin().await?;
    sqlx::query("SELECT 1 FROM user_preferences WHERE user_id = $1 FOR UPDATE")
        .bind(Uuid::parse_str(&who.id)?)
        .execute(&mut *writer)
        .await?;
    sqlx::query("SELECT 1 FROM app_settings WHERE id = true FOR UPDATE")
        .execute(&mut *writer)
        .await?;

    let me = tokio::time::timeout(
        Duration::from_secs(5),
        server.get_ok(&who, "/api/v1/auth/me"),
    )
    .await??;
    assert_eq!(me["user"]["id"], who.id);
    assert_eq!(me["preferences"]["language"], "system");
    assert!(me["main_assistant_id"].is_string());

    writer.rollback().await?;
    server.teardown().await
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn auth_bootstrap_provisions_missing_defaults_across_concurrent_clients() -> TestResult {
    let server = Server::start().await?;
    let who = server.account("unprovisioned", UserRole::User).await?;
    let user_id = Uuid::parse_str(&who.id)?;
    let pool = server.db.pool();
    sqlx::query("DELETE FROM user_preferences WHERE user_id = $1")
        .bind(user_id)
        .execute(pool)
        .await?;
    sqlx::query("DELETE FROM assistants WHERE user_id = $1 AND kind = 'main'")
        .bind(user_id)
        .execute(pool)
        .await?;

    let forbidden = server
        .send(
            server
                .http
                .get(server.url("/api/v1/admin/users"))
                .bearer_auth(&who.token)
                .header("accept-language", "zh-TW"),
        )
        .await?;
    assert_eq!(forbidden.header("content-language"), "zh-TW");
    forbidden.expect_error(StatusCode::FORBIDDEN, "admin_required")?;
    let preferences_exist: bool =
        sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM user_preferences WHERE user_id = $1)")
            .bind(user_id)
            .fetch_one(pool)
            .await?;
    assert!(!preferences_exist);

    let replies = futures_util::future::try_join_all((0..8).map(|index| {
        let request = server.http.get(server.url("/api/v1/auth/me"));
        let request = if index % 2 == 0 {
            request.bearer_auth(&who.token)
        } else {
            request.header("cookie", format!("ochi_session={}", who.token))
        };
        server.send(request)
    }))
    .await?;
    let main_id: Uuid =
        sqlx::query_scalar("SELECT id FROM assistants WHERE user_id = $1 AND kind = 'main'")
            .bind(user_id)
            .fetch_one(pool)
            .await?;
    let expected_preferences =
        serde_json::to_value(ochi_protocol::domain::UserPreferences::default())?;
    for reply in replies {
        let me = reply.expect(StatusCode::OK)?;
        assert_eq!(me["user"]["id"], who.id);
        assert_eq!(me["preferences"], expected_preferences);
        assert_eq!(me["main_assistant_id"], main_id.to_string());
        assert_eq!(me["bot_process_visible"], false);
    }

    sqlx::query("UPDATE user_preferences SET language = 'zh-CN' WHERE user_id = $1")
        .bind(user_id)
        .execute(pool)
        .await?;
    sqlx::query("UPDATE users SET enabled = false WHERE id = $1")
        .bind(user_id)
        .execute(pool)
        .await?;
    let disabled = server
        .send(
            server
                .http
                .get(server.url("/api/v1/auth/me"))
                .bearer_auth(&who.token)
                .header("accept-language", "zh-TW"),
        )
        .await?;
    assert_eq!(disabled.header("content-language"), "zh-TW");
    disabled.expect_error(StatusCode::FORBIDDEN, "account_disabled")?;

    server.teardown().await
}

// ── Threads, runs & SSE ─────────────────────────────────────────────────────

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn thread_heads_and_runs_stream_over_sse_and_history_paginates() -> TestResult {
    let server = Server::start().await?;
    server.seed_chat_model().await?;
    let who = server.account("chatter", UserRole::User).await?;
    let outsider = server.account("outsider", UserRole::User).await?;
    let thread = server.new_thread(&who).await?;

    // A thread subscription sends the current head immediately, before any run exists.
    let mut heads = server
        .events(
            Some(&who.token),
            &format!("/api/v1/threads/{thread}/events"),
        )
        .await?;
    heads.expect_stream();
    let initial = heads.next_head().await?;
    assert_eq!(initial.thread.id.to_string(), thread);
    assert!(initial.latest_run.is_none(), "{initial:?}");
    let empty_queue = initial.queue_revision.clone();

    // The first run holds the thread, so the second stays queued; the head stream must report
    // the change once and must never resend an unchanged head in between.
    let first = server.submit(&who, &thread, &slow_prompt(4_000)).await?;
    let second = server.submit(&who, &thread, "second turn").await?;
    let first_id = text(&first, "run_id")?;
    let second_id = text(&second, "run_id")?;
    let mut previous = initial;
    loop {
        let head = heads.next_head().await?;
        assert_ne!(head, previous, "an unchanged head was re-sent: {head:?}");
        let changed = head.queue_revision != empty_queue
            || head
                .latest_run
                .as_ref()
                .is_some_and(|run| run.run_id.to_string() == second_id);
        previous = head;
        if changed {
            break;
        }
    }

    // The second run is opened while queued and streams live until its terminal frame.
    let mut live = server
        .events(
            Some(&who.token),
            &format!("/api/v1/runs/{second_id}/events"),
        )
        .await?;
    live.expect_stream();
    let mut frames = Vec::new();
    loop {
        let (id, frame) = live.next().await?;
        assert_eq!(
            id,
            sse_seq(&frame),
            "the SSE id must carry the frame seq: {frame:?}"
        );
        let done = terminal_status(&frame);
        frames.push(frame);
        if let Some(status) = done {
            assert_eq!(status, RunStatus::Completed);
            break;
        }
    }

    let Some(ServerFrame::RunSnapshot { snapshot }) = frames.first() else {
        return Err(format!("expected a snapshot first, got {:?}", frames.first()).into());
    };
    assert_eq!(snapshot.run_id.to_string(), second_id);
    assert_eq!(snapshot.phase.status(), RunStatus::Queued);
    assert!(
        frames.iter().any(|f| matches!(
        f,
        ServerFrame::RunPhaseChanged { phase, .. } if phase.status() == RunStatus::Running
        )),
        "no running phase frame: {frames:?}"
    );

    let mut streamed = String::new();
    let mut item_id = None;
    let mut deltas = 0;
    let mut last_seq = snapshot.seq;
    for frame in &frames {
        match frame {
            ServerFrame::ItemStarted { seq, item, .. } => {
                assert!(item_id.is_none(), "demo replies are a single text item");
                item_id = Some(item.id.clone());
                if let ItemBody::Text { text, .. } = &item.body {
                    streamed.push_str(text);
                }
                assert!(*seq > last_seq);
                last_seq = *seq;
            }
            ServerFrame::ItemDelta {
                seq,
                item_id: id,
                delta,
                ..
            } => {
                assert_eq!(Some(id), item_id.as_ref());
                streamed.push_str(delta);
                deltas += 1;
                assert!(*seq > last_seq);
                last_seq = *seq;
            }
            _ => {}
        }
    }
    assert!(item_id.is_some(), "no ItemStarted frame: {frames:?}");
    assert!(deltas > 0, "no ItemDelta frame: {frames:?}");
    assert!(
        streamed.starts_with("Demo response for \"second turn\"."),
        "{streamed}"
    );

    // Persisted history matches what was streamed.
    server.wait_completed(&who, &first_id).await?;
    let path = format!("/api/v1/threads/{thread}/messages");
    let page = server.get_ok(&who, &path).await?;
    let all = items(&page)?.clone();
    assert_eq!(all.len(), 4, "{page}");
    assert_eq!(all.iter().filter(|m| m["role"] == "user").count(), 2);
    let reply = all
        .iter()
        .find(|m| m["role"] == "assistant" && m["run_id"] == second_id.as_str())
        .ok_or("missing the assistant message of the second run")?;
    assert_eq!(reply["content"], streamed.as_str());
    assert_eq!(reply["run_status"], "completed");

    let all_ids = ids(&all);
    let before_last = server
        .get_ok(&who, &format!("{path}?before={}", all_ids[3]))
        .await?;
    assert_eq!(ids(items(&before_last)?), all_ids[..3]);
    let window = server
        .get_ok(&who, &format!("{path}?before={}&limit=2", all_ids[3]))
        .await?;
    assert_eq!(ids(items(&window)?), all_ids[1..3]);
    let before_first = server
        .get_ok(&who, &format!("{path}?before={}", all_ids[0]))
        .await?;
    assert_eq!(items(&before_first)?.as_slice(), [] as [Value; 0]);

    let head = server
        .get_ok(&who, &format!("/api/v1/threads/{thread}/head"))
        .await?;
    assert_eq!(head["thread"]["id"], thread.as_str());
    assert_eq!(head["latest_run"]["run_id"], second_id.as_str());
    assert_eq!(head["latest_run"]["status"], "completed");
    assert!(
        head["history_revision"]
            .as_str()
            .is_some_and(|r| !r.is_empty())
    );

    // The untitled thread was named through the loopback provider.
    eventually("the automatic title", || async {
        let current = server
            .get_ok(&who, &format!("/api/v1/threads/{thread}"))
            .await?;
        Ok(current["title"] == MOCK_TITLE)
    })
    .await?;
    assert!(server.mock.completion_count() > 0);

    // Another account sees nothing: REST reads and both SSE streams stay isolated.
    for foreign in [
        path.clone(),
        format!("/api/v1/threads/{thread}/head"),
        format!("/api/v1/threads/{thread}/events"),
        format!("/api/v1/runs/{second_id}"),
        format!("/api/v1/runs/{second_id}/events"),
    ] {
        server
            .call(Method::GET, &foreign, Some(&outsider.token), None)
            .await?
            .expect_error(StatusCode::NOT_FOUND, "not_found")?;
    }

    server.teardown().await
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn run_events_are_valid_server_sent_events() -> TestResult {
    let server = Server::start().await?;
    server.seed_chat_model().await?;
    let who = server.account("sse", UserRole::User).await?;
    let thread = server.new_thread(&who).await?;
    server.submit(&who, &thread, &slow_prompt(2_000)).await?;
    let queued = server.submit(&who, &thread, "over sse").await?;
    let run_id = text(&queued, "run_id")?;

    // Opened while queued, the stream follows the run live and ends on its terminal event.
    let live = server
        .call(
            Method::GET,
            &format!("/api/v1/runs/{run_id}/events"),
            Some(&who.token),
            None,
        )
        .await?;
    assert_eq!(live.status, StatusCode::OK);
    assert!(live.header("content-type").starts_with("text/event-stream"));
    assert_eq!(live.header("cache-control"), "no-cache");
    assert_eq!(live.header("x-accel-buffering"), "no");
    let events = parse_sse(&String::from_utf8(live.bytes)?)?;
    assert!(matches!(
        events.first(),
        Some((_, ServerFrame::RunSnapshot { .. }))
    ));
    assert!(
        events
            .iter()
            .any(|(_, f)| matches!(f, ServerFrame::ItemStarted { .. }))
    );
    assert!(
        events
            .iter()
            .any(|(_, f)| matches!(f, ServerFrame::ItemDelta { .. }))
    );
    assert_eq!(
        events.last().and_then(|(_, f)| terminal_status(f)),
        Some(RunStatus::Completed)
    );
    for (id, frame) in &events {
        let seq = sse_seq(frame).ok_or_else(|| format!("unexpected SSE frame {frame:?}"))?;
        assert_eq!(*id, Some(seq), "SSE id must carry the frame seq: {frame:?}");
    }

    // A finished run replays as a single terminal snapshot.
    let replay = server
        .call(
            Method::GET,
            &format!("/api/v1/runs/{run_id}/events"),
            Some(&who.token),
            None,
        )
        .await?;
    let replayed = parse_sse(&String::from_utf8(replay.bytes)?)?;
    assert_eq!(replayed.len(), 1, "{replayed:?}");
    assert_eq!(terminal_status(&replayed[0].1), Some(RunStatus::Completed));

    // `after_seq` resumes a paginated stream instead of resetting it: replaying the finished
    // run from zero yields every sequenced frame in order, ending on its terminal frame.
    let resumed = server
        .call(
            Method::GET,
            &format!("/api/v1/runs/{run_id}/events?after_seq=0"),
            Some(&who.token),
            None,
        )
        .await?;
    let resumed = parse_sse(&String::from_utf8(resumed.bytes)?)?;
    assert!(
        resumed.len() > 1,
        "after_seq must replay frames, not a snapshot: {resumed:?}"
    );
    let mut last = 0;
    for (id, frame) in &resumed {
        let seq = sse_seq(frame).ok_or_else(|| format!("unsequenced replay frame {frame:?}"))?;
        assert_eq!(*id, Some(seq), "replayed SSE ids must stay monotonic");
        assert!(seq > last, "replay out of order: {resumed:?}");
        last = seq;
    }
    assert_eq!(
        terminal_status(&resumed.last().expect("a replay frame").1),
        Some(RunStatus::Completed)
    );

    // `Last-Event-ID` is the header equivalent and resumes from the same cursor.
    let with_header = server
        .call_with_headers(
            Method::GET,
            &format!("/api/v1/runs/{run_id}/events"),
            Some(&who.token),
            &[("last-event-id", "0")],
        )
        .await?;
    let with_header = parse_sse(&String::from_utf8(with_header.bytes)?)?;
    assert_eq!(with_header, resumed, "Last-Event-ID must match after_seq");

    server.teardown().await
}

/// A dropped SSE connection is only a transport disconnect: the run keeps going and a later
/// subscription resumes from the last seen sequence number.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn dropped_sse_connection_does_not_cancel_the_run() -> TestResult {
    let server = Server::start().await?;
    server.seed_chat_model().await?;
    let who = server.account("dropper", UserRole::User).await?;
    let thread = server.new_thread(&who).await?;
    let submitted = server.submit(&who, &thread, &slow_prompt(2_000)).await?;
    let run_id = text(&submitted, "run_id")?;

    // Read a live prefix, then drop the connection while the demo runner is still streaming.
    let mut live = server
        .events(Some(&who.token), &format!("/api/v1/runs/{run_id}/events"))
        .await?;
    live.expect_stream();
    let (_, first) = live.next().await?;
    let ServerFrame::RunSnapshot { snapshot } = first else {
        return Err(format!("expected a snapshot first, got {first:?}").into());
    };
    assert!(
        !snapshot.phase.status().is_terminal(),
        "the run finished before the disconnect"
    );
    let (last_id, last_frame) = live.next().await?;
    let last_seq = last_id.ok_or("a live run frame must carry its seq")?;
    assert_eq!(Some(last_seq), sse_seq(&last_frame));
    drop(live);

    // The run outlives the HTTP connection.
    server.wait_completed(&who, &run_id).await?;

    // Resuming from the last seen seq replays only the later frames and ends on the terminal one.
    let mut resumed = server
        .events(
            Some(&who.token),
            &format!("/api/v1/runs/{run_id}/events?after_seq={last_seq}"),
        )
        .await?;
    resumed.expect_stream();
    let mut last = last_seq;
    let mut count = 0;
    loop {
        let (id, frame) = resumed.next().await?;
        let seq = sse_seq(&frame).ok_or_else(|| format!("unsequenced resume frame {frame:?}"))?;
        assert!(seq > last, "the resume replayed seq {seq} after {last}");
        assert_eq!(id, Some(seq));
        last = seq;
        count += 1;
        if let Some(status) = terminal_status(&frame) {
            assert_eq!(status, RunStatus::Completed);
            break;
        }
    }
    assert!(count > 1, "the resume must cover the remaining frames");

    server.teardown().await
}

/// Parses an SSE body into `(id, frame)` pairs, skipping keep-alive comments.
fn parse_sse(body: &str) -> TestResult<Vec<(Option<i64>, ServerFrame)>> {
    let mut events = Vec::new();
    for block in body.split("\n\n") {
        if let Some(event) = parse_sse_block(block)? {
            events.push(event);
        }
    }
    Ok(events)
}

/// Parses one SSE block into `(id, frame)`, or `None` for a keep-alive comment or empty block.
fn parse_sse_block(block: &str) -> TestResult<Option<(Option<i64>, ServerFrame)>> {
    let mut id = None;
    let mut data = Vec::new();
    for line in block.lines() {
        if let Some(rest) = line.strip_prefix("data:") {
            data.push(rest.trim_start());
        } else if let Some(rest) = line.strip_prefix("id:") {
            id = Some(rest.trim().parse::<i64>()?);
        } else {
            assert!(
                line.is_empty() || line.starts_with(':'),
                "unexpected SSE line: {line}"
            );
        }
    }
    if data.is_empty() {
        return Ok(None);
    }
    Ok(Some((id, serde_json::from_str(&data.join("\n"))?)))
}

// ── Files ───────────────────────────────────────────────────────────────────

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn files_stream_round_trip_and_stay_private() -> TestResult {
    let server = Server::start().await?;
    let owner = server.account("owner", UserRole::User).await?;
    let outsider = server.account("outsider", UserRole::User).await?;

    // Larger than the 64 KiB copy buffer and not valid UTF-8.
    let content: Vec<u8> = (0..300_000_u32).map(|i| (i * 31 % 251) as u8).collect();
    let artifact = server
        .upload(&owner, "/api/v1/files", "../../data.bin", &content)
        .await?
        .expect(StatusCode::CREATED)?;
    let id = text(&artifact, "id")?;
    assert_eq!(artifact["name"], "data.bin", "path components are stripped");
    assert_eq!(artifact["size"], content.len());

    let path = format!("/api/v1/artifacts/{id}/content");
    let download = server
        .call(Method::GET, &path, Some(&owner.token), None)
        .await?;
    assert_eq!(download.status, StatusCode::OK);
    assert_eq!(download.header("x-content-type-options"), "nosniff");
    assert_eq!(download.header("content-length"), content.len().to_string());
    assert!(
        download
            .header("content-disposition")
            .starts_with("attachment;")
    );
    assert!(download.bytes == content, "downloaded bytes differ");

    // Active content is never served with its own type.
    let page = server
        .upload(&owner, "/api/v1/files", "x.html", b"<script>1</script>")
        .await?
        .expect(StatusCode::CREATED)?;
    let served = server
        .call(
            Method::GET,
            &format!("/api/v1/artifacts/{}/content", text(&page, "id")?),
            Some(&owner.token),
            None,
        )
        .await?;
    assert_eq!(served.header("content-type"), "application/octet-stream");

    server
        .call(Method::GET, &path, Some(&outsider.token), None)
        .await?
        .expect_error(StatusCode::NOT_FOUND, "not_found")?;
    server
        .call(Method::GET, &path, Some(&server.admin.token), None)
        .await?
        .expect_error(StatusCode::NOT_FOUND, "not_found")?;
    server
        .call(Method::GET, &path, None, None)
        .await?
        .expect_error(StatusCode::UNAUTHORIZED, "unauthenticated")?;
    let theirs = server.get_ok(&outsider, "/api/v1/files").await?;
    assert_eq!(theirs["files"], json!([]));
    let mine = server.get_ok(&owner, "/api/v1/files").await?;
    assert_eq!(mine["files"].as_array().map(Vec::len), Some(2));

    let too_big = vec![0_u8; usize::try_from(MAX_FILE_BYTES)? + 1];
    server
        .upload(&owner, "/api/v1/files", "big.bin", &too_big)
        .await?
        .expect_error(StatusCode::PAYLOAD_TOO_LARGE, "payload_too_large")?;
    assert!(server.artifacts.path().exists());

    server.teardown().await
}

// ── Bots, groups & projects ─────────────────────────────────────────────────

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn sidebar_history_keyset_and_owner_scoped_search() -> TestResult {
    let server = Server::start().await?;
    let who = server.account("history-owner", UserRole::User).await?;
    let outsider = server.account("history-outsider", UserRole::User).await?;
    let db = server.db.pool();
    let owner_id = Uuid::parse_str(&who.id)?;
    let project_id: Uuid = sqlx::query_scalar(
        "INSERT INTO projects (user_id, name) VALUES ($1, 'Starlight') RETURNING id",
    )
    .bind(owner_id)
    .fetch_one(db)
    .await?;

    let first_pin = server.new_thread(&who).await?;
    let second_pin = server.new_thread(&who).await?;
    let project_thread = text(
        &server
            .post(&who, "/api/v1/threads", json!({ "project_id": project_id }))
            .await?
            .expect(StatusCode::CREATED)?,
        "id",
    )?;
    let ordinary_thread = server.new_thread(&who).await?;
    let foreign_thread = server.new_thread(&outsider).await?;
    for (thread, title, pinned_at) in [
        (&first_pin, "First pin", Some("2026-09-02 00:00:00+00")),
        (&second_pin, "Second pin", Some("2026-09-01 00:00:00+00")),
        (&project_thread, "Project conversation", None),
        (&ordinary_thread, "Match %_\\ title", None),
    ] {
        sqlx::query(
            "UPDATE threads SET title = $2, pinned_at = $3::text::timestamptz,
                    updated_at = '2026-09-03 00:00:00.123456+00' WHERE id = $1",
        )
        .bind(Uuid::parse_str(thread)?)
        .bind(title)
        .bind(pinned_at)
        .execute(db)
        .await?;
    }

    let detail = server
        .get_ok(&who, &format!("/api/v1/projects/{project_id}"))
        .await?;
    let detail_threads = detail["threads"]
        .as_array()
        .ok_or("missing project threads")?;
    assert_eq!(ids(detail_threads), std::slice::from_ref(&project_thread));
    assert_eq!(detail_threads[0]["title"], "Project conversation");

    let first = server
        .get_ok(&who, "/api/v1/threads?kind=direct&limit=1")
        .await?;
    assert_eq!(ids(items(&first)?), std::slice::from_ref(&first_pin));
    let cursor = text(&first, "next_cursor")?;
    // The cursor carries its original key even if the anchor no longer exists.
    sqlx::query("DELETE FROM threads WHERE id = $1")
        .bind(Uuid::parse_str(&first_pin)?)
        .execute(db)
        .await?;
    let mut expected = [project_thread.clone(), ordinary_thread.clone()];
    expected.sort_unstable_by(|a, b| b.cmp(a));
    let expected = [second_pin.clone(), expected[0].clone(), expected[1].clone()];
    let mut cursor = Some(cursor);
    for (index, id) in expected.iter().enumerate() {
        let previous = cursor.take().ok_or("missing keyset cursor")?;
        let page = server
            .get_ok(&who, &format!("/api/v1/threads?limit=1&cursor={previous}"))
            .await?;
        assert_eq!(ids(items(&page)?), std::slice::from_ref(id));
        cursor = page["next_cursor"].as_str().map(str::to_owned);
        assert_eq!(cursor.is_some(), index < expected.len() - 1);
    }

    let preview = format!(
        "{} visible Match %_\\ word 你好",
        "earlier text ".repeat(40)
    );
    for (thread, body, archived, at) in [
        (
            &project_thread,
            preview.as_str(),
            false,
            "2026-09-01T00:00:00Z",
        ),
        (
            &project_thread,
            "Archived Match %_\\ message",
            true,
            "2026-09-02T00:00:00Z",
        ),
        (
            &second_pin,
            "Match any wildcard",
            false,
            "2026-09-01T00:00:00Z",
        ),
        (
            &second_pin,
            "Archived Match %_\\ only",
            true,
            "2026-09-02T00:00:00Z",
        ),
        (
            &foreign_thread,
            "Other account Match %_\\",
            false,
            "2026-09-02T00:00:00Z",
        ),
    ] {
        sqlx::query(
            "INSERT INTO messages (thread_id, role, content, archived, created_at)
                     VALUES ($1, 'user', $2, $3, $4::text::timestamptz)",
        )
        .bind(Uuid::parse_str(thread)?)
        .bind(body)
        .bind(archived)
        .bind(at)
        .execute(db)
        .await?;
    }
    let search_path = "/api/v1/threads?kind=direct&q=%20match%20%25_%5C%20";
    let first_result = server
        .get_ok(&who, &format!("{search_path}&limit=1"))
        .await?;
    let cursor = text(&first_result, "next_cursor")?;
    let second_result = server
        .get_ok(&who, &format!("{search_path}&limit=1&cursor={cursor}"))
        .await?;
    assert_eq!(ids(items(&first_result)?), [expected[1].clone()]);
    assert_eq!(ids(items(&second_result)?), [expected[2].clone()]);
    assert!(second_result.get("next_cursor").is_none());

    let scoped = server
        .get_ok(&who, &format!("{search_path}&project_id={project_id}"))
        .await?;
    let rows = items(&scoped)?;
    assert_eq!(ids(rows), [project_thread]);
    let excerpt = text(&rows[0], "excerpt")?;
    assert!(excerpt.contains("visible Match %_\\ word 你好"));
    assert!(excerpt.chars().count() <= 180);
    assert_eq!(rows[0]["project_name"], "Starlight");
    let title_only = server.get_ok(&who, "/api/v1/threads?q=title").await?;
    assert_eq!(ids(items(&title_only)?), [ordinary_thread]);
    assert!(items(&title_only)?[0].get("excerpt").is_none());
    assert_eq!(
        items(
            &server
                .get_ok(&outsider, &format!("{search_path}&project_id={project_id}"))
                .await?
        )?
        .as_slice(),
        [] as [Value; 0]
    );

    for path in [
        "/api/v1/threads?cursor=invalid",
        "/api/v1/threads?project_id=wrong",
    ] {
        server
            .call(Method::GET, path, Some(&who.token), None)
            .await?
            .expect_error(StatusCode::BAD_REQUEST, "invalid_pagination")?;
    }
    server
        .call(
            Method::GET,
            &format!("/api/v1/threads?q={}", "x".repeat(201)),
            Some(&who.token),
            None,
        )
        .await?
        .expect_error(StatusCode::BAD_REQUEST, "search_too_long")?;
    server.teardown().await
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn sidebar_bot_activity_stays_with_its_conversation() -> TestResult {
    let server = Server::start().await?;
    let who = server.account("bot-activity-owner", UserRole::User).await?;
    let outsider = server
        .account("bot-activity-outsider", UserRole::User)
        .await?;
    let atlas = server
        .post(&who, "/api/v1/bots", json!({ "name": "Atlas" }))
        .await?
        .expect(StatusCode::CREATED)?;
    let nova = server
        .post(&who, "/api/v1/bots", json!({ "name": "Nova" }))
        .await?
        .expect(StatusCode::CREATED)?;
    let group = server
        .post(
            &who,
            "/api/v1/bot-groups",
            json!({
                "name": "Voyage", "member_assistant_ids": [atlas["id"], nova["id"]],
            }),
        )
        .await?
        .expect(StatusCode::CREATED)?;
    let assistant = Uuid::parse_str(&text(&atlas, "id")?)?;
    let direct_thread = Uuid::parse_str(&text(&atlas, "direct_thread_id")?)?;
    let group_thread = Uuid::parse_str(&text(&group, "id")?)?;
    let db = server.db.pool();
    let handoff: Uuid = sqlx::query_scalar(
        "INSERT INTO runs (thread_id, assistant_id, origin, status, updated_at)
         VALUES ($1, $2, 'handoff', 'completed', '2026-09-02 01:00:00+00') RETURNING id",
    )
    .bind(direct_thread)
    .bind(assistant)
    .fetch_one(db)
    .await?;
    sqlx::query("INSERT INTO messages (thread_id, run_id, role, content, created_at)
                 VALUES ($1, $2, 'user', $3, '2026-09-02 00:00:00+00')")
        .bind(direct_thread).bind(handoff)
        .bind("Review password=fixture-value\nplease\n\nSelected excerpts from another conversation, provided for this request:\n[\"user: private source context\"]")
        .execute(db).await?;
    let group_reply: Uuid = sqlx::query_scalar(
        "INSERT INTO runs (thread_id, assistant_id, origin, status, updated_at)
         VALUES ($1, $2, 'group', 'completed', '2026-09-03 00:00:00+00') RETURNING id",
    )
    .bind(group_thread)
    .bind(assistant)
    .fetch_one(db)
    .await?;
    sqlx::query("INSERT INTO messages (thread_id, run_id, sender_assistant_id, role, content, archived, created_at)
                 VALUES ($1, $2, $3, 'assistant', 'The vessel is ready', false, '2026-09-03 00:00:00+00'),
                        ($1, NULL, $3, 'assistant', '[NO_REPLY]', false, '2026-09-04 00:00:00+00'),
                        ($1, NULL, $3, 'assistant', 'Archived draft', true, '2026-09-05 00:00:00+00')")
        .bind(group_thread).bind(group_reply).bind(assistant).execute(db).await?;
    sqlx::query("INSERT INTO runs (thread_id, assistant_id, origin, status, waiting_prompt, holds_thread, updated_at)
                 VALUES ($1, $2, 'group', 'running', NULL, true, '2026-09-04 00:00:00+00'),
                        ($1, $2, 'group', 'waiting_user', '{\"kind\":\"approval\"}', false, '2026-09-05 00:00:00+00'),
                        ($1, $2, 'group', 'waiting_user', '{\"kind\":\"computer_permission\"}', false, '2026-09-06 00:00:00+00')")
        .bind(group_thread).bind(assistant).execute(db).await?;

    let bots = server.get_ok(&who, "/api/v1/bots").await?;
    let bots = items(&bots)?;
    assert_eq!(bots[0]["id"], atlas["id"]);
    assert_eq!(bots[0]["direct_thread_id"], atlas["direct_thread_id"]);
    assert_eq!(
        bots[0]["last_message_preview"],
        "Review password=[redacted] please"
    );
    assert_eq!(bots[0]["last_message_role"], "user");
    assert_eq!(bots[0]["last_activity_at"], "2026-09-02T01:00:00Z");
    assert_eq!(bots[0]["waiting"], false);
    assert!(bots[0].get("run_status").is_none());
    assert_eq!(bots[1]["last_activity_at"], nova["created_at"]);
    assert!(bots[1].get("last_message_preview").is_none());

    let groups = server.get_ok(&who, "/api/v1/bot-groups").await?;
    let groups = items(&groups)?;
    assert_eq!(groups[0]["id"], group["id"]);
    assert_eq!(groups[0]["name"], "Voyage");
    assert_eq!(
        groups[0]["member_assistant_ids"],
        group["member_assistant_ids"]
    );
    assert_eq!(groups[0]["last_message_preview"], "The vessel is ready");
    assert_eq!(groups[0]["last_message_role"], "assistant");
    assert_eq!(groups[0]["last_activity_at"], "2026-09-03T00:00:00Z");
    assert_eq!(groups[0]["excerpt_bot_name"], "Atlas");
    assert_eq!(groups[0]["run_status"], "running");
    assert_eq!(groups[0]["waiting"], true);
    assert_eq!(groups[0]["waiting_kind"], "computer_permission");
    for path in ["/api/v1/bots", "/api/v1/bot-groups"] {
        assert_eq!(
            items(&server.get_ok(&outsider, path).await?)?.as_slice(),
            [] as [Value; 0]
        );
    }
    server.teardown().await
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn bots_groups_and_project_file_grants() -> TestResult {
    let server = Server::start().await?;
    server.seed_chat_model().await?;
    let who = server.account("keeper", UserRole::User).await?;
    let outsider = server.account("outsider", UserRole::User).await?;

    let mut bots = Vec::new();
    for (name, avatar) in [("Atlas", "orb:blue"), ("Nova", "star:red")] {
        let bot = server
            .post(
                &who,
                "/api/v1/bots",
                json!({ "name": name, "description": "qa", "instructions": "Be brief", "avatar": avatar }),
            )
            .await?
            .expect(StatusCode::CREATED)?;
        assert_eq!(bot["kind"], "bot");
        assert_eq!(bot["avatar"], avatar);
        bots.push(text(&bot, "id")?);
    }
    let atlas = bots[0].clone();
    let listed = server.get_ok(&who, "/api/v1/bots").await?;
    assert_eq!(items(&listed)?.len(), 2);
    server
        .post(
            &who,
            "/api/v1/bots",
            json!({ "name": "Bad", "avatar": "nope" }),
        )
        .await?
        .expect_error(StatusCode::BAD_REQUEST, "invalid_bot")?;
    server
        .call(
            Method::PATCH,
            &format!("/api/v1/bots/{atlas}"),
            Some(&who.token),
            Some(json!({ "name": "Stale", "expected_version": 999 })),
        )
        .await?
        .expect_error(StatusCode::CONFLICT, "bot_changed")?;
    server
        .call(
            Method::GET,
            &format!("/api/v1/bots/{atlas}"),
            Some(&outsider.token),
            None,
        )
        .await?
        .expect(StatusCode::NOT_FOUND)?;

    let archived = server
        .post(
            &who,
            &format!("/api/v1/bots/{}/archive", bots[1]),
            json!({}),
        )
        .await?
        .expect(StatusCode::OK)?;
    assert!(archived["archived_at"].is_string());
    let listed = server.get_ok(&who, "/api/v1/bots").await?;
    assert_eq!(items(&listed)?.len(), 1);
    let listed = server
        .get_ok(&who, "/api/v1/bots?include_archived=1")
        .await?;
    assert_eq!(items(&listed)?.len(), 2);
    server
        .post(
            &who,
            &format!("/api/v1/bots/{}/unarchive", bots[1]),
            json!({}),
        )
        .await?
        .expect(StatusCode::OK)?;

    // Groups.
    let group = server
        .post(
            &who,
            "/api/v1/bot-groups",
            json!({ "name": "Crew", "member_assistant_ids": bots }),
        )
        .await?
        .expect(StatusCode::CREATED)?;
    let group_id = text(&group, "id")?;
    assert_eq!(group["name"], "Crew");
    assert_eq!(group["kind"], "bot_group");
    let listed = server.get_ok(&who, "/api/v1/bot-groups").await?;
    assert_eq!(ids(items(&listed)?), std::slice::from_ref(&group_id));
    let renamed = server
        .call(
            Method::PATCH,
            &format!("/api/v1/bot-groups/{group_id}"),
            Some(&who.token),
            Some(json!({ "name": "Renamed crew" })),
        )
        .await?
        .expect(StatusCode::OK)?;
    assert_eq!(renamed["name"], "Renamed crew");
    let turn = server
        .post(
            &who,
            &format!("/api/v1/bot-groups/{group_id}/messages"),
            json!({ "message": "@Atlas status?" }),
        )
        .await?
        .expect(StatusCode::ACCEPTED)?;
    let group_run = text(&turn["run"], "run_id")?;
    server.wait_completed(&who, &group_run).await?;
    let messages = server
        .get_ok(&who, &format!("/api/v1/bot-groups/{group_id}/messages"))
        .await?;
    let replies: Vec<&str> = items(&messages)?
        .iter()
        .filter(|m| m["role"] == "assistant")
        .filter_map(|m| m["content"].as_str())
        .collect();
    assert_eq!(
        replies.len(),
        1,
        "only the mentioned Bot answers: {messages}"
    );
    assert!(
        replies[0].contains(&format!("Assistant: {atlas}")),
        "{messages}"
    );

    // Project file → Bot grant and revoke.
    let project = server
        .post(&who, "/api/v1/projects", json!({ "name": "Launch" }))
        .await?
        .expect(StatusCode::CREATED)?;
    let project_id = text(&project, "id")?;
    let upload = server
        .upload(
            &who,
            &format!("/api/v1/projects/{project_id}/files"),
            "plan.txt",
            b"ship it",
        )
        .await?
        .expect(StatusCode::CREATED)?;
    let artifact_id = text(&upload, "id")?;
    let files = server
        .get_ok(&who, &format!("/api/v1/projects/{project_id}/files"))
        .await?;
    assert_eq!(ids(items(&files)?), std::slice::from_ref(&artifact_id));
    let detail = server
        .get_ok(&who, &format!("/api/v1/projects/{project_id}"))
        .await?;
    assert_eq!(detail["name"], "Launch");
    assert_eq!(detail["files"][0]["id"], artifact_id.as_str());

    let grant = format!("/api/v1/bots/{atlas}/projects/{project_id}/files/{artifact_id}");
    let access_path = format!("/api/v1/bots/{atlas}/access");
    let access = server.get_ok(&who, &access_path).await?;
    assert_eq!(access["files"], json!([]));
    let granted = server
        .call(
            Method::PUT,
            &grant,
            Some(&who.token),
            Some(json!({ "enabled": true })),
        )
        .await?
        .expect(StatusCode::OK)?;
    assert_eq!(granted["files"][0]["artifact_id"], artifact_id.as_str());
    assert_eq!(granted["files"][0]["project_id"], project_id.as_str());
    assert_eq!(granted["files"][0]["name"], "plan.txt");
    assert_eq!(server.get_ok(&who, &access_path).await?, granted);
    server
        .call(
            Method::PUT,
            &grant,
            Some(&outsider.token),
            Some(json!({ "enabled": true })),
        )
        .await?
        .expect(StatusCode::NOT_FOUND)?;
    let revoked = server
        .call(
            Method::PUT,
            &grant,
            Some(&who.token),
            Some(json!({ "enabled": false })),
        )
        .await?
        .expect(StatusCode::OK)?;
    assert_eq!(revoked["files"], json!([]));
    assert_eq!(server.get_ok(&who, &access_path).await?["files"], json!([]));

    server
        .call(
            Method::DELETE,
            &format!("/api/v1/bot-groups/{group_id}"),
            Some(&who.token),
            None,
        )
        .await?
        .expect(StatusCode::NO_CONTENT)?;
    server
        .call(
            Method::DELETE,
            &format!("/api/v1/projects/{project_id}"),
            Some(&who.token),
            None,
        )
        .await?
        .expect(StatusCode::NO_CONTENT)?;

    server.teardown().await
}

/// A directed group reply credits its Bot both during the run and after reloading the transcript.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn bug_group_replies_are_credited_to_the_responding_bot() -> TestResult {
    let server = Server::start().await?;
    server.seed_chat_model().await?;
    let who = server.account("crew", UserRole::User).await?;
    let mut bots = Vec::new();
    for name in ["Atlas", "Nova"] {
        let bot = server
            .post(&who, "/api/v1/bots", json!({ "name": name }))
            .await?
            .expect(StatusCode::CREATED)?;
        bots.push(text(&bot, "id")?);
    }
    let group = server
        .post(
            &who,
            "/api/v1/bot-groups",
            json!({ "name": "Crew", "member_assistant_ids": bots }),
        )
        .await?
        .expect(StatusCode::CREATED)?;
    let path = format!("/api/v1/bot-groups/{}/messages", text(&group, "id")?);
    let turn = server
        .post(
            &who,
            &format!("{path}?reply_to_assistant_id={}", bots[0]),
            json!({ "message": "Could you share your status?" }),
        )
        .await?
        .expect(StatusCode::ACCEPTED)?;
    assert_eq!(turn["runs"].as_array().map(Vec::len), Some(1), "{turn}");
    assert_eq!(turn["run"]["assistant_id"], bots[0].as_str(), "{turn}");
    let run_id = text(&turn["run"], "run_id")?;
    server.wait_completed(&who, &run_id).await?;
    let snapshot = server
        .get_ok(&who, &format!("/api/v1/runs/{run_id}"))
        .await?;
    assert_eq!(snapshot["assistant_id"], bots[0].as_str(), "{snapshot}");

    let messages = server.get_ok(&who, &path).await?;
    let [prompt, reply] = items(&messages)?.as_slice() else {
        return Err(format!("expected a group prompt followed by one reply: {messages}").into());
    };
    assert_eq!(prompt["role"], "user", "{prompt}");
    assert_eq!(
        prompt["content"], "Could you share your status?",
        "{prompt}"
    );
    assert_eq!(prompt["origin"]["origin"], "human", "{prompt}");
    assert!(prompt["sender_assistant_id"].is_null(), "{prompt}");
    assert_eq!(reply["role"], "assistant", "{reply}");
    assert_eq!(reply["sender_assistant_id"], bots[0].as_str(), "{reply}");

    server.teardown().await
}

// ── Routines & memories ─────────────────────────────────────────────────────

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn routines_run_now_and_report_history() -> TestResult {
    let server = Server::start().await?;
    server.seed_chat_model().await?;
    let who = server.account("planner", UserRole::User).await?;
    let outsider = server.account("outsider", UserRole::User).await?;
    let bot = server
        .post(&who, "/api/v1/bots", json!({ "name": "Atlas" }))
        .await?
        .expect(StatusCode::CREATED)?;
    let bot_id = text(&bot, "id")?;

    let schedule = json!({ "recurrence": "interval", "interval_minutes": 120 });
    let mut routine_ids = Vec::new();
    for (name, owner) in [("Morning brief", Some(&bot_id)), ("Main review", None)] {
        let mut body = json!({ "name": name, "prompt": "Summarize", "schedule": schedule });
        if let Some(owner) = owner {
            body["assistant_id"] = json!(owner);
        }
        let routine = server
            .post(&who, "/api/v1/routines", body)
            .await?
            .expect(StatusCode::CREATED)?;
        assert_eq!(routine["name"], name);
        assert_eq!(routine["enabled"], true);
        assert_eq!(routine["delivery_mode"], "alongside");
        routine_ids.push(text(&routine, "id")?);
    }
    let listed = server.get_ok(&who, "/api/v1/routines").await?;
    let mut listed_ids = ids(items(&listed)?);
    listed_ids.sort();
    let mut expected = routine_ids.clone();
    expected.sort();
    assert_eq!(listed_ids, expected);
    let theirs = server.get_ok(&outsider, "/api/v1/routines").await?;
    assert_eq!(items(&theirs)?.as_slice(), [] as [Value; 0]);

    for (routine_id, name) in routine_ids.iter().zip(["Morning brief", "Main review"]) {
        let started = server
            .post(
                &who,
                &format!("/api/v1/routines/{routine_id}/run"),
                json!({}),
            )
            .await?
            .expect(StatusCode::ACCEPTED)?;
        assert_eq!(started["created"], true);
        let run_id = text(&started["run"], "run_id")?;
        let thread_id = text(&started["run"], "thread_id")?;
        server.wait_completed(&who, &run_id).await?;

        let history = server
            .get_ok(&who, &format!("/api/v1/routines/{routine_id}/runs"))
            .await?;
        let runs = items(&history)?;
        assert_eq!(runs.len(), 1, "{history}");
        assert_eq!(runs[0]["run_id"], run_id.as_str());
        assert_eq!(runs[0]["thread_id"], thread_id.as_str());
        assert_eq!(runs[0]["origin_name"], name);
        assert_eq!(runs[0]["status"], "completed");
        assert_eq!(runs[0]["expired"], false);
        assert!(runs[0]["finished_at"].is_string());

        // History keeps the name recorded at the time, not the current one.
        server
            .call(
                Method::PATCH,
                &format!("/api/v1/routines/{routine_id}"),
                Some(&who.token),
                Some(json!({ "name": "Renamed later" })),
            )
            .await?
            .expect(StatusCode::OK)?;
        let history = server
            .get_ok(&who, &format!("/api/v1/routines/{routine_id}/runs"))
            .await?;
        assert_eq!(history["items"][0]["origin_name"], name);

        server
            .call(
                Method::GET,
                &format!("/api/v1/routines/{routine_id}/runs"),
                Some(&outsider.token),
                None,
            )
            .await?
            .expect(StatusCode::NOT_FOUND)?;
    }

    server.teardown().await
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn memory_writes_keep_the_requested_admission_with_user_provenance() -> TestResult {
    let server = Server::start().await?;
    let owner = server.account("memory-owner", UserRole::User).await?;
    let outsider = server.account("memory-outsider", UserRole::User).await?;

    let manual = server
        .post(
            &owner,
            "/api/v1/memories",
            json!({ "content": "Uses keyboard shortcuts" }),
        )
        .await?
        .expect(StatusCode::CREATED)?;
    assert_eq!(manual["admission"], "curated");

    let durable = server
        .post(
            &owner,
            "/api/v1/memories",
            json!({ "content": "Uses keyboard shortcuts", "admission": "durable", "source": "agent" }),
        )
        .await?
        .expect(StatusCode::CREATED)?;
    assert_eq!(durable["id"], manual["id"]);
    assert_eq!(durable["admission"], "durable");
    assert_eq!(durable["source"], "user");

    let created = server
        .post(
            &owner,
            "/api/v1/memories",
            json!({ "content": "Uses a trackpad", "admission": "durable" }),
        )
        .await?
        .expect(StatusCode::CREATED)?;
    assert_eq!(created["admission"], "durable");
    assert_eq!(created["source"], "user");

    let path = format!("/api/v1/memories/{}", text(&durable, "id")?);
    let patch = json!({
        "content": "Uses keyboard shortcuts in the editor",
        "admission": "durable",
        "expected_updated_at": durable["updated_at"],
    });
    server
        .call(
            Method::PATCH,
            &path,
            Some(&outsider.token),
            Some(patch.clone()),
        )
        .await?
        .expect(StatusCode::NOT_FOUND)?;
    let edited = server
        .call(
            Method::PATCH,
            &path,
            Some(&owner.token),
            Some(patch.clone()),
        )
        .await?
        .expect(StatusCode::OK)?;
    assert_eq!(edited["admission"], "durable");
    assert_eq!(edited["source"], "user");
    assert_eq!(edited["content"], patch["content"]);
    server
        .call(Method::PATCH, &path, Some(&owner.token), Some(patch))
        .await?
        .expect_error(StatusCode::CONFLICT, "memory_changed")?;

    let listed = server.get_ok(&owner, "/api/v1/memories").await?;
    assert!(items(&listed)?.contains(&edited));
    server.teardown().await
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn memories_delete_and_restore_within_the_undo_window() -> TestResult {
    let server = Server::start().await?;
    let who = server.account("rememberer", UserRole::User).await?;
    let outsider = server.account("outsider", UserRole::User).await?;

    let memory = server
        .post(
            &who,
            "/api/v1/memories",
            json!({ "content": "Prefers short replies" }),
        )
        .await?
        .expect(StatusCode::CREATED)?;
    let id = text(&memory, "id")?;
    assert_eq!(memory["scope"], "account");
    assert_eq!(memory["source"], "user");
    let path = format!("/api/v1/memories/{id}");
    let restore = format!("{path}/restore");

    server
        .call(Method::DELETE, &path, Some(&outsider.token), None)
        .await?
        .expect(StatusCode::NOT_FOUND)?;
    server
        .call(Method::DELETE, &path, Some(&who.token), None)
        .await?
        .expect(StatusCode::NO_CONTENT)?;
    let listed = server.get_ok(&who, "/api/v1/memories").await?;
    assert_eq!(items(&listed)?.as_slice(), [] as [Value; 0]);
    server
        .post(&outsider, &restore, json!({}))
        .await?
        .expect(StatusCode::NOT_FOUND)?;

    let restored = server
        .post(&who, &restore, json!({}))
        .await?
        .expect(StatusCode::OK)?;
    assert_eq!(restored["content"], "Prefers short replies");
    let listed = server.get_ok(&who, "/api/v1/memories").await?;
    assert_eq!(ids(items(&listed)?), std::slice::from_ref(&id));

    // Age the next deletion past six seconds in the database instead of sleeping through it.
    server
        .call(Method::DELETE, &path, Some(&who.token), None)
        .await?
        .expect(StatusCode::NO_CONTENT)?;
    let aged = server
        .db
        .exec("UPDATE memories SET deleted_at = deleted_at - interval '7 seconds'")
        .await?;
    assert_eq!(aged, 1);
    server
        .post(&who, &restore, json!({}))
        .await?
        .expect_error(StatusCode::GONE, "memory_deleted")?;
    let listed = server.get_ok(&who, "/api/v1/memories").await?;
    assert_eq!(items(&listed)?.as_slice(), [] as [Value; 0]);

    server.teardown().await
}

// ── Administration ──────────────────────────────────────────────────────────

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn admin_integration_errors_include_provider_status_and_input_limits() -> TestResult {
    let server = Server::start().await?;
    let (provider_id, _) = server.seed_chat_model().await?;
    let test_speech = "/api/v1/admin/speech/test-synthesis";
    let speech =
        json!({ "provider_id": provider_id, "model": "tts-1", "voice": "alloy", "text": "Sample" });
    let rejected = server
        .post(&server.admin, test_speech, speech.clone())
        .await?
        .expect_error(StatusCode::BAD_GATEWAY, "speech_provider_http_error")?;
    assert_eq!(rejected["params"]["status"], 404, "{rejected}");
    assert!(
        rejected["message"]
            .as_str()
            .is_some_and(|text| text.contains("HTTP 404"))
    );

    let mut too_long = speech;
    too_long["max_text_characters"] = json!(4);
    let rejected = server
        .post(&server.admin, test_speech, too_long)
        .await?
        .expect_error(StatusCode::BAD_REQUEST, "speech_text_invalid")?;
    assert_eq!(rejected["params"]["max"], 4, "{rejected}");
    assert!(
        rejected["message"]
            .as_str()
            .is_some_and(|text| text.contains("1 and 4"))
    );

    for (query, code) in [
        ("offline", "search_http_error"),
        ("invalid", "search_response_invalid"),
    ] {
        let rejected = server
            .post(
                &server.admin,
                "/api/v1/admin/search/test",
                json!({ "provider": "searxng", "base_url": server.mock.base_url, "query": query }),
            )
            .await?
            .expect_error(StatusCode::BAD_GATEWAY, code)?;
        if query == "offline" {
            assert_eq!(rejected["params"]["status"], 503, "{rejected}");
            assert!(
                rejected["message"]
                    .as_str()
                    .is_some_and(|text| text.contains("HTTP 503"))
            );
        }
    }

    server.teardown().await
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn admin_providers_models_and_global_order() -> TestResult {
    let server = Server::start().await?;
    let (provider_id, first_model) = server.seed_chat_model().await?;
    let admin = server.admin.clone();

    let providers = server.get_ok(&admin, "/api/v1/admin/providers").await?;
    assert_eq!(items(&providers)?.len(), 1);
    assert_eq!(providers["items"][0]["has_api_key"], true);
    assert!(
        !providers.to_string().contains("sk-qa-fixture"),
        "API keys must never be returned"
    );

    let renamed = server
        .call(
            Method::PATCH,
            &format!("/api/v1/admin/providers/{provider_id}"),
            Some(&admin.token),
            Some(json!({ "name": "Loopback renamed" })),
        )
        .await?
        .expect(StatusCode::OK)?;
    assert_eq!(renamed["name"], "Loopback renamed");
    assert_eq!(renamed["base_url"], server.mock.base_url.as_str());
    assert_eq!(renamed["has_api_key"], true);

    let probe = server
        .post(
            &admin,
            &format!("/api/v1/admin/providers/{provider_id}/test"),
            json!({}),
        )
        .await?
        .expect(StatusCode::OK)?;
    assert_eq!(probe["ok"], true, "{probe}");
    assert_eq!(probe["models"], json!(["mock-a", "mock-b"]));
    let tested = server
        .post(
            &admin,
            &format!("/api/v1/admin/models/{first_model}/test"),
            json!({}),
        )
        .await?
        .expect(StatusCode::OK)?;
    assert_eq!(tested["ok"], true, "{tested}");
    assert_eq!(server.mock.completion_count(), 1);

    let second = server
        .post(
            &admin,
            "/api/v1/admin/models",
            json!({
                "provider_id": provider_id, "name": "Second", "remote_model": "claude-fixture",
                "reasoning_kind": "effort", "efforts": ["low", "high", "unmapped"],
                "default_effort": "high",
                "metadata": {
                    "effort_parameter": "thinking.level",
                    "effort_mapping": {"low": 1, "high": 7},
                    "unlisted": "model-metadata-fixture-private"
                }
            }),
        )
        .await?
        .expect(StatusCode::CREATED)?;
    let second_model = text(&second, "id")?;
    let patched = server
        .call(
            Method::PATCH,
            &format!("/api/v1/admin/models/{second_model}"),
            Some(&admin.token),
            Some(json!({ "name": "Second renamed", "context_window": 32_000 })),
        )
        .await?
        .expect(StatusCode::OK)?;
    assert_eq!(patched["name"], "Second renamed");
    assert_eq!(patched["context_window"], 32_000);
    assert_eq!(patched["remote_model"], "claude-fixture");
    assert_eq!(
        patched["metadata"],
        json!({
            "effort_parameter": "thinking.level",
            "effort_mapping": {"low": 1, "high": 7}
        })
    );
    let tested = server
        .post(
            &admin,
            &format!("/api/v1/admin/models/{second_model}/test"),
            json!({}),
        )
        .await?
        .expect(StatusCode::OK)?;
    assert_eq!(tested["ok"], true);
    assert_eq!(tested["parameter_accepted"], true);
    assert_eq!(
        server
            .mock
            .completions
            .lock()
            .unwrap_or_else(PoisonError::into_inner)[1]["thinking"]["level"],
        7,
    );

    // Global order and default are visible to ordinary accounts.
    let member = server.account("member", UserRole::User).await?;
    server
        .call(
            Method::PUT,
            "/api/v1/admin/models/order",
            Some(&admin.token),
            Some(json!({
                "model_ids": [second_model, first_model],
                "default_model_id": second_model,
            })),
        )
        .await?
        .expect(StatusCode::NO_CONTENT)?;
    let published = server.get_ok(&member, "/api/v1/models").await?;
    assert_eq!(
        ids(items(&published)?),
        [second_model.clone(), first_model.clone()]
    );
    assert_eq!(published["items"][0]["is_default"], true);
    assert_eq!(published["items"][1]["is_default"], false);
    assert_eq!(published["items"], published["models"]);
    let first = &published["items"][0];
    assert_eq!(first["provider_name"], "Loopback renamed");
    assert_eq!(first["icon"], "/brands/claude-color.svg");
    assert!(first.get("provider_icon").is_none());
    assert_eq!(first["reasoning_kind"], "effort");
    assert_eq!(first["efforts"], json!(["low", "high"]));
    assert_eq!(first["default_effort"], "high");
    for private in [
        "api_key",
        "base_url",
        "headers",
        "effort_parameter",
        "metadata",
        "last_test",
    ] {
        assert!(
            first.get(private).is_none(),
            "public model includes {private}"
        );
    }
    assert!(!published.to_string().contains("sk-qa-fixture"));
    assert!(
        !published
            .to_string()
            .contains("model-metadata-fixture-private")
    );
    server
        .call(
            Method::PUT,
            "/api/v1/admin/models/order",
            Some(&admin.token),
            Some(json!({ "model_ids": [first_model], "default_model_id": first_model })),
        )
        .await?
        .expect_error(StatusCode::CONFLICT, "model_order_changed")?;
    server
        .call(
            Method::PUT,
            "/api/v1/admin/models/order",
            Some(&member.token),
            Some(json!({ "model_ids": [] })),
        )
        .await?
        .expect_error(StatusCode::FORBIDDEN, "admin_required")?;

    server
        .call(
            Method::DELETE,
            &format!("/api/v1/admin/models/{first_model}"),
            Some(&admin.token),
            None,
        )
        .await?
        .expect(StatusCode::NO_CONTENT)?;
    let models = server.get_ok(&admin, "/api/v1/admin/models").await?;
    assert_eq!(ids(items(&models)?), std::slice::from_ref(&second_model));
    server
        .call(
            Method::DELETE,
            &format!("/api/v1/admin/providers/{provider_id}"),
            Some(&admin.token),
            None,
        )
        .await?
        .expect(StatusCode::NO_CONTENT)?;
    let providers = server.get_ok(&admin, "/api/v1/admin/providers").await?;
    assert_eq!(items(&providers)?.as_slice(), [] as [Value; 0]);

    server.teardown().await
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn admin_provider_test_persistence_and_unknown_sync_capabilities() -> TestResult {
    let server = Server::start().await?;
    let (provider_id, existing_model_id) = server.seed_chat_model().await?;
    let admin = server.admin.clone();

    let initial = server.get_ok(&admin, "/api/v1/admin/providers").await?;
    assert!(initial["items"][0].get("last_test").is_none());

    let patched = server
        .call(
            Method::PATCH,
            &format!("/api/v1/admin/providers/{provider_id}"),
            Some(&admin.token),
            Some(json!({ "discover_models": true, "headers": { "x-custom-secret": "secret-val-123" } })),
        )
        .await?
        .expect(StatusCode::OK)?;
    assert_eq!(patched["header_names"], json!(["x-custom-secret"]));
    assert!(!patched.to_string().contains("secret-val-123"));

    let probe = server
        .post(
            &admin,
            &format!("/api/v1/admin/providers/{provider_id}/test"),
            json!({}),
        )
        .await?
        .expect(StatusCode::OK)?;
    assert_eq!(probe["ok"], true, "{probe}");
    assert_eq!(probe["status"], 200);
    assert_eq!(probe["model_count"], 2);
    assert!(probe["latency_ms"].is_u64());
    assert!(probe["checked_at"].is_string());
    assert!(!probe.to_string().contains("sk-qa-fixture"));
    assert!(!probe.to_string().contains("secret-val-123"));

    let reloaded = server.get_ok(&admin, "/api/v1/admin/providers").await?;
    let restored = &reloaded["items"][0]["last_test"];
    assert_eq!(restored["ok"], true);
    assert_eq!(restored["status"], 200);
    assert_eq!(restored["model_count"], 2);
    assert_eq!(restored["latency_ms"], probe["latency_ms"]);
    assert_eq!(restored["checked_at"], probe["checked_at"]);
    assert_eq!(
        reloaded["items"][0]["header_names"],
        json!(["x-custom-secret"])
    );
    assert!(!reloaded.to_string().contains("sk-qa-fixture"));
    assert!(!reloaded.to_string().contains("secret-val-123"));

    let configured = server
        .post(
            &admin,
            "/api/v1/admin/models",
            json!({
                "provider_id": provider_id,
                "name": "Configured chat",
                "remote_model": "configured-unknown",
                "context_window": 32_000,
                "supports_tools": true,
            }),
        )
        .await?
        .expect(StatusCode::CREATED)?;
    let configured_id = text(&configured, "id")?;

    let synced = server
        .post(
            &admin,
            &format!("/api/v1/admin/providers/{provider_id}/sync"),
            json!({}),
        )
        .await?
        .expect(StatusCode::OK)?;
    assert_eq!(synced["imported"], 2);
    let models_page = server.get_ok(&admin, "/api/v1/admin/models").await?;
    let models = items(&models_page)?;
    let existing = models
        .iter()
        .find(|m| m["id"] == existing_model_id)
        .expect("existing model preserved");
    assert_eq!(existing["context_window"], 64_000);
    assert_eq!(existing["supports_tools"], false);
    let preserved = models
        .iter()
        .find(|m| m["id"] == configured_id)
        .expect("configured model preserved");
    assert_eq!(preserved["context_window"], 32_000);
    assert_eq!(preserved["supports_tools"], true);
    for remote_id in ["mock-a", "mock-b"] {
        let imported = models
            .iter()
            .find(|m| m["remote_model"] == remote_id)
            .expect("imported model present");
        assert_eq!(imported["enabled"], false);
        assert_eq!(imported["context_window"], 0);
        assert_eq!(imported["supports_tools"], false);
    }

    // Enabling an unknown-window synced model exposes context_window=0 publicly and uses
    // UNKNOWN_CONTEXT_WINDOW in the engine budget without altering the underlying SQL CHECK.
    let imported_id = text(
        models
            .iter()
            .find(|m| m["remote_model"] == "mock-a")
            .expect("mock-a present"),
        "id",
    )?;
    server
        .call(
            Method::PATCH,
            &format!("/api/v1/admin/models/{imported_id}"),
            Some(&admin.token),
            Some(json!({ "enabled": true })),
        )
        .await?
        .expect(StatusCode::OK)?;
    let public_models = server.get_ok(&admin, "/api/v1/models").await?;
    let public_imported = items(&public_models)?
        .iter()
        .find(|m| m["id"] == imported_id)
        .expect("enabled unknown-window model in public list");
    assert_eq!(public_imported["context_window"], 0);

    let provider_record = server.db.store().get_provider(provider_id.parse()?).await?;
    let model_record = server.db.store().get_model(imported_id.parse()?).await?;
    let engine_cfg =
        ochi_engine::models::provider_config_from_records(&provider_record, &model_record, "");
    assert_eq!(engine_cfg.context_window, 0);
    assert_eq!(
        ochi_llm::effective_context_window(&engine_cfg),
        ochi_llm::UNKNOWN_CONTEXT_WINDOW
    );

    // last_test error_code + error_params are localized per request locale and unallowlisted
    // fields stored in DB are stripped from AdminProviderDto.
    server
        .db
        .store()
        .save_provider_test(
            provider_id.parse()?,
            &json!({
                "ok": false,
                "status": 502,
                "error_code": "provider_model_list_rejected",
                "error_params": { "status": 502 },
                "error": "English fallback",
            }),
        )
        .await?;
    let zh_providers = server
        .http
        .get(format!("http://{}/api/v1/admin/providers", server.addr))
        .bearer_auth(&admin.token)
        .header("Accept-Language", "zh-CN")
        .send()
        .await?;
    assert_eq!(zh_providers.status(), StatusCode::OK);
    let zh_body: Value = zh_providers.json().await?;
    let zh_error = zh_body["items"][0]["last_test"]["error"]
        .as_str()
        .expect("localized last_test error");
    assert_ne!(zh_error, "English fallback");
    assert!(zh_error.contains("502"));

    server.teardown().await
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn admin_users_safe_deletion_settings_and_health() -> TestResult {
    let server = Server::start().await?;
    server.seed_chat_model().await?;
    let admin = server.admin.clone();

    // Create, read, update.
    let created = server
        .post(
            &admin,
            "/api/v1/admin/users",
            json!({ "username": "casey", "display_name": "Casey", "password": PASSWORD }),
        )
        .await?
        .expect(StatusCode::CREATED)?;
    let casey_id = text(&created, "id")?;
    assert_eq!(created["role"], "user");
    assert!(!created.to_string().contains("password"));
    server
        .post(
            &admin,
            "/api/v1/admin/users",
            json!({ "username": "short", "password": "123" }),
        )
        .await?
        .expect_error(StatusCode::BAD_REQUEST, "password_too_short")?;
    let user_path = format!("/api/v1/admin/users/{casey_id}");
    let patched = server
        .call(
            Method::PATCH,
            &user_path,
            Some(&admin.token),
            Some(json!({ "display_name": "Casey Q" })),
        )
        .await?
        .expect(StatusCode::OK)?;
    assert_eq!(patched["display_name"], "Casey Q");
    let users = server.get_ok(&admin, "/api/v1/admin/users").await?;
    assert_eq!(items(&users)?.len(), 2);
    let casey = Account {
        token: server.login("casey", PASSWORD).await?,
        id: casey_id.clone(),
        username: "casey".to_owned(),
    };

    // Safe deletion refusals: yourself, the last administrator, and an account with live work.
    server
        .call(
            Method::DELETE,
            &format!("/api/v1/admin/users/{}", admin.id),
            Some(&admin.token),
            None,
        )
        .await?
        .expect_error(StatusCode::CONFLICT, "user_delete_self")?;
    server
        .call(
            Method::PATCH,
            &format!("/api/v1/admin/users/{}", admin.id),
            Some(&admin.token),
            Some(json!({ "role": "user" })),
        )
        .await?
        .expect_error(StatusCode::CONFLICT, "last_admin_required")?;

    let thread = server.new_thread(&casey).await?;
    let run = server.submit(&casey, &thread, &slow_prompt(24_000)).await?;
    let run_id = text(&run, "run_id")?;
    server
        .call(Method::DELETE, &user_path, Some(&admin.token), None)
        .await?
        .expect_error(StatusCode::CONFLICT, "account_busy")?;
    server.get_ok(&casey, "/api/v1/auth/me").await?;
    server
        .post(&casey, &format!("/api/v1/runs/{run_id}/cancel"), json!({}))
        .await?
        .expect(StatusCode::OK)?;
    // The executor releases the account shortly after the run turns terminal.
    eventually("the idle account to be deletable", || async {
        let reply = server
            .call(Method::DELETE, &user_path, Some(&admin.token), None)
            .await?;
        if reply.status == StatusCode::CONFLICT {
            return Ok(false);
        }
        reply.expect(StatusCode::NO_CONTENT)?;
        Ok(true)
    })
    .await?;
    server
        .call(Method::GET, "/api/v1/auth/me", Some(&casey.token), None)
        .await?
        .expect_error(StatusCode::UNAUTHORIZED, "unauthenticated")?;
    let users = server.get_ok(&admin, "/api/v1/admin/users").await?;
    assert_eq!(
        items(&users)?
            .iter()
            .filter_map(|u| u["username"].as_str())
            .collect::<Vec<_>>(),
        [admin.username.as_str()],
        "{} must be gone",
        casey.username
    );

    // Settings are partial patches and reach ordinary accounts.
    let member = server.account("member", UserRole::User).await?;
    let before = server.get_ok(&admin, "/api/v1/admin/settings").await?;
    assert_eq!(before["bot_process_visible"], false);
    assert_eq!(before["debug_mode"], false);
    let saved = server
        .call(
            Method::PATCH,
            "/api/v1/admin/settings",
            Some(&admin.token),
            Some(json!({ "bot_process_visible": true, "debug_mode": true })),
        )
        .await?
        .expect(StatusCode::OK)?;
    assert_eq!(saved["bot_process_visible"], true);
    assert_eq!(saved["debug_mode"], true);
    assert_eq!(saved["max_tool_rounds"], before["max_tool_rounds"]);
    assert_eq!(
        server.get_ok(&admin, "/api/v1/admin/settings").await?,
        saved
    );
    let me = server.get_ok(&member, "/api/v1/auth/me").await?;
    assert_eq!(me["bot_process_visible"], true);
    let saved = server
        .call(
            Method::PATCH,
            "/api/v1/admin/settings",
            Some(&admin.token),
            Some(json!({ "debug_mode": false })),
        )
        .await?
        .expect(StatusCode::OK)?;
    assert_eq!(saved["bot_process_visible"], true);
    assert_eq!(saved["debug_mode"], false);

    let health = server.get_ok(&admin, "/api/v1/admin/health").await?;
    assert_eq!(health["status"], "ok");
    assert_eq!(health["database"], "ok");
    assert_eq!(health["workspace"], "disabled");
    assert_eq!(health["active_runs"], 0);
    assert_eq!(health["version"], "0.0.0-qa");
    assert!(
        health["schema_sha256"]
            .as_str()
            .is_some_and(|s| !s.is_empty())
    );

    server.teardown().await
}

#[tokio::test]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn attachment_only_user_message_persists_across_reload() -> TestResult {
    let server = Server::start().await?;
    server.seed_chat_model().await?;
    let who = server.account("chatter", UserRole::User).await?;
    let thread = server.new_thread(&who).await?;

    // Empty message without attachments must still be rejected.
    server
        .post(
            &who,
            &format!("/api/v1/threads/{thread}/runs"),
            json!({ "message": "   ", "attachment_ids": [] }),
        )
        .await?
        .expect_error(StatusCode::BAD_REQUEST, "message_required")?;

    // Upload a file, then send an attachment-only message (blank body).
    let artifact = server
        .upload(
            &who,
            "/api/v1/files",
            "qa-version-notes.txt",
            b"hello notes\n",
        )
        .await?
        .expect(StatusCode::CREATED)?;
    let artifact_id = text(&artifact, "id")?;

    let accepted = server
        .post(
            &who,
            &format!("/api/v1/threads/{thread}/runs"),
            json!({ "message": "", "attachment_ids": [&artifact_id] }),
        )
        .await?
        .expect(StatusCode::ACCEPTED)?;
    let run_id = text(&accepted["run"], "run_id")?;

    // Wait for the run to complete.
    server.wait_completed(&who, &run_id).await?;

    // Simulate reload: fresh head + messages fetch.
    let head = server
        .get_ok(&who, &format!("/api/v1/threads/{thread}/head"))
        .await?;
    assert_eq!(text(&head["latest_run"], "run_id")?, run_id);

    let messages = server
        .get_ok(
            &who,
            &format!("/api/v1/threads/{thread}/messages?limit=200"),
        )
        .await?;
    let list = items(&messages)?;
    let user_msg = list
        .iter()
        .find(|m| m["role"] == "user")
        .ok_or("missing persisted user message for attachment-only send")?;
    assert_eq!(user_msg["content"], "");
    assert_eq!(user_msg["run_id"], run_id);
    let attachments = user_msg["attachments"]
        .as_array()
        .ok_or("missing attachments array on persisted user message")?;
    assert_eq!(attachments.len(), 1);
    assert_eq!(attachments[0]["id"], artifact_id);
    assert_eq!(attachments[0]["name"], "qa-version-notes.txt");

    server.teardown().await
}
