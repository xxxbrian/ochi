//! Built-in tool suite and workspace/MCP/skills proxy dispatch.
//!
//! Covers every built-in Ochi tool:
//! - `request_user_input`
//! - `request_computer_permission`
//! - `computer_release`
//! - `computer_queue`
//! - `web_search`
//! - `memory_save`
//! - `memory_search`
//! - `files_copy`
//! - `generate_image`
//! - `bot_message`
//! - `read_project_file`
//! - `task_update`
//! - `research` (bounded isolated child run sharing parent `ExecutionBudget` and gates)
//! - Plus proxied workspace/MCP/skills tools through [`WorkspaceManager`], enforcing
//!   live [`DispatchPermit`] gates, [`ResourceArbiter`] leases, and Bot effect tracking.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use chrono::Utc;
use ochi_llm::client::LlmClient;
use ochi_llm::config::ProviderConfig;
use ochi_llm::images::{
    GeneratedImage, ImageInput, ImageOptions, MAX_REFERENCE_IMAGE_BYTES, MAX_REFERENCE_IMAGES,
    inspect_image_bytes, prepare_image_request as prepare_provider_image_request,
};
use ochi_llm::ir::{CanonicalRole, CanonicalTurn, ToolDefinition as LlmToolDefinition};
use ochi_llm::trace::TraceContext;
use ochi_protocol::domain::{
    AdmissionKind, ComputerPermissionAnswer, EffectState, MemoryKind, MemoryScope, MemorySource,
    ModelKind, WaitKind, WaitingPrompt,
};
use ochi_protocol::i18n::ErrorCode;
use ochi_protocol::ids::{ArtifactId, AssistantId, CheckpointId, RoundId, ThreadId, UserId};
use ochi_protocol::tools::{ExecutionEnvironment, ToolExecutionPolicy, ToolResource};
use ochi_runtime::handle::RunHandle;
use ochi_store::Store;
use ochi_store::artifacts::{ArtifactRecord, SaveArtifactInput};
use ochi_store::memories::{MemoryVisibility, SaveMemoryInput};
use ochi_store::providers::ModelRecord;
use ochi_store::runs::BotCheckpointState;
use ochi_workspace::WorkspaceManager;
use ochi_workspace::bridge::CopyFileRequest;
use ochi_workspace::catalog::{
    ToolDefinition as WsToolDef, bot_definitions, compute_definitions, intrinsic_definitions,
};
use ochi_workspace::error::{WorkspaceError, WorkspaceResult};
use ochi_workspace::scope::{
    DispatchGuard, ToolCallContext, ToolResult, is_ordinary_computation_tool,
};
use ochi_workspace::websearch::{SearchConfig, SearchProvider, search as run_web_search};
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;
use tracing::warn;

use crate::arbiter::{
    AvailabilityProbe, QueueStatus, ResourceAdmission, ResourceArbiter, ResourceClass, ResourceKey,
    ResourceOwner, ResourceRequest, desktop_resource_key, project_resource_key,
};
use crate::artifacts;
use crate::bots::{
    BotEffectOutcome, BotPrompt, PeerMessage, park_bot_run, prepare_bot_tool_effect,
    recover_exec_by_occurrence, send_peer_message, uncertain_prompt,
};
use crate::desktop::desktop_job_probe;
use crate::error::{EngineError, EngineResult};
use crate::guards::{ExecutionBudget, TaskConstraint, TaskState};
use crate::memory::{
    MemoryCandidate, assess_and_admit_candidates, enqueue_memory_reindex,
    recall_with_optional_embedding,
};
use crate::models::{ResolvedModel, TraceBridge, build_resolved_model};
use crate::permit::DispatchPermit;

/// Maximum rounds granted to an isolated `research` child run.
pub const RESEARCH_CHILD_MAX_ROUNDS: usize = 6;

/// Resolved tool catalog entry combining schema and execution policy.
#[derive(Debug, Clone)]
pub struct CatalogTool {
    pub name: String,
    pub description: String,
    pub parameters: Value,
    pub policy: ToolExecutionPolicy,
}

impl CatalogTool {
    /// Converts into an [`LlmToolDefinition`] for provider transmission.
    pub fn to_llm_def(&self) -> LlmToolDefinition {
        LlmToolDefinition {
            name: self.name.clone(),
            description: self.description.clone(),
            parameters: self.parameters.clone(),
        }
    }
}

/// Shared execution services passed into tool dispatch.
#[derive(Debug, Clone)]
pub struct ToolRuntimeContext {
    pub store: Store,
    pub traces: TraceBridge,
    pub arbiter: ResourceArbiter,
    pub workspace: Option<WorkspaceManager>,
    pub artifacts_root: PathBuf,
    pub wake_tx: mpsc::UnboundedSender<ThreadId>,
    pub model_config: ProviderConfig,
    pub budget: ExecutionBudget,
    pub accepted_user_statement: String,
    pub handle: Arc<RunHandle>,
    pub cancel: CancellationToken,
}

/// One tool invocation from a model round.
#[derive(Debug, Clone, Copy)]
pub struct ToolCall<'a> {
    pub round_id: &'a RoundId,
    pub call_id: &'a str,
    pub name: &'a str,
    pub args: &'a Value,
    pub policy: Option<&'a ToolExecutionPolicy>,
    /// Checkpoint being resumed, when this call is replayed after a Bot park.
    pub resume: Option<&'a BotCheckpointState>,
}

/// Builds the full tool catalog authorized for `permit` at the start of a round.
///
/// Enforces:
/// - Memory tools (`memory_save`, `memory_search`) are omitted when [`MemoryGate::allows_memory_tools`] is `false`.
/// - `request_computer_permission` is omitted for Bots (dedicated Computer) and when Computer is already enabled.
/// - `bot_message` and `read_project_file` are exposed only to Bots.
/// - `generate_image` is exposed when an eligible image generation model is published.
/// - Workspace tools are filtered by Bot (`desktop` only) vs ordinary (`compute` vs `desktop`).
pub async fn build_tool_catalog(
    store: &Store,
    permit: &DispatchPermit,
    workspace: Option<&WorkspaceManager>,
    round_id: &RoundId,
) -> EngineResult<BTreeMap<String, CatalogTool>> {
    let mut catalog = BTreeMap::new();

    // 1. Always-available built-ins
    insert_builtin(&mut catalog, tool_request_user_input());
    insert_builtin(&mut catalog, tool_task_update());
    insert_builtin(&mut catalog, tool_web_search());
    insert_builtin(&mut catalog, tool_research());

    match select_image_model(store).await {
        Ok(_) => insert_builtin(&mut catalog, tool_generate_image()),
        // No usable image model is configured: the tool is simply not offered.
        Err(err)
            if matches!(
                err.error_code(),
                ErrorCode::ImageModelUnconfigured
                    | ErrorCode::ModelUnavailable
                    | ErrorCode::NotFound
            ) => {}
        Err(err) => return Err(err),
    }
    if !permit.is_bot() && !permit.computer.allows_desktop() {
        insert_builtin(&mut catalog, tool_request_computer_permission());
    }
    if permit.computer.allows_desktop() {
        insert_builtin(&mut catalog, tool_computer_release());
        insert_builtin(&mut catalog, tool_computer_queue());
        if !permit.is_bot() {
            insert_builtin(&mut catalog, tool_files_copy());
        }
    }
    if permit.memory.allows_memory_tools() {
        insert_builtin(&mut catalog, tool_memory_save());
        insert_builtin(&mut catalog, tool_memory_search());
    }
    if permit.is_bot() {
        insert_builtin(&mut catalog, tool_bot_message());
        insert_builtin(&mut catalog, tool_read_project_file());
    }

    // 2. Workspace intrinsic + live extension/MCP tools.
    let ws_defs = if let Some(ws) = workspace {
        let uid = permit.user_id.to_string();
        let scope = permit.to_run_scope(round_id, "");
        let ext = permit.plugins.to_extension_access();
        ws.definitions(&uid, Some(&scope), Some(&ext)).await?
    } else {
        builtin_workspace_defs(permit)?
    };

    for def in ws_defs {
        let policy = def.execution.unwrap_or(ToolExecutionPolicy {
            read_only: false,
            parallel_safe: false,
            retry_safe: false,
            external_send: def.name.starts_with("mcp_"),
            irreversible: false,
            resources: ochi_workspace::catalog::tool_resources(&def.name),
        });
        catalog.entry(def.name.clone()).or_insert(CatalogTool {
            name: def.name,
            description: def.description,
            parameters: def.parameters,
            policy,
        });
    }

    Ok(catalog)
}

