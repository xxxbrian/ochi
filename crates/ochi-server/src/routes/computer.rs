//! Computer desktop state, manual control lease, bidirectional WebSocket VNC
//! proxy (`tokio-tungstenite`), and self-contained `/computer-frame` HTML viewer.

use std::time::Duration;

use axum::extract::ws::{Message as AxumMessage, WebSocket, WebSocketUpgrade};
use axum::extract::{Query, State};
use axum::http::header::{
    CACHE_CONTROL, CONTENT_SECURITY_POLICY, CONTENT_TYPE, SEC_WEBSOCKET_PROTOCOL,
    X_CONTENT_TYPE_OPTIONS, X_FRAME_OPTIONS,
};
use axum::http::{HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use futures_util::{SinkExt, StreamExt};
use ochi_engine::arbiter::{ResourceOwner, ResourceQueueCheckpoint, desktop_resource_key};
use ochi_protocol::api::WorkspaceStatusDto;
use ochi_protocol::i18n::ErrorCode;
use ochi_protocol::ids::{AssistantId, ComputerId};
use ochi_workspace::scope::RunScope;
use serde::{Deserialize, Serialize};
use tokio::net::TcpStream;
use tokio_tungstenite::tungstenite::Message as TungMessage;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream};
use tokio_util::sync::CancellationToken;
use tracing::debug;

use crate::error::{ApiError, ApiResult};
use crate::extractors::{ApiJson, AuthUser, SameOriginGuard};
use crate::state::AppState;

const VNC_PROTOCOL: &str = "binary";
const VNC_READY_TIMEOUT: Duration = Duration::from_secs(15);
const VNC_READY_POLL_INTERVAL: Duration = Duration::from_millis(250);
type UpstreamVnc = WebSocketStream<MaybeTlsStream<TcpStream>>;

/// Mounts `/api/v1/computer/*` and `/computer-frame`.
pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/v1/computer/state", get(computer_state))
        .route("/api/v1/computer/control", post(computer_control))
        .route(
            "/api/v1/computer/control/cancel",
            post(cancel_computer_control_wait),
        )
        .route("/api/v1/computer/desktop", get(computer_desktop))
        .route("/computer-frame", get(computer_frame))
}

#[derive(Deserialize)]
struct ComputerQuery {
    #[serde(default)]
    assistant_id: Option<AssistantId>,
    control_id: Option<String>,
}

#[derive(Serialize)]
struct ComputerStateResponse {
    #[serde(flatten)]
    status: WorkspaceStatusDto,
    #[serde(skip_serializing_if = "Option::is_none")]
    assistant_id: Option<AssistantId>,
    desktop_url: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    queue: Option<ComputerControlWait>,
}

#[derive(Serialize)]
struct ComputerControlWait {
    request_id: String,
    active_wait_ms: i64,
    waiting_ahead: usize,
    observed_at: chrono::DateTime<chrono::Utc>,
}

impl From<ResourceQueueCheckpoint> for ComputerControlWait {
    fn from(state: ResourceQueueCheckpoint) -> Self {
        Self {
            request_id: state.request_id,
            active_wait_ms: state.active_wait_ms,
            waiting_ahead: state.waiting_ahead,
            observed_at: state.observed_at,
        }
    }
}

async fn computer_state(
    State(state): State<AppState>,
    auth: AuthUser,
    Query(query): Query<ComputerQuery>,
) -> ApiResult<Json<ComputerStateResponse>> {
    let status = state
        .engine
        .computer_status(auth.user.id, query.assistant_id)
        .await?;
    let desktop_url = build_desktop_ws_url(query.assistant_id, status.control_enabled);
    let queue = if let Some(control_id) = query
        .control_id
        .as_deref()
        .filter(|id| valid_control_id(id))
    {
        state
            .engine
            .desktop_control_wait(auth.user.id, query.assistant_id, control_id)
            .await?
            .map(Into::into)
    } else {
        None
    };
    Ok(Json(ComputerStateResponse {
        status,
        assistant_id: query.assistant_id,
        desktop_url,
        queue,
    }))
}

#[derive(Deserialize)]
struct ComputerControlRequest {
    #[serde(default)]
    assistant_id: Option<AssistantId>,
    enabled: bool,
    control_id: Option<String>,
}

