//! Platform-independent domain helpers:
//! - Calendar-day session bucketing (pinned first, then Today / Yesterday / Last 7 Days / Last 30 Days / Older)
//! - Optimistic serialized [`PreferencesQueue`] (account + local client UI preferences)
//! - Model ordering, fallback resolution, and bot model-picker exclusion
//! - Speech read-aloud Markdown chunker (1..=2000 Unicode chars) & dictation mode resolver
//! - File classification, RFC 4180 CSV/TSV parser, human byte formatting, same-origin check & Markdown transcript export
//! - Bot group `@mention` / reply target / waiting-decision / approval / handoff / peer-reply helpers
//! - Routine schedule validation & next-run preview helpers

use std::collections::{BTreeMap, HashSet};

use chrono::{DateTime, Datelike, Duration, NaiveDate, NaiveTime, TimeZone, Timelike, Utc};
use ochi_protocol::api::{MessageDto, ModelDto, ThreadDto, UpdatePreferencesRequest};
use ochi_protocol::domain::{
    ArtifactDto, DecisionOutcome, DictationMode, MessageRole, ModelKind, RoutineSchedule,
    RunDecision, RunStatus, SpeechSettings, ThreadKind, UserPreferences, WaitKind,
};
use ochi_protocol::i18n::{LanguagePreference, Locale};
use ochi_protocol::ids::{AssistantId, ModelId, UserId};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use url::Url;

use crate::copy::{ClientCopyKey, format_copy, iso_weekday_short};
use crate::presentation::tool_label_key;

// ── 1. Calendar-Day Session Bucketing ─────────────────────────────────────────

/// Sidebar session bucket ordered chronologically after pinned threads.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SessionBucketKey {
    Pinned,
    Today,
    Yesterday,
    Last7Days,
    Last30Days,
    Older,
}

/// One non-empty sidebar bucket of threads/sessions.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SessionBucket<T> {
    pub key: SessionBucketKey,
    pub items: Vec<T>,
}

/// Buckets threads with pinned sessions first, followed by calendar-day groups:
/// `Today`, `Yesterday`, `Last7Days`, `Last30Days`, and `Older`.
///
/// `utc_offset_minutes` shifts timestamps into the viewer's local calendar day
/// (e.g., `-420` for PDT, `480` for UTC+8) without requiring an OS timezone DB
/// so it works identically on native and `wasm32-unknown-unknown`.
pub fn bucket_sessions<T, F>(
    sessions: &[T],
    now_utc: DateTime<Utc>,
    utc_offset_minutes: i32,
    extract: F,
) -> Vec<SessionBucket<T>>
where
    T: Clone,
    F: Fn(&T) -> (DateTime<Utc>, Option<DateTime<Utc>>),
{
    let offset = Duration::minutes(i64::from(utc_offset_minutes));
    let today = (now_utc + offset).date_naive();

    let mut pinned = Vec::new();
    let mut today_items = Vec::new();
    let mut yesterday_items = Vec::new();
    let mut week_items = Vec::new();
    let mut month_items = Vec::new();
    let mut older_items = Vec::new();

    for item in sessions {
        let (updated_at, pinned_at) = extract(item);
        if pinned_at.is_some() {
            pinned.push(item.clone());
            continue;
        }
        let item_day = (updated_at + offset).date_naive();
        let days_ago = today.signed_duration_since(item_day).num_days();
        if days_ago <= 0 {
            today_items.push(item.clone());
        } else if days_ago == 1 {
            yesterday_items.push(item.clone());
        } else if days_ago <= 6 {
            week_items.push(item.clone());
        } else if days_ago <= 29 {
            month_items.push(item.clone());
        } else {
            older_items.push(item.clone());
        }
    }

    let ordered = [
        (SessionBucketKey::Pinned, pinned),
        (SessionBucketKey::Today, today_items),
        (SessionBucketKey::Yesterday, yesterday_items),
        (SessionBucketKey::Last7Days, week_items),
        (SessionBucketKey::Last30Days, month_items),
        (SessionBucketKey::Older, older_items),
    ];

    ordered
        .into_iter()
        .filter(|(_, items)| !items.is_empty())
        .map(|(key, items)| SessionBucket { key, items })
        .collect()
}

/// Convenience wrapper for bucketing [`ThreadDto`] lists directly.
pub fn bucket_threads(
    threads: &[ThreadDto],
    now_utc: DateTime<Utc>,
    utc_offset_minutes: i32,
) -> Vec<SessionBucket<ThreadDto>> {
    bucket_sessions(threads, now_utc, utc_offset_minutes, |t| {
        (t.updated_at, t.pinned_at)
    })
}

// ── 2. Optimistic Serialized Preferences Queue ────────────────────────────────

/// Light / dark / system color-scheme preference.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AppearanceMode {
    #[default]
    System,
    Light,
    Dark,
}

/// Visual look (`mono` default, `quiet` Rakazo-inspired look).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LookStyle {
    #[default]
    Mono,
    Quiet,
}

/// Information density scale.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DensityMode {
    Compact,
    #[default]
    Default,
    Comfortable,
}

/// Client-side UI preferences layered beside server-persisted [`UserPreferences`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ClientUiPreferences {
    pub appearance: AppearanceMode,
    pub look: LookStyle,
    /// Text scale percentage clamped to `85..=125` (default `100`).
    pub font_scale_pct: u16,
    pub density: DensityMode,
    pub reduced_motion: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preferred_effort: Option<String>,
}

impl Default for ClientUiPreferences {
    fn default() -> Self {
        Self {
            appearance: AppearanceMode::System,
            look: LookStyle::Mono,
            font_scale_pct: 100,
            density: DensityMode::Default,
            reduced_motion: false,
            preferred_effort: None,
        }
    }
}

/// Patch applied to [`ClientUiPreferences`].
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ClientUiPreferencesPatch {
    pub appearance: Option<AppearanceMode>,
    pub look: Option<LookStyle>,
    pub font_scale_pct: Option<u16>,
    pub density: Option<DensityMode>,
    pub reduced_motion: Option<bool>,
    pub preferred_effort: Option<Option<String>>,
}

impl ClientUiPreferences {
    /// Applies a partial patch, clamping `font_scale_pct` to `85..=125`.
    pub fn apply_patch(&mut self, patch: &ClientUiPreferencesPatch) {
        if let Some(v) = patch.appearance {
            self.appearance = v;
        }
        if let Some(v) = patch.look {
            self.look = v;
        }
        if let Some(v) = patch.font_scale_pct {
            self.font_scale_pct = v.clamp(85, 125);
        }
        if let Some(v) = patch.density {
            self.density = v;
        }
        if let Some(v) = patch.reduced_motion {
            self.reduced_motion = v;
        }
        if let Some(ref v) = patch.preferred_effort {
            self.preferred_effort.clone_from(v);
        }
    }
}

/// Queued server preference patch awaiting confirmation.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct PendingPreferenceWrite {
    pub write_id: u64,
    pub epoch: u64,
    pub patch: UpdatePreferencesRequest,
}

/// Optimistic, serialized account & local preferences owner (`shared/conversation/preferences.ts`).
///
/// Server-persisted patches (`memory_enabled`, `computer_default`,
/// `preferred_model_id`, `language`, `dictation_mode`) are queued strictly one
/// at a time while computing the optimistic effective [`UserPreferences`]
/// immediately from `confirmed` + all queued patches in order.
#[derive(Debug, Clone)]
pub struct PreferencesQueue {
    user_id: Option<UserId>,
    epoch: u64,
    next_write_id: u64,
    confirmed: Option<UserPreferences>,
    pending: BTreeMap<u64, UpdatePreferencesRequest>,
    in_flight: Option<u64>,
    ui: ClientUiPreferences,
    loading: bool,
    error: Option<String>,
}

impl Default for PreferencesQueue {
    fn default() -> Self {
        Self::new(None)
    }
}

impl PreferencesQueue {
    /// Creates a new preferences queue scoped to `user_id`.
    pub fn new(user_id: Option<UserId>) -> Self {
        Self {
            user_id,
            epoch: 0,
            next_write_id: 0,
            confirmed: None,
            pending: BTreeMap::new(),
            in_flight: None,
            ui: ClientUiPreferences::default(),
            loading: false,
            error: None,
        }
    }

    pub const fn user_id(&self) -> Option<UserId> {
        self.user_id
    }

    pub const fn epoch(&self) -> u64 {
        self.epoch
    }

    pub const fn is_loading(&self) -> bool {
        self.loading
    }

    pub fn error(&self) -> Option<&str> {
        self.error.as_deref()
    }

    pub const fn ui(&self) -> &ClientUiPreferences {
        &self.ui
    }

    /// Updates local UI preferences immediately (appearance, look, font scale, density, reduced motion, effort).
    pub fn update_ui(&mut self, patch: &ClientUiPreferencesPatch) {
        self.ui.apply_patch(patch);
    }

    /// Switches active account, resetting confirmed/pending server writes and bumping `epoch`.
    pub fn set_account(&mut self, user_id: Option<UserId>) {
        if self.user_id == user_id {
            return;
        }
        self.user_id = user_id;
        self.epoch = self.epoch.saturating_add(1);
        self.confirmed = None;
        self.pending.clear();
        self.in_flight = None;
        self.loading = false;
        self.error = None;
    }

    /// Computes the optimistic effective account preferences (`confirmed` overlaid with pending writes).
    pub fn effective_account(&self) -> Option<UserPreferences> {
        let mut prefs = self.confirmed.clone()?;
        for patch in self.pending.values() {
            apply_account_patch(&mut prefs, patch);
        }
        Some(prefs)
    }

