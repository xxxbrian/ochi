//! Administrator routes (`/api/v1/admin/*`): model providers and models, accounts,
//! site/search/speech settings, the plugin catalog and control-workspace extensions,
//! Docker workspaces, run telemetry and provider request traces, health, and the
//! self-updater.
//!
//! Every handler requires [`AdminUser`]. Business rules stay in `Store` /
//! `OchiEngine`; this module validates wire shapes and maps results to the DTOs the
//! Web and native admin pages consume.

use axum::extract::{DefaultBodyLimit, Extension};
use axum::routing::{get, patch, post, put};
use axum::{Json, Router};
use ochi_protocol::api::CursorPage;
use ochi_protocol::i18n::{ErrorCode, ErrorParams, Locale};

use crate::error::ApiError;
use crate::routes::speech::MAX_SPEECH_MULTIPART_BODY;
use crate::state::AppState;

mod catalog;
mod extensions;
mod images;
mod models;
mod providers;
mod settings;
mod skills;
mod telemetry;
mod updates;
mod users;
mod workspaces;

use catalog::CatalogClient;
use extensions::{
    ExtensionLock, create_admin_plugin, delete_admin_plugin, extension_proxy, list_admin_plugins,
    list_plugin_components, patch_admin_plugin,
};
use models::{
    AdminModelDto, create_model, delete_model, list_models, patch_model, save_model_order,
    test_model,
};
use providers::{
    create_provider, delete_provider, discover_provider_models, list_providers, patch_provider,
    sync_provider_models, test_provider,
};
use settings::{
    get_search, get_settings, patch_search, patch_settings, speech_test, test_search,
    test_synthesis, test_transcription,
};
use telemetry::{
    clear_requests, clear_run_requests, get_request, get_run, get_run_request, health,
    list_requests, list_run_requests, list_runs, run_stats,
};
use updates::{check_updates, get_updates, install_update, restart_update, rollback_update};
use users::{create_user, delete_user, list_users, patch_user};
use workspaces::{delete_workspace, list_workspaces, manage_workspace};

const EXTENSION_BODY_MAX_BYTES: usize = 4 << 20;

/// Mounts every `/api/v1/admin/*` route except client releases.
pub fn router() -> Router<AppState> {
    router_with_catalog(CatalogClient::default())
}

