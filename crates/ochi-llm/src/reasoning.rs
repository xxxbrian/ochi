//! Typed `ReasoningAccumulator` state machine.
//!
//! Handles streaming reasoning and summary deltas, snapshots, segment splits,
//! and multi-channel alias deduplication (`reasoning_details`, `reasoning`,
//! `reasoning_summary`, `reasoning_content`) cleanly in typed Rust without raw
//! JSON reflection hacks.

use std::collections::HashMap;

use ochi_protocol::domain::ReasoningKind;
use serde_json::Value;

/// Visible reasoning update emitted by [`ReasoningAccumulator`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReasoningUpdate {
    /// Stable occurrence source ID (scoped under the round prefix).
    pub id: String,
    pub kind: ReasoningKind,
    /// Incremental UTF-8 text (empty when only signalling `done`).
    pub text: String,
    /// `true` once this reasoning occurrence is finalized.
    pub done: bool,
}

#[derive(Debug, Clone)]
struct VisiblePart {
    id: String,
    kind: ReasoningKind,
    text: String,
    done: bool,
}

/// Core visible reasoning occurrence tracker shared across protocols.
#[derive(Debug)]
pub struct ReasoningAccumulator {
    prefix: String,
    parts: HashMap<String, VisiblePart>,
    order: Vec<String>,
    segments: HashMap<ReasoningKind, usize>,
}

impl ReasoningAccumulator {
    /// Creates a new accumulator whose emitted occurrence IDs start with `prefix`.
    pub fn new(prefix: impl Into<String>) -> Self {
        Self {
            prefix: prefix.into(),
            parts: HashMap::new(),
            order: Vec::new(),
            segments: HashMap::new(),
        }
    }

    /// Appends a simple delta under a kind-scoped segment key (opens a new
    /// segment if the previous segment of that kind was already finalized).
    pub fn push_delta(&mut self, kind: ReasoningKind, text: &str) -> Option<ReasoningUpdate> {
        if text.is_empty() {
            return None;
        }
        let kind_name = reasoning_kind_key(kind);
        let mut segment = *self.segments.get(&kind).unwrap_or(&0);
        let mut key = if segment > 1 {
            format!("{kind_name}:segment-{segment}")
        } else {
            kind_name.to_owned()
        };
        if self.parts.get(&key).is_some_and(|p| p.done) {
            segment = segment.max(1) + 1;
            key = format!("{kind_name}:segment-{segment}");
        }
        if segment == 0 {
            segment = 1;
        }
        self.segments.insert(kind, segment);
        self.push_part(kind, &key, text)
    }

    /// Appends incremental text to the occurrence identified by `key`.
    pub fn push_part(
        &mut self,
        kind: ReasoningKind,
        key: &str,
        text: &str,
    ) -> Option<ReasoningUpdate> {
        if text.is_empty() {
            return None;
        }
        let part = self.parts.entry(key.to_owned()).or_insert_with(|| {
            self.order.push(key.to_owned());
            VisiblePart {
                id: format!("{}:{key}", self.prefix),
                kind,
                text: String::new(),
                done: false,
            }
        });
        part.text.push_str(text);
        Some(ReasoningUpdate {
            id: part.id.clone(),
            kind: part.kind,
            text: text.to_owned(),
            done: part.done,
        })
    }

    /// Reconciles a snapshot (e.g. `.done` or completed output item) against
    /// previously streamed text, emitting only the unseen suffix and optionally
    /// marking the occurrence complete.
    pub fn apply_snapshot(
        &mut self,
        kind: ReasoningKind,
        key: &str,
        full_text: &str,
        done: bool,
    ) -> Vec<ReasoningUpdate> {
        let mut updates = Vec::new();
        let before_len = self.parts.get(key).map_or(0, |p| p.text.len());
        let matches_prefix = self
            .parts
            .get(key)
            .is_none_or(|p| full_text.starts_with(&p.text));

        if matches_prefix && full_text.len() > before_len {
            let suffix = &full_text[before_len..];
            if let Some(upd) = self.push_part(kind, key, suffix) {
                updates.push(upd);
            }
        }
        if done && let Some(upd) = self.finish_key(key) {
            updates.push(upd);
        }
        updates
    }

