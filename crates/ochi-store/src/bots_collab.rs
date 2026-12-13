//! Bot collaboration and run-side durability.
//!
//! * **Deliveries** (`bot_deliveries`): one transaction creates the receipt, the recipient's
//!   queued run and its file grants; the same `(sender run, occurrence)` always resolves to
//!   the same receipt, so retried tool calls never double-send.
//! * **Run effects** (`run_effects`): the mutation boundary of non-replayable tool calls
//!   (`dispatched → confirmed | uncertain`), fenced by the run's `attempt`.
//! * **Run instructions** (`run_instructions`): mid-run user steering, applied at safe
//!   boundaries or queued as a follow-up turn after normal completion.
//! * **Bot groups**: membership and bounded transcript helpers over `thread_members`.

use chrono::{DateTime, Utc};
use ochi_protocol::api::{RunInstructionDto, RunSnapshotDto};
use ochi_protocol::domain::{EffectState, RunOrigin, RunStatus};
use ochi_protocol::i18n::ErrorCode;
use ochi_protocol::ids::{
    ArtifactId, AssistantId, ComputerId, DeliveryId, InstructionId, MessageId, ModelId, RunId,
    ThreadId, UserId,
};
use serde_json::{Value, json};
use sqlx::{FromRow, Postgres, Transaction};

use crate::Store;
use crate::error::{StoreError, StoreResult};
use crate::projects::{GrantSource, grant_delivery_files_tx, grant_run_files_tx};
use crate::runs::EnqueueRunInput;

/// A finished delivery whose outcome has not been relayed to its sender yet.
#[derive(FromRow)]
struct FinishedDelivery {
    sender_run_id: RunId,
    sender_id: AssistantId,
    recipient_id: AssistantId,
    recipient_run_id: RunId,
    user_id: UserId,
    sender_thread_id: ThreadId,
    status: RunStatus,
    timezone: String,
    hops: i32,
    result: String,
}

/// Peer chains carry a hop count and stop at this depth.
pub const PEER_HOP_LIMIT: i32 = 100;
/// Longest Bot-to-Bot message, in bytes.
pub const PEER_MESSAGE_MAX_BYTES: usize = 20_000;
/// Most files one delivery or reply may carry.
pub const PEER_FILE_LIMIT: usize = 12;
/// Longest result text copied into a reply run, in characters.
const REPLY_RESULT_MAX_CHARS: usize = 12_000;

/// Most steering instructions one run accepts.
pub const RUN_INSTRUCTION_LIMIT: i64 = 32;
const INSTRUCTION_CONTENT_MAX_BYTES: usize = 32_000;
const INSTRUCTION_KEY_BYTES: std::ops::RangeInclusive<usize> = 8..=120;

const BOT_GROUP_MIN_MEMBERS: usize = 2;
const BOT_GROUP_MAX_MEMBERS: usize = 10;
const GROUP_TRANSCRIPT_ENTRY_CHARS: i32 = 4000;

