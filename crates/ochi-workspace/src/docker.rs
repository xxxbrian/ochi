//! Docker Engine (`bollard`) container lifecycle, health readiness, idle reclamation,
//! maintenance (start/stop/rebuild), and fail-closed account/workspace deletion.

use std::collections::{BTreeMap, HashMap};
use std::time::Duration;

use bollard::models::{
    ContainerCreateBody, ContainerSummary, ContainerSummaryStateEnum, HostConfig, Mount, MountType,
};
use bollard::query_parameters::{
    CreateContainerOptionsBuilder, InspectContainerOptions, InspectImageOptions,
    ListContainersOptionsBuilder, RemoveContainerOptionsBuilder, RemoveVolumeOptions,
    StartContainerOptions, StopContainerOptionsBuilder,
};
use ochi_protocol::ids::ThreadId;
use ochi_protocol::tools::WorkspaceMode;
use rand::RngCore;
use serde::{Deserialize, Serialize};
use tokio_util::sync::CancellationToken;
use tracing::{debug, warn};

use crate::config::{
    ADMIN_USER_ID, PLUGIN_ASSETS_VOLUME, PLUGIN_CONTROL_VOLUME, compute_container_name,
    container_bridge_url, data_volume_name, is_bot_computer_id, user_container_name,
};
use crate::contract::check_bridge_contract;
use crate::error::{WorkspaceError, WorkspaceResult};
use crate::gates::BorrowedWorkspace;
use crate::scope::RunScope;
use crate::{WorkspaceManager, WorkspaceManagerInner};

const HEALTH_PROBE_TIMEOUT: Duration = Duration::from_secs(2);
const READY_TIMEOUT: Duration = Duration::from_secs(40);
const WORKSPACE_POLL_INTERVAL: Duration = Duration::from_millis(300);
const COMPUTE_POLL_INTERVAL: Duration = Duration::from_millis(200);
const MAINTAIN_SWEEP_INTERVAL: Duration = Duration::from_secs(60);
const MAINTAIN_SWEEP_TIMEOUT: Duration = Duration::from_secs(30);

/// Explicit workspace lifecycle maintenance action.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ManageAction {
    Start,
    Stop,
    Rebuild,
}

/// Live container and image identity snapshot returned by [`WorkspaceManager::inspect`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorkspaceState {
    pub kind: WorkspaceMode,
    pub user_id: String,
    pub container: String,
    pub state: String,
    pub running: bool,
    pub image: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image_id: Option<String>,
    pub configured_image: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub configured_image_id: Option<String>,
    /// `None` when the configured image has not been pulled or cannot be inspected.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub update_available: Option<bool>,
}

/// Running job metadata reported by the workspace bridge (`POST /jobs/active`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct JobInfo {
    pub job_id: String,
    pub user_id: String,
    pub session_id: String,
    pub run_id: String,
    #[serde(default)]
    pub kind: String,
    #[serde(default)]
    pub cwd: String,
    #[serde(default)]
    pub resource_claims: Vec<String>,
}

/// Liveness and active-work snapshot reported by the workspace bridge (`POST /jobs/active`).
#[derive(Debug, Clone, PartialEq)]
pub struct JobActivity {
    pub jobs: Vec<JobInfo>,
    pub active_calls: i64,
    pub idle_seconds: f64,
}

/// Parameters for safe, fail-closed user workspace and compute removal.
#[derive(Debug, Clone, Default)]
pub struct RemoveUserOptions<'a> {
    /// Account user ID (used for compute container identity and discovery cache cleanup).
    pub user_id: &'a str,
    /// Persistent main assistant `ComputerId` (defaults to `user_id` when `None`).
    pub main_computer_id: Option<&'a str>,
    /// Recorded session IDs whose isolated compute containers & volumes belong to this user.
    pub session_ids: &'a [ThreadId],
    /// Named Bot `ComputerId`s (`bot:...` or `bot-...`) owned by this user.
    pub bot_computer_ids: &'a [String],
}

pub(crate) fn is_docker_not_found(err: &bollard::errors::Error) -> bool {
    matches!(
        err,
        bollard::errors::Error::DockerResponseServerError {
            status_code: 404,
            ..
        }
    )
}

pub(crate) fn new_random_hex(byte_len: usize) -> String {
    let mut bytes = vec![0_u8; byte_len];
    rand::thread_rng().fill_bytes(&mut bytes);
    hex::encode(bytes)
}

pub(crate) fn expected_mode_for_key(key: &str) -> WorkspaceMode {
    if key == ADMIN_USER_ID {
        WorkspaceMode::Control
    } else if key.starts_with("ochi-compute-") {
        WorkspaceMode::Compute
    } else {
        WorkspaceMode::Workspace
    }
}

