//! Threads, messages, queued inputs, live runs, SSE event streaming, and run
//! diagnostics routes (`/api/v1/threads/*` and `/api/v1/runs/*`).
//!
//! Exemplar thin REST module: all business rules stay inside `OchiEngine` / `Store`.

use std::convert::Infallible;
use std::time::Duration;

use axum::extract::{Path, Query, State};
use axum::http::header::{CACHE_CONTROL, HeaderName};
use axum::http::{HeaderMap, HeaderValue, StatusCode};
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use chrono::{DateTime, Utc};
use futures_util::Stream;
use ochi_protocol::api::{
    CreateInstructionRequest, CreateRunRequest, CreateThreadRequest, CursorPage, MessageDto,
    PatchThreadRequest, QueuedRunItemDto, RespondToRunRequest, RunInstructionDto, RunSnapshotDto,
    ThreadDto, ThreadHeadDto, ThreadListItemDto,
};
use ochi_protocol::domain::{CancelActor, ThreadKind};
use ochi_protocol::i18n::ErrorCode;
use ochi_protocol::ids::{ArtifactId, AssistantId, ProjectId, RunId, ThreadId, UserId};
use ochi_runtime::event::EncodedEvent;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::sync::broadcast::error::RecvError;

use crate::error::{ApiError, ApiResult};
use crate::extractors::{ApiJson, AuthUser};
use crate::state::AppState;

/// Mounts `/api/v1/threads/*` and `/api/v1/runs/*` routes.
pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/v1/threads", post(create_thread).get(list_threads))
        .route(
            "/api/v1/threads/{id}",
            get(get_thread).patch(patch_thread).delete(delete_thread),
        )
        .route("/api/v1/threads/{id}/head", get(get_thread_head))
        .route("/api/v1/threads/{id}/messages", get(list_messages))
        .route("/api/v1/threads/{id}/runs", post(create_run))
        .route("/api/v1/threads/{id}/queue", get(list_queue))
        .route(
            "/api/v1/threads/{id}/queue/{run_id}",
            get(get_queued_item)
                .patch(patch_queued_item)
                .delete(delete_queued_item),
        )
        .route("/api/v1/runs/{id}", get(get_run))
        .route("/api/v1/runs/{id}/events", get(stream_run_events))
        .route("/api/v1/runs/{id}/cancel", post(cancel_run))
        .route("/api/v1/runs/{id}/resume", post(resume_run))
        .route("/api/v1/runs/{id}/respond", post(resume_run))
        .route("/api/v1/runs/{id}/instructions", post(create_instruction))
        .route("/api/v1/runs/{id}/diagnostics", get(list_run_diagnostics))
}

#[derive(Deserialize)]
struct ListThreadsQuery {
    #[serde(default)]
    kind: Option<ThreadKind>,
    #[serde(default)]
    limit: Option<i64>,
    #[serde(default)]
    q: String,
    cursor: Option<String>,
    project_id: Option<String>,
}

async fn create_thread(
    State(state): State<AppState>,
    auth: AuthUser,
    ApiJson(req): ApiJson<CreateThreadRequest>,
) -> ApiResult<(StatusCode, Json<ThreadDto>)> {
    let thread = state.engine.create_thread(auth.user.id, &req).await?;
    Ok((StatusCode::CREATED, Json(thread)))
}

async fn list_threads(
    State(state): State<AppState>,
    auth: AuthUser,
    Query(query): Query<ListThreadsQuery>,
) -> ApiResult<Json<CursorPage<ThreadListItemDto>>> {
    let kind = query.kind.unwrap_or(ThreadKind::Direct);
    let limit = query.limit.unwrap_or(50).clamp(1, 200);
    if kind == ThreadKind::Direct {
        let project_id = query
            .project_id
            .filter(|value| !value.is_empty())
            .as_deref()
            .map(str::parse::<ProjectId>)
            .transpose()
            .map_err(|_| ApiError::new(ErrorCode::InvalidPagination))?;
        let page = state
            .store
            .list_direct_thread_page(
                auth.user.id,
                project_id,
                &query.q,
                query.cursor.as_deref(),
                limit,
            )
            .await?;
        return Ok(Json(page));
    }
    let items = state.store.list_threads(auth.user.id, kind, limit).await?;
    Ok(Json(CursorPage {
        items: items
            .into_iter()
            .map(|thread| ThreadListItemDto {
                thread,
                excerpt: None,
                project_name: None,
            })
            .collect(),
        next_cursor: None,
    }))
}