    /// Begins an initial `GET` load for the active account. Returns `Some(epoch)` when started.
    pub fn begin_load(&mut self) -> Option<u64> {
        self.user_id?;
        if self.loading {
            return None;
        }
        self.loading = true;
        self.error = None;
        Some(self.epoch)
    }

    /// Accepts loaded account preferences if `epoch` is still current.
    pub fn finish_load(&mut self, epoch: u64, prefs: UserPreferences) -> bool {
        if epoch != self.epoch {
            return false;
        }
        self.confirmed = Some(prefs);
        self.loading = false;
        self.error = None;
        true
    }

    /// Records a load failure if `epoch` is still current.
    pub fn fail_load(&mut self, epoch: u64, error: impl Into<String>) -> bool {
        if epoch != self.epoch {
            return false;
        }
        self.loading = false;
        self.error = Some(error.into());
        true
    }

    /// Enqueues an optimistic account preference patch.
    ///
    /// Returns the next serialized [`PendingPreferenceWrite`] to dispatch if no write
    /// is currently in flight.
    pub fn enqueue_account_patch(
        &mut self,
        patch: UpdatePreferencesRequest,
    ) -> Option<PendingPreferenceWrite> {
        self.user_id?;
        self.next_write_id = self.next_write_id.saturating_add(1);
        let write_id = self.next_write_id;
        self.pending.insert(write_id, patch);
        self.error = None;
        self.next_write_to_dispatch()
    }

    /// Returns the next queued write to dispatch if none is currently in flight.
    pub fn next_write_to_dispatch(&mut self) -> Option<PendingPreferenceWrite> {
        if self.in_flight.is_some() {
            return None;
        }
        let (&write_id, patch) = self.pending.iter().next()?;
        self.in_flight = Some(write_id);
        Some(PendingPreferenceWrite {
            write_id,
            epoch: self.epoch,
            patch: patch.clone(),
        })
    }

    /// Confirms an in-flight write with the server response and returns the next
    /// queued write (if any) so writes stay strictly serialized.
    pub fn confirm_write(
        &mut self,
        epoch: u64,
        write_id: u64,
        confirmed: UserPreferences,
    ) -> Option<PendingPreferenceWrite> {
        if epoch != self.epoch {
            return None;
        }
        self.confirmed = Some(confirmed);
        self.pending.remove(&write_id);
        if self.in_flight == Some(write_id) {
            self.in_flight = None;
        }
        self.error = None;
        self.next_write_to_dispatch()
    }

    /// Rolls back a failed write (surfacing the error only if it was the latest write)
    /// and returns the next queued write if any remain.
    pub fn fail_write(
        &mut self,
        epoch: u64,
        write_id: u64,
        error: impl Into<String>,
    ) -> Option<PendingPreferenceWrite> {
        if epoch != self.epoch {
            return None;
        }
        self.pending.remove(&write_id);
        if self.in_flight == Some(write_id) {
            self.in_flight = None;
        }
        if write_id == self.next_write_id {
            self.error = Some(error.into());
        }
        self.next_write_to_dispatch()
    }

    /// Convenience helper resolving the effective [`Locale`] against `system_accept_language`.
    pub fn resolved_locale(&self, system_accept_language: &str) -> Locale {
        let pref = self
            .effective_account()
            .map_or(LanguagePreference::System, |p| p.language);
        pref.resolve(system_accept_language)
    }
}

fn apply_account_patch(prefs: &mut UserPreferences, patch: &UpdatePreferencesRequest) {
    if let Some(v) = patch.memory_enabled {
        prefs.memory_enabled = v;
    }
    if let Some(v) = patch.computer_default {
        prefs.computer_default = v;
    }
    if let Some(v) = patch.preferred_model_id {
        prefs.preferred_model_id = v;
    }
    if let Some(v) = patch.language {
        prefs.language = v;
    }
    if let Some(v) = patch.dictation_mode {
        prefs.dictation_mode = v;
    }
}

// ── 3. Model Ordering, Fallback Resolution & Bot Exclusion ────────────────────

/// Returns `true` when the client composer should show the model & reasoning picker.
///
/// Bots (`bot_direct` and `bot_group`) strictly exclude the client model picker;
/// their model and effort are configured centrally by the administrator.
pub const fn supports_client_model_picker(thread_kind: ThreadKind) -> bool {
    matches!(thread_kind, ThreadKind::Direct)
}

/// Filters published chat models (`kind == Chat`, `enabled && available`) and sorts
/// them by `(sort_order, name)`.
pub fn published_chat_models(models: &[ModelDto]) -> Vec<&ModelDto> {
    let mut list: Vec<&ModelDto> = models
        .iter()
        .filter(|m| m.kind == ModelKind::Chat && m.enabled && m.available)
        .collect();
    list.sort_by(|a, b| {
        a.sort_order
            .cmp(&b.sort_order)
            .then_with(|| a.name.cmp(&b.name))
    });
    list
}

/// Resolves the effective chat model using canonical fallback precedence:
/// 1. User preference (`preferred_id`), if published
/// 2. Admin default (`is_default == true`), if published
/// 3. First published chat model
///
/// Returns `None` for Bot threads (`bot_direct`, `bot_group`) since Bots never
/// expose or use the client model picker.
pub fn resolve_chat_model(
    thread_kind: ThreadKind,
    models: &[ModelDto],
    preferred_id: Option<ModelId>,
) -> Option<&ModelDto> {
    if !supports_client_model_picker(thread_kind) {
        return None;
    }
    let published = published_chat_models(models);
    if let Some(pref) = preferred_id
        && let Some(found) = published.iter().copied().find(|m| m.id == pref)
    {
        return Some(found);
    }
    published
        .iter()
        .copied()
        .find(|m| m.is_default)
        .or_else(|| published.first().copied())
}

/// Resolves the preferred chat model from an already-filtered list (matches `shared/conversation/models.ts`).
pub fn preferred_chat_model(
    models: &[ModelDto],
    preferred_id: Option<ModelId>,
) -> Option<&ModelDto> {
    if let Some(pref) = preferred_id
        && let Some(found) = models.iter().find(|m| m.id == pref)
    {
        return Some(found);
    }
    models
        .iter()
        .find(|m| m.is_default)
        .or_else(|| models.first())
}

/// Resolves the effective effort value for `model` given an optional user choice.
pub fn resolve_effort<'a>(model: &'a ModelDto, preferred_effort: Option<&'a str>) -> &'a str {
    if let Some(effort) = preferred_effort
        && !effort.is_empty()
        && (model.efforts.is_empty() || model.efforts.iter().any(|e| e == effort))
    {
        return effort;
    }
    model.default_effort.as_str()
}

/// Moves `id` up (`offset < 0`) or down (`offset > 0`) by one position in `ids`.
pub fn move_model<T: Clone + PartialEq>(ids: &[T], id: &T, offset: i8) -> Vec<T> {
    let mut next = ids.to_vec();
    let Some(index) = next.iter().position(|item| item == id) else {
        return next;
    };
    let target = match offset.cmp(&0) {
        std::cmp::Ordering::Less => index.checked_sub(1),
        std::cmp::Ordering::Greater => {
            let candidate = index + 1;
            (candidate < next.len()).then_some(candidate)
        }
        std::cmp::Ordering::Equal => None,
    };
    if let Some(dest) = target {
        next.swap(index, dest);
    }
    next
}

/// Formats a model context window (`128000` -> `"128K"`, `1_000_000` -> `"1M"`, `1_500_000` -> `"1.5M"`).
pub fn context_label(tokens: u64) -> String {
    if tokens >= 1_000_000 {
        let tenths = (tokens + 50_000) / 100_000;
        if tenths.is_multiple_of(10) {
            format!("{}M", tenths / 10)
        } else {
            format!("{}.{}M", tenths / 10, tenths % 10)
        }
    } else if tokens >= 1_000 {
        format!("{}K", (tokens + 500) / 1_000)
    } else {
        tokens.to_string()
    }
}

// ── 4. Speech Read-Aloud Chunker & Dictation Mode Resolver ────────────────────

/// Maximum Unicode scalar values per read-aloud synthesis request (`shared/speech.ts`).
pub const MAX_SPEECH_TEXT_CHARACTERS: usize = 2_000;

/// Appends dictated text onto a composer draft with clean newline separation.
pub fn append_dictation(draft: &str, text: &str) -> String {
    let transcript = text.trim();
    if transcript.is_empty() {
        return draft.to_owned();
    }
    if draft.is_empty() || draft.ends_with('\n') {
        format!("{draft}{transcript}")
    } else {
        format!("{draft}\n{transcript}")
    }
}

