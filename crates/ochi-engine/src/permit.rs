//! Explicit capability & dispatch permits (`DispatchPermit`).
//!
//! No `context.Value` smuggling: every tool invocation and boundary transition
//! carries a verified, strongly typed [`DispatchPermit`] constructed from live
//! storage records and revalidated against live account/bot/computer/memory
//! grants immediately before dispatch.

use std::collections::BTreeSet;

use ochi_protocol::domain::{AssistantKind, RunOrigin, ThreadKind};
use ochi_protocol::i18n::ErrorCode;
use ochi_protocol::ids::{
    ArtifactId, AssistantId, ComputerId, ProjectId, RoundId, RunId, ThreadId, UserId,
};
use ochi_protocol::tools::ExecutionEnvironment;
use ochi_store::Store;
use ochi_store::plugins::EffectivePluginComponents;
use ochi_store::projects::ArtifactAccessScope;
use ochi_workspace::scope::{ExtensionAccess, RunScope};

use crate::error::{EngineError, EngineResult};

/// Execution policy derived from the thread and assistant kind.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum ThreadPolicy {
    /// Ordinary direct conversation with the account's main assistant.
    Ordinary,
    /// Dedicated direct conversation with a named Bot (owns its own Computer and private memory).
    BotDirect,
    /// Multi-Bot group conversation (bounded group transcript; isolated from Bot direct chat).
    BotGroup,
}

impl ThreadPolicy {
    /// Derives the policy from [`ThreadKind`].
    pub const fn from_thread_kind(kind: ThreadKind) -> Self {
        match kind {
            ThreadKind::Direct => Self::Ordinary,
            ThreadKind::BotDirect => Self::BotDirect,
            ThreadKind::BotGroup => Self::BotGroup,
        }
    }

    /// Returns `true` when this run executes as a named Bot.
    pub const fn is_bot(self) -> bool {
        matches!(self, Self::BotDirect | Self::BotGroup)
    }
}

/// Computer permission gate evaluated at dispatch time.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ComputerGate {
    /// Whether the thread has persistent Computer ON (`threads.computer_enabled`).
    pub thread_enabled: bool,
    /// Whether the current turn received a one-time Computer permission grant (`allow_once`).
    pub turn_granted: bool,
    /// Named Bots always run in their own dedicated persistent Desktop environment.
    pub bot_dedicated: bool,
}

impl ComputerGate {
    /// Returns `true` if access to the persistent `desktop` environment is authorized.
    pub const fn allows_desktop(self) -> bool {
        self.bot_dedicated || self.thread_enabled || self.turn_granted
    }

    /// Returns `true` if isolated `compute` environment requests are allowed.
    ///
    /// Named Bots have no separate `compute` environment; explicit `compute`
    /// requests from a Bot are refused before dispatch.
    pub const fn allows_compute(self) -> bool {
        !self.bot_dedicated
    }

    /// Returns the default execution environment for ordinary computation tools.
    pub const fn default_environment(self) -> ExecutionEnvironment {
        if self.bot_dedicated {
            ExecutionEnvironment::Desktop
        } else {
            ExecutionEnvironment::Compute
        }
    }

    /// Validates an explicit requested environment against this gate.
    pub fn validate_environment(self, env: ExecutionEnvironment) -> EngineResult<()> {
        match env {
            ExecutionEnvironment::Compute => {
                if !self.allows_compute() {
                    return Err(EngineError::domain(
                        ErrorCode::BadRequest,
                        "Bots run exclusively in their persistent desktop environment; compute is unavailable",
                    ));
                }
                Ok(())
            }
            ExecutionEnvironment::Desktop => {
                if !self.allows_desktop() {
                    return Err(EngineError::domain(
                        ErrorCode::ComputerPermissionRequired,
                        "Computer permission is required for desktop execution",
                    ));
                }
                Ok(())
            }
        }
    }
}

/// Dual-gate memory governance (`thread.memory_enabled && user_preferences.memory_enabled`).
///
/// The account preference is an upper bound checked again at turn boundaries
/// and tool dispatch. Memory-off threads are permanently excluded from recall,
/// memory tools, cross-thread history tools, extraction, and private learned Skills.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MemoryGate {
    /// Immutable thread-level memory choice (`threads.memory_enabled`).
    pub thread_enabled: bool,
    /// Live account-level upper bound (`user_preferences.memory_enabled`).
    pub account_enabled: bool,
    /// Whether this run executes as a named Bot (Bots use private Bot memory,
    /// never the account's ordinary profile or private learned Skills).
    pub bot_private: bool,
}

impl MemoryGate {
    /// Effective personal memory availability for ordinary conversations.
    pub const fn allows_personal_memory(self) -> bool {
        !self.bot_private && self.thread_enabled && self.account_enabled
    }

