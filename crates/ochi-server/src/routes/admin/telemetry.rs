//! Health, run telemetry and provider request traces.

use axum::Json;
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use chrono::{DateTime, Utc};
use ochi_protocol::domain::{ArtifactDto, RunItem, RunStatus, TokenUsage};
use ochi_protocol::i18n::ErrorCode;
use ochi_protocol::ids::{ModelId, RunId, TraceId, UserId};
use ochi_store::jobs_and_telemetry::{
    AdminRunDetail, AdminRunFilter, AdminRunStats, AdminRunSummary, ProviderTraceDetail,
    ProviderTraceSummary,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::error::{ApiError, ApiResult};
use crate::extractors::AdminUser;
use crate::routes::util::{non_empty, parse_timestamp};
use crate::selfupdate::BuildIdentity;
use crate::state::AppState;

const RUN_PAGE_MAX: i64 = 200;
const TRACE_PAGE_MAX: i64 = 200;
const DEFAULT_RANGE_DAYS: i64 = 30;

#[derive(Serialize)]
pub(super) struct HealthDto {
    status: &'static str,
    database: &'static str,
    workspace: &'static str,
    /// Absent when the database cannot be queried.
    active_runs: Option<i64>,
    #[serde(flatten)]
    build: BuildIdentity,
}

pub(super) async fn health(State(state): State<AppState>, _admin: AdminUser) -> Json<HealthDto> {
    let database_ok = match state.store.ping().await {
        Ok(()) => true,
        Err(err) => {
            tracing::warn!(error = %err, "health check cannot reach the database");
            false
        }
    };
    let active_runs = match state.store.count_active_runs().await {
        Ok(count) => Some(count),
        Err(err) => {
            tracing::warn!(error = %err, "health check cannot count active runs");
            None
        }
    };
    Json(HealthDto {
        status: if database_ok { "ok" } else { "degraded" },
        database: if database_ok { "ok" } else { "unreachable" },
        workspace: if state.workspace().is_some() {
            "enabled"
        } else {
            "disabled"
        },
        active_runs,
        build: state.updater.state().current,
    })
}

#[derive(Deserialize)]
pub(super) struct RunFilterQuery {
    #[serde(default)]
    q: Option<String>,
    #[serde(default)]
    status: Option<String>,
    #[serde(default)]
    model_id: Option<String>,
    #[serde(default)]
    user_id: Option<String>,
    #[serde(default)]
    from: Option<String>,
    #[serde(default)]
    to: Option<String>,
    #[serde(default)]
    limit: Option<i64>,
    #[serde(default)]
    offset: Option<i64>,
}

/// Owned storage backing an [`AdminRunFilter`] borrow.
pub(super) struct ParsedRunFilter {
    query: Option<String>,
    status: Option<RunStatus>,
    model_id: Option<ModelId>,
    user_id: Option<UserId>,
    from: DateTime<Utc>,
    to: DateTime<Utc>,
    limit: i64,
    offset: i64,
}

impl ParsedRunFilter {
    fn parse(raw: &RunFilterQuery) -> ApiResult<Self> {
        let status = non_empty(raw.status.as_deref())
            .map(|text| {
                serde_json::from_value::<RunStatus>(Value::String(text.to_owned()))
                    .map_err(|_| ApiError::new(ErrorCode::InvalidRunStatus))
            })
            .transpose()?;
        let model_id = non_empty(raw.model_id.as_deref())
            .map(|text| {
                text.parse::<ModelId>()
                    .map_err(|_| ApiError::new(ErrorCode::InvalidResourceId))
            })
            .transpose()?;
        let user_id = non_empty(raw.user_id.as_deref())
            .map(|text| {
                text.parse::<UserId>()
                    .map_err(|_| ApiError::new(ErrorCode::InvalidResourceId))
            })
            .transpose()?;
        let now = Utc::now();
        let from = parse_timestamp(raw.from.as_deref())?
            .unwrap_or_else(|| now - chrono::Duration::days(DEFAULT_RANGE_DAYS));
        let to = parse_timestamp(raw.to.as_deref())?
            .unwrap_or_else(|| now + chrono::Duration::minutes(1));
        Ok(Self {
            query: non_empty(raw.q.as_deref()).map(ToOwned::to_owned),
            status,
            model_id,
            user_id,
            from,
            to,
            limit: raw.limit.unwrap_or(50).clamp(1, RUN_PAGE_MAX),
            offset: raw.offset.unwrap_or(0).max(0),
        })
    }

    fn filter(&self) -> AdminRunFilter<'_> {
        AdminRunFilter {
            query: self.query.as_deref(),
            status: self.status,
            model_id: self.model_id,
            user_id: self.user_id,
            from: self.from,
            to: self.to,
            limit: self.limit,
            offset: self.offset,
        }
    }
}

