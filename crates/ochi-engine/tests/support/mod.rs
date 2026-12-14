//! Test support for `engine_integration`: a scripted loopback OpenAI-compatible provider and a
//! few polling/streaming helpers.
//!
//! The mock never leaves the loopback interface. Streaming chat requests (`stream: true`, i.e.
//! the agent loop) consume the *chat script* in order; everything else (titles, memory
//! extraction/admission, compaction probes) is answered from a separate auxiliary queue so
//! background work can never steal a scripted agent reply.

#![allow(dead_code)]

use std::collections::VecDeque;
use std::future::{self, Future};
use std::net::SocketAddr;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use axum::body::Bytes;
use axum::extract::{DefaultBodyLimit, State};
use axum::http::{HeaderMap, StatusCode, Uri, header};
use axum::response::{IntoResponse, Response};
use axum::{Json, Router};
use ochi_protocol::domain::{ItemBody, ToolStepStatus};
use ochi_protocol::events::ServerFrame;
use ochi_runtime::handle::RunSubscription;
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio::sync::watch;
use tokio::task::JoinHandle;

pub type TestResult<T = ()> = Result<T, Box<dyn std::error::Error + Send + Sync>>;

const POLL_INTERVAL: Duration = Duration::from_millis(20);
const DEFAULT_PATIENCE: Duration = Duration::from_secs(30);

// ── Polling ─────────────────────────────────────────────────────────────────

/// Polls `probe` until it yields `true`, failing with `what` after a generous timeout. The
/// outcome never depends on how long the wait took.
pub async fn eventually<F, Fut>(what: &str, mut probe: F) -> TestResult
where
    F: FnMut() -> Fut,
    Fut: Future<Output = TestResult<bool>>,
{
    let deadline = tokio::time::Instant::now() + DEFAULT_PATIENCE;
    loop {
        if probe().await? {
            return Ok(());
        }
        if tokio::time::Instant::now() >= deadline {
            return Err(format!("timed out waiting for: {what}").into());
        }
        tokio::time::sleep(POLL_INTERVAL).await;
    }
}

// ── Gates ───────────────────────────────────────────────────────────────────

/// A latch tests open to release a held provider response; opening it is never missed.
#[derive(Debug, Clone)]
pub struct Gate(Arc<watch::Sender<bool>>);

impl Gate {
    pub fn closed() -> Self {
        Self(Arc::new(watch::channel(false).0))
    }

    pub fn open(&self) {
        self.0.send_replace(true);
    }

    async fn wait(&self) {
        let mut rx = self.0.subscribe();
        let _ = rx.wait_for(|open| *open).await;
    }
}

// ── Scripted replies ────────────────────────────────────────────────────────

#[derive(Debug, Clone)]
pub struct ToolCall {
    pub id: String,
    pub name: String,
    /// The `arguments` string exactly as the provider streams it (not necessarily valid JSON).
    pub arguments: String,
}

pub fn call(id: &str, name: &str, arguments: &Value) -> ToolCall {
    call_raw(id, name, &arguments.to_string())
}

pub fn call_raw(id: &str, name: &str, arguments: &str) -> ToolCall {
    ToolCall {
        id: id.to_owned(),
        name: name.to_owned(),
        arguments: arguments.to_owned(),
    }
}

#[derive(Debug, Clone)]
pub enum Reply {
    /// A final assistant message.
    Text(String),
    /// Optional preamble text followed by tool calls.
    Tools(Vec<ToolCall>),
    /// Answer `inner` only after `gate` opens (the request itself is recorded immediately).
    Gated(Gate, Box<Reply>),
    /// Accept the request and never answer.
    Hold,
    /// Reject the request with this HTTP status.
    Status(u16),
}

impl Reply {
    pub fn text(text: &str) -> Self {
        Self::Text(text.to_owned())
    }

    pub fn gated(gate: &Gate, inner: Self) -> Self {
        Self::Gated(gate.clone(), Box::new(inner))
    }
}

#[derive(Debug, Default)]
struct MockState {
    chat_script: VecDeque<Reply>,
    chat_requests: Vec<Value>,
    aux_script: VecDeque<String>,
    aux_requests: Vec<Value>,
    image_response: Option<(u16, Value, Option<Gate>)>,
    image_requests: Vec<ImageRequest>,
}

#[derive(Debug, Clone)]
pub struct ImageRequest {
    pub path: String,
    pub content_type: String,
    pub body: Vec<u8>,
}

fn locked(state: &Mutex<MockState>) -> MutexGuard<'_, MockState> {
    state.lock().unwrap_or_else(PoisonError::into_inner)
}