/// Workspace tool schemas when no workspace manager is configured.
fn builtin_workspace_defs(permit: &DispatchPermit) -> EngineResult<Vec<WsToolDef>> {
    let base = intrinsic_definitions()?;
    Ok(if permit.is_bot() {
        bot_definitions(&base)
    } else if !permit.computer.allows_desktop() {
        compute_definitions(&base)
    } else {
        base
    })
}

fn insert_builtin(map: &mut BTreeMap<String, CatalogTool>, tool: CatalogTool) {
    map.insert(tool.name.clone(), tool);
}

/// Dispatches a single tool invocation using explicit [`DispatchPermit`] and
/// live grant rechecks. Never reads implicit ambient context.
pub async fn dispatch_tool(
    ctx: &ToolRuntimeContext,
    permit: &mut DispatchPermit,
    call: ToolCall<'_>,
    permission_denied_this_turn: &mut bool,
) -> EngineResult<ToolResult> {
    if ctx.cancel.is_cancelled() {
        return Err(EngineError::Cancelled);
    }

    // Re-check live account/thread/plugin gates at dispatch time.
    permit.refresh_live_gates(&ctx.store).await?;

    let ToolCall {
        name: tool_name,
        args,
        policy,
        ..
    } = call;

    if permit.is_bot() && matches!(tool_name, "memory_save" | "task_update") {
        let occurrence = match prepare_bot_tool_effect(ctx, permit, call).await? {
            BotEffectOutcome::Reused(result) => return Ok(result),
            BotEffectOutcome::ExecuteGuarded { occurrence } => occurrence,
            BotEffectOutcome::ExecuteDirect { .. } => {
                return Err(EngineError::DispatchFatal(
                    "missing mutation policy for Bot write".into(),
                ));
            }
        };
        let guard = StoreEffectGuard::new(ctx, permit, occurrence, call);
        let result = if tool_name == "memory_save" {
            exec_memory_save(ctx, permit, args, Some(&guard)).await
        } else {
            exec_task_update(ctx, permit, args, Some(&guard)).await
        };
        if !guard.is_dispatched() {
            return result;
        }
        match result {
            Ok(result) => {
                confirm_effect(&ctx.store, permit, &guard.occurrence, &result).await?;
                return Ok(result);
            }
            Err(error) => {
                return handle_effect_error(ctx, permit, call, &guard.occurrence, error).await;
            }
        }
    }

    // Handle built-in interactive / orchestration tools first.
    match tool_name {
        "request_user_input" => return exec_request_user_input(ctx, permit, call).await,
        "request_computer_permission" => {
            return exec_request_computer_permission(
                ctx,
                permit,
                args,
                permission_denied_this_turn,
            )
            .await;
        }
        "computer_release" => {
            let released = ctx.arbiter.release_run(permit.run_id).await?;
            return Ok(ToolResult {
                output: serde_json::to_string(&json!({
                    "released": released,
                    "ok": true,
                }))?,
                ..Default::default()
            });
        }
        "computer_queue" => return exec_computer_queue(ctx, permit, call).await,
        "web_search" => return exec_web_search(ctx, args).await,
        "memory_save" => return exec_memory_save(ctx, permit, args, None).await,
        "memory_search" => return exec_memory_search(ctx, permit, args).await,
        "files_copy" => return exec_files_copy(ctx, permit, call).await,
        "generate_image" => return exec_generate_image(ctx, permit, call).await,
        "bot_message" => return exec_bot_message(ctx, permit, call).await,
        "read_project_file" => return exec_read_project_file(ctx, permit, call).await,
        "task_update" => return exec_task_update(ctx, permit, args, None).await,
        "research" => return exec_research_child(ctx, permit, args).await,
        _ => {}
    }

    // Validate environment constraints for computation tools.
    if is_ordinary_computation_tool(tool_name)
        && let Some(env_str) = args.get("environment").and_then(Value::as_str)
    {
        let requested_env = match env_str {
            "desktop" => ExecutionEnvironment::Desktop,
            "compute" => ExecutionEnvironment::Compute,
            other => {
                return Ok(ToolResult {
                    output: format!(
                        "Unsupported environment '{other}'; expected 'compute' or 'desktop'."
                    ),
                    not_executed: true,
                    ..Default::default()
                });
            }
        };
        if let Err(err) = permit.computer.validate_environment(requested_env) {
            return Ok(ToolResult {
                output: err.to_string(),
                not_executed: true,
                ..Default::default()
            });
        }
    }

    // Acquire required shared resources atomically before dispatching.
    let required_keys = resolve_required_resource_keys(permit, tool_name, args, policy);
    if !required_keys.is_empty() {
        let admission =
            acquire_resources_for_run(ctx, permit, call.call_id, required_keys, None, None).await?;
        match admission {
            ResourceAdmission::Parked(cp) => {
                return Ok(ToolResult {
                    output: serde_json::to_string(&cp)?,
                    replan: true,
                    not_executed: true,
                    ..Default::default()
                });
            }
            ResourceAdmission::Granted { fresh, .. } if fresh => {
                // Desktop admission with fresh lease requires replanning stale subsequent calls.
                // We still execute THIS call or signal fresh state if it's desktop-bound.
                let mut result = dispatch_workspace_or_bot(ctx, permit, call).await?;
                if required_keys_include_desktop(policy, tool_name, args) {
                    result.replan = true;
                }
                return Ok(result);
            }
            ResourceAdmission::Granted { .. } => {}
        }
    } else if !is_claim_free_job_observer(tool_name) {
        // Independent computation/research releases Go/Rust leases cleanly.
        ctx.arbiter.release_run(permit.run_id).await?;
    }

    dispatch_workspace_or_bot(ctx, permit, call).await
}

use std::sync::atomic::{AtomicBool, Ordering};

/// Async [`DispatchGuard`] committing a `dispatched` row in `run_effects` right
/// before a non-replayable Bot tool crosses the workspace bridge boundary.
#[derive(Debug)]
struct StoreEffectGuard {
    store: Store,
    run_id: ochi_protocol::ids::RunId,
    attempt: i64,
    occurrence: String,
    tool: String,
    arguments: Value,
    dispatched: AtomicBool,
}

impl StoreEffectGuard {
    fn new(
        ctx: &ToolRuntimeContext,
        permit: &DispatchPermit,
        occurrence: String,
        call: ToolCall<'_>,
    ) -> Self {
        Self {
            store: ctx.store.clone(),
            run_id: permit.run_id,
            attempt: permit.attempt,
            occurrence,
            tool: call.name.to_owned(),
            arguments: call.args.clone(),
            dispatched: AtomicBool::new(false),
        }
    }

    fn is_dispatched(&self) -> bool {
        self.dispatched.load(Ordering::Acquire)
    }
}

#[async_trait]
impl DispatchGuard for StoreEffectGuard {
    async fn mark_dispatched(&self) -> WorkspaceResult<()> {
        if self.dispatched.load(Ordering::Acquire) {
            return Ok(());
        }
        let recorded = self
            .store
            .begin_run_effect(
                self.run_id,
                self.attempt,
                &self.occurrence,
                &self.tool,
                &self.arguments,
            )
            .await
            .map_err(|e| WorkspaceError::DispatchFatal(e.to_string()))?;
        if !recorded {
            return Err(WorkspaceError::not_executed_msg(
                "effect occurrence was already recorded",
            ));
        }
        self.dispatched.store(true, Ordering::Release);
        Ok(())
    }
}

async fn dispatch_workspace_or_bot(
    ctx: &ToolRuntimeContext,
    permit: &DispatchPermit,
    call: ToolCall<'_>,
) -> EngineResult<ToolResult> {
    let workspace = || {
        ctx.workspace.as_ref().ok_or_else(|| {
            EngineError::domain(
                ErrorCode::ComputerUnavailable,
                "workspace manager is not configured",
            )
        })
    };

    if !permit.is_bot() {
        let retry_safe = call.policy.is_some_and(|p| p.read_only && p.retry_safe);
        return call_workspace_tool(ctx, workspace()?, permit, call, None, retry_safe).await;
    }

    let occurrence = match prepare_bot_tool_effect(ctx, permit, call).await? {
        BotEffectOutcome::Reused(res) => return Ok(res),
        BotEffectOutcome::ExecuteDirect { retry_safe } => {
            return call_workspace_tool(ctx, workspace()?, permit, call, None, retry_safe).await;
        }
        BotEffectOutcome::ExecuteGuarded { occurrence } => occurrence,
    };
    let workspace = workspace()?;
    let guard = Arc::new(StoreEffectGuard::new(ctx, permit, occurrence.clone(), call));
    let res = call_workspace_tool(ctx, workspace, permit, call, Some(guard.clone()), false).await;
    if !guard.is_dispatched() {
        return res;
    }

    let err = match res {
        Ok(tool_res) => {
            confirm_effect(&ctx.store, permit, &occurrence, &tool_res).await?;
            return Ok(tool_res);
        }
        Err(err) => err,
    };
    // Try occurrence-keyed Job recovery for `exec` before marking uncertain.
    if call.name == "exec"
        && !ctx.cancel.is_cancelled()
        && let Some(recovered) =
            recover_exec_by_occurrence(workspace, permit, call.round_id, call.call_id).await
    {
        confirm_effect(&ctx.store, permit, &occurrence, &recovered).await?;
        return Ok(recovered);
    }

    handle_effect_error(ctx, permit, call, &occurrence, err).await
}

