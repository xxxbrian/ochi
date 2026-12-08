//! `ochi-server` library facade exporting router assembly, state, config,
//! extractors, APK validation, self-update manager, and WebUI embed handler.

pub mod apk;
pub mod config;
pub mod error;
pub mod extractors;
pub mod routes;
pub mod selfupdate;
pub mod state;
pub mod webui;

use ochi_protocol::domain::UserRole;
use ochi_store::Store;
use ochi_store::users::NewUser;
use tracing::info;

use crate::config::BootstrapAccount;

/// Seeds `OCHI_USERS` into an empty database (never resurrects deleted accounts on
/// an already-populated database) and ensures at least one administrator exists.
pub async fn bootstrap_initial_users(
    store: &Store,
    accounts: &[BootstrapAccount],
) -> Result<(), String> {
    let existing_count = store
        .count_users()
        .await
        .map_err(|e| format!("failed to count users during bootstrap: {e}"))?;

    if existing_count > 0 {
        return Ok(());
    }

    if accounts.is_empty() {
        return Err(
            "database has no users and OCHI_USERS is empty; configure at least one initial account"
                .to_owned(),
        );
    }

    let any_admin = accounts.iter().any(|a| a.parsed_role() == UserRole::Admin);
    for (idx, account) in accounts.iter().enumerate() {
        let role = if !any_admin && idx == 0 {
            UserRole::Admin
        } else {
            account.parsed_role()
        };

        let password = account.password.clone();
        let hash =
            tokio::task::spawn_blocking(move || bcrypt::hash(&password, bcrypt::DEFAULT_COST))
                .await
                .map_err(|e| format!("bcrypt task failed: {e}"))?
                .map_err(|e| format!("bcrypt hash failed: {e}"))?;

        let created = store
            .create_user(NewUser {
                username: &account.username,
                display_name: &account.display_name,
                password_hash: &hash,
                role,
                enabled: true,
            })
            .await
            .map_err(|e| format!("failed to bootstrap user {:?}: {e}", account.username))?;

        info!(
            user_id = %created.id,
            username = %created.username,
            role = ?created.role,
            "bootstrapped initial account"
        );
    }

    Ok(())
}