fn router_with_catalog(catalog: CatalogClient) -> Router<AppState> {
    let mut router = Router::new()
        // Providers
        .route(
            "/api/v1/admin/providers",
            get(list_providers).post(create_provider),
        )
        .route(
            "/api/v1/admin/providers/{id}",
            patch(patch_provider).delete(delete_provider),
        )
        .route("/api/v1/admin/providers/{id}/test", post(test_provider))
        .route(
            "/api/v1/admin/providers/{id}/models",
            get(discover_provider_models),
        )
        .route(
            "/api/v1/admin/providers/{id}/sync",
            post(sync_provider_models),
        )
        .route(
            "/api/v1/admin/providers/{id}/metadata/refresh",
            post(catalog::refresh_provider_metadata),
        )
        .route(
            "/api/v1/admin/catalog/providers",
            get(catalog::browse_providers),
        )
        .route("/api/v1/admin/catalog/models", get(catalog::search_models))
        .route(
            "/api/v1/admin/catalog/resolve",
            get(catalog::resolve_metadata),
        )
        // Models
        .route("/api/v1/admin/models", get(list_models).post(create_model))
        .route("/api/v1/admin/models/order", put(save_model_order))
        .route(
            "/api/v1/admin/models/{id}",
            patch(patch_model).delete(delete_model),
        )
        .route("/api/v1/admin/models/{id}/test", post(test_model))
        .route(
            "/api/v1/admin/models/{id}/catalog",
            post(catalog::apply_model_catalog),
        )
        // Users
        .route("/api/v1/admin/users", get(list_users).post(create_user))
        .route(
            "/api/v1/admin/users/{id}",
            patch(patch_user).delete(delete_user),
        )
        // Settings, search and speech
        .route(
            "/api/v1/admin/settings",
            get(get_settings).patch(patch_settings),
        )
        .route("/api/v1/admin/search", get(get_search).patch(patch_search))
        .route("/api/v1/admin/search/test", post(test_search))
        .route(
            "/api/v1/admin/speech/test",
            post(speech_test).layer(DefaultBodyLimit::max(MAX_SPEECH_MULTIPART_BODY)),
        )
        .route("/api/v1/admin/speech/test-synthesis", post(test_synthesis))
        .route(
            "/api/v1/admin/speech/test-transcription",
            post(test_transcription).layer(DefaultBodyLimit::max(MAX_SPEECH_MULTIPART_BODY)),
        )
        // Plugins
        .route(
            "/api/v1/admin/plugins",
            get(list_admin_plugins).post(create_admin_plugin),
        )
        .route(
            "/api/v1/admin/plugins/components",
            get(list_plugin_components),
        )
        .route(
            "/api/v1/admin/plugins/{id}",
            patch(patch_admin_plugin).delete(delete_admin_plugin),
        )
        // Workspaces
        .route("/api/v1/admin/workspaces", get(list_workspaces))
        .route(
            "/api/v1/admin/workspaces/{id}",
            axum::routing::delete(delete_workspace),
        )
        .route(
            "/api/v1/admin/workspaces/{id}/{action}",
            post(manage_workspace),
        )
        // Telemetry
        .route("/api/v1/admin/health", get(health))
        .route("/api/v1/admin/runs", get(list_runs))
        .route("/api/v1/admin/runs/stats", get(run_stats))
        .route("/api/v1/admin/runs/{id}", get(get_run))
        .route(
            "/api/v1/admin/runs/{id}/requests",
            get(list_run_requests).delete(clear_run_requests),
        )
        .route(
            "/api/v1/admin/runs/{id}/requests/{trace_id}",
            get(get_run_request),
        )
        .route(
            "/api/v1/admin/requests",
            get(list_requests).delete(clear_requests),
        )
        .route("/api/v1/admin/requests/{id}", get(get_request))
        // Self-update
        .route("/api/v1/admin/updates", get(get_updates))
        .route("/api/v1/admin/updates/check", post(check_updates))
        .route("/api/v1/admin/updates/install", post(install_update))
        .route("/api/v1/admin/updates/apply", post(install_update))
        .route("/api/v1/admin/updates/rollback", post(rollback_update))
        .route("/api/v1/admin/updates/restart", post(restart_update));

    // Control-workspace extension proxy (skills and MCP servers).
    for kind in ["skills", "mcp"] {
        router = router
            .route(
                &format!("/api/v1/admin/{kind}"),
                get(extension_proxy).post(extension_proxy),
            )
            .route(
                &format!("/api/v1/admin/{kind}/{{id}}"),
                get(extension_proxy)
                    .patch(extension_proxy)
                    .delete(extension_proxy),
            )
            .route(
                &format!("/api/v1/admin/{kind}/{{id}}/test"),
                post(extension_proxy),
            );
    }
    router
        .route("/api/v1/admin/skills/{id}/install", post(skills::prepare))
        .layer(DefaultBodyLimit::max(EXTENSION_BODY_MAX_BYTES))
        .layer(Extension(catalog))
        .layer(Extension(ExtensionLock::default()))
}

// ── Shared helpers ────────────────────────────────────────────────────────────

fn localized(code: ErrorCode, params: Option<&ErrorParams>, locale: Locale) -> String {
    code.format(locale, params)
}

/// Logs an unexpected failure and answers `InternalError`.
fn internal(context: &str, err: &dyn std::error::Error) -> ApiError {
    tracing::error!(error = %err, "{context}");
    ApiError::new(ErrorCode::InternalError)
}

fn clean_text(raw: &str) -> String {
    raw.trim().to_owned()
}

fn page<T>(items: Vec<T>) -> Json<CursorPage<T>> {
    Json(CursorPage {
        items,
        next_cursor: None,
    })
}