#[derive(Serialize)]
pub(super) struct AdminRunDto {
    run_id: RunId,
    thread_id: ochi_protocol::ids::ThreadId,
    thread_title: String,
    status: RunStatus,
    model_id: String,
    model_name: String,
    provider_name: String,
    effort: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
    #[serde(skip_serializing_if = "String::is_empty")]
    error_code: String,
    usage: TokenUsage,
    user_id: UserId,
    username: String,
    display_name: String,
    prompt: String,
    duration_ms: i64,
    step_count: i64,
    artifact_count: i32,
    created_at: DateTime<Utc>,
    updated_at: DateTime<Utc>,
}

impl From<AdminRunSummary> for AdminRunDto {
    fn from(run: AdminRunSummary) -> Self {
        Self {
            run_id: run.run_id,
            thread_id: run.thread_id,
            thread_title: run.thread_title,
            status: run.status,
            model_id: run.model_id.map_or_default(|id| id.to_string()),
            model_name: run.model_name,
            provider_name: run.provider_name,
            effort: run.effort,
            error: run.error_message,
            error_code: run.error_code,
            usage: run.usage,
            user_id: run.user_id,
            username: run.username,
            display_name: run.display_name,
            prompt: run.prompt,
            duration_ms: run.duration_ms,
            step_count: run.step_count,
            artifact_count: run.artifact_count,
            created_at: run.created_at,
            updated_at: run.updated_at,
        }
    }
}

#[derive(Serialize)]
pub(super) struct AdminRunPageDto {
    items: Vec<AdminRunDto>,
    total: i64,
    limit: i64,
    offset: i64,
}

pub(super) async fn list_runs(
    State(state): State<AppState>,
    _admin: AdminUser,
    Query(query): Query<RunFilterQuery>,
) -> ApiResult<Json<AdminRunPageDto>> {
    let parsed = ParsedRunFilter::parse(&query)?;
    let result = state.store.list_admin_runs(&parsed.filter()).await?;
    Ok(Json(AdminRunPageDto {
        items: result.items.into_iter().map(AdminRunDto::from).collect(),
        total: result.total,
        limit: result.limit,
        offset: result.offset,
    }))
}

#[derive(Serialize)]
pub(super) struct AdminModelUsageDto {
    model_id: String,
    model_name: String,
    provider_name: String,
    runs: i64,
    failed: i64,
    total_tokens: i64,
    prompt_tokens: i64,
    completion_tokens: i64,
    cached_tokens: Option<i64>,
}

#[derive(Serialize)]
pub(super) struct AdminRunStatsDto {
    runs: i64,
    completed: i64,
    failed: i64,
    interrupted: i64,
    cancelled: i64,
    active: i64,
    prompt_tokens: i64,
    completion_tokens: i64,
    total_tokens: i64,
    cached_tokens: Option<i64>,
    usage_reported_runs: i64,
    average_duration_ms: Option<f64>,
    from: DateTime<Utc>,
    to: DateTime<Utc>,
    models: Vec<AdminModelUsageDto>,
}

