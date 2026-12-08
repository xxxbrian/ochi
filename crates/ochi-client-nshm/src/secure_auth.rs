//! Cross-platform secure credential store (`SecureAuth`).
//!
//! - On `wasm32` (browser): always operates in HttpOnly cookie mode (no-op
//!   secret store; bearer tokens are never placed in URLs or browser storage).
//! - On macOS & iOS: uses Apple's data protection keychain scoped to
//!   `co.bojin.ochi` and normalized server origin, falling
//!   back to a private file in the app's data directory
//!   (with `0600` permissions on Unix) or an in-memory map on headless/test
//!   environments where the keychain is unavailable.
//! - On Android / Linux / Windows: stores credentials inside the app-private
//!   data directory supplied by the NSH host with restricted file
//!   permissions (`0600` on Unix), falling back to an in-memory map when no
//!   data directory is available (e.g., headless tests).

#[cfg(not(target_arch = "wasm32"))]
use std::collections::BTreeMap;
#[cfg(not(target_arch = "wasm32"))]
use std::sync::{Mutex, MutexGuard, PoisonError};

use nsh_core::prelude::*;

#[cfg(any(target_os = "macos", target_os = "ios"))]
const KEYCHAIN_SERVICE: &str = "co.bojin.ochi.auth";

#[cfg(not(target_arch = "wasm32"))]
static MEMORY_FALLBACK: Mutex<BTreeMap<String, String>> = Mutex::new(BTreeMap::new());

/// Tokens no platform store accepted, kept for this process only.
#[cfg(not(target_arch = "wasm32"))]
fn memory() -> MutexGuard<'static, BTreeMap<String, String>> {
    // Every update is a single map operation, so a poisoned map is still whole.
    MEMORY_FALLBACK
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
}

#[cfg(any(not(target_arch = "wasm32"), test))]
fn normalize_origin(origin: &str) -> Result<String, String> {
    let trimmed = origin.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        return Err("origin must not be empty".to_owned());
    }
    if !(trimmed.starts_with("https://") || trimmed.starts_with("http://")) {
        return Err("origin must start with http:// or https://".to_owned());
    }
    Ok(trimmed.to_ascii_lowercase())
}

/// The private token file's entries; `None` when there is no file (yet).
#[cfg(not(target_arch = "wasm32"))]
fn read_private_file(sys: &System) -> std::io::Result<Option<BTreeMap<String, String>>> {
    let Some(dir) = sys.data_dir.as_ref() else {
        return Ok(None);
    };
    match std::fs::read(dir.join("secure-auth.json")) {
        Ok(bytes) => Ok(Some(serde_json::from_slice(&bytes)?)),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(err) => Err(err),
    }
}

/// Logs why the private token file is unusable; it is then left untouched.
#[cfg(not(target_arch = "wasm32"))]
fn unreadable(err: &std::io::Error) {
    log::warn!(target: "js", "cannot read the token file: {err}");
}

#[cfg(not(target_arch = "wasm32"))]
fn write_private_file(sys: &System, entries: &BTreeMap<String, String>) -> bool {
    use std::io::Write;

    let Some(dir) = &sys.data_dir else {
        return false;
    };
    if std::fs::create_dir_all(dir).is_err() {
        return false;
    }
    let Ok(mut file) = tempfile::NamedTempFile::new_in(dir) else {
        return false;
    };
    serde_json::to_writer(file.as_file_mut(), entries).is_ok()
        && file.flush().is_ok()
        && file.persist(dir.join("secure-auth.json")).is_ok()
}

#[cfg(any(target_os = "macos", target_os = "ios"))]
fn keychain_options(
    sys: &System,
    origin: &str,
) -> Option<security_framework::passwords::PasswordOptions> {
    sys.data_dir.as_ref()?;
    let mut options = security_framework::passwords::PasswordOptions::new_generic_password(
        KEYCHAIN_SERVICE,
        origin,
    );
    // On macOS the file-based keychain can prompt when a build's signing identity
    // changes. The protected keychain uses the app's entitlement and fails promptly
    // if it is unavailable, as with an ad hoc developer build.
    options.use_protected_keychain();
    Some(options)
}

#[cfg(any(target_os = "macos", target_os = "ios"))]
fn keychain_get(sys: &System, account: &str) -> Option<String> {
    let options = keychain_options(sys, account)?;
    let bytes = security_framework::passwords::generic_password(options).ok()?;
    String::from_utf8(bytes).ok()
}

#[cfg(any(target_os = "macos", target_os = "ios"))]
fn keychain_set(sys: &System, account: &str, secret: &str) -> bool {
    keychain_options(sys, account).is_some_and(|options| {
        security_framework::passwords::set_generic_password_options(secret.as_bytes(), options)
            .is_ok()
    })
}

#[cfg(any(target_os = "macos", target_os = "ios"))]
fn keychain_delete(sys: &System, account: &str) {
    if let Some(options) = keychain_options(sys, account) {
        let _ = security_framework::passwords::delete_generic_password_options(options);
    }
}

#[cfg(not(any(target_os = "macos", target_os = "ios")))]
#[cfg(not(target_arch = "wasm32"))]
fn keychain_get(_sys: &System, _account: &str) -> Option<String> {
    None
}

#[cfg(not(any(target_os = "macos", target_os = "ios")))]
#[cfg(not(target_arch = "wasm32"))]
fn keychain_set(_sys: &System, _account: &str, _secret: &str) -> bool {
    false
}

#[cfg(not(any(target_os = "macos", target_os = "ios")))]
#[cfg(not(target_arch = "wasm32"))]
fn keychain_delete(_sys: &System, _account: &str) {}