async fn computer_control(
    State(state): State<AppState>,
    _origin: SameOriginGuard,
    auth: AuthUser,
    ApiJson(req): ApiJson<ComputerControlRequest>,
) -> ApiResult<Json<ComputerStateResponse>> {
    if !req.enabled {
        state
            .engine
            .release_desktop_control(auth.user.id, req.assistant_id)
            .await?;
        let status = state
            .engine
            .computer_status(auth.user.id, req.assistant_id)
            .await?;
        let desktop_url = build_desktop_ws_url(req.assistant_id, status.control_enabled);
        return Ok(Json(ComputerStateResponse {
            status,
            assistant_id: req.assistant_id,
            desktop_url,
            queue: None,
        }));
    }

    let Some(ws) = state.workspace() else {
        return Err(ApiError::new(ErrorCode::ComputerUnavailable));
    };

    let cancel = CancellationToken::new();
    let _cancel_on_disconnect = cancel.clone().drop_guard();
    let control_id = req
        .control_id
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    if !valid_control_id(&control_id) {
        return Err(ApiError::new(ErrorCode::BadRequest));
    }
    let user_id = auth.user.id;
    let engine = state.engine.clone();
    let wait_cancel = cancel.clone();
    // Let the foreground acquire observe cancellation and remove its ticket when the HTTP future drops.
    let mut acquire = tokio::spawn(async move {
        engine
            .take_desktop_control(user_id, req.assistant_id, control_id, wait_cancel)
            .await
    });
    let (computer_id, owner) =
        if let Ok(result) = tokio::time::timeout(Duration::from_mins(5), &mut acquire).await {
            result.map_err(|err| {
                tracing::error!(error = %err, "desktop control task failed");
                ApiError::new(ErrorCode::InternalError)
            })??
        } else {
            cancel.cancel();
            if let Ok(Ok((computer_id, owner))) = acquire.await {
                // The request already fails; the idle timer releases a lease left behind.
                if let Err(err) = state
                    .engine
                    .release_desktop_control_attempt(computer_id, owner)
                    .await
                {
                    tracing::warn!(error = %err, "failed to release abandoned desktop control");
                }
            }
            return Err(ApiError::new(ErrorCode::ComputerWaitCancelled));
        };

    let scope = desktop_run_scope(auth.user.id, &computer_id);
    // Provision the display without selecting or opening a browser tab.
    if let Err(err) = ws
        .borrow_desktop(Some(&scope), &auth.user.id.to_string())
        .await
    {
        // The request already fails; the idle timer releases a lease left behind.
        if let Err(err) = state
            .engine
            .release_desktop_control_attempt(computer_id, owner)
            .await
        {
            tracing::warn!(error = %err, "failed to release abandoned desktop control");
        }
        return Err(err.into());
    }

    let status = state
        .engine
        .computer_status(auth.user.id, req.assistant_id)
        .await?;
    let desktop_url = build_desktop_ws_url(req.assistant_id, status.control_enabled);
    Ok(Json(ComputerStateResponse {
        status,
        assistant_id: req.assistant_id,
        desktop_url,
        queue: None,
    }))
}

// Field names are the wire contract.
#[allow(clippy::struct_field_names)]
#[derive(Deserialize)]
struct CancelComputerControlWait {
    assistant_id: Option<AssistantId>,
    control_id: String,
    request_id: String,
}

async fn cancel_computer_control_wait(
    State(state): State<AppState>,
    _origin: SameOriginGuard,
    auth: AuthUser,
    ApiJson(req): ApiJson<CancelComputerControlWait>,
) -> ApiResult<StatusCode> {
    if !valid_control_id(&req.control_id) {
        return Err(ApiError::new(ErrorCode::BadRequest));
    }
    state
        .engine
        .cancel_desktop_control_wait(
            auth.user.id,
            req.assistant_id,
            &req.control_id,
            &req.request_id,
        )
        .await?;
    Ok(StatusCode::NO_CONTENT)
}

fn valid_control_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 80 && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
}

#[derive(Deserialize)]
struct DesktopWsQuery {
    #[serde(default)]
    assistant_id: Option<AssistantId>,
    #[serde(default)]
    control: Option<String>,
}

