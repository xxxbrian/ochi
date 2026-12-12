//! Bot execution lifecycle, durable parking & version-bound checkpoints,
//! non-replayable mutation tracking (`run_effects`), atomic peer deliveries,
//! and Bot group routing.

use std::time::Duration;

use chrono::Utc;
use ochi_protocol::domain::{
    CancelActor, DecisionOutcome, EffectState, RunDecision, RunOrigin, RunPhase, TerminalOutcome,
    WaitAction, WaitKind, WaitingPrompt,
};
use ochi_protocol::i18n::ErrorCode;
use ochi_protocol::ids::{ArtifactId, AssistantId, CheckpointId, RoundId, ThreadId};
use ochi_protocol::tools::ToolExecutionPolicy;
use ochi_runtime::hub::RunHub;
use ochi_store::Store;
use ochi_store::bots_collab::{
    BotDelivery, BotGroupMember, DeliveryReplyAdmission, SendBotMessageInput,
};
use ochi_store::runs::{BotCheckpointState, CompleteRunInput, RunCheckpointUpdate};
use ochi_workspace::WorkspaceManager;
use ochi_workspace::scope::ToolResult;
use serde_json::{Value, json};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;
use tracing::{debug, warn};

use crate::error::{EngineError, EngineResult};
use crate::models::{TraceBridge, resolve_bot_model};
use crate::permit::DispatchPermit;
use crate::tools::{ToolCall, ToolRuntimeContext};

/// Expiry duration for human-originated Bot checkpoints (24 hours).
pub const HUMAN_BOT_WAIT_EXPIRY: Duration = Duration::from_hours(24);
/// Expiry duration for background / routine / peer Bot checkpoints (30 minutes).
pub const BACKGROUND_BOT_WAIT_EXPIRY: Duration = Duration::from_mins(30);

/// Decision computed by the Bot effect gate before/after a tool call.
#[derive(Debug, Clone)]
pub enum BotEffectOutcome {
    /// Reuse a previously confirmed or acknowledged result without re-running the tool.
    Reused(ToolResult),
    /// Proceed to dispatch the tool, guarding the mutation boundary via `begin_run_effect`.
    ExecuteGuarded { occurrence: String },
    /// Read-only or exempt tool; execute directly without mutation tracking.
    ExecuteDirect { retry_safe: bool },
}

/// Computes the expiry duration for a parked Bot wait based on its origin and
/// background flag (24h human/handoff/group, 30m background/routine/peer).
pub const fn bot_wait_expiry(origin: &RunOrigin, background: bool) -> Duration {
    if background
        || matches!(
            origin,
            RunOrigin::Routine { .. } | RunOrigin::Peer { .. } | RunOrigin::PeerReply { .. }
        )
    {
        BACKGROUND_BOT_WAIT_EXPIRY
    } else {
        HUMAN_BOT_WAIT_EXPIRY
    }
}

/// Returns `true` if a tool call in a Bot run requires human approval before
/// dispatch (external side effects or irreversible actions, excluding internal
/// `bot_message` peer sends).
pub fn bot_action_requires_approval(tool_name: &str, policy: Option<&ToolExecutionPolicy>) -> bool {
    if tool_name == "bot_message" {
        return false;
    }
    policy.is_some_and(|p| p.external_send || p.irreversible)
}

/// Returns `true` if a Bot tool bypasses mutation tracking (read-only tools and
/// `web_fetch` without an explicit user-chosen output destination).
pub fn is_read_only_bot_tool(
    tool_name: &str,
    args: &Value,
    policy: Option<&ToolExecutionPolicy>,
) -> bool {
    if tool_name == "web_fetch" {
        let explicit_path = args
            .get("output_path")
            .or_else(|| args.get("save_path"))
            .and_then(Value::as_str)
            .is_some_and(|s| !s.trim().is_empty());
        if !explicit_path {
            return true;
        }
    }
    policy.is_some_and(|p| p.read_only && !p.external_send && !p.irreversible)
}

/// The question a parked Bot asks its user.
#[derive(Debug)]
pub struct BotPrompt {
    pub kind: WaitKind,
    pub question: String,
    pub options: Vec<String>,
    /// Consent asked again because the Bot or the history changed.
    pub renewed: bool,
    /// Structured action shown by approval and unknown-outcome cards.
    pub action: Option<WaitAction>,
}

