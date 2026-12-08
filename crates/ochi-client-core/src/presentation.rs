//! Transcript projection, process presentation, tool catalog metadata,
//! rolling process headers, consecutive tool-row grouping, validated search
//! source parsing, entry timing clocks, and reasoning labels.
//!
//! Preserves all proven UX invariants from `shared/conversation/*.ts` and
//! `docs/design.md`, including `bot_process_visible` filtering and distinct
//! attachments vs. live artifacts presentation contracts.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::net::{Ipv4Addr, Ipv6Addr};

use chrono::{DateTime, Utc};
use ochi_protocol::api::MessageDto;
use ochi_protocol::domain::{
    ArtifactDto, ItemBody, ItemState, MessageRole, ReasoningKind, RunDecision, RunItem, RunOrigin,
    RunPhase, RunStatus, TextPhase, ThreadKind, ToolStepOutcome, ToolStepStatus, WaitKind,
    WaitingPrompt,
};
use ochi_protocol::i18n::Locale;
use ochi_protocol::ids::{ArtifactId, OccurrenceId, RoundId};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use url::{Host, Url};

use crate::copy::{ClientCopyKey, format_copy, format_count, format_process_elapsed};
use crate::stream::{RunViewState, is_live_run_status, is_streamable_status};

// ── Process Entries & Projection ──────────────────────────────────────────────

/// Normalized tool-call step extracted from a [`RunItem`] with `ItemBody::Tool`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ToolStep {
    pub id: OccurrenceId,
    pub name: String,
    pub status: ToolStepStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub outcome: Option<ToolStepOutcome>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub arguments: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub screenshot_artifact_id: Option<ArtifactId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<u64>,
}

/// Normalized reasoning entry extracted from a [`RunItem`] with `ItemBody::Reasoning`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReasoningEntry {
    pub id: OccurrenceId,
    pub kind: ReasoningKind,
    pub text: String,
    pub done: bool,
}

/// Payload of a single [`ProcessEntry`] projected from a [`RunItem`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ProcessEntryBody {
    Progress {
        text: String,
        pending: bool,
        final_answer: bool,
    },
    Reasoning {
        reasoning: ReasoningEntry,
    },
    Tool {
        step: ToolStep,
    },
}

/// Unified chronological entry in a run's projected timeline.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProcessEntry {
    pub id: OccurrenceId,
    pub seq: i64,
    pub source_id: String,
    pub round_id: RoundId,
    #[serde(flatten)]
    pub body: ProcessEntryBody,
}

impl ProcessEntry {
    /// Converts a wire [`RunItem`] into a presentation [`ProcessEntry`].
    pub fn from_run_item(item: &RunItem) -> Self {
        let body = match &item.body {
            ItemBody::Text { phase, text } => ProcessEntryBody::Progress {
                text: text.clone(),
                pending: *phase == TextPhase::Pending,
                final_answer: *phase == TextPhase::Final,
            },
            ItemBody::Reasoning {
                reasoning_kind,
                text,
            } => ProcessEntryBody::Reasoning {
                reasoning: ReasoningEntry {
                    id: item.id.clone(),
                    kind: *reasoning_kind,
                    text: text.clone(),
                    done: item.state != ItemState::Streaming,
                },
            },
            ItemBody::Tool {
                name,
                status,
                outcome,
                arguments,
                output,
                screenshot_artifact_id,
                duration_ms,
            } => ProcessEntryBody::Tool {
                step: ToolStep {
                    id: item.id.clone(),
                    name: name.clone(),
                    status: *status,
                    outcome: *outcome,
                    arguments: arguments.clone(),
                    output: output.clone(),
                    screenshot_artifact_id: *screenshot_artifact_id,
                    duration_ms: *duration_ms,
                },
            },
        };
        Self {
            id: item.id.clone(),
            seq: item.seq,
            source_id: item.source_id.clone(),
            round_id: item.round_id.clone(),
            body,
        }
    }

    pub const fn as_step(&self) -> Option<&ToolStep> {
        match &self.body {
            ProcessEntryBody::Tool { step } => Some(step),
            _ => None,
        }
    }

    pub const fn as_reasoning(&self) -> Option<&ReasoningEntry> {
        match &self.body {
            ProcessEntryBody::Reasoning { reasoning } => Some(reasoning),
            _ => None,
        }
    }

    pub fn progress_text(&self) -> Option<&str> {
        match &self.body {
            ProcessEntryBody::Progress { text, .. } => Some(text.as_str()),
            _ => None,
        }
    }

    pub const fn is_final_progress(&self) -> bool {
        matches!(
            self.body,
            ProcessEntryBody::Progress {
                final_answer: true,
                ..
            }
        )
    }

    pub const fn is_pending_progress(&self) -> bool {
        matches!(self.body, ProcessEntryBody::Progress { pending: true, .. })
    }

    pub fn has_non_empty_progress(&self) -> bool {
        matches!(&self.body, ProcessEntryBody::Progress { text, .. } if !text.trim().is_empty())
    }

    pub fn is_work(&self) -> bool {
        match &self.body {
            ProcessEntryBody::Tool { .. } => true,
            ProcessEntryBody::Reasoning { reasoning } => !reasoning.text.trim().is_empty(),
            ProcessEntryBody::Progress { .. } => false,
        }
    }
}

/// Returns `entries` sorted by `seq` (preserving relative order for equal `seq`).
pub fn ordered_process_entries(entries: &[ProcessEntry]) -> Vec<ProcessEntry> {
    let mut out = entries.to_vec();
    let needs_sort = out.windows(2).any(|window| window[1].seq < window[0].seq);
    if needs_sort {
        out.sort_by_key(|entry| entry.seq);
    }
    out
}

/// Joins contiguous text items from the same `(source_id, round_id)` without inserting
/// extra newlines, separating distinct blocks with `\n\n`.
pub fn join_text_items(items: &[&RunItem]) -> String {
    struct Block<'a> {
        source: &'a str,
        round: &'a str,
        text: String,
    }
    let mut blocks: Vec<Block<'_>> = Vec::new();
    for item in items {
        let ItemBody::Text { text, .. } = &item.body else {
            continue;
        };
        if text.is_empty() {
            continue;
        }
        if let Some(last) = blocks.last_mut()
            && last.source == item.source_id.as_str()
            && last.round == item.round_id.as_str()
        {
            last.text.push_str(text);
        } else {
            blocks.push(Block {
                source: &item.source_id,
                round: item.round_id.as_str(),
                text: text.clone(),
            });
        }
    }
    blocks
        .into_iter()
        .filter(|block| !block.text.trim().is_empty())
        .map(|block| block.text)
        .collect::<Vec<_>>()
        .join("\n\n")
}

/// Extracts the public assistant reply text from a run's items and status.
pub fn public_reply(items: &[RunItem], status: RunStatus) -> String {
    let text_items: Vec<&RunItem> = items
        .iter()
        .filter(|item| matches!(item.body, ItemBody::Text { .. }))
        .collect();
    let finals: Vec<&RunItem> = text_items
        .iter()
        .copied()
        .filter(|item| {
            matches!(
                &item.body,
                ItemBody::Text {
                    phase: TextPhase::Final,
                    ..
                }
            )
        })
        .collect();
    let has_non_empty_final = finals
        .iter()
        .any(|item| matches!(&item.body, ItemBody::Text { text, .. } if !text.trim().is_empty()));
    if status == RunStatus::Completed && has_non_empty_final {
        join_text_items(&finals)
    } else {
        join_text_items(&text_items)
    }
}

/// Formats provider reasoning text where consecutive bold headings (`**A** **B**`)
/// were concatenated on one line into separated paragraphs.
pub fn format_reasoning_text(content: &str) -> String {
    let trimmed = content.trim();
    if trimmed.is_empty() {
        return content.to_owned();
    }
    // Check if the entire trimmed string consists of 2+ `**...**` spans separated only by whitespace.
    let mut headings: Vec<&str> = Vec::new();
    let mut rest = trimmed;
    while !rest.is_empty() {
        rest = rest.trim_start();
        if !rest.starts_with("**") {
            return content.to_owned();
        }
        let after_open = &rest[2..];
        let Some(close_idx) = after_open.find("**") else {
            return content.to_owned();
        };
        let inner = &after_open[..close_idx];
        if inner.is_empty() || inner.contains('*') || inner.contains('\n') || inner.contains('\r') {
            return content.to_owned();
        }
        headings.push(&rest[..close_idx + 4]);
        rest = &after_open[close_idx + 2..];
    }
    if headings.len() >= 2 {
        headings.join("\n\n")
    } else {
        content.to_owned()
    }
}

// ── Computer Queue & Permission Parsing ───────────────────────────────────────

/// Resource lock category reported in computer/workspace queue tool outputs.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum QueueResource {
    Desktop,
    Project,
}

/// Structured progress parsed from `computer_queue` / unexecuted resource-wait tool output.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum ComputerQueueProgress {
    Acquired {
        resource: QueueResource,
    },
    Waiting {
        resource: QueueResource,
        request_id: String,
        active_wait_ms: u64,
        waiting_ahead: u64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        observed_at: Option<DateTime<Utc>>,
    },
    Paused {
        resource: QueueResource,
        request_id: String,
        active_wait_ms: u64,
        waiting_ahead: u64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        observed_at: Option<DateTime<Utc>>,
    },
}

impl ComputerQueueProgress {
    pub const fn resource(&self) -> QueueResource {
        match self {
            Self::Acquired { resource }
            | Self::Waiting { resource, .. }
            | Self::Paused { resource, .. } => *resource,
        }
    }

    pub const fn is_waiting(&self) -> bool {
        matches!(self, Self::Waiting { .. })
    }