    /// Marks the occurrence for `key` finished if it exists and is still open.
    pub fn finish_key(&mut self, key: &str) -> Option<ReasoningUpdate> {
        let part = self.parts.get_mut(key)?;
        if part.done {
            return None;
        }
        part.done = true;
        Some(ReasoningUpdate {
            id: part.id.clone(),
            kind: part.kind,
            text: String::new(),
            done: true,
        })
    }

    /// Returns `true` if `key` exists and is already marked complete.
    pub fn is_key_done(&self, key: &str) -> bool {
        self.parts.get(key).is_some_and(|p| p.done)
    }

    /// Finalizes every open reasoning occurrence in insertion order.
    pub fn finish_all(&mut self) -> Vec<ReasoningUpdate> {
        let keys = self.order.clone();
        let mut updates = Vec::new();
        for key in keys {
            if let Some(upd) = self.finish_key(&key) {
                updates.push(upd);
            }
        }
        updates
    }
}

/// Normalized plaintext reasoning piece extracted from Chat Completions wire fields.
#[derive(Debug, Clone, PartialEq, Eq)]
struct ExtractedPart {
    kind: ReasoningKind,
    text: String,
    id: Option<String>,
    index: Option<i64>,
    slot: String,
}

#[derive(Debug, Clone)]
struct ChatIdentity {
    key: String,
    id: Option<String>,
    index: Option<i64>,
    slot: String,
}

/// Chat Completions multi-channel reasoning deduplicator & accumulator.
///
/// Gateways frequently mirror the same reasoning token across multiple fields
/// (`reasoning_details`, `reasoning`, `reasoning_summary`, `reasoning_content`).
/// This state machine extracts only documented plaintext fields (ignoring
/// encrypted signatures/opaque blobs) and suppresses same-frame mirrors cleanly.
#[derive(Debug)]
pub struct ChatReasoningTracker {
    visible: ReasoningAccumulator,
    parts: HashMap<String, Vec<ChatIdentity>>,
    current: HashMap<String, usize>,
}

impl ChatReasoningTracker {
    pub fn new(prefix: impl Into<String>) -> Self {
        Self {
            visible: ReasoningAccumulator::new(prefix),
            parts: HashMap::new(),
            current: HashMap::new(),
        }
    }

    /// Consumes a single Chat Completions delta frame's reasoning fields and
    /// returns deduplicated visible [`ReasoningUpdate`]s.
    pub fn ingest_delta(
        &mut self,
        reasoning_content: Option<&str>,
        reasoning: Option<&Value>,
        reasoning_summary: Option<&Value>,
        reasoning_details: Option<&Value>,
    ) -> Vec<ReasoningUpdate> {
        let channels: [(&str, Vec<ExtractedPart>); 4] = [
            (
                "details",
                reasoning_details.map_or_default(extract_reasoning_details),
            ),
            (
                "reasoning",
                reasoning
                    .map_or_default(|v| extract_reasoning_parts(v, ReasoningKind::Reasoning, "")),
            ),
            (
                "summary",
                reasoning_summary
                    .map_or_default(|v| extract_reasoning_parts(v, ReasoningKind::Summary, "")),
            ),
            (
                "content",
                reasoning_content
                    .filter(|s| !s.is_empty())
                    .map_or_default(|text| {
                        vec![ExtractedPart {
                            kind: ReasoningKind::Reasoning,
                            text: text.to_owned(),
                            id: None,
                            index: None,
                            slot: String::new(),
                        }]
                    }),
            ),
        ];

        let mut updates = Vec::new();
        let mut seen: HashMap<ReasoningKind, Vec<Vec<ExtractedPart>>> = HashMap::new();

        for (channel_name, parts) in channels {
            if parts.is_empty() {
                continue;
            }
            let mut by_kind: HashMap<ReasoningKind, Vec<ExtractedPart>> = HashMap::new();
            for p in &parts {
                by_kind.entry(p.kind).or_default().push(p.clone());
            }

            let mut mirrored: HashMap<ReasoningKind, bool> = HashMap::new();
            for (kind, group) in by_kind {
                let is_mirror = seen
                    .get(&kind)
                    .is_some_and(|priors| priors.iter().any(|p| is_same_frame_alias(p, &group)));
                if is_mirror {
                    mirrored.insert(kind, true);
                    let scope = format!("chat-{channel_name}-{}", reasoning_kind_key(kind));
                    if let Some(identities) = self.parts.get(&scope) {
                        for ident in identities {
                            if ident.id.is_none()
                                && ident.index.is_none()
                                && let Some(upd) = self.visible.finish_key(&ident.key)
                            {
                                updates.push(upd);
                            }
                        }
                    }
                } else {
                    seen.entry(kind).or_default().push(group);
                }
            }

            for part in parts {
                if mirrored.get(&part.kind).copied().unwrap_or(false) {
                    continue;
                }
                let key = self.resolve_identity(channel_name, &part);
                if let Some(upd) = self.visible.push_part(part.kind, &key, &part.text) {
                    updates.push(upd);
                }
            }
        }

        updates
    }

