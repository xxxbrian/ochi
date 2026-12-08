//! Environment configuration and startup bootstrap parsing for `ochi-server`.

use std::collections::HashSet;
use std::env;
use std::path::PathBuf;
use std::time::Duration;

use ochi_engine::agent_loop::RunnerMode;
use ochi_protocol::domain::UserRole;
use ochi_workspace::config::{WorkspaceConfig, max_file_bytes_from_env};
use serde::Deserialize;

/// Initial user account entry parsed from `OCHI_USERS`.
#[derive(Clone, Deserialize)]
pub struct BootstrapAccount {
    pub username: String,
    #[serde(default)]
    pub display_name: String,
    pub password: String,
    #[serde(default)]
    pub role: String,
}

impl std::fmt::Debug for BootstrapAccount {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("BootstrapAccount")
            .field("username", &self.username)
            .field("display_name", &self.display_name)
            .field(
                "password",
                &if self.password.is_empty() {
                    ""
                } else {
                    "<redacted>"
                },
            )
            .field("role", &self.role)
            .finish()
    }
}

impl BootstrapAccount {
    /// Parses and validates `OCHI_USERS` JSON array.
    pub fn parse_json(raw: &str) -> Result<Vec<Self>, String> {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            return Ok(Vec::new());
        }
        let entries: Vec<Self> = serde_json::from_str(trimmed)
            .map_err(|e| format!("OCHI_USERS must be a JSON array: {e}"))?;
        if entries.is_empty() {
            return Err("OCHI_USERS must contain at least one account".to_owned());
        }
        let mut seen = HashSet::new();
        let mut out = Vec::with_capacity(entries.len());
        for mut account in entries {
            account.username = account.username.trim().to_string();
            if account.username == "__admin__" {
                return Err("__admin__ is reserved for the extension workspace".to_owned());
            }
            if account.username.is_empty() || account.password.is_empty() {
                return Err("each OCHI_USERS account needs username and password".to_owned());
            }
            if !seen.insert(account.username.clone()) {
                return Err(format!("duplicate username {:?}", account.username));
            }
            let trimmed_display = account.display_name.trim().to_owned();
            if trimmed_display.is_empty() {
                account.display_name.clone_from(&account.username);
            } else {
                account.display_name = trimmed_display;
            }
            if account.role.trim().is_empty() {
                "user".clone_into(&mut account.role);
            } else {
                account.role = account.role.trim().to_ascii_lowercase();
            }
            if account.role != "user" && account.role != "admin" {
                return Err("account role must be user or admin".to_owned());
            }
            out.push(account);
        }
        Ok(out)
    }

    pub fn parsed_role(&self) -> UserRole {
        if self.role == "admin" {
            UserRole::Admin
        } else {
            UserRole::User
        }
    }
}

/// Optional initial provider bootstrap from `MODEL_BASE_URL` / `MODEL_API_KEY` / `MODEL_NAME`.
#[derive(Clone, Default)]
pub struct ModelBootstrap {
    pub base_url: String,
    pub api_key: String,
    pub model_name: String,
}

impl std::fmt::Debug for ModelBootstrap {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ModelBootstrap")
            .field("base_url", &self.base_url)
            .field(
                "api_key",
                &if self.api_key.is_empty() {
                    ""
                } else {
                    "<redacted>"
                },
            )
            .field("model_name", &self.model_name)
            .finish()
    }
}

/// Server runtime configuration loaded from process environment variables.
#[derive(Clone)]
pub struct ServerConfig {
    pub addr: String,
    pub database_url: String,
    pub db_max_connections: u32,
    pub users: Vec<BootstrapAccount>,
    pub secure_cookies: bool,
    pub runner_mode: RunnerMode,
    pub model_bootstrap: ModelBootstrap,
    pub workspace_enabled: bool,
    pub workspace_config: WorkspaceConfig,
    pub artifacts_root: PathBuf,
    pub update_manifest_url: String,
    pub max_file_bytes: u64,
    pub drain_timeout: Duration,
    pub forced_shutdown_timeout: Duration,
}

impl std::fmt::Debug for ServerConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ServerConfig")
            .field("addr", &self.addr)
            .field("database_url", &redact_database_url(&self.database_url))
            .field("db_max_connections", &self.db_max_connections)
            .field("users", &self.users)
            .field("secure_cookies", &self.secure_cookies)
            .field("runner_mode", &self.runner_mode)
            .field("model_bootstrap", &self.model_bootstrap)
            .field("workspace_enabled", &self.workspace_enabled)
            .field("workspace_config", &self.workspace_config)
            .field("artifacts_root", &self.artifacts_root)
            .field("update_manifest_url", &self.update_manifest_url)
            .field("max_file_bytes", &self.max_file_bytes)
            .field("drain_timeout", &self.drain_timeout)
            .field("forced_shutdown_timeout", &self.forced_shutdown_timeout)
            .finish()
    }
}

