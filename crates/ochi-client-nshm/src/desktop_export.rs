//! Keeps the system-selected export path on the Rust side of the bridge.

use std::path::PathBuf;

use nsh_core::{element::NoEvent, file_dialog::SaveDialog, platform::Os, prelude::*};

const SAVE_FAILED: &str = "Unable to save export";

/// A single-use destination issued by the system save dialog.
#[class]
pub struct ExportDestination {
    path: Option<PathBuf>,
}

impl std::fmt::Debug for ExportDestination {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ExportDestination").finish_non_exhaustive()
    }
}

#[class]
impl ExportDestination {
    /// Saves after the app has rechecked the account and the export's lifetime.
    pub fn write(&mut self, bytes: Vec<u8>) -> Result<(), &'static str> {
        let path = self.path.take().ok_or(SAVE_FAILED)?;
        if bytes.len() > 8 * 1024 * 1024 {
            return Err(SAVE_FAILED);
        }
        #[cfg(not(target_arch = "wasm32"))]
        {
            use std::io::Write as _;

            let directory = path.parent().ok_or(SAVE_FAILED)?;
            // Finish staging before replacing the chosen destination. In particular,
            // replacing a symlink here does not write through it to a different file.
            let mut file = tempfile::NamedTempFile::new_in(directory).map_err(|_| SAVE_FAILED)?;
            file.write_all(&bytes).map_err(|_| SAVE_FAILED)?;
            file.persist(path).map_err(|_| SAVE_FAILED)?;
            Ok(())
        }
        #[cfg(target_arch = "wasm32")]
        {
            let _ = path;
            Err(SAVE_FAILED)
        }
    }
}

#[derive(Debug)]
pub struct DesktopExportApi {
    owner: Owner,
    dialog_open: Signal<bool>,
}

#[methods]
impl DesktopExportApi {
    /// Shows the system save dialog with a suggested filename. Dismissal returns no destination.
    pub fn choose(
        &self,
        filename: String,
        #[args(destination, failed)] done: Callback<(Option<Instance<ExportDestination>>, bool)>,
    ) -> Result<(), &'static str> {
        if !matches!(nsh_core::element::os(), Os::Linux | Os::Windows)
            || !valid_filename(&filename)
            || self.dialog_open.get_untracked()
        {
            return Err(SAVE_FAILED);
        }
        let dialog_open = self.dialog_open;
        dialog_open.set(true);
        self.owner.run(|| {
            let answer = pick_save_path(SaveDialog::new().file_name(filename));
            spawn(async move {
                let (destination, failed) = match answer.await {
                    Ok(Some(path)) if path.is_absolute() && path.file_name().is_some() => (
                        Some(Instance::new(ExportDestination { path: Some(path) })),
                        false,
                    ),
                    Ok(None) => (None, false),
                    _ => (None, true),
                };
                dialog_open.set(false);
                done.post((destination, failed));
            });
        });
        Ok(())
    }
}

fn valid_filename(filename: &str) -> bool {
    !filename.is_empty()
        && filename.len() <= 255
        && !filename.starts_with('.')
        && !filename.ends_with(['.', ' '])
        && !filename
            .chars()
            .any(|c| c.is_control() || "\\/:*?\"<>|".contains(c))
}

/// Invisible mount that gives the desktop export action access to the window's save dialog.
#[component(methods = DesktopExportApi)]
pub fn DesktopExport(cx: Scope<NoEvent>) -> impl IntoElement {
    cx.methods(DesktopExportApi {
        owner: Owner::current(),
        dialog_open: signal(false),
    });
    view().hidden()
}
