//! Workspace contract and tool execution metadata shared by server and clients.
//!
//! Keeps wire compatibility with `workspace/contract.json` and `workspace/tools.json`
//! so the existing Docker workspace runtime works seamlessly with the Rust server.

use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Expected workspace bridge protocol version (matches `workspace/contract.json`).
pub const WORKSPACE_PROTOCOL_VERSION: u32 = 1;

/// Expected workspace bridge contract revision (matches `workspace/contract.json`).
pub const WORKSPACE_CONTRACT_REVISION: u32 = 6;

/// Target execution environment inside a workspace container.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ExecutionEnvironment {
    #[default]
    Compute,
    Desktop,
}

/// Workspace container operating mode (`workspace/contract.json`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WorkspaceMode {
    Control,
    Workspace,
    Compute,
}

/// Resource lock required by a tool invocation.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ToolResource {
    Desktop,
    Project,
}

/// Workspace contract handshake descriptor (`workspace/contract.json`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorkspaceContract {
    pub protocol: u32,
    pub revision: u32,
    pub capabilities: Vec<String>,
    pub modes: Vec<WorkspaceMode>,
}

/// Safety, concurrency, and retry semantics declared for each tool (`workspace/tools.json`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ToolExecutionPolicy {
    pub read_only: bool,
    pub parallel_safe: bool,
    pub retry_safe: bool,
    pub external_send: bool,
    pub irreversible: bool,
    #[serde(default)]
    pub resources: Vec<ToolResource>,
}

impl ToolExecutionPolicy {
    /// Returns `true` when this tool requires non-replayable side-effect tracking (`run_effects`).
    pub const fn requires_mutation_tracking(&self) -> bool {
        !self.read_only && (self.external_send || self.irreversible)
    }

    /// Returns `true` when this tool requires desktop resource arbitration.
    pub fn uses_desktop(&self) -> bool {
        self.resources.contains(&ToolResource::Desktop)
    }
}

/// Definition of a tool exposed to the model or workspace bridge (`workspace/tools.json`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ToolMetadata {
    pub name: String,
    pub description: String,
    pub parameters: Value,
    pub execution: ToolExecutionPolicy,
}
