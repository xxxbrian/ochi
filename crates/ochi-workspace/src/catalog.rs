//! Embedded intrinsic tool catalog (`workspace/tools.json`), compute/bot tool views,
//! run-scoped MCP tool discovery cache, and non-provisioning metadata queries.

use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::time::{Duration, Instant};

use ochi_protocol::tools::{ToolExecutionPolicy, ToolMetadata, ToolResource};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use tracing::warn;

use crate::config::ADMIN_USER_ID;
use crate::error::{WorkspaceError, WorkspaceResult};
use crate::schema::SchemaRegistry;
use crate::scope::{ExtensionAccess, RunScope, is_ordinary_computation_tool};

/// Raw canonical bytes of `workspace/tools.json` baked into the binary.
pub const TOOLS_JSON: &[u8] = include_bytes!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../workspace/tools.json"
));

const MAX_DISCOVERED_TOOLS: usize = 16;
const MAX_RUN_CATALOGS: usize = 128;
const MAX_DISCOVERY_BYTES: usize = 64 * 1024;
const MAX_DISCOVERY_PER_CALL: usize = 6;
const DISCOVERY_TTL: Duration = Duration::from_hours(6);
const CATALOG_PROBE_TIMEOUT: Duration = Duration::from_millis(1500);
const MAX_SKILLS_INDEX_BYTES: usize = 8 * 1024;
const MAX_TOOLS_CATALOG_BYTES: usize = 512 * 1024;

/// Tool definition advertised to model providers.
///
/// Scheduler safety (`execution`) is intentionally excluded from JSON wire serialization so
/// model payloads never expose it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ToolDefinition {
    pub name: String,
    pub description: String,
    pub parameters: Value,
    #[serde(skip)]
    pub execution: Option<ToolExecutionPolicy>,
}

impl ToolDefinition {
    /// Converts this definition into [`ToolMetadata`] when trusted execution policy is present.
    pub fn to_metadata(&self) -> Option<ToolMetadata> {
        self.execution.as_ref().map(|policy| ToolMetadata {
            name: self.name.clone(),
            description: self.description.clone(),
            parameters: self.parameters.clone(),
            execution: policy.clone(),
        })
    }
}

#[derive(Deserialize)]
struct WireToolDefinition {
    name: String,
    #[serde(default)]
    description: String,
    #[serde(default)]
    parameters: Value,
    #[serde(default)]
    execution: Option<ToolExecutionPolicy>,
}

/// Summary entry in `GET /skills/index`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SkillSummary {
    pub id: String,
    pub name: String,
    pub description: String,
}

/// Bounded skills catalog index returned by `GET /skills/index`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SkillsIndex {
    pub skills: Vec<SkillSummary>,
    pub total: usize,
    pub truncated: bool,
}

#[derive(Deserialize)]
struct WireSkillsIndex {
    skills: Option<Vec<SkillSummary>>,
    total: Option<usize>,
    truncated: Option<bool>,
}

#[derive(Debug, Clone)]
struct RunCatalogEntry {
    definitions: Vec<ToolDefinition>,
    updated: Instant,
}

/// Run-scoped bounded cache of discovered MCP extension tool definitions.
#[derive(Debug, Default)]
pub(crate) struct CatalogCache {
    discoveries: Mutex<HashMap<String, RunCatalogEntry>>,
}

impl CatalogCache {
    pub(crate) fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    fn key(scope: Option<&RunScope>, user_id: &str) -> Option<String> {
        let scope = scope?;
        if scope.user_id != user_id || scope.compute_only {
            return None;
        }
        scope.run_id.map(|run_id| format!("{user_id}\0{run_id}"))
    }

    pub(crate) fn discovered(
        &self,
        scope: Option<&RunScope>,
        user_id: &str,
    ) -> Vec<ToolDefinition> {
        let Some(key) = Self::key(scope, user_id) else {
            return Vec::new();
        };
        let mut map = self.discoveries.lock();
        if let Some(entry) = map.get_mut(&key) {
            entry.updated = Instant::now();
            return entry.definitions.clone();
        }
        Vec::new()
    }