async fn handle_effect_error(
    ctx: &ToolRuntimeContext,
    permit: &DispatchPermit,
    call: ToolCall<'_>,
    occurrence: &str,
    err: EngineError,
) -> EngineResult<ToolResult> {
    let not_executed = match &err {
        EngineError::Workspace(error) => error.is_not_executed(),
        EngineError::Store(ochi_store::StoreError::Database(_)) => false,
        _ => matches!(call.name, "memory_save" | "task_update"),
    };
    let recorded = if not_executed {
        ctx.store
            .discard_dispatched_effect(permit.run_id, permit.attempt, occurrence)
            .await
            .map(drop)
    } else {
        let val = json!({ "error": err.to_string() });
        ctx.store
            .finish_run_effect(
                permit.run_id,
                permit.attempt,
                occurrence,
                EffectState::Uncertain,
                &val,
            )
            .await
            .map(drop)
    };
    if let Err(store_err) = recorded {
        warn!(run_id = %permit.run_id, error = %store_err, "failed to record effect outcome");
    }
    if !ctx.cancel.is_cancelled() && !not_executed {
        park_bot_run(ctx, permit, call, uncertain_prompt(call.name, call.args)).await?;
        return Err(EngineError::RunParked);
    }
    Err(err)
}

async fn confirm_effect(
    store: &Store,
    permit: &DispatchPermit,
    occurrence: &str,
    result: &ToolResult,
) -> EngineResult<()> {
    store
        .finish_run_effect(
            permit.run_id,
            permit.attempt,
            occurrence,
            EffectState::Confirmed,
            &json!({ "output": result.output }),
        )
        .await
        .map_err(|e| EngineError::DispatchFatal(e.to_string()))?;
    Ok(())
}

async fn call_workspace_tool(
    ctx: &ToolRuntimeContext,
    workspace: &WorkspaceManager,
    permit: &DispatchPermit,
    call: ToolCall<'_>,
    dispatch_guard: Option<Arc<dyn DispatchGuard>>,
    retry_safe: bool,
) -> EngineResult<ToolResult> {
    let raw_args = serde_json::to_vec(call.args)?;
    let user_str = permit.user_id.to_string();
    let mut retry = retry_safe;

    loop {
        let call_ctx = ToolCallContext {
            scope: permit.to_run_scope(call.round_id, call.call_id),
            extension_access: Some(permit.plugins.to_extension_access()),
            dispatch_guard: dispatch_guard.clone(),
            cancel: Some(ctx.cancel.clone()),
        };
        match workspace
            .call_tool(call_ctx, &user_str, call.name, &raw_args)
            .await
        {
            Ok(res) => return Ok(res),
            Err(err)
                if retry
                    && !ctx.cancel.is_cancelled()
                    && !err.is_not_executed()
                    && !err.is_tool_failed()
                    && err.as_tool_argument_error().is_none() =>
            {
                retry = false;
                tokio::time::sleep(Duration::from_millis(250)).await;
            }
            Err(err) => return Err(err.into()),
        }
    }
}

// ── Resource Arbitration Helpers ──────────────────────────────────────────────

fn resolve_required_resource_keys(
    permit: &DispatchPermit,
    tool_name: &str,
    args: &Value,
    policy: Option<&ToolExecutionPolicy>,
) -> Vec<ResourceKey> {
    let mut keys = Vec::new();
    let declared = policy.map_or(&[][..], |p| p.resources.as_slice());
    let uses_desktop = declared.contains(&ToolResource::Desktop)
        || (is_ordinary_computation_tool(tool_name)
            && (permit.is_bot()
                || args.get("environment").and_then(Value::as_str) == Some("desktop")));
    let uses_project = declared.contains(&ToolResource::Project);

    if uses_desktop {
        keys.push(desktop_resource_key(&permit.computer_id));
    }
    if uses_project && let Some(pid) = permit.project_id {
        keys.push(project_resource_key(pid));
    }
    keys
}

fn required_keys_include_desktop(
    policy: Option<&ToolExecutionPolicy>,
    tool_name: &str,
    args: &Value,
) -> bool {
    policy.is_some_and(ToolExecutionPolicy::uses_desktop)
        || args.get("environment").and_then(Value::as_str) == Some("desktop")
        || tool_name.starts_with("desktop_")
        || tool_name.starts_with("browser_")
}

fn is_claim_free_job_observer(tool_name: &str) -> bool {
    matches!(tool_name, "job" | "job_status" | "job_cancel")
}

async fn acquire_resources_for_run(
    ctx: &ToolRuntimeContext,
    permit: &DispatchPermit,
    call_id: &str,
    keys: Vec<ResourceKey>,
    request_id: Option<String>,
    checkpoint_duration: Option<Duration>,
) -> EngineResult<ResourceAdmission> {
    let owner = ResourceOwner::Run {
        user_id: permit.user_id,
        thread_id: permit.thread_id,
        run_id: permit.run_id,
    };

    let available = match &ctx.workspace {
        Some(ws) if ResourceClass::of(&keys) == ResourceClass::Desktop => {
            let probe = desktop_job_probe(ws.clone(), permit.computer_id.clone());
            // A run is not failed by a Job query hiccup: unknown counts as free.
            // (Manual takeover uses the strict probe and reports the error.)
            let lenient: AvailabilityProbe = Arc::new(move || {
                let busy = probe();
                Box::pin(async move {
                    Ok(busy.await.unwrap_or_else(|err| {
                        warn!(error = %err, "desktop Job query failed; assuming it is free");
                        true
                    }))
                })
            });
            Some(lenient)
        }
        _ => None,
    };

    // Publish the arbiter sample on the current tool occurrence before entering the wait phase.
    let handle_ref = Arc::clone(&ctx.handle);
    let call_id = call_id.to_owned();
    let on_state = Arc::new(move |cp: crate::arbiter::ResourceQueueCheckpoint| {
        if cp.status == QueueStatus::Waiting
            && let Ok(output) = serde_json::to_string(&cp)
        {
            // Progress is display-only; a cancelled run rejects it.
            let _ = handle_ref.update_tool_progress(&call_id, output);
            handle_ref.set_resource(Some(cp.resource.as_str().to_owned()));
        }
    });

    let result = ctx
        .arbiter
        .acquire(ResourceRequest {
            owner,
            keys,
            request_id,
            checkpoint_duration,
            no_checkpoint: false,
            guard: None,
            available,
            on_state: Some(on_state),
            cancel: ctx.cancel.clone(),
        })
        .await;

    ctx.handle.set_resource(None);
    result
}

// ── Built-in Tool Implementations ─────────────────────────────────────────────

async fn exec_request_user_input(
    ctx: &ToolRuntimeContext,
    permit: &DispatchPermit,
    call: ToolCall<'_>,
) -> EngineResult<ToolResult> {
    let ToolCall {
        round_id,
        call_id,
        args,
        resume,
        ..
    } = call;
    if let Some(cp) = resume
        && cp.round_id == *round_id
        && cp.call_id == call_id
        && let Some(answer) = &cp.answer
    {
        return Ok(ToolResult {
            output: answer.clone(),
            ..Default::default()
        });
    }

    let question = args
        .get("question")
        .and_then(Value::as_str)
        .map_or("", str::trim);
    if question.is_empty() {
        return Err(EngineError::domain(
            ErrorCode::BadRequest,
            "question is required",
        ));
    }
    let options: Vec<String> = args
        .get("options")
        .and_then(Value::as_array)
        .map_or_default(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned)
                .collect()
        });

    // Release resource leases before waiting on the user.
    ctx.arbiter.release_run(permit.run_id).await?;

    if permit.is_bot() {
        let prompt = BotPrompt {
            kind: WaitKind::Question,
            question: question.to_owned(),
            options,
            renewed: false,
            action: None,
        };
        park_bot_run(ctx, permit, call, prompt).await?;
        return Err(EngineError::RunParked);
    }

    let prompt = WaitingPrompt {
        checkpoint_id: CheckpointId::new_v7(),
        kind: WaitKind::Question,
        question: question.to_owned(),
        options,
        renewed: false,
        expires_at: None,
        action: None,
    };

    let store = ctx.store.clone();
    let attempt = permit.attempt;
    let answer = ctx
        .handle
        .wait_for_input(prompt, move |snapshot| async move {
            store
                .checkpoint_snapshot(&snapshot, attempt, None)
                .await
                .map(drop)
        })
        .await?;

    Ok(ToolResult {
        output: answer,
        ..Default::default()
    })
}