impl From<AdminRunStats> for AdminRunStatsDto {
    fn from(stats: AdminRunStats) -> Self {
        let totals = stats.totals;
        Self {
            runs: totals.runs,
            completed: totals.completed,
            failed: totals.failed,
            interrupted: totals.interrupted,
            cancelled: totals.cancelled,
            active: totals.active,
            prompt_tokens: totals.input_tokens,
            completion_tokens: totals.output_tokens,
            total_tokens: totals.total_tokens,
            cached_tokens: totals.cached_tokens,
            usage_reported_runs: totals.usage_reported_runs,
            average_duration_ms: totals.average_duration_ms,
            from: stats.from,
            to: stats.to,
            models: stats
                .models
                .into_iter()
                .map(|usage| AdminModelUsageDto {
                    model_id: usage.model_id.map_or_default(|id| id.to_string()),
                    model_name: usage.model_name,
                    provider_name: usage.provider_name,
                    runs: usage.runs,
                    failed: usage.failed,
                    total_tokens: usage.total_tokens,
                    prompt_tokens: usage.input_tokens,
                    completion_tokens: usage.output_tokens,
                    cached_tokens: usage.cached_tokens,
                })
                .collect(),
        }
    }
}

pub(super) async fn run_stats(
    State(state): State<AppState>,
    _admin: AdminUser,
    Query(query): Query<RunFilterQuery>,
) -> ApiResult<Json<AdminRunStatsDto>> {
    let parsed = ParsedRunFilter::parse(&query)?;
    let stats = state.store.admin_run_stats(&parsed.filter()).await?;
    Ok(Json(stats.into()))
}

#[derive(Serialize)]
pub(super) struct ArtifactRefDto {
    id: ochi_protocol::ids::ArtifactId,
    name: String,
    #[serde(flatten)]
    preview: Option<ArtifactPreviewDto>,
}

#[derive(Serialize)]
pub(super) struct ArtifactPreviewDto {
    mime_type: String,
    size: i64,
    url: String,
    version: i32,
}

#[derive(Serialize)]
pub(super) struct AdminRunDetailDto {
    #[serde(flatten)]
    run: AdminRunDto,
    resource: String,
    archived: bool,
    items: Vec<RunItem>,
    artifacts: Vec<ArtifactRefDto>,
}

pub(super) fn run_detail_dto(
    mut detail: AdminRunDetail,
    viewer: UserId,
    owned_artifacts: Vec<ArtifactDto>,
) -> AdminRunDetailDto {
    if detail.summary.user_id != viewer {
        redact_foreign_file_steps(&mut detail.items, &detail.artifacts);
    }
    let mut run = AdminRunDto::from(detail.summary);
    run.prompt = detail.prompt;
    let mut previews: std::collections::HashMap<_, _> = owned_artifacts
        .into_iter()
        .map(|artifact| {
            (
                artifact.id,
                ArtifactPreviewDto {
                    mime_type: artifact.mime_type,
                    size: artifact.size,
                    url: artifact.url,
                    version: artifact.version,
                },
            )
        })
        .collect();
    let artifacts = detail
        .artifacts
        .into_iter()
        .map(|artifact| ArtifactRefDto {
            id: artifact.id,
            name: artifact.name,
            preview: previews.remove(&artifact.id),
        })
        .collect();
    AdminRunDetailDto {
        run,
        resource: detail.resource,
        archived: detail.archived,
        items: detail.items,
        artifacts,
    }
}