/// Asks the user to verify an action whose outcome is unknown.
pub fn uncertain_prompt(tool_name: &str, args: &Value) -> BotPrompt {
    let mut action = wait_action(tool_name, args);
    if tool_name == "generate_image"
        && let Some(fields) = action.arguments.as_object_mut()
    {
        fields.retain(|key, value| matches!(key.as_str(), "size" | "quality") && value.is_string());
    }
    BotPrompt {
        kind: WaitKind::Uncertain,
        question: format_uncertain_question(tool_name),
        options: vec!["verified".to_owned(), "stop".to_owned()],
        renewed: false,
        action: Some(action),
    }
}

fn approval_prompt(call: ToolCall<'_>, renewed: bool) -> BotPrompt {
    BotPrompt {
        kind: WaitKind::Approval,
        question: format_approval_question(call.name),
        options: vec!["approve".to_owned(), "deny".to_owned()],
        renewed,
        action: Some(wait_action(call.name, call.args)),
    }
}

/// Parks a durable Bot run in `WaitingUser`, releasing all resource leases and
/// the thread slot (`holds_thread = false`), and persisting the version- and
/// history-bound [`BotCheckpointState`]. The caller then ends its dispatch with
/// [`EngineError::RunParked`].
pub async fn park_bot_run(
    ctx: &ToolRuntimeContext,
    permit: &DispatchPermit,
    call: ToolCall<'_>,
    BotPrompt {
        kind,
        question,
        options,
        renewed,
        action,
    }: BotPrompt,
) -> EngineResult<()> {
    let store = &ctx.store;
    let assistant = store
        .get_assistant(permit.user_id, permit.assistant_id)
        .await?;
    let head_seq = store
        .latest_committed_canonical_seq(permit.thread_id)
        .await?;
    let expiry = bot_wait_expiry(&permit.origin, permit.background);
    let expires_at = Utc::now() + expiry;

    let checkpoint_id = CheckpointId::new_v7();
    let prompt = WaitingPrompt {
        checkpoint_id,
        kind,
        question,
        options,
        renewed,
        expires_at: Some(expires_at),
        action,
    };
    let cp_state = BotCheckpointState {
        checkpoint_id,
        round_id: call.round_id.clone(),
        call_id: call.call_id.to_owned(),
        assistant_version: assistant.assistant.version,
        thread_head_seq: head_seq,
        expires_at,
        answer: None,
    };
    let cp_json = serde_json::to_value(&cp_state)?;

    // Release all Go/Rust resource leases BEFORE parking.
    ctx.arbiter.release_run(permit.run_id).await?;

    let store_clone = store.clone();
    let attempt = permit.attempt;
    ctx.handle
        .park(prompt, move |snapshot| async move {
            store_clone
                .checkpoint_run(RunCheckpointUpdate {
                    run_id: snapshot.run_id,
                    attempt,
                    phase: &snapshot.phase,
                    items: &snapshot.items,
                    artifacts: &snapshot.artifacts,
                    usage: &snapshot.usage,
                    decisions: &snapshot.decisions,
                    checkpoint: Some(&cp_json),
                    computer_granted: snapshot.computer_granted,
                    // Durable Bot parking releases the chat thread slot.
                    holds_thread: false,
                })
                .await
                .map_err(|err| err.to_string())?;
            store_clone
                .raise_run_seq(snapshot.run_id, snapshot.seq)
                .await
                .map_err(|err| err.to_string())
        })
        .await?;
    Ok(())
}

/// Checks whether a stored approval checkpoint is still valid against the Bot's
/// current `version` and the thread's committed canonical history.
///
/// If either changed since approval was requested, the Bot must renew consent.
pub async fn is_approval_current(
    store: &Store,
    permit: &DispatchPermit,
    checkpoint: &BotCheckpointState,
) -> EngineResult<bool> {
    let assistant = store
        .get_assistant(permit.user_id, permit.assistant_id)
        .await?;
    if assistant.assistant.version != checkpoint.assistant_version {
        return Ok(false);
    }
    let head_seq = store
        .latest_committed_canonical_seq(permit.thread_id)
        .await?;
    Ok(head_seq == checkpoint.thread_head_seq)
}

