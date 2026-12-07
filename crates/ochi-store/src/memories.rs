//! Unified scoped memories, hybrid recall, and private verified skills.
//!
//! * **Scope** (`account | project | assistant`) decides who may see a memory; a Bot's
//!   private collection never mixes with ordinary Session memory.
//! * **Admission** (`curated | durable | episodic`) decides whether it may influence
//!   profiles and recall. Explicit user writes select a tier and default to `curated`
//!   at the API. Admitted automatic/agent facts are `durable`, and generated summaries
//!   are `episodic`. Only admitted facts/preferences enter stable recall.
//! * Deletes are soft: the row stays as a content-hash tombstone that blocks automatic
//!   re-learning, and may be restored for [`MEMORY_UNDO_WINDOW_SECS`]. After the window
//!   [`Store::scrub_deleted_memories`] drops the text and keeps only the hash.
//! * Vector search uses pgvector cosine distance. Vectors travel as text literals cast with
//!   `::vector`, so no extra driver dependency is needed.

use std::collections::{HashMap, HashSet};
use std::fmt::Write as _;

use chrono::{DateTime, Utc};
use ochi_protocol::api::MemoryDto;
use ochi_protocol::domain::{
    AdmissionKind, BackgroundJobKind, MemoryKind, MemoryScope, MemorySource, RunStatus, ThreadKind,
};
use ochi_protocol::i18n::ErrorCode;
use ochi_protocol::ids::{
    AssistantId, MemoryId, ModelId, ProjectId, RunId, SkillId, ThreadId, UserId,
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use sqlx::{FromRow, Postgres, Row, Transaction};
use tracing::warn;

use crate::Store;
use crate::error::{StoreError, StoreResult};
use crate::plugins::is_slug;

/// Longest memory text accepted, in bytes.
pub const MEMORY_CONTENT_MAX_BYTES: usize = 6000;
/// How long after a soft delete the owner may restore a memory.
pub const MEMORY_UNDO_WINDOW_SECS: f64 = 6.0;

const SKILL_DESCRIPTION_MAX_BYTES: usize = 1000;
const SKILL_BODY_MAX_BYTES: usize = 16 * 1024;
const SKILL_LIST_MAX: i64 = 32;

const RECALL_RECENT_LIMIT: i64 = 200;
const RECALL_LEXICAL_LIMIT: i64 = 100;
const RECALL_VECTOR_LIMIT: i64 = 12;
const RECALL_MAX_ITEMS: usize = 14;
const RECALL_MAX_BYTES: usize = 8000;
const RECALL_VECTOR_MAX_DISTANCE: f64 = 0.65;
const PROFILE_CANDIDATES: i64 = 16;
const PROFILE_MAX_ITEMS: usize = 8;
const PROFILE_MAX_BYTES: usize = 2000;
const VECTOR_MAX_DIMENSIONS: usize = 16_000;

const MEMORY_SELECT_COLUMNS: &str = "
    m.id, m.scope, m.project_id, m.assistant_id, m.content,
    m.admission, m.kind, m.source,
    m.source_thread_id, m.source_run_id, NULLIF(m.source_excerpt, '') AS source_excerpt,
    (m.embedding IS NOT NULL) AS has_embedding, m.created_at, m.updated_at
";

/// A memory that is neither deleted, superseded, nor expired.
const ACTIVE_SQL: &str = "m.deleted_at IS NULL AND m.superseded_at IS NULL
    AND (m.expires_at IS NULL OR m.expires_at > now())";

/// Admission gate for profiles and recall: summaries recall freely, facts and preferences
/// only once admitted.
const ELIGIBLE_SQL: &str =
    "(m.kind IN ('thread_summary'::memory_kind, 'project_summary'::memory_kind)
    OR m.admission IN ('curated'::memory_admission, 'durable'::memory_admission))";

/// Scope visibility with fixed parameters: `$2` account, `$3` project, `$4` assistant.
const VISIBLE_SQL: &str = "(
    ($2 AND m.scope = 'account'::memory_scope)
    OR ($3::uuid IS NOT NULL AND m.scope = 'project'::memory_scope AND m.project_id = $3)
    OR ($4::uuid IS NOT NULL AND m.scope = 'assistant'::memory_scope AND m.assistant_id = $4)
)";

const SKILL_SELECT_COLUMNS: &str = "
    id, name, description, project_id, created_at, updated_at
";

/// Which memory scopes a reader may see.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MemoryVisibility {
    pub account: bool,
    pub project_id: Option<ProjectId>,
    pub assistant_id: Option<AssistantId>,
}

impl MemoryVisibility {
    /// Ordinary Session: account memories plus the conversation's project, if any.
    pub const fn session(project_id: Option<ProjectId>) -> Self {
        Self {
            account: true,
            project_id,
            assistant_id: None,
        }
    }

    /// Named Bot: only that Bot's private collection.
    pub const fn bot(assistant_id: AssistantId) -> Self {
        Self {
            account: false,
            project_id: None,
            assistant_id: Some(assistant_id),
        }
    }
}

/// Input for saving, or superseding with, a memory.
#[derive(Debug, Clone)]
pub struct SaveMemoryInput<'a> {
    pub scope: MemoryScope,
    pub project_id: Option<ProjectId>,
    pub assistant_id: Option<AssistantId>,
    pub content: &'a str,
    /// Required `Durable` for automatic/agent facts and preferences; normalized otherwise.
    pub admission: AdmissionKind,
    pub kind: MemoryKind,
    pub source: MemorySource,
    pub source_thread_id: Option<ThreadId>,
    pub source_run_id: Option<RunId>,
    pub source_excerpt: &'a str,
    pub observed_at: Option<DateTime<Utc>>,
    pub expires_at: Option<DateTime<Utc>>,
}

/// Filters for the account's memory management listing.
#[derive(Debug, Clone, Default)]
pub struct MemoryFilter<'a> {
    pub scope: Option<MemoryScope>,
    pub project_id: Option<ProjectId>,
    pub assistant_id: Option<AssistantId>,
    pub kind: Option<MemoryKind>,
    pub query: Option<&'a str>,
    pub limit: i64,
}

/// Query embedding produced by the currently configured embedding model.
#[derive(Debug, Clone, Copy)]
pub struct MemoryQueryEmbedding<'a> {
    pub model_id: ModelId,
    pub vector: &'a [f32],
}

/// Input for scoped hybrid recall.
#[derive(Debug, Clone)]
pub struct MemoryRecallQuery<'a> {
    pub user_id: UserId,
    pub visibility: MemoryVisibility,
    pub text: &'a str,
    pub embedding: Option<MemoryQueryEmbedding<'a>>,
}

/// Retrieval mode that produced a [`MemoryRecall`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MemoryRecallMode {
    Lexical,
    Hybrid,
}

/// Bounded recall result.
#[derive(Debug, Clone, PartialEq)]
pub struct MemoryRecall {
    pub items: Vec<MemoryDto>,
    pub mode: MemoryRecallMode,
    /// `true` when a requested vector search could not run and recall fell back to lexical.
    pub degraded: bool,
    pub events: Vec<&'static str>,
}

