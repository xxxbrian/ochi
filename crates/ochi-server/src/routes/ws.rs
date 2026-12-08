//! Multiplexed authenticated WebSocket endpoint (`/api/v1/ws`).
//!
//! Speaks [`ClientFrame`] / [`ServerFrame`] from `ochi-protocol::ws`:
//! - `Hello { protocol_version, locale }` -> `Ready { protocol_version, server_time }`
//! - `Ping { nonce }` -> `Pong { nonce }`
//! - `SubscribeRun { run_id, after_seq }` / `UnsubscribeRun { run_id }`:
//!   forwards zero-copy `Arc<EncodedEvent>` from `RunHub`, sending automatic
//!   `RunSnapshot` recovery on broadcast lag/gap.
//! - `SubscribeThread { thread_id }` / `UnsubscribeThread { thread_id }`:
//!   streams initial and changed `ThreadHead { head }` updates when thread head
//!   revisions or active runs change.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use axum::Router;
use axum::extract::State;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::response::Response;
use axum::routing::get;
use chrono::Utc;
use futures_util::{SinkExt, StreamExt};
use ochi_protocol::i18n::{ApiErrorBody, ErrorCode, Locale};
use ochi_protocol::ids::{RunId, ThreadId};
use ochi_protocol::ws::{ClientFrame, ServerFrame, WS_PROTOCOL_VERSION};
use ochi_runtime::event::EncodedEvent;
use tokio::sync::broadcast::error::RecvError;
use tokio::sync::mpsc;
use tokio::task::JoinHandle;
use tracing::debug;

use crate::error::ApiResult;
use crate::extractors::{AuthUser, SameOriginGuard};
use crate::state::AppState;

const OUTBOUND_QUEUE_CAPACITY: usize = 512;
const THREAD_POLL_INTERVAL: Duration = Duration::from_millis(1200);
const MAX_SUBSCRIPTIONS_PER_SOCKET: usize = 64;

/// Mounts `/api/v1/ws`.
pub fn router() -> Router<AppState> {
    Router::new().route("/api/v1/ws", get(ws_upgrade))
}

async fn ws_upgrade(
    State(state): State<AppState>,
    _origin: SameOriginGuard,
    auth: AuthUser,
    ws: WebSocketUpgrade,
) -> ApiResult<Response> {
    Ok(ws
        .max_message_size(64 * 1024)
        .on_upgrade(move |socket| handle_socket(socket, state, auth)))
}

enum OutboundMsg {
    /// Zero-copy shared JSON payload from `RunHub` (`Arc<str>`).
    Encoded(Arc<str>),
    /// Control or head frame serialized on demand.
    Frame(Box<ServerFrame>),
}

async fn handle_socket(socket: WebSocket, state: AppState, auth: AuthUser) {
    let (mut ws_tx, mut ws_rx) = socket.split();
    let (out_tx, mut out_rx) = mpsc::channel::<OutboundMsg>(OUTBOUND_QUEUE_CAPACITY);

    let writer_task = tokio::spawn(async move {
        while let Some(msg) = out_rx.recv().await {
            let text = match msg {
                OutboundMsg::Encoded(shared) => shared.to_string(),
                OutboundMsg::Frame(frame) => match serde_json::to_string(&*frame) {
                    Ok(s) => s,
                    Err(_) => continue,
                },
            };
            if ws_tx.send(Message::Text(text.into())).await.is_err() {
                break;
            }
        }
    });

    let mut locale = auth.locale;
    let mut run_tasks: HashMap<RunId, JoinHandle<()>> = HashMap::new();
    let mut thread_tasks: HashMap<ThreadId, JoinHandle<()>> = HashMap::new();

    // Proactively greet with Ready so clients that omit Hello still know server time/version.
    let _ = out_tx
        .send(OutboundMsg::Frame(Box::new(ServerFrame::Ready {
            protocol_version: WS_PROTOCOL_VERSION,
            server_time: Utc::now(),
        })))
        .await;

    while let Some(incoming) = ws_rx.next().await {
        let msg = match incoming {
            Ok(m) => m,
            Err(err) => {
                debug!(user_id = %auth.user.id, error = %err, "ws read error");
                break;
            }
        };

        match msg {
            Message::Text(raw) => {
                let Ok(parsed) = serde_json::from_str::<ClientFrame>(&raw) else {
                    let _ = send_error(&out_tx, None, None, ErrorCode::InvalidJson, locale).await;
                    continue;
                };
                match parsed {
                    ClientFrame::Hello {
                        protocol_version,
                        locale: client_locale,
                    } => {
                        locale = client_locale;
                        if protocol_version != WS_PROTOCOL_VERSION {
                            let _ = send_error(&out_tx, None, None, ErrorCode::BadRequest, locale)
                                .await;
                            continue;
                        }
                        let _ = out_tx
                            .send(OutboundMsg::Frame(Box::new(ServerFrame::Ready {
                                protocol_version: WS_PROTOCOL_VERSION,
                                server_time: Utc::now(),
                            })))
                            .await;
                    }
                    ClientFrame::Ping { nonce } => {
                        let _ = out_tx
                            .send(OutboundMsg::Frame(Box::new(ServerFrame::Pong { nonce })))
                            .await;
                    }
                    ClientFrame::SubscribeRun { run_id, after_seq } => {
                        if let Some(prev) = run_tasks.remove(&run_id) {
                            prev.abort();
                        }
                        if run_tasks.len() + thread_tasks.len() >= MAX_SUBSCRIPTIONS_PER_SOCKET {
                            let _ = send_error(
                                &out_tx,
                                None,
                                Some(run_id),
                                ErrorCode::RateLimited,
                                locale,
                            )
                            .await;
                            continue;
                        }
                        match state
                            .engine
                            .subscribe_run(auth.user.id, run_id, after_seq)
                            .await
                        {
                            Ok(sub) => {
                                let tx = out_tx.clone();
                                let task = tokio::spawn(async move {
                                    pump_run_subscription(sub, tx).await;
                                });
                                run_tasks.insert(run_id, task);
                            }
                            Err(err) => {
                                let _ = send_error(
                                    &out_tx,
                                    None,
                                    Some(run_id),
                                    err.error_code(),
                                    locale,
                                )
                                .await;
                            }
                        }
                    }
                    ClientFrame::UnsubscribeRun { run_id } => {
                        if let Some(prev) = run_tasks.remove(&run_id) {
                            prev.abort();
                        }
                    }
                    ClientFrame::SubscribeThread { thread_id } => {
                        if let Some(prev) = thread_tasks.remove(&thread_id) {
                            prev.abort();
                        }
                        if run_tasks.len() + thread_tasks.len() >= MAX_SUBSCRIPTIONS_PER_SOCKET {
                            let _ = send_error(
                                &out_tx,
                                Some(thread_id),
                                None,
                                ErrorCode::RateLimited,
                                locale,
                            )
                            .await;
                            continue;
                        }
                        match state.store.get_thread_head(auth.user.id, thread_id).await {
                            Ok(initial_head) => {
                                let tx = out_tx.clone();
                                let st = state.clone();
                                let uid = auth.user.id;
                                let task = tokio::spawn(async move {
                                    pump_thread_head(st, uid, thread_id, initial_head, tx).await;
                                });
                                thread_tasks.insert(thread_id, task);
                            }
                            Err(err) => {
                                let _ = send_error(
                                    &out_tx,
                                    Some(thread_id),
                                    None,
                                    err.error_code(),
                                    locale,
                                )
                                .await;
                            }
                        }
                    }
                    ClientFrame::UnsubscribeThread { thread_id } => {
                        if let Some(prev) = thread_tasks.remove(&thread_id) {
                            prev.abort();
                        }
                    }
                }
            }
            Message::Close(_) => break,
            Message::Ping(_) | Message::Pong(_) | Message::Binary(_) => {}
        }
    }

    for (_, task) in run_tasks {
        task.abort();
    }
    for (_, task) in thread_tasks {
        task.abort();
    }
    drop(out_tx);
    let _ = writer_task.await;
}