impl WorkspaceManagerInner {
    pub(crate) fn resolve_container_address(&self, container_name: &str) -> String {
        if let Some(addr) = self.bridge_url_overrides.lock().get(container_name) {
            return addr.clone();
        }
        container_bridge_url(&self.config.container_hostname(container_name))
    }

    pub(crate) fn resolve_catalog_address(&self, user_or_computer_id: &str) -> String {
        self.resolve_container_address(&user_container_name(user_or_computer_id))
    }

    pub(crate) async fn check_health(
        &self,
        address: &str,
        expected_mode: WorkspaceMode,
    ) -> WorkspaceResult<()> {
        let url = format!("{}/health", address.trim_end_matches('/'));
        let resp = self
            .bridge_client
            .get(&url)
            .timeout(HEALTH_PROBE_TIMEOUT)
            .send()
            .await?;
        if resp.status() != reqwest::StatusCode::OK {
            return Err(WorkspaceError::BridgeHttp {
                status: resp.status().as_u16(),
                message: format!("workspace health HTTP {}", resp.status().as_u16()),
            });
        }
        let body = crate::catalog::read_bounded_bytes(resp, 16 * 1024).await?;
        check_bridge_contract(&body, expected_mode)?;
        Ok(())
    }

    pub(crate) async fn configured_image_id(&self) -> WorkspaceResult<Option<String>> {
        match self
            .docker
            .inspect_image(&self.config.image, None::<InspectImageOptions>)
            .await
        {
            Ok(image) => Ok(image.id.filter(|id| !id.is_empty())),
            Err(err) if is_docker_not_found(&err) => Ok(None),
            Err(err) => Err(WorkspaceError::Docker(err)),
        }
    }

    pub(crate) async fn ensure_workspace_locked(&self, key: &str) -> WorkspaceResult<String> {
        let expected_mode = expected_mode_for_key(key);
        if let Some(cached) = self.registry.address(key) {
            match self.check_health(&cached, expected_mode).await {
                Ok(()) => return Ok(cached),
                Err(err) if err.is_contract_mismatch() => return Err(err),
                Err(_) => {
                    self.registry.remember_address(key, None);
                }
            }
        }

        let name = user_container_name(key);
        let mut running = false;
        match self
            .docker
            .inspect_container(&name, None::<InspectContainerOptions>)
            .await
        {
            Ok(inspect) => {
                let env = inspect.config.and_then(|c| c.env).unwrap_or_default();
                self.registry.remember_token_from_env(key, &env)?;
                running = inspect.state.and_then(|s| s.running).unwrap_or(false);
            }
            Err(err) if is_docker_not_found(&err) => {
                let is_control = key == ADMIN_USER_ID;
                let token = new_random_hex(32);
                let mut env = vec![
                    "EXTENSIONS_ROOT=/opt/extensions".to_owned(),
                    format!("OCHI_MAX_FILE_BYTES={}", self.config.max_file_bytes),
                    format!("OCHI_BRIDGE_TOKEN={token}"),
                ];
                let mut mounts = vec![
                    Mount {
                        typ: Some(MountType::VOLUME),
                        source: Some(data_volume_name(&name)),
                        target: Some("/data".to_owned()),
                        read_only: Some(false),
                        ..Default::default()
                    },
                    Mount {
                        typ: Some(MountType::VOLUME),
                        source: Some(PLUGIN_ASSETS_VOLUME.to_owned()),
                        target: Some("/opt/extensions".to_owned()),
                        read_only: Some(!is_control),
                        ..Default::default()
                    },
                ];
                if is_control {
                    env.push("OCHI_CONTROL_ONLY=1".to_owned());
                    mounts.push(Mount {
                        typ: Some(MountType::VOLUME),
                        source: Some(PLUGIN_CONTROL_VOLUME.to_owned()),
                        target: Some("/var/lib/ochi-control".to_owned()),
                        read_only: Some(false),
                        ..Default::default()
                    });
                }

                let mut labels = HashMap::new();
                labels.insert("app".to_owned(), "ochi".to_owned());
                labels.insert("workspace".to_owned(), name.clone());
                if is_bot_computer_id(key) {
                    labels.insert("scope".to_owned(), "bot".to_owned());
                    labels.insert("computer".to_owned(), key.to_owned());
                }

                let body = ContainerCreateBody {
                    image: Some(self.config.image.clone()),
                    user: is_control.then(|| "root".to_owned()),
                    labels: Some(labels),
                    env: Some(env),
                    host_config: Some(HostConfig {
                        network_mode: Some(self.config.network.clone()),
                        shm_size: Some(512 * 1024 * 1024),
                        mounts: Some(mounts),
                        ..Default::default()
                    }),
                    ..Default::default()
                };
                let opts = CreateContainerOptionsBuilder::default().name(&name).build();
                self.docker.create_container(Some(opts), body).await?;
                self.registry.set_token(key, &token);
            }
            Err(err) => return Err(WorkspaceError::Docker(err)),
        }

        if !running {
            self.docker
                .start_container(&name, None::<StartContainerOptions>)
                .await?;
        }

        let address = self.resolve_container_address(&name);
        self.wait_bridge_ready(
            key,
            &address,
            expected_mode,
            WORKSPACE_POLL_INTERVAL,
            "workspace bridge did not become ready; check workspace container logs",
        )
        .await
    }

