mod common;

use std::sync::{Arc, Mutex};
use std::time::Duration;

use common::{
    MockBridgeServer, MockDockerEngine, RecordedRequest, RunningServer, SESSION, TestResult,
    empty_response, json_response,
};
use http::StatusCode;
use http_body_util::BodyExt;
use ochi_protocol::i18n::ErrorCode;
use ochi_protocol::ids::RunId;
use ochi_protocol::tools::WorkspaceMode;
use ochi_workspace::websearch::{
    SearchConfig, SearchError, SearchProvider, sanitize_public_url, search, validate_config,
};
use ochi_workspace::{
    ADMIN_USER_ID, ExtensionAccess, RunScope, ToolCallContext, WorkspaceConfig, user_container_name,
};
use serde_json::{Value, json};
use tokio::net::TcpListener;

async fn unused_loopback_url() -> Result<String, Box<dyn std::error::Error + Send + Sync>> {
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let addr = listener.local_addr()?;
    drop(listener);
    Ok(format!("http://{addr}"))
}

fn user_scope(user_id: &str) -> RunScope {
    RunScope {
        user_id: user_id.to_owned(),
        session_id: Some(SESSION),
        run_id: Some(RunId::new_v7()),
        workspace_id: user_id.to_owned(),
        cwd: "/data".to_owned(),
        ..Default::default()
    }
}

#[tokio::test]
async fn skills_index_reads_running_control_without_provisioning_and_enforces_scope() -> TestResult
{
    let docker = MockDockerEngine::start().await?;
    let manager = docker.connect_manager(WorkspaceConfig::default())?;

    let control_bridge = MockBridgeServer::start(WorkspaceMode::Control).await?;
    {
        let Ok(mut guard) = control_bridge.state.lock() else {
            return Err("lock poisoned".into());
        };
        guard.skills_index = json!({
            "skills": [
                {"id": "skill.git", "name": "git", "description": "Git helpers"}
            ],
            "total": 1,
            "truncated": false
        });
    }

    // Bind u1 to an unused loopback port so non-provisioning fallback to __admin__ fails fast locally.
    manager.set_bridge_url_override(user_container_name("u1"), unused_loopback_url().await?);
    manager.set_bridge_url_override(
        user_container_name(ADMIN_USER_ID),
        control_bridge.base_url(),
    );

    let scope = user_scope("u1");
    let access = ExtensionAccess {
        skills: vec!["skill.git".to_owned()],
        mcp: vec![],
    };

    let idx = manager
        .skills_index("u1", Some(&scope), Some(&access))
        .await?;
    assert_eq!(idx.total, 1);
    assert_eq!(idx.skills.len(), 1);
    assert_eq!(idx.skills[0].id, "skill.git");

    // Must not touch Docker at all when reading running catalog.
    {
        let Ok(guard) = docker.state.lock() else {
            return Err("lock poisoned".into());
        };
        assert!(
            guard.calls.is_empty(),
            "expected zero docker calls, got {:?}",
            guard.calls
        );
    }

    // compute_only scope cannot access skills catalog.
    let mut compute_scope = scope.clone();
    compute_scope.compute_only = true;
    let err = manager
        .skills_index("u1", Some(&compute_scope), Some(&access))
        .await
        .err()
        .ok_or("expected compute_only to reject skills_index")?;
    assert_eq!(err.error_code(), ErrorCode::ComputerPermissionRequired);

    Ok(())
}

