//! HTTP & WebSocket route assembly for `ochi-server`.
//!
//! Each feature owns one module: `auth`, `threads`, `ws`, `files`, `computer`, `speech`
//! (core delivery), `bots`, `routines`, `projects`, `memories`, `plugins` (account
//! features), and `releases` / `admin` (client publishing and administration).

pub mod admin;
pub mod auth;
pub mod bots;
pub mod computer;
pub mod files;
pub mod memories;
pub mod plugins;
pub mod projects;
pub mod releases;
pub mod routines;
pub mod speech;
pub mod threads;
pub mod util;
pub mod ws;

use axum::Router;
use axum::middleware::from_fn;

use crate::error::localize_errors;
use crate::state::AppState;
use crate::webui;

/// Assembles the complete Axum router bound to `state`.
pub fn build_router(state: AppState) -> Router {
    let max_file_bytes = state.max_file_bytes;

    Router::new()
        .merge(auth::router())
        .merge(threads::router())
        .merge(ws::router())
        .merge(files::router(max_file_bytes))
        .merge(computer::router())
        .merge(speech::router())
        .merge(bots::router())
        .merge(routines::router())
        .merge(projects::router(max_file_bytes))
        .merge(memories::router())
        .merge(plugins::router())
        .merge(releases::router(max_file_bytes))
        .merge(admin::router())
        .fallback(webui::web_fallback)
        .layer(from_fn(localize_errors))
        .with_state(state)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Axum panics at registration time on overlapping routes, so merely assembling every
    /// feature router (without state or fallback) proves no two modules collide.
    #[test]
    fn feature_routers_register_without_conflicts() {
        let max_file_bytes = 1 << 20;
        let _router: Router<AppState> = Router::new()
            .merge(auth::router())
            .merge(threads::router())
            .merge(ws::router())
            .merge(files::router(max_file_bytes))
            .merge(computer::router())
            .merge(speech::router())
            .merge(bots::router())
            .merge(routines::router())
            .merge(projects::router(max_file_bytes))
            .merge(memories::router())
            .merge(plugins::router())
            .merge(releases::router(max_file_bytes))
            .merge(admin::router());
    }
}