async fn pump_run_subscription(
    mut sub: ochi_runtime::handle::RunSubscription,
    out_tx: mpsc::Sender<OutboundMsg>,
) {
    for ev in std::mem::take(&mut sub.catch_up) {
        let terminal = is_terminal_event(&ev);
        if out_tx
            .send(OutboundMsg::Encoded(ev.json_arc()))
            .await
            .is_err()
        {
            return;
        }
        if terminal {
            return;
        }
    }

    if sub.handle.head().status.is_terminal() {
        return;
    }

    loop {
        match sub.receiver.recv().await {
            Ok(ev) => {
                let terminal = is_terminal_event(&ev);
                if out_tx
                    .send(OutboundMsg::Encoded(ev.json_arc()))
                    .await
                    .is_err()
                {
                    return;
                }
                if terminal {
                    return;
                }
            }
            Err(RecvError::Lagged(_)) => match sub.recover_snapshot() {
                Ok(snap_ev) => {
                    let terminal = is_terminal_event(&snap_ev);
                    if out_tx
                        .send(OutboundMsg::Encoded(snap_ev.json_arc()))
                        .await
                        .is_err()
                    {
                        return;
                    }
                    if terminal {
                        return;
                    }
                }
                Err(_) => return,
            },
            Err(RecvError::Closed) => return,
        }
    }
}

async fn pump_thread_head(
    state: AppState,
    user_id: ochi_protocol::ids::UserId,
    thread_id: ThreadId,
    mut last_head: ochi_protocol::api::ThreadHeadDto,
    out_tx: mpsc::Sender<OutboundMsg>,
) {
    if out_tx
        .send(OutboundMsg::Frame(Box::new(ServerFrame::ThreadHead {
            head: last_head.clone(),
        })))
        .await
        .is_err()
    {
        return;
    }

    let mut ticker = tokio::time::interval(THREAD_POLL_INTERVAL);
    ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    ticker.tick().await;

    loop {
        ticker.tick().await;
        match state.store.get_thread_head(user_id, thread_id).await {
            Ok(head) => {
                if head != last_head {
                    last_head = head.clone();
                    if out_tx
                        .send(OutboundMsg::Frame(Box::new(ServerFrame::ThreadHead {
                            head,
                        })))
                        .await
                        .is_err()
                    {
                        return;
                    }
                }
            }
            Err(_) => return,
        }
    }
}

async fn send_error(
    out_tx: &mpsc::Sender<OutboundMsg>,
    thread_id: Option<ThreadId>,
    run_id: Option<RunId>,
    code: ErrorCode,
    locale: Locale,
) -> Result<(), mpsc::error::SendError<OutboundMsg>> {
    out_tx
        .send(OutboundMsg::Frame(Box::new(ServerFrame::Error {
            thread_id,
            run_id,
            error: ApiErrorBody::localized(code, locale, None),
        })))
        .await
}

fn is_terminal_event(ev: &EncodedEvent) -> bool {
    match ev.frame() {
        ServerFrame::RunSnapshot { snapshot } => snapshot.phase.status().is_terminal(),
        ServerFrame::RunPhaseChanged { phase, .. } => phase.status().is_terminal(),
        _ => false,
    }
}
