//! `ochi-engine` — the cohesive Rust orchestration and execution heart of Ochi.
//!
//! Unites `ochi-protocol`, `ochi-store`, `ochi-llm`, `ochi-runtime`, and
//! `ochi-workspace` into single-owner domain services with explicit capability
//! permits ([`permit::DispatchPermit`]), an actor-based [`arbiter::ResourceArbiter`],
//! a phased [`agent_loop`], durable [`bots`] execution & collaboration, unified
//! [`routines`] scheduling, governed [`memory`] & background jobs, and a
//! lightweight [`desktop::DesktopHub`].
//!
//! Top-level callers (`ochi-server` Axum handlers) hold a cheaply cloneable
//! [`OchiEngine`] facade and never own business logic or mutexes.

pub mod accounts;
pub mod agent_loop;
pub mod arbiter;
pub mod artifacts;
pub mod bots;
pub mod desktop;
pub mod error;
pub mod guards;
pub mod memory;
pub mod models;
pub mod orchestrator;
pub mod permit;
pub mod routines;
pub mod tools;

use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use ochi_protocol::api::{
    CreateBotGroupRequest, CreateInstructionRequest, CreateRunRequest, CreateThreadRequest,
    PatchThreadRequest, RespondToRunRequest, RunInstructionDto, RunSnapshotDto, SaveBotRequest,
    ThreadDto, WorkspaceStatusDto,
};
use ochi_protocol::domain::{AppSettings, AssistantDto, CancelActor, ThreadKind};
use ochi_protocol::i18n::ErrorCode;
use ochi_protocol::ids::{AssistantId, ComputerId, RoutineId, RunId, ThreadId, UserId};
use ochi_runtime::handle::{RunHandle, RunSubscription};
use ochi_runtime::hub::{RunHub, RunHubConfig};
use ochi_store::Store;
use ochi_store::assistants::SaveBotInput;
use ochi_store::routines::{RoutineClaim, RoutineTrigger};
use ochi_store::threads::CreateDirectThreadInput;
use ochi_workspace::WorkspaceManager;
use tokio_util::sync::CancellationToken;

use crate::accounts::{AccountGate, OperationGuard, delete_user_account, reset_user_workspace};
use crate::agent_loop::RunnerMode;
use crate::arbiter::{
    ResourceArbiter, ResourceOwner, ResourceQueueCheckpoint, desktop_resource_key,
};
use crate::desktop::{DesktopHub, DesktopSessionId, DesktopSessionLease, desktop_job_probe};
use crate::error::{EngineError, EngineResult};
use crate::models::TraceBridge;
use crate::orchestrator::{DEFAULT_DRAIN_TIMEOUT, Orchestrator, OrchestratorDeps};
use crate::routines::trigger_routine;

/// Construction options for [`OchiEngine`].
#[derive(Debug, Clone)]
pub struct EngineConfig {
    pub runner_mode: RunnerMode,
    pub hub: RunHubConfig,
    /// Root directory for on-disk artifact bytes (matches `ARTIFACTS_ROOT`).
    pub artifacts_root: PathBuf,
}

impl Default for EngineConfig {
    fn default() -> Self {
        Self {
            runner_mode: RunnerMode::from_env(),
            hub: RunHubConfig::default(),
            artifacts_root: PathBuf::from("./work/artifacts"),
        }
    }
}

#[derive(Debug)]
struct EngineInner {
    store: Store,
    hub: Arc<RunHub>,
    arbiter: ResourceArbiter,
    accounts: AccountGate,
    traces: TraceBridge,
    desktop: DesktopHub,
    workspace: Option<WorkspaceManager>,
    orchestrator: Orchestrator,
}

/// Top-level, cheaply cloneable `Arc`-backed service handle exposing high-level
/// domain commands for `ochi-server`.
#[derive(Debug, Clone)]
pub struct OchiEngine {
    inner: Arc<EngineInner>,
}