    pub(crate) async fn ensure_compute_locked(
        &self,
        user_id: &str,
        session_id: ThreadId,
    ) -> WorkspaceResult<String> {
        let name = compute_container_name(user_id, session_id);
        if let Some(cached) = self.registry.address(&name) {
            match self.check_health(&cached, WorkspaceMode::Compute).await {
                Ok(()) => return Ok(cached),
                Err(err) if err.is_contract_mismatch() => return Err(err),
                Err(_) => {
                    self.registry.remember_address(&name, None);
                }
            }
        }

        let mut running = false;
        let mut needs_create = false;
        match self
            .docker
            .inspect_container(&name, None::<InspectContainerOptions>)
            .await
        {
            Ok(inspect) => {
                let is_running = inspect.state.and_then(|s| s.running).unwrap_or(false);
                let actual_image = inspect.image.unwrap_or_default();
                let env = inspect.config.and_then(|c| c.env).unwrap_or_default();

                if !is_running && !actual_image.is_empty() {
                    if let Some(configured_id) = self.configured_image_id().await?
                        && configured_id != actual_image
                    {
                        // Stopped scratch container can adopt the new image while keeping its
                        // named data volume. Running containers are never replaced on attach.
                        let rm_opts = RemoveContainerOptionsBuilder::default().build();
                        self.docker.remove_container(&name, Some(rm_opts)).await?;
                        needs_create = true;
                    } else {
                        self.registry.remember_token_from_env(&name, &env)?;
                    }
                } else {
                    self.registry.remember_token_from_env(&name, &env)?;
                    running = is_running;
                }
            }
            Err(err) if is_docker_not_found(&err) => {
                needs_create = true;
            }
            Err(err) => return Err(WorkspaceError::Docker(err)),
        }

        if needs_create {
            let token = new_random_hex(32);
            let env = vec![
                "COMPUTE_ONLY=1".to_owned(),
                format!("OCHI_BRIDGE_TOKEN={token}"),
                format!("OCHI_MAX_FILE_BYTES={}", self.config.max_file_bytes),
            ];
            let mut labels = HashMap::new();
            labels.insert("app".to_owned(), "ochi".to_owned());
            labels.insert("scope".to_owned(), "compute".to_owned());
            labels.insert("session".to_owned(), session_id.to_string());

            let body = ContainerCreateBody {
                image: Some(self.config.image.clone()),
                user: Some("root".to_owned()),
                env: Some(env),
                labels: Some(labels),
                host_config: Some(HostConfig {
                    network_mode: Some(self.config.compute_network.clone()),
                    memory: Some(2 * 1024 * 1024 * 1024),
                    nano_cpus: Some(2_000_000_000),
                    cap_add: Some(vec!["NET_ADMIN".to_owned()]),
                    security_opt: Some(vec!["no-new-privileges:true".to_owned()]),
                    mounts: Some(vec![Mount {
                        typ: Some(MountType::VOLUME),
                        source: Some(data_volume_name(&name)),
                        target: Some("/data".to_owned()),
                        ..Default::default()
                    }]),
                    ..Default::default()
                }),
                ..Default::default()
            };
            let opts = CreateContainerOptionsBuilder::default().name(&name).build();
            self.docker.create_container(Some(opts), body).await?;
            self.registry.set_token(&name, &token);
            running = false;
        }

        if !running {
            self.docker
                .start_container(&name, None::<StartContainerOptions>)
                .await?;
        }

        let address = self.resolve_container_address(&name);
        self.wait_bridge_ready(
            &name,
            &address,
            WorkspaceMode::Compute,
            COMPUTE_POLL_INTERVAL,
            "computation bridge did not become ready",
        )
        .await
    }

    async fn wait_bridge_ready(
        &self,
        key: &str,
        address: &str,
        expected_mode: WorkspaceMode,
        interval: Duration,
        timeout_msg: &str,
    ) -> WorkspaceResult<String> {
        let deadline = tokio::time::Instant::now() + READY_TIMEOUT;
        loop {
            match self.check_health(address, expected_mode).await {
                Ok(()) => {
                    self.registry.remember_address(key, Some(address));
                    return Ok(address.to_owned());
                }
                Err(err) if err.is_contract_mismatch() => return Err(err),
                Err(_) => {}
            }
            if tokio::time::Instant::now() >= deadline {
                return Err(WorkspaceError::Timeout(timeout_msg.to_owned()));
            }
            tokio::time::sleep(interval).await;
        }
    }