/// Strips noisy Markdown syntax (fenced code blocks, HTML tags, image embeds,
/// raw autolinks, formatting punctuation, and table dividers) while preserving
/// clean readable prose, headings, list items, and table cell values.
pub fn prepare_spoken_markdown(markdown: &str) -> String {
    let mut blocks: Vec<String> = Vec::new();
    let mut paragraph_lines: Vec<String> = Vec::new();
    let mut in_fence: Option<char> = None;

    let flush_paragraph = |lines: &mut Vec<String>, out: &mut Vec<String>| {
        if lines.is_empty() {
            return;
        }
        let joined = lines.join(" ");
        let cleaned = clean_inline_markdown(&joined);
        if !cleaned.is_empty() {
            out.push(cleaned);
        }
        lines.clear();
    };

    for raw_line in markdown.replace("\r\n", "\n").replace('\r', "\n").lines() {
        let trimmed = raw_line.trim();

        // Toggle fenced code blocks (``` or ~~~) and skip their bodies entirely.
        if let Some(fence_ch) = in_fence {
            if trimmed.starts_with(fence_ch)
                && trimmed.chars().take_while(|&c| c == fence_ch).count() >= 3
            {
                in_fence = None;
            }
            continue;
        }
        if trimmed.starts_with("```") {
            flush_paragraph(&mut paragraph_lines, &mut blocks);
            in_fence = Some('`');
            continue;
        }
        if trimmed.starts_with("~~~") {
            flush_paragraph(&mut paragraph_lines, &mut blocks);
            in_fence = Some('~');
            continue;
        }

        // Indented four-space / tab code blocks are not spoken; nested list
        // items, quotes, headings and tables that happen to be indented are.
        if is_indented_code_block(raw_line) {
            flush_paragraph(&mut paragraph_lines, &mut blocks);
            continue;
        }

        if trimmed.is_empty() || is_horizontal_rule(trimmed) {
            flush_paragraph(&mut paragraph_lines, &mut blocks);
            continue;
        }

        // Headings (`# Title`)
        if trimmed.starts_with('#') {
            let hashes = trimmed.chars().take_while(|&c| c == '#').count();
            if hashes <= 6 && trimmed.chars().nth(hashes).is_some_and(char::is_whitespace) {
                flush_paragraph(&mut paragraph_lines, &mut blocks);
                let title =
                    clean_inline_markdown(trimmed[hashes..].trim().trim_end_matches('#').trim());
                if !title.is_empty() {
                    blocks.push(title);
                }
                continue;
            }
        }

        // Markdown tables: skip alignment rows (`| --- | :---: |`), join cells with `, `.
        if trimmed.contains('|') && is_table_row(trimmed) {
            flush_paragraph(&mut paragraph_lines, &mut blocks);
            if is_table_separator(trimmed) {
                continue;
            }
            let cells: Vec<String> = trimmed
                .trim_matches('|')
                .split('|')
                .map(|cell| clean_inline_markdown(cell.trim()))
                .filter(|cell| !cell.is_empty())
                .collect();
            if !cells.is_empty() {
                blocks.push(cells.join(", "));
            }
            continue;
        }

        // Blockquote / list prefixes
        let stripped = strip_block_prefix(trimmed);
        if stripped != trimmed {
            flush_paragraph(&mut paragraph_lines, &mut blocks);
            let cleaned = clean_inline_markdown(stripped);
            if !cleaned.is_empty() {
                blocks.push(cleaned);
            }
            continue;
        }

        paragraph_lines.push(trimmed.to_owned());
    }

    flush_paragraph(&mut paragraph_lines, &mut blocks);
    blocks.join("\n\n")
}

fn is_indented_code_block(line: &str) -> bool {
    if !(line.starts_with('\t') || line.len() - line.trim_start().len() >= 4) {
        return false;
    }
    let content = line.trim_start();
    !content.is_empty()
        && !(content.starts_with("- ")
            || content.starts_with("* ")
            || content.starts_with("+ ")
            || content.starts_with('>')
            || content.starts_with('#')
            || content.starts_with('|')
            || is_ordered_list_item(content))
}

fn is_ordered_list_item(line: &str) -> bool {
    let digits = line.bytes().take_while(u8::is_ascii_digit).count();
    digits > 0
        && line
            .get(digits..)
            .is_some_and(|rest| rest.starts_with(". ") || rest.starts_with(") "))
}

fn is_horizontal_rule(line: &str) -> bool {
    let compact: String = line.chars().filter(|c| !c.is_whitespace()).collect();
    if compact.len() < 3 {
        return false;
    }
    let first = compact.chars().next();
    matches!(first, Some('-' | '*' | '_')) && compact.chars().all(|c| Some(c) == first)
}

fn is_table_row(line: &str) -> bool {
    line.starts_with('|') || line.ends_with('|') || line.matches('|').count() >= 2
}

fn is_table_separator(line: &str) -> bool {
    let trimmed = line.trim_matches('|').trim();
    !trimmed.is_empty()
        && trimmed
            .chars()
            .all(|c| matches!(c, '-' | ':' | '|' | ' ' | '\t'))
        && trimmed.contains('-')
}

fn strip_block_prefix(line: &str) -> &str {
    let mut s = line;
    // Blockquotes (`> `)
    while let Some(rest) = s.strip_prefix('>') {
        s = rest.trim_start();
    }
    // Unordered list (`- `, `* `, `+ `)
    if let Some(rest) = s
        .strip_prefix("- ")
        .or_else(|| s.strip_prefix("* "))
        .or_else(|| s.strip_prefix("+ "))
    {
        return rest.trim_start();
    }
    // Ordered list (`1. `, `2) `)
    let digits = s.bytes().take_while(u8::is_ascii_digit).count();
    if digits > 0
        && let Some(after) = s.get(digits..)
        && let Some(rest) = after
            .strip_prefix(". ")
            .or_else(|| after.strip_prefix(") "))
    {
        return rest.trim_start();
    }
    s
}

fn clean_inline_markdown(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut rest = input;

    while let Some(ch) = rest.chars().next() {
        let tail = &rest[ch.len_utf8()..];
        rest = match ch {
            // Escape sequence `\*` -> `*`
            '\\' if !tail.is_empty() => {
                let mut escaped = tail.chars();
                out.extend(escaped.next());
                escaped.as_str()
            }
            // Inline code `` `code` `` -> keep inner text without backticks
            '`' => {
                let after = rest.trim_start_matches('`');
                let fence = &rest[..rest.len() - after.len()];
                match after.split_once(fence) {
                    Some((code, remainder)) => {
                        out.push_str(code);
                        remainder
                    }
                    None => after,
                }
            }
            // Images `![alt](url)` -> omit URL, drop noise
            '!' if let Some((_, remainder)) = split_markdown_link(tail) => remainder,
            // Links `[label](url)` -> speak label only (drop URL)
            '[' if let Some((label, remainder)) = split_markdown_link(rest) => {
                let cleaned_label = clean_inline_markdown(label);
                if !is_raw_url(&cleaned_label) {
                    out.push_str(&cleaned_label);
                }
                remainder
            }
            // Angle-bracket autolinks `<https://...>` or inline HTML tags `<br>`, `<span>`
            '<' if let Some((inner, remainder)) = tail.split_once('>')
                && is_markup(inner) =>
            {
                if matches!(
                    inner.trim().to_ascii_lowercase().as_str(),
                    "br" | "br/" | "br /"
                ) {
                    out.push('\n');
                }
                remainder
            }
            // Emphasis / strikethrough delimiters `**`, `~~`, `*`, `~`.
            // Unpaired markers stay prose (`2 * 3`, `~5 minutes`).
            '*' | '~' => {
                if let Some((inner, remainder)) = paired_emphasis(rest, ch) {
                    out.push_str(&clean_inline_markdown(inner));
                    remainder
                } else {
                    out.push(ch);
                    tail
                }
            }
            // `_` survives only inside a word (`snake_case`).
            '_' => {
                let before = input[..input.len() - rest.len()].chars().next_back();
                if before.is_some_and(char::is_alphanumeric)
                    && tail.starts_with(char::is_alphanumeric)
                {
                    out.push('_');
                }
                tail
            }
            _ => {
                out.push(ch);
                tail
            }
        };
    }

    // Collapse repeated spaces while keeping intentional newlines.
    let mut normalized = String::with_capacity(out.len());
    let mut prev_space = false;
    for ch in out.chars() {
        if ch == '\n' {
            while normalized.ends_with(' ') {
                normalized.pop();
            }
            normalized.push('\n');
            prev_space = false;
        } else if ch.is_whitespace() {
            if !prev_space && !normalized.is_empty() && !normalized.ends_with('\n') {
                normalized.push(' ');
                prev_space = true;
            }
        } else {
            normalized.push(ch);
            prev_space = false;
        }
    }

    // Strip bare http(s) URLs that may remain inline.
    normalized
        .split(' ')
        .filter(|token| {
            !is_raw_url(
                token.trim_matches(|c: char| matches!(c, '(' | ')' | '[' | ']' | ',' | ';')),
            )
        })
        .collect::<Vec<_>>()
        .join(" ")
        .trim()
        .to_owned()
}

/// Splits a leading paired emphasis/strikethrough span into its inner text and
/// the remainder. `text` starts with one or more `marker` characters; a closing
/// run of the same length with non-space content around it is required.
fn paired_emphasis(text: &str, marker: char) -> Option<(&str, &str)> {
    let open = text.chars().take_while(|&c| c == marker).count();
    let inner = &text[open * marker.len_utf8()..];
    let mut search = inner;
    while let Some(offset) = search.find(marker) {
        let close = search[offset..]
            .chars()
            .take_while(|&c| c == marker)
            .count();
        let content = &inner[..offset];
        let remainder = &search[offset + close * marker.len_utf8()..];
        if close == open
            && !content.is_empty()
            && !content.starts_with(char::is_whitespace)
            && !content.ends_with(char::is_whitespace)
        {
            return Some((content, remainder));
        }
        search = remainder;
    }
    None
}

/// Whether the text between `<` and `>` is an HTML tag or autolink rather than prose.
fn is_markup(inner: &str) -> bool {
    is_raw_url(inner.trim())
        || inner.starts_with('/')
        || inner.starts_with(|c: char| c.is_ascii_alphabetic())
}

/// Splits a leading `[label](url)` into the label and the text after the link.
fn split_markdown_link(text: &str) -> Option<(&str, &str)> {
    let label_end = closing_delimiter(text, '[', ']')?;
    let target = &text[label_end + 1..];
    let target_end = closing_delimiter(target, '(', ')')?;
    Some((&text[1..label_end], &target[target_end + 1..]))
}

