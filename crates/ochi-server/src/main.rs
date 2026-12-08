//! `ochi-server` binary entry point.
//!
//! Wires PostgreSQL store bootstrap, initial user/provider seeding, optional
//! Docker `WorkspaceManager`, `OchiEngine` background supervision, Linux release
//! self-updater, Axum HTTP/WebSocket server, and SIGTERM 10-minute graceful drain
//! + 30-second forced shutdown coordination.

use std::sync::Arc;
use std::time::Duration;

use ochi_engine::{EngineConfig, OchiEngine};
use ochi_server::bootstrap_initial_users;
use ochi_server::config::ServerConfig;
use ochi_server::routes::build_router;
use ochi_server::selfupdate::{BuildIdentity, SelfUpdateConfig, SelfUpdateManager};
use ochi_server::state::{AppState, ArtifactDiskStore};
use ochi_server::webui::EMBEDDED_WEB;
use ochi_store::Store;
use ochi_workspace::{WorkspaceManager, contract_sha256};
use tokio::net::TcpListener;
use tokio::sync::Notify;
use tokio_util::sync::CancellationToken;
use tower_http::trace::TraceLayer;
use tracing::{error, info, warn};
use tracing_subscriber::EnvFilter;

#[tokio::main]
async fn main() {
    init_tracing();

    if let Err(err) = run().await {
        error!(error = %err, "ochi-server exited with fatal error");
        std::process::exit(1);
    }
}

fn init_tracing() {
    let filter = EnvFilter::try_from_default_env()
        .unwrap_or_else(|_| EnvFilter::new("info,ochi_server=info,ochi_engine=info"));
    tracing_subscriber::fmt()
        .with_env_filter(filter)
        .with_target(true)
        .init();
}

async fn run() -> Result<(), String> {
    let config = ServerConfig::from_env()?;

    info!(
        addr = %config.addr,
        runner = ?config.runner_mode,
        workspace_enabled = config.workspace_enabled,
        embedded_web = EMBEDDED_WEB,
        "starting ochi-server"
    );

    let store = tokio::time::timeout(
        Duration::from_secs(30),
        Store::connect(&config.database_url, config.db_max_connections),
    )
    .await
    .map_err(|_| "timed out connecting to PostgreSQL".to_owned())?
    .map_err(|e| format!("PostgreSQL initialization failed: {e}"))?;

    bootstrap_initial_users(&store, &config.users).await?;

    if !config.model_bootstrap.base_url.trim().is_empty() {
        let created = store
            .bootstrap_provider(
                &config.model_bootstrap.base_url,
                &config.model_bootstrap.api_key,
                &config.model_bootstrap.model_name,
            )
            .await
            .map_err(|e| format!("initial provider bootstrap failed: {e}"))?;
        if created {
            info!(
                model = %config.model_bootstrap.model_name,
                "bootstrapped initial model provider from environment"
            );
        }
    }

    let workspace = if config.workspace_enabled {
        let mgr = WorkspaceManager::connect(config.workspace_config.clone())
            .map_err(|e| format!("failed to connect to Docker workspace daemon: {e}"))?;
        Some(mgr)
    } else {
        None
    };

    let engine = OchiEngine::start(
        store.clone(),
        workspace.clone(),
        EngineConfig {
            runner_mode: config.runner_mode,
            artifacts_root: config.artifacts_root.clone(),
            ..EngineConfig::default()
        },
    )
    .await
    .map_err(|e| format!("failed to start OchiEngine: {e}"))?;

    let maintenance_cancel = CancellationToken::new();
    let maintenance_task = workspace.as_ref().map(|ws| {
        let ws = ws.clone();
        let cancel = maintenance_cancel.clone();
        tokio::spawn(async move {
            ws.maintain(cancel).await;
        })
    });

    let restart_notify = Arc::new(Notify::new());
    let updater = SelfUpdateManager::new(SelfUpdateConfig {
        current: BuildIdentity {
            version: env!("CARGO_PKG_VERSION").to_owned(),
            revision: option_env!("OCHI_GIT_REVISION").unwrap_or("").to_owned(),
            built_at: option_env!("OCHI_BUILT_AT").unwrap_or("").to_owned(),
            schema_sha256: Store::schema_sha256(),
            workspace_contract_sha256: contract_sha256().clone(),
        },
        release_build: !cfg!(debug_assertions),
        embedded_web: EMBEDDED_WEB,
        manifest_url: config.update_manifest_url.clone(),
        target_path: None,
        os: std::env::consts::OS.to_owned(),
        arch: std::env::consts::ARCH.to_owned(),
        restart_notify: Arc::clone(&restart_notify),
    })
    .map_err(|e| format!("failed to build the update client: {e}"))?;
    let updater = Arc::new(updater);

    let state = AppState {
        engine: engine.clone(),
        store: store.clone(),
        artifacts: ArtifactDiskStore::new(config.artifacts_root.clone(), config.max_file_bytes),
        updater: Arc::clone(&updater),
        secure_cookies: config.secure_cookies,
        max_file_bytes: config.max_file_bytes,
    };

    let app = build_router(state).layer(TraceLayer::new_for_http());

    let listener = TcpListener::bind(&config.addr)
        .await
        .map_err(|e| format!("failed to bind {}: {e}", config.addr))?;
    info!(addr = %config.addr, "HTTP server listening");

    let http_shutdown = CancellationToken::new();
    let serve_cancel = http_shutdown.clone();
    let mut serve_task = tokio::spawn(async move {
        axum::serve(listener, app)
            .with_graceful_shutdown(async move {
                serve_cancel.cancelled().await;
            })
            .await
    });

    let trigger = wait_for_shutdown_trigger(&mut serve_task, Arc::clone(&restart_notify)).await;

    updater.stop_admission();

    if trigger.graceful_drain {
        info!(
            drain_secs = config.drain_timeout.as_secs(),
            "draining active runs without cancelling (SIGTERM/self-update)"
        );
        let drain_result = tokio::select! {
            res = engine.hub().drain(config.drain_timeout) => res,
            () = wait_for_second_signal() => {
                warn!("second termination signal received; skipping remaining drain window");
                Err(ochi_runtime::RuntimeError::TimedOut)
            }
        };
        if let Err(err) = drain_result {
            warn!(error = %err, "graceful drain did not finish before deadline; forcing shutdown");
        }
    }

    // Forced shutdown window (30s) cancels any remaining executors and stops background loops.
    maintenance_cancel.cancel();
    engine.shutdown(Some(config.forced_shutdown_timeout)).await;

    if let Some(task) = maintenance_task
        && tokio::time::timeout(Duration::from_secs(5), task)
            .await
            .is_err()
    {
        warn!("workspace maintenance did not stop in time");
    }

    http_shutdown.cancel();
    if tokio::time::timeout(Duration::from_secs(15), &mut serve_task)
        .await
        .is_err()
    {
        warn!("HTTP server did not close its connections in time");
    }

    store.close().await;
    info!("ochi-server shut down cleanly");
    Ok(())
}

