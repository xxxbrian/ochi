//! Plugin catalog and the control-workspace skill / MCP server proxy.

use std::collections::HashSet;
use std::sync::Arc;

use axum::Json;
use axum::body::Bytes;
use axum::extract::{Extension, FromRequest, Path, Request, State};
use axum::http::header::CONTENT_TYPE;
use axum::http::{HeaderValue, Method, StatusCode};
use axum::response::Response;
use ochi_protocol::api::{CursorPage, PluginDto};
use ochi_protocol::i18n::ErrorCode;
use ochi_protocol::ids::PluginId;
use ochi_store::plugins::{PluginRecord, SavePluginInput};
use ochi_workspace::config::ADMIN_USER_ID;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::error::{ApiError, ApiResult};
use crate::extractors::{AdminUser, ApiJson};
use crate::routes::util::default_true;
use crate::state::AppState;

use super::skills;
use super::{clean_text, page};

/// Serializes plugin-catalog and extension mutations.
#[derive(Clone, Default)]
pub(super) struct ExtensionLock(pub(super) Arc<tokio::sync::Mutex<()>>);

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(super) struct PluginComponentDto {
    id: String,
    #[serde(default)]
    name: String,
    #[serde(default)]
    description: String,
    #[serde(default = "default_true")]
    enabled: bool,
}

#[derive(Debug, Default, Serialize)]
pub(super) struct PluginComponentsDto {
    skills: Vec<PluginComponentDto>,
    mcp: Vec<PluginComponentDto>,
}

pub(super) fn control_workspace(state: &AppState) -> ApiResult<&ochi_workspace::WorkspaceManager> {
    state
        .workspace()
        .ok_or_else(|| ApiError::new(ErrorCode::ComputerUnavailable))
}

/// Extracts the component list of an extension listing envelope (`{"skills": [...]}`,
/// `{"mcp": [...]}` or `{"servers": [...]}`), rejecting empty or duplicate ids.
pub(super) fn parse_components(kind: &str, body: &[u8]) -> Option<Vec<PluginComponentDto>> {
    let envelope: Value = serde_json::from_slice(body).ok()?;
    let list = envelope
        .get(kind)
        .or_else(|| envelope.get("servers"))
        .unwrap_or(&envelope);
    let items: Vec<PluginComponentDto> = serde_json::from_value(list.clone()).ok()?;
    let mut seen = HashSet::new();
    items
        .iter()
        .all(|item| !item.id.is_empty() && seen.insert(item.id.clone()))
        .then_some(items)
}

pub(super) async fn fetch_components(state: &AppState) -> ApiResult<PluginComponentsDto> {
    let workspace = control_workspace(state)?;
    let unavailable =
        || ApiError::new(ErrorCode::PluginUnavailable).with_status(StatusCode::SERVICE_UNAVAILABLE);
    let mut components = PluginComponentsDto::default();
    for kind in ["skills", "mcp"] {
        let (status, _, body) = workspace
            .extension_request(None, None, ADMIN_USER_ID, Method::GET, kind, None)
            .await
            .map_err(|_| unavailable())?;
        if !status.is_success() {
            return Err(unavailable());
        }
        let items = parse_components(kind, &body).ok_or_else(unavailable)?;
        if kind == "skills" {
            components.skills = items;
        } else {
            components.mcp = items;
        }
    }
    Ok(components)
}

pub(super) async fn list_plugin_components(
    State(state): State<AppState>,
    _admin: AdminUser,
) -> ApiResult<Json<PluginComponentsDto>> {
    Ok(Json(fetch_components(&state).await?))
}

pub(super) fn admin_plugin_dto(record: &PluginRecord) -> PluginDto {
    record.to_dto(record.enabled)
}

pub(super) async fn list_admin_plugins(
    State(state): State<AppState>,
    _admin: AdminUser,
) -> ApiResult<Json<CursorPage<PluginDto>>> {
    let records = state.store.list_plugins().await?;
    Ok(page(records.iter().map(admin_plugin_dto).collect()))
}

#[derive(Deserialize)]
pub(super) struct PluginBody {
    #[serde(default)]
    id: Option<String>,
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    description: Option<String>,
    #[serde(default)]
    enabled: Option<bool>,
    #[serde(default)]
    default_enabled: Option<bool>,
    #[serde(default)]
    skill_ids: Option<Vec<String>>,
    #[serde(default)]
    mcp_ids: Option<Vec<String>>,
}

/// Plugin ids are slugs: `^[a-z0-9][a-z0-9_-]{0,63}$` (matches the `plugins.id` check).
pub(super) fn is_plugin_slug(id: &str) -> bool {
    let mut chars = id.chars();
    chars
        .next()
        .is_some_and(|first| first.is_ascii_lowercase() || first.is_ascii_digit())
        && id.len() <= 64
        && chars.all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_' || c == '-')
}

pub(super) fn valid_plugin_name(name: &str) -> bool {
    (1..=100).contains(&name.chars().count())
}

pub(super) fn sorted(ids: &[String]) -> Vec<String> {
    let mut copy = ids.to_vec();
    copy.sort();
    copy
}

