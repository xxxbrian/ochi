//! Account administration.

use axum::Json;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use ochi_engine::artifacts;
use ochi_protocol::api::CursorPage;
use ochi_protocol::domain::{UserDto, UserRole};
use ochi_protocol::i18n::ErrorCode;
use ochi_protocol::ids::UserId;
use ochi_store::StoreError;
use ochi_store::users::{NewUser, UserPatch};
use ochi_workspace::config::ADMIN_USER_ID;
use serde::Deserialize;

use crate::error::{ApiError, ApiResult};
use crate::extractors::{AdminUser, ApiJson};
use crate::routes::util::default_true;
use crate::state::AppState;

use super::{clean_text, internal, page};

const MIN_PASSWORD_BYTES: usize = 6;
const MAX_PASSWORD_BYTES: usize = 72;

pub(super) async fn list_users(
    State(state): State<AppState>,
    _admin: AdminUser,
) -> ApiResult<Json<CursorPage<UserDto>>> {
    Ok(page(state.store.list_users().await?))
}

pub(super) async fn hash_password(password: String) -> ApiResult<String> {
    if password.len() < MIN_PASSWORD_BYTES {
        return Err(ErrorCode::PasswordTooShort.into());
    }
    if password.len() > MAX_PASSWORD_BYTES {
        return Err(ErrorCode::PasswordTooLong.into());
    }
    tokio::task::spawn_blocking(move || bcrypt::hash(&password, bcrypt::DEFAULT_COST))
        .await
        .map_err(|err| internal("password hashing task failed", &err))?
        .map_err(|err| internal("password hashing failed", &err))
}

#[derive(Deserialize)]
pub(super) struct CreateUserBody {
    username: String,
    #[serde(default)]
    display_name: String,
    password: String,
    #[serde(default)]
    role: Option<UserRole>,
    #[serde(default = "default_true")]
    enabled: bool,
}

pub(super) async fn create_user(
    State(state): State<AppState>,
    _admin: AdminUser,
    ApiJson(body): ApiJson<CreateUserBody>,
) -> ApiResult<(StatusCode, Json<UserDto>)> {
    let username = clean_text(&body.username);
    if username == ADMIN_USER_ID {
        return Err(ErrorCode::UsernameReserved.into());
    }
    if username.is_empty() {
        return Err(ErrorCode::UserFieldsRequired.into());
    }
    let display_name = match clean_text(&body.display_name) {
        name if name.is_empty() => username.clone(),
        name => name,
    };
    let hash = hash_password(body.password).await?;

    let created = state
        .store
        .create_user(NewUser {
            username: &username,
            display_name: &display_name,
            password_hash: &hash,
            role: body.role.unwrap_or_default(),
            enabled: body.enabled,
        })
        .await?;
    Ok((StatusCode::CREATED, Json(created)))
}

#[derive(Deserialize)]
pub(super) struct PatchUserBody {
    #[serde(default)]
    username: Option<String>,
    #[serde(default)]
    display_name: Option<String>,
    #[serde(default)]
    role: Option<UserRole>,
    #[serde(default)]
    enabled: Option<bool>,
    #[serde(default)]
    password: Option<String>,
}

pub(super) async fn patch_user(
    State(state): State<AppState>,
    _admin: AdminUser,
    Path(user_id): Path<UserId>,
    ApiJson(body): ApiJson<PatchUserBody>,
) -> ApiResult<Json<UserDto>> {
    let _guard = state.engine.accounts().begin(user_id)?;

    let password_hash = match body.password.filter(|pw| !pw.is_empty()) {
        Some(password) => Some(hash_password(password).await?),
        None => None,
    };
    // Usernames never change, so this check cannot race with the update below.
    if let Some(username) = body.username.as_deref() {
        let current = match state.store.get_user(user_id).await {
            Err(StoreError::NotFound) => return Err(ErrorCode::UserNotFound.into()),
            current => current?,
        };
        if clean_text(username) != current.username {
            return Err(ErrorCode::UsernameImmutable.into());
        }
    }
    let display_name = body.display_name.as_deref().map(clean_text);
    if display_name.as_deref() == Some("") {
        return Err(ErrorCode::UserFieldsRequired.into());
    }

    let updated = state
        .store
        .update_user(
            user_id,
            UserPatch {
                display_name: display_name.as_deref(),
                role: body.role,
                enabled: body.enabled,
                password_hash: password_hash.as_deref(),
            },
        )
        .await?;
    Ok(Json(updated))
}

pub(super) async fn delete_user(
    State(state): State<AppState>,
    admin: AdminUser,
    Path(user_id): Path<UserId>,
) -> ApiResult<StatusCode> {
    if user_id == admin.user.id {
        return Err(ApiError::new(ErrorCode::UserDeleteSelf));
    }

    // Refuses while the account has queued/running work or is the last enabled admin
    // (atomically re-verified under `pg_advisory_xact_lock(hashtext('ochi:user-admin'))`),
    // then removes Docker data first and deletes the DB row last.
    state.engine.delete_account(user_id, None).await?;

    let artifact_dir = state.artifacts.root().join(artifacts::user_prefix(user_id));
    if let Err(err) = tokio::fs::remove_dir_all(&artifact_dir).await
        && err.kind() != std::io::ErrorKind::NotFound
    {
        tracing::warn!(user_id = %user_id, error = %err, "failed to remove deleted account's artifact files");
    }
    Ok(StatusCode::NO_CONTENT)
}