/// Byte offset of the `close` balancing the `open` that `text` starts with.
fn closing_delimiter(text: &str, open: char, close: char) -> Option<usize> {
    if !text.starts_with(open) {
        return None;
    }
    let mut depth = 0usize;
    text.char_indices().find_map(|(offset, ch)| {
        if ch == open {
            depth += 1;
        } else if ch == close {
            depth -= 1;
        }
        (depth == 0).then_some(offset)
    })
}

fn is_raw_url(token: &str) -> bool {
    token.starts_with("https://") || token.starts_with("http://") || token.starts_with("mailto:")
}

/// Splits Markdown or plain prose into bounded `1..=max_chars` Unicode scalar chunks
/// (clamped to `1..=MAX_SPEECH_TEXT_CHARACTERS` when `max_chars > 2000`), preferring
/// sentence/line breaks and then word boundaries (`shared/speech.ts::splitSpeechText`).
pub fn chunk_speech_markdown(markdown: &str, max_chars: usize) -> Vec<String> {
    if max_chars == 0 {
        return Vec::new();
    }
    let limit = max_chars.min(MAX_SPEECH_TEXT_CHARACTERS);
    let spoken = prepare_spoken_markdown(markdown);
    chunk_plain_speech(&spoken, limit)
}

/// Splits already-cleaned plain text into bounded `1..=max_chars` Unicode char chunks.
pub fn chunk_plain_speech(text: &str, max_chars: usize) -> Vec<String> {
    if max_chars == 0 {
        return Vec::new();
    }
    let mut chunks = Vec::new();
    let mut rest = text.trim_start();

    while !rest.is_empty() {
        let end = rest
            .char_indices()
            .nth(max_chars)
            .map_or(rest.len(), |(limit, _)| {
                speech_break(rest, limit, max_chars)
            });
        let (chunk, tail) = rest.split_at(end);
        chunks.push(chunk.trim_end().to_owned());
        rest = tail.trim_start();
    }

    chunks
}

/// Where to end a chunk of `max_chars` characters, the first `limit` bytes of `text`:
/// the last sentence break in its second half, else the last word break, else `limit`.
fn speech_break(text: &str, limit: usize, max_chars: usize) -> usize {
    let mut after = text[limit..].chars().next();
    let mut word_break = None;
    let candidates = text[..limit]
        .char_indices()
        .rev()
        .take(max_chars - max_chars / 2);
    for (offset, before) in candidates {
        let end = offset + before.len_utf8();
        let spaced = after.is_some_and(char::is_whitespace);
        if matches!(before, '\n' | '。' | '！' | '？')
            || (matches!(before, '.' | '!' | '?') && spaced)
        {
            return end;
        }
        if word_break.is_none() && (before.is_whitespace() || spaced) {
            word_break = Some(end);
        }
        after = Some(before);
    }
    word_break.unwrap_or(limit)
}

/// Effective dictation runtime selected after resolving user preference against
/// platform availability and server speech capabilities.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ResolvedDictationSource {
    System,
    Server,
    Unavailable,
}

impl ResolvedDictationSource {
    /// The `snake_case` name the shell switches on.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::System => "system",
            Self::Server => "server",
            Self::Unavailable => "unavailable",
        }
    }
}

/// Platform speech capabilities reported by the native/web shell.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct PlatformSpeechCapabilities {
    pub system_dictation_available: bool,
    pub microphone_recording_available: bool,
}

/// Resolves `DictationMode` (`auto | system | server`) against platform availability
/// and site-wide [`SpeechSettings`].
pub const fn resolve_dictation_source(
    mode: DictationMode,
    platform: PlatformSpeechCapabilities,
    server: &SpeechSettings,
) -> ResolvedDictationSource {
    let server_ready = server.dictation_enabled && platform.microphone_recording_available;
    let system_ready = platform.system_dictation_available;

    match mode {
        DictationMode::Auto => {
            if system_ready {
                ResolvedDictationSource::System
            } else if server_ready {
                ResolvedDictationSource::Server
            } else {
                ResolvedDictationSource::Unavailable
            }
        }
        DictationMode::System => {
            if system_ready {
                ResolvedDictationSource::System
            } else {
                ResolvedDictationSource::Unavailable
            }
        }
        DictationMode::Server => {
            if server_ready {
                ResolvedDictationSource::Server
            } else {
                ResolvedDictationSource::Unavailable
            }
        }
    }
}

// ── 5. File Classification, CSV Parser, Human Bytes & Transcript Export ───────

/// Semantic viewer kind for an uploaded or generated artifact (`shared/files.ts`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FileKind {
    Image,
    Svg,
    Html,
    Markdown,
    Csv,
    Pdf,
    Code,
    Text,
    Binary,
}

/// Extracts the lowercased extension after the last `.` (excluding leading dot files).
pub fn file_extension(name: &str) -> String {
    let Some(idx) = name.rfind('.') else {
        return String::new();
    };
    if idx == 0 {
        return String::new();
    }
    name[idx + 1..].to_ascii_lowercase()
}

/// Maps a filename to a syntax-highlighting language slug (`"rust"`, `"typescript"`, `"text"`, ...).
pub fn file_language(name: &str) -> &'static str {
    match file_extension(name).as_str() {
        "ts" => "typescript",
        "tsx" => "tsx",
        "js" | "mjs" | "cjs" => "javascript",
        "jsx" => "jsx",
        "py" => "python",
        "go" => "go",
        "rs" => "rust",
        "java" => "java",
        "kt" => "kotlin",
        "swift" => "swift",
        "c" | "h" => "c",
        "cpp" | "cc" | "hpp" => "cpp",
        "cs" => "csharp",
        "rb" => "ruby",
        "php" => "php",
        "sql" => "sql",
        "sh" | "bash" | "zsh" => "bash",
        "css" => "css",
        "scss" => "scss",
        "json" => "json",
        "toml" => "toml",
        "yaml" | "yml" => "yaml",
        "xml" | "svg" => "xml",
        "html" | "htm" => "html",
        "md" | "markdown" => "markdown",
        _ => "text",
    }
}

fn is_known_code_extension(ext: &str) -> bool {
    matches!(
        ext,
        "ts" | "tsx"
            | "js"
            | "mjs"
            | "cjs"
            | "jsx"
            | "py"
            | "go"
            | "rs"
            | "java"
            | "kt"
            | "swift"
            | "c"
            | "h"
            | "cpp"
            | "cc"
            | "hpp"
            | "cs"
            | "rb"
            | "php"
            | "sql"
            | "sh"
            | "bash"
            | "zsh"
            | "css"
            | "scss"
            | "json"
            | "toml"
            | "yaml"
            | "yml"
            | "xml"
    )
}

/// Classifies an artifact by filename and MIME type into its viewer [`FileKind`].
pub fn classify_file(name: &str, mime_type: &str) -> FileKind {
    let mime = mime_type
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    let ext = file_extension(name);

    if ext == "svg" || mime == "image/svg+xml" {
        return FileKind::Svg;
    }
    if ext == "html" || ext == "htm" || mime == "text/html" {
        return FileKind::Html;
    }
    if ext == "md" || ext == "markdown" || mime.contains("markdown") {
        return FileKind::Markdown;
    }
    if ext == "csv" || ext == "tsv" || mime == "text/csv" || mime == "text/tab-separated-values" {
        return FileKind::Csv;
    }
    if mime.starts_with("image/") {
        return FileKind::Image;
    }
    if mime == "application/pdf" || ext == "pdf" {
        return FileKind::Pdf;
    }
    if is_known_code_extension(&ext)
        || mime.contains("json")
        || mime.contains("javascript")
        || mime.contains("xml")
        || mime.contains("yaml")
        || mime.contains("toml")
        || mime.contains("x-sh")
    {
        return FileKind::Code;
    }
    if ext == "txt" || ext == "log" || mime.starts_with("text/") {
        return FileKind::Text;
    }
    FileKind::Binary
}

/// Returns `true` when `name`/`mime_type` is a raster image (excludes SVG).
pub fn is_raster_image(name: &str, mime_type: &str) -> bool {
    classify_file(name, mime_type) == FileKind::Image
}

/// HTML and SVG artifacts open in the interactive dock; all other files open in viewers/modals.
pub fn opens_in_dock(name: &str, mime_type: &str) -> bool {
    matches!(
        classify_file(name, mime_type),
        FileKind::Html | FileKind::Svg
    )
}

/// Short uppercase display badge for a file (`"Markdown"`, `"CSV"`, `"TSV"`, `"PDF"`, `"RS"`, ...).
pub fn file_type_label(name: &str, mime_type: &str) -> String {
    let kind = classify_file(name, mime_type);
    let ext = file_extension(name);
    match kind {
        FileKind::Markdown => "Markdown".to_owned(),
        FileKind::Csv => {
            if ext == "tsv" {
                "TSV".to_owned()
            } else {
                "CSV".to_owned()
            }
        }
        FileKind::Pdf => "PDF".to_owned(),
        FileKind::Html => "HTML".to_owned(),
        FileKind::Svg => "SVG".to_owned(),
        FileKind::Code | FileKind::Text => {
            if ext.is_empty() {
                "TEXT".to_owned()
            } else {
                ext.to_ascii_uppercase()
            }
        }
        FileKind::Image => {
            if ext.is_empty() {
                mime_type
                    .split('/')
                    .nth(1)
                    .unwrap_or("image")
                    .to_ascii_uppercase()
            } else {
                ext.to_ascii_uppercase()
            }
        }
        FileKind::Binary => {
            if ext.is_empty() {
                mime_type
                    .rsplit('/')
                    .next()
                    .filter(|s| !s.is_empty())
                    .unwrap_or("file")
                    .to_ascii_uppercase()
            } else {
                ext.to_ascii_uppercase()
            }
        }
    }
}