    /// Computes live waited milliseconds at `now` (advancing only while `Waiting`).
    pub fn wait_milliseconds(&self, now: Option<DateTime<Utc>>) -> u64 {
        match self {
            Self::Acquired { .. } => 0,
            Self::Paused { active_wait_ms, .. } => *active_wait_ms,
            Self::Waiting {
                active_wait_ms,
                observed_at,
                ..
            } => {
                let extra = match (now, observed_at) {
                    (Some(now_ts), Some(obs_ts)) => {
                        let delta = now_ts.signed_duration_since(*obs_ts).num_milliseconds();
                        u64::try_from(delta).unwrap_or(0)
                    }
                    _ => 0,
                };
                active_wait_ms.saturating_add(extra)
            }
        }
    }

    /// Localized queue label (`"Waiting for computer"`, `"Waiting for workspace"`, etc.).
    pub fn label(&self, locale: Locale) -> String {
        let key = match (self.resource(), self) {
            (QueueResource::Project, Self::Acquired { .. }) => ClientCopyKey::WorkspaceAcquired,
            (QueueResource::Project, Self::Waiting { .. }) => ClientCopyKey::WorkspaceWaiting,
            (QueueResource::Project, Self::Paused { .. }) => ClientCopyKey::WorkspacePaused,
            (QueueResource::Desktop, Self::Acquired { .. }) => ClientCopyKey::ComputerAcquired,
            (QueueResource::Desktop, Self::Waiting { .. }) => ClientCopyKey::ComputerWaiting,
            (QueueResource::Desktop, Self::Paused { .. }) => ClientCopyKey::ComputerPaused,
        };
        format_copy(locale, key, &[])
    }

    /// Localized queue detail (`"1 request ahead · Waited 5s"`).
    pub fn detail(&self, now: Option<DateTime<Utc>>, locale: Locale) -> String {
        let waiting_ahead = match self {
            Self::Acquired { .. } => return String::new(),
            Self::Waiting { waiting_ahead, .. } | Self::Paused { waiting_ahead, .. } => {
                *waiting_ahead
            }
        };
        let ahead = format_count(locale, ClientCopyKey::ComputerAhead, waiting_ahead);
        let elapsed = format_process_elapsed(self.wait_milliseconds(now), locale);
        let waited = format_copy(
            locale,
            ClientCopyKey::ComputerWaited,
            &[("duration", &elapsed)],
        );
        format!("{ahead} · {waited}")
    }
}

fn parse_tool_queue_json(output: Option<&str>) -> Option<serde_json::Map<String, Value>> {
    let raw = output?;
    if !raw.trim_start().starts_with('{') || !raw.contains("\"executed\"") {
        return None;
    }
    let Value::Object(map) = serde_json::from_str::<Value>(raw).ok()? else {
        return None;
    };
    Some(map)
}

/// Canonical server/client executed-step predicate:
/// treats a step as unexecuted only when `outcome == NotExecuted` or when
/// `outcome` is empty and `output` parses as a JSON object with top-level
/// boolean `executed: false`.
pub fn is_executed_step(step: &ToolStep) -> bool {
    if let Some(outcome) = step.outcome {
        return outcome != ToolStepOutcome::NotExecuted;
    }
    let Some(map) = parse_tool_queue_json(step.output.as_deref()) else {
        return true;
    };
    map.get("executed").and_then(Value::as_bool) != Some(false)
}

/// Returns `true` when the tool step finished normally without awaiting user input.
pub fn is_completed_step(step: &ToolStep) -> bool {
    step.status == ToolStepStatus::Completed
        && step.outcome != Some(ToolStepOutcome::NeedsUser)
        && is_executed_step(step)
}

/// Returns `true` when the tool step failed.
pub const fn is_tool_failure(step: &ToolStep) -> bool {
    matches!(step.status, ToolStepStatus::Failed)
        || matches!(step.outcome, Some(ToolStepOutcome::Failure))
}

/// Returns `true` when the tool step requires user input.
pub const fn tool_needs_user(step: &ToolStep) -> bool {
    matches!(step.outcome, Some(ToolStepOutcome::NeedsUser))
}

/// Parses structured computer/workspace queue progress from a tool step output.
pub fn computer_queue_progress(step: &ToolStep) -> Option<ComputerQueueProgress> {
    let map = parse_tool_queue_json(step.output.as_deref())?;
    if map.get("executed").and_then(Value::as_bool) != Some(false) {
        return None;
    }
    let resource = match map.get("resource").and_then(Value::as_str)? {
        "desktop" => QueueResource::Desktop,
        "project" => QueueResource::Project,
        _ => return None,
    };
    match map.get("status").and_then(Value::as_str)? {
        "acquired" => Some(ComputerQueueProgress::Acquired { resource }),
        status @ ("waiting" | "paused") => {
            let request_id = map.get("request_id").and_then(Value::as_str)?;
            if request_id.trim().is_empty() {
                return None;
            }
            let active_wait_ms = map.get("active_wait_ms").and_then(Value::as_u64)?;
            let waiting_ahead = map.get("waiting_ahead").and_then(Value::as_u64)?;
            let observed_at = map
                .get("observed_at")
                .and_then(Value::as_str)
                .and_then(|s| DateTime::parse_from_rfc3339(s).ok())
                .map(|dt| dt.with_timezone(&Utc));
            if status == "waiting" {
                Some(ComputerQueueProgress::Waiting {
                    resource,
                    request_id: request_id.to_owned(),
                    active_wait_ms,
                    waiting_ahead,
                    observed_at,
                })
            } else {
                Some(ComputerQueueProgress::Paused {
                    resource,
                    request_id: request_id.to_owned(),
                    active_wait_ms,
                    waiting_ahead,
                    observed_at,
                })
            }
        }
        _ => None,
    }
}

/// Returns the latest active waiting queue progress from `entries`.
pub fn latest_computer_queue(entries: &[ProcessEntry]) -> Option<ComputerQueueProgress> {
    let mut latest: Option<(i64, ComputerQueueProgress)> = None;
    for entry in entries {
        let Some(step) = entry.as_step() else {
            continue;
        };
        if step.status != ToolStepStatus::Running {
            continue;
        }
        if latest.as_ref().is_some_and(|(seq, _)| entry.seq < *seq) {
            continue;
        }
        if let Some(progress) = computer_queue_progress(step)
            && progress.is_waiting()
        {
            latest = Some((entry.seq, progress));
        }
    }
    latest.map(|(_, progress)| progress)
}

/// Resolved choice extracted from a `request_computer_permission` tool step.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PermissionDecision {
    Once,
    Conversation,
    Denied,
}

/// Extracts the resolved computer permission decision from a finished tool step.
pub fn permission_decision(step: &ToolStep) -> Option<PermissionDecision> {
    if step.status == ToolStepStatus::Running {
        return None;
    }
    let output = step.output.as_deref().unwrap_or("");
    let lower = output.to_ascii_lowercase();
    if step.status == ToolStepStatus::Failed || lower.starts_with("computer access denied") {
        return Some(PermissionDecision::Denied);
    }
    if lower.contains("this turn only") {
        return Some(PermissionDecision::Once);
    }
    Some(PermissionDecision::Conversation)
}

/// Maps a raw permission answer string (`"allow_once"`, `"allow_session"`, `"allow_thread"`, etc.).
pub fn permission_answer_decision(answer: &str) -> PermissionDecision {
    match answer {
        "allow_once" => PermissionDecision::Once,
        "allow_session" | "allow_thread" => PermissionDecision::Conversation,
        _ => PermissionDecision::Denied,
    }
}

// ── Tool Catalog, Families, Hues, Motion & Subject Extraction ─────────────────

/// Visual/semantic family for a tool tile (icon + tint hue + running motion).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ToolFamily {
    Terminal,
    Files,
    Browser,
    Computer,
    Search,
    Image,
    Tool,
    Ask,
}

impl ToolFamily {
    /// Returns the OKLCH/HSL hue angle (in degrees) for this tool family.
    pub const fn hue_degrees(self) -> u16 {
        match self {
            Self::Terminal => 155,
            Self::Files => 75,
            Self::Search => 245,
            Self::Browser => 215,
            Self::Computer => 300,
            Self::Image => 345,
            Self::Tool => 262,
            Self::Ask => 62,
        }
    }

    /// Returns the localized chip label for this tool family.
    pub fn label(self, locale: Locale) -> &'static str {
        let key = match self {
            Self::Terminal => ClientCopyKey::ProcessFamilyTerminal,
            Self::Files => ClientCopyKey::ProcessFamilyFiles,
            Self::Search => ClientCopyKey::ProcessFamilySearch,
            Self::Browser => ClientCopyKey::ProcessFamilyBrowser,
            Self::Computer => ClientCopyKey::ProcessFamilyComputer,
            Self::Image => ClientCopyKey::ProcessFamilyImage,
            Self::Tool => ClientCopyKey::ProcessFamilyTool,
            Self::Ask => ClientCopyKey::ProcessFamilyAsk,
        };
        crate::copy::copy_template(locale, key)
    }
}

/// Running motion token attached to an active process row tile (`shared/conversation/stepMotion.ts`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum StepMotion {
    Caret,
    Sweep,
    Lines,
    Ripple,
    Twinkle,
    Nudge,
    Glow,
    Stack,
    Pulse,
}

/// Returns the running tile motion for a tool name + family.
pub fn step_motion(tool_name: &str, family: ToolFamily) -> StepMotion {
    if tool_name == "web_fetch" {
        return StepMotion::Ripple;
    }
    match family {
        ToolFamily::Terminal => StepMotion::Caret,
        ToolFamily::Search => StepMotion::Sweep,
        ToolFamily::Files => StepMotion::Lines,
        ToolFamily::Browser => StepMotion::Ripple,
        ToolFamily::Image => StepMotion::Twinkle,
        ToolFamily::Computer => StepMotion::Nudge,
        ToolFamily::Tool | ToolFamily::Ask => StepMotion::Pulse,
    }
}

