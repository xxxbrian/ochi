//! Zero-intrusion HTTP provider trace capture & redaction.
//!
//! Design invariants:
//! - Checks the [`TraceSink`] switch at the start of each individual HTTP attempt.
//!   When disabled, incurs zero allocations and wraps nothing.
//! - Redacts credentials, cookies, bearer/basic tokens, sensitive query params,
//!   and secret values in headers, URLs, JSON bodies, and SSE lines.
//! - Omits binary payloads (images, audio, video, embeddings, `b64_json`,
//!   `encrypted_content`, multipart image uploads).
//! - Caps captured body bytes at 1 MiB and SSE lines at 2048 lines.
//! - Flushes completed traces through a bounded non-blocking callback/channel
//!   so token delivery never stalls.

use std::collections::BTreeMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, OnceLock};

use base64::Engine;
use chrono::{DateTime, Utc};
use http::{HeaderMap, HeaderName};
use ochi_protocol::domain::{ProviderProtocol, TokenUsage};
use ochi_protocol::ids::{ModelId, ProviderId, RunId, ThreadId, TraceId};
use percent_encoding::{NON_ALPHANUMERIC, utf8_percent_encode};
use regex::Regex;
use serde::{Deserialize, Serialize};
use tokio::sync::mpsc;
use url::Url;

use crate::config::ProviderConfig;
use crate::error::ModelError;

/// Maximum captured request or response body bytes (1 MiB).
pub const PROVIDER_TRACE_BODY_LIMIT: usize = 1 << 20;

/// Maximum captured SSE lines per streaming response.
pub const PROVIDER_TRACE_CHUNK_LIMIT: usize = 2048;

/// Metadata identifying the run/session/purpose attached to a provider attempt.
#[derive(Debug, Clone, Default)]
pub struct TraceContext {
    pub run_id: Option<RunId>,
    pub thread_id: Option<ThreadId>,
    pub round: Option<String>,
    pub attempt: u32,
    pub purpose: String,
}

impl TraceContext {
    /// Creates a trace context with a given purpose (e.g. `"chat"`, `"compaction"`, `"title"`).
    pub fn with_purpose(purpose: impl Into<String>) -> Self {
        Self {
            purpose: purpose.into(),
            attempt: 1,
            ..Self::default()
        }
    }
}

/// One ordered, redacted SSE wire line captured during streaming.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProviderStreamChunk {
    pub sequence: u32,
    pub at_ms: i64,
    pub data: String,
}

/// Admin-only diagnostic record of one outbound provider HTTP attempt.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProviderTrace {
    pub id: TraceId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run_id: Option<RunId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thread_id: Option<ThreadId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub round: Option<String>,
    pub attempt: u32,
    pub purpose: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider_id: Option<ProviderId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_id: Option<ModelId>,
    pub model: String,
    pub protocol: ProviderProtocol,
    pub method: String,
    pub url: String,
    pub stream: bool,
    pub request_headers: BTreeMap<String, Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub request_body: Option<String>,
    pub request_bytes: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status_code: Option<u16>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub response_headers: BTreeMap<String, Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub request_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub response_body: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub stream_chunks: Vec<ProviderStreamChunk>,
    pub response_bytes: u64,
    pub captured_bytes: usize,
    pub started_at: DateTime<Utc>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub first_byte_at: Option<DateTime<Utc>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub first_token_at: Option<DateTime<Utc>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_data_at: Option<DateTime<Utc>>,
    pub finished_at: DateTime<Utc>,
    pub duration_ms: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ttfb_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ttft_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub finish_reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub response_status: Option<String>,
    pub saw_done: bool,
    pub saw_completed: bool,
    pub saw_eof: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub usage: Option<TokenUsage>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_class: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub read_error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub upstream_error_code: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub upstream_error_type: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub upstream_error: Option<String>,
    pub request_truncated: bool,
    pub response_truncated: bool,
    pub truncated: bool,
    pub redacted: bool,
}

/// Bounded destination for provider traces plus the runtime debug switch that
/// every HTTP attempt checks when it starts. Clones share both.
#[derive(Debug, Clone)]
pub struct TraceSink {
    enabled: Arc<AtomicBool>,
    tx: mpsc::Sender<ProviderTrace>,
}