/// Formats byte counts cleanly (`512 B`, `1.5 KB`, `2.3 MB`, `1.1 GB`).
pub fn format_bytes(bytes: u64) -> String {
    const KB: u64 = 1_024;
    const MB: u64 = 1_024 * 1_024;
    const GB: u64 = 1_024 * 1_024 * 1_024;

    if bytes < KB {
        format!("{bytes} B")
    } else if bytes < MB {
        let tenths = (bytes * 10 + KB / 2) / KB;
        format!("{}.{} KB", tenths / 10, tenths % 10)
    } else if bytes < GB {
        let tenths = (bytes * 10 + MB / 2) / MB;
        format!("{}.{} MB", tenths / 10, tenths % 10)
    } else {
        let tenths = (bytes * 10 + GB / 2) / GB;
        format!("{}.{} GB", tenths / 10, tenths % 10)
    }
}

/// Appends `download=1` cleanly to an artifact content URL.
pub fn download_url(url: &str) -> String {
    if url.contains('?') {
        format!("{url}&download=1")
    } else {
        format!("{url}?download=1")
    }
}

/// Enforces the private-bytes same-origin boundary (`shared/files.ts::isSameOrigin`).
pub fn is_same_origin(target: &str, base: &str) -> bool {
    let Ok(base_url) = Url::parse(base) else {
        return false;
    };
    if !matches!(base_url.scheme(), "http" | "https") {
        return false;
    }
    let Ok(resolved) = base_url.join(target) else {
        return false;
    };
    matches!(resolved.scheme(), "http" | "https") && resolved.origin() == base_url.origin()
}

/// RFC 4180 CSV/TSV parser supporting UTF-8 BOM, quoted fields, doubled quotes, and embedded newlines.
pub fn parse_delimited(text: &str, delimiter: char) -> Vec<Vec<String>> {
    let source = text.strip_prefix('\u{feff}').unwrap_or(text);
    let mut chars = source.chars().peekable();
    let mut rows: Vec<Vec<String>> = Vec::new();
    let mut row: Vec<String> = Vec::new();
    let mut field = String::new();
    let mut quoted = false;

    while let Some(ch) = chars.next() {
        if quoted {
            if ch == '"' {
                if chars.next_if_eq(&'"').is_some() {
                    field.push('"');
                    continue;
                }
                quoted = false;
            } else {
                field.push(ch);
            }
        } else if ch == '"' && field.is_empty() {
            quoted = true;
        } else if ch == delimiter {
            row.push(std::mem::take(&mut field));
        } else if ch == '\n' || ch == '\r' {
            if ch == '\r' {
                chars.next_if_eq(&'\n');
            }
            row.push(std::mem::take(&mut field));
            if row.len() > 1 || row.first().is_some_and(|first| !first.is_empty()) {
                rows.push(std::mem::take(&mut row));
            } else {
                row.clear();
            }
        } else {
            field.push(ch);
        }
    }

    if !field.is_empty() || !row.is_empty() {
        row.push(field);
        if row.len() > 1 || row.first().is_some_and(|first| !first.is_empty()) {
            rows.push(row);
        }
    }

    rows
}

/// Convenience wrapper for parsing standard comma-separated CSV text.
pub fn parse_csv(text: &str) -> Vec<Vec<String>> {
    parse_delimited(text, ',')
}

/// Returns all known versions of `file` matched by `source_path`, sorted newest version first.
pub fn versions_of<'a>(file: &'a ArtifactDto, all: &'a [ArtifactDto]) -> Vec<&'a ArtifactDto> {
    let mut items: Vec<&ArtifactDto> = match file.source_path.as_deref() {
        Some(source) if !source.is_empty() => all
            .iter()
            .filter(|item| item.source_path.as_deref() == Some(source))
            .collect(),
        _ => Vec::new(),
    };
    if !items.iter().any(|item| item.id == file.id) {
        items.push(file);
    }
    items.sort_by(|a, b| {
        b.version
            .cmp(&a.version)
            .then_with(|| b.created_at.cmp(&a.created_at))
    });
    items
}

/// Exports the saved user and assistant messages as Markdown with attachment names.
pub fn export_transcript_markdown(
    title: &str,
    messages: &[MessageDto],
    you: &str,
    assistant: &str,
) -> String {
    let mut out = format!("# {title}\n");
    for msg in messages {
        let heading = match msg.role {
            MessageRole::User => you,
            MessageRole::Assistant => msg
                .model_name
                .as_deref()
                .filter(|name| !name.is_empty())
                .unwrap_or(assistant),
            MessageRole::System => continue,
        };
        out.push_str("\n## ");
        out.push_str(heading);
        out.push('\n');
        let content = msg.content.trim();
        if !content.is_empty() {
            out.push('\n');
            out.push_str(content);
            out.push('\n');
        }
        if !msg.attachments.is_empty() {
            out.push('\n');
            for file in &msg.attachments {
                out.push_str("- ");
                out.push_str(&file.name);
                out.push('\n');
            }
        }
    }
    out
}

// ── 6. Bot Group @Mentions, Handoffs, Peer Replies & Waiting Decisions ────────

/// Canonical marker appended when handing off excerpts into a Bot conversation.
pub const HANDOFF_MARKER: &str =
    "\n\nSelected excerpts from another conversation, provided for this request:\n";

/// Role of one excerpt inside a handoff payload.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HandoffExcerptRole {
    User,
    Assistant,
    Other,
}

/// One excerpt carried in a handoff message.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HandoffExcerpt {
    pub role: HandoffExcerptRole,
    pub text: String,
}

/// Splits a handoff message into its editable user prompt and structured excerpts.
pub fn split_handoff(content: &str) -> (String, Vec<HandoffExcerpt>) {
    let Some(index) = content.rfind(HANDOFF_MARKER) else {
        return (content.to_owned(), Vec::new());
    };
    let raw = &content[index + HANDOFF_MARKER.len()..];
    let Ok(parsed) = serde_json::from_str::<Vec<String>>(raw) else {
        return (content.to_owned(), Vec::new());
    };
    let excerpts = parsed
        .into_iter()
        .map(|entry| {
            if let Some(rest) = entry.strip_prefix("user: ") {
                HandoffExcerpt {
                    role: HandoffExcerptRole::User,
                    text: rest.to_owned(),
                }
            } else if let Some(rest) = entry.strip_prefix("assistant: ") {
                HandoffExcerpt {
                    role: HandoffExcerptRole::Assistant,
                    text: rest.to_owned(),
                }
            } else if let Some(rest) = entry.strip_prefix("system: ") {
                HandoffExcerpt {
                    role: HandoffExcerptRole::Other,
                    text: rest.to_owned(),
                }
            } else {
                HandoffExcerpt {
                    role: HandoffExcerptRole::Other,
                    text: entry,
                }
            }
        })
        .collect();
    (content[..index].to_owned(), excerpts)
}

/// Parsed bot-to-bot peer reply envelope (`Result for request <id> (<status>).\n<body>`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PeerReply {
    pub request_run_id: String,
    pub status: String,
    pub body: String,
}

/// Parses a peer-reply receipt message if it matches the server envelope format.
pub fn parse_peer_reply(content: &str) -> Option<PeerReply> {
    let rest = content.strip_prefix("Result for request ")?;
    let (first_line, body) = match rest.find('\n') {
        Some(idx) => (rest[..idx].trim_end_matches('\r'), &rest[idx + 1..]),
        None => (rest, ""),
    };
    let without_dot = first_line.strip_suffix(").")?;
    let (run_id, raw_status) = without_dot.split_once(" (")?;
    if run_id.is_empty()
        || run_id
            .chars()
            .any(|c| c.is_whitespace() || c == '(' || c == ')')
        || raw_status.is_empty()
        || raw_status.contains('(')
        || raw_status.contains(')')
    {
        return None;
    }
    let status = match raw_status {
        "running" | "queued" | "waiting_user" | "waiting_resource" | "cancelling" | "completed"
        | "cancelled" | "failed" | "interrupted" | "expired" => raw_status.to_owned(),
        _ => "unknown".to_owned(),
    };
    Some(PeerReply {
        request_run_id: run_id.to_owned(),
        status,
        body: body.to_owned(),
    })
}

/// Kind of rendered value inside an approval card field.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ApprovalFieldKind {
    Text,
    Json,
    Empty,
}

/// One humanized argument field inside an approval / uncertain-outcome waiting card.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ApprovalField {
    pub key: String,
    pub label: String,
    pub value: String,
    pub kind: ApprovalFieldKind,
    pub long: bool,
}

/// Parsed approval / uncertain-outcome waiting card payload.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ApprovalRequest {
    pub tool: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub service: Option<String>,
    pub action: String,
    pub fields: Vec<ApprovalField>,
    pub raw: String,
}

fn split_identifier_words(raw: &str) -> Vec<String> {
    let mut chars = raw.chars().peekable();
    let mut spaced = String::with_capacity(raw.len() + 8);
    let mut previous: Option<char> = None;
    while let Some(ch) = chars.next() {
        if let Some(prev) = previous.replace(ch) {
            let next = chars.peek().copied();
            let camel_split =
                (prev.is_ascii_lowercase() || prev.is_ascii_digit()) && ch.is_ascii_uppercase();
            let acronym_split = prev.is_ascii_uppercase()
                && ch.is_ascii_uppercase()
                && next.is_some_and(|n| n.is_ascii_lowercase());
            if camel_split || acronym_split {
                spaced.push(' ');
            }
        }
        if matches!(ch, '_' | '-' | '/') || ch.is_whitespace() {
            spaced.push(' ');
        } else {
            spaced.push(ch);
        }
    }
    spaced.split_whitespace().map(str::to_owned).collect()
}