/// A memory whose embedding is missing or stale for the current embedding target.
#[derive(Debug, Clone, PartialEq, Eq, FromRow)]
pub struct MemoryIndexCandidate {
    pub id: MemoryId,
    pub content: String,
}

/// Verified skill metadata (never includes its body).
#[derive(Debug, Clone, PartialEq, Eq, FromRow)]
pub struct VerifiedSkillSummary {
    pub id: SkillId,
    pub name: String,
    pub description: String,
    pub project_id: Option<ProjectId>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

/// Verified skill with its instructions and promotion evidence.
#[derive(Debug, Clone, PartialEq, FromRow)]
pub struct VerifiedSkillDetail {
    #[sqlx(flatten)]
    pub summary: VerifiedSkillSummary,
    pub body: String,
    pub source_thread_id: Option<ThreadId>,
    pub source_run_id: Option<RunId>,
    pub source_objective: String,
    pub source_task_revision: i64,
    pub source_evidence: Value,
}

/// Input for promoting a verified method into a private skill.
#[derive(Debug, Clone)]
pub struct SaveVerifiedSkillInput<'a> {
    pub name: &'a str,
    pub description: &'a str,
    pub body: &'a str,
    /// Scope the skill to the source conversation's project instead of the account.
    pub project_scoped: bool,
    pub thread_id: ThreadId,
    pub run_id: RunId,
    /// Task revision the evidence was computed from; a newer task invalidates promotion.
    pub expected_task_revision: i64,
    pub source_objective: &'a str,
    pub source_evidence: &'a Value,
}

impl Store {
    // ── CRUD ──────────────────────────────────────────────────────────────────

    /// Saves a memory. Identical active content in the same scope is reused instead of
    /// duplicated (a user save applies the user's admission choice); automatic and agent saves of
    /// content the user deleted fail with [`ErrorCode::MemoryDeleted`].
    pub async fn save_memory(
        &self,
        user_id: UserId,
        input: SaveMemoryInput<'_>,
    ) -> StoreResult<MemoryDto> {
        let prepared = prepare_memory(&input)?;
        let mut tx = self.pool.begin().await?;
        ensure_memory_owner_scope_tx(&mut tx, user_id, &input).await?;
        ensure_memory_source_tx(&mut tx, user_id, &input).await?;
        let (memory, created) =
            insert_or_reuse_memory_tx(&mut tx, user_id, &input, &prepared).await?;
        if created {
            Self::enqueue_memory_reindex_tx(&mut tx, user_id).await?;
        }
        tx.commit().await?;
        Ok(memory)
    }

    /// Loads one memory. A soft-deleted memory reports [`ErrorCode::MemoryDeleted`].
    pub async fn get_memory(&self, user_id: UserId, memory_id: MemoryId) -> StoreResult<MemoryDto> {
        let row = sqlx::query(&format!(
            "SELECT {MEMORY_SELECT_COLUMNS}, m.deleted_at
             FROM memories m
             WHERE m.id = $1 AND m.user_id = $2"
        ))
        .bind(memory_id)
        .bind(user_id)
        .fetch_optional(&self.pool)
        .await?
        .ok_or(StoreError::NotFound)?;
        let deleted_at: Option<DateTime<Utc>> = row.try_get("deleted_at")?;
        if deleted_at.is_some() {
            return Err(StoreError::Conflict(ErrorCode::MemoryDeleted));
        }
        Ok(MemoryDto::from_row(&row)?)
    }

    /// Lists active memories for management screens, most recently updated first.
    pub async fn list_memories(
        &self,
        user_id: UserId,
        filter: &MemoryFilter<'_>,
    ) -> StoreResult<Vec<MemoryDto>> {
        let pattern = filter
            .query
            .map(str::trim)
            .filter(|text| !text.is_empty())
            .map(|text| format!("%{}%", escape_like(text)));
        let rows = sqlx::query_as::<_, MemoryDto>(&format!(
            "SELECT {MEMORY_SELECT_COLUMNS}
             FROM memories m
             WHERE m.user_id = $1 AND {ACTIVE_SQL}
               AND ($2::memory_scope IS NULL OR m.scope = $2::memory_scope)
               AND ($3::uuid IS NULL OR m.project_id = $3)
               AND ($4::uuid IS NULL OR m.assistant_id = $4)
               AND ($5::memory_kind IS NULL OR m.kind = $5::memory_kind)
               AND ($6::text IS NULL OR m.content ILIKE $6 ESCAPE '\\')
             ORDER BY m.updated_at DESC, m.id DESC
             LIMIT $7"
        ))
        .bind(user_id)
        .bind(filter.scope)
        .bind(filter.project_id)
        .bind(filter.assistant_id)
        .bind(filter.kind)
        .bind(pattern)
        .bind(filter.limit.clamp(1, 500))
        .fetch_all(&self.pool)
        .await?;
        Ok(rows)
    }

    /// Replaces a memory's text and admission as an explicit user edit. `expected_updated_at`
    /// guards against editing a memory that changed since the client loaded it.
    pub async fn update_memory(
        &self,
        user_id: UserId,
        memory_id: MemoryId,
        content: &str,
        admission: AdmissionKind,
        expected_updated_at: Option<DateTime<Utc>>,
    ) -> StoreResult<MemoryDto> {
        let content = validate_memory_content(content)?;
        let hash = memory_content_hash(content);

        let mut tx = self.pool.begin().await?;
        let current = lock_memory_tx(&mut tx, user_id, memory_id).await?;
        if current.deleted_at.is_some() {
            return Err(StoreError::Conflict(ErrorCode::MemoryDeleted));
        }
        if current.superseded_at.is_some()
            || expected_updated_at.is_some_and(|expected| expected != current.updated_at)
        {
            return Err(StoreError::Conflict(ErrorCode::MemoryChanged));
        }
        let duplicate: bool = sqlx::query_scalar(&format!(
            "SELECT EXISTS(
                 SELECT 1 FROM memories m
                 WHERE m.user_id = $1 AND m.id <> $2 AND m.scope = $3::memory_scope
                   AND m.project_id IS NOT DISTINCT FROM $4
                   AND m.assistant_id IS NOT DISTINCT FROM $5
                   AND m.content_hash = $6 AND {ACTIVE_SQL}
             )"
        ))
        .bind(user_id)
        .bind(memory_id)
        .bind(current.scope)
        .bind(current.project_id)
        .bind(current.assistant_id)
        .bind(&hash)
        .fetch_one(&mut *tx)
        .await?;
        if duplicate {
            return Err(StoreError::Conflict(ErrorCode::Conflict));
        }