impl OchiEngine {
    /// Initializes storage recovery, spawns core actors (`ResourceArbiter`,
    /// `DesktopHub`, `Orchestrator`), and returns the ready [`OchiEngine`] handle.
    pub async fn start(
        store: Store,
        workspace: Option<WorkspaceManager>,
        config: EngineConfig,
    ) -> EngineResult<Self> {
        let recovery = store.recover_startup().await?;
        tracing::info!(?recovery, "startup recovery complete");
        let initial_debug = store.get_app_settings().await?.debug_mode;

        let hub = Arc::new(RunHub::new(config.hub));
        let arbiter = ResourceArbiter::spawn();
        let accounts = AccountGate::new();
        let traces = TraceBridge::new(store.clone(), initial_debug);
        let desktop = DesktopHub::spawn(arbiter.clone());

        let orchestrator = Orchestrator::start(OrchestratorDeps {
            store: store.clone(),
            hub: Arc::clone(&hub),
            arbiter: arbiter.clone(),
            accounts: accounts.clone(),
            traces: traces.clone(),
            workspace: workspace.clone(),
            artifacts_root: config.artifacts_root,
            runner_mode: config.runner_mode,
        });

        Ok(Self {
            inner: Arc::new(EngineInner {
                store,
                hub,
                arbiter,
                accounts,
                traces,
                desktop,
                workspace,
                orchestrator,
            }),
        })
    }

    // ── Subsystem Accessors ───────────────────────────────────────────────────

    pub fn hub(&self) -> &Arc<RunHub> {
        &self.inner.hub
    }

    pub fn arbiter(&self) -> &ResourceArbiter {
        &self.inner.arbiter
    }

    pub fn accounts(&self) -> &AccountGate {
        &self.inner.accounts
    }

    pub fn workspace(&self) -> Option<&WorkspaceManager> {
        self.inner.workspace.as_ref()
    }

    pub fn traces(&self) -> &TraceBridge {
        &self.inner.traces
    }

    // ── Lifecycle ─────────────────────────────────────────────────────────────

    /// Gracefully pauses new queue claims, drains running turns (up to
    /// `timeout`, defaulting to [`DEFAULT_DRAIN_TIMEOUT`]), closes desktop VNC
    /// sessions, and waits for background loops to exit.
    pub async fn shutdown(&self, timeout: Option<Duration>) {
        self.inner
            .orchestrator
            .drain_and_shutdown(timeout.unwrap_or(DEFAULT_DRAIN_TIMEOUT))
            .await;
        self.inner.desktop.shutdown().await;
    }

    // ── Threads & Runs ────────────────────────────────────────────────────────

    /// Creates a new ordinary direct thread with immutable `memory_enabled` choice.
    pub async fn create_thread(
        &self,
        user_id: UserId,
        req: &CreateThreadRequest,
    ) -> EngineResult<ThreadDto> {
        let _guard = self.inner.accounts.begin(user_id)?;
        let prefs = self.inner.store.get_user_preferences(user_id).await?;
        let thread = self
            .inner
            .store
            .create_direct_thread(
                user_id,
                CreateDirectThreadInput {
                    project_id: req.project_id,
                    model_id: req.model_id.or(prefs.preferred_model_id),
                    effort: req.effort.clone().unwrap_or_default(),
                    computer_enabled: req.computer_enabled.unwrap_or(prefs.computer_default),
                    memory_enabled: req.memory_enabled.unwrap_or(true),
                },
            )
            .await?;
        Ok(thread)
    }

    /// Patches thread settings, enforcing immutable `memory_enabled`, Bot model
    /// governance, and Computer revocation cleanup.
    pub async fn patch_thread(
        &self,
        user_id: UserId,
        thread_id: ThreadId,
        patch: &PatchThreadRequest,
    ) -> EngineResult<ThreadDto> {
        let _guard = self.inner.accounts.begin(user_id)?;
        let current = self.inner.store.get_thread(user_id, thread_id).await?;

        // `memory_enabled` is fixed after creation and cannot be changed via PATCH.
        if let Some(requested_mem) = patch.memory_enabled
            && requested_mem != current.memory_enabled
        {
            return Err(EngineError::domain(
                ErrorCode::BadRequest,
                "thread memory_enabled cannot be changed after creation",
            ));
        }

        let updated = self
            .inner
            .store
            .patch_thread(user_id, thread_id, patch)
            .await?;

        // Turning Computer permission off revokes it everywhere.
        if current.kind == ThreadKind::Direct
            && current.computer_enabled
            && !updated.computer_enabled
        {
            self.revoke_computer(user_id, thread_id).await;
        }

        Ok(updated)
    }

