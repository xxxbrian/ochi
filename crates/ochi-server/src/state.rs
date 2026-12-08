//! Shared application state passed to every Axum handler.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use ochi_engine::OchiEngine;
use ochi_engine::artifacts::{self, ArtifactError};
use ochi_protocol::ids::UserId;
use ochi_store::Store;
use ochi_workspace::WorkspaceManager;
use tokio::io::AsyncRead;

use crate::selfupdate::SelfUpdateManager;

/// Shared, cheaply cloneable application state for Axum routes.
#[derive(Debug, Clone)]
pub struct AppState {
    pub engine: OchiEngine,
    pub store: Store,
    pub artifacts: ArtifactDiskStore,
    pub updater: Arc<SelfUpdateManager>,
    pub secure_cookies: bool,
    pub max_file_bytes: u64,
}

impl AppState {
    /// Returns the configured [`WorkspaceManager`], if Docker workspaces are enabled.
    pub fn workspace(&self) -> Option<&WorkspaceManager> {
        self.engine.workspace()
    }
}

/// The engine's artifact files under `ARTIFACTS_ROOT`, with the server's upload limit.
#[derive(Debug, Clone)]
pub struct ArtifactDiskStore {
    root: PathBuf,
    max_file_bytes: u64,
}

impl ArtifactDiskStore {
    /// Creates a new disk store under `root` enforcing `max_file_bytes`.
    pub fn new(root: PathBuf, max_file_bytes: u64) -> Self {
        Self {
            root,
            max_file_bytes,
        }
    }

    /// Returns the configured root directory.
    pub fn root(&self) -> &Path {
        &self.root
    }

    /// Streams `reader` into the user's immutable file for the absolute `logical_path`,
    /// returning `(storage_key, size_bytes)`.
    pub async fn store_stream<R>(
        &self,
        user_id: UserId,
        logical_path: &str,
        reader: R,
    ) -> Result<(String, u64), ArtifactError>
    where
        R: AsyncRead + Unpin,
    {
        let key = artifacts::storage_key(user_id, logical_path)?;
        let size =
            artifacts::write_immutable(&self.root, &key, reader, self.max_file_bytes).await?;
        Ok((key, size))
    }

    /// Opens a stored artifact by its `storage_key`.
    pub async fn open(&self, storage_key: &str) -> Result<(tokio::fs::File, u64), ArtifactError> {
        artifacts::open(&self.root, storage_key).await
    }

    /// Removes a stored artifact file. Best-effort cleanup: a leftover file is only
    /// reachable through a database row, so failures are logged.
    pub async fn remove(&self, storage_key: &str) {
        let removed = match artifacts::resolve_key_path(&self.root, storage_key) {
            Ok(path) => tokio::fs::remove_file(path)
                .await
                .map_err(ArtifactError::from),
            Err(err) => Err(err),
        };
        match removed {
            Ok(()) => {}
            Err(ArtifactError::Io(err)) if err.kind() == std::io::ErrorKind::NotFound => {}
            Err(err) => tracing::warn!(error = %err, "failed to remove artifact file"),
        }
    }
}