    /// Finalizes all open visible reasoning occurrences (e.g. when text or tool
    /// calls start, or when the stream finishes).
    pub fn finish_all(&mut self) -> Vec<ReasoningUpdate> {
        self.visible.finish_all()
    }

    fn resolve_identity(&mut self, source: &str, part: &ExtractedPart) -> String {
        let scope = format!("chat-{source}-{}", reasoning_kind_key(part.kind));
        let current_idx = self.current.get(&scope).copied();
        let list = self.parts.entry(scope.clone()).or_default();

        let mut matched_idx: Option<usize> = None;
        for (idx, candidate) in list.iter().enumerate().rev() {
            if let (Some(pid), Some(cid)) = (&part.id, &candidate.id)
                && pid != cid
            {
                continue;
            }
            if let (Some(pidx), Some(cidx)) = (part.index, candidate.index)
                && pidx != cidx
            {
                continue;
            }
            if (part.id.is_some() && candidate.id == part.id)
                || (part.index.is_some() && candidate.index == part.index)
            {
                matched_idx = Some(idx);
                break;
            }
            if part.id.is_none()
                && part.index.is_none()
                && ((part.slot.is_empty() && Some(idx) == current_idx)
                    || (!part.slot.is_empty() && candidate.slot == part.slot))
                && !self.visible.is_key_done(&candidate.key)
            {
                matched_idx = Some(idx);
                break;
            }
        }

        if matched_idx.is_none()
            && let Some(cidx) = current_idx
            && let Some(cur) = list.get(cidx)
            && cur.id.is_none()
            && cur.index.is_none()
            && cur.slot == part.slot
            && !self.visible.is_key_done(&cur.key)
        {
            matched_idx = Some(cidx);
        }

        let chosen_idx = if let Some(idx) = matched_idx {
            idx
        } else {
            let next_num = list.len() + 1;
            list.push(ChatIdentity {
                key: format!("{scope}-{next_num}"),
                id: None,
                index: None,
                slot: part.slot.clone(),
            });
            list.len() - 1
        };

        if let Some(id) = &part.id {
            list[chosen_idx].id = Some(id.clone());
        }
        if let Some(index) = part.index {
            list[chosen_idx].index = Some(index);
        }
        self.current.insert(scope, chosen_idx);
        list[chosen_idx].key.clone()
    }
}

#[derive(Debug, Clone)]
struct ResponsesReasoningItem {
    key: String,
    id: Option<String>,
    part_keys: Vec<String>,
}

/// OpenAI Responses API reasoning tracker handling output index / item ID
/// binding, summary & reasoning text deltas, and completed-item snapshots.
#[derive(Debug)]
pub struct ResponsesReasoningTracker {
    visible: ReasoningAccumulator,
    items: Vec<ResponsesReasoningItem>,
    by_index: HashMap<i64, usize>,
    by_id: HashMap<String, usize>,
    current: Option<usize>,
}

impl ResponsesReasoningTracker {
    pub fn new(prefix: impl Into<String>) -> Self {
        Self {
            visible: ReasoningAccumulator::new(prefix),
            items: Vec::new(),
            by_index: HashMap::new(),
            by_id: HashMap::new(),
            current: None,
        }
    }