    pub(crate) fn record_discovery(
        &self,
        scope: Option<&RunScope>,
        user_id: &str,
        raw_result: &[u8],
        schemas: &SchemaRegistry,
    ) -> WorkspaceResult<Value> {
        let Some(key) = Self::key(scope, user_id) else {
            return Err(WorkspaceError::InvalidInput(
                "extension discovery requires a scoped computer run".to_owned(),
            ));
        };
        if raw_result.len() > MAX_DISCOVERY_BYTES + 8 * 1024 {
            return Err(WorkspaceError::PayloadTooLarge {
                limit: (MAX_DISCOVERY_BYTES + 8 * 1024) as u64,
            });
        }

        let mut payload: Map<String, Value> = serde_json::from_slice(raw_result)?;
        let tools_val = payload.get("tools").ok_or_else(|| {
            WorkspaceError::InvalidResponse("missing tools in discovery response".to_owned())
        })?;
        let tools_bytes = serde_json::to_vec(tools_val)?;
        let definitions = decode_extension_definitions(&tools_bytes, schemas)?;

        if definitions.len() > MAX_DISCOVERY_PER_CALL {
            return Err(WorkspaceError::InvalidResponse(
                "extension discovery returned more than 6 tools".to_owned(),
            ));
        }
        for def in &definitions {
            if !def.name.starts_with("mcp_") {
                return Err(WorkspaceError::InvalidResponse(
                    "discovery returned a non-extension tool".to_owned(),
                ));
            }
        }

        let now = Instant::now();
        let (active_len, evicted) = {
            let mut map = self.discoveries.lock();
            map.retain(|_, entry| now.saturating_duration_since(entry.updated) <= DISCOVERY_TTL);

            if !map.contains_key(&key)
                && map.len() >= MAX_RUN_CATALOGS
                && let Some(oldest_key) = map
                    .iter()
                    .min_by_key(|(_, entry)| entry.updated)
                    .map(|(k, _)| k.clone())
            {
                map.remove(&oldest_key);
            }

            let entry = map.entry(key).or_insert_with(|| RunCatalogEntry {
                definitions: Vec::new(),
                updated: now,
            });

            let requested: HashSet<&str> = definitions.iter().map(|d| d.name.as_str()).collect();
            let mut active: Vec<ToolDefinition> = entry
                .definitions
                .iter()
                .filter(|prev| !requested.contains(prev.name.as_str()))
                .cloned()
                .collect();
            active.extend(definitions);

            let mut evicted = Vec::new();
            while active.len() > MAX_DISCOVERED_TOOLS {
                let removed = active.remove(0);
                evicted.push(removed.name);
            }
            let active_len = active.len();
            entry.definitions = active;
            entry.updated = now;
            (active_len, evicted)
        };

        payload.insert("active_tool_count".to_owned(), Value::from(active_len));
        payload.insert("active_limit".to_owned(), Value::from(MAX_DISCOVERED_TOOLS));
        payload.insert("evicted".to_owned(), serde_json::to_value(evicted)?);
        Ok(Value::Object(payload))
    }

    pub(crate) fn forget_user(&self, user_id: &str) {
        let prefix = format!("{user_id}\0");
        self.discoveries
            .lock()
            .retain(|k, _| !k.starts_with(&prefix));
    }

    #[cfg(test)]
    pub(crate) fn run_count(&self) -> usize {
        self.discoveries.lock().len()
    }
}

impl From<WireToolDefinition> for ToolDefinition {
    fn from(wire: WireToolDefinition) -> Self {
        Self {
            name: wire.name,
            description: wire.description,
            parameters: wire.parameters,
            execution: wire.execution,
        }
    }
}

/// Decodes bridge-reported MCP tool definitions, compiling each schema and discarding any
/// `execution` safety policy the extension claims for itself.
fn decode_extension_definitions(
    raw: &[u8],
    schemas: &SchemaRegistry,
) -> WorkspaceResult<Vec<ToolDefinition>> {
    serde_json::from_slice::<Vec<WireToolDefinition>>(raw)?
        .into_iter()
        .map(|item| {
            if item.name.is_empty() || item.name.len() > 64 {
                return Err(WorkspaceError::InvalidInput("invalid tool name".to_owned()));
            }
            schemas
                .compile(&item.parameters)
                .map_err(|err| err.with_tool(&item.name))?;
            Ok(ToolDefinition {
                execution: None,
                ..item.into()
            })
        })
        .collect()
}

