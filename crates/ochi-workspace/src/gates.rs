//! Per-container serialized gates, active borrow reference counting, and token/address caches.

use std::collections::HashMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant};

use parking_lot::Mutex;
use tokio::sync::{OwnedSemaphorePermit, Semaphore};

use crate::error::{WorkspaceError, WorkspaceResult};

/// Coordinates per-container provisioning/maintenance serialization, active request reference counts,
/// last-use timestamps, resolved bridge addresses, and private bridge bearer tokens.
#[derive(Debug, Default)]
pub(crate) struct WorkspaceRegistry {
    state: Mutex<RegistryState>,
    gates: Mutex<HashMap<String, Arc<GateInner>>>,
    tokens: Mutex<HashMap<String, String>>,
}

#[derive(Debug, Default)]
struct RegistryState {
    urls: HashMap<String, String>,
    active: HashMap<String, usize>,
    last_use: HashMap<String, Instant>,
}

#[derive(Debug)]
struct GateInner {
    sem: Arc<Semaphore>,
    users: AtomicUsize,
}

/// RAII lock guard for serialized operations on a single container key.
///
/// Drops the semaphore permit first, then decrements the gate waiter count and removes
/// the gate entry from the map when no waiters remain (preventing memory leaks on abandoned keys).
#[derive(Debug)]
pub(crate) struct WorkspaceLockGuard {
    // Field order matters: `permit` is dropped before `ref_guard` so waiting tasks acquire cleanly
    // before the map entry refcount is decremented.
    _permit: OwnedSemaphorePermit,
    _ref_guard: GateRefGuard,
}

#[derive(Debug)]
struct GateRefGuard {
    gates: Arc<WorkspaceRegistry>,
    key: String,
    inner: Arc<GateInner>,
}

impl Drop for GateRefGuard {
    fn drop(&mut self) {
        if self.inner.users.fetch_sub(1, Ordering::AcqRel) != 1 {
            return;
        }
        let mut map = self.gates.gates.lock();
        if let Some(current) = map.get(&self.key)
            && Arc::ptr_eq(current, &self.inner)
            && self.inner.users.load(Ordering::Acquire) == 0
        {
            map.remove(&self.key);
        }
    }
}

/// RAII reference guard keeping a workspace container alive across attachment and full bridge I/O
/// (including streaming file downloads/uploads until the stream is closed/dropped).
#[derive(Debug)]
pub struct BorrowedWorkspace {
    address: String,
    key: String,
    registry: Arc<WorkspaceRegistry>,
}

impl BorrowedWorkspace {
    /// Returns the borrowed container bridge base URL (e.g. `http://ochi-workspace-...:8080`).
    pub fn address(&self) -> &str {
        &self.address
    }

    /// Returns the workspace coordination key covered by this borrow.
    pub fn key(&self) -> &str {
        &self.key
    }
}

impl Drop for BorrowedWorkspace {
    fn drop(&mut self) {
        let mut state = self.registry.state.lock();
        if let Some(count) = state.active.get_mut(&self.key) {
            if *count <= 1 {
                state.active.remove(&self.key);
            } else {
                *count -= 1;
            }
        }
        state.last_use.insert(self.key.clone(), Instant::now());
    }
}

impl WorkspaceRegistry {
    pub(crate) fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    /// Acquires the exclusive per-container provisioning/maintenance lock for `key`.
    pub(crate) async fn lock(self: &Arc<Self>, key: &str) -> WorkspaceResult<WorkspaceLockGuard> {
        let inner = {
            let mut map = self.gates.lock();
            let entry = map
                .entry(key.to_owned())
                .or_insert_with(|| {
                    Arc::new(GateInner {
                        sem: Arc::new(Semaphore::new(1)),
                        users: AtomicUsize::new(0),
                    })
                })
                .clone();
            entry.users.fetch_add(1, Ordering::AcqRel);
            entry
        };

        let ref_guard = GateRefGuard {
            gates: Arc::clone(self),
            key: key.to_owned(),
            inner: Arc::clone(&inner),
        };

        let permit = inner
            .sem
            .clone()
            .acquire_owned()
            .await
            .map_err(|_| WorkspaceError::Cancelled)?;

        Ok(WorkspaceLockGuard {
            _permit: permit,
            _ref_guard: ref_guard,
        })
    }