/// Presentation metadata for one tool invocation.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ToolInfo {
    pub label: String,
    pub running: String,
    pub family: ToolFamily,
    pub hue: u16,
    pub motion: StepMotion,
    pub known: bool,
}

#[derive(Clone, Copy)]
struct ToolDef {
    family: ToolFamily,
    label: ClientCopyKey,
    running: ClientCopyKey,
}

const fn own_tool_def(name: &str) -> Option<ToolDef> {
    use ClientCopyKey as K;
    use ToolFamily as F;
    // Matches `shared/conversation/tools.ts` table verbatim.
    match name.as_bytes() {
        b"exec" => Some(ToolDef {
            family: F::Terminal,
            label: K::ToolExec,
            running: K::ToolVerbExec,
        }),
        b"generate_image" => Some(ToolDef {
            family: F::Image,
            label: K::ToolImage,
            running: K::ToolVerbGenerateImage,
        }),
        b"files_list" => Some(ToolDef {
            family: F::Files,
            label: K::ToolFilesList,
            running: K::ToolVerbFilesList,
        }),
        b"files_read" => Some(ToolDef {
            family: F::Files,
            label: K::ToolFilesRead,
            running: K::ToolVerbFilesRead,
        }),
        b"files_write" => Some(ToolDef {
            family: F::Files,
            label: K::ToolFilesWrite,
            running: K::ToolVerbFilesWrite,
        }),
        b"files_copy" => Some(ToolDef {
            family: F::Files,
            label: K::ToolFilesCopy,
            running: K::ToolVerbFilesCopy,
        }),
        b"publish_file" => Some(ToolDef {
            family: F::Files,
            label: K::ToolPublishFile,
            running: K::ToolVerbPublishFile,
        }),
        b"web_search" => Some(ToolDef {
            family: F::Search,
            label: K::ToolSearch,
            running: K::ToolVerbWebSearch,
        }),
        b"web_fetch" => Some(ToolDef {
            family: F::Search,
            label: K::ToolFetch,
            running: K::ToolVerbWebFetch,
        }),
        b"isolated_research" => Some(ToolDef {
            family: F::Search,
            label: K::ToolIsolatedResearch,
            running: K::ToolVerbIsolatedResearch,
        }),
        b"browser_goto" => Some(ToolDef {
            family: F::Browser,
            label: K::ToolBrowserGoto,
            running: K::ToolVerbBrowserGoto,
        }),
        b"browser_observe" => Some(ToolDef {
            family: F::Browser,
            label: K::ToolBrowserObserve,
            running: K::ToolVerbBrowserObserve,
        }),
        b"browser_snapshot" => Some(ToolDef {
            family: F::Browser,
            label: K::ToolBrowserSnapshot,
            running: K::ToolVerbBrowserSnapshot,
        }),
        b"browser_click" => Some(ToolDef {
            family: F::Browser,
            label: K::ToolBrowserClick,
            running: K::ToolVerbBrowserClick,
        }),
        b"browser_type" => Some(ToolDef {
            family: F::Browser,
            label: K::ToolBrowserType,
            running: K::ToolVerbBrowserType,
        }),
        b"browser_scroll" => Some(ToolDef {
            family: F::Browser,
            label: K::ToolBrowserScroll,
            running: K::ToolVerbBrowserScroll,
        }),
        b"browser_screenshot" => Some(ToolDef {
            family: F::Browser,
            label: K::ToolBrowserScreenshot,
            running: K::ToolVerbBrowserScreenshot,
        }),
        b"browser_tabs" => Some(ToolDef {
            family: F::Browser,
            label: K::ToolBrowserTabs,
            running: K::ToolVerbBrowserTabs,
        }),
        b"browser_select_tab" => Some(ToolDef {
            family: F::Browser,
            label: K::ToolBrowserSelectTab,
            running: K::ToolVerbBrowserSelectTab,
        }),
        b"browser_upload" => Some(ToolDef {
            family: F::Browser,
            label: K::ToolBrowserUpload,
            running: K::ToolVerbBrowserUpload,
        }),
        b"browser_download" => Some(ToolDef {
            family: F::Browser,
            label: K::FileDownloadFile,
            running: K::ToolVerbBrowserDownload,
        }),
        b"browser_status" => Some(ToolDef {
            family: F::Browser,
            label: K::ToolBrowserStatus,
            running: K::ToolVerbBrowserStatus,
        }),
        b"browser_resume" => Some(ToolDef {
            family: F::Browser,
            label: K::ToolBrowserResume,
            running: K::ToolVerbBrowserResume,
        }),
        b"browser_action" => Some(ToolDef {
            family: F::Browser,
            label: K::ToolBrowserAction,
            running: K::ToolVerbBrowserAction,
        }),
        b"computer_observe" => Some(ToolDef {
            family: F::Computer,
            label: K::ToolComputerObserve,
            running: K::ToolVerbComputerObserve,
        }),
        b"computer_screenshot" => Some(ToolDef {
            family: F::Computer,
            label: K::ToolComputerScreenshot,
            running: K::ToolVerbComputerScreenshot,
        }),
        b"computer_click" => Some(ToolDef {
            family: F::Computer,
            label: K::ToolComputerClick,
            running: K::ToolVerbComputerClick,
        }),
        b"computer_type" => Some(ToolDef {
            family: F::Computer,
            label: K::ComputerTypeText,
            running: K::ToolVerbComputerType,
        }),
        b"computer_key" => Some(ToolDef {
            family: F::Computer,
            label: K::ToolComputerKey,
            running: K::ToolVerbComputerKey,
        }),
        b"computer_scroll" => Some(ToolDef {
            family: F::Computer,
            label: K::ToolComputerScroll,
            running: K::ToolVerbComputerScroll,
        }),
        b"computer_move" => Some(ToolDef {
            family: F::Computer,
            label: K::ToolComputerMove,
            running: K::ToolVerbComputerMove,
        }),
        b"computer_drag" => Some(ToolDef {
            family: F::Computer,
            label: K::ToolComputerDrag,
            running: K::ToolVerbComputerDrag,
        }),
        b"computer_windows" => Some(ToolDef {
            family: F::Computer,
            label: K::ToolComputerWindows,
            running: K::ToolVerbComputerWindows,
        }),
        b"computer_apps" => Some(ToolDef {
            family: F::Computer,
            label: K::ToolComputerApps,
            running: K::ToolVerbComputerApps,
        }),
        b"computer_queue" => Some(ToolDef {
            family: F::Computer,
            label: K::ToolComputerQueue,
            running: K::ToolVerbComputerQueue,
        }),
        b"computer_release" => Some(ToolDef {
            family: F::Computer,
            label: K::ToolComputerRelease,
            running: K::ToolVerbComputerRelease,
        }),
        b"request_computer_permission" => Some(ToolDef {
            family: F::Computer,
            label: K::ToolComputerPermission,
            running: K::ToolVerbRequestComputerPermission,
        }),
        b"request_user_input" => Some(ToolDef {
            family: F::Ask,
            label: K::StatusAwaitingReply,
            running: K::ToolVerbRequestUserInput,
        }),
        b"memory_search" => Some(ToolDef {
            family: F::Tool,
            label: K::ToolMemorySearch,
            running: K::ToolVerbMemorySearch,
        }),
        b"memory_save" => Some(ToolDef {
            family: F::Tool,
            label: K::ToolMemorySave,
            running: K::ToolVerbMemorySave,
        }),
        b"memory_delete" => Some(ToolDef {
            family: F::Tool,
            label: K::MemoryDelete,
            running: K::ToolVerbMemoryDelete,
        }),
        b"schedule_list" => Some(ToolDef {
            family: F::Tool,
            label: K::ToolScheduleList,
            running: K::ToolVerbScheduleList,
        }),
        b"schedule_create" => Some(ToolDef {
            family: F::Tool,
            label: K::ToolScheduleCreate,
            running: K::ToolVerbScheduleCreate,
        }),
        b"schedule_update" => Some(ToolDef {
            family: F::Tool,
            label: K::ToolScheduleUpdate,
            running: K::ToolVerbScheduleUpdate,
        }),
        b"skills_list" => Some(ToolDef {
            family: F::Tool,
            label: K::ToolSkillsList,
            running: K::ToolVerbSkillsList,
        }),
        b"skills_read" => Some(ToolDef {
            family: F::Tool,
            label: K::ToolSkillsRead,
            running: K::ToolVerbSkillsRead,
        }),
        b"skills_promote" => Some(ToolDef {
            family: F::Tool,
            label: K::ToolSkillsPromote,
            running: K::ToolVerbSkillsPromote,
        }),
        _ => None,
    }
}

fn humanize_tool_id(name: &str) -> String {
    name.strip_prefix("mcp_").unwrap_or(name).replace('_', " ")
}

/// Returns the finished-label copy key for one of Ochi's built-in tools, if known.
pub const fn tool_label_key(name: &str) -> Option<ClientCopyKey> {
    match own_tool_def(name) {
        Some(def) => Some(def.label),
        None => None,
    }
}

/// Returns the [`ToolFamily`] for a tool name.
pub const fn tool_family(name: &str) -> ToolFamily {
    match own_tool_def(name) {
        Some(def) => def.family,
        None => ToolFamily::Tool,
    }
}

