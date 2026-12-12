#[path = "../../../../../ochi-store/tests/common/mod.rs"]
mod pg;

use std::sync::atomic::{AtomicUsize, Ordering};

use axum::http::HeaderMap;
use axum::routing::{get, post};
use axum::{Router, response::IntoResponse};
use ochi_engine::agent_loop::RunnerMode;
use ochi_engine::{EngineConfig, OchiEngine};
use ochi_protocol::api::ProviderDto;
use ochi_protocol::domain::UserRole;
use ochi_store::users::NewUser;
use reqwest::{Client, Method, StatusCode};
use tokio::net::TcpListener;

use super::*;
use crate::extractors::ApiJson;
use crate::routes::{admin::router_with_catalog, auth, files};
use crate::selfupdate::{BuildIdentity, SelfUpdateConfig, SelfUpdateManager};
use crate::state::ArtifactDiskStore;

const SAMPLE_PNG: &str =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP438AAAAQBAYDFKhhdAAAAAElFTkSuQmCC";
const SAMPLE_PNG_HEX: &str = "89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c49444154789c63f8dfc0000004010180c52a185d0000000049454e44ae426082";

fn directory(version: i32) -> Value {
    json!({
        "relay": {
            "name": "Relay",
            "api": "https://relay.example.invalid/v1",
            "models": {
                "compat/relay-model": {
                    "name": "Relay Model", "canonical_model_id": "relay-model",
                    "tool_call": true, "reasoning": true, "structured_output": true,
                    "modalities": {"input": ["text", "image"], "output": ["text"]},
                    "limit": {"context": 100_000 * version, "output": 8192},
                    "reasoning_options": [{"type": "effort", "values": ["default", "low", "high", "low"]}]
                },
                "relay-embedding": {"name": "Relay Embedding", "type": "embedding", "tool_call": false}
            }
        },
        "other": {
            "name": "Alternate catalog",
            "models": {
                "catalog-only": {"name": "Selected reference", "tool_call": true, "structured_output": false,
                    "modalities": {"input": ["text"], "output": ["text", "image"]}, "limit": {"context": 12_000 * version}},
                "another/foo": {"name": "Ambiguous A", "canonical_model_id": "another/foo"}
            }
        },
        "openai": {
            "name": "OpenAI",
            "models": {
                "gpt-test": {"name": "GPT Test", "tool_call": false, "reasoning": false, "modalities": {"input": ["text"]}},
                "provider/foo": {"name": "Ambiguous B", "canonical_model_id": "provider/foo"}
            }
        }
    })
}

fn relay_provider() -> ProviderRecord {
    ProviderRecord {
        provider: ProviderDto {
            id: ProviderId::new_v7(),
            name: "Relay".to_owned(),
            protocol: ProviderProtocol::OpenAiResponses,
            base_url: "https://relay.example.invalid/v1".to_owned(),
            enabled: true,
            has_api_key: false,
            timeout_seconds: 60,
            discover_models: true,
            allow_no_key: true,
            last_synced_at: None,
        },
        api_key: String::new(),
        headers: json!({}),
        catalog_provider_id: String::new(),
        last_test: Value::Null,
    }
}

#[test]
fn resolution_and_reasoning_use_known_capabilities_and_transport() -> pg::TestResult {
    let mut provider = relay_provider();
    let catalog = Catalog::parse(&serde_json::to_vec(&directory(1))?).map_err(ErrorCode::as_str)?;
    let resolve = |provider: &ProviderRecord, id: &str| {
        catalog
            .resolve(provider, id)
            .map(|(model, kind)| (model.id.as_str(), kind))
    };
    assert_eq!(
        resolve(&provider, "compat/relay-model"),
        Some(("compat/relay-model", "provider-exact"))
    );
    assert_eq!(
        resolve(&provider, "third-party/relay-model:free"),
        Some(("compat/relay-model", "provider-canonical"))
    );
    assert_eq!(
        resolve(&provider, "third-party/gpt-test:free"),
        Some(("gpt-test", "vendor-canonical"))
    );
    assert_eq!(resolve(&provider, "foo"), None);
    assert_eq!(resolve(&provider, "gpt-test-2"), None);

    let mut model = ModelRecord::draft(
        provider.provider.id,
        "relay-model".to_owned(),
        "relay-model".to_owned(),
        "custom",
    );
    catalog.apply_selection(&mut model, &provider, &CatalogSelection::Auto)?;
    assert_eq!(model.model.efforts, ["low", "high"]);
    assert_eq!(model.metadata["effort_parameter"], "reasoning.effort");
    provider.provider.protocol = ProviderProtocol::OpenAi;
    catalog.apply_selection(&mut model, &provider, &CatalogSelection::Auto)?;
    assert_eq!(model.metadata["effort_parameter"], "reasoning_effort");
    provider.provider.protocol = ProviderProtocol::Anthropic;
    catalog.apply_selection(&mut model, &provider, &CatalogSelection::Auto)?;
    assert_eq!(model.model.efforts, [] as [std::string::String; 0]);

    let mut image = ModelRecord::draft(
        provider.provider.id,
        "Image".to_owned(),
        "dall-e-3".to_owned(),
        "custom",
    );
    assert!(apply_image_family(&mut image));
    assert_eq!(image.model.kind, ModelKind::Image);
    assert!(image.model.supports_image_generation);
    assert!(!image.model.supports_vision);
    assert_eq!(image.metadata["catalog"]["match"], "family");
    assert_eq!(image.image_config().supports_edit, None);
    assert_eq!(image_config(&image).supports_edit, Some(false));
    Ok(())
}