/// Verifies every requested component id exists in the control workspace.
pub(super) async fn ensure_components_known(
    state: &AppState,
    skill_ids: &[String],
    mcp_ids: &[String],
) -> ApiResult<()> {
    let known = fetch_components(state).await?;
    let known_skills: HashSet<&str> = known.skills.iter().map(|c| c.id.as_str()).collect();
    let known_mcp: HashSet<&str> = known.mcp.iter().map(|c| c.id.as_str()).collect();
    let all_known = skill_ids
        .iter()
        .all(|id| known_skills.contains(id.as_str()))
        && mcp_ids.iter().all(|id| known_mcp.contains(id.as_str()));
    if all_known {
        Ok(())
    } else {
        Err(ApiError::new(ErrorCode::BadRequest))
    }
}

pub(super) async fn create_admin_plugin(
    State(state): State<AppState>,
    _admin: AdminUser,
    Extension(extensions): Extension<ExtensionLock>,
    ApiJson(body): ApiJson<PluginBody>,
) -> ApiResult<(StatusCode, Json<PluginDto>)> {
    let id = body.id.as_deref().map_or_default(clean_text);
    if !is_plugin_slug(&id) {
        return Err(ApiError::new(ErrorCode::PluginIdInvalid));
    }
    let name = body.name.as_deref().map_or_default(clean_text);
    if !valid_plugin_name(&name) {
        return Err(ApiError::new(ErrorCode::PluginNameInvalid));
    }
    let skill_ids = body.skill_ids.unwrap_or_default();
    let mcp_ids = body.mcp_ids.unwrap_or_default();

    let _lock = extensions.0.lock().await;
    ensure_components_known(&state, &skill_ids, &mcp_ids).await?;
    let record = state
        .store
        .create_plugin(SavePluginInput {
            id: &id,
            name: &name,
            description: body
                .description
                .as_deref()
                .map(clean_text)
                .as_deref()
                .unwrap_or(""),
            enabled: body.enabled.unwrap_or(true),
            default_enabled: body.default_enabled.unwrap_or(false),
            skill_ids: &skill_ids,
            mcp_ids: &mcp_ids,
        })
        .await?;
    Ok((StatusCode::CREATED, Json(admin_plugin_dto(&record))))
}

pub(super) async fn patch_admin_plugin(
    State(state): State<AppState>,
    _admin: AdminUser,
    Extension(extensions): Extension<ExtensionLock>,
    Path(plugin_id): Path<PluginId>,
    ApiJson(body): ApiJson<PluginBody>,
) -> ApiResult<Json<PluginDto>> {
    if body
        .id
        .as_deref()
        .is_some_and(|id| id != plugin_id.as_str())
    {
        return Err(ApiError::new(ErrorCode::PluginIdInvalid));
    }

    let _lock = extensions.0.lock().await;
    let current = state.store.get_plugin(&plugin_id).await?;
    let name = body
        .name
        .as_deref()
        .map_or_else(|| current.name.clone(), clean_text);
    if !valid_plugin_name(&name) {
        return Err(ApiError::new(ErrorCode::PluginNameInvalid));
    }
    let description = body
        .description
        .as_deref()
        .map_or_else(|| current.description.clone(), clean_text);
    let skill_ids = body.skill_ids.unwrap_or_else(|| current.skill_ids.clone());
    let mcp_ids = body.mcp_ids.unwrap_or_else(|| current.mcp_ids.clone());

    if sorted(&skill_ids) != sorted(&current.skill_ids)
        || sorted(&mcp_ids) != sorted(&current.mcp_ids)
    {
        ensure_components_known(&state, &skill_ids, &mcp_ids).await?;
    }
    let record = state
        .store
        .update_plugin(SavePluginInput {
            id: plugin_id.as_str(),
            name: &name,
            description: &description,
            enabled: body.enabled.unwrap_or(current.enabled),
            default_enabled: body.default_enabled.unwrap_or(current.default_enabled),
            skill_ids: &skill_ids,
            mcp_ids: &mcp_ids,
        })
        .await?;
    Ok(Json(admin_plugin_dto(&record)))
}

pub(super) async fn delete_admin_plugin(
    State(state): State<AppState>,
    _admin: AdminUser,
    Extension(extensions): Extension<ExtensionLock>,
    Path(plugin_id): Path<PluginId>,
) -> ApiResult<StatusCode> {
    let _lock = extensions.0.lock().await;
    state.store.delete_plugin(&plugin_id).await?;
    Ok(StatusCode::NO_CONTENT)
}

// ── Control-workspace extension proxy ─────────────────────────────────────────

/// A single bridge path segment: non-empty `[A-Za-z0-9._-]`, never `.` or `..`.
pub(super) fn is_safe_segment(segment: &str) -> bool {
    !segment.is_empty()
        && segment != "."
        && segment != ".."
        && segment
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
}