/// Both sidebar lists derive activity from the visible messages and runs of their own thread.
pub(crate) const BOT_LIST_ACTIVITY_JOINS: &str = r#"
    LEFT JOIN LATERAL (
        SELECT latest.created_at, latest.role, latest.bot_name,
               regexp_replace(
                   regexp_replace(
                       regexp_replace(left(latest.body, 4000),
                           $pattern$(authorization["']?\s*[:=]\s*["']?(?:bearer\s+)?|(?:api[_-]?key|access[_-]?token|refresh[_-]?token|password|secret)["']?\s*[:=]\s*["']?)[^\s,"';}]+$pattern$,
                           $replacement$\1[redacted]$replacement$, 'gi'),
                       $pattern$\mBearer\s+[A-Za-z0-9._~+/=-]{8,}$pattern$, 'Bearer [redacted]', 'gi'),
                   $pattern$\m(?:sk-|ghp_|github_pat_|xox[baprs]-)[A-Za-z0-9_-]{12,}$pattern$,
                   '[redacted-key]', 'g') AS preview
        FROM (
            SELECT m.created_at, m.role, a.name AS bot_name,
                   CASE WHEN m.role = 'user' AND r.origin = 'handoff' THEN
                       regexp_replace(m.content,
                           $pattern$^(.*)\n\nSelected excerpts from another conversation, provided for this request:\n.*$$pattern$,
                           $replacement$\1$replacement$)
                   WHEN m.role = 'user' AND r.origin = 'peer_reply' THEN
                       regexp_replace(m.content, $pattern$^Result for request \S+ \(\w+\)\.\n$pattern$, '')
                   ELSE m.content END AS body
            FROM messages m
            LEFT JOIN runs r ON r.id = m.run_id
            LEFT JOIN assistants a ON a.id = COALESCE(m.sender_assistant_id, r.assistant_id)
                AND a.user_id = t.user_id AND t.kind = 'bot_group' AND m.role = 'assistant'
            WHERE m.thread_id = t.id AND NOT m.archived AND m.role IN ('user', 'assistant')
              AND (btrim(m.content) <> '' OR (t.kind = 'bot_group' AND m.role = 'user'))
              AND (m.role = 'user' OR btrim(m.content) <> '[NO_REPLY]')
              AND (r.origin IS DISTINCT FROM 'group' OR t.kind = 'bot_group')
            ORDER BY m.created_at DESC, m.id DESC LIMIT 1
        ) latest
    ) msg ON true
    LEFT JOIN LATERAL (
        SELECT max(r.updated_at) AS last_run_at,
               (array_agg(r.status ORDER BY array_position(
                   ARRAY['running', 'cancelling', 'waiting_resource', 'waiting_user', 'queued']::run_status[],
                   r.status
               )) FILTER (WHERE r.status IN ('running', 'cancelling', 'waiting_resource', 'waiting_user', 'queued')))[1] AS run_status,
               (array_agg(COALESCE(r.waiting_prompt->>'kind', 'question') ORDER BY r.updated_at DESC, r.id DESC)
                   FILTER (WHERE r.status = 'waiting_user'))[1] AS waiting_kind
        FROM runs r
        WHERE r.thread_id = t.id AND NOT r.archived
          AND (r.origin <> 'group' OR t.kind = 'bot_group')
    ) activity ON true
"#;

/// The [`BotListActivityDto`] columns of [`BOT_LIST_ACTIVITY_JOINS`], except
/// `last_activity_at`, which each list derives from its own owner.
pub(crate) const BOT_LIST_ACTIVITY_COLUMNS: &str = "
    msg.preview AS last_message_preview, msg.role AS last_message_role,
    msg.bot_name AS excerpt_bot_name, activity.run_status, activity.waiting_kind,
    activity.waiting_kind IS NOT NULL AS waiting
";

/// Collapses a preview's whitespace and clips it to 140 characters.
pub(crate) fn tidy_preview(preview: &mut Option<String>) {
    *preview = preview
        .take()
        .map(|body| body.split_whitespace().collect::<Vec<_>>().join(" "))
        .filter(|body| !body.is_empty())
        .map(|body| match body.char_indices().nth(140) {
            Some(_) => format!("{}…", body.chars().take(139).collect::<String>()),
            None => body,
        });
}

const DELIVERY_SELECT_COLUMNS: &str = "
    d.id, d.sender_run_id, d.sender_id, d.recipient_id, d.recipient_run_id, d.response_run_id,
    d.occurrence, rr.thread_id AS recipient_thread_id, d.created_at
";
const DELIVERY_FROM: &str = "FROM bot_deliveries d JOIN runs rr ON rr.id = d.recipient_run_id";

const INSTRUCTION_SELECT_COLUMNS: &str = "
    i.id, i.run_id, i.client_key, i.content, i.canonical_seq, i.queued_run_id, i.created_at
";

const EFFECT_SELECT_COLUMNS: &str =
    "run_id, occurrence, tool, arguments, state, result, updated_at";

/// A delivery receipt linking a sender's tool call to the recipient's run.
#[derive(Debug, Clone, PartialEq, Eq, FromRow)]
pub struct BotDelivery {
    pub id: DeliveryId,
    pub sender_run_id: RunId,
    pub sender_id: AssistantId,
    pub recipient_id: AssistantId,
    pub recipient_run_id: RunId,
    /// The sender's reply run, once the recipient's outcome was relayed back.
    pub response_run_id: Option<RunId>,
    pub occurrence: String,
    pub recipient_thread_id: ThreadId,
    pub created_at: DateTime<Utc>,
}

/// Input for sending one Bot message from a running Bot run.
#[derive(Debug, Clone)]
pub struct SendBotMessageInput<'a> {
    pub user_id: UserId,
    pub sender_run_id: RunId,
    /// The sender run's current `attempt`; a stale attempt cannot send.
    pub sender_attempt: i64,
    pub sender_assistant_id: AssistantId,
    pub sender_thread_id: ThreadId,
    pub sender_computer_id: &'a ComputerId,
    pub sender_hops: i32,
    pub recipient_id: AssistantId,
    /// Stable id of the tool call (`round/operation`) making delivery idempotent.
    pub occurrence: &'a str,
    pub message: &'a str,
    pub timezone: &'a str,
    /// Files the sender may share: its Computer's, its thread's, or already granted to it.
    pub file_ids: &'a [ArtifactId],
    /// Bot model and effort resolved from administrator settings at admission.
    pub model_id: Option<ModelId>,
    pub effort: &'a str,
}

/// Result of [`Store::send_bot_message`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SentBotMessage {
    pub delivery: BotDelivery,
    /// `false` when an earlier attempt of the same occurrence already created the receipt.
    pub created: bool,
}

/// Model choice applied to a reply run (Bot runs follow administrator settings).
#[derive(Debug, Clone)]
pub struct DeliveryReplyAdmission<'a> {
    pub model_id: Option<ModelId>,
    pub effort: &'a str,
}

/// A reply run queued for the original sender.
#[derive(Debug, Clone)]
pub struct QueuedDeliveryReply {
    pub delivery_id: DeliveryId,
    pub thread_id: ThreadId,
    pub run: RunSnapshotDto,
}

/// Stored non-replayable tool effect.
#[derive(Debug, Clone, PartialEq, FromRow)]
pub struct RunEffectRecord {
    pub run_id: RunId,
    pub occurrence: String,
    pub tool: String,
    pub arguments: Value,
    pub state: EffectState,
    pub result: Option<Value>,
    pub updated_at: DateTime<Utc>,
}

/// An effect together with whether it was recorded for the *same* tool and arguments.
#[derive(Debug, Clone, PartialEq, FromRow)]
pub struct RunEffectLookup {
    #[sqlx(flatten)]
    pub effect: RunEffectRecord,
    /// `false` means the occurrence id is reused for a different call: never replay it.
    pub matches: bool,
}

/// How far a steering instruction has progressed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum InstructionStatus {
    /// Accepted; waiting for the run's next safe boundary.
    Pending,
    /// Written into the run's canonical history.
    Applied,
    /// Missed the last boundary and was queued as a follow-up turn.
    Queued,
    /// The run ended without applying it and nothing queued it.
    NotApplied,
}

