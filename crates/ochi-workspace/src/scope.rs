//! Explicit execution scope, extension policy, and dispatch guard contracts.

use std::fmt;
use std::sync::Arc;

use async_trait::async_trait;
use ochi_protocol::ids::{ProjectId, RunId, ThreadId};
use ochi_protocol::tools::ExecutionEnvironment;
use serde::{Deserialize, Serialize, Serializer};
use tokio_util::sync::CancellationToken;

use crate::config::compute_container_name;
use crate::error::{WorkspaceError, WorkspaceResult};

#[allow(clippy::trivially_copy_pass_by_ref)]
const fn is_false(value: &bool) -> bool {
    !*value
}

/// Explicit ownership and working-directory scope forwarded to the workspace bridge via `X-Run-Scope`.
///
/// Scope is never inferred from ambient state or model arguments.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct RunScope {
    /// Container owner key: an account ID, or [`crate::ADMIN_USER_ID`].
    pub user_id: String,
    /// The conversation. The bridge expects the key, empty when unscoped.
    #[serde(serialize_with = "id_or_empty")]
    pub session_id: Option<ThreadId>,
    #[serde(serialize_with = "id_or_empty")]
    pub run_id: Option<RunId>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub project_id: Option<ProjectId>,
    pub workspace_id: String,
    pub cwd: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub project_instructions: String,
    #[serde(skip_serializing_if = "is_false")]
    pub compute_only: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub execution_environment: Option<ExecutionEnvironment>,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub operation_id: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub occurrence: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub origin: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub origin_id: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub origin_name: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub sender_id: String,
    #[serde(skip_serializing_if = "is_false")]
    pub background: bool,
    /// Set when executing on behalf of a named Bot (has only its dedicated `desktop` Computer).
    #[serde(skip)]
    pub bot: bool,
    /// Current model turn round identifier (used to construct stable occurrence receipts).
    #[serde(skip)]
    pub round_id: String,
    /// Monotonic run claim attempt fencing token.
    #[serde(skip)]
    pub attempt: i64,
}

impl RunScope {
    /// Returns the persistent Computer identity (`workspace_id` when set, otherwise `user_id`).
    pub fn computer_id(&self) -> &str {
        if self.workspace_id.is_empty() {
            &self.user_id
        } else {
            &self.workspace_id
        }
    }

    /// Computes the container/gate coordination key for a request targeting `target_user_id`.
    ///
    /// When `target_user_id` matches `self.user_id` and `compute_only` is true, routes to the
    /// session's isolated compute container; when targeting `ADMIN_USER_ID` or another user key
    /// explicitly (e.g. plugin control), uses `target_user_id` directly.
    pub fn workspace_key(&self, target_user_id: &str) -> String {
        if self.user_id != target_user_id {
            return target_user_id.to_owned();
        }
        match self.session_id {
            Some(session) if self.compute_only => compute_container_name(&self.user_id, session),
            _ => self.computer_id().to_owned(),
        }
    }
}

#[allow(clippy::ref_option)] // signature required by `serialize_with`
fn id_or_empty<T: fmt::Display, S: Serializer>(
    id: &Option<T>,
    serializer: S,
) -> Result<S::Ok, S::Error> {
    match id {
        Some(id) => serializer.collect_str(id),
        None => serializer.serialize_str(""),
    }
}

/// Per-request Skills and MCP allowlist resolved by the server from administrator policy
/// and per-user preferences. Empty lists always encode as `[]` rather than `null`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ExtensionAccess {
    #[serde(default)]
    pub skills: Vec<String>,
    #[serde(default)]
    pub mcp: Vec<String>,
}

impl ExtensionAccess {
    /// Returns `true` if `skill_id` is authorized in this access policy.
    pub fn allows_skill(&self, skill_id: &str) -> bool {
        self.skills.iter().any(|id| id == skill_id)
    }

    /// Returns `true` if `mcp_id` is authorized in this access policy.
    pub fn allows_mcp(&self, mcp_id: &str) -> bool {
        self.mcp.iter().any(|id| id == mcp_id)
    }

    /// Validates all component IDs against `[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}` and max count `512`.
    pub fn validate(&self) -> WorkspaceResult<()> {
        for (kind, items) in [("skills", &self.skills), ("mcp", &self.mcp)] {
            if items.len() > 512 {
                return Err(WorkspaceError::InvalidInput(format!(
                    "extension allowlist {kind} exceeds 512 entries"
                )));
            }
            for item in items {
                if !is_valid_extension_id(item) {
                    return Err(WorkspaceError::InvalidInput(format!(
                        "invalid extension component id in {kind}"
                    )));
                }
            }
        }
        Ok(())
    }
}