async fn computer_desktop(
    State(state): State<AppState>,
    _origin: SameOriginGuard,
    auth: AuthUser,
    Query(query): Query<DesktopWsQuery>,
    ws_upgrade: WebSocketUpgrade,
) -> ApiResult<Response> {
    let Some(ws) = state.workspace() else {
        return Err(ApiError::new(ErrorCode::ComputerUnavailable));
    };

    let control = query.control.as_deref() == Some("1") || query.control.as_deref() == Some("true");

    let computer_id = resolve_computer_id(&state, auth.user.id, query.assistant_id).await?;
    let resource = desktop_resource_key(&computer_id);
    let expected_owner = if control {
        match state.engine.arbiter().owner_of(&resource).await? {
            Some(owner @ ResourceOwner::Manual { user_id, .. }) if user_id == auth.user.id => {
                Some(owner)
            }
            _ => {
                return Err(ApiError::new(ErrorCode::ComputerTakeoverRequired));
            }
        }
    } else {
        None
    };
    let scope = desktop_run_scope(auth.user.id, &computer_id);
    let user_str = auth.user.id.to_string();

    let borrow = tokio::time::timeout(
        Duration::from_secs(45),
        ws.borrow_desktop(Some(&scope), &user_str),
    )
    .await
    .map_err(|_| ApiError::new(ErrorCode::ComputerConnectionFailed))??;

    let upstream_url = ws.desktop_ws_url(&borrow, control);
    let upstream = tokio::time::timeout(VNC_READY_TIMEOUT, connect_ready_vnc(&upstream_url))
        .await
        .inspect_err(|_| debug!("upstream VNC connect timed out"))
        .map_err(|_| ApiError::new(ErrorCode::ComputerConnectionFailed))?
        .inspect_err(|err| debug!(error = %err, "failed to connect to upstream VNC"))
        .map_err(|_| ApiError::new(ErrorCode::ComputerConnectionFailed))?;

    // The lease may have expired or been released while the workspace was starting.
    if control && state.engine.arbiter().owner_of(&resource).await? != expected_owner {
        return Err(ApiError::new(ErrorCode::ComputerTakeoverEnded));
    }

    Ok(ws_upgrade
        .protocols([VNC_PROTOCOL])
        .on_upgrade(move |client_socket| async move {
            let Ok(lease) = state
                .engine
                .attach_desktop_session(computer_id, control, expected_owner)
                .await
            else {
                return;
            };
            proxy_vnc_websocket(client_socket, upstream, lease.close_token).await;
            state
                .engine
                .detach_desktop_session(lease.computer_id, lease.session_id)
                .await;
            drop(borrow);
        }))
}

async fn connect_vnc(url: &str) -> Result<UpstreamVnc, tokio_tungstenite::tungstenite::Error> {
    let mut request = url.into_client_request()?;
    request.headers_mut().insert(
        SEC_WEBSOCKET_PROTOCOL,
        HeaderValue::from_static(VNC_PROTOCOL),
    );
    let (stream, _) = tokio_tungstenite::connect_async(request).await?;
    Ok(stream)
}

// The workspace bridge and websockify start independently. The bridge may
// answer its health probe before the desktop's TCP listener is ready.
async fn connect_ready_vnc(
    url: &str,
) -> Result<UpstreamVnc, tokio_tungstenite::tungstenite::Error> {
    use std::io::ErrorKind;
    use tokio_tungstenite::tungstenite::Error;

    loop {
        match connect_vnc(url).await {
            Err(Error::Io(error))
                if matches!(
                    error.kind(),
                    ErrorKind::ConnectionRefused | ErrorKind::ConnectionReset
                ) =>
            {
                tokio::time::sleep(VNC_READY_POLL_INTERVAL).await;
            }
            result => return result,
        }
    }
}