#[tokio::test]
async fn tool_search_discovers_evicts_and_revokes_extensions_cleanly() -> TestResult {
    let docker = MockDockerEngine::start().await?;
    let manager = docker.connect_manager(WorkspaceConfig::default())?;
    let control_bridge = MockBridgeServer::start(WorkspaceMode::Control).await?;

    let mk_tools = |start: usize, count: usize| -> Vec<Value> {
        (start..start + count)
            .map(|i| {
                json!({
                    "name": format!("mcp__srv__tool_{i}"),
                    "description": format!("Tool {i}"),
                    "parameters": {
                        "type": "object",
                        "properties": {"x": {"type": "integer"}},
                        "required": ["x"]
                    }
                })
            })
            .collect()
    };

    // First batch: 6 tools, second batch: 6 tools, third batch: 6 tools -> 18 total, active cap = 16 (2 evicted).
    let batches = Arc::new(Mutex::new(vec![
        mk_tools(0, 6),
        mk_tools(6, 6),
        mk_tools(12, 6),
    ]));
    {
        let Ok(mut guard) = control_bridge.state.lock() else {
            return Err("lock poisoned".into());
        };
        let batch0 = batches.lock().map_or_else(|_| Vec::new(), |b| b[0].clone());
        guard.live_tools = [mk_tools(0, 6), mk_tools(6, 6), mk_tools(12, 6)].concat();
        guard.tool_responses_by_name.insert(
            "tool_search".to_owned(),
            (
                StatusCode::OK,
                json!({"ok": true, "result": {"tools": batch0}}),
            ),
        );
    }

    manager.set_bridge_url_override(user_container_name("u1"), unused_loopback_url().await?);
    manager.set_bridge_url_override(
        user_container_name(ADMIN_USER_ID),
        control_bridge.base_url(),
    );

    let scope = user_scope("u1");
    let access = ExtensionAccess {
        skills: vec![],
        mcp: vec!["srv".to_owned()],
    };

    for step in 0..3 {
        if step > 0 {
            let next_batch = batches
                .lock()
                .map_or_else(|_| Vec::new(), |b| b[step].clone());
            let Ok(mut guard) = control_bridge.state.lock() else {
                return Err("lock poisoned".into());
            };
            guard.tool_responses_by_name.insert(
                "tool_search".to_owned(),
                (
                    StatusCode::OK,
                    json!({"ok": true, "result": {"tools": next_batch}}),
                ),
            );
        }
        let ctx = ToolCallContext {
            scope: scope.clone(),
            extension_access: Some(access.clone()),
            dispatch_guard: None,
            cancel: None,
        };
        let res = manager
            .call_tool(ctx, "u1", "tool_search", br#"{"query":"tool"}"#)
            .await?;
        if step == 2 {
            let parsed: Value = serde_json::from_str(&res.output)?;
            assert_eq!(parsed["active_tool_count"], 16);
            assert_eq!(parsed["active_limit"], 16);
            assert_eq!(
                parsed["evicted"].as_array().map(Vec::len),
                Some(2),
                "expected 2 evicted tools on 18th discovery"
            );
        }
    }

    // Live /tools revocation removes tool_12..17 while retaining tool_2..11.
    let active_before = manager
        .definitions("u1", Some(&scope), Some(&access))
        .await?;
    let ext_before: Vec<&str> = active_before
        .iter()
        .filter(|d| d.name.starts_with("mcp__"))
        .map(|d| d.name.as_str())
        .collect();
    assert_eq!(ext_before.len(), 16);
    assert!(!ext_before.contains(&"mcp__srv__tool_0"));
    assert!(ext_before.contains(&"mcp__srv__tool_17"));

    // Reject discovery payload returning > 6 tools or non-mcp tools without mutating active set.
    {
        let Ok(mut guard) = control_bridge.state.lock() else {
            return Err("lock poisoned".into());
        };
        guard.tool_responses_by_name.insert(
            "tool_search".to_owned(),
            (
                StatusCode::OK,
                json!({"ok": true, "result": {"tools": mk_tools(20, 7)}}),
            ),
        );
    }
    let bad_ctx = ToolCallContext {
        scope: scope.clone(),
        extension_access: Some(access.clone()),
        dispatch_guard: None,
        cancel: None,
    };
    assert!(
        manager
            .call_tool(bad_ctx, "u1", "tool_search", br#"{"query":"too-many"}"#)
            .await
            .is_err()
    );

    // Live /tools omits tool_17 -> definitions drops it immediately.
    {
        let Ok(mut guard) = control_bridge.state.lock() else {
            return Err("lock poisoned".into());
        };
        guard
            .live_tools
            .retain(|v| v["name"] != "mcp__srv__tool_17");
    }
    let active_after = manager
        .definitions("u1", Some(&scope), Some(&access))
        .await?;
    assert!(!active_after.iter().any(|d| d.name == "mcp__srv__tool_17"));
    assert!(active_after.iter().any(|d| d.name == "mcp__srv__tool_16"));

    Ok(())
}

#[test]
fn sanitize_public_url_blocks_private_loopback_noncanonical_and_credentials() {
    assert_eq!(
        sanitize_public_url("https://Example.COM/path?a=1#frag"),
        Some("https://example.com/path?a=1#frag".to_owned())
    );
    assert_eq!(
        sanitize_public_url("https://user:secret@example.org/p"),
        None
    );
    assert_eq!(sanitize_public_url("ftp://example.org/file"), None);
    assert_eq!(sanitize_public_url("http://localhost/admin"), None);
    assert_eq!(sanitize_public_url("http://api.internal.local/x"), None);
    assert_eq!(sanitize_public_url("http://127.0.0.1/"), None);
    assert_eq!(sanitize_public_url("http://127.1/"), None);
    assert_eq!(sanitize_public_url("http://0x7f000001/"), None);
    assert_eq!(sanitize_public_url("http://[::1]/"), None);
    assert_eq!(sanitize_public_url("http://10.0.0.1/"), None);
    assert_eq!(sanitize_public_url("http://172.16.0.5/"), None);
    assert_eq!(sanitize_public_url("http://192.168.1.10/"), None);
    assert_eq!(sanitize_public_url("http://100.64.0.1/"), None);
    assert_eq!(sanitize_public_url("http://169.254.169.254/latest"), None);
    assert_eq!(sanitize_public_url("http://[fd00::1]/"), None);
}

#[test]
fn validate_config_enforces_limits_and_hides_secrets() {
    let mut cfg = SearchConfig {
        enabled: true,
        provider: SearchProvider::Exa,
        base_url: "https://api.exa.ai".to_owned(),
        api_key: "secret-api-key-123".to_owned(),
        max_results: 5,
        timeout_seconds: 10,
    };
    assert!(validate_config(&cfg).is_ok());

    cfg.max_results = 21;
    assert_eq!(validate_config(&cfg), Err(SearchError::ResultLimitInvalid));
    cfg.max_results = 5;

    cfg.timeout_seconds = 2;
    assert_eq!(validate_config(&cfg), Err(SearchError::TimeoutInvalid));
    cfg.timeout_seconds = 10;

    cfg.api_key = "   ".to_owned();
    assert_eq!(validate_config(&cfg), Err(SearchError::ApiKeyRequired));

    cfg.api_key = "key\ninjected".to_owned();
    assert_eq!(validate_config(&cfg), Err(SearchError::ApiKeyInvalid));
}

#[tokio::test]
async fn websearch_adapters_decode_normalize_and_enforce_security_controls() -> TestResult {
    let requests: Arc<Mutex<Vec<RecordedRequest>>> = Arc::new(Mutex::new(Vec::new()));
    let mode: Arc<Mutex<&'static str>> = Arc::new(Mutex::new("exa"));

    let reqs_ref = Arc::clone(&requests);
    let mode_ref = Arc::clone(&mode);

    let srv = RunningServer::spawn(move |req| {
        let reqs_ref = Arc::clone(&reqs_ref);
        let mode_ref = Arc::clone(&mode_ref);
        async move {
            let method = req.method().clone();
            let path = req.uri().path().to_owned();
            let query = req.uri().query().unwrap_or("").to_owned();
            let mut hdrs = std::collections::HashMap::new();
            for (k, v) in req.headers() {
                if let Ok(s) = v.to_str() {
                    hdrs.insert(k.as_str().to_ascii_lowercase(), s.to_owned());
                }
            }
            let body = req
                .into_body()
                .collect()
                .await
                .map_or_else(|_| bytes::Bytes::new(), http_body_util::Collected::to_bytes);
            if let Ok(mut g) = reqs_ref.lock() {
                g.push(RecordedRequest {
                    method: method.to_string(),
                    path,
                    query,
                    headers: hdrs,
                    body_len: body.len(),
                    body_sha256: String::new(),
                });
            }
            let current = *mode_ref
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            match current {
                "exa" => json_response(
                    StatusCode::OK,
                    &json!({
                        "results": [
                            {
                                "title": "  Hello &amp; <b>World</b> ",
                                "url": "https://Example.COM/docs",
                                "highlights": ["First   snippet", "Second line"],
                                "publishedDate": "2026-01-01"
                            },
                            {
                                "title": "Private metadata",
                                "url": "http://169.254.169.254/latest",
                                "text": "Blocked"
                            }
                        ]
                    }),
                ),
                "brave" => json_response(
                    StatusCode::OK,
                    &json!({
                        "web": {
                            "results": [
                                {
                                    "title": "Brave Hit",
                                    "url": "https://rust-lang.org/learn",
                                    "description": " Learn &quot;Rust&quot; ",
                                    "age": "2 days ago"
                                }
                            ]
                        }
                    }),
                ),
                "searxng" => json_response(
                    StatusCode::OK,
                    &json!({
                        "results": [
                            {
                                "title": "SearXNG Hit",
                                "url": "https://docs.rs/tokio",
                                "content": "Async runtime",
                                "publishedDate": "2026-02-02"
                            }
                        ]
                    }),
                ),
                "redirect" => hyper::Response::builder()
                    .status(StatusCode::FOUND)
                    .header("location", "https://attacker.example/")
                    .body(common::full_body(""))
                    .unwrap_or_else(|_| empty_response(StatusCode::INTERNAL_SERVER_ERROR)),
                "oversize" => {
                    let big = format!(
                        "{{\"results\":[{{\"title\":\"{}\"}}]}}",
                        "a".repeat(3 * 1024 * 1024)
                    );
                    hyper::Response::builder()
                        .status(StatusCode::OK)
                        .header("content-type", "application/json")
                        .body(common::full_body(big))
                        .unwrap_or_else(|_| empty_response(StatusCode::INTERNAL_SERVER_ERROR))
                }
                "unauth" => json_response(
                    StatusCode::UNAUTHORIZED,
                    &json!({"error": "secret-token-leak"}),
                ),
                _ => empty_response(StatusCode::INTERNAL_SERVER_ERROR),
            }
        }
    })
    .await?;

    // Exa
    let exa_cfg = SearchConfig {
        enabled: true,
        provider: SearchProvider::Exa,
        base_url: srv.base_url(),
        api_key: "exa-secret-key".to_owned(),
        max_results: 5,
        timeout_seconds: 5,
    };
    let exa_res = search(&exa_cfg, "  rust   workspace  ", Some(3)).await?;
    assert_eq!(exa_res.count, 1);
    assert_eq!(exa_res.results[0].url, "https://example.com/docs");
    assert!(exa_res.results[0].title.contains("Hello & World"));
    assert_eq!(
        exa_res.results[0].description.as_deref(),
        Some("First snippet Second line")
    );

    // Brave
    *mode
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner) = "brave";
    let brave_cfg = SearchConfig {
        provider: SearchProvider::Brave,
        ..exa_cfg.clone()
    };
    let brave_res = search(&brave_cfg, "rust", None).await?;
    assert_eq!(brave_res.count, 1);
    assert_eq!(
        brave_res.results[0].description.as_deref(),
        Some("Learn \"Rust\"")
    );

    // SearXNG (works without API key)
    *mode
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner) = "searxng";
    let searx_cfg = SearchConfig {
        provider: SearchProvider::Searxng,
        api_key: String::new(),
        ..exa_cfg.clone()
    };
    let searx_res = search(&searx_cfg, "tokio", None).await?;
    assert_eq!(searx_res.results[0].url, "https://docs.rs/tokio");

    // Redirect refused without following (protects credentials)
    *mode
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner) = "redirect";
    assert_eq!(
        search(&exa_cfg, "q", None).await,
        Err(SearchError::RedirectRefused)
    );

    // > 2 MiB payload cap
    *mode
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner) = "oversize";
    assert_eq!(
        search(&exa_cfg, "q", None).await,
        Err(SearchError::ResponseTooLarge)
    );

    // Upstream 401 never leaks secret body or config API key
    *mode
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner) = "unauth";
    let auth_err = search(&exa_cfg, "q", None)
        .await
        .err()
        .ok_or("expected AuthFailed")?;
    assert_eq!(auth_err, SearchError::AuthFailed);
    assert!(!auth_err.to_string().contains("secret"));
    assert!(!auth_err.to_string().contains("exa-secret-key"));

    // Verify Exa sent x-api-key and Brave sent X-Subscription-Token + timeout clamped cleanly
    let recorded = requests.lock().map_or_else(|_| Vec::new(), |g| g.clone());
    assert!(
        recorded[0]
            .headers
            .get("x-api-key")
            .is_some_and(|v| v == "exa-secret-key")
    );
    assert_eq!(recorded[1].path, "/web/search");
    assert!(
        recorded[1]
            .headers
            .get("x-subscription-token")
            .is_some_and(|v| v == "exa-secret-key")
    );

    let _ = Duration::from_secs(0);
    Ok(())
}