fn is_valid_extension_id(value: &str) -> bool {
    let mut bytes = value.bytes();
    let Some(first) = bytes.next() else {
        return false;
    };
    if !first.is_ascii_alphanumeric() || value.len() > 64 {
        return false;
    }
    bytes.all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// Callback invoked right before an external/bridge tool call crosses the network transport boundary.
///
/// Allows callers (e.g. `ochi-store` `run_effects`) to durably commit dispatch tracking after local
/// schema validation, permission checks, and container readiness succeed, while failing closed before
/// transport starts if persistence fails.
#[async_trait]
pub trait DispatchGuard: Send + Sync + fmt::Debug {
    async fn mark_dispatched(&self) -> WorkspaceResult<()>;
}

/// Explicit per-call context passed into workspace tool dispatch.
#[derive(Clone, Default)]
pub struct ToolCallContext {
    pub scope: RunScope,
    pub extension_access: Option<ExtensionAccess>,
    pub dispatch_guard: Option<Arc<dyn DispatchGuard>>,
    pub cancel: Option<CancellationToken>,
}

impl fmt::Debug for ToolCallContext {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ToolCallContext")
            .field("scope", &self.scope)
            .field("extension_access", &self.extension_access)
            .field("has_dispatch_guard", &self.dispatch_guard.is_some())
            .field("has_cancel", &self.cancel.is_some())
            .finish()
    }
}

/// Result returned by a workspace tool invocation.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ToolResult {
    pub output: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub screenshot: Option<String>,
    /// Marks a successful resource admission response where the underlying action did not run;
    /// callers must re-evaluate remaining calls from the same model turn against fresh state.
    #[serde(default, skip_serializing_if = "is_false")]
    pub replan: bool,
    #[serde(default, skip_serializing_if = "is_false")]
    pub not_executed: bool,
}

/// Returns `true` when `name` is one of the six dual-target computation tools
/// (`exec`, `job`, `files_list`, `files_read`, `files_write`, `web_fetch`).
pub fn is_ordinary_computation_tool(name: &str) -> bool {
    matches!(
        name,
        "exec" | "job" | "files_list" | "files_read" | "files_write" | "web_fetch"
    )
}

#[derive(Deserialize)]
struct EnvArg {
    #[serde(default)]
    environment: Option<String>,
}

/// Resolves and validates the target [`ExecutionEnvironment`] for a tool invocation,
/// preventing silent drift between `compute`, `desktop`, prepared scope, and Bot constraints.
pub fn resolve_execution_scope(
    mut scope: RunScope,
    tool_name: &str,
    raw_args: &[u8],
) -> WorkspaceResult<RunScope> {
    if !is_ordinary_computation_tool(tool_name) {
        return Ok(scope);
    }

    let input: EnvArg = serde_json::from_slice(raw_args)
        .map_err(|err| WorkspaceError::not_executed(WorkspaceError::Json(err)))?;

    if scope.session_id.is_none() {
        return Err(WorkspaceError::not_executed_msg(
            "execution requires a conversation scope",
        ));
    }

    let raw_env = input.environment.as_deref().unwrap_or("");
    let env = match raw_env {
        "" => {
            if scope.bot {
                ExecutionEnvironment::Desktop
            } else {
                ExecutionEnvironment::Compute
            }
        }
        "compute" => ExecutionEnvironment::Compute,
        "desktop" => ExecutionEnvironment::Desktop,
        _ => {
            return Err(WorkspaceError::not_executed_msg(
                "execution environment must be compute or desktop",
            ));
        }
    };

    if scope.bot && env != ExecutionEnvironment::Desktop {
        return Err(WorkspaceError::not_executed_msg(
            r#"this Bot uses its dedicated Computer (environment=desktop) and has no separate compute environment; omit environment or pass environment="desktop""#,
        ));
    }

    if let Some(prepared) = scope.execution_environment
        && prepared != env
    {
        return Err(WorkspaceError::not_executed_msg(
            "execution environment does not match the prepared scope",
        ));
    }

    if env == ExecutionEnvironment::Desktop && scope.compute_only {
        return Err(WorkspaceError::not_executed(
            WorkspaceError::PermissionDenied(
                "desktop execution requires computer permission".to_owned(),
            ),
        ));
    }

    scope.execution_environment = Some(env);
    scope.compute_only = env == ExecutionEnvironment::Compute;
    Ok(scope)
}