impl TraceSink {
    /// Creates a sink and the receiver its traces arrive on.
    pub fn channel(capacity: usize, enabled: bool) -> (Self, mpsc::Receiver<ProviderTrace>) {
        let (tx, rx) = mpsc::channel(capacity.max(1));
        let enabled = Arc::new(AtomicBool::new(enabled));
        (Self { enabled, tx }, rx)
    }

    /// Turns tracing on or off for attempts that start from now on.
    pub fn set_enabled(&self, enabled: bool) {
        self.enabled.store(enabled, Ordering::Relaxed);
    }

    /// Reads the debug switch.
    pub fn is_enabled(&self) -> bool {
        self.enabled.load(Ordering::Relaxed)
    }

    fn submit(&self, trace: ProviderTrace) {
        // Best effort: a full queue drops the trace rather than stalling streaming.
        let _ = self.tx.try_send(trace);
    }
}

#[derive(Debug, Clone, Copy)]
struct LineArrival {
    end: usize,
    at_ms: i64,
}

/// Active per-attempt trace recorder (allocated only when tracing is enabled
/// at attempt start).
pub struct TraceRecorder {
    trace: ProviderTrace,
    sink: TraceSink,
    redactor: TraceRedactor,
    response_buf: Vec<u8>,
    arrivals: Vec<LineArrival>,
    content_length: Option<u64>,
    streaming: bool,
    binary: bool,
    finished: bool,
}

impl std::fmt::Debug for TraceRecorder {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("TraceRecorder")
            .field("trace_id", &self.trace.id)
            .field("purpose", &self.trace.purpose)
            .field("finished", &self.finished)
            .finish_non_exhaustive()
    }
}

