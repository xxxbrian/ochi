//! Platform-independent, pure-Rust client engine for Ochi.
//!
//! Replaces the TypeScript state machine under `shared/conversation/` and
//! `shared/*.ts` with one strongly typed, zero-drift deterministic core that
//! compiles cleanly for both native targets and `wasm32-unknown-unknown`.
//!
//! Modules:
//! - [`controller`]: strict `OwnerKey` isolation, generation/revision guards,
//!   reconciliation of HTTP snapshots / `ThreadHeadDto` / queues / WS frames,
//!   in-place new-thread adoption, and mid-run instruction receipt tracking.
//! - [`stream`]: realtime `/api/v1/ws` `ServerFrame` reducer into `RunViewState`,
//!   sequence gap detection (`StreamAction::NeedsSnapshot`), status predicates,
//!   and on-demand historical run detail handoff.
//! - [`presentation`]: chronological transcript projection, `bot_process_visible`
//!   filtering, transcript folding (`plan_transcript` / `stabilise_transcript`),
//!   consecutive tool-row grouping (`group_process_entries`), rolling process
//!   headers (`describe_header`), tool catalog & motion metadata, validated web
//!   search sources, entry timing clocks, and reasoning effort labels.
//! - [`domain_helpers`]: calendar-day session bucketing, optimistic serialized
//!   `PreferencesQueue`, model resolution & bot picker exclusion, Markdown
//!   read-aloud speech chunker, dictation mode resolution, file classification,
//!   RFC 4180 CSV parser, Markdown transcript export, bot `@mention`/decision
//!   helpers, and routine schedule validation/preview.
//! - [`view_model`]: compact `Serialize` view-model DTOs ready to cross the
//!   `ochi-client-nshm` boundary into the thin TSX shell.
//! - [`copy`]: localized three-language (`en`, `zh-CN`, `zh-TW`) client copy.

pub mod controller;
pub mod copy;
pub mod domain_helpers;
pub mod presentation;
pub mod stream;
pub mod view_model;

pub use ochi_protocol;