#[derive(Debug)]
pub struct MockLlm {
    addr: SocketAddr,
    state: Arc<Mutex<MockState>>,
    task: JoinHandle<std::io::Result<()>>,
}

impl MockLlm {
    pub async fn start(chat_script: Vec<Reply>) -> TestResult<Self> {
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let addr = listener.local_addr()?;
        let state = Arc::new(Mutex::new(MockState {
            chat_script: chat_script.into(),
            ..MockState::default()
        }));
        let app = Router::new()
            .fallback(serve)
            .layer(DefaultBodyLimit::disable())
            .with_state(Arc::clone(&state));
        let task = tokio::spawn(async move { axum::serve(listener, app).await });
        Ok(Self { addr, state, task })
    }

    pub fn base_url(&self) -> String {
        format!("http://{}", self.addr)
    }

    /// Queues the content of the next non-streaming (auxiliary) completion.
    pub fn push_aux(&self, content: &str) {
        locked(&self.state).aux_script.push_back(content.to_owned());
    }

    pub fn push_chat(&self, reply: Reply) {
        locked(&self.state).chat_script.push_back(reply);
    }

    /// Bodies of every streaming chat request received so far, oldest first.
    pub fn chat_requests(&self) -> Vec<Value> {
        locked(&self.state).chat_requests.clone()
    }

    pub fn aux_requests(&self) -> Vec<Value> {
        locked(&self.state).aux_requests.clone()
    }

    pub fn set_image_response(&self, response: Value) {
        self.set_image_reply(200, response, None);
    }

    pub fn set_image_reply(&self, status: u16, response: Value, gate: Option<Gate>) {
        locked(&self.state).image_response = Some((status, response, gate));
    }

    pub fn image_requests(&self) -> Vec<ImageRequest> {
        locked(&self.state).image_requests.clone()
    }
}

impl Drop for MockLlm {
    fn drop(&mut self) {
        self.task.abort();
    }
}