    pub(crate) fn address(&self, key: &str) -> Option<String> {
        self.state.lock().urls.get(key).cloned()
    }

    pub(crate) fn remember_address(&self, key: &str, address: Option<&str>) {
        let mut state = self.state.lock();
        match address {
            Some(addr) if !addr.is_empty() => {
                state.urls.insert(key.to_owned(), addr.to_owned());
            }
            _ => {
                state.urls.remove(key);
            }
        }
    }

    pub(crate) fn active_count(&self, key: &str) -> usize {
        self.state.lock().active.get(key).copied().unwrap_or(0)
    }

    pub(crate) fn is_recently_active(&self, key: &str, idle_threshold: Duration) -> bool {
        let state = self.state.lock();
        state.active.contains_key(key)
            || state
                .last_use
                .get(key)
                .is_some_and(|last| last.elapsed() < idle_threshold)
    }

    pub(crate) fn any_active(&self, keys: &[String]) -> bool {
        let state = self.state.lock();
        keys.iter().any(|key| state.active.contains_key(key))
    }

    pub(crate) fn acquire_borrow(self: &Arc<Self>, key: &str, address: &str) -> BorrowedWorkspace {
        *self.state.lock().active.entry(key.to_owned()).or_insert(0) += 1;
        BorrowedWorkspace {
            address: address.to_owned(),
            key: key.to_owned(),
            registry: Arc::clone(self),
        }
    }

    pub(crate) fn remember_token_from_env(&self, key: &str, env: &[String]) -> WorkspaceResult<()> {
        for value in env {
            if let Some(token) = value.strip_prefix("OCHI_BRIDGE_TOKEN=")
                && token.len() == 64
                && token.bytes().all(|b| b.is_ascii_hexdigit())
            {
                self.set_token(key, token);
                return Ok(());
            }
        }
        Err(WorkspaceError::ContractMismatch(
            "rebuild workspace to provision private bridge authentication".to_owned(),
        ))
    }

    pub(crate) fn set_token(&self, key: &str, token: &str) {
        self.tokens.lock().insert(key.to_owned(), token.to_owned());
    }

    /// The `Authorization` value for the bridge of the container registered under `key`.
    pub(crate) fn bearer(&self, key: &str) -> WorkspaceResult<String> {
        self.tokens
            .lock()
            .get(key)
            .map(|token| format!("Bearer {token}"))
            .ok_or_else(|| {
                WorkspaceError::InvalidResponse("workspace bridge token is unavailable".to_owned())
            })
    }

    pub(crate) fn remove_token(&self, key: &str) {
        self.tokens.lock().remove(key);
    }

    pub(crate) fn forget_keys(&self, keys: &[String]) {
        let mut state = self.state.lock();
        for key in keys {
            state.urls.remove(key);
            state.last_use.remove(key);
            self.remove_token(key);
        }
    }

    #[cfg(test)]
    pub(crate) fn gate_count(&self) -> usize {
        self.gates.lock().len()
    }

    #[cfg(test)]
    pub(crate) fn set_active_for_test(&self, key: &str, count: usize) {
        let mut state = self.state.lock();
        if count == 0 {
            state.active.remove(key);
        } else {
            state.active.insert(key.to_owned(), count);
        }
    }

    #[cfg(test)]
    pub(crate) fn set_last_use_for_test(&self, key: &str, at: Instant) {
        self.state.lock().last_use.insert(key.to_owned(), at);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn gates_prune_on_drop_and_track_activity() -> WorkspaceResult<()> {
        let registry = WorkspaceRegistry::new();
        assert_eq!(registry.gate_count(), 0);
        {
            let _guard = registry.lock("k1").await?;
            assert_eq!(registry.gate_count(), 1);
        }
        assert_eq!(registry.gate_count(), 0);

        registry.set_active_for_test("k1", 1);
        assert!(registry.is_recently_active("k1", Duration::ZERO));
        registry.set_active_for_test("k1", 0);

        let older = Instant::now()
            .checked_sub(Duration::from_secs(60))
            .unwrap_or_else(Instant::now);
        registry.set_last_use_for_test("k1", older);
        assert!(!registry.is_recently_active("k1", Duration::from_secs(10)));
        Ok(())
    }
}
