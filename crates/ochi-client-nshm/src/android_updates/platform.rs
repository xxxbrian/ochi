use std::{
    fs::{self, File},
    io::Read,
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex, MutexGuard, OnceLock,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    time::Duration,
};

use nsh::jni::objects::GlobalRef;
use nsh_core::element::blocking;
use tempfile::{Builder, TempDir};

use super::{
    InstalledVersion, Status,
    release::{Release, Verification},
};

mod jni;

type Outcome<T> = Result<T, &'static str>;

#[derive(Default)]
struct Job {
    cancelled: AtomicBool,
    connection: Mutex<Option<GlobalRef>>,
    received: AtomicU64,
    verifying: AtomicBool,
}

impl Job {
    fn cancelled(&self) -> bool {
        self.cancelled.load(Ordering::Relaxed)
    }

    fn cancel(&self) {
        self.cancelled.store(true, Ordering::Relaxed);
        if let Some(connection) = self
            .connection
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .take()
        {
            // Called from JS handlers on the engine thread, which has no
            // Tokio/reactive context: use a plain thread, not `blocking`.
            drop(std::thread::spawn(move || jni::disconnect(&connection)));
        }
    }
}

struct Staged {
    directory: TempDir,
}

const INSTALLER_LEASE: &str = "installer-handoff";

impl Staged {
    fn path(&self) -> PathBuf {
        self.directory.path().join("update.apk")
    }
}

#[derive(Default)]
struct State {
    release: Option<Release>,
    staged: Option<Arc<Staged>>,
    job: Option<Arc<Job>>,
    external: bool,
    permission: bool,
    error: Option<&'static str>,
}

fn state() -> MutexGuard<'static, State> {
    static STATE: Mutex<State> = Mutex::new(State {
        release: None,
        staged: None,
        job: None,
        external: false,
        permission: false,
        error: None,
    });
    STATE
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

fn discard(state: &mut State) {
    if !state.external
        && let Some(job) = &state.job
    {
        job.cancel();
    }
    state.staged = None;
    state.permission = false;
    state.error = None;
}

pub(super) fn installed() -> Option<InstalledVersion> {
    let version = jni::installed().ok()?;
    // Clean obsolete files on the first check, including after process restart.
    let _ = cache(&version);
    let mut state = state();
    if state
        .release
        .as_ref()
        .is_some_and(|release| release.version_code <= version.code)
    {
        discard(&mut state);
        state.release = None;
    } else if state.permission && !state.external && jni::can_install() == Ok(true) {
        state.permission = false;
        state.error = None;
    }
    Some(version)
}

pub(super) fn select(origin: &str, release_json: Option<&str>) -> bool {
    let release = release_json.and_then(|json| Release::from_catalog(origin, json));
    let valid = release_json.is_none() || release.is_some();
    let mut state = state();
    if state.release != release {
        discard(&mut state);
        state.release = release;
    }
    valid
}

pub(super) fn configure(origin: &str) {
    let mut state = state();
    if state
        .release
        .as_ref()
        .is_some_and(|release| !release.matches_origin(origin))
    {
        discard(&mut state);
        state.release = None;
    }
}

pub(super) fn status() -> Status {
    let state = state();
    let phase = if state.external {
        "external"
    } else if let Some(job) = &state.job {
        if job.cancelled() {
            "cancelling"
        } else if job.verifying.load(Ordering::Relaxed) {
            "verifying"
        } else {
            "downloading"
        }
    } else if state.permission {
        "permission"
    } else if state.staged.is_some() {
        "ready"
    } else {
        "idle"
    };
    Status {
        phase,
        received: state
            .job
            .as_ref()
            .map_or(0, |job| job.received.load(Ordering::Relaxed)),
        total: state.release.as_ref().map_or(0, |release| release.size),
        staged: state.staged.is_some(),
        error: state.error,
    }
}

pub(super) fn cancel() {
    let state = state();
    if !state.external
        && let Some(job) = &state.job
    {
        job.cancel();
    }
}

pub(super) fn clear_download() {
    let mut state = state();
    if state.job.is_none() && !state.external {
        discard(&mut state);
    }
}

fn cache(installed: &InstalledVersion) -> Outcome<PathBuf> {
    static PURGED: OnceLock<()> = OnceLock::new();
    let root = jni::cache_dir()?;
    fs::create_dir_all(&root).map_err(|_| "download")?;
    PURGED.get_or_init(|| purge_orphans(&root, installed.code));
    Ok(root)
}

fn purge_orphans(root: &Path, installed: i64) {
    let Ok(entries) = fs::read_dir(root) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some((code, _)) = name.to_str().and_then(|name| name.split_once('-')) else {
            continue;
        };
        let Ok(code) = code.parse::<i64>() else {
            continue;
        };
        if !entry.file_type().is_ok_and(|kind| kind.is_dir()) {
            continue;
        }
        let expired = entry
            .metadata()
            .and_then(|meta| meta.modified())
            .is_ok_and(|modified| {
                modified
                    .elapsed()
                    .is_ok_and(|age| age >= Duration::from_secs(24 * 60 * 60))
            });
        // The installer may still be copying an APK after Ochi's process dies.
        // Remove every other abandoned download immediately.
        if code <= installed || expired || !entry.path().join(INSTALLER_LEASE).is_file() {
            let _ = fs::remove_dir_all(entry.path());
        }
    }
}

