//! Account-facing plugin toggles (`/api/v1/plugins`).
//!
//! Administrators manage the catalog under `/api/v1/admin/plugins`
//! ([`crate::routes::admin`]). Users may only switch optional plugins; mandatory
//! default plugins are locked on and the store rejects turning them off.

use axum::extract::{Path, State};
use axum::routing::{get, patch};
use axum::{Json, Router};
use ochi_protocol::api::{CursorPage, PluginDto};
use ochi_protocol::ids::PluginId;
use ochi_store::plugins::UserPluginRecord;
use serde::{Deserialize, Serialize};

use crate::error::ApiResult;
use crate::extractors::{ApiJson, AuthUser};
use crate::state::AppState;

/// Mounts `/api/v1/plugins` and `/api/v1/plugins/{id}`.
pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/v1/plugins", get(list_plugins))
        .route("/api/v1/plugins/{id}", patch(set_plugin))
}

/// A plugin as the signed-in account sees it.
#[derive(Serialize)]
struct UserPluginDto {
    #[serde(flatten)]
    plugin: PluginDto,
    /// Mandatory default plugins cannot be disabled by users.
    locked: bool,
}

impl From<UserPluginRecord> for UserPluginDto {
    fn from(record: UserPluginRecord) -> Self {
        Self {
            plugin: record.plugin.to_dto(record.effective_enabled),
            locked: record.locked,
        }
    }
}

async fn list_plugins(
    State(state): State<AppState>,
    auth: AuthUser,
) -> ApiResult<Json<CursorPage<UserPluginDto>>> {
    let records = state.store.list_user_plugins(auth.user.id).await?;
    Ok(Json(CursorPage {
        items: records.into_iter().map(UserPluginDto::from).collect(),
        next_cursor: None,
    }))
}

#[derive(Deserialize)]
struct SetPluginRequest {
    enabled: bool,
}

async fn set_plugin(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(plugin_id): Path<PluginId>,
    ApiJson(req): ApiJson<SetPluginRequest>,
) -> ApiResult<Json<UserPluginDto>> {
    let _guard = state.engine.accounts().begin(auth.user.id)?;
    let record = state
        .store
        .set_user_plugin(auth.user.id, &plugin_id, req.enabled)
        .await?;
    Ok(Json(record.into()))
}
