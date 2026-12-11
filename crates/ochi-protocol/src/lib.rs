//! Shared protocol, domain state machines, IDs, `/api/v1` DTOs, `/api/v1/ws`
//! realtime frames, localized error codes, and workspace/bot metadata for Ochi.
//!
//! By default this crate has no async-runtime, database, or UI dependencies and
//! compiles cleanly for both native targets and `wasm32-unknown-unknown`. The
//! `sqlx` feature adds the PostgreSQL column mappings the store decodes with.

pub mod api;
pub mod bots;
pub mod domain;
pub mod i18n;
pub mod ids;
pub mod routine;
#[cfg(feature = "sqlx")]
pub mod sql;
pub mod tools;
pub mod ws;

pub const APP_ID: &str = "co.bojin.ochi";
pub const APP_NAME: &str = "Ochi";