/// Forwards administrator skill/MCP management calls (`/api/v1/admin/{skills|mcp}/...`) to
/// the private control workspace bridge. Mutations are refused while any run is active,
/// and a component that belongs to a plugin cannot be deleted.
pub(super) async fn extension_proxy(
    State(state): State<AppState>,
    admin: AdminUser,
    Extension(extensions): Extension<ExtensionLock>,
    method: Method,
    request: Request,
) -> ApiResult<Response> {
    let relative = request
        .uri()
        .path()
        .strip_prefix("/api/v1/admin/")
        .unwrap_or("")
        .trim_matches('/')
        .to_owned();
    let segments: Vec<&str> = relative.split('/').collect();
    let kind = match segments.first().copied() {
        Some("skills") => "skills",
        Some("mcp") => "mcp",
        _ => return Err(ApiError::new(ErrorCode::NotFound)),
    };
    // Component ids are plain slugs; anything else (dots-only, percent-escapes, separators)
    // must never be forwarded into the control bridge's URL space.
    if !segments
        .iter()
        .skip(1)
        .all(|segment| is_safe_segment(segment))
    {
        return Err(ApiError::new(ErrorCode::InvalidResourceId));
    }
    let workspace = control_workspace(&state)?;

    // Listings and reads never wait behind a long install; mutations are serialized.
    let _lock = if method == Method::GET {
        None
    } else {
        Some(extensions.0.lock().await)
    };
    if method == Method::DELETE && segments.len() == 2 {
        let component = match kind {
            "skills" => ochi_store::plugins::PluginComponentKind::Skills,
            _ => ochi_store::plugins::PluginComponentKind::Mcp,
        };
        let owner = state
            .store
            .plugin_for_component(component, segments.get(1).copied().unwrap_or(""))
            .await?;
        if owner.is_some() {
            return Err(ApiError::new(ErrorCode::Conflict));
        }
    }
    let is_test = relative.ends_with("/test");
    if method != Method::GET && !is_test && state.store.has_unfinished_runs(None).await? {
        return Err(ApiError::new(ErrorCode::WorkspaceBusy));
    }

    let body = Bytes::from_request(request, &state)
        .await
        .map_err(|_| ApiError::new(ErrorCode::PayloadTooLarge))?;
    let skill_write = kind == "skills"
        && ((method == Method::POST && segments.len() == 1)
            || (method == Method::PATCH && segments.len() == 2));
    let payload = if skill_write {
        Some(skills::write_payload(&state, &admin, body).await?)
    } else {
        (!body.is_empty()).then(|| body.to_vec())
    };

    let (status, _, mut reply) = workspace
        .extension_request(
            None,
            None,
            ADMIN_USER_ID,
            method.clone(),
            &relative,
            payload,
        )
        .await?;

    // Listings arrive as `{"skills": [...]}` / `{"servers": [...]}` envelopes; clients read the array.
    if method == Method::GET
        && segments.len() == 1
        && status.is_success()
        && let Ok(Value::Object(mut envelope)) = serde_json::from_slice::<Value>(&reply)
        && let Some(list) = envelope.remove(kind).or_else(|| envelope.remove("servers"))
        && let Ok(bytes) = serde_json::to_vec(&list)
    {
        reply = bytes;
    }

    Ok(extension_response(status, reply))
}

pub(super) fn extension_response(status: StatusCode, reply: Vec<u8>) -> Response {
    let mut response = Response::new(axum::body::Body::from(reply));
    *response.status_mut() = status;
    response
        .headers_mut()
        .insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
    response
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn components_reject_duplicate_or_empty_ids() {
        let ok = br#"{"skills":[{"id":"a","name":"A"},{"id":"b"}]}"#;
        assert_eq!(parse_components("skills", ok).map(|v| v.len()), Some(2));
        let duplicate = br#"{"skills":[{"id":"a"},{"id":"a"}]}"#;
        assert!(parse_components("skills", duplicate).is_none());
        let empty = br#"{"mcp":[{"id":""}]}"#;
        assert!(parse_components("mcp", empty).is_none());
        let servers = br#"{"servers":[{"id":"s1","name":"S"}]}"#;
        assert_eq!(parse_components("mcp", servers).map(|v| v.len()), Some(1));
    }

    #[test]
    fn plugin_ids_must_be_slugs_and_names_bounded() {
        assert!(is_plugin_slug("web-search_2"));
        assert!(is_plugin_slug("a"));
        assert!(!is_plugin_slug(""));
        assert!(!is_plugin_slug("Bad ID"));
        assert!(!is_plugin_slug("-leading"));
        assert!(!is_plugin_slug(&"a".repeat(65)));
        assert!(is_plugin_slug(&"a".repeat(64)));
        assert!(valid_plugin_name("Name"));
        assert!(!valid_plugin_name(""));
        assert!(!valid_plugin_name(&"n".repeat(101)));
    }

    #[test]
    fn bridge_path_segments_are_plain_slugs() {
        assert!(is_safe_segment("github-mcp"));
        assert!(is_safe_segment("skill_v1.2"));
        assert!(is_safe_segment("test"));
        assert!(!is_safe_segment(""));
        assert!(!is_safe_segment("."));
        assert!(!is_safe_segment(".."));
        assert!(!is_safe_segment("%2e%2e"));
        assert!(!is_safe_segment("a/b"));
        assert!(!is_safe_segment("a b"));
    }
}