async fn proxy_vnc_websocket(
    client_socket: WebSocket,
    upstream: UpstreamVnc,
    close_token: CancellationToken,
) {
    let (mut client_tx, mut client_rx) = client_socket.split();
    let (mut up_tx, mut up_rx) = upstream.split();

    let c2u = async {
        while let Some(Ok(msg)) = client_rx.next().await {
            let mapped = match msg {
                AxumMessage::Binary(b) => TungMessage::Binary(b),
                AxumMessage::Text(t) => TungMessage::Text(t.as_str().into()),
                AxumMessage::Ping(p) => TungMessage::Ping(p),
                AxumMessage::Pong(p) => TungMessage::Pong(p),
                AxumMessage::Close(_) => {
                    let _ = up_tx.send(TungMessage::Close(None)).await;
                    break;
                }
            };
            if up_tx.send(mapped).await.is_err() {
                break;
            }
        }
    };

    let u2c = async {
        while let Some(Ok(msg)) = up_rx.next().await {
            let mapped = match msg {
                TungMessage::Binary(b) => AxumMessage::Binary(b),
                TungMessage::Text(t) => AxumMessage::Text(t.as_str().into()),
                TungMessage::Ping(p) => AxumMessage::Ping(p),
                TungMessage::Pong(p) => AxumMessage::Pong(p),
                TungMessage::Close(_) => {
                    let _ = client_tx.send(AxumMessage::Close(None)).await;
                    break;
                }
                TungMessage::Frame(_) => continue,
            };
            if client_tx.send(mapped).await.is_err() {
                break;
            }
        }
    };

    tokio::select! {
        biased;
        () = close_token.cancelled() => {}
        () = c2u => {}
        () = u2c => {}
    }
}

async fn resolve_computer_id(
    state: &AppState,
    user_id: ochi_protocol::ids::UserId,
    assistant_id: Option<AssistantId>,
) -> ochi_store::StoreResult<ComputerId> {
    let rec = match assistant_id {
        Some(aid) => state.store.get_assistant(user_id, aid).await?,
        None => state.store.ensure_main_assistant(user_id).await?,
    };
    Ok(rec.computer_id)
}

fn desktop_run_scope(user_id: ochi_protocol::ids::UserId, computer_id: &ComputerId) -> RunScope {
    RunScope {
        user_id: user_id.to_string(),
        workspace_id: computer_id.as_str().to_owned(),
        bot: ochi_workspace::config::is_bot_computer_id(computer_id.as_str()),
        ..Default::default()
    }
}

fn build_desktop_ws_url(assistant_id: Option<AssistantId>, control: bool) -> String {
    let mut params: Vec<String> = Vec::new();
    if let Some(aid) = assistant_id {
        params.push(format!("assistant_id={aid}"));
    }
    if control {
        params.push("control=1".to_owned());
    }
    if params.is_empty() {
        "/api/v1/computer/desktop".to_owned()
    } else {
        format!("/api/v1/computer/desktop?{}", params.join("&"))
    }
}

/// Self-contained RFB canvas viewer with presentation controls and a host status bridge.
async fn computer_frame(_auth: AuthUser) -> Response {
    let mut resp = (StatusCode::OK, COMPUTER_FRAME_HTML).into_response();
    let headers = resp.headers_mut();
    headers.insert(
        CONTENT_TYPE,
        HeaderValue::from_static("text/html; charset=utf-8"),
    );
    headers.insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    headers.insert(X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
    headers.insert(X_FRAME_OPTIONS, HeaderValue::from_static("SAMEORIGIN"));
    headers.insert(
        CONTENT_SECURITY_POLICY,
        HeaderValue::from_static(
            "frame-ancestors 'self'; default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self' ws: wss:",
        ),
    );
    resp
}

const COMPUTER_FRAME_HTML: &str = r#"<!doctype html>
<html lang="en" data-theme="light">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no" />
  <title>Ochi Computer</title>
  <style>
    :root {
      --bg: #f6f6f7;
      --fg: #18181b;
      --muted: #71717a;
      --surface: #ffffff;
      --border: #e4e4e7;
    }
    html[data-theme="dark"] {
      --bg: #111113;
      --fg: #f4f4f5;
      --muted: #a1a1aa;
      --surface: #18181b;
      --border: #27272a;
    }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    html, body {
      width: 100%; height: 100%; overflow: hidden;
      background: var(--bg); color: var(--fg);
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    }
    #stage {
      width: 100%; height: 100%;
      position: relative;
    }
    #viewport { position: absolute; inset: 0; overflow: hidden; display: flex; }
    #screen {
      background: #000; display: block; flex-shrink: 0; margin: auto;
      outline: none;
    }
    #pan { position: absolute; inset: 0; z-index: 1; cursor: grab; touch-action: none; }
    #status {
      position: absolute; bottom: 12px; left: 50%; transform: translateX(-50%);
      padding: 6px 12px; border-radius: 999px;
      background: var(--surface); border: 1px solid var(--border);
      color: var(--muted); font-size: 12px;
      pointer-events: none; transition: opacity .2s ease;
    }
    #status.hidden { opacity: 0; }
  </style>