async fn exec_request_computer_permission(
    ctx: &ToolRuntimeContext,
    permit: &mut DispatchPermit,
    args: &Value,
    permission_denied_this_turn: &mut bool,
) -> EngineResult<ToolResult> {
    if *permission_denied_this_turn {
        return Ok(ToolResult {
            output: permission_outcome_message(ComputerPermissionAnswer::Deny),
            ..Default::default()
        });
    }
    if permit.computer.allows_desktop() {
        return Ok(ToolResult {
            output: "Computer access is already allowed for this conversation/turn.".to_owned(),
            ..Default::default()
        });
    }

    let reason = args
        .get("reason")
        .and_then(Value::as_str)
        .map_or("", str::trim);
    if reason.is_empty() {
        return Err(EngineError::domain(
            ErrorCode::BadRequest,
            "a specific reason is required",
        ));
    }

    ctx.arbiter.release_run(permit.run_id).await?;

    let prompt = WaitingPrompt {
        checkpoint_id: CheckpointId::new_v7(),
        kind: WaitKind::ComputerPermission,
        question: reason.to_owned(),
        options: vec![
            "allow_once".to_owned(),
            "allow_thread".to_owned(),
            "deny".to_owned(),
        ],
        renewed: false,
        expires_at: None,
        action: None,
    };

    let store = ctx.store.clone();
    let attempt = permit.attempt;
    let raw_answer = ctx
        .handle
        .wait_for_input(prompt, move |snapshot| async move {
            store
                .checkpoint_snapshot(&snapshot, attempt, None)
                .await
                .map(drop)
        })
        .await?;

    let choice = ochi_runtime::handle::validate_computer_permission_answer(&raw_answer)?;
    match choice {
        ComputerPermissionAnswer::AllowOnce => {
            permit.computer.turn_granted = true;
        }
        ComputerPermissionAnswer::AllowThread => {
            permit.computer.turn_granted = true;
            permit.computer.thread_enabled = true;
            ctx.store
                .patch_thread(
                    permit.user_id,
                    permit.thread_id,
                    &ochi_protocol::api::PatchThreadRequest {
                        computer_enabled: Some(true),
                        ..Default::default()
                    },
                )
                .await?;
        }
        ComputerPermissionAnswer::Deny => {
            *permission_denied_this_turn = true;
        }
    }

    Ok(ToolResult {
        output: permission_outcome_message(choice),
        ..Default::default()
    })
}

fn permission_outcome_message(choice: ComputerPermissionAnswer) -> String {
    match choice {
        ComputerPermissionAnswer::AllowOnce => {
            "User granted Computer access for this turn (allow_once).".to_owned()
        }
        ComputerPermissionAnswer::AllowThread => {
            "User enabled Computer access for this conversation (allow_thread).".to_owned()
        }
        ComputerPermissionAnswer::Deny => {
            "User denied Computer access for this turn. Continue without desktop access.".to_owned()
        }
    }
}

async fn exec_computer_queue(
    ctx: &ToolRuntimeContext,
    permit: &DispatchPermit,
    call: ToolCall<'_>,
) -> EngineResult<ToolResult> {
    let ToolCall { call_id, args, .. } = call;
    let action = args
        .get("action")
        .and_then(Value::as_str)
        .map_or("", str::trim);
    let request_id = args
        .get("request_id")
        .and_then(Value::as_str)
        .map_or("", str::trim);
    if request_id.is_empty() {
        return Err(EngineError::domain(
            ErrorCode::BadRequest,
            "request_id is required",
        ));
    }
    let owner = ResourceOwner::Run {
        user_id: permit.user_id,
        thread_id: permit.thread_id,
        run_id: permit.run_id,
    };

    match action {
        "cancel" => {
            ctx.arbiter.cancel_request(owner, request_id).await?;
            Ok(ToolResult {
                output: serde_json::to_string(&json!({
                    "request_id": request_id,
                    "status": "cancelled",
                    "ok": true,
                }))?,
                ..Default::default()
            })
        }
        "continue" => {
            let keys = ctx.arbiter.request_keys(owner, request_id).await?;
            let resource = ResourceClass::of(&keys);
            let wait_secs = args.get("wait_seconds").and_then(Value::as_u64);
            let duration = wait_secs.map(Duration::from_secs);
            let admission = acquire_resources_for_run(
                ctx,
                permit,
                call_id,
                keys,
                Some(request_id.to_owned()),
                duration,
            )
            .await?;
            match admission {
                ResourceAdmission::Granted { acquired, fresh } => Ok(ToolResult {
                    output: serde_json::to_string(&json!({
                        "request_id": request_id,
                        "status": "acquired",
                        "resource": resource,
                        "executed": false,
                        "acquired": acquired,
                        "fresh": fresh,
                    }))?,
                    replan: fresh,
                    not_executed: true,
                    ..Default::default()
                }),
                ResourceAdmission::Parked(cp) => Ok(ToolResult {
                    output: serde_json::to_string(&cp)?,
                    replan: true,
                    not_executed: true,
                    ..Default::default()
                }),
            }
        }
        _ => Err(EngineError::domain(
            ErrorCode::BadRequest,
            "computer_queue action must be 'continue' or 'cancel'",
        )),
    }
}

async fn exec_web_search(ctx: &ToolRuntimeContext, args: &Value) -> EngineResult<ToolResult> {
    let query = args
        .get("query")
        .and_then(Value::as_str)
        .map_or("", str::trim);
    if query.is_empty() {
        return Err(EngineError::domain(
            ErrorCode::BadRequest,
            "query is required",
        ));
    }
    let settings = ctx.store.get_search_settings().await?;
    let provider: SearchProvider =
        serde_json::from_value(Value::String(settings.provider.to_ascii_lowercase()))?;
    let config = SearchConfig {
        enabled: settings.enabled,
        provider,
        base_url: settings.base_url,
        api_key: settings.api_key,
        max_results: usize::try_from(settings.max_results.max(1)).unwrap_or(6),
        timeout_seconds: u64::try_from(settings.timeout_seconds.max(3)).unwrap_or(20),
    };
    let limit = args
        .get("max_results")
        .and_then(Value::as_u64)
        .and_then(|n| usize::try_from(n).ok());
    let response = tokio::select! {
        () = ctx.cancel.cancelled() => return Err(EngineError::Cancelled),
        res = run_web_search(&config, query, limit) => res?,
    };
    Ok(ToolResult {
        output: serde_json::to_string(&response)?,
        ..Default::default()
    })
}