    /// Revokes live turn grants, releases arbiter leases and cancels desktop Jobs.
    /// The permission change is already saved, so cleanup failures are logged
    /// rather than reported as a failed PATCH.
    async fn revoke_computer(&self, user_id: UserId, thread_id: ThreadId) {
        if let Some(active) = self.inner.hub.active_run_for_thread(thread_id) {
            active.revoke_computer_grant();
        }
        if let Err(err) = self.inner.arbiter.release_thread(user_id, thread_id).await {
            tracing::warn!(%thread_id, error = %err, "failed to release Computer leases");
        }
        if let Some(ws) = &self.inner.workspace {
            let cancelled: EngineResult<()> = async {
                let main = self.inner.store.ensure_main_assistant(user_id).await?;
                ws.cancel_computer_jobs(
                    &user_id.to_string(),
                    thread_id,
                    Some(main.computer_id.as_str()),
                )
                .await?;
                Ok(())
            }
            .await;
            if let Err(err) = cancelled {
                tracing::warn!(%thread_id, error = %err, "failed to cancel Computer Jobs");
            }
        }
    }

    /// Submits a human turn into a direct, Bot direct, or Bot group thread.
    pub async fn submit_turn(
        &self,
        user_id: UserId,
        thread_id: ThreadId,
        req: &CreateRunRequest,
        reply_to_assistant_id: Option<AssistantId>,
    ) -> EngineResult<Vec<RunSnapshotDto>> {
        self.inner
            .orchestrator
            .submit_turn(user_id, thread_id, req, reply_to_assistant_id)
            .await
    }

    /// Answers a waiting checkpoint (ordinary in-memory wait or durable Bot park).
    pub async fn respond_to_run(
        &self,
        user_id: UserId,
        run_id: RunId,
        req: &RespondToRunRequest,
    ) -> EngineResult<RunSnapshotDto> {
        self.inner
            .orchestrator
            .respond_to_run(user_id, run_id, req)
            .await
    }

    /// Cancels an active, parked, or queued run.
    pub async fn cancel_run(
        &self,
        user_id: UserId,
        run_id: RunId,
        actor: CancelActor,
    ) -> EngineResult<RunSnapshotDto> {
        self.inner
            .orchestrator
            .cancel_run(user_id, run_id, actor)
            .await
    }

    /// Submits a mid-run steering instruction for a human-originated run.
    pub async fn submit_instruction(
        &self,
        user_id: UserId,
        run_id: RunId,
        req: &CreateInstructionRequest,
    ) -> EngineResult<RunInstructionDto> {
        let _guard = self.inner.accounts.begin(user_id)?;
        let rec = self
            .inner
            .store
            .accept_run_instruction(user_id, run_id, &req.client_key, &req.content)
            .await?;
        Ok(rec.instruction)
    }

    /// Subscribes to a run's live event stream, hydrating from PostgreSQL into
    /// [`RunHub`] if the run is not yet cached in memory.
    pub async fn subscribe_run(
        &self,
        user_id: UserId,
        run_id: RunId,
        after_seq: Option<i64>,
    ) -> EngineResult<RunSubscription> {
        let handle = self.resolve_run_handle(user_id, run_id).await?;
        Ok(handle.subscribe(after_seq)?)
    }

    async fn resolve_run_handle(
        &self,
        user_id: UserId,
        run_id: RunId,
    ) -> EngineResult<Arc<RunHandle>> {
        let snapshot = self.inner.store.get_run(run_id).await?;
        let _thread = self
            .inner
            .store
            .get_thread(user_id, snapshot.thread_id)
            .await?;
        Ok(self.inner.hub.apply_snapshot(snapshot))
    }

