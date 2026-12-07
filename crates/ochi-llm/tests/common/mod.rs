//! Shared helpers for the `ochi-llm` integration tests.
//!
//! The mock provider is a loopback `axum` server that answers every request from a
//! handler closure; SSE bodies are streamed chunk by chunk like a real provider.
//! No test ever leaves the loopback interface.

#![allow(dead_code)]

use std::collections::BTreeMap;
use std::convert::Infallible;
use std::io;
use std::net::SocketAddr;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use axum::Router;
use axum::body::{Body, to_bytes};
use axum::extract::Request;
use axum::http::{Response, StatusCode, header};
use futures_util::{StreamExt as _, stream};
use ochi_llm::{
    CanonicalRole, CanonicalTurn, Diagnostic, LlmClient, ModelError, ProviderConfig, StreamEvent,
    ToolDefinition, TraceContext, TurnResponse,
};
use ochi_protocol::domain::{ProviderProtocol, ReasoningControlKind};
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio::sync::mpsc;
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;

pub type TestResult = Result<(), Box<dyn std::error::Error + Send + Sync>>;

/// API key used by every mock provider config. Tests assert it never leaks.
pub const TEST_API_KEY: &str = "sk-test-key-123456";

pub fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

// ── Captured requests ───────────────────────────────────────────────────────

#[derive(Debug, Clone, Default)]
pub struct CapturedRequest {
    pub method: String,
    pub path: String,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}

impl CapturedRequest {
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case(name))
            .map(|(_, v)| v.as_str())
    }

    pub fn json(&self) -> Result<Value, serde_json::Error> {
        serde_json::from_slice(&self.body)
    }

    pub fn body_text(&self) -> String {
        String::from_utf8_lossy(&self.body).into_owned()
    }
}

// ── Canned responses ────────────────────────────────────────────────────────

#[derive(Debug, Clone)]
pub struct MockResponse {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    pub chunks: Vec<Vec<u8>>,
    pub chunk_delay: Duration,
    pub hold_open: bool,
    /// Advertise this `Content-Length` instead of the real body length.
    pub content_length: Option<usize>,
}

impl MockResponse {
    pub fn status(status: u16) -> Self {
        Self {
            status,
            headers: Vec::new(),
            chunks: Vec::new(),
            chunk_delay: Duration::ZERO,
            hold_open: false,
            content_length: Some(0),
        }
    }

    /// A streaming (EOF-delimited) `text/event-stream` response.
    pub fn sse_raw(body: impl Into<Vec<u8>>) -> Self {
        Self {
            status: 200,
            headers: vec![("Content-Type".to_owned(), "text/event-stream".to_owned())],
            chunks: vec![body.into()],
            chunk_delay: Duration::ZERO,
            hold_open: false,
            content_length: None,
        }
    }

    /// Wraps each JSON frame as `data: {json}\n\n` and appends `data: [DONE]`.
    pub fn sse(frames: &[Value]) -> Self {
        let mut body = sse_body(frames);
        body.push_str("data: [DONE]\n\n");
        Self::sse_raw(body)
    }

    /// Like [`MockResponse::sse`] but without the trailing `[DONE]` sentinel.
    pub fn sse_without_done(frames: &[Value]) -> Self {
        Self::sse_raw(sse_body(frames))
    }

    pub fn json(status: u16, value: &Value) -> Self {
        let body = serde_json::to_vec(value).unwrap_or_default();
        Self {
            status,
            headers: vec![("Content-Type".to_owned(), "application/json".to_owned())],
            content_length: Some(body.len()),
            chunks: vec![body],
            chunk_delay: Duration::ZERO,
            hold_open: false,
        }
    }

    pub fn bytes(status: u16, content_type: &str, body: Vec<u8>) -> Self {
        Self {
            status,
            headers: vec![("Content-Type".to_owned(), content_type.to_owned())],
            content_length: Some(body.len()),
            chunks: vec![body],
            chunk_delay: Duration::ZERO,
            hold_open: false,
        }
    }

    pub fn with_header(mut self, name: &str, value: &str) -> Self {
        self.headers.push((name.to_owned(), value.to_owned()));
        self
    }

    /// Keep the connection open (without further bytes) after the body.
    pub fn hold_open(mut self) -> Self {
        self.hold_open = true;
        self
    }

    /// Re-chunk the body into `size`-byte writes, each flushed separately.
    pub fn split_into(mut self, size: usize) -> Self {
        let joined: Vec<u8> = self.chunks.concat();
        self.chunks = joined.chunks(size.max(1)).map(<[u8]>::to_vec).collect();
        self
    }