pub(super) fn redact_foreign_file_steps(items: &mut [RunItem], artifacts: &[ArtifactDto]) {
    use ochi_protocol::domain::ItemBody;

    let contains_artifact_location = |value: &str| {
        artifacts.iter().any(|artifact| {
            [
                Some(artifact.path.as_str()),
                Some(artifact.url.as_str()),
                artifact.source_path.as_deref(),
            ]
            .into_iter()
            .flatten()
            .any(|location| !location.is_empty() && value.contains(location))
        })
    };
    for item in items {
        let ItemBody::Tool {
            name,
            arguments,
            output,
            screenshot_artifact_id,
            ..
        } = &mut item.body
        else {
            continue;
        };
        // File and screenshot operations can carry content or locations in either payload.
        let file_step = screenshot_artifact_id.take().is_some()
            || matches!(
                name.as_str(),
                "publish_file"
                    | "generate_image"
                    | "files_list"
                    | "files_read"
                    | "files_write"
                    | "files_copy"
                    | "read_project_file"
                    | "browser_upload"
                    | "browser_download"
            );
        if file_step
            || arguments
                .as_ref()
                .is_some_and(|args| contains_artifact_location(&args.to_string()))
        {
            *arguments = None;
        }
        if file_step || output.as_deref().is_some_and(contains_artifact_location) {
            *output = None;
        }
    }
}

pub(super) async fn get_run(
    State(state): State<AppState>,
    admin: AdminUser,
    Path(run_id): Path<RunId>,
) -> ApiResult<Json<AdminRunDetailDto>> {
    let detail = state.store.get_admin_run(run_id).await?;
    let owned_artifacts = if detail.summary.user_id == admin.user.id && !detail.artifacts.is_empty()
    {
        state
            .store
            .list_run_artifacts(admin.user.id, run_id)
            .await?
            .into_iter()
            .map(|record| record.artifact)
            .collect()
    } else {
        Vec::new()
    };
    Ok(Json(run_detail_dto(detail, admin.user.id, owned_artifacts)))
}

// ── Provider request traces ───────────────────────────────────────────────────

#[derive(Deserialize)]
pub(super) struct TraceListQuery {
    #[serde(default)]
    limit: Option<i64>,
    #[serde(default)]
    offset: Option<i64>,
}

/// Adds the row identity the stored summary JSON does not carry and guarantees the
/// size fields the inspector expects.
pub(super) fn enrich_trace_summary(summary: ProviderTraceSummary) -> Value {
    let mut value = summary.summary;
    if let Some(object) = value.as_object_mut() {
        object.insert("id".to_owned(), json!(summary.id));
        if let Some(run_id) = summary.run_id {
            object.insert("run_id".to_owned(), json!(run_id));
        }
        object.insert("started_at".to_owned(), json!(summary.started_at));
        object.entry("request_bytes".to_owned()).or_insert(json!(0));
        object
            .entry("response_bytes".to_owned())
            .or_insert(json!(0));
    }
    value
}

pub(super) fn enrich_trace_detail(detail: ProviderTraceDetail) -> Value {
    let mut value = detail.detail;
    if let Some(object) = value.as_object_mut() {
        object.insert("id".to_owned(), json!(detail.id));
        if let Some(run_id) = detail.run_id {
            object.insert("run_id".to_owned(), json!(run_id));
        }
        object.insert("started_at".to_owned(), json!(detail.started_at));
        object.entry("request_bytes".to_owned()).or_insert(json!(0));
        object
            .entry("response_bytes".to_owned())
            .or_insert(json!(0));
    }
    value
}

pub(super) async fn trace_page(
    state: &AppState,
    _admin: &AdminUser,
    run_id: Option<RunId>,
    query: &TraceListQuery,
) -> ApiResult<Json<Value>> {
    let limit = query.limit.unwrap_or(50).clamp(1, TRACE_PAGE_MAX);
    let offset = query.offset.unwrap_or(0).max(0);
    let result = state
        .store
        .list_provider_traces(run_id, limit, offset)
        .await?;
    Ok(Json(json!({
        "items": result.items.into_iter().map(enrich_trace_summary).collect::<Vec<_>>(),
        "total": result.total,
        "limit": result.limit,
        "offset": result.offset,
        "retention_days": result.retention_days,
        "max_requests_per_run": result.max_per_run,
    })))
}

pub(super) async fn list_requests(
    State(state): State<AppState>,
    admin: AdminUser,
    Query(query): Query<TraceListQuery>,
) -> ApiResult<Json<Value>> {
    trace_page(&state, &admin, None, &query).await
}

