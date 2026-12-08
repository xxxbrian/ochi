//! The Settings bridge for Android's package updater. JS supplies release metadata;
//! the bridge owns file paths, validation and the handoff to Android.

use nsh_core::prelude::*;
use serde::Serialize;

#[cfg(target_os = "android")]
mod platform;
#[cfg(any(target_os = "android", test))]
mod release;

/// Android's package-update actions for Ochi Settings.
#[module]
#[derive(Debug)]
pub struct AndroidUpdater;

#[derive(Serialize)]
struct InstalledVersion {
    #[serde(rename = "versionName")]
    name: String,
    #[serde(rename = "versionCode")]
    code: i64,
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct Status {
    phase: &'static str,
    received: u64,
    total: u64,
    staged: bool,
    error: Option<&'static str>,
}

#[module]
impl AndroidUpdater {
    /// Installed Android package version from PackageManager, as JSON.
    pub fn installed() -> String {
        #[cfg(target_os = "android")]
        return crate::to_json(&platform::installed());
        #[cfg(not(target_os = "android"))]
        crate::to_json(&Option::<InstalledVersion>::None)
    }

    /// Drops any release belonging to a different server.
    pub fn configure(origin: String) {
        #[cfg(target_os = "android")]
        platform::configure(&origin);
        #[cfg(not(target_os = "android"))]
        let _ = origin;
    }

    /// Keeps only the validated release from the selected server. A missing
    /// release clears the selection. No check or selection starts a download.
    pub fn select(origin: String, release_json: Option<String>) -> bool {
        #[cfg(target_os = "android")]
        return platform::select(&origin, release_json.as_deref());
        #[cfg(not(target_os = "android"))]
        {
            let _ = (origin, release_json);
            false
        }
    }

    /// Process-owned transfer state as JSON, with no filesystem paths.
    pub fn status() -> String {
        #[cfg(target_os = "android")]
        let status = platform::status();
        #[cfg(not(target_os = "android"))]
        let status = Status {
            phase: "idle",
            ..Status::default()
        };
        crate::to_json(&status)
    }

    /// Starts one private, bounded transfer of the currently selected release.
    pub fn download() {
        #[cfg(target_os = "android")]
        platform::download();
    }

    /// Cancels an active transfer or verification before handing off to Android.
    pub fn cancel() {
        #[cfg(target_os = "android")]
        platform::cancel();
    }

    /// Removes the staged download once the updater is idle.
    pub fn clear_download() {
        #[cfg(target_os = "android")]
        platform::clear_download();
    }

    /// Rechecks the staged APK and asks Android to show its installer.
    #[cfg_attr(
        not(target_os = "android"),
        allow(clippy::unused_async, reason = "a Promise on every platform")
    )]
    pub async fn install() {
        // `status().error` reports a failure; this only fails if the task was dropped.
        #[cfg(target_os = "android")]
        let _ = nsh_core::element::background(platform::install()).await;
    }

    /// Opens source settings. Returning only refreshes permission status.
    #[cfg_attr(
        not(target_os = "android"),
        allow(clippy::unused_async, reason = "a Promise on every platform")
    )]
    pub async fn open_permission_settings() {
        // As for `install`.
        #[cfg(target_os = "android")]
        let _ = nsh_core::element::background(platform::open_permission_settings()).await;
    }
}