    pub(crate) async fn ensure_locked(
        &self,
        scope: Option<&RunScope>,
        user_id: &str,
    ) -> WorkspaceResult<String> {
        if let Some(s) = scope
            && s.user_id == user_id
            && s.compute_only
        {
            let session = s.session_id.ok_or_else(|| {
                WorkspaceError::InvalidInput("computation requires a conversation scope".to_owned())
            })?;
            return self.ensure_compute_locked(user_id, session).await;
        }
        let key = scope.map_or_else(|| user_id.to_owned(), |s| s.workspace_key(user_id));
        self.ensure_workspace_locked(&key).await
    }

    /// Ensures the target container is running and healthy, returning a [`BorrowedWorkspace`]
    /// RAII guard that covers the complete request/stream lifetime so idle sweeps cannot stop
    /// the container in the gap before or during dispatch.
    pub(crate) async fn borrow(
        &self,
        scope: Option<&RunScope>,
        user_id: &str,
    ) -> WorkspaceResult<BorrowedWorkspace> {
        let key = scope.map_or_else(|| user_id.to_owned(), |s| s.workspace_key(user_id));
        let _lock = self.registry.lock(&key).await?;
        let address = self.ensure_locked(scope, user_id).await?;
        Ok(self.registry.acquire_borrow(&key, &address))
    }

    /// Queries an already-running container without provisioning or starting it, recovering
    /// the private bridge bearer token from container environment metadata.
    pub(crate) async fn existing_bridge(
        &self,
        container_name: &str,
        key: &str,
    ) -> WorkspaceResult<Option<String>> {
        match self
            .docker
            .inspect_container(container_name, None::<InspectContainerOptions>)
            .await
        {
            Ok(inspect) => {
                let running = inspect.state.and_then(|s| s.running).unwrap_or(false);
                if !running {
                    return Ok(None);
                }
                let env = inspect.config.and_then(|c| c.env).unwrap_or_default();
                self.registry.remember_token_from_env(key, &env)?;
                Ok(Some(self.resolve_container_address(container_name)))
            }
            Err(err) if is_docker_not_found(&err) => Ok(None),
            Err(err) => Err(WorkspaceError::Docker(err)),
        }
    }
}

impl WorkspaceManager {
    /// Ensures a persistent workspace (or control) container is running and contract-verified.
    pub async fn ensure_workspace(
        &self,
        scope: Option<&RunScope>,
        user_id: &str,
    ) -> WorkspaceResult<String> {
        let key = scope.map_or_else(|| user_id.to_owned(), |s| s.workspace_key(user_id));
        let _lock = self.inner.registry.lock(&key).await?;
        self.inner.ensure_locked(scope, user_id).await
    }

    /// Ensures a session's isolated computation container is running and contract-verified.
    pub async fn ensure_compute(
        &self,
        user_id: &str,
        session_id: ThreadId,
    ) -> WorkspaceResult<String> {
        let key = compute_container_name(user_id, session_id);
        let _lock = self.inner.registry.lock(&key).await?;
        self.inner.ensure_compute_locked(user_id, session_id).await
    }

    /// Inspects a persistent workspace (or `__admin__` control) container and image update status.
    pub async fn inspect(&self, user_or_computer_id: &str) -> WorkspaceResult<WorkspaceState> {
        let container = user_container_name(user_or_computer_id);
        let kind = if user_or_computer_id == ADMIN_USER_ID {
            WorkspaceMode::Control
        } else {
            WorkspaceMode::Workspace
        };

        let mut state = WorkspaceState {
            kind,
            user_id: user_or_computer_id.to_owned(),
            container: container.clone(),
            state: "not_created".to_owned(),
            running: false,
            image: self.inner.config.image.clone(),
            image_id: None,
            configured_image: self.inner.config.image.clone(),
            configured_image_id: None,
            update_available: None,
        };

        let inspect = match self
            .inner
            .docker
            .inspect_container(&container, None::<InspectContainerOptions>)
            .await
        {
            Ok(res) => res,
            Err(err) if is_docker_not_found(&err) => return Ok(state),
            Err(err) => return Err(WorkspaceError::Docker(err)),
        };

        if let Some(st) = inspect.state {
            state.running = st.running.unwrap_or(false);
            if let Some(status) = st.status {
                state.state = status.to_string();
            }
        }
        if let Some(cfg_image) = inspect.config.and_then(|c| c.image)
            && !cfg_image.is_empty()
        {
            state.image = cfg_image;
        }
        state.image_id = inspect.image.filter(|id| !id.is_empty());
        state.configured_image_id = self.inner.configured_image_id().await?;
        if let (Some(actual), Some(configured)) = (&state.image_id, &state.configured_image_id) {
            state.update_available = Some(actual != configured);
        }
        Ok(state)
    }

