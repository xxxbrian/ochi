//! Embedded workspace contract (`contract.json`) and strict bridge health verification.

use ochi_protocol::tools::{
    WORKSPACE_CONTRACT_REVISION, WORKSPACE_PROTOCOL_VERSION, WorkspaceContract, WorkspaceMode,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::error::{WorkspaceError, WorkspaceResult};

/// Raw canonical bytes of `server/internal/workspace/contract.json` baked into the binary.
pub const CONTRACT_JSON: &[u8] = include_bytes!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../server/internal/workspace/contract.json"
));

/// Health payload returned by a running workspace bridge at `GET /health`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BridgeHealth {
    pub protocol: u32,
    pub revision: u32,
    pub contract_sha256: String,
    pub capabilities: Vec<String>,
    pub mode: WorkspaceMode,
}

/// Computes the lowercase hex SHA-256 digest of [`CONTRACT_JSON`].
pub fn contract_sha256() -> String {
    hex::encode(Sha256::digest(CONTRACT_JSON))
}

/// Parses and sanity-checks the embedded [`WorkspaceContract`] against [`ochi_protocol::tools`] constants.
pub fn embedded_contract() -> WorkspaceResult<WorkspaceContract> {
    let contract: WorkspaceContract = serde_json::from_slice(CONTRACT_JSON).map_err(|err| {
        WorkspaceError::ContractMismatch(format!("invalid embedded contract.json: {err}"))
    })?;
    if contract.protocol != WORKSPACE_PROTOCOL_VERSION
        || contract.revision != WORKSPACE_CONTRACT_REVISION
    {
        return Err(WorkspaceError::ContractMismatch(format!(
            "embedded contract mismatch: expected protocol {WORKSPACE_PROTOCOL_VERSION} revision {WORKSPACE_CONTRACT_REVISION}, got protocol {} revision {}",
            contract.protocol, contract.revision
        )));
    }
    Ok(contract)
}

/// Verifies a running bridge's `/health` JSON response against the embedded contract and expected [`WorkspaceMode`].
///
/// Rejects missing fields, SHA-256 drift, protocol/revision mismatch, missing capabilities, or
/// wrong execution mode with [`WorkspaceError::ContractMismatch`] so callers can surface an
/// actionable workspace rebuild error immediately without retrying readiness probes.
pub fn check_bridge_contract(
    raw: &[u8],
    expected_mode: WorkspaceMode,
) -> WorkspaceResult<BridgeHealth> {
    let expected = embedded_contract()?;
    let actual: BridgeHealth = serde_json::from_slice(raw).map_err(|err| {
        WorkspaceError::ContractMismatch(format!(
            "workspace bridge returned incompatible /health payload ({err}); rebuild or restart the workspace container"
        ))
    })?;

    let expected_sha = contract_sha256();
    if actual.contract_sha256 != expected_sha {
        return Err(WorkspaceError::ContractMismatch(format!(
            "workspace contract digest mismatch (container={}, server={expected_sha}); rebuild the workspace container",
            actual.contract_sha256
        )));
    }

    if actual.protocol != expected.protocol || actual.revision != expected.revision {
        return Err(WorkspaceError::ContractMismatch(format!(
            "workspace contract version mismatch (container protocol={} revision={}, expected protocol={} revision={}); rebuild the workspace container",
            actual.protocol, actual.revision, expected.protocol, expected.revision
        )));
    }

    if actual.mode != expected_mode || !expected.modes.contains(&expected_mode) {
        return Err(WorkspaceError::ContractMismatch(format!(
            "workspace mode mismatch (container={:?}, expected={expected_mode:?}); recreate the workspace container",
            actual.mode
        )));
    }

    for capability in &expected.capabilities {
        if !actual.capabilities.iter().any(|item| item == capability) {
            return Err(WorkspaceError::ContractMismatch(format!(
                "workspace bridge missing required capability '{capability}'; rebuild the workspace container"
            )));
        }
    }

    Ok(actual)
}