/// Loads all embedded intrinsic tools from `workspace/tools.json`.
pub fn intrinsic_definitions() -> WorkspaceResult<Vec<ToolDefinition>> {
    let wire: Vec<WireToolDefinition> = serde_json::from_slice(TOOLS_JSON)?;
    Ok(wire.into_iter().map(ToolDefinition::from).collect())
}

/// Looks up declared resource claims (`desktop`, `project`) for an intrinsic tool.
pub fn tool_resources(tool_name: &str) -> Vec<ToolResource> {
    let Ok(defs) = intrinsic_definitions() else {
        return Vec::new();
    };
    defs.into_iter()
        .find(|def| def.name == tool_name)
        .and_then(|def| def.execution)
        .map_or_else(Vec::new, |exec| exec.resources)
}

/// Filters and adapts intrinsic definitions for isolated per-session `compute` containers.
pub fn compute_definitions(definitions: &[ToolDefinition]) -> Vec<ToolDefinition> {
    let mut items = Vec::new();
    for def in definitions {
        if !is_ordinary_computation_tool(&def.name) {
            continue;
        }
        let mut copy = def.clone();
        if copy.name == "exec" {
            "Run shell, Python or Node in this conversation's isolated computation container. Install dependencies with pip/npm, fetch public URLs, analyze uploaded data and generate working files. Files are not automatically published; use publish_file separately only for requested final files. It has no persistent computer, Project files, login profiles, desktop or MCP access. The conversation's scratch files and dependencies survive subsequent turns.".clone_into(&mut copy.description);
        }
        items.push(copy);
    }
    items
}

fn bot_tool_description(name: &str) -> Option<&'static str> {
    match name {
        "exec" => Some(
            "Start an owned shell/Python/Node task on this Bot's dedicated persistent Computer (environment=desktop). Returns completed output or a running job_id after a short wait; use job with the returned log offsets to follow or cancel it. Task jobs end when the run finishes terminally, and background child processes are cleaned up. Choose kind=service explicitly for a foreground server that should survive successful run completion (finite deadline still applies). Working files are not published automatically.",
        ),
        "job" => Some(
            "Observe, wait briefly for, or cancel a previously started job on this Bot's dedicated persistent Computer. Jobs remain addressable in later turns. Send returned stdout_offset/stderr_offset to read only new log bytes. This tool never starts a process.",
        ),
        "files_list" => Some(
            "List files on this Bot's dedicated persistent Computer, including MIME type, sizes and modification times. Relative paths use the working directory.",
        ),
        "files_read" => Some(
            "Read a bounded preview of UTF-8 text, images, textual PDFs or basic Office document text on this Bot's dedicated persistent Computer. Text defaults to 24,000 characters and is capped at 64,000 characters; plain text samples at most 256 KiB. Images return a preview up to 1280 pixels and 8 MiB. For larger documents, precise tables/layout or scientific analysis use Python via exec. Relative paths use the working directory; use explicit absolute paths for staged uploads or read_artifact outputs.",
        ),
        "files_write" => Some(
            "Write UTF-8 text or source code on this Bot's dedicated persistent Computer, creating parent directories. Paths can be relative or absolute inside the working directory. Use exec for binary/generated outputs. Writing a file does not publish it; use publish_file separately only for requested final files.",
        ),
        "web_fetch" => Some(
            "Fetch a public HTTP(S) URL without a browser, streaming the complete response to a file on this Bot's dedicated persistent Computer subject to the configured single-file transfer limit. Returns the saved file and a bounded HTML/plain text/JSON preview: at most 256 KiB of source is sampled, with 24,000 characters by default and a maximum of 64,000, plus bounded links. Include path to choose the saved file location. For search use web_search when available; for signed-in or interactive pages use browser tools.",
        ),
        _ => None,
    }
}