/// A steering instruction with its derived status.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RunInstructionRecord {
    pub instruction: RunInstructionDto,
    pub status: InstructionStatus,
}

/// Member of a Bot group thread.
#[derive(Debug, Clone, PartialEq, Eq, FromRow)]
pub struct BotGroupMember {
    pub assistant_id: AssistantId,
    pub name: String,
    pub avatar: String,
    pub joined_at: DateTime<Utc>,
}

/// One bounded transcript line of a Bot group.
#[derive(Debug, Clone, PartialEq, Eq, FromRow)]
pub struct GroupTranscriptEntry {
    pub message_id: MessageId,
    pub sender_assistant_id: Option<AssistantId>,
    pub sender_name: String,
    pub role: ochi_protocol::domain::MessageRole,
    pub content: String,
    pub created_at: DateTime<Utc>,
}

impl Store {
    // ── Bot deliveries ────────────────────────────────────────────────────────

    /// Delivers a message from a running Bot run to another of the account's active Bots.
    ///
    /// Atomically creates the receipt, the recipient's queued run (hop count + 1) and the file
    /// grants. Repeating the same `(sender run, occurrence)` returns the original receipt.
    pub async fn send_bot_message(
        &self,
        input: &SendBotMessageInput<'_>,
    ) -> StoreResult<SentBotMessage> {
        let message = input.message.trim();
        if message.is_empty()
            || message.len() > PEER_MESSAGE_MAX_BYTES
            || input.file_ids.len() > PEER_FILE_LIMIT
            || input.sender_assistant_id == input.recipient_id
            || input.sender_hops >= PEER_HOP_LIMIT
        {
            return Err(StoreError::InvalidInput(ErrorCode::InvalidBotMessage));
        }

        let mut tx = self.pool.begin().await?;
        sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))")
            .bind(format!("peer:{}:{}", input.sender_run_id, input.occurrence))
            .execute(&mut *tx)
            .await?;

        let existing = sqlx::query_as(&format!(
            "SELECT {DELIVERY_SELECT_COLUMNS} {DELIVERY_FROM}
             WHERE d.sender_run_id = $1 AND d.occurrence = $2 AND d.sender_id = $3"
        ))
        .bind(input.sender_run_id)
        .bind(input.occurrence)
        .bind(input.sender_assistant_id)
        .fetch_optional(&mut *tx)
        .await?;
        if let Some(delivery) = existing {
            return Ok(SentBotMessage {
                delivery,
                created: false,
            });
        }

        let recipient_thread_id: ThreadId = sqlx::query_scalar(
            "SELECT t.id FROM threads t JOIN assistants a ON a.id = t.assistant_id
             WHERE a.id = $1 AND a.user_id = $2 AND a.kind = 'bot'::assistant_kind
               AND a.archived_at IS NULL AND t.kind = 'bot_direct'::thread_kind
             FOR UPDATE OF t",
        )
        .bind(input.recipient_id)
        .bind(input.user_id)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or(StoreError::NotFound)?;

        let open: bool = sqlx::query_scalar(
            "SELECT EXISTS(
                 SELECT 1 FROM bot_deliveries d JOIN runs r ON r.id = d.recipient_run_id
                 WHERE d.sender_id = $1 AND d.recipient_id = $2
                   AND r.status IN ('queued'::run_status, 'running'::run_status,
                                    'waiting_user'::run_status, 'waiting_resource'::run_status)
             )",
        )
        .bind(input.sender_assistant_id)
        .bind(input.recipient_id)
        .fetch_one(&mut *tx)
        .await?;
        if open {
            return Err(StoreError::Conflict(ErrorCode::BotMessagePending));
        }

        // Only the sender's current, running attempt may send.
        let sender_current: bool = sqlx::query_scalar(
            "SELECT EXISTS(
                 SELECT 1 FROM runs r
                 JOIN threads t ON t.id = r.thread_id
                 JOIN assistants a ON a.id = r.assistant_id
                 WHERE r.id = $1 AND r.attempt = $2 AND r.status = 'running'::run_status
                   AND r.assistant_id = $3 AND t.user_id = $4 AND a.kind = 'bot'::assistant_kind
             )",
        )
        .bind(input.sender_run_id)
        .bind(input.sender_attempt)
        .bind(input.sender_assistant_id)
        .bind(input.user_id)
        .fetch_one(&mut *tx)
        .await?;
        if !sender_current {
            return Err(StoreError::Conflict(ErrorCode::Conflict));
        }

        let delivery_id = DeliveryId::new_v7();
        let run = Self::enqueue_run_tx(
            &mut tx,
            &EnqueueRunInput {
                user_id: input.user_id,
                thread_id: recipient_thread_id,
                assistant_id: Some(input.recipient_id),
                message: message.to_owned(),
                origin: RunOrigin::Peer {
                    delivery_id,
                    sender_assistant_id: input.sender_assistant_id,
                },
                background: false,
                model_id: input.model_id,
                effort: input.effort.to_owned(),
                attachment_ids: input.file_ids.to_vec(),
                timezone: input.timezone.to_owned(),
            },
        )
        .await?;
        set_run_hops_tx(&mut tx, run.run_id, input.sender_hops + 1).await?;

        grant_delivery_files_tx(
            &mut tx,
            input.user_id,
            run.run_id,
            &GrantSource {
                computer: input.sender_computer_id,
                thread: input.sender_thread_id,
                run: input.sender_run_id,
            },
            input.file_ids,
        )
        .await?;

        sqlx::query(
            "INSERT INTO bot_deliveries (
                 id, sender_run_id, sender_id, recipient_id, recipient_run_id, occurrence
             ) VALUES ($1, $2, $3, $4, $5, $6)",
        )
        .bind(delivery_id)
        .bind(input.sender_run_id)
        .bind(input.sender_assistant_id)
        .bind(input.recipient_id)
        .bind(run.run_id)
        .bind(input.occurrence)
        .execute(&mut *tx)
        .await?;

        let delivery = sqlx::query_as(&format!(
            "SELECT {DELIVERY_SELECT_COLUMNS} {DELIVERY_FROM} WHERE d.id = $1"
        ))
        .bind(delivery_id)
        .fetch_one(&mut *tx)
        .await?;
        tx.commit().await?;
        self.thread_changed(run.thread_id);
        Ok(SentBotMessage {
            delivery,
            created: true,
        })
    }

    /// Loads the delivery whose recipient run is `run_id`, if the account owns it.
    pub async fn get_delivery_for_recipient_run(
        &self,
        user_id: UserId,
        run_id: RunId,
    ) -> StoreResult<Option<BotDelivery>> {
        Ok(sqlx::query_as(&format!(
            "SELECT {DELIVERY_SELECT_COLUMNS} {DELIVERY_FROM}
             JOIN assistants a ON a.id = d.recipient_id
             WHERE d.recipient_run_id = $1 AND a.user_id = $2"
        ))
        .bind(run_id)
        .bind(user_id)
        .fetch_optional(&self.pool)
        .await?)
    }

    /// Recovery scan: deliveries whose recipient run already ended but whose reply was never
    /// queued (for example after a restart), oldest first. Only deliveries of active Bots of
    /// enabled accounts are returned.
    pub async fn list_open_delivery_replies(&self, limit: i64) -> StoreResult<Vec<DeliveryId>> {
        Ok(sqlx::query_scalar(
            "SELECT d.id
             FROM bot_deliveries d
             JOIN runs r ON r.id = d.recipient_run_id
             JOIN assistants a ON a.id = d.sender_id
             JOIN users u ON u.id = a.user_id
             WHERE d.response_run_id IS NULL
               AND r.status IN ('completed'::run_status, 'failed'::run_status,
                                'cancelled'::run_status, 'interrupted'::run_status)
               AND a.archived_at IS NULL AND u.enabled
             ORDER BY r.updated_at ASC, d.id ASC
             LIMIT $1",
        )
        .bind(limit.clamp(1, 100))
        .fetch_all(&self.pool)
        .await?)
    }

    /// Queues the correlated reply for a finished delivery: a run in the sender's direct chat
    /// carrying the recipient's outcome and the files it published. Returns `None` when the
    /// delivery is not ready, was already answered, or its sender can no longer receive it.
    pub async fn queue_delivery_reply(
        &self,
        delivery_id: DeliveryId,
        admission: &DeliveryReplyAdmission<'_>,
    ) -> StoreResult<Option<QueuedDeliveryReply>> {
        let mut tx = self.pool.begin().await?;
        let Some(delivery) = sqlx::query_as::<_, FinishedDelivery>(
            "SELECT d.sender_run_id, d.sender_id, d.recipient_id, d.recipient_run_id, a.user_id,
                    st.id AS sender_thread_id, r.status, r.timezone, r.hops,
                    COALESCE((SELECT m.content FROM messages m
                              WHERE m.run_id = r.id AND m.role = 'assistant'::message_role
                                AND NOT m.archived
                              ORDER BY m.created_at DESC, m.id DESC LIMIT 1), '') AS result
             FROM bot_deliveries d
             JOIN assistants a ON a.id = d.sender_id
             JOIN threads st ON st.assistant_id = a.id AND st.kind = 'bot_direct'::thread_kind
             JOIN runs r ON r.id = d.recipient_run_id
             WHERE d.id = $1 AND d.response_run_id IS NULL AND a.archived_at IS NULL
               AND r.status IN ('completed'::run_status, 'failed'::run_status,
                                'cancelled'::run_status, 'interrupted'::run_status)
             FOR UPDATE OF d, st",
        )
        .bind(delivery_id)
        .fetch_optional(&mut *tx)
        .await?
        else {
            return Ok(None);
        };

        let FinishedDelivery {
            sender_run_id,
            sender_id,
            recipient_id,
            recipient_run_id,
            user_id,
            sender_thread_id,
            status,
            timezone,
            hops,
            result,
        } = delivery;

        let file_ids: Vec<ArtifactId> = sqlx::query_scalar(
            "SELECT id FROM artifacts WHERE user_id = $1 AND run_id = $2
             ORDER BY created_at ASC, id ASC LIMIT $3",
        )
        .bind(user_id)
        .bind(recipient_run_id)
        .bind(i64::try_from(PEER_FILE_LIMIT).unwrap_or(12))
        .fetch_all(&mut *tx)
        .await?;

        let body: String = result.chars().take(REPLY_RESULT_MAX_CHARS).collect();
        let run = Self::enqueue_run_tx(
            &mut tx,
            &EnqueueRunInput {
                user_id,
                thread_id: sender_thread_id,
                assistant_id: Some(sender_id),
                message: format!(
                    "Result for request {sender_run_id} ({}).\n{body}",
                    reply_status_label(status)
                ),
                origin: RunOrigin::PeerReply {
                    delivery_id,
                    // The replying Bot is the recipient of the original request.
                    sender_assistant_id: recipient_id,
                },
                background: false,
                model_id: admission.model_id,
                effort: admission.effort.to_owned(),
                attachment_ids: file_ids.clone(),
                timezone,
            },
        )
        .await?;
        set_run_hops_tx(&mut tx, run.run_id, hops).await?;
        grant_run_files_tx(&mut tx, user_id, run.run_id, &file_ids).await?;

        sqlx::query(
            "UPDATE bot_deliveries SET response_run_id = $2
             WHERE id = $1 AND response_run_id IS NULL",
        )
        .bind(delivery_id)
        .bind(run.run_id)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        self.thread_changed(sender_thread_id);
        Ok(Some(QueuedDeliveryReply {
            delivery_id,
            thread_id: sender_thread_id,
            run,
        }))
    }

    // ── Run effects ───────────────────────────────────────────────────────────

    /// Looks up an effect by occurrence, reporting whether tool and arguments still match.
    pub async fn find_run_effect(
        &self,
        run_id: RunId,
        occurrence: &str,
        tool: &str,
        arguments: &Value,
    ) -> StoreResult<Option<RunEffectLookup>> {
        Ok(sqlx::query_as(&format!(
            "SELECT {EFFECT_SELECT_COLUMNS}, (tool = $3 AND arguments = $4) AS matches
             FROM run_effects WHERE run_id = $1 AND occurrence = $2"
        ))
        .bind(run_id)
        .bind(occurrence)
        .bind(tool)
        .bind(arguments)
        .fetch_optional(&self.pool)
        .await?)
    }

    /// Lists a run's recorded effects in occurrence order.
    pub async fn list_run_effects(&self, run_id: RunId) -> StoreResult<Vec<RunEffectRecord>> {
        Ok(sqlx::query_as(&format!(
            "SELECT {EFFECT_SELECT_COLUMNS} FROM run_effects
             WHERE run_id = $1 ORDER BY updated_at ASC, occurrence ASC"
        ))
        .bind(run_id)
        .fetch_all(&self.pool)
        .await?)
    }

    /// Whether an identical call already ran in this run with an unknown outcome
    /// (`dispatched` or `uncertain`). With `normalize_desktop_environment`, an explicit
    /// `environment: "desktop"` argument is ignored when comparing (Bot Computers only have it).
    pub async fn has_open_run_effect(
        &self,
        run_id: RunId,
        tool: &str,
        arguments: &Value,
        normalize_desktop_environment: bool,
    ) -> StoreResult<bool> {
        let query = if normalize_desktop_environment {
            "SELECT EXISTS(
                 SELECT 1 FROM run_effects
                 WHERE run_id = $1 AND tool = $2
                   AND state IN ('dispatched'::effect_state, 'uncertain'::effect_state)
                   AND (CASE WHEN arguments ->> 'environment' = 'desktop'
                             THEN arguments - 'environment' ELSE arguments END)
                     = (CASE WHEN $3::jsonb ->> 'environment' = 'desktop'
                             THEN $3::jsonb - 'environment' ELSE $3::jsonb END)
             )"
        } else {
            "SELECT EXISTS(
                 SELECT 1 FROM run_effects
                 WHERE run_id = $1 AND tool = $2
                   AND state IN ('dispatched'::effect_state, 'uncertain'::effect_state)
                   AND arguments = $3::jsonb
             )"
        };
        let open: bool = sqlx::query_scalar(query)
            .bind(run_id)
            .bind(tool)
            .bind(arguments)
            .fetch_one(&self.pool)
            .await?;
        Ok(open)
    }

    /// Records that a non-replayable call is about to be dispatched. Returns `false` when this
    /// occurrence was already recorded (a replay); a stale `attempt` fails with a conflict.
    pub async fn begin_run_effect(
        &self,
        run_id: RunId,
        attempt: i64,
        occurrence: &str,
        tool: &str,
        arguments: &Value,
    ) -> StoreResult<bool> {
        let inserted = sqlx::query(
            "INSERT INTO run_effects (run_id, occurrence, tool, arguments, state)
             SELECT id, $3, $4, $5, 'dispatched'::effect_state FROM runs
             WHERE id = $1 AND attempt = $2 AND status = 'running'::run_status
             ON CONFLICT DO NOTHING",
        )
        .bind(run_id)
        .bind(attempt)
        .bind(occurrence)
        .bind(tool)
        .bind(arguments)
        .execute(&self.pool)
        .await?;
        if inserted.rows_affected() == 1 {
            return Ok(true);
        }
        let current: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM runs
                           WHERE id = $1 AND attempt = $2 AND status = 'running'::run_status)",
        )
        .bind(run_id)
        .bind(attempt)
        .fetch_one(&self.pool)
        .await?;
        if current {
            Ok(false)
        } else {
            Err(StoreError::Conflict(ErrorCode::Conflict))
        }
    }

    /// Settles a dispatched (or uncertain) effect as `confirmed` or `uncertain` with its result.
    /// Acknowledging an uncertain effect is an `uncertain` write carrying the acknowledgement.
    pub async fn finish_run_effect(
        &self,
        run_id: RunId,
        attempt: i64,
        occurrence: &str,
        state: EffectState,
        result: &Value,
    ) -> StoreResult<()> {
        if state == EffectState::Dispatched {
            return Err(StoreError::InvalidInput(ErrorCode::BadRequest));
        }
        let updated = sqlx::query(
            "UPDATE run_effects e
             SET state = $4::effect_state, result = $5, updated_at = now()
             FROM runs r
             WHERE r.id = e.run_id AND r.id = $1 AND r.attempt = $2 AND e.occurrence = $3
               AND e.state IN ('dispatched'::effect_state, 'uncertain'::effect_state)",
        )
        .bind(run_id)
        .bind(attempt)
        .bind(occurrence)
        .bind(state)
        .bind(result)
        .execute(&self.pool)
        .await?;
        if updated.rows_affected() == 0 {
            return Err(StoreError::Conflict(ErrorCode::Conflict));
        }
        Ok(())
    }

    /// Removes a `dispatched` guard, only when the target proved the call never started.
    pub async fn discard_dispatched_effect(
        &self,
        run_id: RunId,
        attempt: i64,
        occurrence: &str,
    ) -> StoreResult<()> {
        let removed = sqlx::query(
            "DELETE FROM run_effects e USING runs r
             WHERE r.id = e.run_id AND r.id = $1 AND r.attempt = $2 AND e.occurrence = $3
               AND e.state = 'dispatched'::effect_state",
        )
        .bind(run_id)
        .bind(attempt)
        .bind(occurrence)
        .execute(&self.pool)
        .await?;
        if removed.rows_affected() == 0 {
            return Err(StoreError::Conflict(ErrorCode::Conflict));
        }
        Ok(())
    }

    /// Marks every still-`dispatched` effect of a run `uncertain`: after a crash nobody knows
    /// whether the call completed. Returns the number of effects changed.
    pub async fn mark_dispatched_effects_uncertain(&self, run_id: RunId) -> StoreResult<u64> {
        let changed = sqlx::query(
            "UPDATE run_effects SET state = 'uncertain'::effect_state, updated_at = now()
             WHERE run_id = $1 AND state = 'dispatched'::effect_state",
        )
        .bind(run_id)
        .execute(&self.pool)
        .await?;
        Ok(changed.rows_affected())
    }

    // ── Run instructions ──────────────────────────────────────────────────────

    /// Accepts a steering instruction for a running, human-originated run. Re-sending the same
    /// `client_key` with identical text is idempotent; different text is a conflict.
    pub async fn accept_run_instruction(
        &self,
        user_id: UserId,
        run_id: RunId,
        client_key: &str,
        content: &str,
    ) -> StoreResult<RunInstructionRecord> {
        if content.trim().is_empty()
            || content.len() > INSTRUCTION_CONTENT_MAX_BYTES
            || !INSTRUCTION_KEY_BYTES.contains(&client_key.len())
        {
            return Err(StoreError::InvalidInput(ErrorCode::InstructionInvalid));
        }

        let mut tx = self.pool.begin().await?;
        let run_status: RunStatus = sqlx::query_scalar(
            "SELECT r.status
             FROM runs r JOIN threads t ON t.id = r.thread_id
             WHERE r.id = $1 AND t.user_id = $2
               AND r.origin IN ('human'::run_origin, 'handoff'::run_origin) AND NOT r.archived
             FOR UPDATE OF r",
        )
        .bind(run_id)
        .bind(user_id)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or(StoreError::NotFound)?;
        let prior = sqlx::query_as::<_, RunInstructionDto>(&format!(
            "SELECT {INSTRUCTION_SELECT_COLUMNS} FROM run_instructions i
             WHERE i.run_id = $1 AND i.client_key = $2"
        ))
        .bind(run_id)
        .bind(client_key)
        .fetch_optional(&mut *tx)
        .await?;
        if let Some(instruction) = prior {
            let record = instruction_record(instruction, run_status);
            if record.instruction.content != content {
                return Err(StoreError::Conflict(ErrorCode::InstructionConflict));
            }
            return Ok(record);
        }

        if !matches!(
            run_status,
            RunStatus::Running | RunStatus::WaitingUser | RunStatus::WaitingResource
        ) {
            return Err(StoreError::Conflict(ErrorCode::RunNotSteerable));
        }
        let count: i64 =
            sqlx::query_scalar("SELECT count(*) FROM run_instructions WHERE run_id = $1")
                .bind(run_id)
                .fetch_one(&mut *tx)
                .await?;
        if count >= RUN_INSTRUCTION_LIMIT {
            return Err(StoreError::Conflict(ErrorCode::InstructionLimit));
        }

        let instruction = sqlx::query_as(&format!(
            "INSERT INTO run_instructions AS i (id, run_id, user_id, client_key, content, created_at)
             VALUES ($1, $2, $3, $4, $5, clock_timestamp())
             RETURNING {INSTRUCTION_SELECT_COLUMNS}"
        ))
        .bind(InstructionId::new_v7())
        .bind(run_id)
        .bind(user_id)
        .bind(client_key)
        .bind(content)
        .fetch_one(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(instruction_record(instruction, run_status))
    }

    /// Lists a run's instructions with their derived status. The run must belong to `user_id`.
    pub async fn list_run_instructions(
        &self,
        user_id: UserId,
        run_id: RunId,
    ) -> StoreResult<Vec<RunInstructionRecord>> {
        let run_status: RunStatus = sqlx::query_scalar(
            "SELECT r.status FROM runs r JOIN threads t ON t.id = r.thread_id
             WHERE r.id = $1 AND t.user_id = $2",
        )
        .bind(run_id)
        .bind(user_id)
        .fetch_optional(&self.pool)
        .await?
        .ok_or(StoreError::NotFound)?;
        let instructions = sqlx::query_as::<_, RunInstructionDto>(&format!(
            "SELECT {INSTRUCTION_SELECT_COLUMNS} FROM run_instructions i
             WHERE i.run_id = $1 AND i.user_id = $2
             ORDER BY i.created_at ASC, i.id ASC"
        ))
        .bind(run_id)
        .bind(user_id)
        .fetch_all(&self.pool)
        .await?;
        Ok(instructions
            .into_iter()
            .map(|instruction| instruction_record(instruction, run_status))
            .collect())
    }

    /// Applies pending instructions at a safe boundary: each becomes a canonical user message
    /// of the run (staged for durable Bot runs) and records its `canonical_seq` exactly once.
    pub async fn consume_run_instructions(
        &self,
        user_id: UserId,
        thread_id: ThreadId,
        run_id: RunId,
    ) -> StoreResult<Vec<RunInstructionRecord>> {
        let mut tx = self.pool.begin().await?;
        let model_id: Option<ModelId> = sqlx::query_scalar(
            "SELECT r.model_id
             FROM runs r JOIN threads t ON t.id = r.thread_id
             WHERE r.id = $1 AND t.id = $2 AND t.user_id = $3
               AND r.status IN ('running'::run_status, 'waiting_user'::run_status,
                                'waiting_resource'::run_status)
             FOR UPDATE OF r",
        )
        .bind(run_id)
        .bind(thread_id)
        .bind(user_id)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or(StoreError::NotFound)?;

        let pending = sqlx::query_as::<_, RunInstructionDto>(&format!(
            "SELECT {INSTRUCTION_SELECT_COLUMNS} FROM run_instructions i
             WHERE i.run_id = $1 AND i.canonical_seq IS NULL AND i.queued_run_id IS NULL
             ORDER BY i.created_at ASC, i.id ASC
             FOR UPDATE"
        ))
        .bind(run_id)
        .fetch_all(&mut *tx)
        .await?;

        let mut applied = Vec::with_capacity(pending.len());
        for mut instruction in pending {
            let payload = json!({
                "role": "user", "provenance": "steering_instruction",
                "parts": [{"type":"text", "text": instruction.content}]
            });
            let seq: i64 = sqlx::query_scalar(
                "INSERT INTO canonical_messages (thread_id, run_id, model_id, payload, staged)
                 SELECT $1, id, $3, $4, base_seq IS NOT NULL FROM runs WHERE id = $2
                 RETURNING seq",
            )
            .bind(thread_id)
            .bind(run_id)
            .bind(model_id)
            .bind(&payload)
            .fetch_one(&mut *tx)
            .await?;
            sqlx::query("UPDATE run_instructions SET canonical_seq = $2 WHERE id = $1")
                .bind(instruction.id)
                .bind(seq)
                .execute(&mut *tx)
                .await?;
            instruction.canonical_seq = Some(seq);
            applied.push(instruction_record(instruction, RunStatus::Running));
        }
        tx.commit().await?;
        Ok(applied)
    }

    /// After a run completed normally, queues instructions that missed its last boundary as
    /// follow-up turns of the same thread. Cancellation, failure and crashes keep them
    /// unapplied instead. Returns the number of turns queued.
    pub async fn queue_late_run_instructions(&self, run_id: RunId) -> StoreResult<u64> {
        let queued = sqlx::query_scalar::<_, ThreadId>(
            "WITH pending AS (
                 SELECT i.id, gen_random_uuid() AS next_id, i.content, i.user_id, i.created_at,
                        r.thread_id, r.assistant_id, r.model_id, r.model_name, r.effort, r.timezone
                 FROM run_instructions i JOIN runs r ON r.id = i.run_id
                 WHERE i.run_id = $1 AND r.status = 'completed'::run_status
                   AND i.canonical_seq IS NULL AND i.queued_run_id IS NULL
             ), new_runs AS (
                 INSERT INTO runs (id, thread_id, assistant_id, status, model_id, model_name,
                                   effort, timezone)
                 SELECT next_id, thread_id, assistant_id, 'queued'::run_status, model_id,
                        model_name, effort, timezone
                 FROM pending
                 RETURNING id
             ), new_inputs AS (
                 INSERT INTO run_inputs (run_id, user_id, thread_id, message, model_id, effort,
                                         timezone, created_at)
                 SELECT p.next_id, p.user_id, p.thread_id, p.content, p.model_id, p.effort,
                        p.timezone, p.created_at
                 FROM pending p JOIN new_runs n ON n.id = p.next_id
                 RETURNING run_id
             )
             UPDATE run_instructions i SET queued_run_id = p.next_id
             FROM pending p JOIN new_inputs q ON q.run_id = p.next_id
             WHERE i.id = p.id RETURNING p.thread_id",
        )
        .bind(run_id)
        .fetch_all(&self.pool)
        .await?;
        if let Some(&thread_id) = queued.first() {
            self.thread_changed(thread_id);
        }
        Ok(queued.len() as u64)
    }

    // ── Bot groups ────────────────────────────────────────────────────────────

    /// Lists a Bot group's members in join order.
    pub async fn list_bot_group_members(
        &self,
        user_id: UserId,
        group_thread_id: ThreadId,
    ) -> StoreResult<Vec<BotGroupMember>> {
        let owned: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM threads
                           WHERE id = $1 AND user_id = $2 AND kind = 'bot_group'::thread_kind)",
        )
        .bind(group_thread_id)
        .bind(user_id)
        .fetch_one(&self.pool)
        .await?;
        if !owned {
            return Err(StoreError::NotFound);
        }
        Ok(sqlx::query_as(
            "SELECT tm.assistant_id, a.name, a.avatar, tm.joined_at
             FROM thread_members tm JOIN assistants a ON a.id = tm.assistant_id
             WHERE tm.thread_id = $1
             ORDER BY tm.joined_at ASC, tm.assistant_id ASC",
        )
        .bind(group_thread_id)
        .fetch_all(&self.pool)
        .await?)
    }

    /// Replaces a group's members with 2..=10 distinct active Bots if the group's `version`
    /// still equals `expected_version`, then advances the version.
    pub async fn replace_bot_group_members(
        &self,
        user_id: UserId,
        group_thread_id: ThreadId,
        expected_version: i64,
        member_ids: &[AssistantId],
    ) -> StoreResult<Vec<BotGroupMember>> {
        let mut distinct = member_ids.to_vec();
        distinct.sort_unstable();
        distinct.dedup();
        if !(BOT_GROUP_MIN_MEMBERS..=BOT_GROUP_MAX_MEMBERS).contains(&distinct.len())
            || distinct.len() != member_ids.len()
        {
            return Err(StoreError::InvalidInput(ErrorCode::InvalidBotGroup));
        }

        let mut tx = self.pool.begin().await?;
        let version: i64 = sqlx::query_scalar(
            "SELECT version FROM threads
             WHERE id = $1 AND user_id = $2 AND kind = 'bot_group'::thread_kind
             FOR UPDATE",
        )
        .bind(group_thread_id)
        .bind(user_id)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or(StoreError::NotFound)?;
        if version != expected_version {
            return Err(StoreError::Conflict(ErrorCode::BotChanged));
        }

        let active: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM assistants
             WHERE user_id = $1 AND kind = 'bot'::assistant_kind AND archived_at IS NULL
               AND id = ANY($2)",
        )
        .bind(user_id)
        .bind(member_ids)
        .fetch_one(&mut *tx)
        .await?;
        if usize::try_from(active).ok() != Some(member_ids.len()) {
            return Err(StoreError::InvalidInput(ErrorCode::InvalidBotGroup));
        }

        sqlx::query(
            "DELETE FROM thread_members WHERE thread_id = $1 AND NOT (assistant_id = ANY($2))",
        )
        .bind(group_thread_id)
        .bind(member_ids)
        .execute(&mut *tx)
        .await?;
        sqlx::query(
            "INSERT INTO thread_members (thread_id, assistant_id)
             SELECT $1, member FROM unnest($2::uuid[]) AS member
             ON CONFLICT DO NOTHING",
        )
        .bind(group_thread_id)
        .bind(member_ids)
        .execute(&mut *tx)
        .await?;
        sqlx::query("UPDATE threads SET version = version + 1, updated_at = now() WHERE id = $1")
            .bind(group_thread_id)
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        self.thread_changed(group_thread_id);
        self.list_bot_group_members(user_id, group_thread_id).await
    }

    /// Returns the most recent `limit` visible group messages in chronological order, each
    /// clipped to a bounded length and without empty or `[NO_REPLY]` turns. This is the
    /// transcript group executions see, separate from any Bot's direct-chat history.
    pub async fn bot_group_transcript(
        &self,
        user_id: UserId,
        group_thread_id: ThreadId,
        limit: i64,
    ) -> StoreResult<Vec<GroupTranscriptEntry>> {
        let owned: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM threads
                           WHERE id = $1 AND user_id = $2 AND kind = 'bot_group'::thread_kind)",
        )
        .bind(group_thread_id)
        .bind(user_id)
        .fetch_one(&self.pool)
        .await?;
        if !owned {
            return Err(StoreError::NotFound);
        }
        Ok(sqlx::query_as(
            "SELECT * FROM (
                 SELECT m.id AS message_id, m.sender_assistant_id, COALESCE(a.name, '') AS sender_name,
                        m.role, left(m.content, $3) AS content, m.created_at
                 FROM messages m LEFT JOIN assistants a ON a.id = m.sender_assistant_id
                 WHERE m.thread_id = $1 AND NOT m.archived AND m.content NOT IN ('', '[NO_REPLY]')
                 ORDER BY m.created_at DESC, m.id DESC
                 LIMIT $2
             ) recent
             ORDER BY created_at ASC, message_id ASC",
        )
        .bind(group_thread_id)
        .bind(limit.clamp(1, 100))
        .bind(GROUP_TRANSCRIPT_ENTRY_CHARS)
        .fetch_all(&self.pool)
        .await?)
    }
}

