//! Runs repository: enqueue, attempt-guarded claim, checkpoint, and terminal completion.

use chrono::{DateTime, Utc};
use ochi_protocol::api::RunSnapshotDto;
use ochi_protocol::domain::{
    ArtifactDto, CancelActor, DecisionOutcome, MessageRole, RunDecision, RunItem, RunOrigin,
    RunPhase, RunStatus, TerminalOutcome, TokenUsage, WaitingPrompt,
};
use ochi_protocol::i18n::ErrorCode;
use ochi_protocol::ids::{
    ArtifactId, AssistantId, CheckpointId, MessageId, ModelId, RoundId, RunId, ThreadId, UserId,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sqlx::types::Json;
use sqlx::{FromRow, Postgres, Row, Transaction};

use crate::Store;
use crate::error::{StoreError, StoreResult};
use crate::messages::NewMessage;

/// Parameters for enqueuing a durable turn into a thread.
#[derive(Debug, Clone)]
pub struct EnqueueRunInput {
    pub user_id: UserId,
    pub thread_id: ThreadId,
    pub assistant_id: Option<AssistantId>,
    pub message: String,
    pub origin: RunOrigin,
    pub background: bool,
    pub model_id: Option<ModelId>,
    pub effort: String,
    pub attachment_ids: Vec<ArtifactId>,
    pub timezone: String,
}

/// Options that apply to the submitted turn and its visible user message.
#[derive(Debug, Clone, Copy, Default)]
pub struct TurnOptions {
    pub edit_message_id: Option<MessageId>,
    pub retry_run_id: Option<RunId>,
    pub prioritize: bool,
    pub save_model_selection: bool,
}

/// Claimed run record with its incremented `attempt` fencing token and pending input.
#[derive(Debug, Clone)]
pub struct ClaimedRun {
    pub snapshot: RunSnapshotDto,
    pub attempt: i64,
    pub pending_message: Option<String>,
    pub pending_attachment_ids: Vec<ArtifactId>,
}

/// Checkpoint payload written periodically during a running turn.
#[derive(Debug, Clone)]
pub struct RunCheckpointUpdate<'a> {
    pub run_id: RunId,
    pub attempt: i64,
    pub phase: &'a RunPhase,
    pub items: &'a [RunItem],
    pub artifacts: &'a [ArtifactDto],
    pub usage: &'a TokenUsage,
    pub decisions: &'a [RunDecision],
    pub checkpoint: Option<&'a Value>,
    pub computer_granted: bool,
    pub holds_thread: bool,
}

/// Durable checkpoint state stored in `runs.checkpoint` when a Bot run parks.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BotCheckpointState {
    pub checkpoint_id: CheckpointId,
    pub round_id: RoundId,
    pub call_id: String,
    pub assistant_version: i64,
    pub thread_head_seq: i64,
    pub expires_at: DateTime<Utc>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub answer: Option<String>,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct BotProgress {
    pub round: usize,
    pub remaining: usize,
    pub staged_seq: i64,
    pub finish_only: bool,
    pub replan: bool,
    #[serde(flatten)]
    pub wait: Option<BotCheckpointState>,
}

/// The parked run row a Bot checkpoint answer applies to.
#[derive(FromRow)]
struct ParkedBotRun {
    status: RunStatus,
    waiting_prompt: Option<Json<WaitingPrompt>>,
    decisions: Json<Vec<RunDecision>>,
}

/// Terminal completion payload written atomically when a run finishes.
#[derive(Debug, Clone)]
pub struct CompleteRunInput<'a> {
    pub run_id: RunId,
    pub attempt: i64,
    pub outcome: &'a TerminalOutcome,
    pub items: &'a [RunItem],
    pub artifacts: &'a [ArtifactDto],
    pub usage: &'a TokenUsage,
    pub decisions: &'a [RunDecision],
    pub final_assistant_text: Option<&'a str>,
}