    // ── Bots & Groups ─────────────────────────────────────────────────────────

    /// Creates or updates a named Bot.
    pub async fn save_bot(
        &self,
        user_id: UserId,
        bot_id: Option<AssistantId>,
        req: &SaveBotRequest,
    ) -> EngineResult<AssistantDto> {
        let _guard = self.inner.accounts.begin(user_id)?;
        let record = self
            .inner
            .store
            .save_bot(
                user_id,
                SaveBotInput {
                    bot_id,
                    name: &req.name,
                    description: &req.description,
                    instructions: &req.instructions,
                    avatar: &req.avatar,
                    expected_version: req.expected_version,
                },
            )
            .await?;
        Ok(record.assistant)
    }

    /// Creates a new multi-Bot group thread.
    pub async fn create_bot_group(
        &self,
        user_id: UserId,
        req: &CreateBotGroupRequest,
    ) -> EngineResult<ThreadDto> {
        let _guard = self.inner.accounts.begin(user_id)?;
        Ok(self
            .inner
            .store
            .create_bot_group_thread(user_id, &req.name, &req.member_assistant_ids)
            .await?)
    }

    // ── Unified Routines ──────────────────────────────────────────────────────

    /// Manually triggers a routine immediately (reusing any still-outstanding run).
    pub async fn run_routine_now(
        &self,
        user_id: UserId,
        routine_id: RoutineId,
    ) -> EngineResult<RoutineClaim> {
        let record = self.inner.store.get_routine(user_id, routine_id).await?;
        let assistant = self
            .inner
            .store
            .get_assistant(user_id, record.routine.assistant_id)
            .await?;
        let claimed = trigger_routine(
            &self.inner.store,
            &self.inner.traces,
            &self.inner.accounts,
            &self.inner.orchestrator.wake_sender(),
            routine_id,
            user_id,
            assistant.assistant.kind,
            RoutineTrigger::Manual { user_id },
        )
        .await?
        .ok_or_else(|| EngineError::domain(ErrorCode::NotFound, "routine not found"))?;
        Ok(claimed)
    }

    // ── Admin Settings ────────────────────────────────────────────────────────

    /// Updates global `app_settings` and propagates `debug_mode` immediately to
    /// in-flight/upcoming provider attempts.
    pub async fn update_app_settings(&self, settings: &AppSettings) -> EngineResult<AppSettings> {
        let saved = self.inner.store.save_app_settings(settings).await?;
        self.inner.traces.set_debug_enabled(saved.debug_mode);
        Ok(saved)
    }

    // ── Desktop VNC Control & Status ──────────────────────────────────────────

    /// Returns the live Computer desktop control/viewer status.
    pub async fn computer_status(
        &self,
        user_id: UserId,
        assistant_id: Option<AssistantId>,
    ) -> EngineResult<WorkspaceStatusDto> {
        let computer_id = self.resolve_computer_id(user_id, assistant_id).await?;
        let available = self.inner.workspace.is_some();
        self.inner.desktop.status(&computer_id, available).await
    }

    /// Acquires manual VNC control of a Computer through the FIFO `ResourceArbiter`.
    pub async fn take_desktop_control(
        &self,
        user_id: UserId,
        assistant_id: Option<AssistantId>,
        control_id: String,
        cancel: CancellationToken,
    ) -> EngineResult<(ComputerId, ResourceOwner)> {
        let _guard = self.inner.accounts.begin(user_id)?;
        let computer_id = self.resolve_computer_id(user_id, assistant_id).await?;
        let control_id = format!("{computer_id}:{control_id}");
        let available = self
            .inner
            .workspace
            .clone()
            .map(|workspace| desktop_job_probe(workspace, computer_id.clone()));
        let owner = self
            .inner
            .desktop
            .take_control(user_id, &computer_id, control_id, available, cancel)
            .await?;
        Ok((computer_id, owner))
    }