pub(super) async fn list_run_requests(
    State(state): State<AppState>,
    admin: AdminUser,
    Path(run_id): Path<RunId>,
    Query(query): Query<TraceListQuery>,
) -> ApiResult<Json<Value>> {
    trace_page(&state, &admin, Some(run_id), &query).await
}

pub(super) async fn get_request(
    State(state): State<AppState>,
    _admin: AdminUser,
    Path(trace_id): Path<TraceId>,
) -> ApiResult<Json<Value>> {
    let detail = state.store.get_provider_trace(None, trace_id).await?;
    Ok(Json(enrich_trace_detail(detail)))
}

pub(super) async fn get_run_request(
    State(state): State<AppState>,
    _admin: AdminUser,
    Path((run_id, trace_id)): Path<(RunId, TraceId)>,
) -> ApiResult<Json<Value>> {
    let detail = state
        .store
        .get_provider_trace(Some(run_id), trace_id)
        .await?;
    Ok(Json(enrich_trace_detail(detail)))
}

pub(super) async fn clear_requests(
    State(state): State<AppState>,
    _admin: AdminUser,
) -> ApiResult<StatusCode> {
    state.store.clear_provider_traces(None).await?;
    Ok(StatusCode::NO_CONTENT)
}

pub(super) async fn clear_run_requests(
    State(state): State<AppState>,
    _admin: AdminUser,
    Path(run_id): Path<RunId>,
) -> ApiResult<StatusCode> {
    state.store.clear_provider_traces(Some(run_id)).await?;
    Ok(StatusCode::NO_CONTENT)
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn trace_summaries_gain_identity_and_size_defaults() {
        let id = TraceId::new_v4();
        let run = RunId::new_v4();
        let enriched = enrich_trace_summary(ProviderTraceSummary {
            id,
            run_id: Some(run),
            started_at: Utc::now(),
            summary: json!({"purpose": "chat"}),
        });
        assert_eq!(enriched.get("id"), Some(&json!(id)));
        assert_eq!(enriched.get("run_id"), Some(&json!(run)));
        assert_eq!(enriched.get("request_bytes"), Some(&json!(0)));
        assert_eq!(enriched.get("purpose"), Some(&json!("chat")));
    }

    fn empty_run_query() -> RunFilterQuery {
        RunFilterQuery {
            q: Some("  ".to_owned()),
            status: Some(String::new()),
            model_id: Some(String::new()),
            user_id: None,
            from: None,
            to: None,
            limit: Some(10_000),
            offset: Some(-5),
        }
    }

    #[test]
    fn run_filter_treats_blank_values_as_absent_and_clamps_paging() {
        let parsed = ParsedRunFilter::parse(&empty_run_query());
        let parsed = parsed.ok();
        assert!(parsed.as_ref().is_some_and(|p| p.query.is_none()));
        assert!(parsed.as_ref().is_some_and(|p| p.status.is_none()));
        assert!(parsed.as_ref().is_some_and(|p| p.model_id.is_none()));
        assert_eq!(parsed.as_ref().map(|p| p.limit), Some(RUN_PAGE_MAX));
        assert_eq!(parsed.as_ref().map(|p| p.offset), Some(0));
        assert!(parsed.is_some_and(|p| p.from < p.to));
    }

    #[test]
    fn run_filter_rejects_unknown_status_and_ids() {
        let mut query = empty_run_query();
        query.status = Some("exploded".to_owned());
        assert!(ParsedRunFilter::parse(&query).is_err());

        let mut query = empty_run_query();
        query.user_id = Some("not-a-uuid".to_owned());
        assert!(ParsedRunFilter::parse(&query).is_err());

        let mut query = empty_run_query();
        query.status = Some("failed".to_owned());
        let parsed = ParsedRunFilter::parse(&query).ok();
        assert_eq!(parsed.and_then(|p| p.status), Some(RunStatus::Failed));
    }
}