/// Result of requesting cancellation against the current, owned run row.
#[derive(Debug)]
pub enum RunCancellation {
    /// The run was already terminal and was left as recorded.
    AlreadyTerminal(RunSnapshotDto),
    /// A queued or parked run was cancelled without an executor.
    Cancelled(RunSnapshotDto),
    /// The current executor must observe the request and finish the run.
    Cancelling {
        snapshot: RunSnapshotDto,
        actor: CancelActor,
    },
}

/// A run together with the fencing token its next write must present.
#[derive(FromRow)]
struct Attempted {
    attempt: i64,
    #[sqlx(flatten)]
    snapshot: RunSnapshotDto,
}

pub(crate) const RUN_SELECT_COLUMNS: &str = "
    id AS run_id,
    thread_id,
    assistant_id,
    status,
    origin,
    origin_id,
    origin_name,
    sender_id,
    background,
    holds_thread,
    attempt,
    seq,
    model_id,
    NULLIF(model_name, '') AS model_name,
    NULLIF(effort, '') AS effort,
    computer_granted,
    resource,
    cancel_actor,
    error_code,
    error_message,
    error_params,
    items,
    artifacts,
    usage,
    waiting_prompt,
    decisions,
    created_at,
    updated_at
";

impl Store {
    /// Durably enqueues a run and its pending input payload inside a single transaction.
    pub async fn enqueue_run(&self, input: EnqueueRunInput) -> StoreResult<RunSnapshotDto> {
        let mut tx = self.pool.begin().await?;
        let snapshot = Self::enqueue_run_tx(&mut tx, &input).await?;
        tx.commit().await?;
        self.thread_changed(input.thread_id);
        Ok(snapshot)
    }

    /// Atomically archives a superseded tail and enqueues the replacement runs and
    /// visible user message. A single run owns the message; group fanout shares one
    /// conversation-level user message.
    pub async fn enqueue_turn_with_user_message(
        &self,
        runs: &[EnqueueRunInput],
        thread_id: ThreadId,
        content: &str,
        attachments: &[ArtifactDto],
        options: TurnOptions,
    ) -> StoreResult<Vec<RunSnapshotDto>> {
        let mut tx = self.pool.begin().await?;
        Self::archive_revision_tail_tx(
            &mut tx,
            thread_id,
            options.edit_message_id,
            options.retry_run_id,
        )
        .await?;
        let mut snapshots = Vec::with_capacity(runs.len());
        for input in runs {
            snapshots.push(Self::enqueue_run_tx(&mut tx, input).await?);
        }
        if options.prioritize && !snapshots.is_empty() {
            let ids: Vec<_> = snapshots.iter().map(|run| run.run_id).collect();
            sqlx::query("UPDATE runs SET queue_priority = true WHERE id = ANY($1)")
                .bind(ids)
                .execute(&mut *tx)
                .await?;
        }
        let linked_run_id = if snapshots.len() == 1 {
            Some(snapshots[0].run_id)
        } else {
            None
        };
        Self::append_message_tx(
            &mut tx,
            NewMessage {
                thread_id,
                run_id: linked_run_id,
                sender_assistant_id: None,
                role: MessageRole::User,
                content,
                model_id: None,
                model_name: "",
                effort: "",
                attachments,
            },
        )
        .await?;
        if options.save_model_selection
            && let Some(input) = runs.first()
        {
            sqlx::query(
                "UPDATE threads SET model_id = $2, effort = $3, version = version + 1
                 WHERE id = $1 AND (model_id, effort) IS DISTINCT FROM ($2, $3)",
            )
            .bind(thread_id)
            .bind(input.model_id)
            .bind(&input.effort)
            .execute(&mut *tx)
            .await?;
        }
        tx.commit().await?;
        self.thread_changed(thread_id);
        Ok(snapshots)
    }

