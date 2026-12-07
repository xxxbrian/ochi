mod common;

use std::collections::HashMap;
use std::pin::Pin;
use std::sync::Arc;
use std::task::{Context, Poll};
use std::time::{Duration, Instant};

use common::{
    MockBridgeServer, MockContainer, MockDockerEngine, MockMountPoint, RecordingGuard, SESSION,
    TestResult,
};
use http::StatusCode;
use ochi_protocol::i18n::ErrorCode;
use ochi_protocol::ids::RunId;
use ochi_protocol::tools::{ExecutionEnvironment, WorkspaceMode};
use ochi_workspace::{
    ADMIN_USER_ID, CopyFileRequest, ExtensionAccess, ManageAction, PLUGIN_ASSETS_VOLUME,
    PLUGIN_CONTROL_VOLUME, RemoveUserOptions, RunScope, StreamPayload, ToolCallContext,
    UploadOptions, WorkspaceConfig, WorkspaceError, compute_container_name, data_volume_name,
    user_container_name,
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::io::AsyncRead;
use tokio_util::sync::CancellationToken;

fn fast_config() -> WorkspaceConfig {
    WorkspaceConfig {
        image: "ochi-workspace:latest".to_owned(),
        network: "ochi-net".to_owned(),
        dns_suffix: None,
        bridge_timeout: Duration::from_secs(5),
        max_file_bytes: 64 * 1024 * 1024,
        ..Default::default()
    }
}

fn scope_for(user_id: &str) -> RunScope {
    RunScope {
        user_id: user_id.to_owned(),
        session_id: Some(SESSION),
        run_id: Some(RunId::new_v7()),
        workspace_id: user_id.to_owned(),
        cwd: "/data".to_owned(),
        ..Default::default()
    }
}

/// Deterministic chunked AsyncRead producing `total` bytes in O(1) memory while computing SHA-256.
struct CountingPatternReader {
    remaining: u64,
    fill: u8,
}

impl AsyncRead for CountingPatternReader {
    fn poll_read(
        mut self: Pin<&mut Self>,
        _cx: &mut Context<'_>,
        buf: &mut tokio::io::ReadBuf<'_>,
    ) -> Poll<std::io::Result<()>> {
        if self.remaining == 0 {
            return Poll::Ready(Ok(()));
        }
        let cap = usize::try_from(self.remaining.min(64 * 1024)).unwrap_or(64 * 1024);
        let max_len = buf.remaining().min(cap);
        let fill = self.fill;
        let slice = vec![fill; max_len];
        buf.put_slice(&slice);
        self.remaining -= max_len as u64;
        Poll::Ready(Ok(()))
    }
}

#[tokio::test]
async fn ensure_workspace_provisions_user_bot_and_control_with_exact_mounts() -> TestResult {
    let docker = MockDockerEngine::start().await?;
    let manager = docker.connect_manager(fast_config())?;

    let ws_bridge = MockBridgeServer::start(WorkspaceMode::Workspace).await?;
    let bot_bridge = MockBridgeServer::start(WorkspaceMode::Workspace).await?;
    let ctl_bridge = MockBridgeServer::start(WorkspaceMode::Control).await?;

    manager.set_bridge_url_override(user_container_name("u1"), ws_bridge.base_url());
    manager.set_bridge_url_override(user_container_name("bot-alpha"), bot_bridge.base_url());
    manager.set_bridge_url_override(user_container_name(ADMIN_USER_ID), ctl_bridge.base_url());

    // User workspace
    let ws_addr = manager.ensure_workspace(None, "u1").await?;
    assert_eq!(ws_addr, ws_bridge.base_url());

    // Bot workspace
    let bot_addr = manager.ensure_workspace(None, "bot-alpha").await?;
    assert_eq!(bot_addr, bot_bridge.base_url());

    // Control (__admin__)
    let ctl_addr = manager.ensure_workspace(None, ADMIN_USER_ID).await?;
    assert_eq!(ctl_addr, ctl_bridge.base_url());

    {
        let Ok(guard) = docker.state.lock() else {
            return Err("lock poisoned".into());
        };
        let u1 = guard
            .containers
            .get(&user_container_name("u1"))
            .ok_or("missing u1 container")?;
        assert!(u1.running);
        assert_eq!(u1.user, None);
        assert!(!u1.env.iter().any(|e| e == "OCHI_CONTROL_ONLY=1"));
        assert!(u1.mounts.iter().any(|m| {
            m.name == data_volume_name(&user_container_name("u1"))
                && m.destination == "/data"
                && m.rw
        }));
        assert!(u1.mounts.iter().any(|m| {
            m.name == PLUGIN_ASSETS_VOLUME && m.destination == "/opt/extensions" && !m.rw
        }));
        assert!(!u1.mounts.iter().any(|m| m.name == PLUGIN_CONTROL_VOLUME));

        let bot = guard
            .containers
            .get(&user_container_name("bot-alpha"))
            .ok_or("missing bot container")?;
        assert_eq!(bot.labels.get("scope").map(String::as_str), Some("bot"));
        assert_eq!(
            bot.labels.get("computer").map(String::as_str),
            Some("bot-alpha")
        );

        let ctl = guard
            .containers
            .get(&user_container_name(ADMIN_USER_ID))
            .ok_or("missing control container")?;
        assert_eq!(ctl.user.as_deref(), Some("root"));
        assert!(ctl.env.iter().any(|e| e == "OCHI_CONTROL_ONLY=1"));
        assert!(ctl.mounts.iter().any(|m| {
            m.name == PLUGIN_ASSETS_VOLUME && m.destination == "/opt/extensions" && m.rw
        }));
        assert!(ctl.mounts.iter().any(|m| {
            m.name == PLUGIN_CONTROL_VOLUME && m.destination == "/var/lib/ochi-control" && m.rw
        }));
    }

    // VNC URLs match container hostname conventions
    let u1_container = user_container_name("u1");
    let borrow = manager.borrow_desktop(None, "u1").await?;
    assert_eq!(
        manager.desktop_ws_url(&borrow, true),
        format!("ws://{u1_container}:6080/websockify")
    );
    assert_eq!(
        manager.desktop_ws_url(&borrow, false),
        format!("ws://{u1_container}:6081/websockify")
    );

    Ok(())
}

#[tokio::test]
async fn desktop_urls_use_the_owned_container_with_the_configured_dns_suffix() -> TestResult {
    let docker = MockDockerEngine::start().await?;
    let manager = docker.connect_manager(WorkspaceConfig {
        dns_suffix: Some("orb.local".to_owned()),
        ..fast_config()
    })?;
    let bridge = MockBridgeServer::start(WorkspaceMode::Workspace).await?;
    let container = user_container_name("bot-alpha");
    manager.set_bridge_url_override(&container, bridge.base_url());

    let scope = RunScope {
        workspace_id: "bot-alpha".to_owned(),
        bot: true,
        ..scope_for("u1")
    };
    let desktop = manager.borrow_desktop(Some(&scope), "u1").await?;
    assert_eq!(
        manager.desktop_ws_url(&desktop, false),
        format!("ws://{container}.orb.local:6081/websockify"),
    );
    assert_eq!(
        manager.desktop_ws_url(&desktop, true),
        format!("ws://{container}.orb.local:6080/websockify"),
    );
    Ok(())
}

#[tokio::test]
async fn contract_mismatch_fails_fast_without_waiting_full_start_timeout() -> TestResult {
    let docker = MockDockerEngine::start().await?;
    let mut cfg = fast_config();
    cfg.bridge_timeout = Duration::from_secs(30);
    let manager = docker.connect_manager(cfg)?;

    let bad_bridge = MockBridgeServer::start(WorkspaceMode::Compute).await?;
    manager.set_bridge_url_override(user_container_name("u1"), bad_bridge.base_url());

    let started = Instant::now();
    let err = manager
        .ensure_workspace(None, "u1")
        .await
        .err()
        .ok_or("expected contract mismatch")?;
    assert!(started.elapsed() < Duration::from_secs(2));
    assert!(err.is_contract_mismatch());
    assert_eq!(err.error_code(), ErrorCode::WorkspaceContractChanged);
    Ok(())
}

#[tokio::test]
async fn compute_container_upgrades_when_stopped_and_stays_intact_when_running() -> TestResult {
    let docker = MockDockerEngine::start().await?;
    let manager = docker.connect_manager(fast_config())?;
    let cmp_bridge = MockBridgeServer::start(WorkspaceMode::Compute).await?;
    let cmp_name = compute_container_name("u1", SESSION);
    manager.set_bridge_url_override(&cmp_name, cmp_bridge.base_url());

    let addr = manager.ensure_compute("u1", SESSION).await?;
    assert_eq!(addr, cmp_bridge.base_url());

    let first_id = {
        let Ok(guard) = docker.state.lock() else {
            return Err("lock poisoned".into());
        };
        let c = guard.containers.get(&cmp_name).ok_or("missing compute")?;
        assert!(!c.mounts.iter().any(|m| m.name == PLUGIN_ASSETS_VOLUME));
        assert!(!c.mounts.iter().any(|m| m.name == PLUGIN_CONTROL_VOLUME));
        c.id.clone()
    };

    // Update configured image while container is running -> untouched!
    {
        let Ok(mut guard) = docker.state.lock() else {
            return Err("lock poisoned".into());
        };
        guard.images.insert(
            "ochi-workspace:latest".to_owned(),
            "sha256:image-v2".to_owned(),
        );
    }
    manager.ensure_compute("u1", SESSION).await?;
    {
        let Ok(guard) = docker.state.lock() else {
            return Err("lock poisoned".into());
        };
        assert_eq!(guard.containers[&cmp_name].id, first_id);
    }

    // Stop container -> next ensure_compute replaces it cleanly while preserving named /data volume.
    manager.stop_idle_compute(Duration::ZERO).await?;
    {
        let Ok(guard) = docker.state.lock() else {
            return Err("lock poisoned".into());
        };
        assert!(!guard.containers[&cmp_name].running);
        assert!(guard.volumes.contains(&data_volume_name(&cmp_name)));
    }

    manager.ensure_compute("u1", SESSION).await?;
    {
        let Ok(guard) = docker.state.lock() else {
            return Err("lock poisoned".into());
        };
        let c = &guard.containers[&cmp_name];
        assert_ne!(c.id, first_id);
        assert_eq!(c.image_id, "sha256:image-v2");
        assert!(guard.volumes.contains(&data_volume_name(&cmp_name)));
    }
    Ok(())
}

#[tokio::test]
async fn inspect_and_manage_rebuild_checks_image_and_respects_active_borrows() -> TestResult {
    let docker = MockDockerEngine::start().await?;
    let manager = docker.connect_manager(fast_config())?;
    let ws_bridge = MockBridgeServer::start(WorkspaceMode::Workspace).await?;
    let name = user_container_name("u1");
    manager.set_bridge_url_override(&name, ws_bridge.base_url());

    let before = manager.inspect("u1").await?;
    assert_eq!(before.state, "not_created");
    assert_eq!(before.configured_image_id, None);

    manager.ensure_workspace(None, "u1").await?;
    let initial = manager.inspect("u1").await?;
    assert!(initial.running);
    assert_eq!(
        initial.configured_image_id.as_deref(),
        Some("sha256:image-v1")
    );
    assert_eq!(initial.update_available, Some(false));

    // Image update makes update_available == Some(true)
    {
        let Ok(mut guard) = docker.state.lock() else {
            return Err("lock poisoned".into());
        };
        guard.images.insert(
            "ochi-workspace:latest".to_owned(),
            "sha256:image-v2".to_owned(),
        );
    }
    let pending_update = manager.inspect("u1").await?;
    assert_eq!(pending_update.update_available, Some(true));

    // Active borrow blocks Stop and Rebuild
    let borrow = manager.borrow_desktop(None, "u1").await?;
    let busy_err = manager
        .manage("u1", ManageAction::Rebuild)
        .await
        .err()
        .ok_or("expected WorkspaceBusy while borrowed")?;
    assert_eq!(busy_err.error_code(), ErrorCode::WorkspaceBusy);
    drop(borrow);

    // If configured image disappears before Rebuild, container is NOT stopped!
    {
        let Ok(mut guard) = docker.state.lock() else {
            return Err("lock poisoned".into());
        };
        guard.images.remove("ochi-workspace:latest");
    }
    assert!(manager.manage("u1", ManageAction::Rebuild).await.is_err());
    {
        let Ok(guard) = docker.state.lock() else {
            return Err("lock poisoned".into());
        };
        assert!(guard.containers[&name].running);
    }

    // Restore image v2 -> Rebuild recreates container preserving /data and extension volumes
    {
        let Ok(mut guard) = docker.state.lock() else {
            return Err("lock poisoned".into());
        };
        guard.images.insert(
            "ochi-workspace:latest".to_owned(),
            "sha256:image-v2".to_owned(),
        );
    }
    let rebuilt = manager.manage("u1", ManageAction::Rebuild).await?;
    assert!(rebuilt.running);
    assert_eq!(rebuilt.image_id.as_deref(), Some("sha256:image-v2"));
    assert_eq!(rebuilt.update_available, Some(false));
    Ok(())
}

#[tokio::test]
async fn idle_sweep_retains_active_jobs_and_borrows_and_stops_idle_bots_and_compute() -> TestResult
{
    let docker = MockDockerEngine::start().await?;
    let manager = docker.connect_manager(fast_config())?;
    let cmp_bridge = MockBridgeServer::start(WorkspaceMode::Compute).await?;
    let bot_bridge = MockBridgeServer::start(WorkspaceMode::Workspace).await?;
    let cmp_name = compute_container_name("u1", SESSION);
    let bot_name = user_container_name("bot-idle");
    manager.set_bridge_url_override(&cmp_name, cmp_bridge.base_url());
    manager.set_bridge_url_override(&bot_name, bot_bridge.base_url());

    manager.ensure_compute("u1", SESSION).await?;
    manager.ensure_workspace(None, "bot-idle").await?;

    let other_compute = compute_container_name("u2", SESSION);
    let other_bot = user_container_name("bot-other");
    let other_manager = docker.connect_manager(WorkspaceConfig {
        network: "another-ochi-net".to_owned(),
        compute_network: "another-compute-net".to_owned(),
        ..fast_config()
    })?;
    other_manager.set_bridge_url_override(&other_compute, cmp_bridge.base_url());
    other_manager.set_bridge_url_override(&other_bot, bot_bridge.base_url());
    other_manager.ensure_compute("u2", SESSION).await?;
    other_manager.ensure_workspace(None, "bot-other").await?;
    manager.set_bridge_url_override(&other_compute, cmp_bridge.base_url());
    manager.set_bridge_url_override(&other_bot, bot_bridge.base_url());

    // Running job prevents stopping compute even when idle = ZERO
    {
        let Ok(mut guard) = cmp_bridge.state.lock() else {
            return Err("lock poisoned".into());
        };
        guard.active_jobs = vec![json!({
            "job_id": "job-1",
            "user_id": "u1",
            "session_id": "s-idle",
            "run_id": "r1"
        })];
    }
    manager.stop_idle_compute(Duration::ZERO).await?;
    {
        let Ok(guard) = docker.state.lock() else {
            return Err("lock poisoned".into());
        };
        assert!(guard.containers[&cmp_name].running);
    }

    // Active bridge calls prevent stopping bot
    {
        let Ok(mut guard) = bot_bridge.state.lock() else {
            return Err("lock poisoned".into());
        };
        guard.active_calls = 1;
    }
    manager.stop_idle_bots(Duration::ZERO).await?;
    {
        let Ok(guard) = docker.state.lock() else {
            return Err("lock poisoned".into());
        };
        assert!(guard.containers[&bot_name].running);
    }

    // Clear active job + calls -> both become idle and stop cleanly preserving volumes
    {
        let Ok(mut guard) = cmp_bridge.state.lock() else {
            return Err("lock poisoned".into());
        };
        guard.active_jobs.clear();
    }
    {
        let Ok(mut guard) = bot_bridge.state.lock() else {
            return Err("lock poisoned".into());
        };
        guard.active_calls = 0;
    }

    manager.stop_idle_compute(Duration::ZERO).await?;
    manager.stop_idle_bots(Duration::ZERO).await?;
    {
        let Ok(guard) = docker.state.lock() else {
            return Err("lock poisoned".into());
        };
        assert!(!guard.containers[&cmp_name].running);
        assert!(!guard.containers[&bot_name].running);
        assert!(guard.containers[&other_compute].running);
        assert!(guard.containers[&other_bot].running);
        assert!(guard.volumes.contains(&data_volume_name(&cmp_name)));
        assert!(guard.volumes.contains(&data_volume_name(&bot_name)));
    }
    Ok(())
}

#[tokio::test]
async fn remove_user_fails_closed_on_unexpected_mounts_missing_sessions_and_retries_cleanly()
-> TestResult {
    let docker = MockDockerEngine::start().await?;
    let manager = docker.connect_manager(fast_config())?;

    let main_id = "main-uuid1";
    let bot_id = "bot-uuid2";
    let sess_id = SESSION;
    let ws_bridge = MockBridgeServer::start(WorkspaceMode::Workspace).await?;
    let bot_bridge = MockBridgeServer::start(WorkspaceMode::Workspace).await?;
    let cmp_bridge = MockBridgeServer::start(WorkspaceMode::Compute).await?;

    let ws_name = user_container_name(main_id);
    let bot_name = user_container_name(bot_id);
    let cmp_name = compute_container_name("u1", sess_id);

    manager.set_bridge_url_override(&ws_name, ws_bridge.base_url());
    manager.set_bridge_url_override(&bot_name, bot_bridge.base_url());
    manager.set_bridge_url_override(&cmp_name, cmp_bridge.base_url());

    manager.ensure_workspace(None, main_id).await?;
    manager.ensure_workspace(None, bot_id).await?;
    manager.ensure_compute("u1", sess_id).await?;

    // __admin__ cannot be deleted
    assert!(
        manager
            .remove_user(RemoveUserOptions {
                user_id: ADMIN_USER_ID,
                ..Default::default()
            })
            .await
            .is_err()
    );

    // Omitting recorded session_ids fails BEFORE deleting any container/volume
    let missing_sess_err = manager
        .remove_user(RemoveUserOptions {
            user_id: "u1",
            main_computer_id: Some(main_id),
            session_ids: &[],
            bot_computer_ids: std::slice::from_ref(&bot_id.to_owned()),
        })
        .await;
    assert!(missing_sess_err.is_err());
    {
        let Ok(guard) = docker.state.lock() else {
            return Err("lock poisoned".into());
        };
        assert!(!guard.calls.iter().any(|c| c.starts_with("remove_")));
    }

    // Foreign host mount on a user container aborts fail-closed without deleting anything
    {
        let Ok(mut guard) = docker.state.lock() else {
            return Err("lock poisoned".into());
        };
        if let Some(c) = guard.containers.get_mut(&ws_name) {
            c.mounts.push(MockMountPoint {
                typ: "bind".to_owned(),
                name: String::new(),
                source: "/etc".to_owned(),
                destination: "/host-etc".to_owned(),
                rw: false,
            });
        }
    }
    assert!(
        manager
            .remove_user(RemoveUserOptions {
                user_id: "u1",
                main_computer_id: Some(main_id),
                session_ids: std::slice::from_ref(&sess_id),
                bot_computer_ids: std::slice::from_ref(&bot_id.to_owned()),
            })
            .await
            .is_err()
    );
    {
        let Ok(mut guard) = docker.state.lock() else {
            return Err("lock poisoned".into());
        };
        assert!(!guard.calls.iter().any(|c| c.starts_with("remove_")));
        if let Some(c) = guard.containers.get_mut(&ws_name) {
            c.mounts.pop();
        }
        // Inject a retired container holding the main volume & active bridge to prove liveness + cleanup works!
        guard.containers.insert(
            "retired-ws".to_owned(),
            MockContainer {
                id: "cid-retired".to_owned(),
                name: "retired-ws".to_owned(),
                image: "ochi-workspace:latest".to_owned(),
                image_id: "sha256:image-v1".to_owned(),
                status: "running".to_owned(),
                running: true,
                env: vec![format!("OCHI_BRIDGE_TOKEN={}", "aa".repeat(32))],
                user: None,
                labels: HashMap::from([
                    ("app".to_owned(), "ochi".to_owned()),
                    ("workspace".to_owned(), ws_name.clone()),
                ]),
                network_mode: None,
                shm_size: None,
                mounts: vec![MockMountPoint {
                    typ: "volume".to_owned(),
                    name: data_volume_name(&ws_name),
                    source: data_volume_name(&ws_name),
                    destination: "/data".to_owned(),
                    rw: true,
                }],
            },
        );
        // Also simulate failure on volume delete on first attempt to verify idempotent retry!
        guard.fail_rm_volume.insert(data_volume_name(&cmp_name));
        guard.volumes.insert(PLUGIN_CONTROL_VOLUME.to_owned());
    }

    // Active bridge check on retired container requires override or fails cleanly
    manager.set_bridge_url_override("retired-ws", ws_bridge.base_url());
    {
        let Ok(mut guard) = ws_bridge.state.lock() else {
            return Err("lock poisoned".into());
        };
        guard.expected_token = None;
    }

    let bot_owned = bot_id.to_owned();
    let opts = RemoveUserOptions {
        user_id: "u1",
        main_computer_id: Some(main_id),
        session_ids: std::slice::from_ref(&sess_id),
        bot_computer_ids: std::slice::from_ref(&bot_owned),
    };
    let partial_err = manager.remove_user(opts.clone()).await;
    assert!(partial_err.is_err());

    // Clear injected volume failure and retry -> containers already gone, remaining volume deletes cleanly
    {
        let Ok(mut guard) = docker.state.lock() else {
            return Err("lock poisoned".into());
        };
        guard.fail_rm_volume.clear();
    }
    manager.remove_user(opts).await?;

    let Ok(guard) = docker.state.lock() else {
        return Err("lock poisoned".into());
    };
    assert!(guard.containers.is_empty());
    assert!(!guard.volumes.contains(&data_volume_name(&ws_name)));
    assert!(!guard.volumes.contains(&data_volume_name(&bot_name)));
    assert!(!guard.volumes.contains(&data_volume_name(&cmp_name)));
    // Shared extension volumes MUST be preserved forever
    assert!(guard.volumes.contains(PLUGIN_ASSETS_VOLUME));
    assert!(guard.volumes.contains(PLUGIN_CONTROL_VOLUME));
    Ok(())
}

#[tokio::test]
async fn streaming_upload_download_and_copy_file_enforce_limits_and_borrows() -> TestResult {
    let docker = MockDockerEngine::start().await?;
    let mut cfg = fast_config();
    cfg.max_file_bytes = 40 * 1024 * 1024;
    let manager = docker.connect_manager(cfg)?;

    let ws_bridge = MockBridgeServer::start(WorkspaceMode::Workspace).await?;
    let cmp_bridge = MockBridgeServer::start(WorkspaceMode::Compute).await?;
    let ws_name = user_container_name("u1");
    let cmp_name = compute_container_name("u1", SESSION);
    manager.set_bridge_url_override(&ws_name, ws_bridge.base_url());
    manager.set_bridge_url_override(&cmp_name, cmp_bridge.base_url());

    let scope = scope_for("u1");

    // 33 MiB O(1) upload with explicit Content-Length and zero chunked encoding
    let size_33m = 33 * 1024 * 1024_u64;
    let expected_digest = {
        let mut h = Sha256::new();
        let chunk = vec![0x5A_u8; 1024 * 1024];
        for _ in 0..33 {
            h.update(&chunk);
        }
        hex::encode(h.finalize())
    };
    let receipt = manager
        .upload_file_stream(
            Some(&scope),
            "u1",
            "/data/big.bin",
            UploadOptions::default(),
            StreamPayload {
                reader: CountingPatternReader {
                    remaining: size_33m,
                    fill: 0x5A,
                },
                size: size_33m,
            },
        )
        .await?;
    assert_eq!(receipt.size, size_33m);
    {
        let Ok(guard) = ws_bridge.state.lock() else {
            return Err("lock poisoned".into());
        };
        let put_req = guard
            .recorded
            .iter()
            .rfind(|r| r.method == "PUT" && r.path == "/file")
            .ok_or("missing PUT /file")?;
        assert_eq!(put_req.body_len as u64, size_33m);
        assert_eq!(put_req.body_sha256, expected_digest);
        assert_eq!(
            put_req.headers.get("content-length").map(String::as_str),
            Some("34603008")
        );
        assert!(!put_req.headers.contains_key("transfer-encoding"));
    }

    // Over max_file_bytes rejected before sending
    let too_big = manager
        .upload_file_stream(
            Some(&scope),
            "u1",
            "/data/too_big.bin",
            UploadOptions::default(),
            StreamPayload {
                reader: tokio::io::empty(),
                size: 41 * 1024 * 1024,
            },
        )
        .await
        .err()
        .ok_or("expected PayloadTooLarge")?;
    assert_eq!(too_big.error_code(), ErrorCode::PayloadTooLarge);

    // Download stream retains BorrowedWorkspace until dropped
    {
        let Ok(mut guard) = ws_bridge.state.lock() else {
            return Err("lock poisoned".into());
        };
        guard.stream_download_bytes = Some(vec![0x7B_u8; 256 * 1024]);
        guard.stream_download_chunk_size = 32 * 1024;
    }
    let mut dl = manager
        .download_file_stream(Some(&scope), "u1", "/data/dl.bin")
        .await?;
    // While stream is live, Rebuild is refused as busy!
    assert_eq!(
        manager
            .manage("u1", ManageAction::Rebuild)
            .await
            .err()
            .map(|e| e.error_code()),
        Some(ErrorCode::WorkspaceBusy)
    );
    let mut sink = Vec::new();
    let written = dl.write_to(&mut sink).await?;
    assert_eq!(written, 256 * 1024);
    drop(dl);

    // bridge_request refuses /file?... paths
    assert!(
        manager
            .bridge_request(
                Some(&scope),
                None,
                "u1",
                http::Method::GET,
                "/file?path=/data/x",
                None
            )
            .await
            .is_err()
    );

    // files_copy between compute and desktop
    {
        let Ok(mut guard) = cmp_bridge.state.lock() else {
            return Err("lock poisoned".into());
        };
        guard.stored_files.insert(
            "/data/report.txt".to_owned(),
            b"hello compute->desktop".to_vec(),
        );
    }
    let ctx = ToolCallContext {
        scope: scope.clone(),
        extension_access: None,
        dispatch_guard: None,
        cancel: None,
    };
    // Same-environment copy rejected
    let same_env = manager
        .copy_file(
            &ctx,
            "u1",
            &CopyFileRequest {
                source_environment: ExecutionEnvironment::Compute,
                source_path: "/data/a".to_owned(),
                destination_environment: ExecutionEnvironment::Compute,
                destination_path: "/data/b".to_owned(),
                overwrite: true,
            },
        )
        .await
        .err()
        .ok_or("expected same-environment rejection")?;
    assert!(same_env.is_not_executed());

    let copy_res = manager
        .copy_file(
            &ctx,
            "u1",
            &CopyFileRequest {
                source_environment: ExecutionEnvironment::Compute,
                source_path: "/data/report.txt".to_owned(),
                destination_environment: ExecutionEnvironment::Desktop,
                destination_path: "/data/copied.txt".to_owned(),
                overwrite: false,
            },
        )
        .await?;
    assert!(copy_res.output.contains("copied.txt"));
    {
        let Ok(guard) = ws_bridge.state.lock() else {
            return Err("lock poisoned".into());
        };
        assert_eq!(
            guard
                .stored_files
                .get("/data/copied.txt")
                .map(Vec::as_slice),
            Some(b"hello compute->desktop".as_slice())
        );
    }

    Ok(())
}

#[tokio::test]
async fn call_tool_routing_guards_interrupts_screenshots_and_job_recovery() -> TestResult {
    let docker = MockDockerEngine::start().await?;
    let manager = docker.connect_manager(fast_config())?;

    let ws_bridge = MockBridgeServer::start(WorkspaceMode::Workspace).await?;
    let ctl_bridge = MockBridgeServer::start(WorkspaceMode::Control).await?;
    let ws_name = user_container_name("u1");
    let ctl_name = user_container_name(ADMIN_USER_ID);
    manager.set_bridge_url_override(&ws_name, ws_bridge.base_url());
    manager.set_bridge_url_override(&ctl_name, ctl_bridge.base_url());

    // Extension access preflight rejects BEFORE DispatchGuard runs
    let denied_guard = Arc::new(RecordingGuard::default());
    let denied_ctx = ToolCallContext {
        scope: scope_for("u1"),
        extension_access: Some(ExtensionAccess {
            skills: vec!["skill.allowed".to_owned()],
            mcp: vec![],
        }),
        dispatch_guard: Some(denied_guard.clone()),
        cancel: None,
    };
    let denied = manager
        .call_tool(
            denied_ctx,
            "u1",
            "skills_read",
            br#"{"id":"skill.blocked"}"#,
        )
        .await
        .err()
        .ok_or("expected denied skill")?;
    assert!(denied.is_not_executed());
    assert!(!denied_guard.is_dispatched());

    // tool_search routes to __admin__ control while forwarding user's X-Run-Scope & X-Ochi-Extensions
    {
        let Ok(mut guard) = ctl_bridge.state.lock() else {
            return Err("lock poisoned".into());
        };
        guard.tool_responses_by_name.insert(
            "tool_search".to_owned(),
            (StatusCode::OK, json!({"ok": true, "result": {"tools": []}})),
        );
    }
    let ok_guard = Arc::new(RecordingGuard::default());
    let ctl_ctx = ToolCallContext {
        scope: scope_for("u1"),
        extension_access: Some(ExtensionAccess {
            skills: vec![],
            mcp: vec!["github".to_owned()],
        }),
        dispatch_guard: Some(ok_guard.clone()),
        cancel: None,
    };
    manager
        .call_tool(ctl_ctx, "u1", "tool_search", br#"{"query":"gh"}"#)
        .await?;
    assert!(ok_guard.is_dispatched());

    let admin_token = {
        let Ok(dguard) = docker.state.lock() else {
            return Err("lock poisoned".into());
        };
        dguard.token_for(&ctl_name).ok_or("missing admin token")?
    };
    {
        let Ok(cguard) = ctl_bridge.state.lock() else {
            return Err("lock poisoned".into());
        };
        let call = cguard
            .recorded
            .iter()
            .rfind(|r| r.path == "/tools/tool_search")
            .ok_or("missing /tools/tool_search")?;
        assert_eq!(
            call.headers.get("authorization").map(String::as_str),
            Some(format!("Bearer {admin_token}").as_str())
        );
        let scope_hdr: Value = serde_json::from_str(
            call.headers
                .get("x-run-scope")
                .ok_or("missing X-Run-Scope")?,
        )?;
        assert_eq!(scope_hdr["user_id"], "u1");
        let ext_hdr: Value = serde_json::from_str(
            call.headers
                .get("x-ochi-extensions")
                .ok_or("missing X-Ochi-Extensions")?,
        )?;
        assert_eq!(ext_hdr["mcp"], json!(["github"]));
    }

    // computer_screenshot extracts base64 data into ToolResult.screenshot and strips inline data
    {
        let Ok(mut wguard) = ws_bridge.state.lock() else {
            return Err("lock poisoned".into());
        };
        wguard.tool_responses_by_name.insert(
            "computer_screenshot".to_owned(),
            (
                StatusCode::OK,
                json!({
                    "ok": true,
                    "result": {
                        "width": 1280,
                        "image": {"mime_type": "image/png", "data": "QUJD"}
                    }
                }),
            ),
        );
    }
    let shot_ctx = ToolCallContext {
        scope: scope_for("u1"),
        extension_access: None,
        dispatch_guard: None,
        cancel: None,
    };
    let shot = manager
        .call_tool(shot_ctx, "u1", "computer_screenshot", br"{}")
        .await?;
    assert_eq!(
        shot.screenshot.as_deref(),
        Some("data:image/png;base64,QUJD")
    );
    assert!(!shot.output.contains("QUJD"));

    // Cancellation on `exec` triggers POST /runs/interrupt and drains response cleanly
    {
        let Ok(mut wguard) = ws_bridge.state.lock() else {
            return Err("lock poisoned".into());
        };
        wguard.tool_delay = Duration::from_millis(80);
        wguard.tool_responses_by_name.insert(
            "exec".to_owned(),
            (StatusCode::OK, json!({"ok": false, "error": "interrupted"})),
        );
    }
    let cancel = CancellationToken::new();
    let cancel_trigger = cancel.clone();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(15)).await;
        cancel_trigger.cancel();
    });
    let mut exec_scope = scope_for("u1");
    exec_scope.execution_environment = Some(ExecutionEnvironment::Desktop);
    let exec_ctx = ToolCallContext {
        scope: exec_scope.clone(),
        extension_access: None,
        dispatch_guard: None,
        cancel: Some(cancel),
    };
    let cancelled_err = manager
        .call_tool(
            exec_ctx,
            "u1",
            "exec",
            br#"{"command":"sleep 10","environment":"desktop"}"#,
        )
        .await
        .err()
        .ok_or("expected cancelled error")?;
    assert!(matches!(
        cancelled_err,
        WorkspaceError::Cancelled
            | WorkspaceError::ToolFailed(_)
            | WorkspaceError::UncertainOutcome(_)
    ));
    {
        let Ok(wguard) = ws_bridge.state.lock() else {
            return Err("lock poisoned".into());
        };
        assert!(wguard.recorded.iter().any(|r| r.path == "/runs/interrupt"));
    }

    // Job occurrence lookup & run/session/computer control RPCs
    {
        let Ok(mut wguard) = ws_bridge.state.lock() else {
            return Err("lock poisoned".into());
        };
        wguard.tool_delay = Duration::ZERO;
        wguard.lookup_job_response = Some(json!({
            "ok": true,
            "result": {
                "found": true,
                "job": {"job_id": "j-rec", "environment": "desktop", "status": "completed"}
            }
        }));
        wguard.active_jobs = vec![json!({
            "job_id": "j-1",
            "user_id": "u1",
            "session_id": "s1",
            "run_id": "r1"
        })];
    }
    let recovered = manager
        .lookup_job_by_occurrence(&exec_scope, "occ-1")
        .await?
        .ok_or("expected recovered job")?;
    assert!(recovered.output.contains("j-rec"));
    assert_eq!(manager.active_jobs("u1").await?.len(), 1);
    manager.finish_run(&exec_scope, true).await?;
    manager.cancel_session_jobs("u1", SESSION, None).await?;
    manager.cancel_computer_jobs("u1", SESSION, None).await?;

    Ok(())
}