async fn get_thread(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(thread_id): Path<ThreadId>,
) -> ApiResult<Json<ThreadDto>> {
    let thread = state.store.get_thread(auth.user.id, thread_id).await?;
    Ok(Json(thread))
}

async fn patch_thread(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(thread_id): Path<ThreadId>,
    ApiJson(req): ApiJson<PatchThreadRequest>,
) -> ApiResult<Json<ThreadDto>> {
    let updated = state
        .engine
        .patch_thread(auth.user.id, thread_id, &req)
        .await?;
    Ok(Json(updated))
}

async fn delete_thread(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(thread_id): Path<ThreadId>,
) -> ApiResult<StatusCode> {
    let _guard = state.engine.accounts().begin(auth.user.id)?;

    let thread = state.store.get_thread(auth.user.id, thread_id).await?;

    if thread.kind == ThreadKind::BotDirect {
        return Err(ApiError::new(ErrorCode::BadRequest));
    }

    delete_with_active_run(&state, auth.user.id, thread_id, None).await?;
    if let Some(ws) = state.workspace()
        && let Err(err) = ws
            .cancel_session_jobs(&auth.user.id.to_string(), thread_id, None)
            .await
    {
        tracing::warn!(%thread_id, error = %err, "could not cancel the deleted thread's jobs");
    }

    Ok(StatusCode::NO_CONTENT)
}

/// Cancels the thread's active run, deletes the thread and releases its leases.
/// The deletion decides the outcome; cancel and release are cleanup, so they only log.
pub(super) async fn delete_with_active_run(
    state: &AppState,
    user_id: UserId,
    thread_id: ThreadId,
    kind: Option<ThreadKind>,
) -> ApiResult<()> {
    if let Some(active) = state.engine.hub().active_run_for_thread(thread_id)
        && let Err(err) = state
            .engine
            .cancel_run(user_id, active.run_id(), CancelActor::User)
            .await
    {
        tracing::warn!(%thread_id, error = %err, "could not cancel the deleted thread's run");
    }

    state.store.delete_thread(user_id, thread_id, kind).await?;

    state.engine.hub().forget_threads(&[thread_id]);
    if let Err(err) = state
        .engine
        .arbiter()
        .release_thread(user_id, thread_id)
        .await
    {
        tracing::warn!(%thread_id, error = %err, "could not release the deleted thread's leases");
    }
    Ok(())
}

async fn get_thread_head(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(thread_id): Path<ThreadId>,
) -> ApiResult<Json<ThreadHeadDto>> {
    let head = state.store.get_thread_head(auth.user.id, thread_id).await?;
    Ok(Json(head))
}

#[derive(Deserialize)]
struct ListMessagesQuery {
    #[serde(default)]
    limit: Option<i64>,
    #[serde(default)]
    before: Option<ochi_protocol::ids::MessageId>,
}

async fn list_messages(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(thread_id): Path<ThreadId>,
    Query(query): Query<ListMessagesQuery>,
) -> ApiResult<Json<CursorPage<MessageDto>>> {
    let _thread = state.store.get_thread(auth.user.id, thread_id).await?;
    let limit = query.limit.unwrap_or(200).clamp(1, 500);
    let items = match query.before {
        Some(before_id) => {
            state
                .store
                .list_messages_before(thread_id, before_id, limit)
                .await?
        }
        None => state.store.list_messages(thread_id, limit).await?,
    };
    Ok(Json(CursorPage {
        items,
        next_cursor: None,
    }))
}

#[derive(Deserialize)]
struct CreateRunQuery {
    #[serde(default)]
    reply_to_assistant_id: Option<AssistantId>,
}

#[derive(Serialize)]
struct CreateRunResponse {
    runs: Vec<RunSnapshotDto>,
    #[serde(skip_serializing_if = "Option::is_none")]
    run: Option<RunSnapshotDto>,
}