    /// Enqueues a run and its pending input inside a caller-owned transaction so
    /// routine triggers and Bot deliveries commit atomically with their run.
    pub(crate) async fn enqueue_run_tx(
        tx: &mut Transaction<'_, Postgres>,
        input: &EnqueueRunInput,
    ) -> StoreResult<RunSnapshotDto> {
        // Verify thread ownership.
        let owned: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM threads WHERE id = $1 AND user_id = $2)",
        )
        .bind(input.thread_id)
        .bind(input.user_id)
        .fetch_one(&mut **tx)
        .await?;
        if !owned {
            return Err(StoreError::NotFound);
        }

        let run_id = RunId::new_v7();
        let origin = input.origin.columns();
        let holds_thread = !input.background;

        let snapshot = sqlx::query_as::<_, RunSnapshotDto>(&format!(
            "INSERT INTO runs (
                 id, thread_id, assistant_id, status, origin, origin_id, origin_name,
                 sender_id, background, holds_thread, model_id, model_name, effort, timezone
             ) VALUES (
                 $1, $2, $3, 'queued'::run_status, $4::run_origin, $5, $6,
                 $7, $8, $9, $10, COALESCE((SELECT name FROM models WHERE id = $10), ''), $11, $12
             )
             RETURNING {RUN_SELECT_COLUMNS}"
        ))
        .bind(run_id)
        .bind(input.thread_id)
        .bind(input.assistant_id)
        .bind(origin.origin)
        .bind(origin.origin_id)
        .bind(origin.origin_name)
        .bind(origin.sender_id)
        .bind(input.background)
        .bind(holds_thread)
        .bind(input.model_id)
        .bind(&input.effort)
        .bind(&input.timezone)
        .fetch_one(&mut **tx)
        .await?;

        sqlx::query(
            "INSERT INTO run_inputs (
                 run_id, user_id, thread_id, message, model_id, effort, attachment_ids, timezone
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)",
        )
        .bind(run_id)
        .bind(input.user_id)
        .bind(input.thread_id)
        .bind(&input.message)
        .bind(input.model_id)
        .bind(&input.effort)
        .bind(Json(&input.attachment_ids))
        .bind(&input.timezone)
        .execute(&mut **tx)
        .await?;

        Ok(snapshot)
    }

    /// Claims the next queued run for `thread_id`, advancing `attempt` so stale
    /// executions cannot overwrite newer state. Priority turns go first, then
    /// human/group turns, then background or peer work for the requested slot.
    pub async fn claim_next_run(
        &self,
        thread_id: ThreadId,
        background: bool,
    ) -> StoreResult<Option<ClaimedRun>> {
        let mut tx = self.pool.begin().await?;

        // For foreground runs, enforce single-slot occupancy before claiming.
        if !background {
            let slot_busy: bool = sqlx::query_scalar(
                "SELECT EXISTS(
                     SELECT 1 FROM runs
                     WHERE thread_id = $1 AND holds_thread
                       AND status IN ('running','cancelling','waiting_user','waiting_resource')
                 )",
            )
            .bind(thread_id)
            .fetch_one(&mut *tx)
            .await?;
            if slot_busy {
                return Ok(None);
            }
        }

        let candidate: Option<RunId> = sqlx::query_scalar(
            "SELECT id FROM runs
             WHERE thread_id = $1 AND status = 'queued'::run_status AND background = $2
             ORDER BY queue_priority DESC, (origin IN ('human', 'handoff', 'group')) DESC,
                      created_at ASC, id ASC
             LIMIT 1
             FOR UPDATE",
        )
        .bind(thread_id)
        .bind(background)
        .fetch_optional(&mut *tx)
        .await?;

        let Some(run_id) = candidate else {
            return Ok(None);
        };

        let claimed = sqlx::query_as::<_, Attempted>(&format!(
            "UPDATE runs
             SET status = 'running'::run_status,
                 holds_thread = $2,
                 attempt = attempt + 1,
                 seq = seq + 1,
                 updated_at = now()
             WHERE id = $1 AND status = 'queued'::run_status
             RETURNING attempt, {RUN_SELECT_COLUMNS}"
        ))
        .bind(run_id)
        .bind(!background)
        .fetch_optional(&mut *tx)
        .await
        .map_err(|e| StoreError::map_unique_violation(e, ErrorCode::ThreadBusy))?
        .ok_or(StoreError::Conflict(ErrorCode::ThreadBusy))?;

        let input = sqlx::query_as::<_, (String, Json<Vec<ArtifactId>>)>(
            "SELECT message, attachment_ids FROM run_inputs WHERE run_id = $1
             UNION ALL
             SELECT content, '[]'::jsonb FROM messages
             WHERE run_id = $1 AND role = 'user' AND NOT archived
               AND NOT EXISTS (SELECT FROM run_inputs WHERE run_id = $1)",
        )
        .bind(run_id)
        .fetch_optional(&mut *tx)
        .await?;
        let (pending_message, pending_attachment_ids) = match input {
            Some((message, Json(attachment_ids))) => (Some(message), attachment_ids),
            None => (None, Vec::new()),
        };

        tx.commit().await?;
        self.thread_changed(thread_id);
        Ok(Some(ClaimedRun {
            snapshot: claimed.snapshot,
            attempt: claimed.attempt,
            pending_message,
            pending_attachment_ids,
        }))
    }

    pub async fn release_unstarted_claim(&self, run_id: RunId, attempt: i64) -> StoreResult<()> {
        let thread = sqlx::query_scalar(
            "UPDATE runs SET status = 'queued', holds_thread = false,
                    seq = seq + 1, updated_at = now()
             WHERE id = $1 AND attempt = $2 AND status = 'running' RETURNING thread_id",
        )
        .bind(run_id)
        .bind(attempt)
        .fetch_optional(&self.pool)
        .await?;
        if let Some(thread_id) = thread {
            self.thread_changed(thread_id);
        }
        Ok(())
    }

    /// Serializes cancellation with claiming, parking, and finishing the owned run.
    pub async fn request_run_cancellation(
        &self,
        user_id: UserId,
        run_id: RunId,
        actor: CancelActor,
    ) -> StoreResult<RunCancellation> {
        let mut tx = self.pool.begin().await?;
        let Attempted { attempt, snapshot } = sqlx::query_as(&format!(
            "SELECT attempt, {RUN_SELECT_COLUMNS} FROM runs
             WHERE id = $1 AND thread_id IN (SELECT id FROM threads WHERE user_id = $2)
             FOR UPDATE"
        ))
        .bind(run_id)
        .bind(user_id)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or(StoreError::NotFound)?;

        let thread_id = snapshot.thread_id;
        let result = match snapshot.phase {
            RunPhase::Terminal { .. } => RunCancellation::AlreadyTerminal(snapshot),
            RunPhase::Cancelling { actor } => RunCancellation::Cancelling { snapshot, actor },
            RunPhase::Queued | RunPhase::WaitingUser { .. }
                if snapshot.phase == RunPhase::Queued || !snapshot.holds_thread =>
            {
                let cancelled = Self::complete_run_tx(
                    &mut tx,
                    CompleteRunInput {
                        run_id,
                        attempt,
                        outcome: &TerminalOutcome::Cancelled { actor },
                        items: &snapshot.items,
                        artifacts: &snapshot.artifacts,
                        usage: &snapshot.usage,
                        decisions: &snapshot.decisions,
                        final_assistant_text: None,
                    },
                )
                .await?;
                RunCancellation::Cancelled(cancelled)
            }
            _ => {
                let snapshot = sqlx::query_as(&format!(
                    "UPDATE runs SET status = 'cancelling', cancel_actor = $2,
                         waiting_prompt = NULL, resource = '', seq = seq + 1, updated_at = now()
                     WHERE id = $1 RETURNING {RUN_SELECT_COLUMNS}"
                ))
                .bind(run_id)
                .bind(actor)
                .fetch_one(&mut *tx)
                .await?;
                RunCancellation::Cancelling { snapshot, actor }
            }
        };

        tx.commit().await?;
        self.thread_changed(thread_id);
        Ok(result)
    }

    /// Persists an attempt-guarded checkpoint for a running or waiting run.
    pub async fn checkpoint_run(
        &self,
        update: RunCheckpointUpdate<'_>,
    ) -> StoreResult<RunSnapshotDto> {
        self.checkpoint_at(update, 0).await
    }

    pub async fn checkpoint_snapshot(
        &self,
        snapshot: &RunSnapshotDto,
        attempt: i64,
        checkpoint: Option<&Value>,
    ) -> StoreResult<RunSnapshotDto> {
        self.checkpoint_at(
            RunCheckpointUpdate {
                run_id: snapshot.run_id,
                attempt,
                phase: &snapshot.phase,
                items: &snapshot.items,
                artifacts: &snapshot.artifacts,
                usage: &snapshot.usage,
                decisions: &snapshot.decisions,
                checkpoint,
                computer_granted: snapshot.computer_granted,
                holds_thread: snapshot.holds_thread,
            },
            snapshot.seq,
        )
        .await
    }

    async fn checkpoint_at(
        &self,
        update: RunCheckpointUpdate<'_>,
        seq: i64,
    ) -> StoreResult<RunSnapshotDto> {
        let status = update.phase.status();
        let (resource, cancel_actor, waiting_prompt) = match update.phase {
            RunPhase::WaitingUser { prompt } => ("", None, Some(Json(prompt))),
            RunPhase::WaitingResource { resource } => (resource.as_str(), None, None),
            RunPhase::Cancelling { actor } => ("", Some(*actor), None),
            _ => ("", None, None),
        };

        let snapshot: RunSnapshotDto = sqlx::query_as(&format!(
            "UPDATE runs
             SET status = $3::run_status,
                 seq = GREATEST(seq + 1, $14),
                 resource = $4,
                 cancel_actor = COALESCE($5, ''),
                 waiting_prompt = $6,
                 items = $7,
                 artifacts = $8,
                 usage = $9,
                 decisions = $10,
                 checkpoint = CASE WHEN $11::jsonb ? 'checkpoint_id'
                                   THEN COALESCE(checkpoint, '{{}}'::jsonb) || $11
                                   ELSE COALESCE($11, checkpoint) END,
                 computer_granted = $12,
                 holds_thread = $13,
                 updated_at = now()
             WHERE id = $1 AND attempt = $2
               AND status IN ('running','waiting_user','waiting_resource')
             RETURNING {RUN_SELECT_COLUMNS}"
        ))
        .bind(update.run_id)
        .bind(update.attempt)
        .bind(status)
        .bind(resource)
        .bind(cancel_actor)
        .bind(waiting_prompt)
        .bind(Json(update.items))
        .bind(Json(update.artifacts))
        .bind(Json(update.usage))
        .bind(Json(update.decisions))
        .bind(update.checkpoint)
        .bind(update.computer_granted)
        .bind(update.holds_thread)
        .bind(seq)
        .fetch_optional(&self.pool)
        .await?
        .ok_or(StoreError::Conflict(ErrorCode::Conflict))?;
        self.thread_changed(snapshot.thread_id);
        Ok(snapshot)
    }

    /// Transitions a run into a terminal outcome, clearing any pending `run_inputs`
    /// row, publishing its optional assistant projection, and touching `threads.updated_at`
    /// atomically.
    pub async fn complete_run(&self, input: CompleteRunInput<'_>) -> StoreResult<RunSnapshotDto> {
        let mut tx = self.pool.begin().await?;
        let snapshot = Self::complete_run_tx(&mut tx, input).await?;
        tx.commit().await?;
        self.thread_changed(snapshot.thread_id);
        Ok(snapshot)
    }

    /// Finishes the current attempt, honoring a cancellation recorded while the
    /// executor was finishing and returning any terminal outcome already committed.
    pub async fn finish_claimed_run(
        &self,
        input: CompleteRunInput<'_>,
    ) -> StoreResult<RunSnapshotDto> {
        self.finish_claimed_run_at(input, 0).await
    }

    pub async fn finish_claimed_run_at(
        &self,
        input: CompleteRunInput<'_>,
        seq: i64,
    ) -> StoreResult<RunSnapshotDto> {
        let mut tx = self.pool.begin().await?;
        let current = sqlx::query_as::<_, RunSnapshotDto>(&format!(
            "SELECT {RUN_SELECT_COLUMNS} FROM runs WHERE id = $1 AND attempt = $2 FOR UPDATE"
        ))
        .bind(input.run_id)
        .bind(input.attempt)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or(StoreError::Conflict(ErrorCode::Conflict))?;
        let snapshot = match current.phase {
            RunPhase::Terminal { .. } => current,
            RunPhase::Queued => return Err(StoreError::Conflict(ErrorCode::Conflict)),
            RunPhase::Cancelling { actor } => {
                // A wait answer may have committed immediately before cancellation.
                let decisions = if current.decisions.len() > input.decisions.len() {
                    &current.decisions
                } else {
                    input.decisions
                };
                Self::complete_run_at_tx(
                    &mut tx,
                    CompleteRunInput {
                        outcome: &TerminalOutcome::Cancelled { actor },
                        final_assistant_text: None,
                        decisions,
                        ..input
                    },
                    seq,
                )
                .await?
            }
            _ => Self::complete_run_at_tx(&mut tx, input, seq).await?,
        };
        tx.commit().await?;
        self.thread_changed(snapshot.thread_id);
        Ok(snapshot)
    }

    async fn complete_run_tx(
        tx: &mut Transaction<'_, Postgres>,
        input: CompleteRunInput<'_>,
    ) -> StoreResult<RunSnapshotDto> {
        Self::complete_run_at_tx(tx, input, 0).await
    }

    async fn complete_run_at_tx(
        tx: &mut Transaction<'_, Postgres>,
        input: CompleteRunInput<'_>,
        seq: i64,
    ) -> StoreResult<RunSnapshotDto> {
        let (status, cancel_actor, error_code, error_message, error_params) = match input.outcome {
            TerminalOutcome::Completed => (RunStatus::Completed, None, None, None, None),
            TerminalOutcome::Cancelled { actor } => {
                (RunStatus::Cancelled, Some(*actor), None, None, None)
            }
            TerminalOutcome::Failed {
                code,
                message,
                params,
            } => (
                RunStatus::Failed,
                None,
                Some(*code),
                Some(message.as_str()),
                params.as_ref().map(Json),
            ),
            TerminalOutcome::Interrupted { code, message } => (
                RunStatus::Interrupted,
                None,
                Some(*code),
                Some(message.as_str()),
                None,
            ),
        };

        let snapshot = sqlx::query_as::<_, RunSnapshotDto>(&format!(
            "UPDATE runs
             SET status = $3::run_status,
                 seq = GREATEST(seq + 1, $12),
                 holds_thread = false,
                 computer_granted = false,
                 waiting_prompt = NULL,
                 resource = '',
                 cancel_actor = COALESCE($4, ''),
                 error_code = COALESCE($5, ''),
                 error_message = $6,
                 error_params = $7,
                 items = $8,
                 artifacts = $9,
                 usage = $10,
                 decisions = $11,
                 updated_at = now()
             WHERE id = $1 AND attempt = $2
               AND status NOT IN ('completed','cancelled','failed','interrupted')
             RETURNING {RUN_SELECT_COLUMNS}"
        ))
        .bind(input.run_id)
        .bind(input.attempt)
        .bind(status)
        .bind(cancel_actor)
        .bind(error_code)
        .bind(error_message)
        .bind(error_params)
        .bind(Json(input.items))
        .bind(Json(input.artifacts))
        .bind(Json(input.usage))
        .bind(Json(input.decisions))
        .bind(seq)
        .fetch_optional(&mut **tx)
        .await?
        .ok_or(StoreError::Conflict(ErrorCode::Conflict))?;

        // Consume any leftover queued input row for this run.
        sqlx::query("DELETE FROM run_inputs WHERE run_id = $1")
            .bind(input.run_id)
            .execute(&mut **tx)
            .await?;

        if matches!(input.outcome, TerminalOutcome::Completed) && !snapshot.background {
            Self::publish_staged_tx(tx, snapshot.thread_id, input.run_id).await?;
        } else {
            Self::archive_staged_tx(tx, snapshot.thread_id, input.run_id).await?;
        }

        // Publish visible assistant message projection when non-empty prose was produced.
        if let Some(content) = input.final_assistant_text {
            sqlx::query(
                "INSERT INTO messages (
                     thread_id, run_id, sender_assistant_id, role, content, model_id, model_name, effort, attachments
                 ) VALUES ($1, $2, $3, 'assistant'::message_role, $4, $5, $6, $7, $8)
                 ON CONFLICT (run_id) WHERE role = 'assistant' AND run_id IS NOT NULL
                 DO UPDATE SET content = EXCLUDED.content,
                               attachments = EXCLUDED.attachments,
                               sender_assistant_id = COALESCE(EXCLUDED.sender_assistant_id, messages.sender_assistant_id)",
            )
            .bind(snapshot.thread_id)
            .bind(input.run_id)
            .bind(snapshot.assistant_id)
            .bind(content)
            .bind(snapshot.model_id)
            .bind(snapshot.model_name.as_deref().unwrap_or(""))
            .bind(snapshot.effort.as_deref().unwrap_or(""))
            .bind(Json(input.artifacts))
            .execute(&mut **tx)
            .await?;
        }

        // Touch thread updated_at so `history_revision` advances atomically.
        sqlx::query("UPDATE threads SET updated_at = now() WHERE id = $1")
            .bind(snapshot.thread_id)
            .execute(&mut **tx)
            .await?;

        Ok(snapshot)
    }

    /// The Bot checkpoint stored on a run, if it has one.
    pub async fn bot_checkpoint(&self, run_id: RunId) -> StoreResult<Option<BotProgress>> {
        let checkpoint: Option<Option<Json<BotProgress>>> =
            sqlx::query_scalar("SELECT checkpoint FROM runs WHERE id = $1")
                .bind(run_id)
                .fetch_optional(&self.pool)
                .await?;
        Ok(checkpoint.flatten().map(|Json(state)| state))
    }

    /// Answers a parked Bot checkpoint, recording the settled [`RunDecision`] and
    /// re-queuing the run, or cancelling it when the outcome is `Stopped`.
    pub async fn answer_bot_checkpoint(
        &self,
        user_id: UserId,
        run_id: RunId,
        checkpoint_id: CheckpointId,
        answer: &str,
        outcome: DecisionOutcome,
    ) -> StoreResult<RunSnapshotDto> {
        const NOT_WAITING: StoreError = StoreError::InvalidInput(ErrorCode::RunNotWaiting);

        let mut tx = self.pool.begin().await?;
        let parked = sqlx::query_as::<_, ParkedBotRun>(
            "SELECT r.status, r.waiting_prompt, r.decisions
             FROM runs r
             JOIN threads t ON t.id = r.thread_id
             WHERE r.id = $1 AND t.user_id = $2
             FOR UPDATE OF r",
        )
        .bind(run_id)
        .bind(user_id)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or(StoreError::NotFound)?;

        if parked.status != RunStatus::WaitingUser {
            return Err(NOT_WAITING);
        }
        let Json(prompt) = parked.waiting_prompt.ok_or(NOT_WAITING)?;
        if prompt.checkpoint_id != checkpoint_id {
            return Err(NOT_WAITING);
        }

        let Json(mut decisions) = parked.decisions;
        decisions.push(RunDecision {
            checkpoint_id,
            kind: prompt.kind,
            question: prompt.question,
            options: prompt.options,
            answer: Some(answer.to_owned()),
            outcome,
            at: Utc::now(),
            action: prompt.action,
        });

        if outcome == DecisionOutcome::Stopped {
            let Attempted { attempt, snapshot } = sqlx::query_as(&format!(
                "SELECT {RUN_SELECT_COLUMNS} FROM runs WHERE id = $1"
            ))
            .bind(run_id)
            .fetch_one(&mut *tx)
            .await?;
            Self::complete_run_tx(
                &mut tx,
                CompleteRunInput {
                    run_id,
                    attempt,
                    outcome: &TerminalOutcome::Cancelled {
                        actor: CancelActor::User,
                    },
                    items: &snapshot.items,
                    artifacts: &snapshot.artifacts,
                    usage: &snapshot.usage,
                    decisions: &decisions,
                    final_assistant_text: None,
                },
            )
            .await?;
        } else {
            sqlx::query(
                "UPDATE runs
                 SET status = 'queued'::run_status,
                     holds_thread = false,
                     waiting_prompt = NULL,
                     checkpoint = jsonb_set(checkpoint, '{answer}', to_jsonb($2::text)),
                     checkpoint_answer = $2,
                     decisions = $3,
                     seq = seq + 1,
                     updated_at = now()
                 WHERE id = $1",
            )
            .bind(run_id)
            .bind(answer)
            .bind(Json(&decisions))
            .execute(&mut *tx)
            .await?;
        }
        let snapshot: RunSnapshotDto = sqlx::query_as(&format!(
            "SELECT {RUN_SELECT_COLUMNS} FROM runs WHERE id = $1"
        ))
        .bind(run_id)
        .fetch_one(&mut *tx)
        .await?;
        tx.commit().await?;
        self.thread_changed(snapshot.thread_id);
        Ok(snapshot)
    }

    /// Parked Bot waits whose checkpoint has expired, each with its fencing `attempt`.
    pub async fn list_expired_bot_waits(
        &self,
        limit: i64,
    ) -> StoreResult<Vec<(i64, RunSnapshotDto)>> {
        let rows = sqlx::query(&format!(
            "SELECT {RUN_SELECT_COLUMNS} FROM runs
             WHERE status = 'waiting_user'::run_status
               AND checkpoint IS NOT NULL
               AND (checkpoint ->> 'expires_at')::timestamptz <= now()
             LIMIT $1"
        ))
        .bind(limit)
        .fetch_all(&self.pool)
        .await?;
        // Decoded one by one: an unreadable run must not keep the others parked.
        Ok(rows
            .iter()
            .filter_map(|row| match Attempted::from_row(row) {
                Ok(run) => Some((run.attempt, run.snapshot)),
                Err(error) => {
                    let run_id = row.try_get::<RunId, _>("run_id").ok();
                    tracing::error!(?run_id, %error, "skipping undecodable expired Bot wait");
                    None
                }
            })
            .collect())
    }

    /// Loads a single run snapshot by ID.
    pub async fn get_run(&self, run_id: RunId) -> StoreResult<RunSnapshotDto> {
        let query = format!("SELECT {RUN_SELECT_COLUMNS} FROM runs WHERE id = $1");
        sqlx::query_as(&query)
            .bind(run_id)
            .fetch_optional(&self.pool)
            .await?
            .ok_or(StoreError::NotFound)
    }

    /// Whether any run (of `user_id`, or of anyone) is queued or in flight.
    pub async fn has_unfinished_runs(&self, user_id: Option<UserId>) -> StoreResult<bool> {
        Ok(sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM runs r JOIN threads t ON t.id = r.thread_id
                           WHERE ($1::uuid IS NULL OR t.user_id = $1)
                             AND r.status IN ('queued'::run_status, 'running'::run_status,
                                              'waiting_user'::run_status,
                                              'waiting_resource'::run_status,
                                              'cancelling'::run_status))",
        )
        .bind(user_id)
        .fetch_one(&self.pool)
        .await?)
    }

    /// Number of started, unfinished runs.
    pub async fn count_active_runs(&self) -> StoreResult<i64> {
        Ok(sqlx::query_scalar(
            "SELECT count(*) FROM runs
             WHERE status IN ('running'::run_status, 'waiting_user'::run_status,
                              'waiting_resource'::run_status, 'cancelling'::run_status)",
        )
        .fetch_one(&self.pool)
        .await?)
    }
}