        let row = sqlx::query_as::<_, MemoryDto>(&format!(
            "UPDATE memories AS m
             SET content = $3, content_hash = $4,
                 admission = $5::memory_admission, source = 'user'::memory_source,
                 source_thread_id = NULL, source_run_id = NULL, source_excerpt = '',
                 embedding = NULL, embedding_model_id = NULL,
                 embedding_revision = 0, observed_at = now(), updated_at = now()
             WHERE m.id = $1 AND m.user_id = $2
             RETURNING {MEMORY_SELECT_COLUMNS}"
        ))
        .bind(memory_id)
        .bind(user_id)
        .bind(content)
        .bind(&hash)
        .bind(admission)
        .fetch_one(&mut *tx)
        .await?;

        invalidate_memory_state_tx(&mut tx, user_id).await?;
        Self::enqueue_memory_reindex_tx(&mut tx, user_id).await?;
        tx.commit().await?;
        Ok(row)
    }

    /// Soft-deletes a memory, returning when it was deleted (the undo window starts there).
    /// Deleting an already deleted memory is idempotent.
    pub async fn delete_memory(
        &self,
        user_id: UserId,
        memory_id: MemoryId,
    ) -> StoreResult<DateTime<Utc>> {
        let mut tx = self.pool.begin().await?;
        let current = lock_memory_tx(&mut tx, user_id, memory_id).await?;
        if let Some(deleted_at) = current.deleted_at {
            return Ok(deleted_at);
        }
        let deleted_at: DateTime<Utc> = sqlx::query_scalar(
            "UPDATE memories SET deleted_at = now() WHERE id = $1 RETURNING deleted_at",
        )
        .bind(memory_id)
        .fetch_one(&mut *tx)
        .await?;
        invalidate_memory_state_tx(&mut tx, user_id).await?;
        tx.commit().await?;
        Ok(deleted_at)
    }

    /// Restores a soft-deleted memory within [`MEMORY_UNDO_WINDOW_SECS`] of its deletion.
    /// Restoring an active memory is idempotent; after the window it reports
    /// [`ErrorCode::MemoryDeleted`].
    pub async fn restore_memory(
        &self,
        user_id: UserId,
        memory_id: MemoryId,
    ) -> StoreResult<MemoryDto> {
        let mut tx = self.pool.begin().await?;
        let current = lock_memory_tx(&mut tx, user_id, memory_id).await?;
        if current.deleted_at.is_none() {
            let row = sqlx::query_as::<_, MemoryDto>(&format!(
                "SELECT {MEMORY_SELECT_COLUMNS} FROM memories m WHERE m.id = $1"
            ))
            .bind(memory_id)
            .fetch_one(&mut *tx)
            .await?;
            return Ok(row);
        }

        let row = sqlx::query_as::<_, MemoryDto>(&format!(
            "UPDATE memories AS m SET deleted_at = NULL
             WHERE m.id = $1 AND m.deleted_at > now() - make_interval(secs => $2)
             RETURNING {MEMORY_SELECT_COLUMNS}"
        ))
        .bind(memory_id)
        .bind(MEMORY_UNDO_WINDOW_SECS)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or(StoreError::Conflict(ErrorCode::MemoryDeleted))?;

        invalidate_memory_state_tx(&mut tx, user_id).await?;
        Self::enqueue_memory_reindex_tx(&mut tx, user_id).await?;
        tx.commit().await?;
        Ok(row)
    }

    /// Drops the text, excerpt and embedding of memories deleted longer than the undo window
    /// ago, keeping only the content hash as a tombstone. Returns the number scrubbed.
    pub async fn scrub_deleted_memories(&self) -> StoreResult<u64> {
        let scrubbed = sqlx::query(
            "UPDATE memories
             SET content = '', source_excerpt = '', embedding = NULL,
                 embedding_model_id = NULL, embedding_revision = 0
             WHERE deleted_at IS NOT NULL
               AND deleted_at <= now() - make_interval(secs => $1)
               AND (content <> '' OR source_excerpt <> '' OR embedding IS NOT NULL)",
        )
        .bind(MEMORY_UNDO_WINDOW_SECS)
        .execute(&self.pool)
        .await?;
        Ok(scrubbed.rows_affected())
    }

    /// Replaces a fact or preference with a corrected successor. The predecessor stays as an
    /// audit trail (`superseded_by`) but never influences recall again.
    pub async fn supersede_memory(
        &self,
        user_id: UserId,
        memory_id: MemoryId,
        replacement: SaveMemoryInput<'_>,
    ) -> StoreResult<MemoryDto> {
        let prepared = prepare_memory(&replacement)?;
        let mut tx = self.pool.begin().await?;
        let current = lock_memory_tx(&mut tx, user_id, memory_id).await?;
        if current.deleted_at.is_some() {
            return Err(StoreError::Conflict(ErrorCode::MemoryDeleted));
        }
        if current.superseded_at.is_some() {
            return Err(StoreError::Conflict(ErrorCode::MemoryChanged));
        }
        let same_slot = current.scope == replacement.scope
            && current.project_id == replacement.project_id
            && current.assistant_id == replacement.assistant_id
            && current.kind == replacement.kind
            && matches!(current.kind, MemoryKind::Fact | MemoryKind::Preference);
        if !same_slot {
            return Err(StoreError::InvalidInput(ErrorCode::MemorySourceInvalid));
        }
        ensure_memory_source_tx(&mut tx, user_id, &replacement).await?;

        let (successor, _) =
            insert_or_reuse_memory_tx(&mut tx, user_id, &replacement, &prepared).await?;
        if successor.id != memory_id {
            sqlx::query(
                "UPDATE memories SET superseded_at = now(), superseded_by = $2 WHERE id = $1",
            )
            .bind(memory_id)
            .bind(successor.id)
            .execute(&mut *tx)
            .await?;
            invalidate_memory_state_tx(&mut tx, user_id).await?;
            Self::enqueue_memory_reindex_tx(&mut tx, user_id).await?;
        }
        tx.commit().await?;
        Ok(successor)
    }

    // ── Profile and recall ────────────────────────────────────────────────────

    /// Builds the small stable profile of admitted facts and preferences (preferences first),
    /// bounded to a handful of short entries.
    pub async fn stable_memory_profile(
        &self,
        user_id: UserId,
        visibility: &MemoryVisibility,
    ) -> StoreResult<Vec<MemoryDto>> {
        let rows = sqlx::query_as::<_, MemoryDto>(&format!(
            "SELECT {MEMORY_SELECT_COLUMNS}
             FROM memories m
             WHERE m.user_id = $1 AND {VISIBLE_SQL} AND {ACTIVE_SQL}
               AND m.kind IN ('fact'::memory_kind, 'preference'::memory_kind)
               AND m.admission IN ('curated'::memory_admission, 'durable'::memory_admission)
             ORDER BY CASE m.kind WHEN 'preference'::memory_kind THEN 0 ELSE 1 END,
                      m.updated_at DESC, m.id DESC
             LIMIT $5"
        ))
        .bind(user_id)
        .bind(visibility.account)
        .bind(visibility.project_id)
        .bind(visibility.assistant_id)
        .bind(PROFILE_CANDIDATES)
        .fetch_all(&self.pool)
        .await?;

        let mut profile = Vec::new();
        let mut bytes = 0;
        for memory in rows {
            if profile.len() < PROFILE_MAX_ITEMS
                && bytes + memory.content.len() <= PROFILE_MAX_BYTES
            {
                bytes += memory.content.len();
                profile.push(memory);
            }
        }
        Ok(profile)
    }

    /// Recalls memories relevant to `query.text` by combining recent admitted memories,
    /// trigram-accelerated lexical matches, and (when an embedding is supplied and matches
    /// the configured embedding target) cosine-nearest vectors. Results are scoped to the
    /// caller's visibility and bounded in count and bytes.
    pub async fn recall_memories(
        &self,
        query: &MemoryRecallQuery<'_>,
    ) -> StoreResult<MemoryRecall> {
        let tokens = memory_tokens(query.text);
        let mut candidates: Vec<MemoryDto> = Vec::new();
        let mut seen: HashSet<MemoryId> = HashSet::new();
        let mut scores: HashMap<MemoryId, f64> = HashMap::new();

        // Recent admitted memories form the baseline; lexical hits search the full history.
        let recent = sqlx::query_as::<_, MemoryDto>(&format!(
            "SELECT {MEMORY_SELECT_COLUMNS}
             FROM memories m
             WHERE m.user_id = $1 AND {VISIBLE_SQL} AND {ACTIVE_SQL} AND {ELIGIBLE_SQL}
             ORDER BY m.updated_at DESC, m.id DESC
             LIMIT $5"
        ))
        .bind(query.user_id)
        .bind(query.visibility.account)
        .bind(query.visibility.project_id)
        .bind(query.visibility.assistant_id)
        .bind(RECALL_RECENT_LIMIT)
        .fetch_all(&self.pool)
        .await?;
        for memory in recent {
            if seen.insert(memory.id) {
                candidates.push(memory);
            }
        }

        if !tokens.is_empty() {
            let lexical = sqlx::query_as::<_, MemoryDto>(&format!(
                "SELECT {MEMORY_SELECT_COLUMNS}
                 FROM memories m
                 WHERE m.user_id = $1 AND {VISIBLE_SQL} AND {ACTIVE_SQL} AND {ELIGIBLE_SQL}
                   AND EXISTS (SELECT 1 FROM unnest($5::text[]) AS t(token)
                               WHERE m.content ILIKE '%' || t.token || '%')
                 ORDER BY m.updated_at DESC, m.id DESC
                 LIMIT $6"
            ))
            .bind(query.user_id)
            .bind(query.visibility.account)
            .bind(query.visibility.project_id)
            .bind(query.visibility.assistant_id)
            .bind(&tokens)
            .bind(RECALL_LEXICAL_LIMIT)
            .fetch_all(&self.pool)
            .await?;
            for memory in lexical {
                if seen.insert(memory.id) {
                    candidates.push(memory);
                }
            }
        }

        for memory in &candidates {
            let text = memory.content.to_lowercase();
            let mut score = 0.0;
            if tokens.is_empty() {
                if matches!(memory.kind, MemoryKind::Fact | MemoryKind::Preference) {
                    score = 0.75;
                }
            } else {
                for token in &tokens {
                    if token_matches(&text, token) {
                        score += 1.0;
                    }
                }
            }
            scores.insert(memory.id, score);
        }

        let mut mode = MemoryRecallMode::Lexical;
        let mut degraded = false;
        let mut events = Vec::new();
        if let Some(embedding) = query.embedding {
            match self.vector_recall(query, embedding).await {
                Ok(VectorRecall::Hits(hits)) => {
                    mode = MemoryRecallMode::Hybrid;
                    for (memory, distance) in hits {
                        *scores.entry(memory.id).or_insert(0.0) += (1.0 - distance) * 4.0;
                        if seen.insert(memory.id) {
                            candidates.push(memory);
                        }
                    }
                }
                Ok(VectorRecall::TargetMismatch) => {
                    degraded = true;
                    events = vec!["embedding_unavailable", "lexical_fallback"];
                }
                Err(StoreError::InvalidInput(_)) => {
                    degraded = true;
                    events = vec!["embedding_invalid", "lexical_fallback"];
                }
                Err(error) => {
                    warn!(%error, "memory vector recall failed; using lexical results");
                    degraded = true;
                    events = vec!["vector_query_failed", "lexical_fallback"];
                }
            }
        }

        candidates.sort_by(|a, b| {
            let (sa, sb) = (
                scores.get(&a.id).copied().unwrap_or(0.0),
                scores.get(&b.id).copied().unwrap_or(0.0),
            );
            sb.total_cmp(&sa)
        });
        let mut items = Vec::new();
        let mut bytes = 0;
        for memory in candidates {
            let score = scores.get(&memory.id).copied().unwrap_or(0.0);
            if score <= 0.0
                || items.len() >= RECALL_MAX_ITEMS
                || bytes + memory.content.len() > RECALL_MAX_BYTES
            {
                continue;
            }
            bytes += memory.content.len();
            items.push(memory);
        }
        Ok(MemoryRecall {
            items,
            mode,
            degraded,
            events,
        })
    }

    async fn vector_recall(
        &self,
        query: &MemoryRecallQuery<'_>,
        embedding: MemoryQueryEmbedding<'_>,
    ) -> StoreResult<VectorRecall> {
        let literal = vector_literal(embedding.vector)?;
        let dimensions = i32::try_from(embedding.vector.len())
            .map_err(|_| StoreError::InvalidInput(ErrorCode::BadRequest))?;

        // The query vector is only comparable with vectors from the live embedding target.
        let target: (Option<ModelId>, i64) = sqlx::query_as(
            "SELECT embedding_model_id, embedding_revision FROM app_settings WHERE id = true",
        )
        .fetch_one(&self.pool)
        .await?;
        let (Some(target_model), revision) = target else {
            return Ok(VectorRecall::TargetMismatch);
        };
        if target_model != embedding.model_id {
            return Ok(VectorRecall::TargetMismatch);
        }

        let rows = sqlx::query(&format!(
            "SELECT {MEMORY_SELECT_COLUMNS}, m.embedding <=> $5::text::vector AS distance
             FROM memories m
             WHERE m.user_id = $1 AND {VISIBLE_SQL} AND {ACTIVE_SQL} AND {ELIGIBLE_SQL}
               AND m.embedding IS NOT NULL AND vector_dims(m.embedding) = $6
               AND m.embedding_model_id = $7 AND m.embedding_revision = $8
             ORDER BY m.embedding <=> $5::text::vector ASC
             LIMIT $9"
        ))
        .bind(query.user_id)
        .bind(query.visibility.account)
        .bind(query.visibility.project_id)
        .bind(query.visibility.assistant_id)
        .bind(&literal)
        .bind(dimensions)
        .bind(target_model)
        .bind(revision)
        .bind(RECALL_VECTOR_LIMIT)
        .fetch_all(&self.pool)
        .await?;

        let mut hits = Vec::new();
        for row in &rows {
            let distance: f64 = row.try_get("distance")?;
            if distance < RECALL_VECTOR_MAX_DISTANCE {
                hits.push((MemoryDto::from_row(row)?, distance));
            }
        }
        Ok(VectorRecall::Hits(hits))
    }

    // ── Embedding index ───────────────────────────────────────────────────────

    /// Lists active memories whose embedding is missing or was produced for another embedding
    /// target (`model_id`, `revision`), oldest update first.
    pub async fn list_memories_pending_index(
        &self,
        user_id: UserId,
        model_id: ModelId,
        revision: i64,
        limit: i64,
    ) -> StoreResult<Vec<MemoryIndexCandidate>> {
        Ok(sqlx::query_as(&format!(
            "SELECT m.id, m.content
             FROM memories m
             WHERE m.user_id = $1 AND {ACTIVE_SQL}
               AND (m.embedding IS NULL OR m.embedding_model_id IS DISTINCT FROM $2
                    OR m.embedding_revision <> $3)
             ORDER BY m.updated_at ASC, m.id ASC
             LIMIT $4"
        ))
        .bind(user_id)
        .bind(model_id)
        .bind(revision)
        .bind(limit.clamp(1, 200))
        .fetch_all(&self.pool)
        .await?)
    }

    /// Stores an embedding only if the memory is still active and its text is unchanged
    /// since it was embedded. Returns `false` when the memory moved on meanwhile.
    pub async fn save_memory_embedding(
        &self,
        user_id: UserId,
        memory_id: MemoryId,
        embedded_content: &str,
        vector: &[f32],
        model_id: ModelId,
        revision: i64,
    ) -> StoreResult<bool> {
        let literal = vector_literal(vector)?;
        let saved = sqlx::query(&format!(
            "UPDATE memories AS m
             SET embedding = $4::text::vector, embedding_model_id = $5, embedding_revision = $6
             WHERE m.id = $1 AND m.user_id = $2 AND m.content = $3 AND {ACTIVE_SQL}"
        ))
        .bind(memory_id)
        .bind(user_id)
        .bind(embedded_content)
        .bind(&literal)
        .bind(model_id)
        .bind(revision)
        .execute(&self.pool)
        .await?;
        Ok(saved.rows_affected() == 1)
    }

    pub(crate) async fn enqueue_memory_reindex_tx(
        tx: &mut Transaction<'_, Postgres>,
        user_id: UserId,
    ) -> StoreResult<()> {
        Self::enqueue_background_job_tx(
            tx,
            BackgroundJobKind::MemoryReindex,
            &format!("memory_reindex:{}", user_id.as_uuid()),
            user_id,
            &json!({}),
        )
        .await?;
        Ok(())
    }

    // ── Verified skills ───────────────────────────────────────────────────────

    /// Promotes (or replaces) a private verified skill. The promotion is checked against the
    /// live account preference, source conversation and task revision in one transaction.
    pub async fn save_verified_skill(
        &self,
        user_id: UserId,
        input: &SaveVerifiedSkillInput<'_>,
    ) -> StoreResult<VerifiedSkillDetail> {
        validate_verified_skill(input)?;
        let mut tx = self.pool.begin().await?;

        sqlx::query("INSERT INTO user_preferences (user_id) VALUES ($1) ON CONFLICT DO NOTHING")
            .bind(user_id)
            .execute(&mut *tx)
            .await?;
        let memory_enabled: bool = sqlx::query_scalar(
            "SELECT memory_enabled FROM user_preferences WHERE user_id = $1 FOR UPDATE",
        )
        .bind(user_id)
        .fetch_one(&mut *tx)
        .await?;
        if !memory_enabled {
            return Err(StoreError::Conflict(ErrorCode::MemoryChanged));
        }

        let (thread_project, thread_memory, kind, has_task, task_revision) =
            sqlx::query_as::<_, (Option<ProjectId>, bool, ThreadKind, bool, i64)>(
                "SELECT t.project_id, t.memory_enabled, t.kind,
                    (t.task_state IS NOT NULL) AS has_task, t.task_revision
             FROM threads t JOIN runs r ON r.thread_id = t.id
             WHERE t.id = $1 AND t.user_id = $2 AND r.id = $3
               AND r.status IN ('running'::run_status, 'waiting_user'::run_status,
                                'waiting_resource'::run_status)
             FOR UPDATE OF t",
            )
            .bind(input.thread_id)
            .bind(user_id)
            .bind(input.run_id)
            .fetch_optional(&mut *tx)
            .await?
            .ok_or(StoreError::InvalidInput(ErrorCode::MemorySourceInvalid))?;
        if kind != ThreadKind::Direct {
            return Err(StoreError::InvalidInput(ErrorCode::MemorySourceInvalid));
        }
        if !thread_memory {
            return Err(StoreError::Conflict(ErrorCode::MemoryChanged));
        }
        if !has_task {
            return Err(StoreError::InvalidInput(ErrorCode::BadRequest));
        }
        if task_revision != input.expected_task_revision {
            return Err(StoreError::Conflict(ErrorCode::Conflict));
        }
        let project_id = if input.project_scoped {
            Some(thread_project.ok_or(StoreError::InvalidInput(ErrorCode::ProjectInvalid))?)
        } else {
            None
        };

        let row = sqlx::query_as::<_, VerifiedSkillDetail>(&format!(
            "INSERT INTO verified_skills (
                 id, user_id, project_id, name, description, body, source_thread_id,
                 source_run_id, source_objective, source_task_revision, source_evidence
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
             ON CONFLICT (user_id, name) DO UPDATE SET
                 project_id = EXCLUDED.project_id,
                 description = EXCLUDED.description,
                 body = EXCLUDED.body,
                 source_thread_id = EXCLUDED.source_thread_id,
                 source_run_id = EXCLUDED.source_run_id,
                 source_objective = EXCLUDED.source_objective,
                 source_task_revision = EXCLUDED.source_task_revision,
                 source_evidence = EXCLUDED.source_evidence,
                 updated_at = now()
             RETURNING {SKILL_SELECT_COLUMNS}, body, source_thread_id, source_run_id,
                       source_objective, source_task_revision, source_evidence"
        ))
        .bind(SkillId::new_v7())
        .bind(user_id)
        .bind(project_id)
        .bind(input.name)
        .bind(input.description.trim())
        .bind(input.body)
        .bind(input.thread_id)
        .bind(input.run_id)
        .bind(input.source_objective)
        .bind(task_revision)
        .bind(input.source_evidence)
        .fetch_one(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(row)
    }

    /// Lists skill metadata (no bodies) visible to an account, optionally within a project,
    /// plus the total number of visible skills.
    pub async fn list_verified_skills(
        &self,
        user_id: UserId,
        project_id: Option<ProjectId>,
        limit: i64,
    ) -> StoreResult<(Vec<VerifiedSkillSummary>, i64)> {
        let limit = if limit <= 0 || limit > SKILL_LIST_MAX {
            SKILL_LIST_MAX
        } else {
            limit
        };
        let rows = sqlx::query(&format!(
            "SELECT {SKILL_SELECT_COLUMNS}, count(*) OVER () AS total
             FROM verified_skills
             WHERE user_id = $1 AND (project_id IS NULL OR project_id = $2)
             ORDER BY name ASC
             LIMIT $3"
        ))
        .bind(user_id)
        .bind(project_id)
        .bind(limit)
        .fetch_all(&self.pool)
        .await?;

        let total = match rows.first() {
            Some(row) => row.try_get("total")?,
            None => 0,
        };
        let skills = rows
            .iter()
            .map(VerifiedSkillSummary::from_row)
            .collect::<sqlx::Result<Vec<_>>>()?;
        Ok((skills, total))
    }

    /// Reads one skill with its body, if visible in the given project context.
    pub async fn get_verified_skill(
        &self,
        user_id: UserId,
        project_id: Option<ProjectId>,
        name: &str,
    ) -> StoreResult<VerifiedSkillDetail> {
        let row = sqlx::query_as::<_, VerifiedSkillDetail>(&format!(
            "SELECT {SKILL_SELECT_COLUMNS}, body, source_thread_id, source_run_id,
                    source_objective, source_task_revision, source_evidence
             FROM verified_skills
             WHERE user_id = $1 AND name = $2 AND (project_id IS NULL OR project_id = $3)"
        ))
        .bind(user_id)
        .bind(name)
        .bind(project_id)
        .fetch_optional(&self.pool)
        .await?
        .ok_or(StoreError::NotFound)?;
        Ok(row)
    }

    /// Every skill of an account across all projects, by name.
    pub async fn list_all_verified_skills(
        &self,
        user_id: UserId,
        limit: i64,
    ) -> StoreResult<Vec<VerifiedSkillSummary>> {
        Ok(sqlx::query_as::<_, VerifiedSkillSummary>(&format!(
            "SELECT {SKILL_SELECT_COLUMNS} FROM verified_skills
             WHERE user_id = $1
             ORDER BY name ASC, id ASC
             LIMIT $2"
        ))
        .bind(user_id)
        .bind(limit)
        .fetch_all(&self.pool)
        .await?)
    }

    /// Deletes a verified skill.
    pub async fn delete_verified_skill(
        &self,
        user_id: UserId,
        skill_id: SkillId,
    ) -> StoreResult<()> {
        let deleted = sqlx::query("DELETE FROM verified_skills WHERE id = $1 AND user_id = $2")
            .bind(skill_id)
            .bind(user_id)
            .execute(&self.pool)
            .await?;
        if deleted.rows_affected() == 0 {
            return Err(StoreError::NotFound);
        }
        Ok(())
    }
}