    pub fn delta(
        &mut self,
        kind: ReasoningKind,
        output_index: Option<i64>,
        item_id: Option<&str>,
        part_index: i64,
        delta: &str,
    ) -> Option<ReasoningUpdate> {
        let item_idx = self.resolve_item(output_index, item_id, false);
        let key = self.part_key(item_idx, kind, part_index);
        self.visible.push_part(kind, &key, delta)
    }

    pub fn snapshot(
        &mut self,
        kind: ReasoningKind,
        output_index: Option<i64>,
        item_id: Option<&str>,
        part_index: i64,
        text: &str,
        done: bool,
    ) -> Vec<ReasoningUpdate> {
        let item_idx = self.resolve_item(output_index, item_id, false);
        let key = self.part_key(item_idx, kind, part_index);
        self.visible.apply_snapshot(kind, &key, text, done)
    }

    /// Reconciles a Responses `reasoning` output item (either `.added` or `.done`).
    pub fn apply_output_item(
        &mut self,
        output_index: Option<i64>,
        item_id: Option<&str>,
        summaries: &[&str],
        contents: &[&str],
        done: bool,
    ) -> Vec<ReasoningUpdate> {
        let item_idx = self.resolve_item(output_index, item_id, !done);
        let mut updates = Vec::new();
        for (i, text) in summaries.iter().enumerate() {
            let key = self.part_key(
                item_idx,
                ReasoningKind::Summary,
                i64::try_from(i).unwrap_or(0),
            );
            updates.extend(
                self.visible
                    .apply_snapshot(ReasoningKind::Summary, &key, text, done),
            );
        }
        for (i, text) in contents.iter().enumerate() {
            let key = self.part_key(
                item_idx,
                ReasoningKind::Reasoning,
                i64::try_from(i).unwrap_or(0),
            );
            updates.extend(
                self.visible
                    .apply_snapshot(ReasoningKind::Reasoning, &key, text, done),
            );
        }
        if done {
            let part_keys = self.items[item_idx].part_keys.clone();
            for key in part_keys {
                if let Some(upd) = self.visible.finish_key(&key) {
                    updates.push(upd);
                }
            }
        }
        updates
    }

    /// Marks every remaining open reasoning occurrence finished.
    pub fn finish_all(&mut self) -> Vec<ReasoningUpdate> {
        self.visible.finish_all()
    }

    fn resolve_item(
        &mut self,
        output_index: Option<i64>,
        item_id: Option<&str>,
        is_start: bool,
    ) -> usize {
        let non_empty_id = item_id.filter(|s| !s.is_empty());
        let mut found = non_empty_id.and_then(|id| self.by_id.get(id).copied());

        if found.is_none()
            && let Some(idx) = output_index
            && idx >= 0
            && let Some(&candidate_idx) = self.by_index.get(&idx)
        {
            let candidate_id = self.items[candidate_idx].id.as_deref();
            if non_empty_id.is_none() || candidate_id.is_none() || candidate_id == non_empty_id {
                found = Some(candidate_idx);
            }
        }

        if found.is_none()
            && !is_start
            && let Some(cur_idx) = self.current
            && self.items[cur_idx].id.is_none()
            && self.by_index.get(&-1) == Some(&cur_idx)
        {
            // Bind an unaddressed stream once the provider finally names it.
            found = Some(cur_idx);
            self.by_index.remove(&-1);
        }

        if found.is_none() && !is_start && output_index.is_none() && non_empty_id.is_none() {
            found = self.current;
        }

        let item_idx = if let Some(idx) = found {
            idx
        } else {
            let count = self.items.len() + 1;
            let key = if let Some(id) = non_empty_id {
                format!("item-{id}")
            } else if let Some(idx) = output_index {
                format!("output-{idx}")
            } else {
                format!("output-unindexed-{count}")
            };
            self.items.push(ResponsesReasoningItem {
                key,
                id: None,
                part_keys: Vec::new(),
            });
            self.items.len() - 1
        };

        if let Some(id) = non_empty_id {
            self.items[item_idx].id = Some(id.to_owned());
            self.by_id.insert(id.to_owned(), item_idx);
        }
        if let Some(idx) = output_index {
            self.by_index.insert(idx, item_idx);
        } else if non_empty_id.is_none() {
            self.by_index.insert(-1, item_idx);
        }
        self.current = Some(item_idx);
        item_idx
    }