/// Resolves localized label, running verb, family, hue, and motion for `name`.
pub fn tool_info(name: &str, locale: Locale) -> ToolInfo {
    if let Some(def) = own_tool_def(name) {
        return ToolInfo {
            label: format_copy(locale, def.label, &[]),
            running: format_copy(locale, def.running, &[]),
            family: def.family,
            hue: def.family.hue_degrees(),
            motion: step_motion(name, def.family),
            known: true,
        };
    }
    if name.starts_with("mcp_") {
        let humanized = humanize_tool_id(name);
        return ToolInfo {
            label: format_copy(locale, ClientCopyKey::ToolMcp, &[("name", &humanized)]),
            running: format_copy(
                locale,
                ClientCopyKey::ToolMcpRunning,
                &[("name", &humanized)],
            ),
            family: ToolFamily::Tool,
            hue: ToolFamily::Tool.hue_degrees(),
            motion: StepMotion::Pulse,
            known: false,
        };
    }
    ToolInfo {
        label: format_copy(locale, ClientCopyKey::ToolGeneric, &[]),
        running: format_copy(locale, ClientCopyKey::ToolGenericRunning, &[]),
        family: ToolFamily::Tool,
        hue: ToolFamily::Tool.hue_degrees(),
        motion: StepMotion::Pulse,
        known: false,
    }
}

/// Presentation state for one tool row.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum StepVisualState {
    Running,
    Done,
    Error,
    Waiting,
}

/// Computes the visual state of one tool step.
pub fn step_state(step: &ToolStep) -> StepVisualState {
    if is_tool_failure(step) {
        return StepVisualState::Error;
    }
    if tool_needs_user(step) {
        return StepVisualState::Waiting;
    }
    if step.status == ToolStepStatus::Running {
        return match computer_queue_progress(step) {
            Some(ComputerQueueProgress::Waiting { .. } | ComputerQueueProgress::Paused { .. }) => {
                StepVisualState::Waiting
            }
            _ => StepVisualState::Running,
        };
    }
    StepVisualState::Done
}

/// Priority-ordered argument keys used by [`tool_subject`].
pub const SUBJECT_KEYS: &[&str] = &[
    "command", "cmd", "path", "url", "query", "target", "text", "keys", "key", "title", "question",
    "summary", "task", "prompt", "id", "name", "ref", "selector", "reason",
];

/// Returns the first non-blank string argument among `keys` in `args`.
pub fn text_argument<'a>(args: Option<&'a Value>, keys: &[&str]) -> Option<&'a str> {
    let map = args?.as_object()?;
    for key in keys {
        if let Some(value) = map.get(*key).and_then(Value::as_str)
            && !value.trim().is_empty()
        {
            return Some(value);
        }
    }
    None
}

/// Extracts the one-line subject of a tool call: command, path, query, URL, coordinates,
/// path array, or humanized name for unknown tools.
pub fn tool_subject(step: &ToolStep) -> String {
    if let Some(arg) = text_argument(step.arguments.as_ref(), SUBJECT_KEYS) {
        return arg.to_owned();
    }
    if let Some(map) = step.arguments.as_ref().and_then(Value::as_object) {
        if let (Some(x), Some(y)) = (
            map.get("x").and_then(format_json_number),
            map.get("y").and_then(format_json_number),
        ) {
            return format!("({x}, {y})");
        }
        if let Some(paths) = map.get("paths").and_then(Value::as_array) {
            let joined: Vec<String> = paths
                .iter()
                .filter_map(|v| match v {
                    Value::String(s) => Some(s.clone()),
                    Value::Number(n) => Some(n.to_string()),
                    Value::Bool(b) => Some(b.to_string()),
                    _ => None,
                })
                .collect();
            if !joined.is_empty() {
                return joined.join(", ");
            }
        }
    }
    if own_tool_def(&step.name).is_some() {
        String::new()
    } else {
        humanize_tool_id(&step.name)
    }
}

fn format_json_number(value: &Value) -> Option<String> {
    match value {
        Value::Number(num) => Some(num.to_string()),
        _ => None,
    }
}

/// Canonical tool-call counting predicate (`"N tool calls"`).
///
/// Includes executed tool steps regardless of status, excludes names beginning with
/// `request_` and the exact name `computer_queue`.
pub fn counted_steps(entries: &[ProcessEntry]) -> Vec<&ToolStep> {
    entries
        .iter()
        .filter_map(|entry| {
            let step = entry.as_step()?;
            if is_executed_step(step)
                && !step.name.starts_with("request_")
                && step.name != "computer_queue"
            {
                Some(step)
            } else {
                None
            }
        })
        .collect()
}

/// Returns up to `limit` distinct [`ToolFamily`] values in order of first appearance.
pub fn step_families(steps: &[&ToolStep], limit: usize) -> Vec<ToolFamily> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for step in steps {
        let family = tool_family(&step.name);
        if seen.insert(family) {
            out.push(family);
            if out.len() >= limit {
                break;
            }
        }
    }
    out
}

/// Formats a step duration in milliseconds (`420ms` or `1.5s`).
pub fn format_step_duration(milliseconds: u64) -> String {
    if milliseconds < 1000 {
        format!("{milliseconds}ms")
    } else {
        let tenths = (milliseconds + 50) / 100;
        format!("{}.{}s", tenths / 10, tenths % 10)
    }
}

// ── Transcript Planning, Folding & Consecutive Tool-Row Grouping ──────────────

/// Coarse chronological row before folding.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum TranscriptRow {
    Public {
        id: String,
        entry: ProcessEntry,
    },
    Process {
        id: String,
        entries: Vec<ProcessEntry>,
    },
}

/// Groups ordered entries into alternating `Public` prose and `Process` work stretches.
pub fn transcript_rows(entries: &[ProcessEntry]) -> Vec<TranscriptRow> {
    let mut rows: Vec<TranscriptRow> = Vec::new();
    for entry in ordered_process_entries(entries) {
        match &entry.body {
            ProcessEntryBody::Progress { text, .. } => {
                if !text.trim().is_empty() {
                    rows.push(TranscriptRow::Public {
                        id: entry.id.as_str().to_owned(),
                        entry,
                    });
                }
            }
            ProcessEntryBody::Tool { .. } => push_process_row(&mut rows, entry),
            ProcessEntryBody::Reasoning { reasoning } if !reasoning.text.trim().is_empty() => {
                push_process_row(&mut rows, entry);
            }
            ProcessEntryBody::Reasoning { .. } => {}
        }
    }
    rows
}

fn push_process_row(rows: &mut Vec<TranscriptRow>, entry: ProcessEntry) {
    if let Some(TranscriptRow::Process { entries, .. }) = rows.last_mut() {
        entries.push(entry);
    } else {
        let id = format!("process:{}", entry.id);
        rows.push(TranscriptRow::Process {
            id,
            entries: vec![entry],
        });
    }
}

/// How a process block relates to its run in the transcript layout.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BlockRole {
    Live,
    Settled,
    Folded,
    Tail,
}

/// One laid-out item in a run's transcript.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum TranscriptItem {
    Prose {
        key: String,
        entry: ProcessEntry,
        streaming: bool,
    },
    Process {
        key: String,
        role: BlockRole,
        entries: Vec<ProcessEntry>,
    },
}

impl TranscriptItem {
    pub fn key(&self) -> &str {
        match self {
            Self::Prose { key, .. } | Self::Process { key, .. } => key.as_str(),
        }
    }
}

/// Lightweight summary used when only rollup flags and rows are needed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TranscriptSummary {
    pub rows: Vec<TranscriptRow>,
    pub final_ids: HashSet<OccurrenceId>,
    pub has_work: bool,
    pub can_roll_up: bool,
}

/// Full canonical transcript layout and fold plan for one run.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TranscriptPlan {
    pub items: Vec<TranscriptItem>,
    pub folded: bool,
    pub ordered: Vec<ProcessEntry>,
    pub fallback: String,
    pub work: Vec<ProcessEntry>,
    pub rows: Vec<TranscriptRow>,
    pub answers: Vec<ProcessEntry>,
    pub answer_ids: HashSet<OccurrenceId>,
    pub final_ids: HashSet<OccurrenceId>,
    pub rail: Vec<ProcessEntry>,
    pub has_work: bool,
    pub can_roll_up: bool,
}

/// Computes the lightweight row & rollup summary (`shared/conversation/transcriptPlan.ts`).
pub fn transcript_summary(
    entries: &[ProcessEntry],
    status: Option<RunStatus>,
) -> TranscriptSummary {
    let ordered = ordered_process_entries(entries);
    let rows = transcript_rows(&ordered);
    let final_ids: HashSet<OccurrenceId> = ordered
        .iter()
        .filter(|entry| entry.is_final_progress() && entry.has_non_empty_progress())
        .map(|entry| entry.id.clone())
        .collect();
    let has_work = rows.iter().any(|row| match row {
        TranscriptRow::Process { .. } => true,
        TranscriptRow::Public { entry, .. } => !final_ids.contains(&entry.id),
    });
    let can_roll_up = status == Some(RunStatus::Completed) && !final_ids.is_empty() && has_work;
    TranscriptSummary {
        rows,
        final_ids,
        has_work,
        can_roll_up,
    }
}