fn capitalize_word(word: &str) -> String {
    let mut chars = word.chars();
    let Some(first) = chars.next() else {
        return String::new();
    };
    let mut out = String::new();
    for ch in first.to_uppercase() {
        out.push(ch);
    }
    for ch in chars.flat_map(char::to_lowercase) {
        out.push(ch);
    }
    out
}

fn sentence_case(raw: &str) -> String {
    let words = split_identifier_words(raw);
    if words.is_empty() {
        return raw.trim().to_owned();
    }
    words
        .iter()
        .enumerate()
        .map(|(idx, word)| {
            if idx == 0 {
                capitalize_word(word)
            } else {
                word.to_lowercase()
            }
        })
        .collect::<Vec<_>>()
        .join(" ")
}

fn title_case(raw: &str) -> String {
    let words = split_identifier_words(raw);
    if words.is_empty() {
        return raw.trim().to_owned();
    }
    words
        .iter()
        .map(|w| capitalize_word(w))
        .collect::<Vec<_>>()
        .join(" ")
}

/// Humanizes a tool identifier into `(service?, action)` (`mcp_gmail_send_message` -> `("Gmail", "Send message")`).
pub fn humanize_tool_name(name: &str) -> (Option<String>, String) {
    let trimmed = name.trim();
    if let Some(rest) = trimmed.strip_prefix("mcp_")
        && let Some((svc, action)) = rest.split_once('_')
        && !svc.is_empty()
        && !action.is_empty()
    {
        return (Some(title_case(svc)), sentence_case(action));
    }
    if let Some(rest) = trimmed.strip_prefix("bot_")
        && !rest.is_empty()
    {
        return (None, sentence_case(rest));
    }
    (None, sentence_case(trimmed))
}

fn is_long_field(value: &str) -> bool {
    value.chars().count() > 160 || value.lines().count() > 3
}

/// Parses an approval / uncertain-outcome waiting prompt question into structured fields
/// and localizes Ochi's own Bot tool argument labels & typed values.
pub fn parse_and_localize_approval(question: &str, locale: Locale) -> ApprovalRequest {
    let (tool_line, remainder) = match question.find('\n') {
        Some(idx) => (
            question[..idx].trim_end_matches('\r').trim(),
            question[idx + 1..].trim(),
        ),
        None => (question.trim_end_matches('\r').trim(), ""),
    };
    let (service, action) = humanize_tool_name(tool_line);

    if remainder.is_empty() {
        return ApprovalRequest {
            tool: tool_line.to_owned(),
            service,
            action,
            fields: Vec::new(),
            raw: String::new(),
        };
    }

    let Ok(parsed) = serde_json::from_str::<Value>(remainder) else {
        return ApprovalRequest {
            tool: tool_line.to_owned(),
            service,
            action,
            fields: vec![ApprovalField {
                key: String::new(),
                label: String::new(),
                value: remainder.to_owned(),
                kind: ApprovalFieldKind::Text,
                long: is_long_field(remainder),
            }],
            raw: remainder.to_owned(),
        };
    };

    let raw = serde_json::to_string_pretty(&parsed).unwrap_or_else(|_| remainder.to_owned());
    let Some(map) = parsed.as_object() else {
        return ApprovalRequest {
            tool: tool_line.to_owned(),
            service,
            action,
            fields: vec![ApprovalField {
                key: String::new(),
                label: String::new(),
                value: remainder.to_owned(),
                kind: ApprovalFieldKind::Text,
                long: is_long_field(remainder),
            }],
            raw,
        };
    };

    let fields = map
        .iter()
        .map(|(key, value)| localize_approval_field(tool_line, key, value, locale))
        .collect();

    ApprovalRequest {
        tool: tool_line.to_owned(),
        service,
        action,
        fields,
        raw,
    }
}

fn localize_approval_field(tool: &str, key: &str, value: &Value, locale: Locale) -> ApprovalField {
    let spec_label = approval_field_label_key(tool, key)
        .map_or_else(|| sentence_case(key), |k| format_copy(locale, k, &[]));

    // Typed localization for Ochi's own Bot tools.
    if let Some(typed_val) = localize_typed_bot_field(tool, key, value, locale) {
        return ApprovalField {
            key: key.to_owned(),
            label: spec_label,
            value: typed_val,
            kind: ApprovalFieldKind::Text,
            long: false,
        };
    }

    match value {
        Value::Null => ApprovalField {
            key: key.to_owned(),
            label: spec_label,
            value: String::new(),
            kind: ApprovalFieldKind::Empty,
            long: false,
        },
        Value::String(s) if s.is_empty() => ApprovalField {
            key: key.to_owned(),
            label: spec_label,
            value: String::new(),
            kind: ApprovalFieldKind::Empty,
            long: false,
        },
        Value::String(s) => ApprovalField {
            key: key.to_owned(),
            label: spec_label,
            value: s.clone(),
            kind: ApprovalFieldKind::Text,
            long: is_long_field(s),
        },
        Value::Bool(b) => ApprovalField {
            key: key.to_owned(),
            label: spec_label,
            value: b.to_string(),
            kind: ApprovalFieldKind::Text,
            long: false,
        },
        Value::Number(n) => ApprovalField {
            key: key.to_owned(),
            label: spec_label,
            value: n.to_string(),
            kind: ApprovalFieldKind::Text,
            long: false,
        },
        Value::Array(_) | Value::Object(_) => {
            let compact = value.to_string();
            let long = is_long_field(&compact);
            ApprovalField {
                key: key.to_owned(),
                label: spec_label,
                value: compact,
                kind: ApprovalFieldKind::Json,
                long,
            }
        }
    }
}

fn approval_field_label_key(tool: &str, key: &str) -> Option<ClientCopyKey> {
    use ClientCopyKey as K;
    match (tool, key) {
        ("bot_manage_routine" | "bot_manage_profile" | "bot_message_send", "bot_id") => {
            Some(K::BotFieldBot)
        }
        ("bot_manage_routine", "id") => Some(K::BotFieldId),
        ("bot_manage_routine" | "bot_manage_profile", "version") => Some(K::BotFieldVersion),
        ("bot_manage_routine" | "bot_manage_profile", "name") => Some(K::CommonName),
        ("bot_manage_routine", "prompt") => Some(K::BotInstruction),
        ("bot_manage_routine", "recurrence") => Some(K::ScheduleFrequency),
        ("bot_manage_routine", "timezone") => Some(K::ScheduleTimezone),
        ("bot_manage_routine", "time_of_day") => Some(K::ScheduleTime),
        ("bot_manage_routine", "weekdays") => Some(K::BotFieldWeekdays),
        ("bot_manage_routine", "once_at") => Some(K::BotFieldOnceAt),
        ("bot_manage_routine", "interval_minutes") => Some(K::ScheduleIntervalMinutes),
        ("bot_manage_routine", "in_chat") => Some(K::BotRoutineMode),
        ("bot_manage_routine", "enabled") => Some(K::BotActive),
        ("bot_manage_profile", "description") => Some(K::BotDescription),
        ("bot_manage_profile", "instructions") => Some(K::BotInstructions),
        ("bot_manage_profile", "archived") => Some(K::BotFieldArchived),
        ("bot_message_send", "message") => Some(K::BotFieldMessage),
        ("bot_message_send", "attachment_ids") => Some(K::BotFieldAttachments),
        ("bot_memory_save", "content") => Some(K::BotFieldNote),
        ("bot_memory_save", "excerpt") => Some(K::BotFieldQuote),
        _ => None,
    }
}

fn localize_typed_bot_field(
    tool: &str,
    key: &str,
    value: &Value,
    locale: Locale,
) -> Option<String> {
    use ClientCopyKey as K;
    match (tool, key) {
        ("bot_manage_routine", "recurrence") => {
            let copy_key = match value.as_str()? {
                "once" => K::ScheduleOnce,
                "daily" => K::ScheduleDaily,
                "weekly" => K::ScheduleWeekly,
                "interval" => K::ScheduleInterval,
                _ => return None,
            };
            Some(format_copy(locale, copy_key, &[]))
        }
        ("bot_manage_routine", "enabled") | ("bot_manage_profile", "archived") => {
            let flag = value.as_bool()?;
            Some(format_copy(
                locale,
                if flag { K::BotYes } else { K::BotNo },
                &[],
            ))
        }
        ("bot_manage_routine", "in_chat") => {
            let in_chat = value.as_bool()?;
            Some(format_copy(
                locale,
                if in_chat {
                    K::BotRoutineQueued
                } else {
                    K::BotRoutineAlongside
                },
                &[],
            ))
        }
        ("bot_manage_routine", "weekdays") => {
            let arr = value.as_array()?;
            if arr.is_empty() {
                return None;
            }
            let mut labels = Vec::with_capacity(arr.len());
            for item in arr {
                let day = u8::try_from(item.as_u64()?).ok()?;
                labels.push(iso_weekday_short(day, locale)?);
            }
            let sep = if matches!(locale, Locale::ZhCn | Locale::ZhTw) {
                "、"
            } else {
                ", "
            };
            Some(labels.join(sep))
        }
        _ => None,
    }
}

/// Humanized waiting action (`label` for headings/receipts, `phrase` for `"{Bot} wants to ..."`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WaitingActionLabel {
    pub label: String,
    pub phrase: String,
}