/// Adapts intrinsic definitions for a named Bot's dedicated persistent Computer (`environment=desktop` only).
pub fn bot_definitions(definitions: &[ToolDefinition]) -> Vec<ToolDefinition> {
    definitions
        .iter()
        .map(|def| {
            if !is_ordinary_computation_tool(&def.name) {
                return def.clone();
            }
            let mut copy = def.clone();
            if let Some(desc) = bot_tool_description(&copy.name) {
                copy.description = desc.to_owned();
            }
            if let Some(props) = copy
                .parameters
                .as_object_mut()
                .and_then(|obj| obj.get_mut("properties"))
                .and_then(Value::as_object_mut)
                && props.contains_key("environment")
            {
                props.insert(
                    "environment".to_owned(),
                    serde_json::json!({
                        "type": "string",
                        "enum": ["desktop"],
                        "default": "desktop",
                        "description": "Execution and filesystem environment on this Bot's dedicated persistent Computer (desktop)."
                    }),
                );
            }
            copy
        })
        .collect()
}

/// Reads catalog metadata (`/skills/index`, `/tools`) ONLY from already-running bridges.
///
/// Never provisions, creates, or starts a Docker container.
pub(crate) async fn read_running_catalog<F>(
    client: &reqwest::Client,
    resolve_address: F,
    user_id: &str,
    scope: Option<&RunScope>,
    access: Option<&ExtensionAccess>,
    path: &str,
    max_bytes: usize,
) -> WorkspaceResult<Vec<u8>>
where
    F: Fn(&str) -> String,
{
    let mut candidate_ids = vec![user_id];
    if user_id != ADMIN_USER_ID {
        candidate_ids.push(ADMIN_USER_ID);
    }

    let mut last_err = None;
    for id in candidate_ids {
        let base = resolve_address(id);
        let url = format!("{}{path}", base.trim_end_matches('/'));
        let mut req = client.get(&url).timeout(CATALOG_PROBE_TIMEOUT);
        if let Some(s) = scope {
            req = req.header("X-Run-Scope", serde_json::to_string(s)?);
        }
        if let Some(ext) = access {
            req = req.header("X-Ochi-Extensions", serde_json::to_string(ext)?);
        }

        match req.send().await {
            Ok(resp) => {
                if resp.status() != reqwest::StatusCode::OK {
                    last_err = Some(WorkspaceError::BridgeHttp {
                        status: resp.status().as_u16(),
                        message: format!("metadata HTTP {}", resp.status().as_u16()),
                    });
                    continue;
                }
                if let Some(len) = resp.content_length()
                    && len > max_bytes as u64
                {
                    last_err = Some(WorkspaceError::PayloadTooLarge {
                        limit: max_bytes as u64,
                    });
                    continue;
                }
                match read_bounded_bytes(resp, max_bytes).await {
                    Ok(bytes) => return Ok(bytes),
                    Err(err) => {
                        last_err = Some(err);
                    }
                }
            }
            Err(err) => {
                last_err = Some(WorkspaceError::Http(err));
            }
        }
    }

    Err(last_err.unwrap_or_else(|| {
        WorkspaceError::InvalidResponse("extension metadata unavailable".to_owned())
    }))
}

pub(crate) async fn read_bounded_bytes(
    mut resp: reqwest::Response,
    max_bytes: usize,
) -> WorkspaceResult<Vec<u8>> {
    let mut buf = Vec::new();
    while let Some(chunk) = resp.chunk().await? {
        if buf.len().saturating_add(chunk.len()) > max_bytes {
            return Err(WorkspaceError::PayloadTooLarge {
                limit: max_bytes as u64,
            });
        }
        buf.extend_from_slice(&chunk);
    }
    Ok(buf)
}