/// Evaluates mutation tracking, recovery, uncertain-effect blocking, and
/// version-bound approval for a Bot tool invocation before dispatch.
pub async fn prepare_bot_tool_effect(
    ctx: &ToolRuntimeContext,
    permit: &DispatchPermit,
    call: ToolCall<'_>,
) -> EngineResult<BotEffectOutcome> {
    let ToolCall {
        round_id,
        call_id,
        name: tool_name,
        args,
        policy,
        resume,
    } = call;
    let store = &ctx.store;
    if tool_name == "bot_message" {
        return Ok(BotEffectOutcome::ExecuteDirect { retry_safe: false });
    }
    if is_read_only_bot_tool(tool_name, args, policy) {
        let retry_safe = policy.is_some_and(|p| p.retry_safe);
        return Ok(BotEffectOutcome::ExecuteDirect { retry_safe });
    }

    let occurrence = format!("{}/{call_id}", round_id.as_str());
    let consent_required = bot_action_requires_approval(tool_name, policy);

    if let Some(lookup) = store
        .find_run_effect(permit.run_id, &occurrence, tool_name, args)
        .await?
    {
        if !lookup.matches {
            return Ok(BotEffectOutcome::Reused(ToolResult {
                output: "A recorded effect for this tool call has different tool or arguments; refusing to replay against a different target.".to_owned(),
                not_executed: true,
                ..Default::default()
            }));
        }
        match lookup.effect.state {
            EffectState::Confirmed => {
                let output = lookup
                    .effect
                    .result
                    .and_then(|v| {
                        v.get("output")
                            .and_then(Value::as_str)
                            .map(ToOwned::to_owned)
                    })
                    .unwrap_or_default();
                return Ok(BotEffectOutcome::Reused(ToolResult {
                    output,
                    ..Default::default()
                }));
            }
            EffectState::Uncertain | EffectState::Dispatched => {
                // Check if already acknowledged by human.
                let already_acked = lookup
                    .effect
                    .result
                    .as_ref()
                    .and_then(|v| v.get("uncertain_ack").and_then(Value::as_bool))
                    .unwrap_or(false);
                if already_acked {
                    let output = lookup
                        .effect
                        .result
                        .and_then(|v| {
                            v.get("output")
                                .and_then(Value::as_str)
                                .map(ToOwned::to_owned)
                        })
                        .unwrap_or_else(uncertain_ack_message);
                    return Ok(BotEffectOutcome::Reused(ToolResult {
                        output,
                        ..Default::default()
                    }));
                }

                // Attempt occurrence-keyed workspace Job recovery for `exec`.
                if tool_name == "exec"
                    && let Some(ws) = &ctx.workspace
                    && let Some(recovered) =
                        recover_exec_by_occurrence(ws, permit, round_id, call_id).await
                {
                    let val = json!({ "output": recovered.output });
                    store
                        .finish_run_effect(
                            permit.run_id,
                            permit.attempt,
                            &occurrence,
                            EffectState::Confirmed,
                            &val,
                        )
                        .await
                        .map_err(|e| EngineError::DispatchFatal(e.to_string()))?;
                    return Ok(BotEffectOutcome::Reused(recovered));
                }

                // Did human just acknowledge this uncertain checkpoint?
                if let Some(cp) = resume
                    && cp.round_id == *round_id
                    && cp.call_id == call_id
                    && cp.answer.as_deref() == Some("verified")
                {
                    let msg = uncertain_ack_message();
                    let val = json!({ "output": msg, "uncertain_ack": true });
                    store
                        .finish_run_effect(
                            permit.run_id,
                            permit.attempt,
                            &occurrence,
                            EffectState::Uncertain,
                            &val,
                        )
                        .await
                        .map_err(|e| EngineError::DispatchFatal(e.to_string()))?;
                    return Ok(BotEffectOutcome::Reused(ToolResult {
                        output: msg,
                        ..Default::default()
                    }));
                }

                // Park with verification card naming the action and limited details.
                let prompt = uncertain_prompt(tool_name, args);
                park_bot_run(ctx, permit, call, prompt).await?;
                return Err(EngineError::RunParked);
            }
        }
    }

    // Identical requests in the same run stay blocked even under a new tool-call ID.
    let open = store
        .has_open_run_effect(
            permit.run_id,
            tool_name,
            args,
            permit.is_bot() && ochi_workspace::scope::is_ordinary_computation_tool(tool_name),
        )
        .await?;
    if open {
        return Ok(BotEffectOutcome::Reused(ToolResult {
            output: format!(
                "The outcome of an earlier {tool_name} call with these arguments is unknown; check it with a read-only observation and continue any independent work."
            ),
            not_executed: true,
            ..Default::default()
        }));
    }

    if consent_required {
        let matching_resume = resume.filter(|cp| cp.round_id == *round_id && cp.call_id == call_id);
        let Some(cp) = matching_resume else {
            park_bot_run(ctx, permit, call, approval_prompt(call, false)).await?;
            return Err(EngineError::RunParked);
        };
        if cp.answer.as_deref() != Some("approve") {
            return Ok(BotEffectOutcome::Reused(ToolResult {
                output: "Action declined by the user. It did not run.".to_owned(),
                not_executed: true,
                ..Default::default()
            }));
        }
        if !is_approval_current(store, permit, cp).await? {
            park_bot_run(ctx, permit, call, approval_prompt(call, true)).await?;
            return Err(EngineError::RunParked);
        }
    }

    Ok(BotEffectOutcome::ExecuteGuarded { occurrence })
}