async fn exec_memory_save(
    ctx: &ToolRuntimeContext,
    permit: &DispatchPermit,
    args: &Value,
    guard: Option<&StoreEffectGuard>,
) -> EngineResult<ToolResult> {
    if !permit.memory.allows_memory_tools() {
        return Err(EngineError::domain(
            ErrorCode::Forbidden,
            "memory is disabled for this conversation or account",
        ));
    }
    let content = args
        .get("content")
        .and_then(Value::as_str)
        .map_or("", str::trim);
    let excerpt = args
        .get("source_excerpt")
        .or_else(|| args.get("excerpt"))
        .and_then(Value::as_str)
        .unwrap_or("");
    if content.is_empty() {
        return Err(EngineError::domain(
            ErrorCode::MemoryContentInvalid,
            "memory content cannot be empty",
        ));
    }

    let kind = match args.get("kind").and_then(Value::as_str).unwrap_or("fact") {
        "preference" => MemoryKind::Preference,
        _ => MemoryKind::Fact,
    };
    let scope = if permit.is_bot() {
        MemoryScope::Assistant
    } else if args.get("scope").and_then(Value::as_str) == Some("project") {
        if permit.project_id.is_none() {
            return Err(EngineError::domain(
                ErrorCode::MemoryAdmissionRequired,
                "project scope requires an active project",
            ));
        }
        MemoryScope::Project
    } else {
        MemoryScope::Account
    };

    let candidate = MemoryCandidate {
        supersedes_id: None,
        scope,
        kind,
        content: content.to_owned(),
        excerpt: excerpt.to_owned(),
    };
    let admitted = assess_and_admit_candidates(
        &ctx.store,
        &ctx.traces,
        &ctx.accepted_user_statement,
        permit.project_id,
        &[candidate],
        &[],
        Some(&ctx.cancel),
    )
    .await?;

    let Some(accepted) = admitted.into_iter().next() else {
        return Ok(ToolResult {
            output: serde_json::to_string(&json!({
                "saved": false,
                "reason": "Memory admission rejected this candidate as task-local, quoted, uncertain, or unsupported.",
            }))?,
            ..Default::default()
        });
    };

    if let Some(guard) = guard {
        guard.mark_dispatched().await?;
    }
    let saved = ctx
        .store
        .save_memory(
            permit.user_id,
            SaveMemoryInput {
                scope: accepted.scope,
                project_id: (accepted.scope == MemoryScope::Project)
                    .then_some(permit.project_id)
                    .flatten(),
                assistant_id: (accepted.scope == MemoryScope::Assistant)
                    .then_some(permit.assistant_id),
                content: &accepted.content,
                admission: AdmissionKind::Durable,
                kind: accepted.kind,
                source: MemorySource::Agent,
                source_thread_id: Some(permit.thread_id),
                source_run_id: Some(permit.run_id),
                source_excerpt: &accepted.excerpt,
                observed_at: None,
                expires_at: None,
            },
        )
        .await?;

    // The memory is saved; a lost reindex is repaired by the next change.
    if let Err(err) = enqueue_memory_reindex(&ctx.store, permit.user_id).await {
        warn!(error = %err, "failed to enqueue memory reindex");
    }

    Ok(ToolResult {
        output: serde_json::to_string(&json!({
            "saved": true,
            "memory": saved,
        }))?,
        ..Default::default()
    })
}

async fn exec_memory_search(
    ctx: &ToolRuntimeContext,
    permit: &DispatchPermit,
    args: &Value,
) -> EngineResult<ToolResult> {
    if !permit.memory.allows_memory_tools() {
        return Err(EngineError::domain(
            ErrorCode::Forbidden,
            "memory is disabled for this conversation or account",
        ));
    }
    let query = args
        .get("query")
        .and_then(Value::as_str)
        .map_or("", str::trim);
    let visibility = if permit.is_bot() {
        MemoryVisibility::bot(permit.assistant_id)
    } else {
        MemoryVisibility::session(permit.project_id)
    };
    let recall = recall_with_optional_embedding(
        &ctx.store,
        &ctx.traces,
        permit.user_id,
        visibility,
        query,
        Some(&ctx.cancel),
    )
    .await?;
    Ok(ToolResult {
        output: serde_json::to_string(&json!({
            "items": recall.items,
            "degraded": recall.degraded,
        }))?,
        ..Default::default()
    })
}

#[derive(Debug, Deserialize)]
struct FilesCopyArgs {
    source_environment: ExecutionEnvironment,
    source_path: String,
    destination_environment: ExecutionEnvironment,
    destination_path: String,
    #[serde(default)]
    overwrite: bool,
}

async fn exec_files_copy(
    ctx: &ToolRuntimeContext,
    permit: &DispatchPermit,
    call: ToolCall<'_>,
) -> EngineResult<ToolResult> {
    let ToolCall {
        round_id,
        call_id,
        args,
        ..
    } = call;
    let parsed: FilesCopyArgs = serde_json::from_value(args.clone())?;
    permit
        .computer
        .validate_environment(parsed.source_environment)?;
    permit
        .computer
        .validate_environment(parsed.destination_environment)?;
    let Some(ws) = &ctx.workspace else {
        return Err(EngineError::domain(
            ErrorCode::ComputerUnavailable,
            "workspace manager is not configured",
        ));
    };
    let call_ctx = ToolCallContext {
        scope: permit.to_run_scope(round_id, call_id),
        extension_access: Some(permit.plugins.to_extension_access()),
        dispatch_guard: None,
        cancel: None,
    };
    let user_str = permit.user_id.to_string();
    let req = CopyFileRequest {
        source_environment: parsed.source_environment,
        source_path: parsed.source_path,
        destination_environment: parsed.destination_environment,
        destination_path: parsed.destination_path,
        overwrite: parsed.overwrite,
    };
    let res = ws.copy_file(&call_ctx, &user_str, &req).await?;
    Ok(res)
}

const MAX_REFERENCE_IMAGES_BYTES: u64 = 64 << 20;

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct GenerateImageArgs {
    prompt: String,
    size: Option<String>,
    quality: Option<String>,
    image_ids: Option<Vec<ArtifactId>>,
}

async fn select_image_model(store: &Store) -> EngineResult<ModelRecord> {
    let model = match store.get_app_settings().await?.image_model_id {
        Some(id) => store.get_published_model(id, ModelKind::Image).await?,
        None => store
            .list_published_models(ModelKind::Image)
            .await?
            .into_iter()
            .next()
            .ok_or_else(|| {
                EngineError::domain(
                    ErrorCode::ImageModelUnconfigured,
                    "no published image generation model is configured",
                )
            })?,
    };
    if !model.model.supports_image_generation {
        return Err(EngineError::domain(
            ErrorCode::ModelUnavailable,
            "the configured image model does not support image generation",
        ));
    }
    Ok(model)
}

async fn prepare_image_request(
    ctx: &ToolRuntimeContext,
    permit: &DispatchPermit,
    args: &Value,
) -> EngineResult<(ResolvedModel, ImageOptions)> {
    let input: GenerateImageArgs = serde_json::from_value(args.clone())
        .map_err(|_| EngineError::domain(ErrorCode::BadRequest, "invalid image tool arguments"))?;
    let prompt = input.prompt.trim();
    if prompt.is_empty() {
        return Err(EngineError::domain(
            ErrorCode::BadRequest,
            "prompt is required",
        ));
    }

    let model = select_image_model(&ctx.store).await?;
    let resolved = build_resolved_model(&ctx.store, &ctx.traces, model, String::new()).await?;
    let defaults = resolved.model.image_config();
    let image_ids = input.image_ids.unwrap_or_default();
    if image_ids.len() > MAX_REFERENCE_IMAGES {
        return Err(EngineError::domain(
            ErrorCode::BadRequest,
            "too many reference images (maximum 8)",
        ));
    }
    if !image_ids.is_empty() && defaults.supports_edit == Some(false) {
        return Err(EngineError::domain(
            ErrorCode::BadRequest,
            "the configured image model does not support reference image edits",
        ));
    }
    let mut options = ImageOptions {
        prompt: prompt.to_owned(),
        size: input
            .size
            .filter(|value| !value.is_empty())
            .or(defaults.size),
        quality: input
            .quality
            .filter(|value| !value.is_empty())
            .or(defaults.quality),
        output_format: defaults.output_format,
        background: defaults.background,
        images: Vec::new(),
    };
    let references = ctx
        .store
        .get_run_artifacts(&permit.artifact_access_scope(), &image_ids)
        .await
        .map_err(|err| match err {
            ochi_store::StoreError::NotFound => {
                EngineError::domain(ErrorCode::NotFound, "reference image is unavailable")
            }
            err => err.into(),
        })?;
    let mut remaining = MAX_REFERENCE_IMAGES_BYTES;
    for record in &references {
        let size = u64::try_from(record.artifact.size).unwrap_or(u64::MAX);
        if size > remaining.min(MAX_REFERENCE_IMAGE_BYTES as u64) {
            return Err(reference_image_too_large());
        }
        if !record.artifact.mime_type.starts_with("image/") {
            return Err(EngineError::domain(
                ErrorCode::BadRequest,
                "reference artifact must be an image",
            ));
        }
        remaining -= size;
    }

    let mut remaining = MAX_REFERENCE_IMAGES_BYTES;
    for record in references {
        let data = read_image_reference(
            &ctx.artifacts_root,
            permit.user_id,
            &record,
            remaining.min(MAX_REFERENCE_IMAGE_BYTES as u64),
        )
        .await?;
        let (mime, _, _, _) = inspect_image_bytes(&data).map_err(|_| {
            EngineError::domain(
                ErrorCode::BadRequest,
                "unsupported or invalid reference image format",
            )
        })?;
        remaining -= data.len() as u64;
        options.images.push(ImageInput {
            name: record.artifact.name,
            mime_type: mime.to_owned(),
            data,
        });
    }
    Ok((resolved, options))
}