</head>
<body>
  <div id="stage">
    <div id="viewport"><canvas id="screen" tabindex="0"></canvas></div>
    <div id="pan" hidden></div>
    <div id="status">Connecting…</div>
  </div>
  <script>
  (function () {
    const params = new URLSearchParams(window.location.search);
    const assistantId = params.get("assistant_id") || "";
    const control = params.get("control") === "1" || params.get("control") === "true";
    const initialTheme = params.get("theme");
    const initialLocale = params.get("locale") || "en";

    if (initialTheme === "dark" || initialTheme === "light") {
      document.documentElement.setAttribute("data-theme", initialTheme);
    }
    document.documentElement.lang = initialLocale;

    const statusEl = document.getElementById("status");
    const canvas = document.getElementById("screen");
    const viewport = document.getElementById("viewport");
    const panOverlay = document.getElementById("pan");
    const ctx = canvas.getContext("2d");

    const labels = {
      "en": { connecting: "Connecting…", connected: "Connected", disconnected: "Disconnected" },
      "zh-CN": { connecting: "正在连接…", connected: "已连接", disconnected: "已断开" },
      "zh-TW": { connecting: "連線中…", connected: "已連線", disconnected: "已中斷" }
    };
    const knownLocale = (locale) => Object.prototype.hasOwnProperty.call(labels, locale);
    let currentLocale = knownLocale(initialLocale) ? initialLocale : "en";
    let fit = true;
    let fullscreen = false;
    let drag;

    function layout() {
      const width = canvas.width || 1;
      const height = canvas.height || 1;
      const scale = fit ? Math.min(1, viewport.clientWidth / width, viewport.clientHeight / height) : 1;
      canvas.style.width = (width * scale) + "px";
      canvas.style.height = (height * scale) + "px";
    }
    if (typeof ResizeObserver === "function") new ResizeObserver(layout).observe(viewport);
    else window.addEventListener("resize", layout);
    panOverlay.addEventListener("pointerdown", function (event) {
      if (event.button !== 0 || drag) return;
      drag = { id: event.pointerId, x: event.clientX + viewport.scrollLeft, y: event.clientY + viewport.scrollTop };
      panOverlay.setPointerCapture(event.pointerId);
      panOverlay.style.cursor = "grabbing";
    });
    panOverlay.addEventListener("pointermove", function (event) {
      if (drag?.id !== event.pointerId) return;
      viewport.scrollLeft = drag.x - event.clientX;
      viewport.scrollTop = drag.y - event.clientY;
    });
    panOverlay.addEventListener("lostpointercapture", function () {
      drag = undefined;
      panOverlay.style.cursor = "grab";
    });

    window.ochiNshView = {
      configure(nextFit, nextPan, nextFullscreen) {
        fit = nextFit;
        fullscreen = nextFullscreen === true;
        panOverlay.hidden = !nextPan;
        layout();
        if (fit) {
          viewport.scrollLeft = 0;
          viewport.scrollTop = 0;
        }
        return true;
      },
      focus() {
        if (!control || !panOverlay.hidden) return false;
        canvas.focus();
        return document.activeElement === canvas;
      },
      localize(theme, locale) {
        if (theme === "light" || theme === "dark") document.documentElement.dataset.theme = theme;
        if (knownLocale(locale)) {
          currentLocale = locale;
          document.documentElement.lang = currentLocale;
        }
      }
    };

    function setStatus(key, hide) {
      const dict = labels[currentLocale] || labels.en;
      statusEl.textContent = dict[key] || key;
      statusEl.classList.toggle("hidden", !!hide);
    }

    function notifyHost(eventType, detail) {
      const msg = Object.assign({ source: "ochi-computer-frame", type: eventType }, detail || {});
      try {
        if (window.parent && window.parent !== window) {
          window.parent.postMessage(msg, window.location.origin);
        }
        if (window.ReactNativeWebView && window.ReactNativeWebView.postMessage) {
          window.ReactNativeWebView.postMessage(JSON.stringify(msg));
        }
      } catch (_) {}
    }

    const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
    const qs = new URLSearchParams();
    if (assistantId) qs.set("assistant_id", assistantId);
    if (control) qs.set("control", "1");
    const wsUrl = proto + "//" + window.location.host + "/api/v1/computer/desktop" + (qs.toString() ? "?" + qs.toString() : "");

    let ws = null;
    let buf = new Uint8Array(0);
    let stage = "version";
    let fbWidth = 0, fbHeight = 0;

    function appendBytes(chunk) {
      const next = new Uint8Array(buf.length + chunk.length);
      next.set(buf, 0);
      next.set(chunk, buf.length);
      buf = next;
    }

    function consume(n) {
      const out = buf.slice(0, n);
      buf = buf.slice(n);
      return out;
    }

    function sendBytes(arr) {
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(arr);
      }
    }

    function requestUpdate(incremental) {
      const req = new Uint8Array(10);
      req[0] = 3;
      req[1] = incremental ? 1 : 0;
      req[6] = (fbWidth >> 8) & 0xff; req[7] = fbWidth & 0xff;
      req[8] = (fbHeight >> 8) & 0xff; req[9] = fbHeight & 0xff;
      sendBytes(req);
    }

    function sendPointer(buttons, x, y) {
      if (!control || fbWidth <= 0 || fbHeight <= 0) return;
      const msg = new Uint8Array(6);
      msg[0] = 5;
      // DOM orders the buttons left/right/middle; RFB orders them left/middle/right.
      msg[1] = (buttons & 1) | ((buttons & 2) << 1) | ((buttons & 4) >> 1);
      msg[2] = (x >> 8) & 0xff; msg[3] = x & 0xff;
      msg[4] = (y >> 8) & 0xff; msg[5] = y & 0xff;
      sendBytes(msg);
    }

    function sendKey(down, keysym) {
      if (!control) return;
      const msg = new Uint8Array(8);
      msg[0] = 4;
      msg[1] = down ? 1 : 0;
      msg[4] = (keysym >>> 24) & 0xff;
      msg[5] = (keysym >>> 16) & 0xff;
      msg[6] = (keysym >>> 8) & 0xff;
      msg[7] = keysym & 0xff;
      sendBytes(msg);
    }

    function mapCoords(ev) {
      const rect = canvas.getBoundingClientRect();
      const x = Math.max(0, Math.min(fbWidth - 1, Math.round((ev.clientX - rect.left) * (fbWidth / Math.max(1, rect.width)))));
      const y = Math.max(0, Math.min(fbHeight - 1, Math.round((ev.clientY - rect.top) * (fbHeight / Math.max(1, rect.height)))));
      return [x, y];
    }

    window.addEventListener("keydown", function (event) {
      if (event.key !== "Escape" || !fullscreen) return;
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) notifyHost("exit-fullscreen");
    }, true);

    if (control) {
      const special = new Map([
        ["Backspace", 0xff08], ["Tab", 0xff09], ["Enter", 0xff0d], ["Escape", 0xff1b],
        ["Home", 0xff50], ["ArrowLeft", 0xff51], ["ArrowUp", 0xff52], ["ArrowRight", 0xff53],
        ["ArrowDown", 0xff54], ["PageUp", 0xff55], ["PageDown", 0xff56], ["End", 0xff57],
        ["Insert", 0xff63], ["Delete", 0xffff], ["CapsLock", 0xffe5], ["AltGraph", 0xfe03],
      ]);
      const modifiers = new Map([["Shift", 0xffe1], ["Control", 0xffe3], ["Alt", 0xffe9], ["Meta", 0xffeb]]);
      const heldKeys = new Map();
      function keysym(event) {
        const modifier = modifiers.get(event.key);
        if (modifier !== undefined) return modifier + Number(event.location === 2);
        const named = special.get(event.key);
        if (named !== undefined) return named;
        if (/^F(?:[1-9]|1\d|2[0-4])$/.test(event.key)) return 0xffbd + Number(event.key.slice(1));
        if ([...event.key].length !== 1) return null;
        const code = event.key.codePointAt(0);
        return code <= 0xff ? code : 0x01000000 | code;
      }
      function releaseKeys() {
        for (const key of heldKeys.values()) sendKey(false, key);
        heldKeys.clear();
      }

      canvas.addEventListener("contextmenu", (event) => event.preventDefault());
      canvas.addEventListener("mousemove", function (ev) { const p = mapCoords(ev); sendPointer(ev.buttons, p[0], p[1]); });
      canvas.addEventListener("mousedown", function (ev) { canvas.focus(); const p = mapCoords(ev); sendPointer(ev.buttons, p[0], p[1]); });
      canvas.addEventListener("mouseup", function (ev) { const p = mapCoords(ev); sendPointer(ev.buttons, p[0], p[1]); });
      canvas.addEventListener("keydown", function (event) {
        if (event.isComposing || stage !== "running") return;
        const physicalKey = event.code || event.key;
        const key = heldKeys.get(physicalKey) ?? keysym(event);
        if (key === null) return;
        event.preventDefault();
        heldKeys.set(physicalKey, key);
        sendKey(true, key);
      });
      canvas.addEventListener("keyup", function (event) {
        const physicalKey = event.code || event.key;
        const key = heldKeys.get(physicalKey);
        if (key === undefined) return;
        event.preventDefault();
        heldKeys.delete(physicalKey);
        sendKey(false, key);
      });
      canvas.addEventListener("blur", releaseKeys);
      window.addEventListener("pagehide", releaseKeys);
    }

    function pumpRFB() {
      while (true) {
        if (stage === "version") {
          if (buf.length < 12) return;
          consume(12);
          sendBytes(new TextEncoder().encode("RFB 003.008\n"));
          stage = "sec_types";
        } else if (stage === "sec_types") {
          if (buf.length < 1) return;
          const count = buf[0];
          if (buf.length < 1 + count) return;
          consume(1 + count);
          sendBytes(new Uint8Array([1])); // SecurityType None (private VNC)
          stage = "sec_result";
        } else if (stage === "sec_result") {
          if (buf.length < 4) return;
          consume(4);
          sendBytes(new Uint8Array([1])); // ClientInit shared=true
          stage = "server_init";
        } else if (stage === "server_init") {
          if (buf.length < 24) return;
          const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
          const nameLen = view.getUint32(20, false);
          if (buf.length < 24 + nameLen) return;
          fbWidth = view.getUint16(0, false);
          fbHeight = view.getUint16(2, false);
          consume(24 + nameLen);
          canvas.width = fbWidth;
          canvas.height = fbHeight;
          layout();
          // Request 32-bit RGBX pixel format & Raw encoding
          const pf = new Uint8Array(20);
          pf[0] = 0; pf[4] = 32; pf[5] = 24; pf[6] = 0; pf[7] = 1;
          pf[9] = 255; pf[11] = 255; pf[13] = 255;
          pf[14] = 0; pf[15] = 8; pf[16] = 16;
          sendBytes(pf);
          sendBytes(new Uint8Array([2, 0, 0, 1, 0, 0, 0, 0])); // SetEncodings: Raw
          stage = "running";
          setStatus("connected", true);
          notifyHost("connected", { width: fbWidth, height: fbHeight, control: control });
          requestUpdate(false);
        } else if (stage === "running") {
          if (buf.length < 1) return;
          const msgType = buf[0];
          if (msgType === 0) {
            if (buf.length < 4) return;
            const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
            const rects = view.getUint16(2, false);
            let pos = 4;
            for (let i = 0; i < rects; i++) {
              if (buf.length < pos + 12) return;
              const w = view.getUint16(pos + 4, false);
              const h = view.getUint16(pos + 6, false);
              pos += 12 + w * h * 4;
              if (buf.length < pos) return;
            }
            const packet = consume(pos);
            const pview = new DataView(packet.buffer, packet.byteOffset, packet.byteLength);
            let off = 4;
            for (let i = 0; i < rects; i++) {
              const x = pview.getUint16(off, false);
              const y = pview.getUint16(off + 2, false);
              const w = pview.getUint16(off + 4, false);
              const h = pview.getUint16(off + 6, false);
              off += 12;
              const pixelBytes = w * h * 4;
              if (w > 0 && h > 0 && ctx) {
                const img = ctx.createImageData(w, h);
                const dst = img.data;
                for (let p = 0; p < pixelBytes; p += 4) {
                  dst[p] = packet[off + p];
                  dst[p + 1] = packet[off + p + 1];
                  dst[p + 2] = packet[off + p + 2];
                  dst[p + 3] = 255;
                }
                ctx.putImageData(img, x, y);
              }
              off += pixelBytes;
            }
            requestUpdate(true);
          } else if (msgType === 2) {
            consume(1);
          } else if (msgType === 3) {
            if (buf.length < 8) return;
            const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
            const len = view.getUint32(4, false);
            if (buf.length < 8 + len) return;
            consume(8 + len);
          } else {
            return;
          }
        }
      }
    }

    setStatus("connecting", false);
    ws = new WebSocket(wsUrl, ["binary"]);
    ws.binaryType = "arraybuffer";
    ws.onmessage = function (ev) {
      if (ev.data instanceof ArrayBuffer) {
        appendBytes(new Uint8Array(ev.data));
        pumpRFB();
      }
    };
    ws.onclose = function () {
      setStatus("disconnected", false);
      notifyHost("disconnected", {});
    };
    ws.onerror = function () {
      setStatus("disconnected", false);
      notifyHost("error", {});
    };
  })();
  </script>