struct ShutdownTrigger {
    graceful_drain: bool,
}

async fn wait_for_shutdown_trigger(
    serve_task: &mut tokio::task::JoinHandle<std::io::Result<()>>,
    restart_notify: Arc<Notify>,
) -> ShutdownTrigger {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{SignalKind, signal};
        let mut sigterm = signal(SignalKind::terminate()).ok();
        let mut sigint = signal(SignalKind::interrupt()).ok();

        tokio::select! {
            _ = async {
                if let Some(ref mut s) = sigterm {
                    s.recv().await
                } else {
                    std::future::pending().await
                }
            } => {
                info!("received SIGTERM");
                ShutdownTrigger { graceful_drain: true }
            }
            _ = async {
                if let Some(ref mut s) = sigint {
                    s.recv().await
                } else {
                    std::future::pending().await
                }
            } => {
                info!("received SIGINT");
                ShutdownTrigger { graceful_drain: false }
            }
            () = restart_notify.notified() => {
                info!("application update staged; draining active runs before restart");
                ShutdownTrigger { graceful_drain: true }
            }
            res = serve_task => {
                if let Ok(Err(err)) = res {
                    error!(error = %err, "HTTP server terminated unexpectedly");
                }
                ShutdownTrigger { graceful_drain: false }
            }
        }
    }

    #[cfg(not(unix))]
    {
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {
                info!("received Ctrl-C");
                ShutdownTrigger { graceful_drain: false }
            }
            () = restart_notify.notified() => {
                info!("application update staged; draining active runs before restart");
                ShutdownTrigger { graceful_drain: true }
            }
            res = serve_task => {
                if let Ok(Err(err)) = res {
                    error!(error = %err, "HTTP server terminated unexpectedly");
                }
                ShutdownTrigger { graceful_drain: false }
            }
        }
    }
}

async fn wait_for_second_signal() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{SignalKind, signal};
        let mut sigterm = signal(SignalKind::terminate()).ok();
        let mut sigint = signal(SignalKind::interrupt()).ok();
        tokio::select! {
            _ = async {
                if let Some(ref mut s) = sigterm {
                    s.recv().await
                } else {
                    std::future::pending().await
                }
            } => {}
            _ = async {
                if let Some(ref mut s) = sigint {
                    s.recv().await
                } else {
                    std::future::pending().await
                }
            } => {}
        }
    }
    #[cfg(not(unix))]
    {
        let _ = tokio::signal::ctrl_c().await;
    }
}