/// Canonical transcript layout and fold plan for one run.
///
/// - While working (and for failed/cancelled/interrupted runs), interim replies
///   render as plain prose and every work stretch between them is its own block.
/// - Only a completed run with an actual answer AND earlier work folds all prior
///   work + interim prose into one `BlockRole::Folded` block above the answer.
pub fn plan_transcript(
    entries: &[ProcessEntry],
    status: Option<RunStatus>,
    fallback_output: &str,
) -> TranscriptPlan {
    let ordered = ordered_process_entries(entries);
    let progress: Vec<&ProcessEntry> = ordered
        .iter()
        .filter(|entry| entry.has_non_empty_progress())
        .collect();

    let terminal_prose = matches!(
        status,
        Some(RunStatus::Failed | RunStatus::Interrupted | RunStatus::Cancelled)
    );
    let marked = progress
        .iter()
        .any(|entry| entry.is_final_progress() || entry.is_pending_progress());

    let last_work_idx = ordered
        .iter()
        .rposition(|entry| !matches!(entry.body, ProcessEntryBody::Progress { .. }));

    let answers: Vec<ProcessEntry> = if terminal_prose {
        Vec::new()
    } else if marked {
        progress
            .iter()
            .filter(|entry| entry.is_final_progress() || entry.is_pending_progress())
            .map(|entry| (*entry).clone())
            .collect()
    } else {
        let start = last_work_idx.map_or(0, |idx| idx + 1);
        ordered[start..]
            .iter()
            .filter(|entry| entry.has_non_empty_progress())
            .cloned()
            .collect()
    };

    let answer_ids: HashSet<OccurrenceId> = answers.iter().map(|entry| entry.id.clone()).collect();
    let final_ids: HashSet<OccurrenceId> = ordered
        .iter()
        .filter(|entry| entry.is_final_progress() && entry.has_non_empty_progress())
        .map(|entry| entry.id.clone())
        .collect();

    let rail: Vec<ProcessEntry> = ordered
        .iter()
        .filter(|entry| match &entry.body {
            ProcessEntryBody::Progress { .. } => {
                entry.has_non_empty_progress() && !answer_ids.contains(&entry.id)
            }
            _ => true,
        })
        .cloned()
        .collect();

    let rows = transcript_rows(&ordered);
    let last_id = ordered.last().map(|entry| entry.id.clone());
    let fallback = if progress.is_empty() {
        fallback_output.to_owned()
    } else {
        String::new()
    };

    let make_prose = |entry: ProcessEntry| -> TranscriptItem {
        let streaming = status == Some(RunStatus::Running) && last_id.as_ref() == Some(&entry.id);
        TranscriptItem::Prose {
            key: entry.id.as_str().to_owned(),
            entry,
            streaming,
        }
    };

    let work: Vec<ProcessEntry> = ordered
        .iter()
        .filter(|entry| entry.is_work())
        .cloned()
        .collect();

    let folded = status == Some(RunStatus::Completed)
        && !answers.is_empty()
        && rail.iter().any(ProcessEntry::is_work);

    let has_work = rows.iter().any(|row| match row {
        TranscriptRow::Process { .. } => true,
        TranscriptRow::Public { entry, .. } => !final_ids.contains(&entry.id),
    });
    let can_roll_up = status == Some(RunStatus::Completed) && !final_ids.is_empty() && has_work;

    let items = if folded {
        let first_key = rows
            .iter()
            .find_map(|row| match row {
                TranscriptRow::Process { id, .. } => Some(id.clone()),
                TranscriptRow::Public { .. } => None,
            })
            .unwrap_or_else(|| "process:fold".to_owned());
        let mut out = Vec::with_capacity(1 + answers.len());
        out.push(TranscriptItem::Process {
            key: first_key,
            role: BlockRole::Folded,
            entries: rail.clone(),
        });
        out.extend(answers.iter().cloned().map(make_prose));
        out
    } else {
        let row_count = rows.len();
        let mut out: Vec<TranscriptItem> = rows
            .iter()
            .enumerate()
            .map(|(idx, row)| match row {
                TranscriptRow::Public { entry, .. } => make_prose(entry.clone()),
                TranscriptRow::Process { id, entries } => TranscriptItem::Process {
                    key: id.clone(),
                    role: if idx + 1 == row_count {
                        BlockRole::Live
                    } else {
                        BlockRole::Settled
                    },
                    entries: entries.clone(),
                },
            })
            .collect();

        if status.is_some_and(is_live_run_status)
            && !matches!(out.last(), Some(TranscriptItem::Process { .. }))
        {
            out.push(TranscriptItem::Process {
                key: "process:tail".to_owned(),
                role: BlockRole::Tail,
                entries: Vec::new(),
            });
        }
        out
    };

    TranscriptPlan {
        items,
        folded,
        ordered,
        fallback,
        work,
        rows,
        answers,
        answer_ids,
        final_ids,
        rail,
        has_work,
        can_roll_up,
    }
}

/// Stabilizes process block values against a previous render map so unchanged
/// settled blocks preserve identical keys and content without redundant diffs.
pub fn stabilise_transcript<S: std::hash::BuildHasher>(
    items: Vec<TranscriptItem>,
    previous: &HashMap<String, TranscriptItem, S>,
) -> Vec<TranscriptItem> {
    items
        .into_iter()
        .map(|item| {
            if let TranscriptItem::Process {
                ref key,
                role,
                ref entries,
            } = item
                && let Some(
                    prev @ TranscriptItem::Process {
                        role: prev_role,
                        entries: prev_entries,
                        ..
                    },
                ) = previous.get(key)
                && *prev_role == role
                && prev_entries == entries
            {
                return prev.clone();
            }
            item
        })
        .collect()
}

/// Returns `true` when `timeline` contains at least one tool, non-blank reasoning,
/// or non-blank progress item.
pub fn process_has_content(timeline: &[ProcessEntry]) -> bool {
    timeline.iter().any(|entry| match &entry.body {
        ProcessEntryBody::Tool { .. } => true,
        ProcessEntryBody::Reasoning { reasoning } => !reasoning.text.trim().is_empty(),
        ProcessEntryBody::Progress { text, .. } => !text.trim().is_empty(),
    })
}

/// A tool call joins a consecutive group when it is executed work without failure,
/// user-prompt wait, or permission/queue naming (`shared/conversation/processRows.ts`).
pub fn is_groupable_step(step: &ToolStep) -> bool {
    is_executed_step(step)
        && !is_tool_failure(step)
        && !tool_needs_user(step)
        && !has_excluded_group_token(&step.name)
}

fn has_excluded_group_token(name: &str) -> bool {
    const TOKENS: &[&str] = &["request", "permission", "queue", "waiting"];
    for token in TOKENS {
        if name.starts_with(token) {
            return true;
        }
        let needle = format!("_{token}");
        if name.contains(&needle) {
            return true;
        }
    }
    false
}

/// Row rendered inside an expanded process rail.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ProcessRow {
    Entry {
        id: String,
        entry: ProcessEntry,
    },
    Tools {
        id: String,
        entries: Vec<ProcessEntry>,
    },
}

/// Collapses 2+ consecutive groupable executed tool calls (across any tool family)
/// into one `ProcessRow::Tools` row; a single call stays a plain `ProcessRow::Entry`.
pub fn group_process_entries(entries: &[ProcessEntry]) -> Vec<ProcessRow> {
    let mut rows: Vec<ProcessRow> = Vec::new();
    for entry in ordered_process_entries(entries) {
        let joins = entry.as_step().is_some_and(is_groupable_step);
        if joins {
            match rows.last_mut() {
                Some(ProcessRow::Tools { entries: group, .. }) => {
                    group.push(entry);
                    continue;
                }
                Some(ProcessRow::Entry {
                    entry: prev_entry, ..
                }) if prev_entry.as_step().is_some_and(is_groupable_step) => {
                    if let Some(ProcessRow::Entry {
                        id,
                        entry: prev_entry,
                    }) = rows.pop()
                    {
                        rows.push(ProcessRow::Tools {
                            id,
                            entries: vec![prev_entry, entry],
                        });
                        continue;
                    }
                }
                _ => {}
            }
        }
        rows.push(ProcessRow::Entry {
            id: entry.id.as_str().to_owned(),
            entry,
        });
    }
    rows
}

// ── Rolling Process Header & Bot Work-Status Line ─────────────────────────────

/// Coarse state of the process header indicator.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HeaderState {
    Running,
    Waiting,
    Done,
    Failed,
    Stopped,
}

/// Rolling process header view model (`shared/conversation/processHeader.ts`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HeaderModel {
    /// Changes only when the phase/tool changes (not on every token), driving rolling animation.
    pub id: String,
    pub state: HeaderState,
    pub label: String,
    /// Subject of the running tool call (command, path, URL, query) or counted-tools summary.
    pub sub: String,
    pub mono: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub queue: Option<ComputerQueueProgress>,
    pub counted_tools: usize,
    pub families: Vec<ToolFamily>,
    /// Settled duration displayed at the far right of a completed header.
    pub duration: String,
}

/// Inputs to [`describe_header`].
#[derive(Debug, Clone)]
pub struct DescribeHeaderInput<'a> {
    pub status: Option<RunStatus>,
    pub active: bool,
    pub entries: &'a [ProcessEntry],
    pub waiting_kind: Option<WaitKind>,
    pub resource: Option<&'a str>,
    pub duration_ms: Option<u64>,
    pub expired: bool,
}

fn clip_chars(value: &str, max_chars: usize) -> String {
    let mut chars = value.chars();
    let prefix: String = chars.by_ref().take(max_chars).collect();
    if chars.next().is_some() {
        format!("{prefix}…")
    } else {
        prefix
    }
}

