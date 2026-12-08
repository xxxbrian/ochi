//! NSH mixed-mode native module (`ochi/core`) exposing Ochi's Rust protocol,
//! client engine (`ochi-client-core`), secure auth storage, and bounded
//! microphone recorder to the thin TSX view shell (`app/`).

// `#[class]` generates `unsafe impl Trace` for JS GC tracing, and JS FFI entry
// points decode owned `String` / `Option<String>` values across the boundary.
#![allow(unsafe_code, clippy::needless_pass_by_value)]

mod android_updates;
mod audio_recorder;
mod desktop_export;
mod engines;
mod info;
mod ios_switch;
mod pdf_reader;
mod secure_auth;

pub use audio_recorder::AudioRecorder;
pub use engines::{ConversationEngine, PreferencesEngine};
pub use info::OchiInfo;
pub use ios_switch::IosSwitch;
pub use pdf_reader::PdfReader;
pub use secure_auth::SecureAuth;

use std::fmt::Display;
use std::str::FromStr;

use chrono::{DateTime, Utc};
use nsh_core::prelude::*;
#[allow(unused_imports)]
use nsh_extra as _;
use serde::Serialize;
use serde::de::DeserializeOwned;

/// The current time on the host's clock.
fn now_utc() -> DateTime<Utc> {
    #[allow(clippy::cast_possible_truncation)]
    let millis = nsh_core::time::unix_ms() as i64;
    // Only a clock set beyond chrono's range of some 262,000 years falls back.
    DateTime::from_timestamp_millis(millis).unwrap_or_default()
}

/// Counts, epochs and write ids cross as JS numbers; `as` saturates anything else.
#[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
pub(crate) const fn js_u64(value: f64) -> u64 {
    value as u64
}

/// Serializes a value this crate built for JS.
#[allow(clippy::expect_used, reason = "owned view types always serialize")]
fn to_json<T: Serialize + ?Sized>(value: &T) -> String {
    serde_json::to_string(value).expect("view types serialize")
}

/// Decodes a JSON argument from JS, throwing a `TypeError` naming `what` when it is not one.
fn from_json<T: DeserializeOwned>(what: &str, json: &str) -> Result<T, JsError> {
    serde_json::from_str(json).map_err(|error| invalid(what, &error))
}

/// Decodes the wire name of an enum variant passed as a plain JS string.
fn from_name<T: DeserializeOwned>(what: &str, name: String) -> Result<T, JsError> {
    serde_json::from_value(serde_json::Value::String(name)).map_err(|error| invalid(what, &error))
}

/// Parses an id argument from JS.
fn parse_arg<T>(what: &str, raw: &str) -> Result<T, JsError>
where
    T: FromStr,
    T::Err: Display,
{
    raw.parse().map_err(|error| invalid(what, &error))
}

/// [`parse_arg`] for an argument that may be `null`.
fn parse_optional<T>(what: &str, raw: Option<&str>) -> Result<Option<T>, JsError>
where
    T: FromStr,
    T::Err: Display,
{
    raw.map(|raw| parse_arg(what, raw)).transpose()
}

fn invalid(what: &str, error: &dyn Display) -> JsError {
    JsError::Type(format!("invalid {what}: {error}"))
}

/// Registers the `ochi/core` native module consumed by `app/`.
#[native_module("ochi/core")]
fn native(registry: &mut Registry) {
    registry
        .register::<desktop_export::DesktopExport>()
        .module::<android_updates::AndroidUpdater>()
        .module::<OchiInfo>()
        .module::<SecureAuth>()
        .module::<IosSwitch>()
        .class::<ConversationEngine>()
        .class::<PreferencesEngine>()
        .class::<AudioRecorder>()
        .class::<PdfReader>();
}

/// Registers app-owned iOS UIKit native components (`ochi.iosSwitch`).
#[native_components(ios)]
fn components(components: &nsh_platform_ios::Components) {
    ios_switch::register_components(components);
}

#[cfg(test)]
mod tests {
    use super::*;
    use ochi_protocol::ids::ThreadId;
    use serde_json::Value;

    type TestResult = Result<(), JsError>;

    fn json(text: &str) -> Result<Value, JsError> {
        from_json("output", text)
    }

    fn missing(what: &str) -> JsError {
        JsError::Error(format!("no {what}"))
    }

    #[test]
    fn info_helpers_cover_core_protocol_contracts() -> TestResult {
        assert_eq!(OchiInfo::app_name(), "Ochi");
        assert_eq!(OchiInfo::ws_protocol_version(), 1);
        assert_eq!(OchiInfo::format_bytes(1536.0), "1.5 KB");

        let csv = json(&OchiInfo::parse_csv("a,b\n1,\"2,3\"".to_owned()))?;
        assert_eq!(csv, serde_json::json!([["a", "b"], ["1", "2,3"]]));

        let chunks: Vec<String> = from_json(
            "chunks",
            &OchiInfo::chunk_speech_markdown(
                "Hello world.\n\n```rust\nfn main() {}\n```\n\nSecond paragraph.".to_owned(),
                Some(200),
            ),
        )?;
        assert_eq!(chunks, ["Hello world.\n\nSecond paragraph."]);

        for (mode, source) in [("auto", "system"), ("server", "server")] {
            assert_eq!(
                OchiInfo::resolve_dictation_source(mode.to_owned(), true, true, true)?,
                source
            );
        }

        let schedule = json(&OchiInfo::validate_routine_schedule(
            r#"{"recurrence":"interval","interval_minutes":30}"#.to_owned(),
        ))?;
        assert_eq!(schedule["valid"], true);
        Ok(())
    }