async fn serve(router: Router) -> pg::TestResult<(String, tokio::task::JoinHandle<()>)> {
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let base = format!("http://{}", listener.local_addr()?);
    let server = tokio::spawn(async move {
        let _ = axum::serve(listener, router).await;
    });
    Ok((base, server))
}

#[tokio::test]
async fn bounded_directory_cache_uses_stale_data_after_upstream_failure() -> pg::TestResult {
    let requests = Arc::new(AtomicUsize::new(0));
    let seen = requests.clone();
    let route = get(move |headers: HeaderMap| {
        let seen = seen.clone();
        async move {
            assert!(headers.get("authorization").is_none());
            assert!(headers.get("x-api-key").is_none());
            match seen.fetch_add(1, Ordering::Relaxed) {
                0 => Json(directory(1)).into_response(),
                1 => Json(json!({"bad": "shape"})).into_response(),
                _ => StatusCode::BAD_GATEWAY.into_response(),
            }
        }
    });
    let (base, server) = serve(Router::new().route("/api.json", route)).await?;
    let catalog = CatalogClient {
        url: format!("{base}/api.json"),
        ..CatalogClient::default()
    };
    let first = catalog.load().await.map_err(ErrorCode::as_str)?;
    catalog.cache.lock().await.retry_at = None;
    let stale = catalog.load().await.map_err(ErrorCode::as_str)?;
    let cached = catalog.load().await.map_err(ErrorCode::as_str)?;
    assert!(Arc::ptr_eq(&first, &stale));
    assert!(Arc::ptr_eq(&first, &cached));
    assert_eq!(requests.load(Ordering::Relaxed), 2);
    server.abort();
    Ok(())
}

async fn response(request: reqwest::RequestBuilder, expected: StatusCode) -> pg::TestResult<Value> {
    let response = request.send().await?;
    let status = response.status();
    let body = response.json::<Value>().await?;
    assert_eq!(status, expected, "{body}");
    Ok(body)
}