    /// Returns the caller's active manual takeover ticket for this Computer, if any.
    pub async fn desktop_control_wait(
        &self,
        user_id: UserId,
        assistant_id: Option<AssistantId>,
        control_id: &str,
    ) -> EngineResult<Option<ResourceQueueCheckpoint>> {
        let computer_id = self.resolve_computer_id(user_id, assistant_id).await?;
        let owner = ResourceOwner::Manual {
            user_id,
            control_id: format!("{computer_id}:{control_id}"),
        };
        self.inner
            .arbiter
            .manual_queue_state(owner, desktop_resource_key(&computer_id))
            .await
    }

    /// Removes the caller's exact manual takeover ticket. The arbiter orders this with grants.
    pub async fn cancel_desktop_control_wait(
        &self,
        user_id: UserId,
        assistant_id: Option<AssistantId>,
        control_id: &str,
        request_id: &str,
    ) -> EngineResult<()> {
        let computer_id = self.resolve_computer_id(user_id, assistant_id).await?;
        let owner = ResourceOwner::Manual {
            user_id,
            control_id: format!("{computer_id}:{control_id}"),
        };
        self.inner.arbiter.cancel_request(owner, request_id).await
    }

    /// Registers an attached VNC WebSocket stream (control or view-only).
    pub async fn attach_desktop_session(
        &self,
        computer_id: ComputerId,
        control: bool,
        manual_owner: Option<ResourceOwner>,
    ) -> EngineResult<DesktopSessionLease> {
        self.inner
            .desktop
            .register_session(computer_id, control, manual_owner)
            .await
    }

    /// Detaches a closed VNC WebSocket stream (starts 30s idle lease timer if last controller).
    pub async fn detach_desktop_session(
        &self,
        computer_id: ComputerId,
        session_id: DesktopSessionId,
    ) {
        self.inner.desktop.disconnect(computer_id, session_id).await;
    }

    /// Releases manual VNC control immediately.
    pub async fn release_desktop_control(
        &self,
        user_id: UserId,
        assistant_id: Option<AssistantId>,
    ) -> EngineResult<usize> {
        let computer_id = self.resolve_computer_id(user_id, assistant_id).await?;
        self.inner.desktop.release_control(computer_id, None).await
    }

    /// Cleans up a failed takeover after grant, if that same attempt still controls the Computer.
    pub async fn release_desktop_control_attempt(
        &self,
        computer_id: ComputerId,
        owner: ResourceOwner,
    ) -> EngineResult<()> {
        self.inner
            .desktop
            .release_control(computer_id, Some(owner))
            .await?;
        Ok(())
    }

    async fn resolve_computer_id(
        &self,
        user_id: UserId,
        assistant_id: Option<AssistantId>,
    ) -> EngineResult<ComputerId> {
        let rec = match assistant_id {
            Some(aid) => self.inner.store.get_assistant(user_id, aid).await?,
            None => self.inner.store.ensure_main_assistant(user_id).await?,
        };
        Ok(rec.computer_id)
    }

    // ── Account & Workspace Maintenance ───────────────────────────────────────

    /// Resets desktop/compute containers and volumes for `user_id` while
    /// preserving the account, conversations, and published artifacts.
    /// Refuses if any active requests, queued/running turns, or live Jobs exist.
    pub async fn reset_workspace(
        &self,
        user_id: UserId,
        caller_guard: Option<&OperationGuard>,
    ) -> EngineResult<()> {
        let Some(ws) = &self.inner.workspace else {
            return Err(EngineError::domain(
                ErrorCode::ComputerUnavailable,
                "workspace manager is not configured",
            ));
        };
        reset_user_workspace(
            &self.inner.accounts,
            &self.inner.store,
            ws,
            user_id,
            caller_guard,
        )
        .await
    }

    /// Permanently deletes an account after verifying it is completely idle and
    /// removing Docker desktop/compute data first.
    pub async fn delete_account(
        &self,
        user_id: UserId,
        caller_guard: Option<&OperationGuard>,
    ) -> EngineResult<()> {
        delete_user_account(
            &self.inner.accounts,
            &self.inner.store,
            self.inner.workspace.as_ref(),
            user_id,
            caller_guard,
        )
        .await
    }
}