    #[test]
    fn malformed_arguments_throw_instead_of_reading_as_empty() -> TestResult {
        assert!(OchiInfo::mention_spans(String::new(), "{".to_owned()).is_err());
        let mut conv = ConversationEngine::new("http://localhost".to_owned(), None, None)?;
        assert!(conv.apply_ws_frame("{}".to_owned()).is_err());
        assert!(
            conv.select_thread("http://localhost".to_owned(), None, "nope".to_owned())
                .is_err()
        );
        Ok(())
    }

    #[test]
    fn conversation_and_preferences_engines_round_trip_json() -> TestResult {
        let mut conv = ConversationEngine::new(
            "https://ochi.example.com".to_owned(),
            None,
            Some("zh-CN".to_owned()),
        )?;
        assert_eq!(conv.locale(), "zh-CN");
        let tid = ThreadId::new_v4();
        assert!(conv.select_thread(
            "https://ochi.example.com".to_owned(),
            None,
            tid.to_string()
        )?);
        let vm = json(&conv.view_model())?;
        assert_eq!(vm["thread_id"], tid.to_string());
        assert_eq!(vm["loading"], true);

        let mut prefs = PreferencesEngine::new(None, Some("zh-TW".to_owned()))?;
        prefs.update_ui(r#"{"look":"quiet","density":"comfortable"}"#.to_owned())?;
        let pvm = json(&prefs.view_model())?;
        assert_eq!(pvm["ui"]["look"], "quiet");
        assert_eq!(pvm["ui"]["density"], "comfortable");
        assert_eq!(pvm["resolved_locale"], "zh-TW");
        Ok(())
    }

    #[test]
    fn conversation_engine_preserves_attachment_only_message_across_reload() -> TestResult {
        let origin = "http://127.0.0.1:18250".to_owned();
        let tid = ThreadId::new_v4();
        let aid = "01945f00-0000-7000-8000-000000000001";
        let mid = "01945f00-0000-7000-8000-000000000002";
        let rid = "01945f00-0000-7000-8000-000000000003";
        let now = "2026-12-09T16:00:00Z";
        let artifact_json = format!(
            r#"[{{"id":"{aid}","name":"qa-version-notes.txt","path":"/data/files/uploads/{aid}/qa-version-notes.txt","mime_type":"text/plain","size":65,"url":"/api/v1/artifacts/{aid}/content","created_at":"{now}","version":1}}]"#
        );

        let mut conv = ConversationEngine::new(origin.clone(), None, Some("en".to_owned()))?;
        assert!(conv.select_thread(origin.clone(), None, tid.to_string())?);
        let guard = conv
            .begin_send(
                "msg-1".to_owned(),
                String::new(),
                Some(artifact_json.clone()),
            )?
            .ok_or_else(|| missing("send guard"))?;
        let optimistic = json(&conv.view_model())?;
        assert_eq!(optimistic["messages"].as_array().map(Vec::len), Some(1));
        assert_eq!(optimistic["messages"][0]["attachments"][0]["id"], aid);
        assert!(guard.contains("generation"));

        // Reload into a fresh ConversationEngine from server JSON.
        let mut reloaded = ConversationEngine::new(origin.clone(), None, Some("en".to_owned()))?;
        assert!(reloaded.select_thread(origin, None, tid.to_string())?);
        let rguard = reloaded
            .begin_refresh(true)
            .ok_or_else(|| missing("refresh guard"))?;
        let head_json = format!(
            r#"{{"thread":{{"id":"{tid}","kind":"direct","title":"","title_source":"pending","effort":"","workspace_path":"","computer_enabled":false,"memory_enabled":true,"created_at":"{now}","updated_at":"{now}","latest_run_status":"completed","queued_count":0}},"latest_run":{{"run_id":"{rid}","seq":1,"status":"completed","updated_at":"{now}"}},"history_revision":"{now}","queue_revision":""}}"#
        );
        let plan = json(&reloaded.reconcile_head(rguard.clone(), head_json, true)?)?;
        assert_eq!(plan["fetch_messages"], true);

        let messages_json = format!(
            r#"[{{"id":"{mid}","thread_id":"{tid}","run_id":"{rid}","role":"user","content":"","attachments":{artifact_json},"origin":{{"origin":"human"}},"run_status":"completed","step_count":0,"has_reasoning":false,"has_process":false,"created_at":"{now}"}}]"#
        );
        assert!(reloaded.apply_messages(rguard, messages_json)?);

        let vm = json(&reloaded.view_model())?;
        assert_eq!(vm["messages"].as_array().map(Vec::len), Some(1));
        assert_eq!(vm["messages"][0]["id"], mid);
        assert_eq!(vm["messages"][0]["answer_text"], "");
        assert_eq!(
            vm["messages"][0]["attachments"][0]["name"],
            "qa-version-notes.txt"
        );
        Ok(())
    }
}