/// Peer chains carry their depth in `runs.hops`; `enqueue_run_tx` starts every run at zero.
async fn set_run_hops_tx(
    tx: &mut Transaction<'_, Postgres>,
    run_id: RunId,
    hops: i32,
) -> StoreResult<()> {
    sqlx::query("UPDATE runs SET hops = $2 WHERE id = $1")
        .bind(run_id)
        .bind(hops)
        .execute(&mut **tx)
        .await?;
    Ok(())
}

const fn reply_status_label(status: RunStatus) -> &'static str {
    match status {
        RunStatus::Completed => "completed",
        RunStatus::Cancelled => "cancelled",
        RunStatus::Interrupted => "interrupted",
        _ => "failed",
    }
}

fn instruction_status(
    canonical_seq: Option<i64>,
    queued_run_id: Option<RunId>,
    run_status: RunStatus,
) -> InstructionStatus {
    if canonical_seq.is_some() {
        InstructionStatus::Applied
    } else if queued_run_id.is_some() {
        InstructionStatus::Queued
    } else if run_status.is_terminal() {
        InstructionStatus::NotApplied
    } else {
        InstructionStatus::Pending
    }
}

fn instruction_record(
    instruction: RunInstructionDto,
    run_status: RunStatus,
) -> RunInstructionRecord {
    RunInstructionRecord {
        status: instruction_status(
            instruction.canonical_seq,
            instruction.queued_run_id,
            run_status,
        ),
        instruction,
    }
}