    pub fn with_chunk_delay(mut self, delay: Duration) -> Self {
        self.chunk_delay = delay;
        self
    }
}

/// `data: {json}\n\n` for each frame.
pub fn sse_body(frames: &[Value]) -> String {
    let mut out = String::new();
    for frame in frames {
        out.push_str("data: ");
        out.push_str(&frame.to_string());
        out.push_str("\n\n");
    }
    out
}

// ── The server itself ───────────────────────────────────────────────────────

type Handler = dyn Fn(usize, &CapturedRequest) -> MockResponse + Send + Sync;

#[derive(Debug)]
pub struct MockServer {
    addr: SocketAddr,
    requests: Arc<Mutex<Vec<CapturedRequest>>>,
    task: JoinHandle<io::Result<()>>,
}

impl MockServer {
    /// Starts a server answering the `n`-th request (0-based) with `handler(n, &req)`.
    pub async fn spawn<F>(handler: F) -> io::Result<Self>
    where
        F: Fn(usize, &CapturedRequest) -> MockResponse + Send + Sync + 'static,
    {
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let addr = listener.local_addr()?;
        let requests: Arc<Mutex<Vec<CapturedRequest>>> = Arc::new(Mutex::new(Vec::new()));
        let handler: Arc<Handler> = Arc::new(handler);
        let shared = Arc::clone(&requests);

        let app = Router::new().fallback(move |request: Request| {
            let handler = Arc::clone(&handler);
            let shared = Arc::clone(&shared);
            async move { serve(request, &handler, &shared).await }
        });
        let task = tokio::spawn(async move { axum::serve(listener, app).await });

        Ok(Self {
            addr,
            requests,
            task,
        })
    }

    /// Convenience: always reply with the same response.
    pub async fn always(response: MockResponse) -> io::Result<Self> {
        Self::spawn(move |_, _| response.clone()).await
    }

    pub fn base_url(&self) -> String {
        format!("http://{}", self.addr)
    }

    pub fn requests(&self) -> Vec<CapturedRequest> {
        lock(&self.requests).clone()
    }

    pub fn request_count(&self) -> usize {
        lock(&self.requests).len()
    }
}

impl Drop for MockServer {
    fn drop(&mut self) {
        self.task.abort();
    }
}

async fn serve(
    request: Request,
    handler: &Arc<Handler>,
    shared: &Mutex<Vec<CapturedRequest>>,
) -> Result<Response<Body>, (StatusCode, String)> {
    let (parts, body) = request.into_parts();
    let request = CapturedRequest {
        method: parts.method.to_string(),
        path: parts.uri.to_string(),
        headers: parts
            .headers
            .iter()
            .map(|(name, value)| {
                let value = String::from_utf8_lossy(value.as_bytes()).into_owned();
                (name.to_string(), value)
            })
            .collect(),
        body: to_bytes(body, usize::MAX).await.map_err(internal)?.to_vec(),
    };
    let index = {
        let mut requests = lock(shared);
        requests.push(request.clone());
        requests.len() - 1
    };
    handler(index, &request).into_http().map_err(internal)
}

/// A broken mock answers 500 with the reason, so the failing assertion shows it.
fn internal(error: impl std::fmt::Display) -> (StatusCode, String) {
    (StatusCode::INTERNAL_SERVER_ERROR, error.to_string())
}

impl MockResponse {
    fn into_http(self) -> Result<Response<Body>, axum::http::Error> {
        let Self {
            status,
            headers,
            chunks,
            chunk_delay,
            hold_open,
            content_length,
        } = self;

        let mut response = Response::builder().status(status);
        for (name, value) in headers {
            response = response.header(name, value);
        }
        if let Some(length) = content_length {
            response = response.header(header::CONTENT_LENGTH, length);
        }

        let body = stream::iter(chunks).then(move |chunk| async move {
            tokio::time::sleep(chunk_delay).await;
            Ok::<_, Infallible>(chunk)
        });
        let stall = stream::once(async move {
            if hold_open {
                tokio::time::sleep(Duration::from_secs(60)).await;
            }
        })
        .filter_map(|()| async { None });
        response.body(Body::from_stream(body.chain(stall)))
    }
}

// ── Provider configs ────────────────────────────────────────────────────────