enum VectorRecall {
    Hits(Vec<(MemoryDto, f64)>),
    TargetMismatch,
}

/// Locked identity of an existing memory used to validate transitions.
#[derive(FromRow)]
struct LockedMemory {
    scope: MemoryScope,
    project_id: Option<ProjectId>,
    assistant_id: Option<AssistantId>,
    kind: MemoryKind,
    updated_at: DateTime<Utc>,
    deleted_at: Option<DateTime<Utc>>,
    superseded_at: Option<DateTime<Utc>>,
}

/// Validated, normalized memory fields derived from a [`SaveMemoryInput`].
struct PreparedMemory {
    content: String,
    content_hash: String,
    admission: AdmissionKind,
    source_excerpt: String,
}

async fn lock_memory_tx(
    tx: &mut Transaction<'_, Postgres>,
    user_id: UserId,
    memory_id: MemoryId,
) -> StoreResult<LockedMemory> {
    sqlx::query_as(
        "SELECT scope, project_id, assistant_id, kind,
                updated_at, deleted_at, superseded_at
         FROM memories WHERE id = $1 AND user_id = $2 FOR UPDATE",
    )
    .bind(memory_id)
    .bind(user_id)
    .fetch_optional(&mut **tx)
    .await?
    .ok_or(StoreError::NotFound)
}