/// Validates and decodes the Skills index payload returned by `GET /skills/index`.
pub(crate) fn parse_skills_index(raw: &[u8]) -> WorkspaceResult<SkillsIndex> {
    let wire: WireSkillsIndex = serde_json::from_slice(raw)?;
    let Some(skills) = wire.skills else {
        return Err(WorkspaceError::InvalidResponse(
            "invalid skills metadata index".to_owned(),
        ));
    };
    let Some(total) = wire.total else {
        return Err(WorkspaceError::InvalidResponse(
            "invalid skills metadata index".to_owned(),
        ));
    };
    if skills.len() > 32 || total < skills.len() {
        return Err(WorkspaceError::InvalidResponse(
            "invalid skills metadata index".to_owned(),
        ));
    }
    Ok(SkillsIndex {
        skills,
        total,
        truncated: wire.truncated.unwrap_or(false),
    })
}

pub(crate) async fn fetch_skills_index<F>(
    client: &reqwest::Client,
    resolve_address: F,
    user_id: &str,
    scope: Option<&RunScope>,
    access: Option<&ExtensionAccess>,
) -> WorkspaceResult<SkillsIndex>
where
    F: Fn(&str) -> String,
{
    if scope.is_some_and(|s| s.compute_only) {
        return Err(WorkspaceError::PermissionDenied(
            "skills require computer permission".to_owned(),
        ));
    }
    let raw = read_running_catalog(
        client,
        resolve_address,
        user_id,
        scope,
        access,
        "/skills/index",
        MAX_SKILLS_INDEX_BYTES,
    )
    .await?;
    parse_skills_index(&raw)
}

pub(crate) async fn fetch_live_extension_definitions<F>(
    client: &reqwest::Client,
    cache: &CatalogCache,
    schemas: &SchemaRegistry,
    resolve_address: F,
    user_id: &str,
    scope: Option<&RunScope>,
    access: Option<&ExtensionAccess>,
) -> Vec<ToolDefinition>
where
    F: Fn(&str) -> String,
{
    let known = cache.discovered(scope, user_id);
    if known.is_empty() {
        return Vec::new();
    }
    let mut names: Vec<String> = known.iter().map(|d| d.name.clone()).collect();
    let allowed: HashSet<String> = names.iter().cloned().collect();
    names.sort();

    let path = {
        let mut query = url::form_urlencoded::Serializer::new(String::new());
        query.append_pair("names", &names.join(","));
        format!("/tools?{}", query.finish())
    };

    // Metadata that cannot be read or decoded cannot prove the extension is still enabled:
    // fail closed for cached extension tools while keeping computation tools available.
    let current = read_running_catalog(
        client,
        resolve_address,
        user_id,
        scope,
        access,
        &path,
        MAX_TOOLS_CATALOG_BYTES,
    )
    .await
    .and_then(|raw| decode_extension_definitions(&raw, schemas));
    let current = match current {
        Ok(current) => current,
        Err(error) => {
            warn!(%error, "withholding discovered extension tools");
            return Vec::new();
        }
    };

    let mut live: HashMap<String, ToolDefinition> = HashMap::with_capacity(current.len());
    for def in current {
        if allowed.contains(&def.name) {
            live.insert(def.name.clone(), def);
        }
    }

    known
        .into_iter()
        .filter_map(|def| live.remove(&def.name))
        .collect()
}

#[cfg(test)]
mod tests {
    use ochi_protocol::ids::RunId;

    use super::*;

    #[test]
    fn catalog_cache_bounds_active_runs_and_forgets_users() -> WorkspaceResult<()> {
        let cache = CatalogCache::new();
        let registry = SchemaRegistry::new();
        let raw_tool = serde_json::json!({
            "tools": [{
                "name": "mcp__srv__ping",
                "description": "ping",
                "parameters": {"type": "object"}
            }]
        });
        let raw_bytes = serde_json::to_vec(&raw_tool)?;

        for i in 0..140 {
            let scope = RunScope {
                user_id: format!("u{}", i % 2),
                run_id: Some(RunId::new_v7()),
                ..Default::default()
            };
            let _ = cache.record_discovery(Some(&scope), &scope.user_id, &raw_bytes, &registry)?;
        }

        assert_eq!(cache.run_count(), MAX_RUN_CATALOGS);
        cache.forget_user("u0");
        assert!(cache.run_count() < MAX_RUN_CATALOGS);
        Ok(())
    }
}
