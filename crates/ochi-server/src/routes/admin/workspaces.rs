//! Docker workspace inspection and lifecycle.

use axum::Json;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use ochi_protocol::api::CursorPage;
use ochi_protocol::i18n::ErrorCode;
use ochi_protocol::ids::UserId;
use ochi_workspace::config::ADMIN_USER_ID;
use ochi_workspace::docker::ManageAction;
use serde::Serialize;
use serde_json::Value;

use crate::error::{ApiError, ApiResult};
use crate::extractors::AdminUser;
use crate::state::AppState;

use super::extensions::control_workspace;
use super::page;

#[derive(Serialize)]
pub(super) struct WorkspaceItemDto {
    /// Lifecycle key: the Computer id (`__admin__` for the control workspace).
    id: String,
    kind: &'static str,
    user_id: String,
    container: String,
    state: String,
    running: bool,
    image: String,
    configured_image: String,
    update_available: Option<bool>,
}

pub(super) async fn list_workspaces(
    State(state): State<AppState>,
    _admin: AdminUser,
) -> ApiResult<Json<CursorPage<WorkspaceItemDto>>> {
    let workspace = control_workspace(&state)?;

    let rows = state.store.list_main_computers(ADMIN_USER_ID).await?;

    let control = (
        ADMIN_USER_ID.to_owned(),
        "control",
        ADMIN_USER_ID.to_owned(),
    );
    let mut items = Vec::with_capacity(rows.len() + 1);
    let keys = std::iter::once(control).chain(
        rows.into_iter()
            .map(|(key, owner)| (key, "workspace", owner.to_string())),
    );
    for (key, kind, owner) in keys {
        let inspected = workspace.inspect(&key).await?;
        items.push(WorkspaceItemDto {
            id: key,
            kind,
            user_id: owner,
            container: inspected.container,
            state: inspected.state,
            running: inspected.running,
            image: inspected.image,
            configured_image: inspected.configured_image,
            update_available: inspected.update_available,
        });
    }
    Ok(page(items))
}

/// Resolves the account that owns a workspace key, if it is not the control workspace.
pub(super) async fn workspace_owner(state: &AppState, key: &str) -> ApiResult<Option<UserId>> {
    if key == ADMIN_USER_ID {
        return Ok(None);
    }
    Ok(Some(state.store.computer_owner(key).await?))
}

pub(super) async fn manage_workspace(
    State(state): State<AppState>,
    _admin: AdminUser,
    Path((key, action)): Path<(String, String)>,
) -> ApiResult<Json<WorkspaceItemDto>> {
    let manage: ManageAction = serde_json::from_value(Value::String(action))
        .map_err(|_| ApiError::new(ErrorCode::BadRequest))?;
    let workspace = control_workspace(&state)?;
    let owner = workspace_owner(&state, &key).await?;

    let _guard = match owner {
        Some(user_id) => Some(state.engine.accounts().begin(user_id)?),
        None => None,
    };

    // The shared control workspace can serve any account's run; account workspaces only theirs.
    let busy = state.store.has_unfinished_runs(owner).await?;
    if busy {
        return Err(ApiError::new(ErrorCode::WorkspaceBusy));
    }

    let inspected = workspace.manage(&key, manage).await?;
    let kind = if key == ADMIN_USER_ID {
        "control"
    } else if ochi_workspace::config::is_bot_computer_id(&key) {
        "bot"
    } else {
        "workspace"
    };
    Ok(Json(WorkspaceItemDto {
        id: key,
        kind,
        user_id: owner.map_or_else(|| ADMIN_USER_ID.to_owned(), |id| id.to_string()),
        container: inspected.container,
        state: inspected.state,
        running: inspected.running,
        image: inspected.image,
        configured_image: inspected.configured_image,
        update_available: inspected.update_available,
    }))
}

/// Removes an account's Computer containers and volumes (main, Bot and session compute).
/// Accounts and conversations stay; refused while the account has active work.
pub(super) async fn delete_workspace(
    State(state): State<AppState>,
    _admin: AdminUser,
    Path(key): Path<String>,
) -> ApiResult<StatusCode> {
    if key == ADMIN_USER_ID {
        return Err(ApiError::new(ErrorCode::BadRequest));
    }
    // Only a main Computer key identifies the account-wide reset target.
    let owner = state.store.main_computer_owner(&key).await?;
    state.engine.reset_workspace(owner, None).await?;
    Ok(StatusCode::NO_CONTENT)
}