async fn create_run(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(thread_id): Path<ThreadId>,
    Query(query): Query<CreateRunQuery>,
    ApiJson(req): ApiJson<CreateRunRequest>,
) -> ApiResult<(StatusCode, Json<CreateRunResponse>)> {
    let runs = state
        .engine
        .submit_turn(auth.user.id, thread_id, &req, query.reply_to_assistant_id)
        .await?;
    let first = runs.first().cloned();
    Ok((
        StatusCode::ACCEPTED,
        Json(CreateRunResponse { runs, run: first }),
    ))
}

async fn list_queue(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(thread_id): Path<ThreadId>,
) -> ApiResult<Json<CursorPage<QueuedRunItemDto>>> {
    let items = state
        .store
        .list_queued_inputs(auth.user.id, thread_id)
        .await?;
    Ok(Json(CursorPage {
        items,
        next_cursor: None,
    }))
}

async fn get_queued_item(
    State(state): State<AppState>,
    auth: AuthUser,
    Path((thread_id, run_id)): Path<(ThreadId, RunId)>,
) -> ApiResult<Json<QueuedRunItemDto>> {
    let input = state
        .store
        .get_queued_input(auth.user.id, thread_id, run_id)
        .await?;
    Ok(Json(input))
}

#[derive(Deserialize)]
struct PatchQueuedItemRequest {
    message: String,
    #[serde(default)]
    attachment_ids: Option<Vec<ArtifactId>>,
}

async fn patch_queued_item(
    State(state): State<AppState>,
    auth: AuthUser,
    Path((thread_id, run_id)): Path<(ThreadId, RunId)>,
    ApiJson(req): ApiJson<PatchQueuedItemRequest>,
) -> ApiResult<Json<QueuedRunItemDto>> {
    let _guard = state.engine.accounts().begin(auth.user.id)?;
    let input = state
        .store
        .patch_queued_input(
            auth.user.id,
            thread_id,
            run_id,
            &req.message,
            req.attachment_ids.as_deref(),
        )
        .await?;
    Ok(Json(input))
}

async fn delete_queued_item(
    State(state): State<AppState>,
    auth: AuthUser,
    Path((thread_id, run_id)): Path<(ThreadId, RunId)>,
) -> ApiResult<StatusCode> {
    let _guard = state.engine.accounts().begin(auth.user.id)?;
    state
        .store
        .delete_queued_input(auth.user.id, thread_id, run_id)
        .await?;
    Ok(StatusCode::NO_CONTENT)
}

async fn get_run(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(run_id): Path<RunId>,
) -> ApiResult<Json<RunSnapshotDto>> {
    let stored = state.store.get_run(run_id).await?;
    let _thread = state
        .store
        .get_thread(auth.user.id, stored.thread_id)
        .await?;

    let snapshot = state
        .engine
        .hub()
        .get(run_id)
        .map_or(stored, |h| h.snapshot());
    Ok(Json(snapshot))
}

#[derive(Deserialize)]
struct RunEventsQuery {
    #[serde(default)]
    after_seq: Option<i64>,
}

async fn stream_run_events(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(run_id): Path<RunId>,
    Query(query): Query<RunEventsQuery>,
    headers: HeaderMap,
) -> ApiResult<Response> {
    let header_after_seq = headers
        .get("last-event-id")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.trim().parse::<i64>().ok());
    let after_seq = query.after_seq.or(header_after_seq);

    let subscription = state
        .engine
        .subscribe_run(auth.user.id, run_id, after_seq)
        .await?;

    let stream = build_sse_stream(subscription);
    let mut resp = Sse::new(stream)
        .keep_alive(
            KeepAlive::new()
                .interval(Duration::from_secs(15))
                .text("keepalive"),
        )
        .into_response();

    let hdrs = resp.headers_mut();
    hdrs.insert(CACHE_CONTROL, HeaderValue::from_static("no-cache"));
    hdrs.insert(
        HeaderName::from_static("x-accel-buffering"),
        HeaderValue::from_static("no"),
    );
    Ok(resp)
}