/// Attempts occurrence-keyed Job recovery on the Bot's Computer when an `exec`
/// effect was left in `dispatched` or `uncertain` state.
pub async fn recover_exec_by_occurrence(
    workspace: &WorkspaceManager,
    permit: &DispatchPermit,
    round_id: &RoundId,
    call_id: &str,
) -> Option<ToolResult> {
    let scope = permit.to_run_scope(round_id, call_id);
    // Recovery is best-effort: without a receipt the effect stays uncertain.
    workspace
        .lookup_job_by_occurrence(&scope, &scope.occurrence)
        .await
        .unwrap_or_else(|err| {
            warn!(run_id = %permit.run_id, error = %err, "exec receipt lookup failed");
            None
        })
}

/// Cancels expired parked Bot waits with a settled `DecisionOutcome::Expired`
/// receipt, updates live [`RunHub`] subscribers when given, and queues any
/// correlated peer delivery reply.
pub async fn expire_parked_bot_waits(
    store: &Store,
    traces: &TraceBridge,
    wake_tx: &mpsc::UnboundedSender<ThreadId>,
    hub: Option<&RunHub>,
) -> EngineResult<u64> {
    let mut expired_count = 0_u64;
    for (attempt, run) in store.list_expired_bot_waits(32).await? {
        let mut decisions = run.decisions;
        if let RunPhase::WaitingUser { prompt } = run.phase {
            decisions.push(RunDecision {
                checkpoint_id: prompt.checkpoint_id,
                kind: prompt.kind,
                question: prompt.question,
                options: prompt.options,
                answer: None,
                outcome: DecisionOutcome::Expired,
                at: Utc::now(),
                action: prompt.action,
            });
        }

        let completed = store
            .complete_run(CompleteRunInput {
                run_id: run.run_id,
                attempt,
                outcome: &TerminalOutcome::Cancelled {
                    actor: CancelActor::Timeout,
                },
                items: &run.items,
                artifacts: &run.artifacts,
                usage: &run.usage,
                decisions: &decisions,
                final_assistant_text: None,
            })
            .await;
        match completed {
            Ok(finalized) => {
                if let Some(hub) = hub {
                    hub.apply_snapshot(finalized);
                }
                expired_count += 1;
            }
            Err(err) => warn!(run_id = %run.run_id, error = %err, "failed to expire Bot wait"),
        }
    }

    // Also flush any open peer delivery replies whose recipient run reached terminal.
    flush_open_delivery_replies(store, traces, wake_tx).await;
    Ok(expired_count)
}

/// Flushes open `bot_deliveries` whose recipient run has reached a terminal
/// outcome, queuing the correlated reply run in the sender Bot's direct chat.
///
/// Best-effort: failures are logged and the recovery loop retries.
pub async fn flush_open_delivery_replies(
    store: &Store,
    traces: &TraceBridge,
    wake_tx: &mpsc::UnboundedSender<ThreadId>,
) {
    if let Err(err) = queue_open_delivery_replies(store, traces, wake_tx).await {
        warn!(error = %err, "failed to flush open peer replies");
    }
}

async fn queue_open_delivery_replies(
    store: &Store,
    traces: &TraceBridge,
    wake_tx: &mpsc::UnboundedSender<ThreadId>,
) -> EngineResult<()> {
    let open_ids = store.list_open_delivery_replies(32).await?;
    if open_ids.is_empty() {
        return Ok(());
    }
    let resolved = resolve_bot_model(store, traces).await?;
    let admission = DeliveryReplyAdmission {
        model_id: Some(resolved.model.model.id),
        effort: &resolved.effort,
    };

    for delivery_id in open_ids {
        match store.queue_delivery_reply(delivery_id, &admission).await {
            Ok(Some(reply)) => {
                // The queue sweep picks the thread up if the dispatcher is gone.
                let _ = wake_tx.send(reply.thread_id);
                debug!(
                    delivery_id = %delivery_id,
                    reply_run_id = %reply.run.run_id,
                    "queued correlated Bot peer reply"
                );
            }
            Ok(None) => {}
            Err(err) => {
                warn!(delivery_id = %delivery_id, error = %err, "failed to queue peer reply");
            }
        }
    }
    Ok(())
}