    /// Starts, stops, or explicitly rebuilds a workspace container while preserving named `/data`
    /// and shared plugin volumes.
    pub async fn manage(
        &self,
        user_or_computer_id: &str,
        action: ManageAction,
    ) -> WorkspaceResult<WorkspaceState> {
        let _lock = self.inner.registry.lock(user_or_computer_id).await?;
        let name = user_container_name(user_or_computer_id);

        match action {
            ManageAction::Start => {
                let _ = self
                    .inner
                    .ensure_workspace_locked(user_or_computer_id)
                    .await?;
            }
            ManageAction::Stop | ManageAction::Rebuild => {
                if self.inner.registry.active_count(user_or_computer_id) > 0 {
                    return Err(WorkspaceError::WorkspaceBusy(
                        "workspace has an active request".to_owned(),
                    ));
                }
                if action == ManageAction::Rebuild {
                    let image_id = self
                        .inner
                        .configured_image_id()
                        .await
                        .map_err(|err| {
                            WorkspaceError::InvalidInput(format!(
                                "configured workspace image is unavailable: {err}"
                            ))
                        })?
                        .ok_or_else(|| {
                            WorkspaceError::InvalidInput(
                                "configured workspace image is unavailable or has no image ID"
                                    .to_owned(),
                            )
                        })?;
                    if image_id.is_empty() {
                        return Err(WorkspaceError::InvalidInput(
                            "configured workspace image has no image ID".to_owned(),
                        ));
                    }
                }
                self.inner
                    .registry
                    .remember_address(user_or_computer_id, None);
                let current = self.inspect(user_or_computer_id).await?;
                if current.running {
                    let stop_opts = StopContainerOptionsBuilder::default().t(15).build();
                    self.inner
                        .docker
                        .stop_container(&name, Some(stop_opts))
                        .await?;
                }
                if action == ManageAction::Rebuild {
                    if current.state != "not_created" {
                        // Replace only the container; named `/data` and extension volumes stay intact.
                        let rm_opts = RemoveContainerOptionsBuilder::default().build();
                        self.inner
                            .docker
                            .remove_container(&name, Some(rm_opts))
                            .await?;
                    }
                    let _ = self
                        .inner
                        .ensure_workspace_locked(user_or_computer_id)
                        .await?;
                }
            }
        }

        self.inspect(user_or_computer_id).await
    }

