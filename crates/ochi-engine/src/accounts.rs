//! Per-user account admission and exclusive maintenance gate (`AccountGate`).
//!
//! Account maintenance (permanent account deletion, workspace reset) uses the
//! same per-user admission owner as authenticated requests, queued-run dispatch,
//! routines, title generation, and background memory jobs.
//!
//! Invariant: maintenance REFUSES active requests, queued/running turns, and
//! live Computer work instead of silently cancelling them.

use std::collections::HashMap;
use std::sync::Arc;

use ochi_protocol::domain::UserRole;
use ochi_protocol::i18n::ErrorCode;
use ochi_protocol::ids::{ThreadId, UserId};
use ochi_store::Store;
use ochi_workspace::WorkspaceManager;
use ochi_workspace::docker::RemoveUserOptions;
use parking_lot::Mutex;
use sqlx::Row;

use crate::error::{EngineError, EngineResult};

#[derive(Debug, Default)]
struct AccountActivity {
    active: usize,
    maintenance: bool,
}

/// Shared per-user admission coordinator guarding normal operations and
/// exclusive account/workspace maintenance.
#[derive(Debug, Clone, Default)]
pub struct AccountGate {
    inner: Arc<Mutex<HashMap<UserId, AccountActivity>>>,
}

/// RAII lease representing one admitted active operation for `user_id`.
#[derive(Debug)]
pub struct OperationGuard {
    gate: AccountGate,
    user_id: UserId,
}

impl OperationGuard {
    /// Returns the user ID covered by this guard.
    pub const fn user_id(&self) -> UserId {
        self.user_id
    }
}

impl Drop for OperationGuard {
    fn drop(&mut self) {
        let mut map = self.gate.inner.lock();
        if let Some(state) = map.get_mut(&self.user_id) {
            state.active = state.active.saturating_sub(1);
            if state.active == 0 && !state.maintenance {
                map.remove(&self.user_id);
            }
        }
    }
}

/// RAII lease representing exclusive account or workspace maintenance for `user_id`.
#[derive(Debug)]
pub struct MaintenanceGuard {
    gate: AccountGate,
    user_id: UserId,
}

impl MaintenanceGuard {
    /// Returns the user ID held under exclusive maintenance.
    pub const fn user_id(&self) -> UserId {
        self.user_id
    }
}

impl Drop for MaintenanceGuard {
    fn drop(&mut self) {
        let mut map = self.gate.inner.lock();
        if let Some(state) = map.get_mut(&self.user_id) {
            state.maintenance = false;
            if state.active == 0 {
                map.remove(&self.user_id);
            }
        }
    }
}

impl AccountGate {
    /// Creates a new empty [`AccountGate`].
    pub fn new() -> Self {
        Self::default()
    }

    /// Admits a normal account operation (HTTP command, queued run, routine, or
    /// background memory job). Fails immediately with [`ErrorCode::AccountBusy`]
    /// if maintenance is active for `user_id`.
    pub fn begin(&self, user_id: UserId) -> EngineResult<OperationGuard> {
        let mut map = self.inner.lock();
        let state = map.entry(user_id).or_default();
        if state.maintenance {
            return Err(EngineError::domain(
                ErrorCode::AccountBusy,
                "account maintenance is currently in progress",
            ));
        }
        state.active = state.active.saturating_add(1);
        Ok(OperationGuard {
            gate: self.clone(),
            user_id,
        })
    }

    /// Attempts to acquire exclusive maintenance for `user_id`.
    ///
    /// Pass `caller_guard = Some(&guard)` when the HTTP handler itself already
    /// holds one [`OperationGuard`] for `user_id`; any OTHER active operation
    /// or concurrent maintenance causes immediate [`ErrorCode::AccountBusy`].
    pub fn enter_maintenance(
        &self,
        user_id: UserId,
        caller_guard: Option<&OperationGuard>,
    ) -> EngineResult<MaintenanceGuard> {
        let own = usize::from(caller_guard.is_some_and(|g| g.user_id == user_id));
        let mut map = self.inner.lock();
        let state = map.entry(user_id).or_default();
        if state.maintenance || state.active > own {
            return Err(EngineError::domain(
                ErrorCode::AccountBusy,
                "account has active operations; cannot enter maintenance",
            ));
        }
        state.maintenance = true;
        Ok(MaintenanceGuard {
            gate: self.clone(),
            user_id,
        })
    }