#[tokio::test]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn admin_catalog_routes_persist_selection_overrides_and_sync() -> pg::TestResult {
    let db = pg::TestDb::acquire().await?;
    let store = db.store().clone();
    let artifacts = tempfile::tempdir()?;
    let engine = OchiEngine::start(
        store.clone(),
        None,
        EngineConfig {
            runner_mode: RunnerMode::Demo,
            artifacts_root: artifacts.path().to_owned(),
            ..EngineConfig::default()
        },
    )
    .await?;
    let updater = Arc::new(SelfUpdateManager::new(SelfUpdateConfig {
        current: BuildIdentity {
            version: "0.0.0-qa".to_owned(),
            revision: "qa".to_owned(),
            built_at: String::new(),
            schema_sha256: String::new(),
            workspace_contract_sha256: String::new(),
        },
        release_build: false,
        embedded_web: false,
        manifest_url: String::new(),
        target_path: None,
        os: String::new(),
        arch: String::new(),
        restart_notify: Arc::default(),
    })?);
    let state = AppState {
        engine: engine.clone(),
        store,
        updater,
        secure_cookies: false,
        max_file_bytes: 1024,
        artifacts: ArtifactDiskStore::new(artifacts.path().to_owned(), 1024),
    };
    let catalog_version = Arc::new(AtomicUsize::new(1));
    let version = catalog_version.clone();
    let directory_route = get(move |headers: HeaderMap| {
        let version = version.clone();
        async move {
            assert!(headers.get("authorization").is_none());
            assert!(headers.get("x-fixture-header").is_none());
            Json(directory(
                i32::try_from(version.load(Ordering::Relaxed)).unwrap_or_default(),
            ))
        }
    });
    let provider_route = get(|headers: HeaderMap| async move {
        assert_eq!(
            headers.get("authorization").and_then(|v| v.to_str().ok()),
            Some("Bearer fixture-only")
        );
        assert_eq!(
            headers
                .get("x-fixture-header")
                .and_then(|v| v.to_str().ok()),
            Some("fixture-header")
        );
        Json(
            json!({"data": [{"id": "compat/relay-model"}, {"id": "relay-embedding"}, {"id": "unlisted"}, {"id": "gpt-image-2"}]}),
        )
    });
    let image_calls = Arc::new(AtomicUsize::new(0));
    let observed_image_calls = image_calls.clone();
    let image_route = post(
        move |headers: HeaderMap, ApiJson(body): ApiJson<Value>| async move {
            assert_eq!(headers["authorization"], "Bearer fixture-only");
            assert_eq!(headers["x-fixture-header"], "fixture-header");
            assert_eq!(
                body,
                json!({
                    "model": "gpt-image-2",
                    "prompt": "A small orange circle on a plain white background. No text.",
                    "n": 1,
                    "size": "1024x1024",
                    "quality": "low",
                    "output_format": "png",
                    "background": "opaque",
                })
            );
            observed_image_calls.fetch_add(1, Ordering::Relaxed);
            Json(json!({"data": [{"b64_json": SAMPLE_PNG}]}))
        },
    );
    let (upstream_base, upstream) = serve(
        Router::new()
            .route("/api.json", directory_route)
            .route("/models", provider_route)
            .route("/images/generations", image_route),
    )
    .await?;
    let catalog = CatalogClient {
        url: format!("{upstream_base}/api.json"),
        ..CatalogClient::default()
    };
    let (app, server) = serve(
        router_with_catalog(catalog.clone())
            .merge(auth::router())
            .merge(files::router(1024))
            .with_state(state),
    )
    .await?;
    let client = Client::builder().timeout(Duration::from_secs(10)).build()?;
    let password = "test-admin-only";
    let hash = bcrypt::hash(password, 4)?;
    db.store()
        .create_user(NewUser {
            username: "catalog-admin",
            display_name: "Catalog admin",
            password_hash: &hash,
            role: UserRole::Admin,
            enabled: true,
        })
        .await?;
    db.store()
        .create_user(NewUser {
            username: "catalog-other-admin",
            display_name: "Other catalog admin",
            password_hash: &hash,
            role: UserRole::Admin,
            enabled: true,
        })
        .await?;
    db.store()
        .create_user(NewUser {
            username: "catalog-user",
            display_name: "Catalog user",
            password_hash: &hash,
            role: UserRole::User,
            enabled: true,
        })
        .await?;
    let login = |username| {
        response(
            client
                .post(format!("{app}/api/v1/auth/login"))
                .json(&json!({"username": username, "password": password})),
            StatusCode::OK,
        )
    };
    let admin = login("catalog-admin").await?;
    let user = login("catalog-user").await?;
    let auth = |method, path: &str| {
        client
            .request(method, format!("{app}/api/v1/admin{path}"))
            .bearer_auth(admin["token"].as_str().unwrap_or_default())
    };
    let forbidden = client
        .get(format!("{app}/api/v1/admin/catalog/providers"))
        .bearer_auth(user["token"].as_str().unwrap_or_default());
    response(forbidden, StatusCode::FORBIDDEN).await?;
    let providers = response(auth(Method::GET, "/catalog/providers"), StatusCode::OK).await?;
    assert_eq!(providers[0]["id"], "other");
    assert_eq!(providers[0]["model_count"], 2);
    let models = response(
        auth(Method::GET, "/catalog/models?provider=relay&q=EMBEDDING"),
        StatusCode::OK,
    )
    .await?;
    assert_eq!(models[0]["id"], "relay-embedding");
    response(
        auth(Method::GET, "/catalog/models?provider=missing"),
        StatusCode::NOT_FOUND,
    )
    .await?;

    let provider = response(auth(Method::POST, "/providers").json(&json!({
        "name": "Fixture", "base_url": upstream_base, "api_key": "fixture-only", "headers": {"x-fixture-header": "fixture-header"},
        "catalog_provider_id": "relay", "protocol": "open_ai_responses"
    })), StatusCode::CREATED).await?;
    assert_eq!(provider["catalog_provider_id"], "relay");
    assert_eq!(provider["has_api_key"], true);
    assert!(provider.get("api_key").is_none() && provider.get("headers").is_none());
    let provider_id = provider["id"].as_str().ok_or("provider missing id")?;
    let resolve_path =
        format!("/catalog/resolve?provider_id={provider_id}&model=compat%2Frelay-model");
    let preview = response(auth(Method::GET, &resolve_path), StatusCode::OK).await?;
    assert_eq!(preview["metadata_match"], "provider-exact");
    assert_eq!(preview["capabilities"]["efforts"], json!(["low", "high"]));
    assert_eq!(
        preview["capabilities"]["metadata"],
        json!({
            "effort_parameter": "reasoning.effort",
            "effort_mapping": {"low": "low", "high": "high"}
        })
    );
    let unmatched = response(
        auth(
            Method::GET,
            &format!("/catalog/resolve?provider_id={provider_id}&model=unlisted"),
        ),
        StatusCode::OK,
    )
    .await?;
    assert_eq!(unmatched["matched"], false);

    let model = response(auth(Method::POST, "/models").json(&json!({
        "provider_id": provider_id, "remote_model": "compat/relay-model", "name": "Custom name", "supports_tools": false,
        "catalog_selection": {"mode": "auto"}, "is_default": true
    })), StatusCode::CREATED).await?;
    assert_eq!(model["context_window"], 100_000);
    assert_eq!(model["supports_tools"], false);
    assert_eq!(model["image_config"], json!({}));
    let model_id = model["id"].as_str().ok_or("model missing id")?;
    let model_path = format!("/models/{model_id}");
    let selected = response(
        auth(Method::POST, &format!("{model_path}/catalog")).json(&json!({
            "mode": "selected", "catalog_provider_id": "other", "catalog_model_id": "catalog-only"
        })),
        StatusCode::OK,
    )
    .await?;
    assert_eq!(selected["name"], "Custom name");
    assert_eq!(selected["is_default"], true);
    assert_eq!(selected["enabled"], true);
    assert_eq!(selected["catalog"]["match"], "manual-catalog");
    assert_eq!(selected["context_window"], 12_000);
    assert_eq!(selected["supports_image_generation"], true);
    assert_eq!(selected["supports_vision"], false);
    assert_eq!(selected["structured_output"], false);
    assert_eq!(selected["supports_tools"], false);

    let model = response(
        auth(Method::PATCH, &model_path).json(&json!({
            "supports_image_generation": false, "default_effort": "high",
            "metadata": {
                "effort_parameter": "fixture_reasoning", "effort_mapping": {"high": 7},
                "reasoning_budget": 2048, "reasoning_budget_min": 1024, "reasoning_budget_max": 4096,
                "private": "unlisted-model-metadata"
            }
        })),
        StatusCode::OK,
    )
    .await?;
    assert_eq!(
        model["metadata_overrides"]["supports_image_generation"],
        true
    );
    assert_eq!(model["metadata_overrides"]["reasoning"], true);
    let manual = response(
        auth(Method::GET, &format!("{resolve_path}&model_id={model_id}")),
        StatusCode::OK,
    )
    .await?;
    let reasoning = json!({
        "effort_parameter": "fixture_reasoning", "effort_mapping": {"high": 7},
        "reasoning_budget": 2048, "reasoning_budget_min": 1024, "reasoning_budget_max": 4096
    });
    assert_eq!(manual["capabilities"]["metadata"], reasoning);

    let image = response(
        auth(Method::POST, "/models").json(&json!({
            "provider_id": provider_id, "remote_model": "gpt-image-2",
            "catalog_selection": {"mode": "auto"}, "enabled": false,
            "image_config": {"size": "1024x1024", "quality": "low", "output_format": "png", "background": "opaque"},
        })),
        StatusCode::CREATED,
    )
    .await?;
    assert_eq!(image["image_config"]["supports_edit"], true);
    let image_id = image["id"].as_str().ok_or("image missing id")?;
    let image_path = format!("/models/{image_id}");
    let image_config = json!({"size": "1024x1024", "quality": "low", "output_format": "png", "background": "opaque", "supports_edit": false});
    let image = response(
        auth(Method::PATCH, &image_path).json(&json!({"image_config": {"supports_edit": false}})),
        StatusCode::OK,
    )
    .await?;
    assert_eq!(image["image_config"], image_config);
    let invalid = response(
        auth(Method::PATCH, &image_path).json(&json!({"image_config": {"quality": "hd"}})),
        StatusCode::BAD_REQUEST,
    )
    .await?;
    assert_eq!(invalid["code"], "provider_configuration_invalid");
    let preview = response(
        auth(
            Method::GET,
            &format!(
                "/catalog/resolve?provider_id={provider_id}&model=gpt-image-2&model_id={image_id}"
            ),
        ),
        StatusCode::OK,
    )
    .await?;
    assert_eq!(preview["capabilities"]["image_config"], image_config);

    let provider_path = format!("/providers/{provider_id}");
    response(
        auth(Method::PATCH, &provider_path).json(&json!({"name": "Renamed fixture"})),
        StatusCode::OK,
    )
    .await?;
    let sync = response(
        auth(Method::POST, &format!("{provider_path}/sync")).json(&json!({})),
        StatusCode::OK,
    )
    .await?;
    assert_eq!(sync["imported"], 2);
    let synced = sync["models"].as_array().ok_or("sync missing models")?;
    assert_eq!(
        synced
            .iter()
            .find(|model| model["id"] == image_id)
            .ok_or("image missing from sync")?["image_config"],
        image_config,
    );
    let embedding = synced
        .iter()
        .find(|model| model["remote_model"] == "relay-embedding")
        .ok_or("embedding missing")?;
    assert_eq!(embedding["kind"], "embedding");
    assert_eq!(embedding["enabled"], false);
    let missing = synced
        .iter()
        .find(|model| model["remote_model"] == "unlisted")
        .ok_or("unlisted missing")?;
    assert!(missing["catalog"].is_null());

    catalog_version.store(2, Ordering::Relaxed);
    catalog.cache.lock().await.retry_at = None;
    let refresh = response(
        auth(Method::POST, &format!("{provider_path}/metadata/refresh")).json(&json!({})),
        StatusCode::OK,
    )
    .await?;
    assert_eq!(refresh, json!({"matched": 3, "unmatched": 1}));
    let test = response(
        auth(Method::POST, &format!("{image_path}/test")),
        StatusCode::OK,
    )
    .await?;
    assert_eq!(image_calls.load(Ordering::Relaxed), 1);
    assert_eq!(test["ok"], true);
    assert_eq!(test["parameter_accepted"], false);
    assert!(test.get("artifact_owner_id").is_none());
    let artifact = test["artifact"]
        .as_object()
        .ok_or("image test artifact missing")?;
    assert_eq!(artifact["mime_type"], "image/png");
    assert_eq!(artifact["generation"]["size"], "1x1");
    assert_eq!(artifact["generation"]["quality"], "low");
    let content = format!(
        "{app}{}",
        artifact["url"].as_str().ok_or("artifact url missing")?
    );
    let file = client
        .get(&content)
        .bearer_auth(admin["token"].as_str().ok_or("admin token missing")?)
        .send()
        .await?;
    assert_eq!(file.status(), StatusCode::OK);
    assert_eq!(file.headers()["content-type"], "image/png");
    assert_eq!(hex::encode(file.bytes().await?), SAMPLE_PNG_HEX);

    let other_admin = login("catalog-other-admin").await?;
    let other_token = other_admin["token"]
        .as_str()
        .ok_or("other admin token missing")?;
    assert_eq!(
        client
            .get(&content)
            .bearer_auth(other_token)
            .send()
            .await?
            .status(),
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        client.get(&content).send().await?.status(),
        StatusCode::UNAUTHORIZED
    );
    let other_models = response(
        client
            .get(format!("{app}/api/v1/admin/models"))
            .bearer_auth(other_token),
        StatusCode::OK,
    )
    .await?;
    let redacted = other_models["items"]
        .as_array()
        .ok_or("missing models")?
        .iter()
        .find(|entry| entry["id"] == image_id)
        .ok_or("other admin image model missing")?;
    assert_eq!(redacted["last_test"]["ok"], true);
    assert!(redacted["last_test"].get("artifact").is_none());

    let stored = db.store().get_model(model_id.parse()?).await?;
    assert_eq!(stored.model.remote_model, "compat/relay-model");
    assert_eq!(stored.model.context_window, 24_000);
    assert!(!stored.model.supports_tools && !stored.model.supports_image_generation);
    assert!(stored.model.enabled && stored.model.is_default && stored.model.available);
    assert_eq!(stored.model.default_effort, "high");
    assert_eq!(stored.metadata["effort_parameter"], "fixture_reasoning");
    let models = response(auth(Method::GET, "/models"), StatusCode::OK).await?;
    let listed = models["items"].as_array().ok_or("models missing items")?;
    let image = listed
        .iter()
        .find(|model| model["id"] == image_id)
        .ok_or("image missing from list")?;
    assert_eq!(image["image_config"], image_config);
    assert_eq!(image["last_test"], test);
    let cleared = response(
        auth(Method::PATCH, &image_path)
            .json(&json!({"image_config": {"quality": "", "supports_edit": null}})),
        StatusCode::OK,
    )
    .await?;
    assert_eq!(
        cleared["image_config"],
        json!({"size": "1024x1024", "output_format": "png", "background": "opaque", "supports_edit": true})
    );
    let stored_image = db.store().get_model(image_id.parse()?).await?;
    assert_eq!(stored_image.image_config().supports_edit, None);
    let manual = listed
        .iter()
        .find(|model| model["id"] == model_id)
        .ok_or("model missing")?;
    assert_eq!(manual["metadata"], reasoning);
    assert_eq!(manual["provider_name"], "Renamed fixture");
    let public = serde_json::to_value(stored.model)?;
    for private in [
        "catalog",
        "metadata",
        "metadata_overrides",
        "image_config",
        "effort_parameter",
    ] {
        assert!(
            public.get(private).is_none(),
            "public DTO includes {private}"
        );
    }

    let provider = response(
        auth(Method::POST, "/providers").json(&json!({
            "name": "Budget fixture", "catalog_provider_id": "openrouter", "base_url": upstream_base,
            "api_key": "budget-key-fixture", "headers": {"x-secret": "budget-header-fixture"},
        })),
        StatusCode::CREATED,
    ).await?;
    let provider_id = provider["id"].as_str().ok_or("provider missing id")?;
    let budget = response(
        auth(Method::POST, "/models").json(&json!({
            "provider_id": provider_id, "name": "Budget chat", "remote_model": "budget-fixture",
            "reasoning_kind": "budget", "metadata": {
                "effort_parameter": "thinking", "reasoning_budget": 2048,
                "reasoning_budget_min": 1024, "reasoning_budget_max": 4096
            }
        })),
        StatusCode::CREATED,
    )
    .await?;
    let image = response(
        auth(Method::POST, "/models").json(&json!({
            "provider_id": provider_id, "name": "Images", "remote_model": "gpt-image-fixture",
            "kind": "image", "supports_image_generation": true
        })),
        StatusCode::CREATED,
    )
    .await?;
    let published = |path: &str| {
        response(
            client
                .get(format!("{app}/api/v1/{path}"))
                .bearer_auth(user["token"].as_str().unwrap_or_default()),
            StatusCode::OK,
        )
    };
    let chat_models = published("models").await?;
    assert_eq!(chat_models["items"][0]["id"], model_id);
    let chat_model = &chat_models["items"][1];
    assert_eq!(chat_model["id"], budget["id"]);
    assert_eq!(chat_model["reasoning_kind"], "budget");
    assert_eq!(chat_model["reasoning_budget_default"], 2048);
    assert_eq!(chat_model["reasoning_budget_min"], 1024);
    assert_eq!(chat_model["reasoning_budget_max"], 4096);
    let image_models = published("image-models").await?;
    let image_model = &image_models["items"][0];
    assert_eq!(image_model["id"], image["id"]);
    assert_eq!(image_model["provider_name"], "Budget fixture");
    assert_eq!(image_model["provider_icon"], "/brands/openrouter.svg");
    assert_eq!(image_model["icon"], "/brands/openai.svg");
    for public in [chat_models, image_models] {
        let serialized = public.to_string();
        for secret in [
            "fixture-only",
            "fixture-header",
            "budget-key-fixture",
            "budget-header-fixture",
        ] {
            assert!(!serialized.contains(secret));
        }
    }
    response(
        auth(Method::PATCH, &format!("/providers/{provider_id}"))
            .json(&json!({"protocol": "open_ai_responses"})),
        StatusCode::OK,
    )
    .await?;
    let chat_models = published("models").await?;
    let chat_model = &chat_models["items"][1];
    assert_eq!(chat_model["id"], budget["id"]);
    assert_eq!(chat_model["reasoning_kind"], "unknown");
    assert!(chat_model.get("reasoning_budget_default").is_none());

    server.abort();
    upstream.abort();
    engine.shutdown(Some(Duration::from_secs(10))).await;
    db.teardown().await
}