    /// Runs the periodic idle reclamation loop until `cancel` is triggered.
    pub async fn maintain(&self, cancel: CancellationToken) {
        let mut ticker = tokio::time::interval(MAINTAIN_SWEEP_INTERVAL);
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            tokio::select! {
                () = cancel.cancelled() => return,
                _ = ticker.tick() => {
                    let idle = self.inner.config.idle_timeout;
                    match tokio::time::timeout(MAINTAIN_SWEEP_TIMEOUT, self.stop_idle_compute(idle)).await {
                        Ok(Err(err)) => warn!(error = %err, "computation idle sweep failed"),
                        Err(_) => warn!("computation idle sweep timed out"),
                        Ok(Ok(())) => {}
                    }
                    match tokio::time::timeout(MAINTAIN_SWEEP_TIMEOUT, self.stop_idle_bots(idle)).await {
                        Ok(Err(err)) => warn!(error = %err, "bot computer idle sweep failed"),
                        Err(_) => warn!("bot computer idle sweep timed out"),
                        Ok(Ok(())) => {}
                    }
                }
            }
        }
    }

    /// Stops idle running compute containers while preserving their named data volumes.
    pub async fn stop_idle_compute(&self, idle: Duration) -> WorkspaceResult<()> {
        let mut filters: HashMap<&str, Vec<&str>> = HashMap::new();
        filters.insert("label", vec!["app=ochi", "scope=compute"]);
        filters.insert("status", vec!["running"]);
        filters.insert("network", vec![self.inner.config.compute_network.as_str()]);
        let opts = ListContainersOptionsBuilder::default()
            .filters(&filters)
            .build();
        let containers = self.inner.docker.list_containers(Some(opts)).await?;
        let mut errors = Vec::new();
        for container in containers {
            let Some(name) = container
                .names
                .as_deref()
                .and_then(|names| names.first())
                .map(|s| s.trim_start_matches('/').to_owned())
            else {
                continue;
            };
            if !name.starts_with("ochi-compute-") {
                continue;
            }
            if let Err(err) = self.stop_idle_workspace(&name, &name, idle).await {
                errors.push(err.to_string());
            }
        }
        if errors.is_empty() {
            Ok(())
        } else {
            Err(WorkspaceError::InvalidResponse(errors.join("; ")))
        }
    }

    /// Stops idle running Bot workspace containers while preserving their named data volumes.
    pub async fn stop_idle_bots(&self, idle: Duration) -> WorkspaceResult<()> {
        let mut filters: HashMap<&str, Vec<&str>> = HashMap::new();
        filters.insert("label", vec!["app=ochi", "scope=bot"]);
        filters.insert("status", vec!["running"]);
        filters.insert("network", vec![self.inner.config.network.as_str()]);
        let opts = ListContainersOptionsBuilder::default()
            .filters(&filters)
            .build();
        let containers = self.inner.docker.list_containers(Some(opts)).await?;
        let mut errors = Vec::new();
        for container in containers {
            let Some(key) = container
                .labels
                .as_ref()
                .and_then(|labels| labels.get("computer"))
                .cloned()
            else {
                continue;
            };
            let name = user_container_name(&key);
            let matches_name = container
                .names
                .as_deref()
                .and_then(|names| names.first())
                .is_some_and(|first| first.trim_start_matches('/') == name);
            if is_bot_computer_id(&key)
                && matches_name
                && let Err(err) = self.stop_idle_workspace(&key, &name, idle).await
            {
                errors.push(err.to_string());
            }
        }
        if errors.is_empty() {
            Ok(())
        } else {
            Err(WorkspaceError::InvalidResponse(errors.join("; ")))
        }
    }

    /// Stops a single container if and only if no local borrows, active bridge requests,
    /// or live Jobs remain, and bridge idle duration has exceeded `idle`.
    pub async fn stop_idle_workspace(
        &self,
        key: &str,
        container_name: &str,
        idle: Duration,
    ) -> WorkspaceResult<()> {
        let _lock = self.inner.registry.lock(key).await?;
        if self.inner.registry.is_recently_active(key, idle) {
            return Ok(());
        }
        let Some(address) = self.inner.existing_bridge(container_name, key).await? else {
            return Ok(());
        };
        let state = tokio::time::timeout(
            HEALTH_PROBE_TIMEOUT,
            self.inner.query_job_activity(key, &address),
        )
        .await
        .map_err(|_| WorkspaceError::Timeout("job activity probe timed out".to_owned()))??;

        if !state.jobs.is_empty()
            || state.active_calls != 0
            || state.idle_seconds < idle.as_secs_f64()
        {
            return Ok(());
        }

        let stop_opts = StopContainerOptionsBuilder::default().t(5).build();
        self.inner
            .docker
            .stop_container(container_name, Some(stop_opts))
            .await?;
        self.inner.registry.forget_keys(&[key.to_owned()]);
        debug!(container = %container_name, "reclaimed idle workspace container");
        Ok(())
    }

    /// Removes an isolated session compute container and its scratch data volume.
    pub async fn remove_compute(&self, user_id: &str, session_id: ThreadId) -> WorkspaceResult<()> {
        let name = compute_container_name(user_id, session_id);
        let _lock = self.inner.registry.lock(&name).await?;
        self.inner.registry.remember_address(&name, None);
        self.inner.registry.remove_token(&name);

        let rm_opts = RemoveContainerOptionsBuilder::default().force(true).build();
        match self
            .inner
            .docker
            .remove_container(&name, Some(rm_opts))
            .await
        {
            Ok(()) => {}
            Err(err) if is_docker_not_found(&err) => {}
            Err(err) => return Err(WorkspaceError::Docker(err)),
        }

        let vol = data_volume_name(&name);
        match self
            .inner
            .docker
            .remove_volume(&vol, None::<RemoveVolumeOptions>)
            .await
        {
            Ok(()) => Ok(()),
            Err(err) if is_docker_not_found(&err) => Ok(()),
            Err(err) => Err(WorkspaceError::Docker(err)),
        }
    }

    /// Safely removes a user's persistent workspaces (main + Bots) and session compute containers
    /// and their owned `/data` volumes.
    ///
    /// Fails closed on unknown volume consumers, unexpected mounts (such as `ochi-plugin-control` or
    /// writable `/opt/extensions`), orphaned compute volumes missing a session mapping, or any
    /// active requests / live Jobs. All liveness and ownership checks complete before the first
    /// destructive Docker call, and shared plugin volumes are always preserved.
    pub async fn remove_user(&self, opts: RemoveUserOptions<'_>) -> WorkspaceResult<()> {
        if opts.user_id.is_empty() || opts.user_id == ADMIN_USER_ID {
            return Err(WorkspaceError::InvalidInput(
                "shared plugin control cannot be removed".to_owned(),
            ));
        }

        let all_opts = ListContainersOptionsBuilder::default().all(true).build();
        let initial_containers = self
            .inner
            .docker
            .list_containers(Some(all_opts.clone()))
            .await?;
        let targets = build_user_data_targets(&opts, &initial_containers)?;

        let mut volumes: Vec<String> = targets.keys().cloned().collect();
        let mut keys: Vec<String> = targets.values().map(|t| t.key.clone()).collect();
        volumes.sort();
        keys.sort();
        keys.dedup();

        let mut locks = Vec::with_capacity(keys.len());
        for key in &keys {
            locks.push(self.inner.registry.lock(key).await?);
        }

        if self.inner.registry.any_active(&keys) {
            return Err(WorkspaceError::UserBusy);
        }

        let containers = self.inner.docker.list_containers(Some(all_opts)).await?;
        let _ = build_user_data_targets(&opts, &containers)?;
        let owned = filter_owned_user_containers(&containers, &targets)?;

        // Verify liveness of every owned container BEFORE mutating anything.
        for container in &owned {
            match container.state {
                Some(
                    ContainerSummaryStateEnum::CREATED
                    | ContainerSummaryStateEnum::EXITED
                    | ContainerSummaryStateEnum::DEAD,
                ) => continue,
                Some(ContainerSummaryStateEnum::RUNNING) => {}
                _ => return Err(WorkspaceError::UserBusy),
            }

            let name = container
                .names
                .as_deref()
                .and_then(|n| n.first())
                .map_or("", |s| s.trim_start_matches('/'));
            let id = container.id.as_deref().unwrap_or("");
            let probe_key = format!("remove:{id}");
            let _token_guard = ProbeTokenGuard {
                registry: &self.inner.registry,
                key: probe_key.clone(),
            };

            let Some(address) = self.inner.existing_bridge(name, &probe_key).await? else {
                continue;
            };
            let activity = self
                .inner
                .query_job_activity(&probe_key, &address)
                .await
                .map_err(|err| {
                    WorkspaceError::InvalidResponse(format!("check user workspace activity: {err}"))
                })?;
            if !activity.jobs.is_empty() || activity.active_calls > 0 {
                return Err(WorkspaceError::UserBusy);
            }
        }

        let _forget_guard = ForgetUserGuard {
            inner: &self.inner,
            user_id: opts.user_id.to_owned(),
            keys: keys.clone(),
        };

        let rm_opts = RemoveContainerOptionsBuilder::default().force(true).build();
        for container in &owned {
            let Some(id) = container.id.as_deref() else {
                continue;
            };
            match self
                .inner
                .docker
                .remove_container(id, Some(rm_opts.clone()))
                .await
            {
                Ok(()) => {}
                Err(err) if is_docker_not_found(&err) => {}
                Err(err) => {
                    return Err(WorkspaceError::InvalidResponse(format!(
                        "remove user container: {err}"
                    )));
                }
            }
        }

        for volume in &volumes {
            match self
                .inner
                .docker
                .remove_volume(volume, None::<RemoveVolumeOptions>)
                .await
            {
                Ok(()) => {}
                Err(err) if is_docker_not_found(&err) => {}
                Err(err) => {
                    return Err(WorkspaceError::InvalidResponse(format!(
                        "remove user data volume: {err}"
                    )));
                }
            }
        }

        drop(locks);
        Ok(())
    }
}

