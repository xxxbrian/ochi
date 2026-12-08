//! Binary self-update.

use std::sync::Arc;
use std::time::Duration;

use axum::Json;
use axum::body::Bytes;
use axum::extract::State;
use ochi_protocol::i18n::{ErrorCode, Locale};
use serde::Deserialize;

use crate::error::{ApiError, ApiResult};
use crate::extractors::AdminUser;
use crate::state::AppState;

pub(super) fn update_snapshot(
    state: &AppState,
    locale: Locale,
) -> Json<crate::selfupdate::UpdateState> {
    Json(state.updater.state().localized(locale))
}

pub(super) async fn get_updates(
    State(state): State<AppState>,
    admin: AdminUser,
) -> Json<crate::selfupdate::UpdateState> {
    update_snapshot(&state, admin.locale)
}

pub(super) async fn check_updates(
    State(state): State<AppState>,
    admin: AdminUser,
) -> ApiResult<Json<crate::selfupdate::UpdateState>> {
    let next = state.updater.check().await?;
    Ok(Json(next.localized(admin.locale)))
}

#[derive(Deserialize, Default)]
pub(super) struct InstallBody {
    #[serde(default)]
    revision: Option<String>,
}

pub(super) async fn install_update(
    State(state): State<AppState>,
    admin: AdminUser,
    body: Bytes,
) -> ApiResult<Json<crate::selfupdate::UpdateState>> {
    let parsed: InstallBody = if body.is_empty() {
        InstallBody::default()
    } else {
        serde_json::from_slice(&body).map_err(|_| ApiError::new(ErrorCode::InvalidJson))?
    };
    let revision = match parsed.revision.filter(|r| !r.trim().is_empty()) {
        Some(revision) => revision,
        None => state
            .updater
            .state()
            .latest
            .map(|build| build.revision)
            .ok_or_else(|| ApiError::new(ErrorCode::BadRequest))?,
    };
    let next = state.updater.apply(revision.trim())?;
    Ok(Json(next.localized(admin.locale)))
}

pub(super) async fn rollback_update(
    State(state): State<AppState>,
    admin: AdminUser,
) -> ApiResult<Json<crate::selfupdate::UpdateState>> {
    let next = state.updater.rollback()?;
    Ok(Json(next.localized(admin.locale)))
}

/// Marks the staged build ready to restart; the process drains active runs and exits
/// after this response has been sent.
pub(super) async fn restart_update(
    State(state): State<AppState>,
    admin: AdminUser,
) -> ApiResult<Json<crate::selfupdate::UpdateState>> {
    let next = state.updater.prepare_restart()?;
    let updater = Arc::clone(&state.updater);
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(400)).await;
        updater.trigger_restart();
    });
    Ok(Json(next.localized(admin.locale)))
}
