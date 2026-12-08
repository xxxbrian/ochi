//! Static metadata and pure protocol/domain helper module (`OchiInfo`).

use std::str::FromStr;

use chrono::{DateTime, Utc};
use nsh_core::prelude::*;
use ochi_client_core::domain_helpers::{
    ClientUiPreferences, MentionCandidate, MentionQuery, PlatformSpeechCapabilities,
    append_dictation, apply_mention, chunk_speech_markdown, classify_file, context_label,
    download_url, export_transcript_markdown, file_extension, file_language, file_type_label,
    filter_mentions, format_bytes, format_wall_time, is_raster_image, is_same_origin,
    mention_query, mention_spans, opens_in_dock, parse_csv, parse_delimited, parse_peer_reply,
    preview_next_routine_run, resolve_chat_model, resolve_dictation_source, resolve_effort,
    split_handoff, validate_routine_schedule,
};
use ochi_client_core::presentation::{
    effort_label, format_step_duration, public_web_url, tool_info, website_info,
};
use ochi_protocol::api::{MessageDto, ModelDto};
use ochi_protocol::bots::{
    BOT_AVATAR_EYES, BOT_AVATAR_VIEWBOX, BOT_COLOR_KEYS, BOT_SHAPE_KEYS, BotAvatarChoice,
    group_avatar_layout,
};
use ochi_protocol::domain::{DictationMode, RoutineSchedule, SpeechSettings};
use ochi_protocol::i18n::{ErrorCode, Locale};
use ochi_protocol::ids::{AssistantId, ModelId};
use ochi_protocol::ws::WS_PROTOCOL_VERSION;
use serde::Serialize;

use crate::{from_json, from_name, js_u64, now_utc, parse_optional, to_json};

fn parse_locale(tag: Option<String>) -> Locale {
    tag.as_deref().map_or(Locale::En, Locale::negotiate)
}

#[derive(Debug, Serialize)]
struct FileInfoDto {
    kind: ochi_client_core::domain_helpers::FileKind,
    extension: String,
    language: &'static str,
    type_label: String,
    is_raster_image: bool,
    opens_in_dock: bool,
}

#[derive(Debug, Serialize)]
struct GroupAvatarLayoutJson<M> {
    scale: f32,
    shown: Vec<GroupAvatarShownJson<M>>,
    more: usize,
}

#[derive(Debug, Serialize)]
struct GroupAvatarShownJson<M> {
    member: M,
    slot: ochi_protocol::bots::GroupAvatarSlot,
}

#[derive(Debug, Serialize)]
struct RoutineValidationJson {
    valid: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

#[derive(Debug, Serialize)]
struct RoutinePreviewJson {
    #[serde(skip_serializing_if = "Option::is_none")]
    next_run_utc: Option<DateTime<Utc>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    wall_time: Option<String>,
}

#[derive(Debug, Serialize)]
struct ApplyMentionJson {
    text: String,
    caret_byte: usize,
}

#[derive(Debug, Serialize)]
struct SplitHandoffJson {
    body: String,
    excerpts: Vec<ochi_client_core::domain_helpers::HandoffExcerpt>,
}

/// Static metadata and pure protocol/domain helpers exported as `OchiInfo`.
#[module]
#[derive(Debug)]
pub struct OchiInfo;

#[module]
impl OchiInfo {
    /// Application display name (`"Ochi"`).
    pub fn app_name() -> String {
        ochi_protocol::APP_NAME.to_owned()
    }

    /// Realtime WebSocket protocol version spoken with `/api/v1/ws`.
    pub fn ws_protocol_version() -> u32 {
        u32::from(WS_PROTOCOL_VERSION)
    }