    /// Returns `true` if maintenance is currently active for `user_id`.
    pub fn is_in_maintenance(&self, user_id: UserId) -> bool {
        self.inner
            .lock()
            .get(&user_id)
            .is_some_and(|s| s.maintenance)
    }

    /// Returns the number of active operations currently admitted for `user_id`.
    pub fn active_count(&self, user_id: UserId) -> usize {
        self.inner.lock().get(&user_id).map_or(0, |s| s.active)
    }
}

/// Reports a workspace failure as the maintenance operation that could not finish.
fn maintenance_failure(err: EngineError, code: ErrorCode) -> EngineError {
    match err {
        EngineError::Workspace(source) => {
            tracing::warn!(%code, error = %source, "account maintenance failed");
            EngineError::Maintenance { code, source }
        }
        other => other,
    }
}

/// Checks whether a user has any queued or active runs in PostgreSQL or live
/// workspace Jobs in their main or Bot Computers.
///
/// Refuses maintenance cleanly with [`ErrorCode::AccountBusy`] instead of
/// cancelling work.
pub async fn ensure_account_idle_for_maintenance(
    store: &Store,
    workspace: Option<&WorkspaceManager>,
    user_id: UserId,
) -> EngineResult<(String, Vec<ThreadId>, Vec<String>)> {
    let exists: bool = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM users WHERE id = $1)")
        .bind(user_id.as_uuid())
        .fetch_one(store.pool())
        .await
        .map_err(ochi_store::error::StoreError::from)?;
    if !exists {
        return Err(EngineError::domain(
            ErrorCode::UserNotFound,
            "user not found",
        ));
    }

    let active_runs: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM runs r
         JOIN threads t ON t.id = r.thread_id
         WHERE t.user_id = $1
           AND r.status IN ('queued'::run_status, 'running'::run_status,
                            'waiting_user'::run_status, 'waiting_resource'::run_status,
                            'cancelling'::run_status)",
    )
    .bind(user_id.as_uuid())
    .fetch_one(store.pool())
    .await
    .map_err(ochi_store::error::StoreError::from)?;

    if active_runs > 0 {
        return Err(EngineError::domain(
            ErrorCode::AccountBusy,
            "account has queued, running, or waiting runs",
        ));
    }

    let main_assistant = store.ensure_main_assistant(user_id).await?;
    let bots = store.list_bots(user_id, true).await?;
    let bot_computer_ids: Vec<String> = bots
        .iter()
        .map(|b| b.computer_id.as_str().to_owned())
        .collect();

    let session_ids: Vec<ThreadId> =
        sqlx::query_scalar("SELECT id FROM threads WHERE user_id = $1")
            .bind(user_id.as_uuid())
            .fetch_all(store.pool())
            .await
            .map_err(ochi_store::error::StoreError::from)?;

    if let Some(ws) = workspace {
        // Check live desktop Jobs on main Computer and every Bot Computer.
        let main_jobs = ws.active_jobs(main_assistant.computer_id.as_str()).await?;
        if !main_jobs.is_empty() {
            return Err(EngineError::domain(
                ErrorCode::AccountBusy,
                "main Computer still has active Jobs",
            ));
        }
        for cid in &bot_computer_ids {
            let jobs = ws.active_jobs(cid).await?;
            if !jobs.is_empty() {
                return Err(EngineError::domain(
                    ErrorCode::AccountBusy,
                    "a Bot Computer still has active Jobs",
                ));
            }
        }
    }

    Ok((
        main_assistant.computer_id.into_inner(),
        session_ids,
        bot_computer_ids,
    ))
}

/// Resets desktop/compute workspace containers and volumes for `user_id` while
/// preserving the account, conversations, and published artifacts.
pub async fn reset_user_workspace(
    gate: &AccountGate,
    store: &Store,
    workspace: &WorkspaceManager,
    user_id: UserId,
    caller_guard: Option<&OperationGuard>,
) -> EngineResult<()> {
    let _maint = gate.enter_maintenance(user_id, caller_guard)?;
    let (main_computer_id, session_ids, bot_computer_ids) =
        ensure_account_idle_for_maintenance(store, Some(workspace), user_id)
            .await
            .map_err(|err| maintenance_failure(err, ErrorCode::WorkspaceDeleteFailed))?;

    let uid = user_id.to_string();
    workspace
        .remove_user(RemoveUserOptions {
            user_id: &uid,
            main_computer_id: Some(&main_computer_id),
            session_ids: &session_ids,
            bot_computer_ids: &bot_computer_ids,
        })
        .await
        .map_err(|err| maintenance_failure(err.into(), ErrorCode::WorkspaceDeleteFailed))?;
    Ok(())
}