    /// Whether the memory tool (`memory_save` / `memory_search`) is available.
    pub const fn allows_memory_tools(self) -> bool {
        if self.bot_private {
            true
        } else {
            self.thread_enabled && self.account_enabled
        }
    }

    /// Whether private learned Skills (`verified_skills`) may be surfaced or promoted.
    pub const fn allows_private_skills(self) -> bool {
        self.allows_personal_memory()
    }

    /// Whether cross-conversation history tools and extraction may read or index this thread.
    pub const fn eligible_source(self) -> bool {
        self.thread_enabled && self.account_enabled
    }
}

/// Live plugin policy gate resolved from `effective_plugin_components`.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct PluginGate {
    pub allowed_skills: BTreeSet<String>,
    pub allowed_mcps: BTreeSet<String>,
}

impl PluginGate {
    /// Builds a [`PluginGate`] from storage's effective component list.
    pub fn from_components(components: EffectivePluginComponents) -> Self {
        Self {
            allowed_skills: components.skill_ids.into_iter().collect(),
            allowed_mcps: components.mcp_ids.into_iter().collect(),
        }
    }

    /// Returns `true` if `skill_id` is currently authorized.
    pub fn allows_skill(&self, skill_id: &str) -> bool {
        self.allowed_skills.contains(skill_id)
    }

    /// Returns `true` if `mcp_id` is currently authorized.
    pub fn allows_mcp(&self, mcp_id: &str) -> bool {
        self.allowed_mcps.contains(mcp_id)
    }

    /// Converts into [`ExtensionAccess`] for forwarding to `ochi-workspace`.
    pub fn to_extension_access(&self) -> ExtensionAccess {
        ExtensionAccess {
            skills: self.allowed_skills.iter().cloned().collect(),
            mcp: self.allowed_mcps.iter().cloned().collect(),
        }
    }
}

/// Verified, explicit execution capability token carried through the agent loop
/// and tool dispatch.
#[derive(Debug, Clone)]
pub struct DispatchPermit {
    pub user_id: UserId,
    pub assistant_id: AssistantId,
    pub assistant_kind: AssistantKind,
    pub thread_id: ThreadId,
    pub run_id: RunId,
    pub attempt: i64,
    pub computer_id: ComputerId,
    pub policy: ThreadPolicy,
    pub origin: RunOrigin,
    pub background: bool,
    pub hops: i32,
    pub timezone: String,
    pub workspace_path: String,
    pub project_id: Option<ProjectId>,
    pub project_instructions: String,
    pub computer: ComputerGate,
    pub memory: MemoryGate,
    pub plugins: PluginGate,
}

impl DispatchPermit {
    /// Constructs a verified [`DispatchPermit`] from authoritative storage state.
    #[allow(clippy::too_many_arguments)]
    pub async fn mint(
        store: &Store,
        user_id: UserId,
        thread_id: ThreadId,
        run_id: RunId,
        attempt: i64,
        origin: RunOrigin,
        background: bool,
        hops: i32,
        timezone: String,
        turn_computer_granted: bool,
        explicit_assistant_id: Option<AssistantId>,
    ) -> EngineResult<Self> {
        let thread = store.get_thread(user_id, thread_id).await?;
        let prefs = store.get_user_preferences(user_id).await?;
        let policy = ThreadPolicy::from_thread_kind(thread.kind);

        let assistant_record = match explicit_assistant_id.or(thread.assistant_id) {
            Some(aid) => store.get_assistant(user_id, aid).await?,
            None => store.ensure_main_assistant(user_id).await?,
        };

        let is_bot = assistant_record.assistant.kind == AssistantKind::Bot || policy.is_bot();
        let bot_filter = is_bot.then_some(assistant_record.assistant.id);
        let plugin_components = store
            .effective_plugin_components(user_id, bot_filter)
            .await?;

        let (project_instructions, workspace_path) = if let Some(pid) = thread.project_id {
            let proj = store.get_project(user_id, pid).await?;
            let path = if thread.workspace_path.is_empty() {
                proj.workspace_path
            } else {
                thread.workspace_path
            };
            (proj.instructions, path)
        } else if is_bot {
            let bot_instructions = [
                assistant_record.assistant.name.as_str(),
                assistant_record.assistant.description.as_str(),
                assistant_record
                    .assistant
                    .instructions
                    .as_deref()
                    .unwrap_or(""),
            ]
            .into_iter()
            .filter(|s| !s.trim().is_empty())
            .collect::<Vec<_>>()
            .join("\n");
            (bot_instructions, thread.workspace_path)
        } else {
            (String::new(), thread.workspace_path)
        };

        Ok(Self {
            user_id,
            assistant_id: assistant_record.assistant.id,
            assistant_kind: assistant_record.assistant.kind,
            thread_id,
            run_id,
            attempt,
            computer_id: assistant_record.computer_id,
            policy,
            origin,
            background,
            hops,
            timezone,
            workspace_path,
            project_id: thread.project_id,
            project_instructions,
            computer: ComputerGate {
                thread_enabled: thread.computer_enabled,
                turn_granted: turn_computer_granted,
                bot_dedicated: is_bot,
            },
            memory: MemoryGate {
                thread_enabled: thread.memory_enabled,
                account_enabled: prefs.memory_enabled,
                bot_private: is_bot,
            },
            plugins: PluginGate::from_components(plugin_components),
        })
    }