/// Bumps the account's `memory_revision` (stale extraction jobs then skip themselves) and
/// drops frozen per-conversation profiles so corrections and deletions apply immediately.
async fn invalidate_memory_state_tx(
    tx: &mut Transaction<'_, Postgres>,
    user_id: UserId,
) -> StoreResult<()> {
    sqlx::query(
        "INSERT INTO user_preferences (user_id, memory_revision) VALUES ($1, 1)
         ON CONFLICT (user_id) DO UPDATE
         SET memory_revision = user_preferences.memory_revision + 1",
    )
    .bind(user_id)
    .execute(&mut **tx)
    .await?;
    sqlx::query(
        "UPDATE threads SET memory_context = NULL, memory_profile_expires_at = NULL
         WHERE user_id = $1 AND memory_context IS NOT NULL",
    )
    .bind(user_id)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

/// Verifies the project or assistant a scoped memory points at belongs to the account.
async fn ensure_memory_owner_scope_tx(
    tx: &mut Transaction<'_, Postgres>,
    user_id: UserId,
    input: &SaveMemoryInput<'_>,
) -> StoreResult<()> {
    let owned: bool = match (input.scope, input.project_id, input.assistant_id) {
        (MemoryScope::Account, _, _) => true,
        (MemoryScope::Project, Some(project_id), _) => {
            sqlx::query_scalar(
                "SELECT EXISTS(SELECT 1 FROM projects WHERE id = $1 AND user_id = $2)",
            )
            .bind(project_id)
            .bind(user_id)
            .fetch_one(&mut **tx)
            .await?
        }
        (MemoryScope::Assistant, _, Some(assistant_id)) => {
            sqlx::query_scalar(
                "SELECT EXISTS(SELECT 1 FROM assistants
                               WHERE id = $1 AND user_id = $2 AND archived_at IS NULL)",
            )
            .bind(assistant_id)
            .bind(user_id)
            .fetch_one(&mut **tx)
            .await?
        }
        _ => false,
    };
    if owned {
        Ok(())
    } else {
        Err(StoreError::NotFound)
    }
}