pub fn provider_config(base_url: &str, protocol: ProviderProtocol) -> ProviderConfig {
    ProviderConfig {
        base_url: base_url.to_owned(),
        protocol,
        api_key: TEST_API_KEY.to_owned(),
        remote_model: "fixture-model".to_owned(),
        model_id: None,
        provider_id: None,
        headers: BTreeMap::new(),
        timeout_seconds: 20,
        allow_no_key: false,
        effort: String::new(),
        effort_parameter: String::new(),
        effort_value: None,
        effort_mapping: BTreeMap::new(),
        reasoning_kind: ReasoningControlKind::None,
        reasoning_budget: 0,
        reasoning_budget_min: 0,
        reasoning_budget_max: 0,
        context_window: 128_000,
        output_token_limit: 0,
        supports_tools: true,
        supports_vision: false,
        observe_diagnostic: None,
        trace_sink: None,
    }
}

pub fn chat_config(base_url: &str) -> ProviderConfig {
    provider_config(base_url, ProviderProtocol::OpenAi)
}

pub fn responses_config(base_url: &str) -> ProviderConfig {
    provider_config(base_url, ProviderProtocol::OpenAiResponses)
}

/// Installs a diagnostic collector on `config`.
pub fn collect_diagnostics(config: &mut ProviderConfig) -> Arc<Mutex<Vec<Diagnostic>>> {
    let sink: Arc<Mutex<Vec<Diagnostic>>> = Arc::new(Mutex::new(Vec::new()));
    let writer = Arc::clone(&sink);
    config.observe_diagnostic = Some(Arc::new(move |d| lock(&writer).push(d)));
    sink
}

// ── Turn / tool helpers ─────────────────────────────────────────────────────

pub fn system(text: &str) -> CanonicalTurn {
    CanonicalTurn::text(CanonicalRole::System, text)
}

pub fn user(text: &str) -> CanonicalTurn {
    CanonicalTurn::text(CanonicalRole::User, text)
}

pub fn assistant(text: &str) -> CanonicalTurn {
    CanonicalTurn::text(CanonicalRole::Assistant, text)
}

pub fn tool_def(name: &str) -> ToolDefinition {
    ToolDefinition {
        name: name.to_owned(),
        description: format!("{name} tool"),
        parameters: json!({"type": "object", "properties": {}}),
    }
}

pub fn basic_turns() -> Vec<CanonicalTurn> {
    vec![system("You are helpful."), user("hello")]
}

// ── Streaming harness ───────────────────────────────────────────────────────

#[derive(Debug)]
pub struct StreamRun {
    pub result: Result<TurnResponse, ModelError>,
    pub events: Vec<StreamEvent>,
}

impl StreamRun {
    /// Concatenated `TextDelta` text for every source.
    pub fn text(&self) -> String {
        self.events
            .iter()
            .filter_map(|e| match e {
                StreamEvent::TextDelta { delta, .. } => Some(delta.as_str()),
                _ => None,
            })
            .collect()
    }

    pub fn ok(&self) -> Result<&TurnResponse, Box<dyn std::error::Error + Send + Sync>> {
        match &self.result {
            Ok(r) => Ok(r),
            Err(e) => Err(format!("expected success, got {e:?}").into()),
        }
    }

    pub fn err(&self) -> Result<&ModelError, Box<dyn std::error::Error + Send + Sync>> {
        match &self.result {
            Err(e) => Ok(e),
            Ok(r) => Err(format!("expected failure, got {r:?}").into()),
        }
    }
}

pub fn drain_events(rx: &mut mpsc::UnboundedReceiver<StreamEvent>) -> Vec<StreamEvent> {
    let mut out = Vec::new();
    while let Ok(ev) = rx.try_recv() {
        out.push(ev);
    }
    out
}

/// Runs `LlmClient::stream_turn` and collects every forwarded event.
pub async fn run_stream(
    config: ProviderConfig,
    turns: &[CanonicalTurn],
    tools: &[ToolDefinition],
) -> Result<StreamRun, ModelError> {
    run_stream_with(config, turns, tools, TraceContext::default(), None).await
}

pub async fn run_stream_with(
    config: ProviderConfig,
    turns: &[CanonicalTurn],
    tools: &[ToolDefinition],
    trace_ctx: TraceContext,
    cancel: Option<&CancellationToken>,
) -> Result<StreamRun, ModelError> {
    let client = LlmClient::new(config)?;
    let (tx, mut rx) = mpsc::unbounded_channel();
    let result = client
        .stream_turn("round-1", turns, tools, trace_ctx, Some(tx), cancel)
        .await;
    let events = drain_events(&mut rx);
    Ok(StreamRun { result, events })
}