/// Computes the rolling process header model for one run/block.
pub fn describe_header(input: &DescribeHeaderInput<'_>, locale: Locale) -> HeaderModel {
    let ordered = ordered_process_entries(input.entries);
    let counted = counted_steps(&ordered);
    let counted_tools = counted.len();
    let families = step_families(&counted, 6);
    let queue = if input.status == Some(RunStatus::WaitingResource) {
        latest_computer_queue(&ordered)
    } else {
        None
    };

    let latest = ordered.iter().rev().find(|entry| match &entry.body {
        ProcessEntryBody::Tool { .. } => true,
        ProcessEntryBody::Reasoning { reasoning } => !reasoning.text.trim().is_empty(),
        ProcessEntryBody::Progress { text, .. } => !text.trim().is_empty(),
    });

    let running_tool = ordered
        .iter()
        .rev()
        .filter_map(ProcessEntry::as_step)
        .find(|step| step.status == ToolStepStatus::Running);

    let working = input.active && input.status == Some(RunStatus::Running);
    let failed = matches!(
        input.status,
        Some(RunStatus::Failed | RunStatus::Interrupted)
    );
    let stopped = input.status == Some(RunStatus::Cancelled);
    let waiting = matches!(
        input.status,
        Some(RunStatus::WaitingUser | RunStatus::WaitingResource)
    );
    let thinking = working
        && latest
            .and_then(ProcessEntry::as_reasoning)
            .is_some_and(|r| !r.done);

    let duration = input
        .duration_ms
        .map_or_else(String::new, |ms| format_process_elapsed(ms, locale));

    let state = if failed {
        HeaderState::Failed
    } else if stopped {
        HeaderState::Stopped
    } else if waiting {
        HeaderState::Waiting
    } else if input.active {
        HeaderState::Running
    } else {
        HeaderState::Done
    };

    let build = |id: String, label: String, sub: String, mono: bool, settled: String| HeaderModel {
        id,
        state,
        label,
        sub,
        mono,
        queue: queue.clone(),
        counted_tools,
        families: families.clone(),
        duration: settled,
    };

    if failed {
        let label = if duration.is_empty() {
            format_copy(locale, ClientCopyKey::StatusFailed, &[])
        } else {
            format_copy(
                locale,
                ClientCopyKey::ProcessFailedAfter,
                &[("duration", &duration)],
            )
        };
        return build(
            "failed".to_owned(),
            label,
            String::new(),
            false,
            String::new(),
        );
    }

    if stopped && input.expired {
        let label = if duration.is_empty() {
            format_copy(locale, ClientCopyKey::StatusExpired, &[])
        } else {
            format_copy(
                locale,
                ClientCopyKey::ProcessExpiredAfter,
                &[("duration", &duration)],
            )
        };
        return build(
            "expired".to_owned(),
            label,
            String::new(),
            false,
            String::new(),
        );
    }

    if stopped {
        let label = if duration.is_empty() {
            format_copy(locale, ClientCopyKey::StatusStopped, &[])
        } else {
            format_copy(
                locale,
                ClientCopyKey::ProcessStoppedAfter,
                &[("duration", &duration)],
            )
        };
        return build(
            "stopped".to_owned(),
            label,
            String::new(),
            false,
            String::new(),
        );
    }

    if input.status == Some(RunStatus::Cancelling) {
        return build(
            "stopping".to_owned(),
            format_copy(locale, ClientCopyKey::StatusStopping, &[]),
            String::new(),
            false,
            String::new(),
        );
    }

    if input.status == Some(RunStatus::Queued) {
        return build(
            "queued".to_owned(),
            format_copy(locale, ClientCopyKey::StatusQueued, &[]),
            String::new(),
            false,
            String::new(),
        );
    }

    if input.status == Some(RunStatus::WaitingResource) {
        let label = if let Some(q) = &queue {
            q.label(locale)
        } else if input
            .resource
            .is_some_and(|r| r.contains("desktop") || r.contains("computer"))
        {
            format_copy(locale, ClientCopyKey::ProcessWaitComputer, &[])
        } else {
            format_copy(locale, ClientCopyKey::ProcessWaitProject, &[])
        };
        let id = format!("wait:{label}");
        return build(id, label, String::new(), false, String::new());
    }

    if input.status == Some(RunStatus::WaitingUser) {
        let key = if input.waiting_kind == Some(WaitKind::ComputerPermission) {
            ClientCopyKey::StatusAwaitingPermission
        } else {
            ClientCopyKey::StatusAwaitingReply
        };
        let label = format_copy(locale, key, &[]);
        let id = format!("wait:{label}");
        return build(id, label, String::new(), false, String::new());
    }

    if working && let Some(tool) = running_tool {
        let info = tool_info(&tool.name, locale);
        let sub = clip_chars(&tool_subject(tool), 80);
        return build(
            format!("tool:{}", tool.id),
            info.running,
            sub,
            true,
            String::new(),
        );
    }

    if thinking {
        return build(
            "think".to_owned(),
            format_copy(locale, ClientCopyKey::ProcessThinking, &[]),
            String::new(),
            false,
            String::new(),
        );
    }

    if input.active {
        if ordered.is_empty() {
            return build(
                "work".to_owned(),
                format_copy(locale, ClientCopyKey::StatusProcessing, &[]),
                String::new(),
                false,
                String::new(),
            );
        }
        let key = if matches!(
            latest.map(|e| &e.body),
            Some(ProcessEntryBody::Progress { .. })
        ) {
            ClientCopyKey::ProcessReplying
        } else {
            ClientCopyKey::ProcessWriting
        };
        return build(
            "write".to_owned(),
            format_copy(locale, key, &[]),
            String::new(),
            false,
            String::new(),
        );
    }

    if input.status == Some(RunStatus::Completed) && !ordered.is_empty() {
        if counted_tools > 0 {
            let label_key = if duration.is_empty() {
                ClientCopyKey::StatusCompleted
            } else {
                ClientCopyKey::ProcessProcessed
            };
            let sub = format_count(
                locale,
                ClientCopyKey::ProcessToolCalls,
                counted_tools as u64,
            );
            return build(
                "done".to_owned(),
                format_copy(locale, label_key, &[]),
                sub,
                false,
                duration,
            );
        }
        let reasoned = ordered
            .iter()
            .any(|entry| matches!(entry.body, ProcessEntryBody::Reasoning { .. }));
        let label_key = if reasoned {
            ClientCopyKey::ProcessThought
        } else if !duration.is_empty() {
            ClientCopyKey::ProcessProcessed
        } else {
            ClientCopyKey::StatusCompleted
        };
        return build(
            "done".to_owned(),
            format_copy(locale, label_key, &[]),
            String::new(),
            false,
            duration,
        );
    }

    let key = if input.status == Some(RunStatus::Completed) {
        ClientCopyKey::StatusCompleted
    } else {
        ClientCopyKey::ProcessTitle
    };
    build(
        "done".to_owned(),
        format_copy(locale, key, &[]),
        String::new(),
        false,
        String::new(),
    )
}

/// Status-only line used on Bot/group/routine threads when `bot_process_visible` is `false`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorkStatus {
    pub state: HeaderState,
    pub label: String,
}

/// Computes the minimal status line when process steps are hidden (Bot policy).
///
/// Returns `None` for completed and failed runs (their answers and errors render directly).
pub fn describe_work_status(
    status: Option<RunStatus>,
    waiting_kind: Option<WaitKind>,
    resource: Option<&str>,
    expired: bool,
    locale: Locale,
) -> Option<WorkStatus> {
    let status = status?;
    match status {
        RunStatus::Running => Some(WorkStatus {
            state: HeaderState::Running,
            label: format_copy(locale, ClientCopyKey::StatusProcessing, &[]),
        }),
        RunStatus::Queued => Some(WorkStatus {
            state: HeaderState::Running,
            label: format_copy(locale, ClientCopyKey::StatusQueued, &[]),
        }),
        RunStatus::Cancelling => Some(WorkStatus {
            state: HeaderState::Running,
            label: format_copy(locale, ClientCopyKey::StatusStopping, &[]),
        }),
        RunStatus::WaitingUser => {
            let key = if waiting_kind == Some(WaitKind::ComputerPermission) {
                ClientCopyKey::StatusAwaitingPermission
            } else {
                ClientCopyKey::StatusAwaitingReply
            };
            Some(WorkStatus {
                state: HeaderState::Waiting,
                label: format_copy(locale, key, &[]),
            })
        }
        RunStatus::WaitingResource => {
            let key = if resource.is_some_and(|r| r.contains("desktop") || r.contains("computer")) {
                ClientCopyKey::ProcessWaitComputer
            } else {
                ClientCopyKey::ProcessWaitProject
            };
            Some(WorkStatus {
                state: HeaderState::Waiting,
                label: format_copy(locale, key, &[]),
            })
        }
        RunStatus::Cancelled => {
            let key = if expired {
                ClientCopyKey::StatusExpired
            } else {
                ClientCopyKey::StatusStopped
            };
            Some(WorkStatus {
                state: HeaderState::Stopped,
                label: format_copy(locale, key, &[]),
            })
        }
        RunStatus::Completed | RunStatus::Failed | RunStatus::Interrupted => None,
    }
}

// ── Run & Message Presentation (with `bot_process_visible` Policy) ────────────

/// Whether process timelines (steps & reasoning) should be visible for a thread.
pub const fn should_show_process(
    thread_kind: ThreadKind,
    origin: Option<&RunOrigin>,
    bot_process_visible: bool,
) -> bool {
    let is_bot_or_routine = matches!(thread_kind, ThreadKind::BotDirect | ThreadKind::BotGroup)
        || matches!(
            origin,
            Some(
                RunOrigin::Routine { .. }
                    | RunOrigin::Peer { .. }
                    | RunOrigin::PeerReply { .. }
                    | RunOrigin::Group { .. }
            )
        );
    if is_bot_or_routine {
        bot_process_visible
    } else {
        true
    }
}

/// Formats a routine result header (`"Routine · origin_name · time"`).
pub fn format_routine_header(origin_name: &str, formatted_time: &str, locale: Locale) -> String {
    format_copy(
        locale,
        ClientCopyKey::BotRoutineHeader,
        &[("name", origin_name), ("time", formatted_time)],
    )
}