/// Enforces provenance for automatic and agent memories: the source conversation must allow
/// memory, match the memory's scope, and (for facts and preferences) contain the excerpt the
/// user actually said. User saves need no source.
async fn ensure_memory_source_tx(
    tx: &mut Transaction<'_, Postgres>,
    user_id: UserId,
    input: &SaveMemoryInput<'_>,
) -> StoreResult<()> {
    if input.source == MemorySource::User {
        return Ok(());
    }
    let (Some(thread_id), Some(run_id)) = (input.source_thread_id, input.source_run_id) else {
        return Err(StoreError::InvalidInput(ErrorCode::MemorySourceInvalid));
    };

    let (kind, thread_assistant, thread_project, thread_memory, account_memory) = sqlx::query_as::<
        _,
        (
            ThreadKind,
            Option<AssistantId>,
            Option<ProjectId>,
            bool,
            bool,
        ),
    >(
        "SELECT t.kind, t.assistant_id, t.project_id, t.memory_enabled,
                COALESCE(up.memory_enabled, true) AS account_memory_enabled
         FROM threads t
         LEFT JOIN user_preferences up ON up.user_id = t.user_id
         WHERE t.id = $1 AND t.user_id = $2",
    )
    .bind(thread_id)
    .bind(user_id)
    .fetch_optional(&mut **tx)
    .await?
    .ok_or(StoreError::InvalidInput(ErrorCode::MemorySourceInvalid))?;
    if !thread_memory || !account_memory {
        return Err(StoreError::Conflict(ErrorCode::MemoryChanged));
    }
    let scope_matches = match (kind, input.scope) {
        (ThreadKind::BotDirect, MemoryScope::Assistant) => thread_assistant == input.assistant_id,
        (ThreadKind::Direct, MemoryScope::Account) => true,
        (ThreadKind::Direct, MemoryScope::Project) => thread_project == input.project_id,
        _ => false,
    };
    if !scope_matches {
        return Err(StoreError::InvalidInput(ErrorCode::MemorySourceInvalid));
    }

    let run_status: Option<RunStatus> = sqlx::query_scalar(
        "SELECT status FROM runs WHERE id = $1 AND thread_id = $2 AND NOT archived",
    )
    .bind(run_id)
    .bind(thread_id)
    .fetch_optional(&mut **tx)
    .await?;
    let Some(run_status) = run_status else {
        return Err(StoreError::InvalidInput(ErrorCode::MemorySourceInvalid));
    };
    if input.source == MemorySource::Automatic && run_status != RunStatus::Completed {
        return Err(StoreError::InvalidInput(ErrorCode::MemorySourceInvalid));
    }

    if matches!(input.kind, MemoryKind::Fact | MemoryKind::Preference) {
        let said: bool = sqlx::query_scalar(
            "SELECT EXISTS (
                 SELECT 1 FROM messages m
                 WHERE m.run_id = $1 AND m.thread_id = $2 AND m.role = 'user'::message_role
                   AND NOT m.archived AND position($3 IN m.content) > 0
                 UNION ALL
                 SELECT 1 FROM run_inputs ri
                 WHERE ri.run_id = $1 AND position($3 IN ri.message) > 0
                 UNION ALL
                 SELECT 1 FROM run_instructions i
                 WHERE i.run_id = $1 AND i.user_id = $4 AND i.canonical_seq IS NOT NULL
                   AND position($3 IN i.content) > 0
             )",
        )
        .bind(run_id)
        .bind(thread_id)
        .bind(input.source_excerpt)
        .bind(user_id)
        .fetch_one(&mut **tx)
        .await?;
        if !said {
            return Err(StoreError::InvalidInput(ErrorCode::MemorySourceInvalid));
        }
    }
    Ok(())
}