fn redact_database_url(raw: &str) -> String {
    if raw.is_empty() {
        return String::new();
    }
    let Ok(mut parsed) = url::Url::parse(raw) else {
        return "<redacted>".to_owned();
    };
    let has_creds = !parsed.username().is_empty() || parsed.password().is_some();
    if has_creds {
        let _ = parsed.set_username("<redacted>");
        let _ = parsed.set_password(Some("<redacted>"));
    }
    if parsed.query().is_some() {
        let scrubbed: Vec<(String, String)> = parsed
            .query_pairs()
            .map(|(k, v)| {
                if k.eq_ignore_ascii_case("password") || k.eq_ignore_ascii_case("passfile") {
                    (k.into_owned(), "<redacted>".to_owned())
                } else {
                    (k.into_owned(), v.into_owned())
                }
            })
            .collect();
        parsed.query_pairs_mut().clear().extend_pairs(scrubbed);
    }
    parsed.to_string()
}

impl ServerConfig {
    /// Loads and validates server configuration from environment variables.
    pub fn from_env() -> Result<Self, String> {
        let addr = env_or_default("ADDR", "0.0.0.0:8080");
        let addr = if addr.starts_with(':') {
            format!("0.0.0.0{addr}")
        } else {
            addr
        };

        let database_url = env::var("DATABASE_URL")
            .ok()
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty())
            .ok_or_else(|| "DATABASE_URL is required".to_owned())?;

        let db_max_connections = env::var("DB_MAX_CONNECTIONS")
            .ok()
            .and_then(|s| s.trim().parse::<u32>().ok())
            .unwrap_or(20)
            .clamp(2, 200);

        let users_raw = env::var("OCHI_USERS").unwrap_or_default();
        let users = BootstrapAccount::parse_json(&users_raw)?;

        let secure_cookies = env_bool("SECURE_COOKIES");
        let runner_mode = RunnerMode::from_env();

        let model_bootstrap = ModelBootstrap {
            base_url: env::var("MODEL_BASE_URL").unwrap_or_default(),
            api_key: env::var("MODEL_API_KEY").unwrap_or_default(),
            model_name: env::var("MODEL_NAME").unwrap_or_default(),
        };

        let workspace_enabled = env_bool("WORKSPACE_ENABLED");
        let max_file_bytes = max_file_bytes_from_env();
        let mut workspace_config = WorkspaceConfig {
            max_file_bytes,
            ..WorkspaceConfig::default()
        };
        if let Some(socket) =
            non_empty_env("DOCKER_SOCKET").or_else(|| non_empty_env("WORKSPACE_DOCKER_SOCKET"))
        {
            workspace_config.socket = socket;
        }
        if let Some(image) = non_empty_env("WORKSPACE_IMAGE") {
            workspace_config.image = image;
        }
        if let Some(network) = non_empty_env("WORKSPACE_NETWORK") {
            workspace_config.network = network;
        }
        if let Some(compute_network) =
            non_empty_env("COMPUTE_NETWORK").or_else(|| non_empty_env("WORKSPACE_COMPUTE_NETWORK"))
        {
            workspace_config.compute_network = compute_network;
        }

        let artifacts_root = PathBuf::from(env_or_default("ARTIFACTS_ROOT", "./work/artifacts"));
        let update_manifest_url = env::var("OCHI_UPDATE_URL").unwrap_or_default();

        Ok(Self {
            addr,
            database_url,
            db_max_connections,
            users,
            secure_cookies,
            runner_mode,
            model_bootstrap,
            workspace_enabled,
            workspace_config,
            artifacts_root,
            update_manifest_url,
            max_file_bytes,
            drain_timeout: Duration::from_mins(10),
            forced_shutdown_timeout: Duration::from_secs(30),
        })
    }
}

fn env_or_default(key: &str, default: &str) -> String {
    non_empty_env(key).unwrap_or_else(|| default.to_owned())
}

fn non_empty_env(key: &str) -> Option<String> {
    env::var(key)
        .ok()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
}

fn env_bool(key: &str) -> bool {
    env::var(key).is_ok_and(|v| v.trim().eq_ignore_ascii_case("true") || v.trim() == "1")
}