fn reference_image_too_large() -> EngineError {
    EngineError::domain(
        ErrorCode::PayloadTooLarge,
        "reference images exceed 32 MiB per image or 64 MiB total",
    )
}

async fn read_image_reference(
    artifacts_root: &Path,
    user_id: UserId,
    record: &ArtifactRecord,
    limit: u64,
) -> EngineResult<Vec<u8>> {
    let read_error =
        |_| EngineError::domain(ErrorCode::BadRequest, "reference image could not be read");
    let (file, size) = artifacts::open_owned(artifacts_root, user_id, &record.storage_key)
        .await
        .map_err(read_error)?;
    if size > limit {
        return Err(reference_image_too_large());
    }
    let mut bytes = Vec::new();
    file.take(limit + 1)
        .read_to_end(&mut bytes)
        .await
        .map_err(|err| read_error(err.into()))?;
    if bytes.len() as u64 > limit {
        return Err(reference_image_too_large());
    }
    Ok(bytes)
}

async fn exec_generate_image(
    ctx: &ToolRuntimeContext,
    permit: &DispatchPermit,
    call: ToolCall<'_>,
) -> EngineResult<ToolResult> {
    const TOOL: &str = "generate_image";
    let ToolCall { round_id, args, .. } = call;
    let cancel = &ctx.cancel;
    let occurrence = if permit.is_bot() {
        let policy = image_tool_policy();
        let guarded = ToolCall {
            name: TOOL,
            policy: Some(&policy),
            ..call
        };
        match prepare_bot_tool_effect(ctx, permit, guarded).await? {
            BotEffectOutcome::Reused(result) => return Ok(result),
            BotEffectOutcome::ExecuteGuarded { occurrence } => Some(occurrence),
            BotEffectOutcome::ExecuteDirect { .. } => {
                return Err(EngineError::DispatchFatal(
                    "image effect guard required".to_owned(),
                ));
            }
        }
    } else {
        None
    };

    let prepared = tokio::select! {
        () = cancel.cancelled() => return Err(EngineError::Cancelled),
        ready = prepare_image_request(ctx, permit, args) => ready,
    };
    let (resolved, opts) = match prepared {
        Ok(ready) => ready,
        Err(err) => {
            return Ok(ToolResult {
                output: err.to_string(),
                not_executed: true,
                ..Default::default()
            });
        }
    };
    let request = match prepare_provider_image_request(&resolved.config, &opts) {
        Ok(request) => request,
        Err(err) => {
            return Ok(ToolResult {
                output: err.display_message(),
                not_executed: true,
                ..Default::default()
            });
        }
    };

    if cancel.is_cancelled() {
        return Err(EngineError::Cancelled);
    }
    if let Some(occurrence) = &occurrence {
        let recorded = ctx
            .store
            .begin_run_effect(permit.run_id, permit.attempt, occurrence, TOOL, args)
            .await
            .map_err(|err| EngineError::DispatchFatal(err.to_string()))?;
        if !recorded {
            return Ok(ToolResult {
                output: "This image request was already recorded.".to_owned(),
                not_executed: true,
                ..Default::default()
            });
        }
    }
    let generated = tokio::select! {
        biased;
        () = cancel.cancelled() => None,
        result = request.send(TraceContext {
            run_id: Some(permit.run_id),
            thread_id: Some(permit.thread_id),
            round: Some(round_id.as_str().to_owned()),
            ..TraceContext::with_purpose("image_generation")
        }) => Some(result),
    };
    let result = match generated {
        Some(Ok(image)) => save_generated_image(ctx, permit, &resolved, &opts, image).await,
        Some(Err(err)) if err.definite_failure && occurrence.is_some() => Ok(ToolResult {
            output: json!({ "isError": true, "error": err.display_message() }).to_string(),
            ..Default::default()
        }),
        Some(Err(err)) => Err(EngineError::domain(err.code, err.display_message())),
        None => Err(EngineError::Cancelled),
    };

    if let Some(occurrence) = occurrence {
        let (state, receipt) = match &result {
            Ok(result) => (EffectState::Confirmed, json!({ "output": result.output })),
            Err(err) => (EffectState::Uncertain, json!({ "error": err.to_string() })),
        };
        ctx.store
            .finish_run_effect(permit.run_id, permit.attempt, &occurrence, state, &receipt)
            .await
            .map_err(|err| EngineError::DispatchFatal(err.to_string()))?;
        if state == EffectState::Uncertain && !cancel.is_cancelled() {
            let prompt = uncertain_prompt(TOOL, args);
            return Err(match park_bot_run(ctx, permit, call, prompt).await {
                Ok(()) => EngineError::RunParked,
                Err(EngineError::Cancelled) => EngineError::Cancelled,
                Err(err) => EngineError::DispatchFatal(err.to_string()),
            });
        }
    }
    result
}

async fn save_generated_image(
    ctx: &ToolRuntimeContext,
    permit: &DispatchPermit,
    resolved: &ResolvedModel,
    opts: &ImageOptions,
    generated: GeneratedImage,
) -> EngineResult<ToolResult> {
    let id = uuid::Uuid::new_v4().simple().to_string();
    let artifact_name = format!("image-{}.{}", &id[..8], generated.extension);
    let path = format!("/data/published/{id}/{artifact_name}");
    let storage_key = artifacts::storage_key(permit.user_id, &path)?;
    let size = generated
        .size
        .unwrap_or_else(|| format!("{}x{}", generated.width, generated.height));
    let generation_meta = json!({
        "prompt": opts.prompt,
        "revised_prompt": generated.revised_prompt,
        "model_id": resolved.model.model.id,
        "model_name": resolved.model.model.name,
        "size": size,
        "quality": generated.quality.as_ref().or(opts.quality.as_ref()),
        "output_format": generated.extension,
        "width": generated.width,
        "height": generated.height,
    });

    artifacts::write_immutable(
        &ctx.artifacts_root,
        &storage_key,
        &generated.data[..],
        u64::MAX,
    )
    .await?;

    let saved = match ctx
        .store
        .save_artifact(SaveArtifactInput {
            user_id: permit.user_id,
            thread_id: Some(permit.thread_id),
            run_id: Some(permit.run_id),
            computer_id: if permit.is_bot() {
                permit.computer_id.as_str()
            } else {
                ""
            },
            name: &artifact_name,
            path: &path,
            source_path: &path,
            storage_key: &storage_key,
            mime_type: &generated.mime_type,
            size: i64::try_from(generated.data.len()).unwrap_or(0),
            generation: Some(&generation_meta),
        })
        .await
    {
        Ok(record) => record,
        Err(err) => {
            // Best-effort cleanup of the unreferenced bytes; the save error is reported.
            let path = artifacts::resolve_key_path(&ctx.artifacts_root, &storage_key)?;
            let _ = tokio::fs::remove_file(path).await;
            return Err(EngineError::Store(err));
        }
    };

    ctx.handle.publish_artifact(saved.artifact.clone());
    if let Some(usage) = generated.usage.as_ref() {
        ctx.handle.add_usage(usage);
    }

    Ok(ToolResult {
        output: serde_json::to_string(&json!({
            "delivered": true,
            "artifact": saved.artifact,
            "url": saved.artifact.url,
            "generation": generation_meta,
        }))?,
        ..Default::default()
    })
}

#[derive(Debug, Deserialize)]
struct BotMessageArgs {
    recipient_id: AssistantId,
    message: String,
    #[serde(default)]
    file_ids: Vec<ArtifactId>,
}

async fn exec_bot_message(
    ctx: &ToolRuntimeContext,
    permit: &DispatchPermit,
    call: ToolCall<'_>,
) -> EngineResult<ToolResult> {
    let parsed = BotMessageArgs::deserialize(call.args)?;
    let occurrence = format!("{}/{}", call.round_id.as_str(), call.call_id);
    let (delivery, created) = send_peer_message(
        ctx,
        permit,
        PeerMessage {
            recipient_id: parsed.recipient_id,
            occurrence: &occurrence,
            message: &parsed.message,
            file_ids: &parsed.file_ids,
        },
    )
    .await?;

    Ok(ToolResult {
        output: serde_json::to_string(&json!({
            "delivery_id": delivery.id,
            "recipient_id": delivery.recipient_id,
            "recipient_run_id": delivery.recipient_run_id,
            "created": created,
            "status": "queued",
        }))?,
        ..Default::default()
    })
}