struct ProbeTokenGuard<'a> {
    registry: &'a crate::gates::WorkspaceRegistry,
    key: String,
}

impl Drop for ProbeTokenGuard<'_> {
    fn drop(&mut self) {
        self.registry.remove_token(&self.key);
    }
}

struct ForgetUserGuard<'a> {
    inner: &'a WorkspaceManagerInner,
    user_id: String,
    keys: Vec<String>,
}

impl Drop for ForgetUserGuard<'_> {
    fn drop(&mut self) {
        self.inner.registry.forget_keys(&self.keys);
        self.inner.catalog.forget_user(&self.user_id);
    }
}

#[derive(Debug, Clone)]
struct UserDataTarget {
    key: String,
    name: String,
    session_id: Option<String>,
}

fn container_mounts_volume(container: &ContainerSummary, volume: &str) -> bool {
    container.mounts.as_deref().is_some_and(|mounts| {
        mounts
            .iter()
            .any(|m| m.typ.as_deref() == Some("volume") && m.name.as_deref() == Some(volume))
    })
}

fn container_has_name(container: &ContainerSummary, target_name: &str) -> bool {
    container.names.as_deref().is_some_and(|names| {
        names
            .iter()
            .any(|candidate| candidate.trim_start_matches('/') == target_name)
    })
}