pub(super) fn download() {
    let mut state = state();
    if state.job.is_some() || state.external || state.staged.is_some() {
        return;
    }
    let Some(release) = state.release.clone() else {
        return;
    };
    let job = Arc::new(Job::default());
    state.job = Some(job.clone());
    state.error = None;
    drop(state);
    // Owned by the process, so navigating back doesn't lose the transfer or
    // its Cancel control when Settings is opened again.
    let worker = job.clone();
    let spawned = std::thread::Builder::new()
        .name("ochi-update-download".into())
        .spawn(move || {
            let result =
                std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| stage(&release, &worker)))
                    .unwrap_or(Err("download"));
            let mut state = self::state();
            if !worker.cancelled() && state.release.as_ref() == Some(&release) {
                match result {
                    Ok(staged) => state.staged = Some(Arc::new(staged)),
                    Err(error) => state.error = Some(error),
                }
            }
            state.job = None;
        });
    if spawned.is_err() {
        let mut state = self::state();
        state.job = None;
        state.error = Some("download");
    }
}

fn stage(release: &Release, job: &Job) -> Outcome<Staged> {
    let installed = jni::installed()?;
    if release.version_code <= installed.code {
        return Err("package");
    }
    let directory = Builder::new()
        .prefix(&format!("{}-", release.version_code))
        .tempdir_in(cache(&installed)?)
        .map_err(|_| "download")?;
    let staged = Staged { directory };
    let path = staged.path();
    let mut file = File::create_new(&path).map_err(|_| "download")?;
    jni::download(&mut file, release, job)?;
    drop(file);
    if job.cancelled() {
        return Err("cancelled");
    }
    jni::verify_package(&path, release)?;
    Ok(staged)
}

fn verify(staged: &Staged, release: &Release, job: &Job) -> Outcome<()> {
    let path = staged.path();
    let metadata = path.symlink_metadata().map_err(|_| "integrity")?;
    if !metadata.is_file() || metadata.len() != release.size {
        return Err("integrity");
    }
    let mut file = File::open(&path).map_err(|_| "integrity")?;
    let mut verification = Verification::new(release);
    let mut bytes = vec![0; jni::CHUNK_SIZE];
    loop {
        if job.cancelled() {
            return Err("cancelled");
        }
        let count = file.read(&mut bytes).map_err(|_| "integrity")?;
        if count == 0 {
            break;
        }
        verification.accept(&bytes[..count])?;
    }
    verification.finish()?;
    jni::verify_package(&path, release)
}

pub(super) async fn install() {
    let (release, staged, job) = {
        let mut state = state();
        if state.job.is_some() || state.external {
            return;
        }
        let (Some(release), Some(staged)) = (state.release.clone(), state.staged.clone()) else {
            return;
        };
        let job = Arc::new(Job {
            verifying: AtomicBool::new(true),
            ..Job::default()
        });
        state.job = Some(job.clone());
        state.error = None;
        (release, staged, job)
    };
    // Keep the staged file alive until Android returns from the installer,
    // including when the selected backend changes during the handoff.
    let task = {
        let (release, staged, job) = (release.clone(), staged.clone(), job.clone());
        blocking(move || verify(&staged, &release, &job))
    };
    let result = task
        .await
        .unwrap_or(Err("install"))
        .and_then(|()| jni::can_install());
    {
        let mut state = state();
        state.job = None;
        if job.cancelled() || state.release.as_ref() != Some(&release) {
            return;
        }
        match result {
            Ok(true) => {
                state.permission = false;
                state.external = true;
            }
            Ok(false) => {
                state.permission = true;
                return;
            }
            Err(error) => {
                if matches!(error, "integrity" | "package") {
                    discard(&mut state);
                }
                state.error = Some(error);
                return;
            }
        }
    }
    let lease = staged.directory.path().join(INSTALLER_LEASE);
    let _ = File::create_new(&lease);
    let outcome = jni::open_installer(&staged.path()).await;
    let _ = fs::remove_file(lease);
    let installed = jni::installed().ok();
    let mut state = state();
    state.external = false;
    if state.release.as_ref() == Some(&release) {
        if installed.is_some_and(|installed| installed.code >= release.version_code) {
            discard(&mut state);
            state.release = None;
        } else {
            state.error = outcome.err();
        }
    }
}

pub(super) async fn open_permission_settings() {
    let release = {
        let mut state = state();
        if !state.permission || state.staged.is_none() || state.job.is_some() || state.external {
            return;
        }
        state.external = true;
        state.error = None;
        state.release.clone()
    };
    let outcome = jni::open_permission_settings().await;
    let allowed = jni::can_install();
    let mut state = state();
    state.external = false;
    if state.release == release && state.staged.is_some() {
        state.permission = allowed != Ok(true);
        state.error = outcome.and(allowed).err();
    }
}