async fn serve(
    State(state): State<Arc<Mutex<MockState>>>,
    uri: Uri,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let path = uri.path();
    if path.ends_with("/images/generations") || path.ends_with("/images/edits") {
        let response = {
            let mut guard = locked(&state);
            guard.image_requests.push(ImageRequest {
                path: path.to_owned(),
                content_type: headers
                    .get(header::CONTENT_TYPE)
                    .and_then(|value| value.to_str().ok())
                    .unwrap_or_default()
                    .to_owned(),
                body: body.to_vec(),
            });
            guard.image_response.clone()
        };
        let Some((status, body, gate)) = response else {
            return json_reply(500, &json!({"error": "unexpected image request"}));
        };
        if let Some(gate) = gate {
            gate.wait().await;
        }
        return json_reply(status, &body);
    }

    if !path.ends_with("/chat/completions") {
        return json_reply(404, &json!({ "error": { "message": "unmocked path" } }));
    }
    let request: Value = match serde_json::from_slice(&body) {
        Ok(request) => request,
        Err(err) => return json_reply(400, &json!({ "error": { "message": err.to_string() } })),
    };
    if request.get("stream").and_then(Value::as_bool) != Some(true) {
        let content = {
            let mut guard = locked(&state);
            guard.aux_requests.push(request);
            guard.aux_script.pop_front()
        };
        let content = content.unwrap_or_else(|| "{}".to_owned());
        let payload = json!({
            "choices": [{ "message": { "content": content }, "finish_reason": "stop" }],
            "usage": { "prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2 }
        });
        return json_reply(200, &payload);
    }

    let mut reply = {
        let mut guard = locked(&state);
        guard.chat_requests.push(request);
        guard.chat_script.pop_front()
    };
    while let Some(Reply::Gated(gate, inner)) = reply {
        gate.wait().await;
        reply = Some(*inner);
    }
    match reply {
        None => json_reply(
            500,
            &json!({ "error": { "message": "mock script exhausted" } }),
        ),
        // The caller disconnecting drops this future.
        Some(Reply::Hold | Reply::Gated(..)) => future::pending().await,
        Some(Reply::Text(text)) => sse_reply(&text_frames(&text)),
        Some(Reply::Tools(calls)) => sse_reply(&tool_frames(&calls)),
        Some(Reply::Status(status)) => {
            json_reply(status, &json!({"error": {"message": "scripted failure"}}))
        }
    }
}

fn usage_frame() -> Value {
    json!({
        "choices": [],
        "usage": { "prompt_tokens": 10, "completion_tokens": 5, "total_tokens": 15 }
    })
}

fn text_frames(text: &str) -> Vec<Value> {
    // Two deltas so streaming consumers see real incremental output.
    let split = text
        .char_indices()
        .nth(text.chars().count() / 2)
        .map_or(0, |(i, _)| i);
    let (head, tail) = text.split_at(split);
    let mut frames = Vec::new();
    for part in [head, tail].into_iter().filter(|p| !p.is_empty()) {
        frames.push(json!({ "choices": [{ "index": 0, "delta": { "content": part }, "finish_reason": null }] }));
    }
    frames.push(json!({ "choices": [{ "index": 0, "delta": {}, "finish_reason": "stop" }] }));
    frames.push(usage_frame());
    frames
}

fn tool_frames(calls: &[ToolCall]) -> Vec<Value> {
    let mut frames: Vec<Value> = calls
        .iter()
        .enumerate()
        .map(|(index, c)| {
            json!({ "choices": [{ "index": 0, "finish_reason": null, "delta": { "tool_calls": [{
                "index": index, "id": c.id, "type": "function",
                "function": { "name": c.name, "arguments": c.arguments }
            }] } }] })
        })
        .collect();
    frames.push(json!({ "choices": [{ "index": 0, "delta": {}, "finish_reason": "tool_calls" }] }));
    frames.push(usage_frame());
    frames
}

fn sse_reply(frames: &[Value]) -> Response {
    let mut body = String::new();
    for frame in frames {
        body.push_str("data: ");
        body.push_str(&frame.to_string());
        body.push_str("\n\n");
    }
    body.push_str("data: [DONE]\n\n");
    ([(header::CONTENT_TYPE, "text/event-stream")], body).into_response()
}

fn json_reply(status: u16, value: &Value) -> Response {
    let status = StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    (status, Json(value)).into_response()
}

// ── Request inspection ──────────────────────────────────────────────────────

/// All message contents of a captured chat request as one searchable string.
pub fn transcript(request: &Value) -> String {
    request["messages"].to_string()
}

pub fn tool_names(request: &Value) -> Vec<String> {
    request["tools"].as_array().map_or_else(Vec::new, |tools| {
        tools
            .iter()
            .filter_map(|t| t["function"]["name"].as_str().map(str::to_owned))
            .collect()
    })
}

/// `(role, content-as-text)` pairs of a captured chat request.
pub fn roles_and_text(request: &Value) -> Vec<(String, String)> {
    request["messages"]
        .as_array()
        .map_or_else(Vec::new, |messages| {
            messages
                .iter()
                .map(|m| {
                    let content = m["content"]
                        .as_str()
                        .map_or_else(|| m["content"].to_string(), str::to_owned);
                    (m["role"].as_str().unwrap_or_default().to_owned(), content)
                })
                .collect()
        })
}

// ── Run streams ─────────────────────────────────────────────────────────────

/// Reads a run subscription until its terminal phase frame (or until it was already terminal).
pub async fn collect_until_terminal(subscription: RunSubscription) -> TestResult<Vec<ServerFrame>> {
    let RunSubscription {
        catch_up,
        mut receiver,
        ..
    } = subscription;
    let mut frames: Vec<ServerFrame> = catch_up.iter().map(|e| e.frame().clone()).collect();
    if frames.iter().any(is_terminal) {
        return Ok(frames);
    }
    let read = async {
        loop {
            match receiver.recv().await {
                Ok(event) => {
                    let frame = event.frame().clone();
                    let done = is_terminal(&frame);
                    frames.push(frame);
                    if done {
                        return Ok(());
                    }
                }
                Err(err) => return Err(format!("run stream ended early: {err}")),
            }
        }
    };
    tokio::time::timeout(DEFAULT_PATIENCE, read)
        .await
        .map_err(|_| "timed out streaming the run")??;
    Ok(frames)
}

fn is_terminal(frame: &ServerFrame) -> bool {
    match frame {
        ServerFrame::RunPhaseChanged { phase, .. } => phase.is_terminal(),
        ServerFrame::RunSnapshot { snapshot } => snapshot.phase.is_terminal(),
        _ => false,
    }
}

/// The ordered `(call id, status)` transitions of tool items observed on the stream.
pub fn tool_transitions(frames: &[ServerFrame]) -> Vec<(String, ToolStepStatus)> {
    frames
        .iter()
        .filter_map(|frame| match frame {
            ServerFrame::ItemStarted { item, .. } | ServerFrame::ItemUpdated { item, .. } => {
                match &item.body {
                    ItemBody::Tool { status, .. } => Some((item.source_id.clone(), *status)),
                    _ => None,
                }
            }
            _ => None,
        })
        .collect()
}