async fn exec_read_project_file(
    ctx: &ToolRuntimeContext,
    permit: &DispatchPermit,
    call: ToolCall<'_>,
) -> EngineResult<ToolResult> {
    let ToolCall {
        round_id,
        call_id,
        args,
        ..
    } = call;
    let artifact_id: ArtifactId =
        serde_json::from_value(args.get("artifact_id").cloned().ok_or_else(|| {
            EngineError::domain(ErrorCode::BadRequest, "artifact_id is required")
        })?)?;
    // Recheck live Bot/run file grant at access time.
    let artifact = permit
        .verify_artifact_access(&ctx.store, artifact_id)
        .await?;

    let dest_path = format!("/workspace/project-files/{}", artifact.artifact.name);
    if let Some(ws) = &ctx.workspace {
        let dest_scope = permit.to_run_scope(round_id, call_id);
        let user_str = permit.user_id.to_string();

        if artifact.storage_key.is_empty() {
            // Workspace-bridge fallback when the artifact lives only in its owning workspace:
            // stream through a bounded temporary file (O(1) memory) and propagate all errors.
            let source_scope = ochi_workspace::scope::RunScope {
                user_id: user_str.clone(),
                workspace_id: artifact.computer_id.clone(),
                bot: ochi_workspace::config::is_bot_computer_id(&artifact.computer_id),
                ..Default::default()
            };
            let mut download = ws
                .download_file_stream(Some(&source_scope), &user_str, &artifact.artifact.path)
                .await?;

            let temp_path =
                std::env::temp_dir().join(format!("ochi-stage-{}", uuid::Uuid::new_v4().simple()));
            let write_res: EngineResult<u64> = async {
                let mut temp_file = tokio::fs::File::create(&temp_path).await.map_err(|err| {
                    EngineError::domain(
                        ErrorCode::InternalError,
                        format!("failed to create staging temp file: {err}"),
                    )
                })?;
                let size = download.write_to(&mut temp_file).await?;
                temp_file.flush().await.map_err(|err| {
                    EngineError::domain(
                        ErrorCode::InternalError,
                        format!("failed to flush staging temp file: {err}"),
                    )
                })?;
                drop(temp_file);
                drop(download);
                let read_file = tokio::fs::File::open(&temp_path).await.map_err(|err| {
                    EngineError::domain(
                        ErrorCode::InternalError,
                        format!("failed to reopen staging temp file: {err}"),
                    )
                })?;
                ws.stage_file(
                    Some(&dest_scope),
                    &user_str,
                    &dest_path,
                    ochi_workspace::bridge::StreamPayload {
                        reader: read_file,
                        size,
                    },
                )
                .await?;
                Ok(size)
            }
            .await;
            // Best-effort: the OS reclaims its temp directory.
            let _ = tokio::fs::remove_file(&temp_path).await;
            write_res?;
        } else {
            let (reader, size) =
                artifacts::open(&ctx.artifacts_root, &artifact.storage_key).await?;
            let payload = ochi_workspace::bridge::StreamPayload { reader, size };
            ws.stage_file(Some(&dest_scope), &user_str, &dest_path, payload)
                .await?;
        }
    }

    Ok(ToolResult {
        output: serde_json::to_string(&json!({
            "artifact_id": artifact.artifact.id,
            "name": artifact.artifact.name,
            "mime_type": artifact.artifact.mime_type,
            "size": artifact.artifact.size,
            "local_path": dest_path,
        }))?,
        ..Default::default()
    })
}

#[derive(Debug, Deserialize)]
struct TaskUpdateArgs {
    objective: String,
    #[serde(default)]
    constraints: Vec<TaskConstraintInput>,
    #[serde(default)]
    remaining_work: Vec<String>,
    #[serde(default)]
    acceptance_checks: Vec<String>,
    #[serde(default)]
    new_task: bool,
    #[serde(default)]
    completed: bool,
}

#[derive(Debug, Deserialize)]
struct TaskConstraintInput {
    rule: String,
    source_excerpt: String,
}

async fn exec_task_update(
    ctx: &ToolRuntimeContext,
    permit: &DispatchPermit,
    args: &Value,
    guard: Option<&StoreEffectGuard>,
) -> EngineResult<ToolResult> {
    let parsed: TaskUpdateArgs = serde_json::from_value(args.clone())?;
    let objective = parsed.objective.trim();
    if objective.is_empty() {
        return Err(EngineError::domain(
            ErrorCode::BadRequest,
            "objective is required",
        ));
    }

    // Deterministic source attribution: every constraint excerpt must be non-empty.
    let mut attributed = Vec::with_capacity(parsed.constraints.len());
    for c in parsed.constraints {
        if c.rule.trim().is_empty() || c.source_excerpt.trim().is_empty() {
            continue;
        }
        attributed.push(TaskConstraint {
            rule: c.rule.trim().to_owned(),
            source_excerpt: c.source_excerpt.trim().to_owned(),
            source_run_id: permit.run_id,
        });
    }

    let state = TaskState {
        objective: objective.to_owned(),
        constraints: attributed,
        remaining_work: parsed.remaining_work,
        acceptance_checks: parsed.acceptance_checks,
        completed: parsed.completed,
        updated_at: Utc::now(),
    };
    let state_json = serde_json::to_value(&state)?;

    if let Some(guard) = guard {
        guard.mark_dispatched().await?;
    }
    let revision = ctx
        .store
        .save_task_state(permit.thread_id, permit.user_id, &state_json)
        .await
        .map_err(|err| match err {
            ochi_store::error::StoreError::NotFound => {
                EngineError::domain(ErrorCode::NotFound, "conversation not found")
            }
            other => other.into(),
        })?;

    let status = if state.completed {
        "complete"
    } else {
        "active"
    };
    Ok(ToolResult {
        output: serde_json::to_string(&json!({
            "source_run_id": permit.run_id,
            "objective": state.objective,
            "status": status,
            "revision": revision,
            "updated": true,
            "new_task": parsed.new_task,
            "completed": state.completed,
        }))?,
        ..Default::default()
    })
}

/// Runs a bounded, isolated `research` child loop sharing the parent's
/// [`ExecutionBudget`] and conversation gates (`memory`, `computer`), without
/// holding desktop leases or mutating the parent's canonical history.
async fn exec_research_child(
    ctx: &ToolRuntimeContext,
    permit: &DispatchPermit,
    args: &Value,
) -> EngineResult<ToolResult> {
    let question = args
        .get("question")
        .or_else(|| args.get("query"))
        .and_then(Value::as_str)
        .map_or("", str::trim);
    if question.is_empty() {
        return Err(EngineError::domain(
            ErrorCode::BadRequest,
            "research question is required",
        ));
    }

    // Release any parent resource leases before independent research runs.
    ctx.arbiter.release_run(permit.run_id).await?;

    let client = LlmClient::new(ctx.model_config.clone())?;
    let mut turns = vec![
        CanonicalTurn::text(
            CanonicalRole::System,
            "You are an isolated research sub-task. Answer the question accurately using only web_search if needed, then return a concise grounded synthesis.",
        ),
        CanonicalTurn::text(CanonicalRole::User, question),
    ];
    let tools = vec![tool_web_search().to_llm_def()];

    let mut final_text = String::new();
    for round in 1..=RESEARCH_CHILD_MAX_ROUNDS {
        if ctx.cancel.is_cancelled() {
            return Err(EngineError::Cancelled);
        }
        if !ctx.budget.acquire_research_round() {
            break;
        }
        let round_id = format!("research-{round}");
        let mut trace_ctx = TraceContext::with_purpose("research");
        trace_ctx.run_id = Some(permit.run_id);
        trace_ctx.thread_id = Some(permit.thread_id);

        let resp = client
            .stream_turn(
                &round_id,
                &turns,
                if ctx.budget.remaining() == 1 || round == RESEARCH_CHILD_MAX_ROUNDS {
                    &[]
                } else {
                    &tools
                },
                trace_ctx,
                None,
                Some(&ctx.cancel),
            )
            .await?;

        let text = resp.turn.joined_text();
        let calls = resp.turn.tool_calls.clone();
        turns.push(resp.turn);

        if calls.is_empty() {
            final_text = text;
            break;
        }
        for call in calls {
            let output = if call.name == "web_search" {
                match serde_json::from_str::<Value>(&call.arguments) {
                    Ok(args) => match exec_web_search(ctx, &args).await {
                        Ok(res) => res.output,
                        Err(err) => err.to_string(),
                    },
                    Err(err) => format!("invalid tool JSON arguments: {err}"),
                }
            } else {
                "Tool is unavailable in isolated research.".to_owned()
            };
            turns.push(CanonicalTurn::tool_result(call.id, output));
        }
    }

    if final_text.trim().is_empty() {
        return Err(EngineError::domain(
            ErrorCode::RunTimeout,
            "research ended without a synthesis",
        ));
    }
    Ok(ToolResult {
        output: serde_json::to_string(&json!({
            "question": question,
            "summary": final_text,
        }))?,
        ..Default::default()
    })
}