/// Inserts a memory, or reuses an identical active one. Returns the memory and whether a new
/// row was created.
async fn insert_or_reuse_memory_tx(
    tx: &mut Transaction<'_, Postgres>,
    user_id: UserId,
    input: &SaveMemoryInput<'_>,
    prepared: &PreparedMemory,
) -> StoreResult<(MemoryDto, bool)> {
    let project = input.project_id;
    let assistant = input.assistant_id;
    let scope = input.scope;

    if input.source != MemorySource::User {
        let tombstoned: bool = sqlx::query_scalar(
            "SELECT EXISTS(
                 SELECT 1 FROM memories
                 WHERE user_id = $1 AND scope = $2::memory_scope AND content_hash = $3
                   AND project_id IS NOT DISTINCT FROM $4
                   AND assistant_id IS NOT DISTINCT FROM $5
                   AND deleted_at IS NOT NULL
             )",
        )
        .bind(user_id)
        .bind(scope)
        .bind(&prepared.content_hash)
        .bind(project)
        .bind(assistant)
        .fetch_one(&mut **tx)
        .await?;
        if tombstoned {
            return Err(StoreError::Conflict(ErrorCode::MemoryDeleted));
        }
    }

    let existing = sqlx::query_as::<_, MemoryDto>(&format!(
        "SELECT {MEMORY_SELECT_COLUMNS}
         FROM memories m
         WHERE m.user_id = $1 AND m.scope = $2::memory_scope AND m.content_hash = $3
           AND m.project_id IS NOT DISTINCT FROM $4
           AND m.assistant_id IS NOT DISTINCT FROM $5
           AND {ACTIVE_SQL}
         ORDER BY m.created_at ASC
         LIMIT 1
         FOR UPDATE OF m"
    ))
    .bind(user_id)
    .bind(scope)
    .bind(&prepared.content_hash)
    .bind(project)
    .bind(assistant)
    .fetch_optional(&mut **tx)
    .await?;
    if let Some(memory) = existing {
        if input.source != MemorySource::User
            || (memory.source == MemorySource::User
                && memory.admission == prepared.admission
                && memory.source_thread_id.is_none()
                && memory.source_run_id.is_none()
                && memory.source_excerpt.is_none())
        {
            return Ok((memory, false));
        }
        // The owner takes responsibility for the selected admission and content.
        let row = sqlx::query_as::<_, MemoryDto>(&format!(
            "UPDATE memories AS m
             SET admission = $2::memory_admission, source = 'user'::memory_source,
                 source_thread_id = NULL, source_run_id = NULL, source_excerpt = '',
                 observed_at = now(), updated_at = now()
             WHERE m.id = $1
             RETURNING {MEMORY_SELECT_COLUMNS}"
        ))
        .bind(memory.id)
        .bind(prepared.admission)
        .fetch_one(&mut **tx)
        .await?;
        invalidate_memory_state_tx(tx, user_id).await?;
        return Ok((row, false));
    }

    let row = sqlx::query_as::<_, MemoryDto>(&format!(
        "INSERT INTO memories AS m (
             id, user_id, scope, project_id, assistant_id, content, content_hash, admission,
             kind, source, source_thread_id, source_run_id, source_excerpt, observed_at, expires_at
         ) VALUES (
             $1, $2, $3::memory_scope, $4, $5, $6, $7, $8::memory_admission,
             $9::memory_kind, $10::memory_source, $11, $12, $13, COALESCE($14, now()), $15
         )
         RETURNING {MEMORY_SELECT_COLUMNS}"
    ))
    .bind(MemoryId::new_v7())
    .bind(user_id)
    .bind(scope)
    .bind(project)
    .bind(assistant)
    .bind(&prepared.content)
    .bind(&prepared.content_hash)
    .bind(prepared.admission)
    .bind(input.kind)
    .bind(input.source)
    .bind(
        input
            .source_thread_id
            .filter(|_| input.source != MemorySource::User),
    )
    .bind(
        input
            .source_run_id
            .filter(|_| input.source != MemorySource::User),
    )
    .bind(&prepared.source_excerpt)
    .bind(input.observed_at)
    .bind(input.expires_at)
    .fetch_one(&mut **tx)
    .await?;
    Ok((row, true))
}