fn build_sse_stream(
    mut sub: ochi_runtime::handle::RunSubscription,
) -> impl Stream<Item = Result<Event, Infallible>> {
    let catch_up = std::mem::take(&mut sub.catch_up).into_iter();
    let done = false;

    futures_util::stream::unfold(
        (sub, catch_up, done),
        |(mut sub, mut catch_up, mut done)| async move {
            if done {
                return None;
            }
            if let Some(ev) = catch_up.next() {
                let is_terminal = is_terminal_encoded(&ev);
                if is_terminal {
                    done = true;
                }
                let sse_event = encoded_to_sse_event(&ev);
                return Some((Ok(sse_event), (sub, catch_up, done)));
            }

            if sub.handle.head().status.is_terminal() {
                return None;
            }

            match sub.receiver.recv().await {
                Ok(ev) => {
                    if is_terminal_encoded(&ev) {
                        done = true;
                    }
                    let sse_event = encoded_to_sse_event(&ev);
                    Some((Ok(sse_event), (sub, catch_up, done)))
                }
                Err(RecvError::Lagged(_)) => {
                    if let Ok(snap_ev) = sub.recover_snapshot() {
                        if is_terminal_encoded(&snap_ev) {
                            done = true;
                        }
                        let sse_event = encoded_to_sse_event(&snap_ev);
                        Some((Ok(sse_event), (sub, catch_up, done)))
                    } else {
                        None
                    }
                }
                Err(RecvError::Closed) => None,
            }
        },
    )
}

fn encoded_to_sse_event(ev: &EncodedEvent) -> Event {
    let mut event = Event::default().data(ev.as_json());
    if let Some(seq) = ev.seq() {
        event = event.id(seq.to_string());
    }
    event
}

fn is_terminal_encoded(ev: &EncodedEvent) -> bool {
    match ev.frame() {
        ochi_protocol::ws::ServerFrame::RunSnapshot { snapshot } => {
            snapshot.phase.status().is_terminal()
        }
        ochi_protocol::ws::ServerFrame::RunPhaseChanged { phase, .. } => {
            phase.status().is_terminal()
        }
        _ => false,
    }
}

async fn cancel_run(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(run_id): Path<RunId>,
) -> ApiResult<Json<RunSnapshotDto>> {
    let snapshot = state
        .engine
        .cancel_run(auth.user.id, run_id, CancelActor::User)
        .await?;
    Ok(Json(snapshot))
}

async fn resume_run(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(run_id): Path<RunId>,
    ApiJson(req): ApiJson<RespondToRunRequest>,
) -> ApiResult<Json<RunSnapshotDto>> {
    let snapshot = state
        .engine
        .respond_to_run(auth.user.id, run_id, &req)
        .await?;
    Ok(Json(snapshot))
}

async fn create_instruction(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(run_id): Path<RunId>,
    ApiJson(req): ApiJson<CreateInstructionRequest>,
) -> ApiResult<(StatusCode, Json<RunInstructionDto>)> {
    let instruction = state
        .engine
        .submit_instruction(auth.user.id, run_id, &req)
        .await?;
    Ok((StatusCode::CREATED, Json(instruction)))
}

#[derive(Serialize)]
struct RunDiagnosticItemDto {
    id: i64,
    run_id: RunId,
    thread_id: ThreadId,
    kind: String,
    payload: Value,
    created_at: DateTime<Utc>,
}

#[derive(Serialize)]
struct RunDiagnosticsResponse {
    diagnostics: Vec<RunDiagnosticItemDto>,
}

async fn list_run_diagnostics(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(run_id): Path<RunId>,
) -> ApiResult<Json<RunDiagnosticsResponse>> {
    let run = state.store.get_run(run_id).await?;
    let _thread = state.store.get_thread(auth.user.id, run.thread_id).await?;

    let records = state
        .store
        .list_run_diagnostics(auth.user.id, run_id)
        .await?;

    let diagnostics = records
        .into_iter()
        .map(|d| RunDiagnosticItemDto {
            id: d.id,
            run_id,
            thread_id: run.thread_id,
            kind: d.kind,
            payload: d.payload,
            created_at: d.created_at,
        })
        .collect();

    Ok(Json(RunDiagnosticsResponse { diagnostics }))
}