    /// JSON metadata for Bot avatar shapes, colors, and bar-eye geometry.
    pub fn bot_avatar_catalog() -> String {
        #[derive(Serialize)]
        struct Catalog {
            viewbox: &'static str,
            shapes: &'static [&'static str],
            colors: &'static [&'static str],
            eyes: Eyes,
        }
        #[derive(Serialize)]
        struct Eyes {
            width: f32,
            height: f32,
            left_cx: f32,
            right_cx: f32,
            cy: f32,
            rx: f32,
        }
        to_json(&Catalog {
            viewbox: BOT_AVATAR_VIEWBOX,
            shapes: BOT_SHAPE_KEYS,
            colors: BOT_COLOR_KEYS,
            eyes: Eyes {
                width: BOT_AVATAR_EYES.width,
                height: BOT_AVATAR_EYES.height,
                left_cx: BOT_AVATAR_EYES.left_cx,
                right_cx: BOT_AVATAR_EYES.right_cx,
                cy: BOT_AVATAR_EYES.cy,
                rx: BOT_AVATAR_EYES.rx,
            },
        })
    }

    /// Resolves a deterministic Bot avatar `"shape:color"` from an assistant UUID
    /// and optional stored override.
    pub fn resolve_bot_avatar(bot_id: String, stored: Option<String>) -> String {
        match AssistantId::from_str(&bot_id) {
            Ok(id) => BotAvatarChoice::resolve(id, stored.as_deref()).format(),
            Err(_) => BotAvatarChoice::parse(stored.as_deref().unwrap_or(""))
                .map_or_else(|| "orb:blue".to_owned(), |c| c.format()),
        }
    }

    /// Computes stacked group avatar layout from a JSON array of arbitrary member payloads.
    pub fn group_avatar_layout(members_json: String) -> Result<String, JsError> {
        let members: Vec<serde_json::Value> = from_json("group members", &members_json)?;
        let layout = group_avatar_layout(&members);
        Ok(to_json(&GroupAvatarLayoutJson {
            scale: layout.scale,
            shown: layout
                .shown
                .into_iter()
                .map(|(member, slot)| GroupAvatarShownJson { member, slot })
                .collect(),
            more: layout.more,
        }))
    }

    /// Formats a byte count into a human-readable label (`"1.5 MB"`).
    pub fn format_bytes(bytes: f64) -> String {
        format_bytes(js_u64(bytes))
    }

    /// Classifies a file by name and MIME type, returning JSON `FileInfoDto`.
    pub fn classify_file(name: String, mime_type: String) -> String {
        to_json(&FileInfoDto {
            kind: classify_file(&name, &mime_type),
            extension: file_extension(&name),
            language: file_language(&name),
            type_label: file_type_label(&name, &mime_type),
            is_raster_image: is_raster_image(&name, &mime_type),
            opens_in_dock: opens_in_dock(&name, &mime_type),
        })
    }

    /// Appends `?download=1` (or `&download=1`) to an artifact URL safely.
    pub fn download_url(url: String) -> String {
        download_url(&url)
    }

    /// Checks whether `target` shares scheme, host and port with `base`.
    pub fn is_same_origin(target: String, base: String) -> bool {
        is_same_origin(&target, &base)
    }

    /// Parses RFC 4180 CSV text into a JSON `string[][]` matrix.
    pub fn parse_csv(text: String) -> String {
        to_json(&parse_csv(&text))
    }

    /// Parses delimiter-separated text (CSV/TSV) into a JSON `string[][]` matrix.
    pub fn parse_delimited(text: String, delimiter: String) -> String {
        let sep = delimiter.chars().next().unwrap_or(',');
        to_json(&parse_delimited(&text, sep))
    }

    /// Splits Markdown reply prose into bounded TTS chunks (JSON `string[]`).
    pub fn chunk_speech_markdown(markdown: String, max_chars: Option<u32>) -> String {
        let limit = max_chars.map_or(
            ochi_client_core::domain_helpers::MAX_SPEECH_TEXT_CHARACTERS,
            |n| usize::try_from(n).unwrap_or(2_000),
        );
        to_json(&chunk_speech_markdown(&markdown, limit))
    }

    /// Appends a transcribed dictation snippet to a composer draft cleanly.
    pub fn append_dictation(draft: String, transcript: String) -> String {
        append_dictation(&draft, &transcript)
    }

    /// Resolves the effective dictation pipeline (`"system"`, `"server"`, `"unavailable"`).
    pub fn resolve_dictation_source(
        mode: String,
        server_dictation_enabled: bool,
        system_dictation_available: bool,
        microphone_recording_available: bool,
    ) -> Result<String, JsError> {
        let mode: DictationMode = from_name("dictation mode", mode)?;
        let server_settings = SpeechSettings {
            dictation_enabled: server_dictation_enabled,
            ..SpeechSettings::default()
        };
        let resolved = resolve_dictation_source(
            mode,
            PlatformSpeechCapabilities {
                system_dictation_available,
                microphone_recording_available,
            },
            &server_settings,
        );
        Ok(resolved.as_str().to_owned())
    }

    /// Resolves the active chat model from a `thread_kind` (`"direct"`, `"bot_direct"`, `"bot_group"`),
    /// JSON `ModelDto[]` array, and optional preferred model ID, returning the chosen `ModelDto` JSON or `"null"`.
    pub fn resolve_chat_model(
        thread_kind: String,
        models_json: String,
        preferred_id: Option<String>,
    ) -> Result<String, JsError> {
        let kind = from_name("thread kind", thread_kind)?;
        let models: Vec<ModelDto> = from_json("models", &models_json)?;
        let preferred: Option<ModelId> = parse_optional("model id", preferred_id.as_deref())?;
        Ok(to_json(&resolve_chat_model(kind, &models, preferred)))
    }

    /// Resolves effective reasoning effort for a serialized `ModelDto`.
    pub fn resolve_effort(
        model_json: String,
        preferred_effort: Option<String>,
    ) -> Result<String, JsError> {
        let model: ModelDto = from_json("model", &model_json)?;
        Ok(resolve_effort(&model, preferred_effort.as_deref()).to_owned())
    }

    /// Formats a reasoning effort key into a localized label.
    pub fn effort_label(effort: String, locale: Option<String>) -> String {
        effort_label(&effort, parse_locale(locale))
    }

    /// Formats a model context window size (`"128K"`, `"1M"`).
    pub fn context_label(tokens: f64) -> String {
        context_label(js_u64(tokens))
    }

    /// Validates a JSON `RoutineSchedule` being edited, returning `{ valid, error? }` JSON.
    pub fn validate_routine_schedule(schedule_json: String) -> String {
        let verdict = serde_json::from_str::<RoutineSchedule>(&schedule_json)
            .map_err(|_| "Invalid routine schedule payload".to_owned())
            .and_then(|schedule| {
                validate_routine_schedule(&schedule, now_utc()).map_err(|err| err.to_string())
            });
        to_json(&RoutineValidationJson {
            valid: verdict.is_ok(),
            error: verdict.err(),
        })
    }

    /// Previews the next firing instant for a JSON `RoutineSchedule`, returning
    /// `{ next_run_utc?, wall_time? }` JSON; empty while the schedule is incomplete.
    pub fn preview_next_routine_run(schedule_json: String, tz_offset_minutes: i32) -> String {
        let next = serde_json::from_str::<RoutineSchedule>(&schedule_json)
            .ok()
            .and_then(|schedule| preview_next_routine_run(&schedule, now_utc(), tz_offset_minutes));
        to_json(&RoutinePreviewJson {
            next_run_utc: next,
            wall_time: next.map(|ts| format_wall_time(ts, tz_offset_minutes)),
        })
    }

    /// Exports a conversation transcript (`MessageDto[]` JSON) as Markdown.
    pub fn export_transcript_markdown(
        title: String,
        messages_json: String,
        you: String,
        assistant: String,
    ) -> Result<String, JsError> {
        let messages: Vec<MessageDto> = from_json("messages", &messages_json)?;
        Ok(export_transcript_markdown(
            &title, &messages, &you, &assistant,
        ))
    }

    /// Translates a machine-readable `ErrorCode` in the requested locale.
    pub fn translate_error(code: String, locale: Option<String>) -> String {
        ErrorCode::from_str(&code)
            .unwrap_or(ErrorCode::InternalError)
            .format(parse_locale(locale), None)
    }

    /// Returns localized tool metadata (label, running label, family, hue, motion) as JSON.
    pub fn tool_info(tool_name: String, locale: Option<String>) -> String {
        to_json(&tool_info(&tool_name, parse_locale(locale)))
    }

    /// Formats a step duration in milliseconds (`"320ms"`, `"4.2s"`, `"1m 12s"`).
    pub fn format_step_duration(ms: f64) -> String {
        format_step_duration(js_u64(ms))
    }

    /// Splits a Bot handoff message into `{ body, excerpts }` JSON.
    pub fn split_handoff(content: String) -> String {
        let (body, excerpts) = split_handoff(&content);
        to_json(&SplitHandoffJson { body, excerpts })
    }

    /// Parses a Bot peer reply wrapper, returning JSON or `"null"`.
    pub fn parse_peer_reply(content: String) -> String {
        to_json(&parse_peer_reply(&content))
    }

    /// Detects an active `@mention` query at UTF-8 byte offset `caret_byte`.
    pub fn mention_query(text: String, caret_byte: u32) -> String {
        let idx = usize::try_from(caret_byte).unwrap_or(usize::MAX);
        to_json(&mention_query(&text, idx))
    }

    /// Filters group `@mention` candidates JSON for `query`.
    pub fn filter_mentions(
        candidates_json: String,
        query: String,
        everyone_label: String,
    ) -> Result<String, JsError> {
        let candidates: Vec<MentionCandidate> = from_json("mention candidates", &candidates_json)?;
        Ok(to_json(&filter_mentions(
            &candidates,
            &query,
            &everyone_label,
        )))
    }

    /// Applies a chosen `@mention` to `text`, returning `{ text, caret_byte }` JSON.
    pub fn apply_mention(
        text: String,
        query_json: String,
        name: String,
    ) -> Result<String, JsError> {
        let query: MentionQuery = from_json("mention query", &query_json)?;
        let (text, caret_byte) = apply_mention(&text, &query, &name);
        Ok(to_json(&ApplyMentionJson { text, caret_byte }))
    }

    /// Splits a group message into plain text and highlighted `@mention` spans JSON.
    pub fn mention_spans(text: String, names_json: String) -> Result<String, JsError> {
        let names: Vec<String> = from_json("member names", &names_json)?;
        let refs: Vec<&str> = names.iter().map(String::as_str).collect();
        Ok(to_json(&mention_spans(&text, &refs)))
    }

    /// Validates a public HTTP(S) URL for safe linking/display; returns `null` if unsafe.
    pub fn public_web_url(raw: String) -> Option<String> {
        public_web_url(&raw)
    }

    /// Extracts validated website display info (host, monogram, hue) as JSON.
    pub fn website_info(raw_url: String) -> String {
        to_json(&website_info(&raw_url))
    }

    /// Returns default client UI preferences JSON.
    pub fn default_ui_preferences() -> String {
        to_json(&ClientUiPreferences::default())
    }
}
