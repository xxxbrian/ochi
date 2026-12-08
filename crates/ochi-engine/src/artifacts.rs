//! On-disk artifact bytes under `ARTIFACTS_ROOT`: per-user prefixes, safe key
//! resolution and immutable atomic writes. Shared with `ochi-server`.

use std::path::{Component, Path, PathBuf};

use ochi_protocol::i18n::ErrorCode;
use ochi_protocol::ids::UserId;
use sha2::{Digest, Sha256};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt};

use crate::error::EngineError;

/// Failure to access artifact bytes.
#[derive(Debug, thiserror::Error)]
pub enum ArtifactError {
    #[error("invalid artifact path")]
    InvalidPath,
    #[error("file exceeds the configured transfer limit")]
    TooLarge,
    #[error("artifact not found")]
    NotFound,
    #[error("artifact io error: {0}")]
    Io(#[from] std::io::Error),
}

impl From<ArtifactError> for EngineError {
    fn from(err: ArtifactError) -> Self {
        let code = match err {
            ArtifactError::InvalidPath => ErrorCode::BadRequest,
            ArtifactError::TooLarge => ErrorCode::PayloadTooLarge,
            ArtifactError::NotFound => ErrorCode::NotFound,
            ArtifactError::Io(_) => ErrorCode::InternalError,
        };
        Self::domain(code, err.to_string())
    }
}

/// Stable per-user directory prefix.
pub fn user_prefix(user_id: UserId) -> String {
    let digest = Sha256::digest(user_id.to_string().as_bytes());
    hex::encode(&digest[..12])
}

/// The storage key of the absolute `logical_path` (`/data/...`) under `user_id`'s prefix.
pub fn storage_key(user_id: UserId, logical_path: &str) -> Result<String, ArtifactError> {
    let valid = logical_path.strip_prefix("/data/").is_some_and(|rest| {
        !rest.contains(['\\', '\0'])
            && rest
                .split('/')
                .all(|segment| !matches!(segment, "" | "." | ".."))
    });
    if !valid {
        return Err(ArtifactError::InvalidPath);
    }
    Ok(format!("{}{logical_path}", user_prefix(user_id)))
}

/// Resolves a relative `storage_key` beneath `root`, rejecting absolute paths
/// and traversal components.
pub fn resolve_key_path(root: &Path, storage_key: &str) -> Result<PathBuf, ArtifactError> {
    let mut clean = PathBuf::new();
    for component in Path::new(storage_key.trim()).components() {
        match component {
            Component::Normal(part) => clean.push(part),
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(ArtifactError::InvalidPath);
            }
        }
    }
    if clean.as_os_str().is_empty() {
        return Err(ArtifactError::InvalidPath);
    }
    Ok(root.join(clean))
}

/// Streams `reader` into the immutable file at `storage_key` through a sibling
/// temp file, returning the stored size. An existing file is kept as is.
pub async fn write_immutable<R>(
    root: &Path,
    storage_key: &str,
    mut reader: R,
    max_bytes: u64,
) -> Result<u64, ArtifactError>
where
    R: AsyncRead + Unpin,
{
    let dest = resolve_key_path(root, storage_key)?;
    let parent = dest.parent().ok_or(ArtifactError::InvalidPath)?;
    tokio::fs::create_dir_all(parent).await?;
    let temp = parent.join(format!(".artifact-{}", uuid::Uuid::new_v4().simple()));

    let written = async {
        let mut file = tokio::fs::File::create(&temp).await?;
        let mut total = 0_u64;
        let mut buf = vec![0_u8; 64 * 1024];
        loop {
            let read = reader.read(&mut buf).await?;
            if read == 0 {
                break;
            }
            total = total.saturating_add(read as u64);
            if total > max_bytes {
                return Err(ArtifactError::TooLarge);
            }
            file.write_all(&buf[..read]).await?;
        }
        file.flush().await?;
        drop(file);
        match tokio::fs::hard_link(&temp, &dest).await {
            Ok(()) => Ok(total),
            Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => {
                Ok(tokio::fs::metadata(&dest).await?.len())
            }
            Err(err) => Err(err.into()),
        }
    }
    .await;
    // Best-effort: a leftover temp file is never addressable by a storage key.
    let _ = tokio::fs::remove_file(&temp).await;
    written
}

/// Opens the regular file at `path`, returning it with its size.
async fn open_file(path: &Path) -> Result<(tokio::fs::File, u64), ArtifactError> {
    let file = tokio::fs::File::open(path).await.map_err(not_found)?;
    let metadata = file.metadata().await?;
    if !metadata.is_file() {
        return Err(ArtifactError::InvalidPath);
    }
    Ok((file, metadata.len()))
}

fn not_found(err: std::io::Error) -> ArtifactError {
    if err.kind() == std::io::ErrorKind::NotFound {
        ArtifactError::NotFound
    } else {
        ArtifactError::Io(err)
    }
}

/// Opens a stored artifact by key.
pub async fn open(root: &Path, storage_key: &str) -> Result<(tokio::fs::File, u64), ArtifactError> {
    open_file(&resolve_key_path(root, storage_key)?).await
}

/// Like [`open`], additionally requiring the resolved file (after symlinks) to
/// live under `user_id`'s prefix.
pub async fn open_owned(
    root: &Path,
    user_id: UserId,
    storage_key: &str,
) -> Result<(tokio::fs::File, u64), ArtifactError> {
    let root = tokio::fs::canonicalize(root).await.map_err(not_found)?;
    let path = tokio::fs::canonicalize(resolve_key_path(&root, storage_key)?)
        .await
        .map_err(not_found)?;
    if !path.starts_with(root.join(user_prefix(user_id))) {
        return Err(ArtifactError::InvalidPath);
    }
    open_file(&path).await
}