/// Cross-platform secure credential store exported as `SecureAuth`.
#[module]
#[derive(Debug)]
pub struct SecureAuth;

#[module]
impl SecureAuth {
    /// Returns `true` when this target relies on browser HttpOnly cookies
    /// instead of a native bearer-token store (`wasm32`).
    pub fn uses_cookies() -> bool {
        cfg!(target_arch = "wasm32")
    }

    /// Reads the stored bearer token for `origin`, or `null` when absent or in cookie mode.
    pub fn get_token(origin: String, sys: System) -> Option<String> {
        #[cfg(target_arch = "wasm32")]
        {
            let _ = (origin, sys);
            None
        }
        #[cfg(not(target_arch = "wasm32"))]
        {
            let normalized = normalize_origin(&origin).ok()?;
            // An entry here is newer than anything a store that refused it still holds.
            if let Some(token) = memory().get(&normalized) {
                return Some(token.clone());
            }
            keychain_get(&sys, &normalized).or_else(|| {
                read_private_file(&sys)
                    .inspect_err(unreadable)
                    .ok()??
                    .remove(&normalized)
            })
        }
    }

    /// Stores a bearer token for `origin`. On `wasm32` this is a safe no-op
    /// returning `true` (authentication uses HttpOnly cookies).
    pub fn set_token(origin: String, token: String, sys: System) -> bool {
        #[cfg(target_arch = "wasm32")]
        {
            let _ = (origin, token, sys);
            true
        }
        #[cfg(not(target_arch = "wasm32"))]
        {
            let Ok(normalized) = normalize_origin(&origin) else {
                return false;
            };
            let trimmed = token.trim();
            if trimmed.is_empty() {
                return Self::clear_token(origin, sys);
            }
            if keychain_set(&sys, &normalized, trimmed) {
                memory().remove(&normalized);
                return true;
            }
            // An older keychain entry would shadow the token stored below.
            keychain_delete(&sys, &normalized);
            // Writing over a file that could not be read would drop other origins' tokens.
            let saved = match read_private_file(&sys) {
                Ok(map) => {
                    let mut map = map.unwrap_or_default();
                    map.insert(normalized.clone(), trimmed.to_owned());
                    write_private_file(&sys, &map)
                }
                Err(err) => {
                    unreadable(&err);
                    false
                }
            };
            if saved {
                memory().remove(&normalized);
            } else {
                memory().insert(normalized, trimmed.to_owned());
            }
            true
        }
    }

    /// Removes any stored bearer token for `origin`; `false` if it could not be erased.
    pub fn clear_token(origin: String, sys: System) -> bool {
        #[cfg(target_arch = "wasm32")]
        {
            let _ = (origin, sys);
            true
        }
        #[cfg(not(target_arch = "wasm32"))]
        {
            let Ok(normalized) = normalize_origin(&origin) else {
                return false;
            };
            keychain_delete(&sys, &normalized);
            memory().remove(&normalized);
            match read_private_file(&sys) {
                Ok(None) => true,
                Ok(Some(mut map)) => {
                    map.remove(&normalized).is_none() || write_private_file(&sys, &map)
                }
                Err(err) => {
                    unreadable(&err);
                    false
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalize_origin_rejects_invalid_schemes() {
        assert!(normalize_origin("https://ochi.example.com/").is_ok());
        assert!(normalize_origin("http://localhost:8080").is_ok());
        assert!(normalize_origin("ftp://example.com").is_err());
        assert!(normalize_origin("   ").is_err());
    }

    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    fn private_file_uses_the_host_directory_outside_a_render() -> std::io::Result<()> {
        let dir = tempfile::tempdir()?;
        let mut sys = System::default();
        sys.data_dir = Some(dir.path().join("app"));
        let entries =
            BTreeMap::from([("https://ochi.example.com".to_owned(), "fixture".to_owned())]);
        assert!(write_private_file(&sys, &entries));
        assert_eq!(read_private_file(&sys)?, Some(entries));
        assert!(write_private_file(&sys, &BTreeMap::new()));
        assert_eq!(read_private_file(&sys)?, Some(BTreeMap::new()));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let path = dir.path().join("app/secure-auth.json");
            assert_eq!(std::fs::metadata(path)?.permissions().mode() & 0o777, 0o600);
        }
        Ok(())
    }

    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    fn credential_operations_keep_distinct_server_origins() -> std::io::Result<()> {
        let dir = tempfile::tempdir()?;
        let mut sys = System::default();
        sys.data_dir = Some(dir.path().to_owned());
        let id = uuid::Uuid::now_v7();
        let primary = format!("https://{id}-qa.example.test");
        let secondary = format!("https://{id}.qa.example.test");

        let saved_primary =
            SecureAuth::set_token(primary.clone(), "primary".to_owned(), sys.clone());
        let saved_secondary =
            SecureAuth::set_token(secondary.clone(), "secondary".to_owned(), sys.clone());
        let restored_primary = SecureAuth::get_token(primary.clone(), sys.clone());
        let restored_secondary = SecureAuth::get_token(secondary.clone(), sys.clone());
        SecureAuth::clear_token(primary, sys.clone());
        let remaining = SecureAuth::get_token(secondary.clone(), sys.clone());
        SecureAuth::clear_token(secondary, sys);

        assert!(saved_primary && saved_secondary);
        assert_eq!(restored_primary.as_deref(), Some("primary"));
        assert_eq!(restored_secondary.as_deref(), Some("secondary"));
        assert_eq!(remaining.as_deref(), Some("secondary"));
        Ok(())
    }
}