/// A message one Bot addresses to another.
#[derive(Debug, Clone, Copy)]
pub struct PeerMessage<'a> {
    pub recipient_id: AssistantId,
    /// Tool-call identity that makes a replayed send idempotent.
    pub occurrence: &'a str,
    pub message: &'a str,
    pub file_ids: &'a [ArtifactId],
}

/// Sends an atomic peer message from a running Bot to another active Bot within
/// the same account, resolving the recipient's Bot model at admission time.
pub async fn send_peer_message(
    ctx: &ToolRuntimeContext,
    permit: &DispatchPermit,
    PeerMessage {
        recipient_id,
        occurrence,
        message,
        file_ids,
    }: PeerMessage<'_>,
) -> EngineResult<(BotDelivery, bool)> {
    if !permit.is_bot() {
        return Err(EngineError::domain(
            ErrorCode::InvalidBotMessage,
            "only Bots may send peer Bot messages",
        ));
    }
    let resolved = resolve_bot_model(&ctx.store, &ctx.traces).await?;
    let sent = ctx
        .store
        .send_bot_message(&SendBotMessageInput {
            user_id: permit.user_id,
            sender_run_id: permit.run_id,
            sender_attempt: permit.attempt,
            sender_assistant_id: permit.assistant_id,
            sender_thread_id: permit.thread_id,
            sender_computer_id: &permit.computer_id,
            sender_hops: permit.hops,
            recipient_id,
            occurrence,
            message,
            timezone: &permit.timezone,
            file_ids,
            model_id: Some(resolved.model.model.id),
            effort: &resolved.effort,
        })
        .await?;

    if sent.created {
        // The queue sweep picks the thread up if the dispatcher is gone.
        let _ = ctx.wake_tx.send(sent.delivery.recipient_thread_id);
    }
    Ok((sent.delivery, sent.created))
}

/// Routes a human message in a Bot group according to Ochi's precedence rules:
/// 1. Explicit `@Name` mentions matching group members (in mention order, deduped).
/// 2. Explicitly addressed reply target (if `reply_to_assistant_id` is a member).
/// 3. Pending question waiting in the group (if any).
/// 4. Unaddressed fallback: all group members.
pub fn route_bot_group_targets(
    message: &str,
    members: &[BotGroupMember],
    reply_to_assistant_id: Option<AssistantId>,
    pending_question_assistant_id: Option<AssistantId>,
) -> Vec<AssistantId> {
    if members.is_empty() {
        return Vec::new();
    }

    // 1. Explicit @mentions
    let lower = message.to_lowercase();
    let mut mentioned: Vec<(usize, AssistantId)> = Vec::new();
    for m in members {
        let needle = format!("@{}", m.name.trim().to_lowercase());
        if needle.len() > 1
            && let Some(pos) = lower.find(&needle)
        {
            mentioned.push((pos, m.assistant_id));
        }
    }
    if !mentioned.is_empty() {
        mentioned.sort_by_key(|(pos, _)| *pos);
        let mut out = Vec::with_capacity(mentioned.len());
        for (_, id) in mentioned {
            if !out.contains(&id) {
                out.push(id);
            }
        }
        return out;
    }

    // 2. Addressed reply
    if let Some(target) = reply_to_assistant_id
        && members.iter().any(|m| m.assistant_id == target)
    {
        return vec![target];
    }

    // 3. Pending waiting question
    if let Some(waiting) = pending_question_assistant_id
        && members.iter().any(|m| m.assistant_id == waiting)
    {
        return vec![waiting];
    }

    // 4. Unaddressed -> all group members
    members.iter().map(|m| m.assistant_id).collect()
}

/// Background maintenance loop for Bot wait expirations and open peer-reply recovery.
pub async fn run_bot_recovery_loop(
    store: Store,
    traces: TraceBridge,
    hub: std::sync::Arc<RunHub>,
    wake_tx: mpsc::UnboundedSender<ThreadId>,
    cancel: CancellationToken,
) {
    let mut ticker = tokio::time::interval(Duration::from_secs(15));
    ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

    loop {
        tokio::select! {
            () = cancel.cancelled() => return,
            _ = ticker.tick() => {
                if let Err(err) = expire_parked_bot_waits(&store, &traces, &wake_tx, Some(&hub)).await {
                    warn!(error = %err, "bot wait expiry/recovery scan failed");
                }
            }
        }
    }
}