/// Terminal-handoff projection for a persisted assistant message + optional cached live snapshot.
///
/// Distinctly separates `attachments` (persisted message attachments) from
/// `live_artifacts` (artifacts emitted by an active run snapshot) and honors
/// `bot_process_visible` so Bot threads with hidden process emit zero process items.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProjectedMessage {
    pub needs_terminal_snapshot: bool,
    pub show_process: bool,
    pub answer_text: String,
    pub copy_text: String,
    pub transcript_items: Vec<TranscriptItem>,
    pub header: Option<HeaderModel>,
    pub work_status: Option<WorkStatus>,
    pub waiting_prompt: Option<WaitingPrompt>,
    pub decisions: Vec<RunDecision>,
    /// Persisted attachments on the message record.
    pub attachments: Vec<ArtifactDto>,
    /// Live artifacts from the active run snapshot (distinct from persisted message attachments).
    pub live_artifacts: Vec<ArtifactDto>,
    pub routine_header: Option<String>,
    pub error_message: Option<String>,
    pub run_duration: Option<String>,
    pub is_live: bool,
}

/// What every message of one conversation is projected under.
#[derive(Debug, Clone, Copy)]
pub struct ViewContext {
    pub thread_kind: ThreadKind,
    pub bot_process_visible: bool,
    pub now: DateTime<Utc>,
    pub locale: Locale,
}

/// Projects one conversation message with its optional live [`RunViewState`],
/// strictly respecting `bot_process_visible`.
pub fn project_message(
    message: &MessageDto,
    live_run: Option<&RunViewState>,
    formatted_routine_time: Option<&str>,
    view: ViewContext,
) -> ProjectedMessage {
    let ViewContext {
        thread_kind,
        bot_process_visible,
        now,
        locale,
    } = view;
    let is_assistant = message.role == MessageRole::Assistant;
    let matching_run = if is_assistant {
        live_run.filter(|run| message.run_id == Some(run.run_id))
    } else {
        None
    };
    let needs_terminal_snapshot = matching_run.is_some_and(|run| {
        run.is_live()
            && message
                .run_status
                .is_some_and(|status| !is_live_run_status(status))
    });

    let effective_origin = message
        .origin
        .as_ref()
        .or_else(|| matching_run.map(|r| &r.origin));
    let show_process =
        is_assistant && should_show_process(thread_kind, effective_origin, bot_process_visible);

    let effective_status = if !is_assistant {
        None
    } else if needs_terminal_snapshot {
        message.run_status
    } else {
        matching_run
            .map(RunViewState::status)
            .or(message.run_status)
    };

    // Merge recorded decisions (assistant messages only: message first, then run snapshot).
    let mut decisions = if is_assistant {
        message.decisions.clone()
    } else {
        Vec::new()
    };
    if let Some(run) = matching_run {
        for decision in &run.decisions {
            if !decisions
                .iter()
                .any(|d| d.checkpoint_id == decision.checkpoint_id)
            {
                decisions.push(decision.clone());
            }
        }
    }
    let expired = effective_status == Some(RunStatus::Cancelled)
        && decisions
            .last()
            .is_some_and(|d| d.outcome == ochi_protocol::domain::DecisionOutcome::Expired);

    let waiting_prompt = if needs_terminal_snapshot {
        None
    } else {
        matching_run.and_then(|r| r.waiting_prompt().cloned())
    };
    let waiting_kind = waiting_prompt.as_ref().map(|p| p.kind);
    let waiting_resource = if needs_terminal_snapshot {
        None
    } else {
        matching_run.and_then(RunViewState::waiting_resource)
    };

    let entries: Vec<ProcessEntry> = if show_process {
        matching_run.map_or_else(Vec::new, |run| {
            run.items
                .iter()
                .filter(|item| {
                    !(needs_terminal_snapshot && matches!(item.body, ItemBody::Text { .. }))
                })
                .map(ProcessEntry::from_run_item)
                .collect()
        })
    } else {
        Vec::new()
    };

    let answer_text = if matching_run.is_none() || needs_terminal_snapshot {
        message.content.clone()
    } else if let Some(run) = matching_run {
        let reply = public_reply(&run.items, run.status());
        if reply.is_empty() {
            message.content.clone()
        } else {
            reply
        }
    } else {
        message.content.clone()
    };

    let copy_text = answer_text.clone();
    let is_live = effective_status.is_some_and(is_live_run_status);
    let active = effective_status.is_some_and(is_streamable_status);
    let duration_ms = if is_assistant {
        matching_run
            .filter(|_| !needs_terminal_snapshot)
            .and_then(|run| {
                process_elapsed_milliseconds(
                    Some(run.created_at),
                    Some(run.updated_at),
                    active,
                    now,
                )
            })
            .or(message.run_duration_ms)
    } else {
        None
    };
    let run_duration = duration_ms.map(|ms| format_process_elapsed(ms, locale));

    let (transcript_items, header, work_status) = if !is_assistant {
        (Vec::new(), None, None)
    } else if show_process {
        let plan = plan_transcript(&entries, effective_status, &answer_text);
        let header_model = if !entries.is_empty() || is_live {
            Some(describe_header(
                &DescribeHeaderInput {
                    status: effective_status,
                    active,
                    entries: &entries,
                    waiting_kind,
                    resource: waiting_resource,
                    duration_ms,
                    expired,
                },
                locale,
            ))
        } else if message.run_id.is_some()
            && (message.has_process || message.has_reasoning || message.step_count > 0)
        {
            let mut summary = describe_header(
                &DescribeHeaderInput {
                    status: effective_status,
                    active: false,
                    entries: &[],
                    waiting_kind: None,
                    resource: None,
                    duration_ms,
                    expired,
                },
                locale,
            );
            if summary.state == HeaderState::Done {
                let label_key = if message.has_reasoning && message.step_count == 0 {
                    ClientCopyKey::ProcessThought
                } else {
                    ClientCopyKey::ProcessTitle
                };
                summary.label = format_copy(locale, label_key, &[]);
                summary.duration =
                    duration_ms.map_or_else(String::new, |ms| format_process_elapsed(ms, locale));
                if message.step_count > 0 {
                    let key = if message.step_count == 1 {
                        ClientCopyKey::ProcessStep
                    } else {
                        ClientCopyKey::ProcessSteps
                    };
                    summary.sub = format_count(locale, key, u64::from(message.step_count));
                }
            }
            Some(summary)
        } else {
            None
        };
        (plan.items, header_model, None)
    } else {
        // Policy: zero steps/reasoning when `bot_process_visible` is off.
        let status_line = describe_work_status(
            effective_status,
            waiting_kind,
            waiting_resource,
            expired,
            locale,
        );
        (Vec::new(), None, status_line)
    };

    let routine_header = match effective_origin {
        Some(RunOrigin::Routine { origin_name, .. }) => {
            let time_str = formatted_routine_time.unwrap_or("");
            Some(format_routine_header(origin_name, time_str, locale))
        }
        _ => None,
    };

    let error_message = if is_assistant {
        message.run_error_message.clone().or_else(|| {
            matching_run.and_then(|run| match &run.phase {
                RunPhase::Terminal {
                    outcome:
                        ochi_protocol::domain::TerminalOutcome::Failed { message, .. }
                        | ochi_protocol::domain::TerminalOutcome::Interrupted { message, .. },
                } => Some(message.clone()),
                _ => None,
            })
        })
    } else {
        None
    };

    let attachments = message.attachments.clone();
    let live_artifacts = if let Some(run) = matching_run {
        if needs_terminal_snapshot {
            Vec::new()
        } else {
            run.artifacts.clone()
        }
    } else {
        Vec::new()
    };

    ProjectedMessage {
        needs_terminal_snapshot,
        show_process,
        answer_text,
        copy_text,
        transcript_items,
        header,
        work_status,
        waiting_prompt,
        decisions,
        attachments,
        live_artifacts,
        routine_header,
        error_message,
        run_duration,
        is_live,
    }
}

/// Stable React/TSX key for a chat message (`"assistant-{run_id}"` or `message.id`).
pub fn chat_message_key(message: &MessageDto) -> String {
    if message.role == MessageRole::Assistant
        && let Some(run_id) = message.run_id
    {
        format!("assistant-{run_id}")
    } else {
        message.id.to_string()
    }
}

// ── Validated Web Search Sources ──────────────────────────────────────────────

/// Validated search result item parsed from `web_search` tool output.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SearchResult {
    pub title: String,
    pub url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub published_at: Option<String>,
}

/// Parsed search output containing the query and deduplicated validated results.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SearchOutput {
    pub query: String,
    pub results: Vec<SearchResult>,
}

/// Normalized host and optional HTTPS favicon URL derived from a validated public URL.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WebsiteInfo {
    pub host: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub favicon: Option<String>,
    pub hue: u16,
}

/// Search results grouped by normalized site host.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GroupedSearchSource {
    pub site: WebsiteInfo,
    pub results: Vec<SearchResult>,
}

/// Validates and normalizes an HTTP(S) public web URL, rejecting credentials,
/// loopback/private/link-local IPs, local domains (`.localhost`, `.local`,
/// `.internal`, `.test`), and invalid host labels.
pub fn public_web_url(raw: &str) -> Option<String> {
    let url = Url::parse(raw).ok()?;
    if !matches!(url.scheme(), "http" | "https") {
        return None;
    }
    if !url.username().is_empty() || url.password().is_some() {
        return None;
    }
    if let Some(port) = url.port()
        && port == 0
    {
        return None;
    }
    match url.host()? {
        Host::Ipv4(ip) => {
            if is_non_public_ipv4(ip) {
                return None;
            }
        }
        Host::Ipv6(ip) => {
            if is_non_public_ipv6(ip) {
                return None;
            }
        }
        Host::Domain(domain) => {
            let host = domain.to_ascii_lowercase();
            let host = host.trim_end_matches('.');
            if !host.contains('.') || host.len() > 253 {
                return None;
            }
            for label in host.split('.') {
                if label.is_empty() || label.len() > 63 || !is_valid_dns_label(label) {
                    return None;
                }
            }
            if is_reserved_local_domain(host) {
                return None;
            }
            // Reject dotted-quad IPv4 encoded as a domain if parsed via fallback.
            if let Ok(ip) = host.parse::<Ipv4Addr>()
                && is_non_public_ipv4(ip)
            {
                return None;
            }
        }
    }
    Some(url.to_string())
}