    fn part_key(&mut self, item_idx: usize, kind: ReasoningKind, part_index: i64) -> String {
        let key = format!(
            "{}-{}-{part_index}",
            reasoning_kind_key(kind),
            self.items[item_idx].key
        );
        if !self.items[item_idx].part_keys.contains(&key) {
            self.items[item_idx].part_keys.push(key.clone());
        }
        key
    }
}

/// Merges streaming `reasoning_details` JSON array fragments for opaque replay.
pub fn merge_reasoning_details(previous: Option<Value>, next: Value) -> Value {
    let Some(after) = next.as_array() else {
        return next;
    };
    let mut before: Vec<Value> = previous
        .and_then(|v| v.as_array().cloned())
        .unwrap_or_default();

    for item in after {
        let Some(detail) = item.as_object() else {
            before.push(item.clone());
            continue;
        };
        let detail_type = detail.get("type").and_then(Value::as_str).unwrap_or("");
        let text_key = match detail_type {
            "reasoning.text" | "summary_text" => Some("text"),
            "reasoning.summary" => {
                if detail.get("summary").and_then(Value::as_str).is_some() {
                    Some("summary")
                } else {
                    Some("text")
                }
            }
            _ => None,
        };

        let mut merged = false;
        if let Some(key) = text_key
            && let Some(fragment) = detail.get(key).and_then(Value::as_str)
        {
            for idx in (0..before.len()).rev() {
                let adjacent = idx == before.len() - 1;
                let can_merge = before[idx].as_object().is_some_and(|last| {
                    last.get("type").and_then(Value::as_str) == Some(detail_type)
                        && same_reasoning_detail(last, detail, adjacent)
                        && mergeable_detail_fields(last, detail, key)
                });
                if can_merge && let Some(last) = before[idx].as_object_mut() {
                    let prev_str = last
                        .get(key)
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_owned();
                    last.insert(
                        key.to_owned(),
                        Value::String(format!("{prev_str}{fragment}")),
                    );
                    for (field, val) in detail {
                        let missing_or_empty = match last.get(field) {
                            None | Some(Value::Null) => true,
                            Some(Value::String(s)) => s.is_empty(),
                            _ => false,
                        };
                        if missing_or_empty {
                            last.insert(field.clone(), val.clone());
                        }
                    }
                    merged = true;
                    break;
                }
            }
        }
        if !merged {
            before.push(item.clone());
        }
    }
    Value::Array(before)
}

/// Merges streaming `reasoning` / `reasoning_summary` alias values for opaque replay.
pub fn merge_reasoning_value(previous: Option<Value>, next: Value) -> Value {
    if let Value::String(after) = &next {
        match &previous {
            None | Some(Value::Null) => return next,
            Some(Value::String(before)) => {
                return Value::String(format!("{before}{after}"));
            }
            _ => {}
        }
    }

    let was_object = next.is_object() && previous.as_ref().is_none_or(Value::is_object);
    let prior_arr = match previous {
        None | Some(Value::Null) => Value::Array(Vec::new()),
        Some(Value::Array(arr)) => Value::Array(arr),
        Some(other) => Value::Array(vec![other]),
    };
    let next_arr = match next {
        Value::Array(arr) => Value::Array(arr),
        other => Value::Array(vec![other]),
    };
    let mut merged = merge_reasoning_details(Some(prior_arr), next_arr);
    if was_object
        && let Value::Array(ref mut items) = merged
        && items.len() == 1
    {
        return items.remove(0);
    }
    merged
}

fn same_reasoning_detail(
    previous: &serde_json::Map<String, Value>,
    next: &serde_json::Map<String, Value>,
    adjacent: bool,
) -> bool {
    let mut shared = false;
    let mut identified = false;
    for field in ["id", "index"] {
        let next_val = next.get(field).filter(|v| !is_empty_json(v));
        let prev_val = previous.get(field).filter(|v| !is_empty_json(v));
        if let Some(nv) = next_val {
            identified = true;
            if let Some(pv) = prev_val {
                if pv != nv {
                    return false;
                }
                shared = true;
            }
        } else if prev_val.is_some() {
            identified = true;
        }
    }
    shared || (adjacent && !identified)
}