/// Resolves the localized action heading and phrase for an approval/uncertain wait.
pub fn waiting_action(kind: WaitKind, question: &str, locale: Locale) -> WaitingActionLabel {
    if !matches!(kind, WaitKind::Approval | WaitKind::Uncertain) {
        return WaitingActionLabel {
            label: String::new(),
            phrase: String::new(),
        };
    }
    let request = parse_and_localize_approval(question, locale);
    let english = locale == Locale::En;

    let bot_action_key = match request.tool.as_str() {
        "bot_manage_routine" => Some(ClientCopyKey::BotActionManageRoutine),
        "bot_manage_profile" => Some(ClientCopyKey::BotActionProfile),
        "bot_message_send" => Some(ClientCopyKey::BotActionMessageBot),
        "bot_memory_save" => Some(ClientCopyKey::BotActionSaveMemory),
        _ => None,
    };
    if let Some(key) = bot_action_key {
        let phrase = format_copy(locale, key, &[]);
        return WaitingActionLabel {
            label: uppercase_first(&phrase),
            phrase,
        };
    }
    if let Some(label_key) = tool_label_key(&request.tool) {
        let label = format_copy(locale, label_key, &[]);
        let phrase = if english {
            lowercase_first(&label)
        } else {
            label.clone()
        };
        return WaitingActionLabel { label, phrase };
    }
    if let Some(service) = request.service {
        let label = format!("{service} · {}", request.action);
        let phrase = format_copy(
            locale,
            ClientCopyKey::BotActionService,
            &[("service", &service), ("action", &request.action)],
        );
        return WaitingActionLabel { label, phrase };
    }
    let phrase = format_copy(
        locale,
        ClientCopyKey::BotActionTool,
        &[("action", &request.action)],
    );
    WaitingActionLabel {
        label: request.action,
        phrase,
    }
}

fn uppercase_first(s: &str) -> String {
    let mut chars = s.chars();
    let Some(first) = chars.next() else {
        return String::new();
    };
    let mut out = String::with_capacity(s.len());
    for c in first.to_uppercase() {
        out.push(c);
    }
    out.push_str(chars.as_str());
    out
}

fn lowercase_first(s: &str) -> String {
    let mut chars = s.chars();
    let Some(first) = chars.next() else {
        return String::new();
    };
    let mut out = String::with_capacity(s.len());
    for c in first.to_lowercase() {
        out.push(c);
    }
    out.push_str(chars.as_str());
    out
}

/// Maps a raw waiting-card answer string to its authoritative [`DecisionOutcome`].
pub fn decision_outcome(kind: WaitKind, answer: &str) -> DecisionOutcome {
    match kind {
        WaitKind::Approval => {
            if answer == "approve" {
                DecisionOutcome::Approved
            } else {
                DecisionOutcome::Denied
            }
        }
        WaitKind::ComputerPermission => match answer {
            "allow_once" => DecisionOutcome::AllowedOnce,
            "allow_session" | "allow_thread" => DecisionOutcome::AllowedChat,
            _ => DecisionOutcome::Denied,
        },
        WaitKind::Uncertain => {
            if answer == "verified" {
                DecisionOutcome::Continued
            } else {
                DecisionOutcome::Stopped
            }
        }
        WaitKind::Question => DecisionOutcome::Answered,
    }
}

/// Formats a settled [`RunDecision`] into its localized one-line receipt (`shared/botDecisions.ts`).
pub fn format_decision_receipt(decision: &RunDecision, locale: Locale) -> String {
    let action = waiting_action(decision.kind, &decision.question, locale).label;
    let with_action = |text: String| -> String {
        if action.is_empty() {
            text
        } else {
            format!("{text} · {action}")
        }
    };
    match decision.outcome {
        DecisionOutcome::Approved => {
            if action.is_empty() {
                format_copy(locale, ClientCopyKey::BotApproved, &[])
            } else {
                format_copy(
                    locale,
                    ClientCopyKey::BotApprovedAction,
                    &[("action", &action)],
                )
            }
        }
        DecisionOutcome::Denied => with_action(format_copy(locale, ClientCopyKey::BotDenied, &[])),
        DecisionOutcome::AllowedOnce => format_copy(locale, ClientCopyKey::BotAllowedOnce, &[]),
        DecisionOutcome::AllowedChat => format_copy(locale, ClientCopyKey::BotAllowedChat, &[]),
        DecisionOutcome::Continued => {
            with_action(format_copy(locale, ClientCopyKey::BotContinued, &[]))
        }
        DecisionOutcome::Stopped => {
            with_action(format_copy(locale, ClientCopyKey::BotStoppedRun, &[]))
        }
        DecisionOutcome::Expired => {
            with_action(format_copy(locale, ClientCopyKey::BotExpired, &[]))
        }
        DecisionOutcome::Answered => {
            let answer = decision.answer.as_deref().unwrap_or("");
            let clipped = if answer.chars().count() > 80 {
                let prefix: String = answer.chars().take(79).collect();
                format!("{prefix}…")
            } else {
                answer.to_owned()
            };
            format_copy(locale, ClientCopyKey::BotAnswered, &[("answer", &clipped)])
        }
    }
}

/// Returns `true` when a cancelled run ended due to an expired parked wait.
pub fn run_ended_by_expiry(status: RunStatus, decisions: &[RunDecision]) -> bool {
    status == RunStatus::Cancelled
        && decisions
            .last()
            .is_some_and(|d| d.outcome == DecisionOutcome::Expired)
}

/// Active `@mention` autocomplete query at the composer caret (UTF-8 byte offsets).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MentionQuery {
    pub start_byte: usize,
    pub end_byte: usize,
    pub query: String,
}

/// Candidate Bot or `@everyone` entry in a group mention picker.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MentionCandidate {
    pub id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
}

/// Span returned by [`mention_spans`] for rendering highlighted `@Bot` tokens in group messages.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MentionSpan {
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mention: Option<String>,
}

/// Sentinel ID for the `@everyone` broadcast target.
pub const EVERYONE_MENTION_ID: &str = "everyone";
const MAX_MENTION_QUERY_CHARS: usize = 40;
const EVERYONE_ALIASES: &[&str] = &["everyone", "all", "所有人"];

fn is_mention_boundary_char(ch: char) -> bool {
    ch.is_whitespace()
        || ch.is_ascii_punctuation()
        || matches!(
            ch,
            '，' | '。'
                | '！'
                | '？'
                | '、'
                | '；'
                | '：'
                | '（'
                | '）'
                | '【'
                | '】'
                | '「'
                | '」'
        )
}

fn has_boundary_before(text: &str, byte_idx: usize) -> bool {
    if byte_idx == 0 {
        return true;
    }
    text[..byte_idx]
        .chars()
        .next_back()
        .is_some_and(is_mention_boundary_char)
}

fn has_boundary_after(text: &str, byte_idx: usize) -> bool {
    if byte_idx >= text.len() {
        return true;
    }
    text[byte_idx..]
        .chars()
        .next()
        .is_some_and(is_mention_boundary_char)
}

/// Detects an active `@mention` query immediately preceding `caret_byte`.
pub fn mention_query(text: &str, caret_byte: usize) -> Option<MentionQuery> {
    let mut end = caret_byte.min(text.len());
    while end > 0 && !text.is_char_boundary(end) {
        end -= 1;
    }
    if end == 0 {
        return None;
    }
    let at = text[..end].rfind('@')?;
    if !has_boundary_before(text, at) {
        return None;
    }
    let query = &text[at + 1..end];
    if query.chars().count() > MAX_MENTION_QUERY_CHARS
        || query.starts_with(' ')
        || query.contains("  ")
        || query.chars().any(|c| c.is_whitespace() && c != ' ')
    {
        return None;
    }
    Some(MentionQuery {
        start_byte: at,
        end_byte: end,
        query: query.to_owned(),
    })
}

/// Filters group mention candidates (`@everyone` first, then prefix matches, then substring matches).
pub fn filter_mentions(
    candidates: &[MentionCandidate],
    query: &str,
    everyone_label: &str,
) -> Vec<MentionCandidate> {
    let needle = query.to_lowercase();
    let mut result = Vec::new();

    let everyone = candidates
        .iter()
        .find(|c| c.id == EVERYONE_MENTION_ID)
        .cloned()
        .or_else(|| {
            (!everyone_label.is_empty()).then(|| MentionCandidate {
                id: EVERYONE_MENTION_ID.to_owned(),
                name: everyone_label.to_owned(),
                description: None,
            })
        });

    if let Some(entry) = everyone
        && entry.name.to_lowercase().contains(&needle)
    {
        result.push(entry);
    }

    let mut prefix = Vec::new();
    let mut contains = Vec::new();
    for candidate in candidates {
        if candidate.id == EVERYONE_MENTION_ID {
            continue;
        }
        let lower = candidate.name.to_lowercase();
        if lower.starts_with(&needle) {
            prefix.push(candidate.clone());
        } else if lower.contains(&needle) {
            contains.push(candidate.clone());
        }
    }

    result.extend(prefix);
    result.extend(contains);
    result
}

/// Inserts `@name ` at `query`, returning `(updated_text, new_caret_byte)`.
pub fn apply_mention(text: &str, query: &MentionQuery, name: &str) -> (String, usize) {
    let before = &text[..query.start_byte];
    let after = text[query.end_byte..].trim_start_matches(' ');
    let inserted = format!("@{name} ");
    let caret = before.len() + inserted.len();
    (format!("{before}{inserted}{after}"), caret)
}

