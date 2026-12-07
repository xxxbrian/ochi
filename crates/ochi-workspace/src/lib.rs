//! Workspace lifecycle, private bridge communication, tool schema validation, and web search.
//!
//! Owns:
//! - Docker Engine lifecycle (`bollard`) across persistent `workspace` (main & named Bots),
//!   ephemeral per-session `compute`, and singleton administrator `control` containers.
//! - Per-container serialized provisioning/maintenance gates and RAII borrowed references.
//! - Private bridge RPC and O(1)-memory streaming `/file` transfers (`reqwest`) with strict
//!   `contract.json` (revision 6) health verification.
//! - Embedded `workspace/tools.json` & `contract.json` (`contract_sha256()`) and JSON Schema
//!   argument validation (`jsonschema`) for built-in and MCP tools.
//! - Server-side web search adapters (`Exa`, `Brave`, `SearXNG`) under [`websearch`].

pub mod bridge;
pub mod catalog;
pub mod config;
pub mod contract;
pub mod docker;
pub mod error;
pub mod gates;
pub mod schema;
pub mod scope;
pub mod websearch;

use std::collections::HashMap;
use std::fmt;
use std::sync::Arc;

use bollard::{ClientVersion, Docker};
use parking_lot::Mutex;
use reqwest::redirect::Policy;

pub use bridge::{
    BridgeStreamResponse, CopyFileRequest, FileTransferReceipt, StreamPayload, UploadOptions,
};
pub use catalog::{
    SkillSummary, SkillsIndex, TOOLS_JSON, ToolDefinition, bot_definitions, compute_definitions,
    intrinsic_definitions, tool_resources,
};
pub use config::{
    ADMIN_USER_ID, BRIDGE_ERROR_BYTES, BRIDGE_PORT, BRIDGE_RESPONSE_BYTES, DEFAULT_MAX_FILE_BYTES,
    DESKTOP_VIEW_VNC_PORT, DESKTOP_VNC_PORT, MULTIPART_OVERHEAD_BYTES, PLUGIN_ASSETS_VOLUME,
    PLUGIN_CONTROL_VOLUME, SKILL_BUNDLE_BYTES, TOOL_ENVELOPE_BYTES, WorkspaceConfig,
    compute_container_name, container_bridge_url, data_volume_name, is_bot_computer_id,
    max_file_bytes_from_env, server_user_agent, user_container_name,
};
pub use contract::{
    BridgeHealth, CONTRACT_JSON, check_bridge_contract, contract_sha256, embedded_contract,
};
pub use docker::{JobActivity, JobInfo, ManageAction, RemoveUserOptions, WorkspaceState};
pub use error::{ToolArgumentCode, ToolArgumentError, WorkspaceError, WorkspaceResult};
pub use gates::BorrowedWorkspace;
pub use schema::SchemaRegistry;
pub use scope::{
    DispatchGuard, ExtensionAccess, RunScope, ToolCallContext, ToolResult,
    is_ordinary_computation_tool, resolve_execution_scope,
};

/// Pinned Docker Engine API version matching the Go workspace lifecycle contract (`/v1.44`).
pub const DOCKER_API_VERSION: ClientVersion = ClientVersion {
    major_version: 1,
    minor_version: 44,
};

pub(crate) struct WorkspaceManagerInner {
    pub(crate) config: WorkspaceConfig,
    pub(crate) docker: Docker,
    pub(crate) bridge_client: reqwest::Client,
    pub(crate) stream_client: reqwest::Client,
    pub(crate) registry: Arc<gates::WorkspaceRegistry>,
    pub(crate) catalog: Arc<catalog::CatalogCache>,
    pub(crate) schemas: SchemaRegistry,
    pub(crate) bridge_url_overrides: Mutex<HashMap<String, String>>,
}

impl fmt::Debug for WorkspaceManagerInner {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("WorkspaceManagerInner")
            .field("config", &self.config)
            .field("docker", &self.docker)
            .field("registry", &self.registry)
            .field("catalog", &self.catalog)
            .field("schemas", &self.schemas)
            .finish_non_exhaustive()
    }
}

/// Primary handle owning Docker workspace lifecycle and private bridge communication.
///
/// Cheaply cloneable (`Arc`-backed). Never exposes the Docker socket or ambient credentials to
/// tools or external callers.
#[derive(Debug, Clone)]
pub struct WorkspaceManager {
    pub(crate) inner: Arc<WorkspaceManagerInner>,
}

impl WorkspaceManager {
    /// Connects to the configured Docker Unix socket (defaults to `/var/run/docker.sock`)
    /// and initializes the private bridge HTTP clients.
    pub fn connect(config: WorkspaceConfig) -> WorkspaceResult<Self> {
        let docker = Docker::connect_with_socket(&config.socket, 30, &DOCKER_API_VERSION)?;
        Self::with_docker(config, docker)
    }

    /// Constructs a [`WorkspaceManager`] around an existing [`bollard::Docker`] client
    /// (useful for custom transports or test harnesses).
    pub fn with_docker(config: WorkspaceConfig, docker: Docker) -> WorkspaceResult<Self> {
        if let Some(suffix) = &config.dns_suffix
            && !config::valid_dns_suffix(suffix)
        {
            return Err(WorkspaceError::InvalidInput(
                "WORKSPACE_DNS_SUFFIX must be a DNS suffix without a leading or trailing dot"
                    .to_owned(),
            ));
        }
        let bridge_client = reqwest::Client::builder()
            .no_proxy()
            .redirect(Policy::none())
            .connect_timeout(config.bridge_header_timeout)
            .timeout(config.bridge_timeout)
            .build()?;

        // File streaming duration follows caller cancellation / stream drain rather than the
        // bounded control RPC timeout; header acquisition remains bounded per transfer.
        let stream_client = reqwest::Client::builder()
            .no_proxy()
            .redirect(Policy::none())
            .connect_timeout(config.bridge_header_timeout)
            .build()?;

        Ok(Self {
            inner: Arc::new(WorkspaceManagerInner {
                config,
                docker,
                bridge_client,
                stream_client,
                registry: gates::WorkspaceRegistry::new(),
                catalog: catalog::CatalogCache::new(),
                schemas: SchemaRegistry::new(),
                bridge_url_overrides: Mutex::new(HashMap::new()),
            }),
        })
    }

    /// Returns the manager's configuration.
    pub fn config(&self) -> &WorkspaceConfig {
        &self.inner.config
    }

    /// Returns a reference to the underlying [`bollard::Docker`] client.
    pub fn docker(&self) -> &Docker {
        &self.inner.docker
    }

    /// Overrides the bridge HTTP base URL for a specific container name (e.g. local test server).
    pub fn set_bridge_url_override(
        &self,
        container_name: impl Into<String>,
        base_url: impl Into<String>,
    ) {
        self.inner
            .bridge_url_overrides
            .lock()
            .insert(container_name.into(), base_url.into());
    }
}