impl TraceRecorder {
    /// Starts capturing a provider attempt if and only if `config.trace_sink` is
    /// enabled at this moment.
    pub fn start(
        config: &ProviderConfig,
        ctx: &TraceContext,
        method: &str,
        url: &str,
        request_headers: &HeaderMap,
        request_body: Option<&[u8]>,
    ) -> Option<Self> {
        let sink = config
            .trace_sink
            .as_ref()
            .filter(|s| s.is_enabled())?
            .clone();
        let parsed_url = Url::parse(url).ok();
        let mut redactor = TraceRedactor::new(config, parsed_url.as_ref(), request_headers);

        let started_at = Utc::now();
        let content_type = request_headers
            .get(http::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_ascii_lowercase();

        let purpose = if !ctx.purpose.is_empty() {
            ctx.purpose.clone()
        } else if url.contains("/embeddings") {
            "embedding".to_owned()
        } else if url.contains("/images/") {
            "image".to_owned()
        } else if url.contains("/audio/") {
            "speech".to_owned()
        } else {
            "chat".to_owned()
        };

        let request_bytes = request_body.map_or(0, |b| b.len() as u64);
        let mut request_truncated = false;
        let captured_request_body = if content_type.starts_with("multipart/") {
            redactor.changed = true;
            Some("[multipart payload omitted]".to_owned())
        } else if is_binary_content_type(&content_type) {
            redactor.changed = true;
            Some("[binary payload omitted]".to_owned())
        } else if let Some(bytes) = request_body {
            if bytes.len() > PROVIDER_TRACE_BODY_LIMIT {
                request_truncated = true;
                Some("[request body exceeds debug capture limit]".to_owned())
            } else {
                let raw = String::from_utf8_lossy(bytes);
                let redacted = redactor.redact_body(&raw, false);
                if redacted.len() > PROVIDER_TRACE_BODY_LIMIT {
                    request_truncated = true;
                    Some("[redacted request body exceeds debug capture limit]".to_owned())
                } else {
                    Some(redacted)
                }
            }
        } else {
            None
        };

        let stream = request_body
            .and_then(|b| serde_json::from_slice::<serde_json::Value>(b).ok())
            .and_then(|v| v.get("stream").and_then(serde_json::Value::as_bool))
            .unwrap_or(false);

        let redacted_url = match parsed_url.as_ref() {
            Some(u) => redactor.redact_url(u),
            None => redactor.redact_text(url),
        };
        let redacted_headers = redactor.redact_headers(request_headers);

        let trace = ProviderTrace {
            id: TraceId::new_v7(),
            run_id: ctx.run_id,
            thread_id: ctx.thread_id,
            round: ctx.round.clone(),
            attempt: ctx.attempt.max(1),
            purpose,
            provider_id: config.provider_id,
            model_id: config.model_id,
            model: config.remote_model.clone(),
            protocol: config.protocol,
            method: method.to_owned(),
            url: redacted_url,
            stream,
            request_headers: redacted_headers,
            request_body: captured_request_body,
            request_bytes,
            status_code: None,
            response_headers: BTreeMap::new(),
            request_id: None,
            response_body: None,
            stream_chunks: Vec::new(),
            response_bytes: 0,
            captured_bytes: 0,
            started_at,
            first_byte_at: None,
            first_token_at: None,
            last_data_at: None,
            finished_at: started_at,
            duration_ms: 0,
            ttfb_ms: None,
            ttft_ms: None,
            finish_reason: None,
            response_status: None,
            saw_done: false,
            saw_completed: false,
            saw_eof: false,
            usage: None,
            error_class: None,
            error: None,
            read_error: None,
            upstream_error_code: None,
            upstream_error_type: None,
            upstream_error: None,
            request_truncated,
            response_truncated: false,
            truncated: request_truncated,
            redacted: redactor.changed,
        };

        Some(Self {
            trace,
            sink,
            redactor,
            response_buf: Vec::new(),
            arrivals: Vec::new(),
            content_length: None,
            streaming: false,
            binary: false,
            finished: false,
        })
    }

    /// Records response status and headers once the HTTP response arrives.
    pub fn record_response_headers(
        &mut self,
        status: u16,
        headers: &HeaderMap,
        content_length: Option<u64>,
    ) {
        let now = Utc::now();
        if self.trace.first_byte_at.is_none() {
            self.trace.first_byte_at = Some(now);
        }
        self.trace.status_code = Some(status);
        self.content_length = content_length;

        let content_type = headers
            .get(http::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_ascii_lowercase();
        self.binary = is_binary_content_type(&content_type)
            || self.trace.purpose == "image_download"
            || self.trace.purpose == "speech";
        self.streaming = content_type.contains("text/event-stream")
            || (self.trace.stream
                && (200..300).contains(&status)
                && !content_type.contains("json")
                && !self.binary);

        self.redactor.learn_headers(headers);
        self.trace.response_headers = self.redactor.redact_headers(headers);

        for name in [
            "x-request-id",
            "request-id",
            "openai-request-id",
            "x-amzn-requestid",
            "cf-ray",
            "traceparent",
        ] {
            if let Ok(hdr) = HeaderName::from_bytes(name.as_bytes())
                && let Some(val) = headers.get(&hdr).and_then(|v| v.to_str().ok())
                && !val.is_empty()
            {
                self.trace.request_id = Some(val.to_owned());
                break;
            }
        }
    }

    /// Records raw bytes received from the HTTP response body stream.
    pub fn record_chunk(&mut self, bytes: &[u8]) {
        if self.finished || bytes.is_empty() {
            return;
        }
        let now = Utc::now();
        if self.trace.first_byte_at.is_none() {
            self.trace.first_byte_at = Some(now);
        }
        self.trace.last_data_at = Some(now);
        self.trace.response_bytes = self.trace.response_bytes.saturating_add(bytes.len() as u64);

        if self.binary {
            return;
        }

        let remaining = PROVIDER_TRACE_BODY_LIMIT.saturating_sub(self.response_buf.len());
        let mut keep = bytes.len().min(remaining);
        let at_ms = now
            .signed_duration_since(self.trace.started_at)
            .num_milliseconds();

        if self.streaming {
            let mut offset = 0;
            while offset < keep {
                if self.arrivals.len() >= PROVIDER_TRACE_CHUNK_LIMIT {
                    keep = offset;
                    break;
                }
                if let Some(pos) = bytes[offset..keep].iter().position(|&b| b == b'\n') {
                    offset += pos + 1;
                    self.arrivals.push(LineArrival {
                        end: self.response_buf.len() + offset,
                        at_ms,
                    });
                } else {
                    break;
                }
            }
        }

        self.response_buf.extend_from_slice(&bytes[..keep]);
        if keep < bytes.len() {
            self.trace.response_truncated = true;
        }
    }

    /// Marks the arrival of the first visible/tool token (for TTFT accounting).
    pub fn record_first_token(&mut self) {
        if self.trace.first_token_at.is_none() {
            self.trace.first_token_at = Some(Utc::now());
        }
    }

    /// Marks clean EOF on the response stream.
    pub fn record_eof(&mut self) {
        self.trace.saw_eof = true;
    }

    /// Records a stream read error.
    pub fn record_read_error(&mut self, err: &str) {
        self.trace.read_error = Some(err.to_owned());
    }

    /// Records stream termination metadata (`finish_reason`, `status`, `[DONE]`, `response.completed`).
    pub fn record_terminal(
        &mut self,
        finish_reason: Option<&str>,
        response_status: Option<&str>,
        saw_done: bool,
        saw_completed: bool,
    ) {
        if let Some(r) = finish_reason.filter(|s| !s.is_empty()) {
            self.trace.finish_reason = Some(r.to_owned());
        }
        if let Some(s) = response_status.filter(|s| !s.is_empty()) {
            self.trace.response_status = Some(s.to_owned());
        }
        self.trace.saw_done |= saw_done;
        self.trace.saw_completed |= saw_completed;
    }

    /// Records an upstream provider error payload encountered inside the stream.
    pub fn record_upstream_error(
        &mut self,
        code: Option<&str>,
        kind: Option<&str>,
        message: Option<&str>,
    ) {
        self.trace.upstream_error_code = code.filter(|s| !s.is_empty()).map(ToOwned::to_owned);
        self.trace.upstream_error_type = kind.filter(|s| !s.is_empty()).map(ToOwned::to_owned);
        self.trace.upstream_error = message.filter(|s| !s.is_empty()).map(ToOwned::to_owned);
    }

    /// Finalizes the trace, performs full redaction, and hands it to the sink without blocking.
    pub fn finish(mut self, usage: Option<&TokenUsage>, err: Option<&ModelError>) {
        if self.finished {
            return;
        }
        self.finished = true;

        let finished_at = Utc::now();
        self.trace.finished_at = finished_at;
        self.trace.duration_ms = finished_at
            .signed_duration_since(self.trace.started_at)
            .num_milliseconds();
        if let Some(fb) = self.trace.first_byte_at {
            self.trace.ttfb_ms = Some(
                fb.signed_duration_since(self.trace.started_at)
                    .num_milliseconds(),
            );
        }
        if let Some(ft) = self.trace.first_token_at {
            self.trace.ttft_ms = Some(
                ft.signed_duration_since(self.trace.started_at)
                    .num_milliseconds(),
            );
        }
        if let Some(u) = usage {
            self.trace.usage = Some(u.clone());
        }
        if let Some(e) = err {
            self.trace.error_class = Some(e.class.as_str().to_owned());
            let mut msg = e.display_message();
            if let Some(ref detail) = e.detail {
                msg.push_str(": ");
                msg.push_str(detail);
            }
            self.trace.error = Some(msg);
        }

        self.trace.captured_bytes = self.response_buf.len();
        if let Some(len) = self.content_length
            && len > self.trace.response_bytes
        {
            self.trace.response_truncated = true;
        }

        let raw = String::from_utf8_lossy(&self.response_buf).into_owned();
        if self.binary {
            self.trace.response_body = Some("[binary payload omitted]".to_owned());
            self.redactor.changed = true;
        } else if self.streaming {
            self.trace.stream_chunks = self.extract_sse_chunks(&raw);
        } else if !raw.is_empty() {
            if self.trace.response_truncated
                && serde_json::from_str::<serde_json::Value>(&raw).is_err()
            {
                self.trace.response_body =
                    Some("[incomplete response body exceeds debug capture limit]".to_owned());
            } else {
                let redacted = self.redactor.redact_body(&raw, false);
                if redacted.len() > PROVIDER_TRACE_BODY_LIMIT {
                    self.trace.response_truncated = true;
                    self.trace.response_body =
                        Some("[redacted response body exceeds debug capture limit]".to_owned());
                } else {
                    self.trace.response_body = Some(redacted);
                }
            }
        }

        if !self.trace.stream
            && !self.binary
            && self.trace.first_token_at.is_none()
            && self.trace.error_class.is_none()
            && self.trace.purpose != "embedding"
            && let Some(last) = self.trace.last_data_at
        {
            self.trace.first_token_at = Some(last);
            self.trace.ttft_ms = Some(
                last.signed_duration_since(self.trace.started_at)
                    .num_milliseconds(),
            );
        }

        // Second-pass redaction across string fields using any secrets discovered in responses.
        self.trace.url = self.redactor.redact_text(&self.trace.url);
        if let Some(ref mut body) = self.trace.request_body {
            let clean = self.redactor.redact_body(body, false);
            if clean.len() > PROVIDER_TRACE_BODY_LIMIT {
                "[redacted request body exceeds debug capture limit]".clone_into(body);
                self.trace.request_truncated = true;
            } else {
                *body = clean;
            }
        }
        redact_opt(&mut self.redactor, &mut self.trace.request_id);
        redact_opt(&mut self.redactor, &mut self.trace.error);
        redact_opt(&mut self.redactor, &mut self.trace.read_error);
        redact_opt(&mut self.redactor, &mut self.trace.upstream_error_code);
        redact_opt(&mut self.redactor, &mut self.trace.upstream_error_type);
        redact_opt(&mut self.redactor, &mut self.trace.upstream_error);
        redact_opt(&mut self.redactor, &mut self.trace.finish_reason);
        redact_opt(&mut self.redactor, &mut self.trace.response_status);

        self.trace.truncated = self.trace.request_truncated || self.trace.response_truncated;
        self.trace.redacted = self.trace.redacted || self.redactor.changed;

        self.sink.submit(self.trace);
    }

    fn extract_sse_chunks(&mut self, raw: &str) -> Vec<ProviderStreamChunk> {
        let mut chunks = Vec::new();
        let mut offset = 0usize;
        let mut arrival_idx = 0usize;
        let mut captured = 0usize;

        while offset < raw.len() {
            let line_len = if let Some(pos) = raw[offset..].find('\n') {
                pos + 1
            } else if self.trace.response_truncated {
                break;
            } else {
                raw.len() - offset
            };
            if chunks.len() >= PROVIDER_TRACE_CHUNK_LIMIT {
                self.trace.response_truncated = true;
                break;
            }
            let end = offset + line_len;
            while arrival_idx + 1 < self.arrivals.len() && self.arrivals[arrival_idx].end < end {
                arrival_idx += 1;
            }
            let at_ms =
                if arrival_idx < self.arrivals.len() && self.arrivals[arrival_idx].end >= end {
                    self.arrivals[arrival_idx].at_ms
                } else if let Some(last) = self.trace.last_data_at {
                    last.signed_duration_since(self.trace.started_at)
                        .num_milliseconds()
                } else {
                    0
                };

            let raw_line = &raw[offset..end];
            let redacted_line = if let Some(data) = raw_line.strip_prefix("data:") {
                if data.trim() == "[DONE]" {
                    self.trace.saw_done = true;
                    raw_line.to_owned()
                } else {
                    format!("data:{}", self.redactor.redact_body(data, true))
                }
            } else {
                self.redactor.redact_text(raw_line)
            };

            if captured + redacted_line.len() > PROVIDER_TRACE_BODY_LIMIT {
                self.trace.response_truncated = true;
                break;
            }
            captured += redacted_line.len();
            let sequence = u32::try_from(chunks.len() + 1).unwrap_or(u32::MAX);
            chunks.push(ProviderStreamChunk {
                sequence,
                at_ms,
                data: redacted_line,
            });
            offset = end;
        }
        chunks
    }
}

fn redact_opt(redactor: &mut TraceRedactor, slot: &mut Option<String>) {
    if let Some(val) = slot {
        *val = redactor.redact_text(val);
    }
}

fn is_binary_content_type(content_type: &str) -> bool {
    let ct = content_type.to_ascii_lowercase();
    ct.starts_with("image/")
        || ct.starts_with("audio/")
        || ct.starts_with("video/")
        || ct.contains("application/octet-stream")
}

fn public_trace_header(key: &str) -> bool {
    matches!(
        key.to_ascii_lowercase().as_str(),
        "accept"
            | "content-type"
            | "user-agent"
            | "openai-organization"
            | "openai-project"
            | "anthropic-version"
            | "openai-beta"
            | "x-request-id"
    )
}

fn sensitive_trace_key(key: &str) -> bool {
    let normalized: String = key
        .chars()
        .filter(|c| !matches!(c, '-' | '_' | '.' | ' '))
        .map(|c| c.to_ascii_lowercase())
        .collect();
    normalized.contains("authorization")
        || normalized.contains("apikey")
        || normalized.contains("accesskey")
        || normalized.contains("privatekey")
        || normalized.contains("password")
        || normalized.contains("passwd")
        || normalized.contains("cookie")
        || normalized.contains("secret")
        || normalized.contains("credential")
        || normalized.ends_with("token")
        || normalized.contains("signature")
        || normalized == "key"
        || normalized == "sig"
}

fn binary_json_key(key: &str) -> bool {
    matches!(
        key.to_ascii_lowercase().as_str(),
        "b64_json"
            | "image_base64"
            | "image_data"
            | "image_url"
            | "encrypted_content"
            | "embedding"
    )
}

struct TracePatterns {
    credential: Regex,
    bearer: Regex,
    api_token: Regex,
    data_uri: Regex,
    binary_json: Regex,
    url: Regex,
}

fn patterns() -> &'static TracePatterns {
    static PATTERNS: OnceLock<TracePatterns> = OnceLock::new();
    PATTERNS.get_or_init(|| TracePatterns {
        credential: compile_regex(
            r#"(?i)(\b(?:authorization|proxy-authorization|api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|password|passwd|cookie|set-cookie)\b["']?\s*[=:]\s*(?:(?:Bearer|Basic)\s+)?)(?:"(?:[^"\\]|\\.)*"|'[^']*'|\[REDACTED\]|[^\s,;}\]&"']+)"#,
        ),
        bearer: compile_regex(r"(?i)\b(Bearer|Basic)\s+[A-Za-z0-9_./+~=-]+"),
        api_token: compile_regex(r"\b(?:sk-|ghp_|github_pat_|xox[bp]-)[A-Za-z0-9_-]{8,}"),
        data_uri: compile_regex(r#"data:[A-Za-z0-9.+/-]+(?:;[^,\s"]*)?;base64,[A-Za-z0-9+/=_-]+"#),
        binary_json: compile_regex(
            r#"(?is)("(?:b64_json|image_base64|image_data|encrypted_content|embedding|image_url)"\s*:\s*)(?:"(?:[^"\\]|\\.)*(?:"|$)|\[[^\]]*(?:\]|$))"#,
        ),
        url: compile_regex(r#"https?://[^\s<>"']+"#),
    })
}

fn compile_regex(pattern: &str) -> Regex {
    match Regex::new(pattern) {
        Ok(re) => re,
        Err(_) => Regex::new("$^").unwrap_or_else(|_| unreachable!()),
    }
}

pub fn redact_tool_arguments(args: &serde_json::Value) -> serde_json::Value {
    let mut clean = args.clone();
    let mut redactor = TraceRedactor::default();
    redactor.learn_json_secrets(args);
    redactor.sort_secrets();
    redactor.redact_json_value(&mut clean);
    clean
}

#[derive(Default)]
struct TraceRedactor {
    secrets: Vec<String>,
    changed: bool,
}

impl TraceRedactor {
    fn new(config: &ProviderConfig, target: Option<&Url>, headers: &HeaderMap) -> Self {
        let mut r = Self {
            secrets: Vec::new(),
            changed: false,
        };
        r.add_secret(&config.api_key);
        for (key, value) in &config.headers {
            if !public_trace_header(key) {
                r.add_secret(value);
            }
        }
        r.learn_headers(headers);
        if let Some(u) = target {
            if !u.username().is_empty() {
                r.add_secret(u.username());
            }
            if let Some(pw) = u.password() {
                r.add_secret(pw);
            }
            for (k, v) in u.query_pairs() {
                if sensitive_trace_key(&k) {
                    r.add_secret(&v);
                }
            }
        }
        r.sort_secrets();
        r
    }

    fn add_secret(&mut self, value: &str) {
        if value.is_empty() || value == "[REDACTED]" {
            return;
        }
        let encoded = utf8_percent_encode(value, NON_ALPHANUMERIC).to_string();
        let json_escaped = serde_json::to_string(value)
            .ok()
            .map(|s| s.trim_matches('"').to_owned());

        let mut candidates = vec![value.to_owned(), encoded];
        if let Some(esc) = json_escaped {
            candidates.push(esc);
        }
        for c in candidates {
            if !c.is_empty() && !self.secrets.contains(&c) {
                self.secrets.push(c);
            }
        }
    }

    fn sort_secrets(&mut self) {
        self.secrets.sort_by_key(|s| std::cmp::Reverse(s.len()));
    }

    fn learn_headers(&mut self, headers: &HeaderMap) {
        for (name, val) in headers {
            let key = name.as_str();
            if !sensitive_trace_key(key) {
                continue;
            }
            let Ok(text) = val.to_str() else { continue };
            self.add_secret(text);
            if key.eq_ignore_ascii_case("cookie") || key.eq_ignore_ascii_case("set-cookie") {
                for part in text.split(';') {
                    if let Some((_, cred)) = part.split_once('=') {
                        self.add_secret(cred.trim().trim_matches('"'));
                    }
                }
            }
            let parts: Vec<&str> = text.split_whitespace().collect();
            if parts.len() == 2 {
                self.add_secret(parts[1]);
                if parts[0].eq_ignore_ascii_case("basic")
                    && let Ok(decoded) = base64::engine::general_purpose::STANDARD.decode(parts[1])
                    && let Ok(pair) = String::from_utf8(decoded)
                    && let Some((user, pass)) = pair.split_once(':')
                {
                    self.add_secret(user);
                    self.add_secret(pass);
                }
            }
        }
        self.sort_secrets();
    }

    fn redact_headers(&mut self, headers: &HeaderMap) -> BTreeMap<String, Vec<String>> {
        let mut out: BTreeMap<String, Vec<String>> = BTreeMap::new();
        for (name, val) in headers {
            let key = name.as_str().to_owned();
            let text = val.to_str().unwrap_or("[binary header]");
            let cleaned = if sensitive_trace_key(&key) {
                self.changed = true;
                "[REDACTED]".to_owned()
            } else {
                self.redact_text(text)
            };
            out.entry(key).or_default().push(cleaned);
        }
        out
    }

    fn redact_url(&mut self, target: &Url) -> String {
        let mut copy = target.clone();
        if !copy.username().is_empty() || copy.password().is_some() {
            let _ = copy.set_username("");
            let _ = copy.set_password(None);
            self.changed = true;
        }
        let pairs: Vec<(String, String)> = copy
            .query_pairs()
            .map(|(k, v)| {
                if sensitive_trace_key(&k) {
                    self.changed = true;
                    (k.into_owned(), "[REDACTED]".to_owned())
                } else {
                    (k.into_owned(), v.into_owned())
                }
            })
            .collect();
        if !pairs.is_empty() {
            let mut ser = copy.query_pairs_mut();
            ser.clear();
            for (k, v) in pairs {
                ser.append_pair(&k, &v);
            }
        }
        self.redact_text(copy.as_str())
    }

    fn redact_text(&mut self, input: &str) -> String {
        let mut value = input.to_owned();
        for secret in &self.secrets {
            if value.contains(secret) {
                value = value.replace(secret, "[REDACTED]");
            }
        }
        let pats = patterns();
        value = pats
            .credential
            .replace_all(&value, "${1}[REDACTED]")
            .into_owned();
        value = pats
            .bearer
            .replace_all(&value, "${1} [REDACTED]")
            .into_owned();
        value = pats
            .api_token
            .replace_all(&value, "[REDACTED]")
            .into_owned();
        value = pats
            .data_uri
            .replace_all(&value, "[binary image omitted]")
            .into_owned();
        value = pats
            .url
            .replace_all(&value, |caps: &regex::Captures<'_>| {
                let raw = &caps[0];
                let Ok(mut u) = Url::parse(raw) else {
                    return raw.to_owned();
                };
                let mut modified = false;
                if !u.username().is_empty() || u.password().is_some() {
                    let _ = u.set_username("");
                    let _ = u.set_password(None);
                    modified = true;
                }
                let pairs: Vec<(String, String)> = u
                    .query_pairs()
                    .map(|(k, v)| {
                        if sensitive_trace_key(&k) {
                            modified = true;
                            (k.into_owned(), "[REDACTED]".to_owned())
                        } else {
                            (k.into_owned(), v.into_owned())
                        }
                    })
                    .collect();
                if !modified {
                    return raw.to_owned();
                }
                if !pairs.is_empty() {
                    let mut ser = u.query_pairs_mut();
                    ser.clear();
                    for (k, v) in pairs {
                        ser.append_pair(&k, &v);
                    }
                }
                u.to_string()
            })
            .into_owned();
        if value != input {
            self.changed = true;
        }
        value
    }

    fn redact_body(&mut self, raw: &str, is_sse: bool) -> String {
        if is_sse && raw.trim() == "[DONE]" {
            return raw.to_owned();
        }
        if let Ok(mut parsed) = serde_json::from_str::<serde_json::Value>(raw) {
            self.learn_json_secrets(&parsed);
            self.sort_secrets();
            self.redact_json_value(&mut parsed);
            let serialized = serde_json::to_string(&parsed).unwrap_or_else(|_| raw.to_owned());
            if is_sse && raw.ends_with('\n') {
                return format!("{serialized}\n");
            }
            return serialized;
        }
        let pats = patterns();
        let replaced = pats
            .binary_json
            .replace_all(raw, r#"${1}"[binary payload omitted]""#)
            .into_owned();
        if replaced != raw {
            self.changed = true;
        }
        self.redact_text(&replaced)
    }

    fn learn_json_secrets(&mut self, value: &serde_json::Value) {
        match value {
            serde_json::Value::Object(map) => {
                for (k, v) in map {
                    if sensitive_trace_key(k) {
                        self.remember_secret_value(v);
                    } else {
                        self.learn_json_secrets(v);
                    }
                }
            }
            serde_json::Value::Array(arr) => {
                for v in arr {
                    self.learn_json_secrets(v);
                }
            }
            _ => {}
        }
    }

    fn remember_secret_value(&mut self, value: &serde_json::Value) {
        match value {
            serde_json::Value::String(s) => self.add_secret(s),
            serde_json::Value::Array(arr) => {
                for v in arr {
                    self.remember_secret_value(v);
                }
            }
            serde_json::Value::Object(map) => {
                for v in map.values() {
                    self.remember_secret_value(v);
                }
            }
            _ => {}
        }
    }

    fn redact_json_value(&mut self, value: &mut serde_json::Value) {
        match value {
            serde_json::Value::Object(map) => {
                for (k, v) in map.iter_mut() {
                    if binary_json_key(k) {
                        *v = serde_json::Value::String("[binary payload omitted]".to_owned());
                        self.changed = true;
                    } else if sensitive_trace_key(k) {
                        *v = serde_json::Value::String("[REDACTED]".to_owned());
                        self.changed = true;
                    } else {
                        self.redact_json_value(v);
                    }
                }
            }
            serde_json::Value::Array(arr) => {
                for item in arr.iter_mut() {
                    self.redact_json_value(item);
                }
            }
            serde_json::Value::String(s) => {
                let trimmed = s.trim();
                if (trimmed.starts_with('{') || trimmed.starts_with('['))
                    && serde_json::from_str::<serde_json::Value>(trimmed).is_ok()
                {
                    let clean = self.redact_body(s, false);
                    if clean != *s {
                        *s = clean;
                        self.changed = true;
                    }
                } else {
                    let clean = self.redact_text(s);
                    if clean != *s {
                        *s = clean;
                        self.changed = true;
                    }
                }
            }
            _ => {}
        }
    }
}