/// Splits a group message into plain text and recognized `@mention` spans (longest-match first).
pub fn mention_spans(text: &str, names: &[&str]) -> Vec<MentionSpan> {
    if text.is_empty() {
        return Vec::new();
    }
    let mut seen = HashSet::new();
    let mut targets: Vec<(String, String)> = Vec::new();
    for raw in names.iter().chain(EVERYONE_ALIASES.iter()) {
        if raw.trim().is_empty() {
            continue;
        }
        let lower = raw.to_lowercase();
        if seen.insert(lower.clone()) {
            targets.push(((*raw).to_owned(), lower));
        }
    }
    targets.sort_by_key(|a| std::cmp::Reverse(a.0.len()));

    let mut spans = Vec::new();
    let mut plain_start = 0usize;
    let mut pos = 0usize;

    while pos < text.len() {
        let Some(rel_at) = text[pos..].find('@') else {
            break;
        };
        let at = pos + rel_at;
        if !has_boundary_before(text, at) {
            pos = at + 1;
            continue;
        }
        let mut matched: Option<(&str, usize)> = None;
        for (name, lower) in &targets {
            let candidate_end = at + 1 + name.len();
            if candidate_end > text.len() || !text.is_char_boundary(candidate_end) {
                continue;
            }
            if text[at + 1..candidate_end].to_lowercase() == *lower
                && has_boundary_after(text, candidate_end)
            {
                matched = Some((name.as_str(), candidate_end));
                break;
            }
        }
        let Some((matched_name, matched_end)) = matched else {
            pos = at + 1;
            continue;
        };
        if at > plain_start {
            spans.push(MentionSpan {
                text: text[plain_start..at].to_owned(),
                mention: None,
            });
        }
        spans.push(MentionSpan {
            text: text[at..matched_end].to_owned(),
            mention: Some(matched_name.to_owned()),
        });
        plain_start = matched_end;
        pos = matched_end;
    }

    if plain_start < text.len() {
        spans.push(MentionSpan {
            text: text[plain_start..].to_owned(),
            mention: None,
        });
    }
    spans
}

/// Reply target chip selected in a Bot group composer.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReplyTarget {
    pub message_id: String,
    pub sender_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sender_assistant_id: Option<AssistantId>,
    pub excerpt: String,
}

/// Builds a compact single-line [`ReplyTarget`] preview (bounded to `max_chars` Unicode chars).
pub fn build_reply_target(
    message_id: impl Into<String>,
    sender_name: impl Into<String>,
    sender_assistant_id: Option<AssistantId>,
    body: &str,
    max_chars: usize,
) -> ReplyTarget {
    let single_line = body.split_whitespace().collect::<Vec<_>>().join(" ");
    let excerpt = if single_line.chars().count() > max_chars && max_chars > 1 {
        let prefix: String = single_line.chars().take(max_chars - 1).collect();
        format!("{prefix}…")
    } else {
        single_line
    };
    ReplyTarget {
        message_id: message_id.into(),
        sender_name: sender_name.into(),
        sender_assistant_id,
        excerpt,
    }
}

/// Returns `true` when a date/time separator belongs between two consecutive messages
/// (different local calendar day or `>= gap_minutes` apart).
pub fn needs_date_separator(
    previous: Option<DateTime<Utc>>,
    next: DateTime<Utc>,
    utc_offset_minutes: i32,
    gap_minutes: i64,
) -> bool {
    let Some(prev) = previous else {
        return true;
    };
    let offset = Duration::minutes(i64::from(utc_offset_minutes));
    let prev_date = (prev + offset).date_naive();
    let next_date = (next + offset).date_naive();
    if prev_date != next_date {
        return true;
    }
    (next - prev).num_seconds().abs() >= gap_minutes.saturating_mul(60)
}

/// Orders group messages chronologically, breaking same-instant ties so human
/// inputs (`is_bot == false`) appear before Bot replies (`is_bot == true`).
pub fn chronological_group_entries<T, F>(entries: &[T], key_fn: F) -> Vec<T>
where
    T: Clone,
    F: Fn(&T) -> (DateTime<Utc>, bool),
{
    let mut indexed: Vec<(usize, DateTime<Utc>, bool, T)> = entries
        .iter()
        .enumerate()
        .map(|(idx, item)| {
            let (ts, is_bot) = key_fn(item);
            (idx, ts, is_bot, item.clone())
        })
        .collect();
    indexed.sort_by(|a, b| {
        a.1.cmp(&b.1)
            .then_with(|| a.2.cmp(&b.2))
            .then_with(|| a.0.cmp(&b.0))
    });
    indexed.into_iter().map(|(_, _, _, item)| item).collect()
}

// ── 7. Routine Schedule Validation & Next-Run Preview ─────────────────────────

/// Validation error returned by [`validate_routine_schedule`].
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum ScheduleValidationError {
    #[error("interval must be between 1 and 43200 minutes")]
    InvalidInterval,
    #[error("time_of_day must use HH:MM (00:00..=23:59)")]
    InvalidTimeOfDay,
    #[error("timezone must be a non-empty IANA timezone name")]
    InvalidTimezone,
    #[error("weekly schedule requires at least one valid ISO weekday (1..=7)")]
    InvalidWeekdays,
    #[error("one-time schedule must be in the future")]
    RunAtInPast,
}

/// Parses `"HH:MM"` into a [`NaiveTime`].
pub fn parse_time_of_day(raw: &str) -> Option<NaiveTime> {
    let (h, m) = raw.trim().split_once(':')?;
    if h.len() != 2 || m.len() != 2 {
        return None;
    }
    let hour: u32 = h.parse().ok()?;
    let minute: u32 = m.parse().ok()?;
    NaiveTime::from_hms_opt(hour, minute, 0)
}

fn is_plausible_timezone(tz: &str) -> bool {
    let t = tz.trim();
    if t.is_empty() || t.len() > 64 {
        return false;
    }
    if t == "UTC" || t == "GMT" || t == "Etc/UTC" {
        return true;
    }
    t.contains('/')
        && t.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'/' | b'_' | b'-' | b'+'))
}

/// Validates a [`RoutineSchedule`] before submission.
pub fn validate_routine_schedule(
    schedule: &RoutineSchedule,
    now_utc: DateTime<Utc>,
) -> Result<(), ScheduleValidationError> {
    match schedule {
        RoutineSchedule::Interval { interval_minutes } => {
            if *interval_minutes == 0 || *interval_minutes > 43_200 {
                return Err(ScheduleValidationError::InvalidInterval);
            }
        }
        RoutineSchedule::Once { run_at } => {
            if *run_at <= now_utc {
                return Err(ScheduleValidationError::RunAtInPast);
            }
        }
        RoutineSchedule::Daily {
            time_of_day,
            timezone,
        } => {
            if parse_time_of_day(time_of_day).is_none() {
                return Err(ScheduleValidationError::InvalidTimeOfDay);
            }
            if !is_plausible_timezone(timezone) {
                return Err(ScheduleValidationError::InvalidTimezone);
            }
        }
        RoutineSchedule::Weekly {
            time_of_day,
            weekdays,
            timezone,
        } => {
            if parse_time_of_day(time_of_day).is_none() {
                return Err(ScheduleValidationError::InvalidTimeOfDay);
            }
            if !is_plausible_timezone(timezone) {
                return Err(ScheduleValidationError::InvalidTimezone);
            }
            if weekdays.is_empty() || weekdays.iter().any(|&d| !(1..=7).contains(&d)) {
                return Err(ScheduleValidationError::InvalidWeekdays);
            }
        }
    }
    Ok(())
}

/// Computes the next preview firing timestamp in UTC for a valid [`RoutineSchedule`],
/// using `tz_offset_minutes` for wall-clock `Daily` / `Weekly` schedules (platform
/// adapters can resolve exact IANA DST offsets for the selected timezone).
pub fn preview_next_routine_run(
    schedule: &RoutineSchedule,
    now_utc: DateTime<Utc>,
    tz_offset_minutes: i32,
) -> Option<DateTime<Utc>> {
    match schedule {
        RoutineSchedule::Interval { interval_minutes } => {
            if *interval_minutes == 0 {
                return None;
            }
            Some(now_utc + Duration::minutes(i64::from(*interval_minutes)))
        }
        RoutineSchedule::Once { run_at } => (*run_at > now_utc).then_some(*run_at),
        RoutineSchedule::Daily { time_of_day, .. } => {
            let target_time = parse_time_of_day(time_of_day)?;
            let offset = Duration::minutes(i64::from(tz_offset_minutes));
            let local_now = now_utc + offset;
            let today = local_now.date_naive();
            let candidate_local = today.and_time(target_time);
            let chosen_local = if candidate_local > local_now.naive_utc() {
                candidate_local
            } else {
                (today + Duration::days(1)).and_time(target_time)
            };
            Some(Utc.from_utc_datetime(&chosen_local) - offset)
        }
        RoutineSchedule::Weekly {
            time_of_day,
            weekdays,
            ..
        } => {
            let target_time = parse_time_of_day(time_of_day)?;
            if weekdays.is_empty() || weekdays.iter().any(|&d| !(1..=7).contains(&d)) {
                return None;
            }
            let offset = Duration::minutes(i64::from(tz_offset_minutes));
            let local_now = now_utc + offset;
            let today = local_now.date_naive();
            for day_delta in 0..=7 {
                let date: NaiveDate = today + Duration::days(day_delta);
                let iso_day = u8::try_from(date.weekday().number_from_monday()).ok()?;
                if !weekdays.contains(&iso_day) {
                    continue;
                }
                let candidate_local = date.and_time(target_time);
                if candidate_local > local_now.naive_utc() {
                    return Some(Utc.from_utc_datetime(&candidate_local) - offset);
                }
            }
            None
        }
    }
}

/// Formats a UTC timestamp at a fixed minute offset into `"YYYY-MM-DDTHH:MM"` for schedule inputs.
pub fn format_wall_time(instant: DateTime<Utc>, tz_offset_minutes: i32) -> String {
    let local = instant + Duration::minutes(i64::from(tz_offset_minutes));
    format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}",
        local.year(),
        local.month(),
        local.day(),
        local.hour(),
        local.minute()
    )
}
