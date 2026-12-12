//! Isolated PostgreSQL tests for the administrator HTTP routes.

#![allow(clippy::unwrap_used, clippy::expect_used)]

#[path = "fixtures/admin_run_records.rs"]
mod admin_run_records;
#[path = "../../ochi-store/tests/common/mod.rs"]
mod pg;

use std::sync::Arc;
use std::time::Duration;

use axum::Router;
use axum::body::{Body, to_bytes};
use axum::http::{Method, Request, StatusCode, header};
use axum::response::Response;
use chrono::{TimeDelta, Utc};
use ochi_engine::agent_loop::RunnerMode;
use ochi_engine::{EngineConfig, OchiEngine};
use ochi_protocol::domain::{UserDto, UserRole};
use ochi_protocol::ids::ProviderId;
use ochi_server::extractors::hash_session_token;
use ochi_server::routes::build_router;
use ochi_server::selfupdate::{BuildIdentity, SelfUpdateConfig, SelfUpdateManager};
use ochi_server::state::{AppState, ArtifactDiskStore};
use ochi_store::assistants::SaveBotInput;
use ochi_store::users::NewUser;
use ochi_workspace::WorkspaceManager;
use pg::{TestDb, TestResult};
use serde_json::{Value, json};
use tower::ServiceExt;
use uuid::Uuid;

const PROVIDERS: &str = "/api/v1/admin/providers";
const WORKSPACES: &str = "/api/v1/admin/workspaces";
const MAX_FILE_BYTES: u64 = 1 << 20;

struct Fixture {
    files: tempfile::TempDir,
    db: TestDb,
    engine: OchiEngine,
    app: Router,
    token: String,
}