/// Validates scope fields and provenance, producing the normalized values to persist.
fn prepare_memory(input: &SaveMemoryInput<'_>) -> StoreResult<PreparedMemory> {
    let content = validate_memory_content(input.content)?;
    let scope_valid = matches!(
        (input.scope, input.project_id, input.assistant_id),
        (MemoryScope::Account, None, None)
            | (MemoryScope::Project, Some(_), None)
            | (MemoryScope::Assistant, None, Some(_))
    );
    if !scope_valid {
        return Err(StoreError::InvalidInput(ErrorCode::BadRequest));
    }

    let (admission, source_excerpt) = match input.source {
        // The old excerpt does not prove a user's manually entered text.
        MemorySource::User => (input.admission, String::new()),
        MemorySource::Automatic | MemorySource::Agent => {
            if input.source_run_id.is_none() || input.source_thread_id.is_none() {
                return Err(StoreError::InvalidInput(ErrorCode::MemorySourceInvalid));
            }
            match input.kind {
                MemoryKind::Fact | MemoryKind::Preference => {
                    if input.source_excerpt.trim().is_empty() {
                        return Err(StoreError::InvalidInput(ErrorCode::MemorySourceInvalid));
                    }
                    if input.admission != AdmissionKind::Durable {
                        return Err(StoreError::InvalidInput(ErrorCode::MemoryAdmissionRequired));
                    }
                    (AdmissionKind::Durable, input.source_excerpt.to_owned())
                }
                MemoryKind::ThreadSummary | MemoryKind::ProjectSummary => {
                    (AdmissionKind::Episodic, input.source_excerpt.to_owned())
                }
            }
        }
    };
    Ok(PreparedMemory {
        content_hash: memory_content_hash(content),
        content: content.to_owned(),
        admission,
        source_excerpt,
    })
}

fn validate_memory_content(content: &str) -> StoreResult<&str> {
    let content = content.trim();
    if content.is_empty() || content.len() > MEMORY_CONTENT_MAX_BYTES {
        return Err(StoreError::InvalidInput(ErrorCode::MemoryContentInvalid));
    }
    Ok(content)
}

/// SHA-256 of the lowercased, whitespace-normalized text: the identity used for dedupe and
/// deletion tombstones.
fn memory_content_hash(content: &str) -> String {
    let normalized = content
        .to_lowercase()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    hex::encode(Sha256::digest(normalized.as_bytes()))
}

/// Escapes `\`, `%` and `_` so user text is matched literally by `ILIKE ... ESCAPE '\'`.
fn escape_like(text: &str) -> String {
    let mut escaped = String::with_capacity(text.len());
    for ch in text.chars() {
        if matches!(ch, '\\' | '%' | '_') {
            escaped.push('\\');
        }
        escaped.push(ch);
    }
    escaped
}

/// Renders a validated embedding as a pgvector text literal.
fn vector_literal(vector: &[f32]) -> StoreResult<String> {
    if vector.is_empty()
        || vector.len() > VECTOR_MAX_DIMENSIONS
        || vector.iter().any(|value| !value.is_finite())
        || vector.iter().all(|value| *value == 0.0)
    {
        return Err(StoreError::InvalidInput(ErrorCode::BadRequest));
    }
    let mut literal = String::with_capacity(vector.len() * 10 + 2);
    literal.push('[');
    for (index, value) in vector.iter().enumerate() {
        if index > 0 {
            literal.push(',');
        }
        // Writing into a String cannot fail.
        let _ = write!(literal, "{value}");
    }
    literal.push(']');
    Ok(literal)
}

fn is_han(ch: char) -> bool {
    matches!(ch as u32, 0x3400..=0x4DBF | 0x4E00..=0x9FFF | 0xF900..=0xFAFF | 0x20000..=0x2A6DF)
}

/// Function words that would otherwise match inside unrelated words (our/borrow, in/inspect)
/// and make almost every English turn recall the same records.
fn is_noise_word(word: &str) -> bool {
    matches!(
        word,
        "a" | "an"
            | "the"
            | "and"
            | "or"
            | "of"
            | "at"
            | "to"
            | "from"
            | "for"
            | "with"
            | "without"
            | "by"
            | "in"
            | "on"
            | "as"
            | "i"
            | "me"
            | "my"
            | "we"
            | "our"
            | "us"
            | "you"
            | "your"
            | "it"
            | "its"
            | "this"
            | "that"
            | "these"
            | "those"
            | "here"
            | "there"
            | "what"
            | "which"
            | "who"
            | "when"
            | "where"
            | "how"
            | "is"
            | "are"
            | "am"
            | "was"
            | "were"
            | "be"
            | "been"
            | "do"
            | "does"
            | "did"
            | "have"
            | "has"
            | "had"
            | "can"
            | "could"
            | "would"
            | "should"
            | "shall"
            | "will"
            | "please"
            | "not"
            | "now"
    )
}

/// Splits a query into lowercase word tokens plus Han bigrams (simple tokenization does not
/// segment Chinese), without noise words.
fn memory_tokens(query: &str) -> Vec<String> {
    let lowered = query.to_lowercase();
    let mut unique: HashSet<String> = HashSet::new();
    for word in lowered
        .split(|ch: char| !ch.is_alphanumeric())
        .filter(|word| !word.is_empty() && !is_noise_word(word))
    {
        let chars: Vec<char> = word.chars().collect();
        if chars.len() > 1 {
            unique.insert(word.to_owned());
        }
        for pair in chars.windows(2) {
            if pair.iter().all(|ch| is_han(*ch)) {
                unique.insert(pair.iter().collect());
            }
        }
    }
    let mut tokens: Vec<String> = unique.into_iter().collect();
    tokens.sort();
    tokens
}

/// Latin tokens must match whole words (time must not match lifetimes); Han bigrams match
/// as substrings.
fn token_matches(text: &str, token: &str) -> bool {
    if token.is_empty() {
        return false;
    }
    if token.chars().any(is_han) {
        return text.contains(token);
    }
    let mut offset = 0;
    while let Some(index) = text[offset..].find(token) {
        let start = offset + index;
        let end = start + token.len();
        let left_ok = text[..start]
            .chars()
            .next_back()
            .is_none_or(|ch| !ch.is_alphanumeric());
        let right_ok = text[end..]
            .chars()
            .next()
            .is_none_or(|ch| !ch.is_alphanumeric());
        if left_ok && right_ok {
            return true;
        }
        offset = end;
    }
    false
}

fn validate_verified_skill(input: &SaveVerifiedSkillInput<'_>) -> StoreResult<()> {
    if !is_slug(input.name)
        || input.description.trim().is_empty()
        || input.description.len() > SKILL_DESCRIPTION_MAX_BYTES
        || input.body.trim().is_empty()
        || input.body.len() > SKILL_BODY_MAX_BYTES
        || !input.source_evidence.is_array()
    {
        return Err(StoreError::InvalidInput(ErrorCode::BadRequest));
    }
    Ok(())
}