    /// Re-evaluates live account/bot/thread gates immediately before a boundary or
    /// tool dispatch so mid-run revocations take effect immediately.
    pub async fn refresh_live_gates(&mut self, store: &Store) -> EngineResult<()> {
        let thread = store.get_thread(self.user_id, self.thread_id).await?;
        let prefs = store.get_user_preferences(self.user_id).await?;
        let bot_filter = self.is_bot().then_some(self.assistant_id);
        let components = store
            .effective_plugin_components(self.user_id, bot_filter)
            .await?;

        self.computer.thread_enabled = thread.computer_enabled;
        self.memory.account_enabled = prefs.memory_enabled;
        self.plugins = PluginGate::from_components(components);
        Ok(())
    }

    /// Returns `true` when this permit belongs to a named Bot execution.
    pub const fn is_bot(&self) -> bool {
        matches!(self.assistant_kind, AssistantKind::Bot) || self.policy.is_bot()
    }

    /// Re-verifies live artifact access right before a file read or delivery.
    pub async fn verify_artifact_access(
        &self,
        store: &Store,
        artifact_id: ArtifactId,
    ) -> EngineResult<ochi_store::artifacts::ArtifactRecord> {
        let scope = self.artifact_access_scope();
        Ok(store.get_run_artifact(&scope, artifact_id).await?)
    }

    /// Builds an [`ArtifactAccessScope`] for storage-enforced grant rechecks.
    pub fn artifact_access_scope(&self) -> ArtifactAccessScope<'_> {
        ArtifactAccessScope {
            user_id: self.user_id,
            assistant_id: self.assistant_id,
            thread_id: self.thread_id,
            run_id: self.run_id,
            bot_computer_id: self.is_bot().then_some(&self.computer_id),
        }
    }

    /// Projects this permit into a workspace [`RunScope`] for a specific round & call.
    pub fn to_run_scope(&self, round_id: &RoundId, operation_id: &str) -> RunScope {
        let (origin_str, origin_id, origin_name, sender_id) = match &self.origin {
            RunOrigin::Human => ("human", String::new(), String::new(), String::new()),
            RunOrigin::Handoff { source_thread_id } => (
                "handoff",
                source_thread_id.to_string(),
                String::new(),
                String::new(),
            ),
            RunOrigin::Peer {
                delivery_id,
                sender_assistant_id,
            } => (
                "peer",
                delivery_id.to_string(),
                String::new(),
                sender_assistant_id.to_string(),
            ),
            RunOrigin::PeerReply {
                delivery_id,
                sender_assistant_id,
            } => (
                "peer_reply",
                delivery_id.to_string(),
                String::new(),
                sender_assistant_id.to_string(),
            ),
            RunOrigin::Routine {
                routine_id,
                origin_name,
            } => (
                "routine",
                routine_id.to_string(),
                origin_name.clone(),
                String::new(),
            ),
            RunOrigin::Group { group_thread_id } => (
                "group",
                group_thread_id.to_string(),
                String::new(),
                String::new(),
            ),
        };

        let occurrence =
            if self.is_bot() && !round_id.as_str().is_empty() && !operation_id.is_empty() {
                format!("{}/{operation_id}", round_id.as_str())
            } else {
                operation_id.to_owned()
            };

        let compute_only = !self.is_bot() && !self.computer.allows_desktop();

        RunScope {
            user_id: self.user_id.to_string(),
            session_id: Some(self.thread_id),
            run_id: Some(self.run_id),
            project_id: self.project_id,
            workspace_id: self.computer_id.as_str().to_owned(),
            cwd: self.workspace_path.clone(),
            project_instructions: self.project_instructions.clone(),
            compute_only,
            execution_environment: self.is_bot().then_some(ExecutionEnvironment::Desktop),
            operation_id: operation_id.to_owned(),
            occurrence,
            origin: origin_str.to_owned(),
            origin_id,
            origin_name,
            sender_id,
            background: self.background,
            bot: self.is_bot(),
            round_id: round_id.as_str().to_owned(),
            attempt: self.attempt,
        }
    }
}