impl Fixture {
    async fn start(db: TestDb, workspace: Option<WorkspaceManager>) -> TestResult<Self> {
        let files = tempfile::tempdir()?;
        let store = db.store().clone();
        let admin = store
            .create_user(NewUser {
                username: "fixture-admin",
                display_name: "Fixture admin",
                password_hash: "",
                role: UserRole::Admin,
                enabled: true,
            })
            .await?;
        let token = Uuid::new_v4().to_string();
        store
            .create_login_session(
                &hash_session_token(&token),
                admin.id,
                Utc::now() + TimeDelta::minutes(5),
            )
            .await?;
        let engine = OchiEngine::start(
            store.clone(),
            workspace,
            EngineConfig {
                runner_mode: RunnerMode::Demo,
                artifacts_root: files.path().to_path_buf(),
                ..EngineConfig::default()
            },
        )
        .await?;
        let updater = Arc::new(SelfUpdateManager::new(SelfUpdateConfig {
            current: BuildIdentity {
                version: "0.0.0-qa".to_owned(),
                revision: String::new(),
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
        let app = build_router(AppState {
            store,
            engine: engine.clone(),
            artifacts: ArtifactDiskStore::new(files.path().to_path_buf(), MAX_FILE_BYTES),
            updater,
            secure_cookies: false,
            max_file_bytes: MAX_FILE_BYTES,
        });
        Ok(Self {
            files,
            db,
            engine,
            app,
            token,
        })
    }

    async fn send(&self, method: Method, path: &str, json: Value) -> TestResult<Response> {
        let request = Request::builder()
            .method(method)
            .uri(path)
            .header(header::CONTENT_TYPE, "application/json")
            .header(header::AUTHORIZATION, format!("Bearer {}", self.token))
            .body(Body::from(json.to_string()))?;
        Ok(self.app.clone().oneshot(request).await?)
    }

    async fn create_account(&self) -> TestResult<UserDto> {
        Ok(self
            .db
            .store()
            .create_user(NewUser {
                username: "fixture-owner",
                display_name: "Fixture owner",
                password_hash: "",
                role: UserRole::User,
                enabled: true,
            })
            .await?)
    }

    async fn finish(self) -> TestResult {
        self.engine.shutdown(Some(Duration::from_secs(10))).await;
        drop(self.app);
        drop(self.files);
        self.db.teardown().await
    }
}

async fn response_json(response: Response, status: StatusCode) -> TestResult<Value> {
    assert_eq!(response.status(), status);
    let bytes = to_bytes(response.into_body(), 1 << 20).await?;
    Ok(serde_json::from_slice(&bytes)?)
}

fn assert_header_names(provider: &Value, names: &[&str], inputs: &[&str]) {
    assert!(
        provider["header_names"] == json!(names),
        "unexpected provider header names"
    );
    assert!(
        provider.get("headers").is_none(),
        "provider includes a header map"
    );
    assert!(
        provider.get("api_key").is_none(),
        "provider includes an API key"
    );
    let response = provider.to_string();
    assert!(
        !inputs.iter().any(|value| response.contains(value)),
        "provider includes a secret input"
    );
}

#[tokio::test]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn admin_provider_header_edits_merge_and_clear_atomically() -> TestResult {
    let db = TestDb::acquire().await?;
    let fixture = Fixture::start(db, None).await?;
    let original = Uuid::new_v4().to_string();
    let replacement = Uuid::new_v4().to_string();
    let api_key = Uuid::new_v4().to_string();
    let inputs = [original.as_str(), replacement.as_str(), api_key.as_str()];

    let response = fixture
        .app
        .clone()
        .oneshot(Request::builder().uri(PROVIDERS).body(Body::empty())?)
        .await?;
    assert_eq!(response.status(), StatusCode::UNAUTHORIZED);

    let created = response_json(
        fixture
            .send(
                Method::POST,
                PROVIDERS,
                json!({
                    "name": "Fixture provider",
                    "base_url": "http://127.0.0.1:9",
                    "discover_models": false,
                    "api_key": api_key,
                    "headers": { "X-Keep": original, "X-Replace": original, "X-Clear": original },
                }),
            )
            .await?,
        StatusCode::CREATED,
    )
    .await?;
    assert_header_names(&created, &["X-Clear", "X-Keep", "X-Replace"], &inputs);
    let id: ProviderId = serde_json::from_value(created["id"].clone())?;
    let path = format!("{PROVIDERS}/{id}");

    let edited = response_json(fixture.send(Method::PATCH, &path, json!({
        "headers": { "X-Keep": "   ", "X-Replace": replacement, "X-Clear": replacement },
        "clear_headers": ["X-Clear"],
    })).await?, StatusCode::OK).await?;
    assert_header_names(&edited, &["X-Keep", "X-Replace"], &inputs);

    let (left, right) = tokio::try_join!(
        fixture.send(
            Method::PATCH,
            &path,
            json!({ "headers": { "X-Left": original } })
        ),
        fixture.send(
            Method::PATCH,
            &path,
            json!({ "headers": { "X-Right": replacement } })
        ),
    )?;
    assert_eq!(left.status(), StatusCode::OK);
    assert_eq!(right.status(), StatusCode::OK);

    let error = fixture
        .send(
            Method::PATCH,
            &path,
            json!({
                "headers": { "X-Invalid": { "value": original } },
                "clear_headers": ["X-Keep"],
            }),
        )
        .await?;
    let error = response_json(error, StatusCode::BAD_REQUEST).await?;
    assert!(
        !inputs.iter().any(|value| error.to_string().contains(value)),
        "validation exposed an input"
    );

    let edited = response_json(
        fixture
            .send(Method::PATCH, &path, json!({ "enabled": false }))
            .await?,
        StatusCode::OK,
    )
    .await?;
    let names = ["X-Keep", "X-Left", "X-Replace", "X-Right"];
    assert_header_names(&edited, &names, &inputs);
    let listed = response_json(
        fixture.send(Method::GET, PROVIDERS, Value::Null).await?,
        StatusCode::OK,
    )
    .await?;
    assert_header_names(&listed["items"][0], &names, &inputs);
    let stored = fixture.db.store().get_provider(id).await?;
    assert_eq!(stored.headers["X-Keep"].as_str(), Some(&*original));
    assert_eq!(stored.headers["X-Replace"].as_str(), Some(&*replacement));
    assert_eq!(stored.api_key, api_key);

    let cleared = response_json(
        fixture
            .send(Method::PATCH, &path, json!({ "clear_headers": names }))
            .await?,
        StatusCode::OK,
    )
    .await?;
    assert_header_names(&cleared, &[], &inputs);
    fixture.finish().await
}

#[cfg(unix)]
#[tokio::test]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn admin_workspace_reset_accepts_only_main_keys() -> TestResult {
    use axum::{Json, routing::get};
    use ochi_workspace::{ADMIN_USER_ID, WorkspaceConfig};
    use tokio::{net::UnixListener, sync::oneshot};

    let db = TestDb::acquire().await?;
    // A private in-process Docker fixture serves inspection only.
    let socket_dir = tempfile::tempdir_in("/tmp")?;
    let socket = socket_dir.path().join("docker.sock");
    let listener = UnixListener::bind(&socket)?;
    let docker = Router::new().route(
        "/v1.44/containers/{id}/json",
        get(|| async {
            (
                StatusCode::NOT_FOUND,
                Json(json!({ "message": "fixture container absent" })),
            )
        }),
    );
    let (stop, stopped) = oneshot::channel::<()>();
    let mock = tokio::spawn(async move {
        axum::serve(listener, docker)
            .with_graceful_shutdown(async {
                let _ = stopped.await;
            })
            .await
    });
    let workspace = WorkspaceManager::connect(WorkspaceConfig {
        socket: socket.to_string_lossy().into_owned(),
        ..WorkspaceConfig::default()
    })?;
    let fixture = Fixture::start(db, Some(workspace)).await?;
    let owner = fixture.create_account().await?;
    let main = fixture.db.store().ensure_main_assistant(owner.id).await?;
    let bot = fixture
        .db
        .store()
        .save_bot(
            owner.id,
            SaveBotInput {
                bot_id: None,
                name: "Fixture Bot",
                description: "",
                instructions: "",
                avatar: "",
                expected_version: None,
            },
        )
        .await?;

    let listed = response_json(
        fixture.send(Method::GET, WORKSPACES, Value::Null).await?,
        StatusCode::OK,
    )
    .await?;
    let items = listed["items"]
        .as_array()
        .ok_or("missing workspace items")?;
    assert_eq!(items.len(), 3);
    assert_eq!(items[0]["id"], ADMIN_USER_ID);
    assert_eq!(items[0]["kind"], "control");
    assert!(
        items
            .iter()
            .any(|item| item["id"] == main.computer_id.as_str()
                && item["kind"] == "workspace"
                && item["user_id"] == owner.id.to_string())
    );
    assert!(
        items
            .iter()
            .all(|item| item["id"] != bot.computer_id.as_str())
    );

    // Keep the account busy so even the valid main key reaches no cleanup.
    let guard = fixture.engine.accounts().begin(owner.id)?;
    let account_id = owner.id.to_string();
    for (id, status, code) in [
        (ADMIN_USER_ID, StatusCode::BAD_REQUEST, "bad_request"),
        (bot.computer_id.as_str(), StatusCode::NOT_FOUND, "not_found"),
        (account_id.as_str(), StatusCode::NOT_FOUND, "not_found"),
        ("main-unknown", StatusCode::NOT_FOUND, "not_found"),
        (
            main.computer_id.as_str(),
            StatusCode::CONFLICT,
            "account_busy",
        ),
    ] {
        let path = format!("{WORKSPACES}/{id}");
        let body = response_json(
            fixture.send(Method::DELETE, &path, Value::Null).await?,
            status,
        )
        .await?;
        assert_eq!(body["code"], code);
    }
    drop(guard);
    fixture.finish().await?;
    let _ = stop.send(());
    mock.await??;
    Ok(())
}