const fn is_non_public_ipv4(ip: Ipv4Addr) -> bool {
    let octets = ip.octets();
    ip.is_private()
        || ip.is_loopback()
        || ip.is_link_local()
        || ip.is_unspecified()
        || ip.is_broadcast()
        || ip.is_multicast()
        || octets[0] == 0
}

const fn is_non_public_ipv6(ip: Ipv6Addr) -> bool {
    let segs = ip.segments();
    ip.is_loopback()
        || ip.is_unspecified()
        || ip.is_multicast()
        || (segs[0] & 0xfe00) == 0xfc00 // fc00::/7 unique local
        || (segs[0] & 0xffc0) == 0xfe80 // fe80::/10 link-local
}

fn is_valid_dns_label(label: &str) -> bool {
    let bytes = label.as_bytes();
    if bytes.is_empty() {
        return false;
    }
    if !bytes[0].is_ascii_alphanumeric() || !bytes[bytes.len() - 1].is_ascii_alphanumeric() {
        return false;
    }
    bytes
        .iter()
        .all(|b| b.is_ascii_alphanumeric() || *b == b'-')
}

fn is_reserved_local_domain(host: &str) -> bool {
    let last_label = host.rsplit('.').next().unwrap_or("");
    matches!(last_label, "localhost" | "local" | "internal" | "test")
}

/// Deterministic site hue in `0..360` matching `shared/conversation/searchSources.ts`.
pub fn site_hue(host: &str) -> u16 {
    let mut sum: u32 = 7;
    for ch in host.chars() {
        sum = (sum.wrapping_mul(31).wrapping_add(u32::from(ch))) % 360;
    }
    #[allow(clippy::cast_possible_truncation)]
    {
        sum as u16
    }
}

/// Extracts normalized host, HTTPS favicon URL, and deterministic hue from a public URL.
pub fn website_info(raw_url: &str) -> Option<WebsiteInfo> {
    let safe = public_web_url(raw_url)?;
    let parsed = Url::parse(&safe).ok()?;
    let host_raw = parsed.host_str()?;
    let host = host_raw
        .strip_prefix("www.")
        .unwrap_or(host_raw)
        .trim_end_matches('.')
        .to_owned();
    let favicon = if parsed.scheme() == "https" {
        let origin = parsed.origin().ascii_serialization();
        Some(format!("{origin}/favicon.ico"))
    } else {
        None
    };
    let hue = site_hue(&host);
    Some(WebsiteInfo { host, favicon, hue })
}

/// Parses and validates results from a `web_search` tool step (bounded to `max_results`, default 60).
pub fn parse_search_output(step: &ToolStep, max_results: usize) -> Option<SearchOutput> {
    if step.name != "web_search" {
        return None;
    }
    let output_str = step.output.as_deref()?;
    let parsed: Value = serde_json::from_str(output_str).ok()?;
    let map = parsed.as_object()?;
    let raw_results = map.get("results")?.as_array()?;

    let mut results = Vec::new();
    let mut seen = HashSet::new();
    for item in raw_results {
        let Some(row) = item.as_object() else {
            continue;
        };
        let Some(raw_url) = row.get("url").and_then(Value::as_str) else {
            continue;
        };
        let Some(url) = public_web_url(raw_url) else {
            continue;
        };
        if !seen.insert(url.clone()) {
            continue;
        }
        let title = row
            .get("title")
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
            .map(str::to_owned)
            .or_else(|| website_info(&url).map(|w| w.host))
            .unwrap_or_else(|| url.clone());
        let description = row
            .get("description")
            .and_then(Value::as_str)
            .map(str::to_owned);
        let published_at = row
            .get("published_at")
            .and_then(Value::as_str)
            .map(str::to_owned);
        results.push(SearchResult {
            title,
            url,
            description,
            published_at,
        });
        if results.len() >= max_results {
            break;
        }
    }

    let query = map
        .get("query")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .or_else(|| text_argument(step.arguments.as_ref(), &["query"]))
        .unwrap_or("")
        .to_owned();

    Some(SearchOutput { query, results })
}

/// Groups validated search results by normalized site host while preserving first-seen site order.
pub fn group_search_sources(results: &[SearchResult]) -> Vec<GroupedSearchSource> {
    let mut order: Vec<String> = Vec::new();
    let mut grouped: BTreeMap<String, GroupedSearchSource> = BTreeMap::new();
    for result in results {
        let Some(site) = website_info(&result.url) else {
            continue;
        };
        let key = site.host.clone();
        if let Some(bucket) = grouped.get_mut(&key) {
            bucket.results.push(result.clone());
        } else {
            order.push(key.clone());
            grouped.insert(
                key,
                GroupedSearchSource {
                    site,
                    results: vec![result.clone()],
                },
            );
        }
    }
    order
        .into_iter()
        .filter_map(|key| grouped.remove(&key))
        .collect()
}

// ── Entry Timing Clock, Elapsed Duration & Reasoning Effort Labels ────────────

/// Per-entry local arrival/completion timestamps (for entries that arrived live).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct EntryTime {
    pub started_at: DateTime<Utc>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub finished_at: Option<DateTime<Utc>>,
}

/// Tracks local arrival/completion timestamps for entries that appear after mount.
#[derive(Debug, Clone, Default)]
pub struct EntryClock {
    initial: HashSet<OccurrenceId>,
    times: HashMap<OccurrenceId, EntryTime>,
}

impl EntryClock {
    /// Creates a clock where `initial_entries` are marked historical (untimed).
    pub fn new(initial_entries: &[ProcessEntry]) -> Self {
        Self {
            initial: initial_entries.iter().map(|e| e.id.clone()).collect(),
            times: HashMap::new(),
        }
    }

    /// Updates live timestamps for any newly seen or newly completed entries at `now`.
    pub fn update(&mut self, timeline: &[ProcessEntry], now: DateTime<Utc>) {
        for entry in timeline {
            if self.initial.contains(&entry.id) {
                continue;
            }
            let record = self.times.entry(entry.id.clone()).or_insert(EntryTime {
                started_at: now,
                finished_at: None,
            });
            let done = match &entry.body {
                ProcessEntryBody::Reasoning { reasoning } => reasoning.done,
                ProcessEntryBody::Tool { step } => step.status != ToolStepStatus::Running,
                ProcessEntryBody::Progress { .. } => false,
            };
            if done && record.finished_at.is_none() {
                record.finished_at = Some(now);
            }
        }
    }

    /// Returns the `(started_at, updated_at)` time range covering `entries` if all were timed live.
    pub fn block_time_range(
        &self,
        entries: &[ProcessEntry],
    ) -> Option<(DateTime<Utc>, DateTime<Utc>)> {
        if entries.is_empty() {
            return None;
        }
        let mut from: Option<DateTime<Utc>> = None;
        let mut to: Option<DateTime<Utc>> = None;
        for entry in entries {
            let time = self.times.get(&entry.id)?;
            from = Some(from.map_or(time.started_at, |cur| cur.min(time.started_at)));
            let end = time.finished_at.unwrap_or(time.started_at);
            to = Some(to.map_or(end, |cur| cur.max(end)));
        }
        from.zip(to)
    }

    /// Looks up timing for one entry.
    pub fn get(&self, id: &OccurrenceId) -> Option<EntryTime> {
        self.times.get(id).copied()
    }
}

/// Computes elapsed run duration in milliseconds (`shared/conversation/timing.ts`).
pub fn process_elapsed_milliseconds(
    created_at: Option<DateTime<Utc>>,
    updated_at: Option<DateTime<Utc>>,
    active: bool,
    now: DateTime<Utc>,
) -> Option<u64> {
    let start = created_at?;
    let end = if active {
        updated_at.map_or(now, |u| now.max(u))
    } else {
        updated_at?
    };
    let diff = end.signed_duration_since(start).num_milliseconds();
    Some(u64::try_from(diff).unwrap_or(0))
}

/// Formats a reasoning effort string (`""`, `"low"`, `"xhigh"`, `"budget:2048"`, etc.)
/// into the localized display label (`shared/conversation/reasoningLabels.ts`).
pub fn effort_label(effort: &str, locale: Locale) -> String {
    if effort.is_empty() {
        return format_copy(locale, ClientCopyKey::ReasoningProviderDefault, &[]);
    }
    let key = match effort {
        "on" => Some(ClientCopyKey::ReasoningLevelOn),
        "off" => Some(ClientCopyKey::ReasoningLevelOff),
        "none" => Some(ClientCopyKey::ReasoningLevelNone),
        "minimal" => Some(ClientCopyKey::ReasoningLevelMinimal),
        "low" => Some(ClientCopyKey::ReasoningLevelLow),
        "medium" => Some(ClientCopyKey::ReasoningLevelMedium),
        "high" => Some(ClientCopyKey::ReasoningLevelHigh),
        "xhigh" => Some(ClientCopyKey::ReasoningLevelXhigh),
        "max" => Some(ClientCopyKey::ReasoningLevelMax),
        _ => None,
    };
    if let Some(copy_key) = key {
        return format_copy(locale, copy_key, &[]);
    }
    if let Some(raw_budget) = effort.strip_prefix("budget:")
        && !raw_budget.is_empty()
        && raw_budget.bytes().all(|b| b.is_ascii_digit())
        && let Ok(tokens) = raw_budget.parse::<u64>()
    {
        let grouped = crate::copy::format_grouped_u64(tokens);
        return format_copy(
            locale,
            ClientCopyKey::ReasoningBudgetValue,
            &[("count", &grouped)],
        );
    }
    effort.to_owned()
}