fn mergeable_detail_fields(
    previous: &serde_json::Map<String, Value>,
    next: &serde_json::Map<String, Value>,
    text_key: &str,
) -> bool {
    for (field, val) in next {
        if field == text_key || is_empty_json(val) {
            continue;
        }
        if let Some(prev) = previous.get(field)
            && !is_empty_json(prev)
            && prev != val
        {
            return false;
        }
    }
    true
}

fn is_empty_json(v: &Value) -> bool {
    match v {
        Value::Null => true,
        Value::String(s) => s.is_empty(),
        _ => false,
    }
}

fn reasoning_kind_key(kind: ReasoningKind) -> &'static str {
    match kind {
        ReasoningKind::Reasoning => "reasoning",
        ReasoningKind::Summary => "summary",
    }
}

fn extract_reasoning_details(value: &Value) -> Vec<ExtractedPart> {
    let Some(arr) = value.as_array() else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for (idx, item) in arr.iter().enumerate() {
        let Some(kind_str) = item.get("type").and_then(Value::as_str) else {
            continue;
        };
        if matches!(
            kind_str,
            "reasoning.text" | "reasoning.summary" | "summary_text"
        ) {
            let slot = if arr.len() > 1 {
                format!("/{idx}")
            } else {
                String::new()
            };
            out.extend(extract_reasoning_parts(
                item,
                ReasoningKind::Reasoning,
                &slot,
            ));
        }
    }
    out
}

fn extract_reasoning_parts(
    value: &Value,
    default_kind: ReasoningKind,
    slot: &str,
) -> Vec<ExtractedPart> {
    match value {
        Value::String(text) => {
            if text.is_empty() {
                Vec::new()
            } else {
                vec![ExtractedPart {
                    kind: default_kind,
                    text: text.clone(),
                    id: None,
                    index: None,
                    slot: slot.to_owned(),
                }]
            }
        }
        Value::Array(items) => {
            let mut out = Vec::new();
            for (idx, item) in items.iter().enumerate() {
                let child_slot = if items.len() > 1 {
                    format!("{slot}/{idx}")
                } else {
                    slot.to_owned()
                };
                out.extend(extract_reasoning_parts(item, default_kind, &child_slot));
            }
            out
        }
        Value::Object(map) => {
            let kind = match map.get("type").and_then(Value::as_str).unwrap_or("") {
                "" | "text" => default_kind,
                "reasoning.text" => ReasoningKind::Reasoning,
                "summary_text" | "reasoning.summary" => ReasoningKind::Summary,
                _ => return Vec::new(),
            };
            let text = map
                .get("text")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .or_else(|| map.get("summary").and_then(Value::as_str))
                .unwrap_or("");
            if text.is_empty() {
                return Vec::new();
            }
            let id = map
                .get("id")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned);
            let index = map.get("index").and_then(Value::as_i64);
            vec![ExtractedPart {
                kind,
                text: text.to_owned(),
                id,
                index,
                slot: slot.to_owned(),
            }]
        }
        _ => Vec::new(),
    }
}

fn is_same_frame_alias(first: &[ExtractedPart], second: &[ExtractedPart]) -> bool {
    let summarize = |parts: &[ExtractedPart]| -> (String, bool) {
        let mut joined = String::new();
        let mut identified = false;
        for p in parts {
            joined.push_str(&p.text);
            identified |= p.id.is_some() || p.index.is_some();
        }
        (joined, identified)
    };
    let (before, first_id) = summarize(first);
    let (after, second_id) = summarize(second);
    if before.is_empty() || before != after {
        return false;
    }
    if (first_id && second_id) || (first.len() > 1 && second.len() > 1) {
        if first.len() != second.len() {
            return false;
        }
        for (a, b) in first.iter().zip(second.iter()) {
            if a.text != b.text {
                return false;
            }
            if let (Some(aid), Some(bid)) = (&a.id, &b.id)
                && aid != bid
            {
                return false;
            }
            if let (Some(aidx), Some(bidx)) = (a.index, b.index)
                && aidx != bidx
            {
                return false;
            }
        }
    }
    true
}