/// Permanently deletes an account: refuses if active work exists or if the user
/// is the last enabled administrator, cleans up Docker workspaces first (keeping
/// DB records intact if external cleanup fails so partial cleanup can be retried),
/// and deletes the DB user record atomically under the `ochi:user-admin` advisory lock.
pub async fn delete_user_account(
    gate: &AccountGate,
    store: &Store,
    workspace: Option<&WorkspaceManager>,
    user_id: UserId,
    caller_guard: Option<&OperationGuard>,
) -> EngineResult<()> {
    let _maint = gate.enter_maintenance(user_id, caller_guard)?;
    let (main_computer_id, session_ids, bot_computer_ids) =
        ensure_account_idle_for_maintenance(store, workspace, user_id)
            .await
            .map_err(|err| maintenance_failure(err, ErrorCode::UserDeleteFailed))?;

    // Fast pre-check before touching Docker workspaces so we never destroy containers
    // for the last enabled administrator.
    let target = store.get_user(user_id).await?;
    if target.role == UserRole::Admin && target.enabled {
        let others: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM users WHERE id <> $1 AND role = 'admin'::user_role AND enabled",
        )
        .bind(user_id.as_uuid())
        .fetch_one(store.pool())
        .await
        .map_err(ochi_store::error::StoreError::from)?;
        if others == 0 {
            return Err(EngineError::domain(
                ErrorCode::LastAdminRequired,
                "cannot delete the last enabled administrator",
            ));
        }
    }

    if let Some(ws) = workspace {
        let uid = user_id.to_string();
        ws.remove_user(RemoveUserOptions {
            user_id: &uid,
            main_computer_id: Some(&main_computer_id),
            session_ids: &session_ids,
            bot_computer_ids: &bot_computer_ids,
        })
        .await
        .map_err(|err| maintenance_failure(err.into(), ErrorCode::UserDeleteFailed))?;
    }

    // Acquire the same advisory lock as `patch_user` and re-verify the last-admin
    // invariant atomically inside the deletion transaction.
    let mut tx = store
        .pool()
        .begin()
        .await
        .map_err(ochi_store::error::StoreError::from)?;
    sqlx::query("SELECT pg_advisory_xact_lock(hashtext('ochi:user-admin'))")
        .execute(&mut *tx)
        .await
        .map_err(ochi_store::error::StoreError::from)?;

    let row = sqlx::query("SELECT role::text AS role, enabled FROM users WHERE id = $1 FOR UPDATE")
        .bind(user_id.as_uuid())
        .fetch_optional(&mut *tx)
        .await
        .map_err(ochi_store::error::StoreError::from)?
        .ok_or_else(|| EngineError::domain(ErrorCode::UserNotFound, "user not found"))?;
    let role_str: String = row
        .try_get("role")
        .map_err(ochi_store::error::StoreError::from)?;
    let enabled: bool = row
        .try_get("enabled")
        .map_err(ochi_store::error::StoreError::from)?;

    if role_str == "admin" && enabled {
        let others: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM users WHERE id <> $1 AND role = 'admin'::user_role AND enabled",
        )
        .bind(user_id.as_uuid())
        .fetch_one(&mut *tx)
        .await
        .map_err(ochi_store::error::StoreError::from)?;
        if others == 0 {
            return Err(EngineError::domain(
                ErrorCode::LastAdminRequired,
                "cannot delete the last enabled administrator",
            ));
        }
    }

    let deleted = sqlx::query("DELETE FROM users WHERE id = $1")
        .bind(user_id.as_uuid())
        .execute(&mut *tx)
        .await
        .map_err(ochi_store::error::StoreError::from)?;
    if deleted.rows_affected() == 0 {
        return Err(EngineError::domain(
            ErrorCode::UserNotFound,
            "user not found",
        ));
    }
    tx.commit()
        .await
        .map_err(ochi_store::error::StoreError::from)?;
    Ok(())
}