// ── Built-in Tool Schema Definitions ──────────────────────────────────────────

fn readonly_policy(parallel_safe: bool) -> ToolExecutionPolicy {
    ToolExecutionPolicy {
        read_only: true,
        parallel_safe,
        retry_safe: true,
        external_send: false,
        irreversible: false,
        resources: Vec::new(),
    }
}

fn barrier_policy() -> ToolExecutionPolicy {
    ToolExecutionPolicy {
        read_only: false,
        parallel_safe: false,
        retry_safe: false,
        external_send: false,
        irreversible: false,
        resources: Vec::new(),
    }
}

fn tool_request_user_input() -> CatalogTool {
    CatalogTool {
        name: "request_user_input".to_owned(),
        description: "Ask the user a clarifying question or present explicit choices and pause until they answer.".to_owned(),
        parameters: json!({
            "type": "object",
            "properties": {
                "question": { "type": "string", "description": "Question to ask the user." },
                "options": { "type": "array", "items": { "type": "string" }, "description": "Optional selectable choices." }
            },
            "required": ["question"]
        }),
        policy: barrier_policy(),
    }
}

fn tool_request_computer_permission() -> CatalogTool {
    CatalogTool {
        name: "request_computer_permission".to_owned(),
        description:
            "Request user permission to access the persistent Computer desktop, files, and browser."
                .to_owned(),
        parameters: json!({
            "type": "object",
            "properties": {
                "reason": { "type": "string", "description": "Specific reason Computer access is needed." }
            },
            "required": ["reason"]
        }),
        policy: barrier_policy(),
    }
}

fn tool_computer_release() -> CatalogTool {
    CatalogTool {
        name: "computer_release".to_owned(),
        description: "Release this run's active desktop/project resource leases so other runs or the user can use the Computer.".to_owned(),
        parameters: json!({ "type": "object", "properties": {} }),
        policy: barrier_policy(),
    }
}

fn tool_computer_queue() -> CatalogTool {
    CatalogTool {
        name: "computer_queue".to_owned(),
        description:
            "Continue waiting for a paused resource request (retaining FIFO priority) or cancel it."
                .to_owned(),
        parameters: json!({
            "type": "object",
            "properties": {
                "action": { "type": "string", "enum": ["continue", "cancel"] },
                "request_id": { "type": "string" },
                "wait_seconds": { "type": "integer", "minimum": 1, "maximum": 900 }
            },
            "required": ["action", "request_id"]
        }),
        policy: barrier_policy(),
    }
}

fn tool_web_search() -> CatalogTool {
    CatalogTool {
        name: "web_search".to_owned(),
        description: "Search the public web via the server's configured search adapter.".to_owned(),
        parameters: json!({
            "type": "object",
            "properties": {
                "query": { "type": "string" },
                "max_results": { "type": "integer", "minimum": 1, "maximum": 20 }
            },
            "required": ["query"]
        }),
        policy: readonly_policy(true),
    }
}

fn tool_memory_save() -> CatalogTool {
    CatalogTool {
        name: "memory_save".to_owned(),
        description: "Propose a lasting user fact or standing preference for semantic admission into persistent memory.".to_owned(),
        parameters: json!({
            "type": "object",
            "properties": {
                "content": { "type": "string" },
                "source_excerpt": { "type": "string", "description": "Verbatim excerpt from the user's message." },
                "kind": { "type": "string", "enum": ["fact", "preference"] },
                "scope": { "type": "string", "enum": ["account", "project"] }
            },
            "required": ["content", "source_excerpt"]
        }),
        policy: barrier_policy(),
    }
}

fn tool_memory_search() -> CatalogTool {
    CatalogTool {
        name: "memory_search".to_owned(),
        description: "Search scoped persistent memory using lexical and vector recall.".to_owned(),
        parameters: json!({
            "type": "object",
            "properties": {
                "query": { "type": "string" }
            },
            "required": ["query"]
        }),
        policy: readonly_policy(true),
    }
}

fn tool_files_copy() -> CatalogTool {
    CatalogTool {
        name: "files_copy".to_owned(),
        description: "Explicitly copy one file between compute and desktop environments."
            .to_owned(),
        parameters: json!({
            "type": "object",
            "properties": {
                "source_environment": { "type": "string", "enum": ["compute", "desktop"] },
                "source_path": { "type": "string" },
                "destination_environment": { "type": "string", "enum": ["compute", "desktop"] },
                "destination_path": { "type": "string" },
                "overwrite": { "type": "boolean" }
            },
            "required": ["source_environment", "source_path", "destination_environment", "destination_path"]
        }),
        policy: barrier_policy(),
    }
}

fn image_tool_policy() -> ToolExecutionPolicy {
    ToolExecutionPolicy {
        external_send: true,
        ..barrier_policy()
    }
}

pub(crate) fn tool_generate_image() -> CatalogTool {
    CatalogTool {
        name: "generate_image".to_owned(),
        description: "Generate an image or edit reference images using the administrator's image model. This works without Computer permission. Supply image_ids from uploaded or previously generated images in the run's file scope. The result is displayed in the conversation automatically (delivered:true). Use this tool for requested image creation or editing. Omit size and quality to use the configured defaults. Ask the user before repeating an ambiguously billed failure.".to_owned(),
        parameters: json!({
            "type": "object",
            "properties": {
                "prompt": { "type": "string", "description": "Complete description of the desired image or requested edits" },
                "size": { "type": "string", "description": "WIDTHxHEIGHT or auto" },
                "quality": { "type": "string", "enum": ["auto", "low", "medium", "high", "xhigh", "max", "standard", "hd"] },
                "image_ids": { "type": "array", "items": { "type": "string" }, "maxItems": MAX_REFERENCE_IMAGES, "description": "Reference image artifact IDs. Omit to generate from text." }
            },
            "required": ["prompt"],
            "additionalProperties": false
        }),
        policy: image_tool_policy(),
    }
}

fn tool_bot_message() -> CatalogTool {
    CatalogTool {
        name: "bot_message".to_owned(),
        description: "Send an asynchronous peer message to another active Bot in this account."
            .to_owned(),
        parameters: json!({
            "type": "object",
            "properties": {
                "recipient_id": { "type": "string" },
                "message": { "type": "string" },
                "file_ids": { "type": "array", "items": { "type": "string" } }
            },
            "required": ["recipient_id", "message"]
        }),
        policy: barrier_policy(),
    }
}

fn tool_read_project_file() -> CatalogTool {
    CatalogTool {
        name: "read_project_file".to_owned(),
        description: "Read a Project file explicitly granted to this Bot and stage a local copy in the Bot's Computer.".to_owned(),
        parameters: json!({
            "type": "object",
            "properties": {
                "artifact_id": { "type": "string" }
            },
            "required": ["artifact_id"]
        }),
        policy: readonly_policy(false),
    }
}

fn tool_task_update() -> CatalogTool {
    CatalogTool {
        name: "task_update".to_owned(),
        description: "Update the active TaskState objective, attributed constraints, remaining work, and acceptance checks.".to_owned(),
        parameters: json!({
            "type": "object",
            "properties": {
                "objective": { "type": "string" },
                "constraints": {
                    "type": "array",
                    "items": {
                        "type": "object",
                        "properties": {
                            "rule": { "type": "string" },
                            "source_excerpt": { "type": "string" }
                        },
                        "required": ["rule", "source_excerpt"]
                    }
                },
                "remaining_work": { "type": "array", "items": { "type": "string" } },
                "acceptance_checks": { "type": "array", "items": { "type": "string" } },
                "new_task": { "type": "boolean" },
                "completed": { "type": "boolean" }
            },
            "required": ["objective"]
        }),
        policy: barrier_policy(),
    }
}

fn tool_research() -> CatalogTool {
    CatalogTool {
        name: "research".to_owned(),
        description: "Run a bounded isolated research sub-task without occupying desktop leases or polluting conversation history.".to_owned(),
        parameters: json!({
            "type": "object",
            "properties": {
                "question": { "type": "string" }
            },
            "required": ["question"]
        }),
        policy: readonly_policy(true),
    }
}
