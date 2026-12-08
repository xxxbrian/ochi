//! Linux release binary self-update manager.
//!
//! Enforces:
//! - HTTPS-only manifest & asset URLs without embedded credentials
//! - Streaming download with SHA-256 verification and strict size bounds
//! - `schema_sha256` & `workspace_contract_sha256` compatibility gates before apply/rollback
//! - Atomic binary swap with `.backup` + `.update.json` state persistence and rollback
//! - Restart trigger decoupled from HTTP response flush

use std::collections::BTreeMap;
use std::io::Read as _;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use chrono::Utc;
use flate2::read::GzDecoder;
use futures_util::StreamExt;
use ochi_protocol::i18n::{ErrorCode, Locale};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::io::AsyncWriteExt;
use tokio::sync::Notify;

/// Default HTTPS release update manifest URL.
pub const DEFAULT_MANIFEST_URL: &str =
    "https://github.com/xxxbrian/ochi/releases/download/edge/update.json";

const MAX_MANIFEST_BYTES: usize = 1 << 20;
const MAX_ARCHIVE_BYTES: u64 = 512 << 20;
const MAX_BINARY_BYTES: u64 = 1 << 30;
const MAX_STATE_FILE_BYTES: usize = 64 << 10;

/// Why an update check, install or state reload failed.
#[derive(Debug, thiserror::Error)]
enum UpdateError {
    #[error("update request failed: {0}")]
    Http(#[from] reqwest::Error),
    #[error("update manifest is not valid JSON: {0}")]
    Manifest(#[source] serde_json::Error),
    #[error("{0}")]
    Rejected(&'static str),
    #[error("update archive is unreadable: {0}")]
    Archive(#[source] std::io::Error),
    #[error("update file operation failed: {0}")]
    Io(#[from] std::io::Error),
    #[error("update extraction task failed: {0}")]
    Task(#[from] tokio::task::JoinError),
    #[error("could not read update state: {0}")]
    ReadState(#[source] std::io::Error),
    #[error("update state file is malformed: {0}")]
    MalformedState(#[source] serde_json::Error),
    #[error("could not save update state: {0}")]
    SaveState(#[source] std::io::Error),
}

impl UpdateError {
    /// The public code, logging the underlying cause.
    fn report(&self) -> ErrorCode {
        tracing::warn!(error = %self, "self-update failed");
        match self {
            Self::Http(_) | Self::Manifest(_) | Self::Rejected(_) | Self::Archive(_) => {
                ErrorCode::UpdateHttpError
            }
            Self::Io(_) | Self::Task(_) | Self::SaveState(_) => ErrorCode::InternalError,
            Self::ReadState(_) | Self::MalformedState(_) => ErrorCode::UpdateUnsupported,
        }
    }
}

/// Removes a scratch file. A leftover is harmless, so failure is only logged.
fn discard(path: &Path) {
    if let Err(err) = std::fs::remove_file(path)
        && err.kind() != std::io::ErrorKind::NotFound
    {
        tracing::warn!(error = %err, path = %path.display(), "could not remove update scratch file");
    }
}

/// Build identity embedded in both the running binary and update manifests.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BuildIdentity {
    pub version: String,
    pub revision: String,
    pub built_at: String,
    pub schema_sha256: String,
    pub workspace_contract_sha256: String,
}

/// Platform-specific downloadable release archive entry.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UpdateAsset {
    pub url: String,
    pub sha256: String,
    pub size: u64,
}

/// Update manifest fetched over HTTPS.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UpdateManifest {
    #[serde(flatten)]
    pub build: BuildIdentity,
    #[serde(default)]
    pub assets: BTreeMap<String, UpdateAsset>,
}

/// Lifecycle phase of the self-updater.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum UpdatePhase {
    Idle,
    Checking,
    Downloading,
    Ready,
    Restarting,
    Failed,
}

/// Public snapshot of self-update state.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UpdateState {
    pub current: BuildIdentity,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub latest: Option<BuildIdentity>,
    pub supported: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unsupported_reason: Option<String>,
    pub available: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub blocked_reason_code: Option<ErrorCode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub blocked_reason: Option<String>,
    pub phase: UpdatePhase,
    pub downloaded_bytes: u64,
    pub total_bytes: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pending: Option<BuildIdentity>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub backup: Option<BuildIdentity>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_code: Option<ErrorCode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub checked_at: Option<String>,
}

impl UpdateState {
    /// Returns a copy with localized `blocked_reason` / `error` messages.
    pub fn localized(mut self, locale: Locale) -> Self {
        if let Some(code) = self.blocked_reason_code {
            self.blocked_reason = Some(code.format(locale, None));
        }
        if let Some(code) = self.error_code {
            self.error = Some(code.format(locale, None));
        }
        self
    }
}

/// Configuration for [`SelfUpdateManager`].
#[derive(Debug, Clone)]
pub struct SelfUpdateConfig {
    pub current: BuildIdentity,
    pub release_build: bool,
    pub embedded_web: bool,
    pub manifest_url: String,
    pub target_path: Option<PathBuf>,
    pub os: String,
    pub arch: String,
    pub restart_notify: Arc<Notify>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct BinaryBuild {
    #[serde(flatten)]
    build: BuildIdentity,
    binary_sha256: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct DiskState {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pending: Option<BinaryBuild>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    backup: Option<BinaryBuild>,
}

#[derive(Debug)]
struct Inner {
    state: UpdateState,
    manifest: Option<UpdateManifest>,
    disk: DiskState,
    stopping: bool,
    restart_sent: bool,
}

/// Thread-safe Linux release self-update manager.
pub struct SelfUpdateManager {
    inner: Mutex<Inner>,
    target_path: PathBuf,
    manifest_url: String,
    platform: String,
    client: reqwest::Client,
    restart_notify: Arc<Notify>,
}

impl std::fmt::Debug for SelfUpdateManager {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let guard = self.inner.lock();
        f.debug_struct("SelfUpdateManager")
            .field("platform", &self.platform)
            .field("supported", &guard.state.supported)
            .field("phase", &guard.state.phase)
            .finish_non_exhaustive()
    }
}

impl SelfUpdateManager {
    /// Creates a new [`SelfUpdateManager`], checking platform, release/web embed
    /// eligibility, target binary path, and any persisted `.update.json` state.
    pub fn new(config: SelfUpdateConfig) -> Result<Self, reqwest::Error> {
        let manifest_url = if config.manifest_url.trim().is_empty() {
            DEFAULT_MANIFEST_URL.to_owned()
        } else {
            config.manifest_url.trim().to_owned()
        };

        let normalized_arch = match config.arch.as_str() {
            "x86_64" | "amd64" => "amd64",
            "aarch64" | "arm64" => "arm64",
            other => other,
        };
        let platform = format!("{}_{}", config.os, normalized_arch);

        let mut unsupported_reason: Option<String> = None;
        if config.os != "linux" || (normalized_arch != "amd64" && normalized_arch != "arm64") {
            unsupported_reason = Some("In-place updates require Linux amd64/arm64.".to_owned());
        } else if !config.release_build || !config.embedded_web {
            unsupported_reason = Some(
                "In-place updates require a release build with embedded web assets.".to_owned(),
            );
        } else if !is_valid_build(&config.current) {
            unsupported_reason = Some("Build identity metadata is incomplete.".to_owned());
        } else if validate_https_url(&manifest_url).is_err() {
            unsupported_reason = Some("Update manifest URL must be a valid HTTPS URL.".to_owned());
        }

        let resolved_path = config
            .target_path
            .or_else(|| std::env::current_exe().ok())
            .and_then(|p| std::fs::canonicalize(&p).ok().or(Some(p)));

        let target_path = if let Some(p) = resolved_path {
            p
        } else {
            if unsupported_reason.is_none() {
                unsupported_reason = Some("Executable path is unavailable.".to_owned());
            }
            PathBuf::new()
        };

        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::custom(|attempt| {
                if attempt.previous().len() >= 10 {
                    return attempt.error("too many redirects");
                }
                if validate_https_url(attempt.url().as_str()).is_err() {
                    return attempt.error("redirect target must be HTTPS without credentials");
                }
                attempt.follow()
            }))
            .connect_timeout(Duration::from_secs(15))
            .timeout(Duration::from_mins(15))
            .user_agent("Ochi-Server/selfupdate")
            .build()?;

        let mut state = UpdateState {
            current: config.current,
            latest: None,
            supported: unsupported_reason.is_none(),
            unsupported_reason,
            available: false,
            blocked_reason_code: None,
            blocked_reason: None,
            phase: UpdatePhase::Idle,
            downloaded_bytes: 0,
            total_bytes: 0,
            pending: None,
            backup: None,
            error_code: None,
            error: None,
            checked_at: None,
        };

        let mut disk = DiskState::default();
        if state.supported
            && let Err(reason) = load_and_reconcile_disk_state(&target_path, &mut state, &mut disk)
        {
            tracing::warn!(error = %reason, "persisted update state is unusable");
            state.supported = false;
            state.unsupported_reason = Some(reason.to_string());
            state.phase = UpdatePhase::Failed;
            state.error_code = Some(ErrorCode::UpdateUnsupported);
        }

        Ok(Self {
            inner: Mutex::new(Inner {
                state,
                manifest: None,
                disk,
                stopping: false,
                restart_sent: false,
            }),
            target_path,
            manifest_url,
            platform,
            client,
            restart_notify: config.restart_notify,
        })
    }

    /// Returns a snapshot of the current update state.
    pub fn state(&self) -> UpdateState {
        let guard = self.inner.lock();
        snapshot_locked(&guard)
    }

    /// Prevents new update mutations once shutdown/drain begins.
    pub fn stop_admission(&self) {
        let mut guard = self.inner.lock();
        guard.stopping = true;
        guard.state.phase = UpdatePhase::Restarting;
    }

    /// Fetches and validates the remote HTTPS update manifest, evaluating
    /// `schema_sha256` and `workspace_contract_sha256` compatibility.
    pub async fn check(&self) -> Result<UpdateState, ErrorCode> {
        {
            let mut guard = self.inner.lock();
            if is_busy(&guard) {
                return Err(ErrorCode::Conflict);
            }
            guard.state.phase = UpdatePhase::Checking;
            guard.state.error_code = None;
            guard.state.error = None;
        }

        let fetched = self.fetch_manifest().await;
        let mut guard = self.inner.lock();
        match fetched {
            Ok(manifest) => {
                let is_newer = manifest.build.revision != guard.state.current.revision;
                let mut blocked_code: Option<ErrorCode> = None;
                if is_newer {
                    if manifest.build.schema_sha256 != guard.state.current.schema_sha256 {
                        blocked_code = Some(ErrorCode::UpdateSchemaChanged);
                    } else if manifest.build.workspace_contract_sha256
                        != guard.state.current.workspace_contract_sha256
                    {
                        blocked_code = Some(ErrorCode::WorkspaceContractChanged);
                    }
                }
                guard.state.latest = Some(manifest.build.clone());
                guard.state.available = is_newer;
                guard.state.blocked_reason_code = blocked_code;
                guard.state.blocked_reason = blocked_code.map(|c| c.format(Locale::En, None));
                guard.state.checked_at = Some(Utc::now().to_rfc3339());
                guard.state.phase = UpdatePhase::Idle;
                guard.manifest = Some(manifest);
                Ok(snapshot_locked(&guard))
            }
            Err(err) => {
                let code = err.report();
                fail(&mut guard, code);
                Err(code)
            }
        }
    }

    /// Starts downloading and atomically installing the checked release matching `revision`.
    pub fn apply(self: &Arc<Self>, revision: &str) -> Result<UpdateState, ErrorCode> {
        let (build, asset) = {
            let mut guard = self.inner.lock();
            if !guard.state.supported {
                return Err(ErrorCode::UpdateUnsupported);
            }
            if is_busy(&guard) {
                return Err(ErrorCode::Conflict);
            }
            if let Some(blocked) = guard.state.blocked_reason_code {
                return Err(blocked);
            }
            let (build, asset) = {
                let Some(ref manifest) = guard.manifest else {
                    return Err(ErrorCode::BadRequest);
                };
                if !guard.state.available || manifest.build.revision != revision {
                    return Err(ErrorCode::BadRequest);
                }
                let Some(asset) = manifest.assets.get(&self.platform).cloned() else {
                    return Err(ErrorCode::UpdateUnsupported);
                };
                (manifest.build.clone(), asset)
            };
            guard.state.phase = UpdatePhase::Downloading;
            guard.state.error_code = None;
            guard.state.error = None;
            guard.state.downloaded_bytes = 0;
            guard.state.total_bytes = asset.size;
            (build, asset)
        };

        let mgr = Arc::clone(self);
        tokio::spawn(async move {
            mgr.run_apply(build, asset).await;
        });

        Ok(self.state())
    }

    /// Atomically swaps back to the verified `.backup` binary if compatible with
    /// the current schema and workspace contract.
    pub fn rollback(&self) -> Result<UpdateState, ErrorCode> {
        let mut guard = self.inner.lock();
        if !guard.state.supported {
            return Err(ErrorCode::UpdateUnsupported);
        }
        if is_busy(&guard) {
            return Err(ErrorCode::Conflict);
        }
        let Some(backup) = guard.disk.backup.clone() else {
            return Err(ErrorCode::NotFound);
        };
        if backup.build.schema_sha256 != guard.state.current.schema_sha256 {
            return Err(ErrorCode::UpdateSchemaChanged);
        }
        if backup.build.workspace_contract_sha256 != guard.state.current.workspace_contract_sha256 {
            return Err(ErrorCode::WorkspaceContractChanged);
        }

        match self.swap_in_backup(&backup, &mut guard) {
            Ok(()) => {
                guard.state.phase = UpdatePhase::Ready;
                guard.state.error_code = None;
                guard.state.error = None;
                Ok(snapshot_locked(&guard))
            }
            Err(err) => {
                let code = err.report();
                fail(&mut guard, code);
                Err(code)
            }
        }
    }

    fn swap_in_backup(&self, backup: &BinaryBuild, inner: &mut Inner) -> Result<(), UpdateError> {
        let backup_file = backup_path(&self.target_path);
        let staged = copy_file_in_dir(&backup_file, parent_dir(&self.target_path))?;
        let installed = match file_sha256(&staged) {
            Ok(digest) if digest == backup.binary_sha256 => {
                install_binary(&self.target_path, &staged, backup, inner)
            }
            Ok(_) => Err(UpdateError::Io(std::io::Error::other(
                "backup binary checksum mismatch",
            ))),
            Err(err) => Err(err.into()),
        };
        discard(&staged);
        installed
    }

    /// Marks the server ready to restart after an update is staged.
    pub fn prepare_restart(&self) -> Result<UpdateState, ErrorCode> {
        let mut guard = self.inner.lock();
        if !guard.state.supported {
            return Err(ErrorCode::UpdateUnsupported);
        }
        if guard.stopping || guard.state.phase != UpdatePhase::Ready || guard.disk.pending.is_none()
        {
            return Err(ErrorCode::Conflict);
        }
        guard.state.phase = UpdatePhase::Restarting;
        guard.stopping = true;
        Ok(snapshot_locked(&guard))
    }

    /// Triggers the process graceful-drain restart once the HTTP response is sent.
    pub fn trigger_restart(&self) {
        let should_fire = {
            let mut guard = self.inner.lock();
            if guard.state.phase == UpdatePhase::Restarting && !guard.restart_sent {
                guard.restart_sent = true;
                true
            } else {
                false
            }
        };
        if should_fire {
            self.restart_notify.notify_one();
        }
    }

    async fn fetch_manifest(&self) -> Result<UpdateManifest, UpdateError> {
        validate_https_url(&self.manifest_url)?;
        let resp = self
            .client
            .get(&self.manifest_url)
            .timeout(Duration::from_secs(30))
            .send()
            .await?
            .error_for_status()?;

        let mut bytes = Vec::new();
        let mut stream = resp.bytes_stream();
        while let Some(chunk) = stream.next().await {
            let chunk = chunk?;
            if bytes.len().saturating_add(chunk.len()) > MAX_MANIFEST_BYTES {
                return Err(UpdateError::Rejected("update manifest exceeds size limit"));
            }
            bytes.extend_from_slice(&chunk);
        }

        let manifest: UpdateManifest =
            serde_json::from_slice(&bytes).map_err(UpdateError::Manifest)?;
        if !is_valid_build(&manifest.build) {
            return Err(UpdateError::Rejected("update manifest build is invalid"));
        }
        if let Some(asset) = manifest.assets.get(&self.platform) {
            validate_https_url(&asset.url)?;
            if !is_sha256_hex(&asset.sha256) || asset.size == 0 || asset.size > MAX_ARCHIVE_BYTES {
                return Err(UpdateError::Rejected("update manifest asset is invalid"));
            }
        }
        Ok(manifest)
    }

    async fn run_apply(&self, build: BuildIdentity, asset: UpdateAsset) {
        let downloaded = self.download_and_extract(&asset).await;
        let mut guard = self.inner.lock();
        if guard.stopping {
            match downloaded {
                Ok((path, _)) => discard(&path),
                Err(err) => {
                    err.report();
                }
            }
            return;
        }
        let installed = downloaded.and_then(|(staged, binary_sha256)| {
            let pending = BinaryBuild {
                build,
                binary_sha256,
            };
            let result = install_binary(&self.target_path, &staged, &pending, &mut guard);
            discard(&staged);
            result
        });
        match installed {
            Ok(()) => {
                guard.state.phase = UpdatePhase::Ready;
                guard.state.error_code = None;
                guard.state.error = None;
            }
            Err(err) => {
                let code = err.report();
                fail(&mut guard, code);
            }
        }
    }

    async fn download_and_extract(
        &self,
        asset: &UpdateAsset,
    ) -> Result<(PathBuf, String), UpdateError> {
        let dir = parent_dir(&self.target_path).to_path_buf();
        let archive = dir.join(format!(".ochi-update-dl-{}", uuid::Uuid::new_v4().simple()));
        let extracted = match self.download(asset, &archive).await {
            Ok(()) => {
                let archive = archive.clone();
                tokio::task::spawn_blocking(move || extract_binary_from_archive(&archive, &dir))
                    .await?
            }
            Err(err) => Err(err),
        };
        discard(&archive);
        extracted
    }

    /// Streams the release archive to `archive`, verifying its size and digest.
    async fn download(&self, asset: &UpdateAsset, archive: &Path) -> Result<(), UpdateError> {
        validate_https_url(&asset.url)?;
        let resp = self
            .client
            .get(&asset.url)
            .send()
            .await?
            .error_for_status()?;
        let mut file = tokio::fs::File::create(archive).await?;
        let mut hasher = Sha256::new();
        let mut downloaded: u64 = 0;
        let mut stream = resp.bytes_stream();
        while let Some(chunk) = stream.next().await {
            let chunk = chunk?;
            downloaded = downloaded.saturating_add(chunk.len() as u64);
            if downloaded > asset.size || downloaded > MAX_ARCHIVE_BYTES {
                return Err(UpdateError::Rejected(
                    "update archive exceeds declared size",
                ));
            }
            hasher.update(&chunk);
            file.write_all(&chunk).await?;
            self.inner.lock().state.downloaded_bytes = downloaded;
        }
        file.flush().await?;

        if downloaded != asset.size || hex::encode(hasher.finalize()) != asset.sha256 {
            return Err(UpdateError::Rejected("update archive checksum mismatch"));
        }
        Ok(())
    }
}

fn fail(inner: &mut Inner, code: ErrorCode) {
    inner.state.phase = UpdatePhase::Failed;
    inner.state.error_code = Some(code);
    inner.state.error = Some(code.format(Locale::En, None));
}

fn is_busy(inner: &Inner) -> bool {
    inner.stopping
        || matches!(
            inner.state.phase,
            UpdatePhase::Checking | UpdatePhase::Downloading | UpdatePhase::Restarting
        )
        || inner.disk.pending.is_some()
}

fn snapshot_locked(inner: &Inner) -> UpdateState {
    let mut s = inner.state.clone();
    s.pending = inner.disk.pending.as_ref().map(|b| b.build.clone());
    s.backup = inner.disk.backup.as_ref().map(|b| b.build.clone());
    s
}

fn backup_path(target: &Path) -> PathBuf {
    let mut os = target.as_os_str().to_os_string();
    os.push(".backup");
    PathBuf::from(os)
}

fn state_path(target: &Path) -> PathBuf {
    let mut os = target.as_os_str().to_os_string();
    os.push(".update.json");
    PathBuf::from(os)
}

fn parent_dir(target: &Path) -> &Path {
    target.parent().unwrap_or_else(|| Path::new("."))
}

fn validate_https_url(raw: &str) -> Result<(), UpdateError> {
    let secure = url::Url::parse(raw).is_ok_and(|parsed| {
        parsed.scheme() == "https"
            && parsed.host_str().is_some()
            && parsed.username().is_empty()
            && parsed.password().is_none()
    });
    if secure {
        Ok(())
    } else {
        Err(UpdateError::Rejected(
            "update URL must be HTTPS without credentials",
        ))
    }
}

fn is_sha256_hex(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn is_revision_hex(s: &str) -> bool {
    s.len() == 40 && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn is_valid_build(build: &BuildIdentity) -> bool {
    !build.version.trim().is_empty()
        && is_revision_hex(&build.revision)
        && !build.built_at.trim().is_empty()
        && is_sha256_hex(&build.schema_sha256)
        && is_sha256_hex(&build.workspace_contract_sha256)
}

fn file_sha256(path: &Path) -> std::io::Result<String> {
    let mut file = std::fs::File::open(path)?;
    let mut hasher = Sha256::new();
    let mut buf = vec![0_u8; 64 * 1024];
    loop {
        let n = file.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hex::encode(hasher.finalize()))
}

fn copy_file_in_dir(src: &Path, dir: &Path) -> std::io::Result<PathBuf> {
    let dst = dir.join(format!(".ochi-bin-{}", uuid::Uuid::new_v4().simple()));
    std::fs::copy(src, &dst)?;
    make_executable(&dst)?;
    Ok(dst)
}

#[cfg(unix)]
fn make_executable(path: &Path) -> std::io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755))
}

#[cfg(not(unix))]
fn make_executable(_path: &Path) -> std::io::Result<()> {
    Ok(())
}

fn save_disk_state(target: &Path, disk: &DiskState) -> std::io::Result<()> {
    let data = serde_json::to_vec(disk)
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))?;
    let dir = parent_dir(target);
    let tmp = dir.join(format!(
        ".ochi-update-state-{}",
        uuid::Uuid::new_v4().simple()
    ));
    let mut file = std::fs::File::create(&tmp)?;
    std::io::Write::write_all(&mut file, &data)?;
    std::io::Write::write_all(&mut file, b"\n")?;
    file.sync_all()?;
    drop(file);
    std::fs::rename(&tmp, state_path(target))?;
    Ok(())
}

fn load_and_reconcile_disk_state(
    target: &Path,
    state: &mut UpdateState,
    disk: &mut DiskState,
) -> Result<(), UpdateError> {
    let sp = state_path(target);
    let raw = match std::fs::read(&sp) {
        Ok(b) => b,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(err) => return Err(UpdateError::ReadState(err)),
    };
    if raw.len() > MAX_STATE_FILE_BYTES {
        return Err(UpdateError::Rejected(
            "update state file exceeds size limit",
        ));
    }
    let mut loaded: DiskState =
        serde_json::from_slice(&raw).map_err(UpdateError::MalformedState)?;

    for b in [loaded.pending.as_ref(), loaded.backup.as_ref()]
        .into_iter()
        .flatten()
    {
        if !is_valid_build(&b.build) || !is_sha256_hex(&b.binary_sha256) {
            return Err(UpdateError::Rejected(
                "update state contains invalid build metadata",
            ));
        }
    }

    if let Some(pending) = loaded.pending.clone() {
        let digest = file_sha256(target)?;
        if pending.build == state.current && digest == pending.binary_sha256 {
            loaded.pending = None;
        } else if let Some(ref backup) = loaded.backup
            && backup.build == state.current
            && digest == backup.binary_sha256
        {
            loaded.pending = None;
            loaded.backup = None;
            state.phase = UpdatePhase::Failed;
            state.error_code = Some(ErrorCode::RunInterrupted);
        } else {
            return Err(UpdateError::Rejected("pending update checksum mismatch"));
        }
        save_disk_state(target, &loaded).map_err(UpdateError::SaveState)?;
    }

    if let Some(ref backup) = loaded.backup {
        // A missing or altered backup only removes the option to roll back.
        let intact =
            file_sha256(&backup_path(target)).is_ok_and(|digest| digest == backup.binary_sha256);
        if !intact {
            loaded.backup = None;
            save_disk_state(target, &loaded).map_err(UpdateError::SaveState)?;
        }
    }

    *disk = loaded;
    Ok(())
}

fn install_binary(
    target: &Path,
    new_binary: &Path,
    pending: &BinaryBuild,
    inner: &mut Inner,
) -> Result<(), UpdateError> {
    let old_copy = copy_file_in_dir(target, parent_dir(target))?;
    let backed_up = file_sha256(&old_copy).and_then(|digest| {
        std::fs::rename(&old_copy, backup_path(target))?;
        Ok(digest)
    });
    let old_digest = match backed_up {
        Ok(digest) => digest,
        Err(err) => {
            discard(&old_copy);
            return Err(err.into());
        }
    };

    let next = DiskState {
        pending: Some(pending.clone()),
        backup: Some(BinaryBuild {
            build: inner.state.current.clone(),
            binary_sha256: old_digest,
        }),
    };
    let committed = save_disk_state(target, &next)
        .map_err(UpdateError::SaveState)
        .and_then(|()| Ok(std::fs::rename(new_binary, target)?));
    if let Err(err) = committed {
        if let Err(restore) = save_disk_state(target, &inner.disk) {
            tracing::warn!(error = %restore, "could not restore update state");
        }
        return Err(err);
    }

    inner.disk = next;
    Ok(())
}

fn extract_binary_from_archive(
    archive_path: &Path,
    dest_dir: &Path,
) -> Result<(PathBuf, String), UpdateError> {
    let file = std::fs::File::open(archive_path).map_err(UpdateError::Archive)?;
    let mut tar = tar::Archive::new(GzDecoder::new(file));

    for entry in tar.entries().map_err(UpdateError::Archive)? {
        let mut entry = entry.map_err(UpdateError::Archive)?;
        if !entry.header().entry_type().is_file() {
            continue;
        }
        let path = entry.path().map_err(UpdateError::Archive)?;
        let is_binary = path
            .file_name()
            .is_some_and(|name| name == "ochi-server" || name == "ochi");
        if !is_binary {
            continue;
        }
        if entry.size() == 0 || entry.size() > MAX_BINARY_BYTES {
            return Err(UpdateError::Rejected("update binary has an invalid size"));
        }

        let staged = dest_dir.join(format!(".ochi-new-{}", uuid::Uuid::new_v4().simple()));
        return match stage_binary(&mut entry, &staged) {
            Ok(digest) => Ok((staged, digest)),
            Err(err) => {
                discard(&staged);
                Err(err)
            }
        };
    }

    Err(UpdateError::Rejected("update archive has no server binary"))
}

/// Writes the Linux executable from `entry` to `staged`, returning its SHA-256.
fn stage_binary(entry: &mut impl std::io::Read, staged: &Path) -> Result<String, UpdateError> {
    let mut out = std::fs::File::create(staged)?;
    let mut hasher = Sha256::new();
    // Release binaries are ELF.
    let mut magic = [0_u8; 4];
    entry.read_exact(&mut magic).map_err(UpdateError::Archive)?;
    if magic != *b"\x7fELF" {
        return Err(UpdateError::Rejected(
            "update binary is not an ELF executable",
        ));
    }
    write_hashed(&mut out, &mut hasher, &magic)?;
    let mut written = magic.len() as u64;
    let mut buf = vec![0_u8; 64 * 1024];
    loop {
        let n = entry.read(&mut buf).map_err(UpdateError::Archive)?;
        if n == 0 {
            break;
        }
        written = written.saturating_add(n as u64);
        if written > MAX_BINARY_BYTES {
            return Err(UpdateError::Rejected("update binary exceeds size limit"));
        }
        write_hashed(&mut out, &mut hasher, &buf[..n])?;
    }
    out.sync_all()?;
    make_executable(staged)?;
    Ok(hex::encode(hasher.finalize()))
}

fn write_hashed(out: &mut std::fs::File, hasher: &mut Sha256, bytes: &[u8]) -> std::io::Result<()> {
    hasher.update(bytes);
    std::io::Write::write_all(out, bytes)
}
