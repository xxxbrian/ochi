//! Workspace configuration, transfer limits, and deterministic container/volume naming.

use std::time::Duration;

use ochi_protocol::ids::ThreadId;
use sha2::{Digest, Sha256};

/// Reserved pseudo-user identity owning the singleton administrator plugin-control container.
pub const ADMIN_USER_ID: &str = "__admin__";

/// Shared Docker volume storing public Skill assets and extension catalog metadata.
pub const PLUGIN_ASSETS_VOLUME: &str = "ochi-plugin-assets";

/// Shared Docker volume storing private plugin credentials and MCP transport configuration.
/// Mounted exclusively into the administrator `control` container, never user or compute containers.
pub const PLUGIN_CONTROL_VOLUME: &str = "ochi-plugin-control";

/// Default maximum single-file transfer size (1 GiB).
pub const DEFAULT_MAX_FILE_BYTES: u64 = 1 << 30;

/// Multipart framing headroom reserved alongside `DEFAULT_MAX_FILE_BYTES`.
pub const MULTIPART_OVERHEAD_BYTES: u64 = 1 << 20;

/// Maximum bounded control/JSON response size from the workspace bridge (34 MiB).
pub const BRIDGE_RESPONSE_BYTES: usize = 34 << 20;

/// Maximum bounded error body read from the workspace bridge (16 KiB).
pub const BRIDGE_ERROR_BYTES: usize = 16 << 10;

/// Maximum bounded skill bundle read (32 MiB).
pub const SKILL_BUNDLE_BYTES: usize = 32 << 20;

/// Maximum tool invocation JSON envelope size (8 MiB).
pub const TOOL_ENVELOPE_BYTES: usize = 8 << 20;

/// Default bridge HTTP listen port inside containers.
pub const BRIDGE_PORT: u16 = 8080;

/// Interactive noVNC WebSocket port inside desktop containers.
pub const DESKTOP_VNC_PORT: u16 = 6080;

/// Server-enforced view-only noVNC WebSocket port inside desktop containers.
pub const DESKTOP_VIEW_VNC_PORT: u16 = 6081;

/// Configuration for Docker lifecycle and private bridge communication.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorkspaceConfig {
    /// Docker Engine Unix socket path (defaults to `/var/run/docker.sock`).
    pub socket: String,
    /// Workspace Docker image reference (defaults to `ochi-workspace:local`).
    pub image: String,
    /// Private Docker network for persistent workspace and control containers.
    pub network: String,
    /// Isolated Docker network for ephemeral compute containers.
    pub compute_network: String,
    /// Optional DNS suffix for native development outside the Docker network.
    pub dns_suffix: Option<String>,
    /// Total HTTP timeout for non-streaming bridge RPC calls.
    pub bridge_timeout: Duration,
    /// Timeout for establishing bridge connections and receiving response headers.
    pub bridge_header_timeout: Duration,
    /// Idle duration after which stopped-activity compute/bot containers are reclaimed.
    pub idle_timeout: Duration,
    /// Maximum allowed single-file transfer size in bytes (`OCHI_MAX_FILE_BYTES`).
    pub max_file_bytes: u64,
}

impl Default for WorkspaceConfig {
    fn default() -> Self {
        Self {
            socket: "/var/run/docker.sock".to_owned(),
            image: "ochi-workspace:local".to_owned(),
            network: "ochi".to_owned(),
            compute_network: "ochi-compute".to_owned(),
            dns_suffix: std::env::var("WORKSPACE_DNS_SUFFIX")
                .ok()
                .filter(|suffix| !suffix.is_empty()),
            bridge_timeout: Duration::from_mins(11),
            bridge_header_timeout: Duration::from_secs(30),
            idle_timeout: Duration::from_mins(10),
            max_file_bytes: max_file_bytes_from_env(),
        }
    }
}

impl WorkspaceConfig {
    pub(crate) fn container_hostname(&self, container_name: &str) -> String {
        match &self.dns_suffix {
            Some(suffix) => format!("{container_name}.{suffix}"),
            None => container_name.to_owned(),
        }
    }
}

pub(crate) fn valid_dns_suffix(suffix: &str) -> bool {
    // Leave room for a Docker-generated workspace name and its separating dot.
    suffix.len() <= 220
        && suffix.split('.').all(|label| {
            !label.is_empty()
                && label.len() <= 63
                && !label.starts_with('-')
                && !label.ends_with('-')
                && label
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
        })
}

/// Reads `OCHI_MAX_FILE_BYTES` from the environment, falling back to `DEFAULT_MAX_FILE_BYTES` (1 GiB)
/// if unset, invalid, non-positive, or overflowing the signed 64-bit multipart boundary.
pub fn max_file_bytes_from_env() -> u64 {
    let Ok(raw) = std::env::var("OCHI_MAX_FILE_BYTES") else {
        return DEFAULT_MAX_FILE_BYTES;
    };
    parse_max_file_bytes(&raw).unwrap_or(DEFAULT_MAX_FILE_BYTES)
}

pub(crate) fn parse_max_file_bytes(raw: &str) -> Option<u64> {
    let value: i64 = raw.trim().parse().ok()?;
    let max_allowed = i64::MAX - i64::try_from(MULTIPART_OVERHEAD_BYTES).ok()?;
    if value <= 0 || value > max_allowed {
        return None;
    }
    u64::try_from(value).ok()
}

/// Returns `true` when the given computer/workspace key identifies a named Bot's Computer.
///
/// Accepts both `"bot:<id>"` (legacy Go format) and `"bot-<uuid>"` (`ochi-store` format).
pub fn is_bot_computer_id(computer_id: &str) -> bool {
    computer_id.starts_with("bot:") || computer_id.starts_with("bot-")
}

/// Computes the deterministic Docker container name for a persistent workspace or control container.
pub fn user_container_name(computer_or_user_id: &str) -> String {
    let digest = Sha256::digest(computer_or_user_id.as_bytes());
    let prefix = digest.get(..8).unwrap_or(&[]);
    format!("ochi-workspace-{}", hex::encode(prefix))
}

/// Computes the deterministic Docker container name for a per-session isolated compute container.
pub fn compute_container_name(user_id: &str, session_id: ThreadId) -> String {
    let input = format!("{user_id}:{session_id}");
    let digest = Sha256::digest(input.as_bytes());
    let prefix = digest.get(..10).unwrap_or(&[]);
    format!("ochi-compute-{}", hex::encode(prefix))
}

/// Returns the named `/data` volume associated with a container name.
pub fn data_volume_name(container_name: &str) -> String {
    format!("{container_name}-data")
}

/// Returns the bridge HTTP base URL for a private container hostname.
pub fn container_bridge_url(container_hostname: &str) -> String {
    format!("http://{container_hostname}:{BRIDGE_PORT}")
}

/// Returns the Ochi HTTP `User-Agent` header for outbound server requests.
pub fn server_user_agent() -> String {
    format!(
        "Ochi/{} ({}; {}; rust)",
        env!("CARGO_PKG_VERSION"),
        std::env::consts::OS,
        std::env::consts::ARCH,
    )
}