</body>
</html>
"#;

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::{
        Request as HttpRequest,
        header::{HOST, ORIGIN},
    };
    use tokio::net::TcpListener;
    use tokio_tungstenite::tungstenite::handshake::server::{Request, Response};

    #[test]
    fn desktop_upgrade_accepts_the_viewer_origin_and_rejects_artifact_origins()
    -> Result<(), axum::http::Error> {
        for (origin, allowed) in [
            ("http://localhost:8080", true),
            ("http://localhost:8090", false),
            ("https://artifact.test", false),
            ("null", false),
        ] {
            let (parts, ()) = HttpRequest::builder()
                .uri("/api/v1/computer/desktop")
                .header(HOST, "localhost:8080")
                .header(ORIGIN, origin)
                .body(())?
                .into_parts();
            assert_eq!(
                crate::extractors::is_same_origin(&parts),
                allowed,
                "{origin}"
            );
        }
        Ok(())
    }

    #[tokio::test]
    async fn upstream_vnc_negotiates_binary_and_transfers_rfb()
    -> Result<(), Box<dyn std::error::Error>> {
        const RFB_VERSION: &[u8] = b"RFB 003.008\n";
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let endpoint = format!("ws://{}/websockify", listener.local_addr()?);
        let upstream = tokio::spawn(async move {
            let (stream, _) = listener.accept().await?;
            let mut socket = tokio_tungstenite::accept_hdr_async(
                stream,
                |request: &Request, mut response: Response| {
                    assert_eq!(request.uri().path(), "/websockify");
                    assert_eq!(request.headers()[SEC_WEBSOCKET_PROTOCOL], VNC_PROTOCOL);
                    response.headers_mut().insert(
                        SEC_WEBSOCKET_PROTOCOL,
                        HeaderValue::from_static(VNC_PROTOCOL),
                    );
                    Ok(response)
                },
            )
            .await?;
            socket.send(TungMessage::Binary(RFB_VERSION.into())).await?;
            assert_eq!(
                socket.next().await.transpose()?,
                Some(TungMessage::Binary(RFB_VERSION.into())),
            );
            Ok::<_, tokio_tungstenite::tungstenite::Error>(())
        });

        let mut socket =
            tokio::time::timeout(Duration::from_secs(2), connect_vnc(&endpoint)).await??;
        let version = tokio::time::timeout(Duration::from_secs(2), socket.next())
            .await?
            .ok_or("missing RFB version")??;
        assert_eq!(version, TungMessage::Binary(RFB_VERSION.into()));
        socket.send(version).await?;
        tokio::time::timeout(Duration::from_secs(2), upstream).await???;
        Ok(())
    }

    #[tokio::test]
    async fn upstream_vnc_waits_for_the_listener_after_bridge_readiness()
    -> Result<(), Box<dyn std::error::Error>> {
        let socket = tokio::net::TcpSocket::new_v4()?;
        socket.bind("127.0.0.1:0".parse()?)?;
        let endpoint = format!("ws://{}/websockify", socket.local_addr()?);
        let upstream = tokio::spawn(async move {
            tokio::time::sleep(VNC_READY_POLL_INTERVAL).await;
            let (stream, _) = socket.listen(1)?.accept().await?;
            tokio_tungstenite::accept_hdr_async(stream, |_: &Request, mut response: Response| {
                response.headers_mut().insert(
                    SEC_WEBSOCKET_PROTOCOL,
                    HeaderValue::from_static(VNC_PROTOCOL),
                );
                Ok(response)
            })
            .await
        });

        let _connection =
            tokio::time::timeout(Duration::from_secs(3), connect_ready_vnc(&endpoint)).await??;
        upstream.await??;
        Ok(())
    }
}