fn format_approval_question(tool_name: &str) -> String {
    format!("{tool_name} requires your approval before it runs.")
}

fn format_uncertain_question(tool_name: &str) -> String {
    format!(
        "The previous {tool_name} action was dispatched, but its outcome could not be confirmed. Verify whether it completed, then continue or stop."
    )
}

/// Builds the structured, redacted action shown by an approval or
/// unknown-outcome card. Arguments stay complete so the user can inspect every
/// value; credential-bearing keys and tokens are replaced before shipping.
fn wait_action(tool_name: &str, args: &Value) -> WaitAction {
    WaitAction {
        tool: tool_name.to_owned(),
        arguments: ochi_llm::trace::redact_tool_arguments(args),
    }
}

fn uncertain_ack_message() -> String {
    "The user acknowledged the unknown outcome. This action may have run. Do not repeat it automatically. Check the result with a read-only observation if available, and continue any independent work.".to_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn route_bot_group_precedence() {
        let now = Utc::now();
        let a1 = AssistantId::new_v4();
        let a2 = AssistantId::new_v4();
        let a3 = AssistantId::new_v4();
        let members = vec![
            BotGroupMember {
                assistant_id: a1,
                name: "Alpha".to_owned(),
                avatar: String::new(),
                joined_at: now,
            },
            BotGroupMember {
                assistant_id: a2,
                name: "Beta".to_owned(),
                avatar: String::new(),
                joined_at: now,
            },
            BotGroupMember {
                assistant_id: a3,
                name: "Gamma".to_owned(),
                avatar: String::new(),
                joined_at: now,
            },
        ];

        // 1. Explicit @mentions beat addressed reply & pending waiter (in mention order).
        assert_eq!(
            route_bot_group_targets(
                "Hey @Gamma and @Alpha please check",
                &members,
                Some(a2),
                Some(a2)
            ),
            vec![a3, a1]
        );
        // 2. Addressed reply beats pending waiter.
        assert_eq!(
            route_bot_group_targets("Looks good", &members, Some(a2), Some(a3)),
            vec![a2]
        );
        // 3. Pending waiter beats broadcast.
        assert_eq!(
            route_bot_group_targets("Yes, proceed", &members, None, Some(a3)),
            vec![a3]
        );
        // 4. Unaddressed message goes to all members.
        assert_eq!(
            route_bot_group_targets("Status update everyone?", &members, None, None),
            vec![a1, a2, a3]
        );
    }

    #[test]
    fn approval_prompt_exposes_complete_redacted_arguments() {
        let round_id = RoundId::from_raw("round-1");
        let args = json!({
            "path": "/tmp/report.csv",
            "nested": { "api_key": "secret-value", "keep": true },
            "items": [{ "password": "hunter2" }],
            "command": "curl -H 'Authorization: Bearer abcdef123456'",
            "description": "task-1234567890 Bearer ",
            "content": "a".repeat(1024),
        });
        let call = ToolCall {
            round_id: &round_id,
            call_id: "call-1",
            name: "exec",
            args: &args,
            policy: None,
            resume: None,
        };
        let prompt = approval_prompt(call, false);
        let Some(action) = prompt.action else {
            panic!("approval requires an action")
        };
        assert_eq!(action.tool, "exec");
        assert_eq!(action.arguments["path"], "/tmp/report.csv");
        assert_eq!(action.arguments["nested"]["api_key"], "[REDACTED]");
        assert_eq!(action.arguments["nested"]["keep"], true);
        assert_eq!(action.arguments["items"][0]["password"], "[REDACTED]");
        assert_eq!(action.arguments["description"], args["description"]);
        assert_eq!(action.arguments["content"], args["content"]);
        assert_eq!(
            action.arguments["command"],
            "curl -H 'Authorization: Bearer [REDACTED]'"
        );
    }

    #[test]
    fn uncertain_prompt_names_its_tool() {
        let prompt = uncertain_prompt("web_fetch", &json!({"url": "https://example.com"}));
        assert_eq!(prompt.kind, WaitKind::Uncertain);
        assert_eq!(
            prompt.action.as_ref().map(|action| action.tool.as_str()),
            Some("web_fetch")
        );
        assert!(!prompt.question.contains("https://example.com"));
    }
}