fn container_owned_by(container: &ContainerSummary, target: &UserDataTarget) -> bool {
    let Some(labels) = container.labels.as_ref() else {
        return false;
    };
    if labels.get("app").map(String::as_str) != Some("ochi") {
        return false;
    }
    match &target.session_id {
        None => {
            labels.get("workspace").map(String::as_str) == Some(target.name.as_str())
                && (!is_bot_computer_id(&target.key)
                    || (labels.get("scope").map(String::as_str) == Some("bot")
                        && labels.get("computer").map(String::as_str) == Some(target.key.as_str())))
        }
        Some(session_id) => {
            labels.get("scope").map(String::as_str) == Some("compute")
                && labels.get("session").map(String::as_str) == Some(session_id.as_str())
        }
    }
}

fn build_user_data_targets(
    opts: &RemoveUserOptions<'_>,
    containers: &[ContainerSummary],
) -> WorkspaceResult<BTreeMap<String, UserDataTarget>> {
    let main_key = opts.main_computer_id.unwrap_or(opts.user_id);
    if main_key.is_empty() || main_key == ADMIN_USER_ID {
        return Err(WorkspaceError::InvalidInput(
            "shared plugin control cannot be removed".to_owned(),
        ));
    }

    let desktop = user_container_name(main_key);
    let mut targets = BTreeMap::new();
    targets.insert(
        data_volume_name(&desktop),
        UserDataTarget {
            key: main_key.to_owned(),
            name: desktop,
            session_id: None,
        },
    );

    for computer in opts.bot_computer_ids {
        if !is_bot_computer_id(computer) {
            return Err(WorkspaceError::InvalidInput(
                "invalid bot computer identity".to_owned(),
            ));
        }
        let name = user_container_name(computer);
        targets.insert(
            data_volume_name(&name),
            UserDataTarget {
                key: computer.clone(),
                name,
                session_id: None,
            },
        );
    }

    for &session_id in opts.session_ids {
        let name = compute_container_name(opts.user_id, session_id);
        targets.insert(
            data_volume_name(&name),
            UserDataTarget {
                key: name.clone(),
                name,
                session_id: Some(session_id.to_string()),
            },
        );
    }

    // Fail closed if a compute container for this user still mounts a volume whose
    // conversation mapping is missing (prevents losing durable ownership before retry).
    for container in containers {
        let Some(labels) = container.labels.as_ref() else {
            continue;
        };
        // Only conversation IDs are ever written to the label.
        let Some(session_id) = labels.get("session").and_then(|id| id.parse().ok()) else {
            continue;
        };
        if labels.get("app").map(String::as_str) == Some("ochi")
            && labels.get("scope").map(String::as_str) == Some("compute")
        {
            let expected_vol = data_volume_name(&compute_container_name(opts.user_id, session_id));
            if container_mounts_volume(container, &expected_vol)
                && !targets.contains_key(&expected_vol)
            {
                return Err(WorkspaceError::InvalidInput(
                    "user has computation data without a recorded conversation".to_owned(),
                ));
            }
        }
    }

    Ok(targets)
}

fn filter_owned_user_containers(
    containers: &[ContainerSummary],
    targets: &BTreeMap<String, UserDataTarget>,
) -> WorkspaceResult<Vec<ContainerSummary>> {
    let mut owned = Vec::new();
    for container in containers {
        let mut found = false;
        for (volume, target) in targets {
            let consumes = container_mounts_volume(container, volume);
            let desktop_owner =
                target.session_id.is_none() && container_owned_by(container, target);
            if !consumes && !container_has_name(container, &target.name) && !desktop_owner {
                continue;
            }
            if !consumes || !container_owned_by(container, target) {
                return Err(WorkspaceError::InvalidInput(
                    "user data has an unrecognized container owner".to_owned(),
                ));
            }
            let mounts = container.mounts.as_deref().unwrap_or(&[]);
            for mount in mounts {
                let is_volume = mount.typ.as_deref() == Some("volume");
                let mount_name = mount.name.as_deref().unwrap_or("");
                let dest = mount.destination.as_deref().unwrap_or("");
                let rw = mount.rw.unwrap_or(false);

                if is_volume && mount_name == volume && dest == "/data" {
                    found = true;
                } else if target.session_id.is_none()
                    && is_volume
                    && mount_name != PLUGIN_CONTROL_VOLUME
                    && dest == "/opt/extensions"
                    && !rw
                {
                } else {
                    return Err(WorkspaceError::InvalidInput(
                        "user container has an unrecognized data mount".to_owned(),
                    ));
                }
            }
            if !found {
                return Err(WorkspaceError::InvalidInput(
                    "user container has no owned data mount".to_owned(),
                ));
            }
        }
        if found {
            if container.id.as_deref().is_none_or(str::is_empty)
                || container.names.as_deref().is_none_or(<[String]>::is_empty)
            {
                return Err(WorkspaceError::InvalidInput(
                    "user container identity is incomplete".to_owned(),
                ));
            }
            owned.push(container.clone());
        }
    }

    owned.sort_by(|a, b| a.id.cmp(&b.id));
    Ok(owned)
}
