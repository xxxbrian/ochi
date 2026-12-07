//! Projects, project file listings, and `file_grants` of immutable artifacts to Bots and Runs.
//!
//! A grant names an exact [`ArtifactId`] version. Bot grants are tied to a project and are
//! re-verified on every access: they stop resolving the moment the project no longer
//! contains the artifact, without any cleanup job.

use std::collections::HashSet;

use ochi_protocol::domain::{ArtifactDto, ProjectDto};
use ochi_protocol::i18n::ErrorCode;
use ochi_protocol::ids::{ArtifactId, AssistantId, ComputerId, ProjectId, RunId, ThreadId, UserId};
use sqlx::{FromRow, Postgres, Transaction};

use crate::Store;
use crate::artifacts::{ARTIFACT_SELECT_COLUMNS, ArtifactRecord, MAX_ARTIFACTS_PER_REQUEST};
use crate::error::{StoreError, StoreResult};

const PROJECT_NAME_MAX_CHARS: usize = 120;
const PROJECT_INSTRUCTIONS_MAX_BYTES: usize = 32_000;
const PROJECT_FILE_LIMIT: i64 = 200;

const PROJECT_SELECT_COLUMNS: &str = "
    p.id, p.name, p.instructions, p.workspace_path, p.created_at, p.updated_at,
    (SELECT COUNT(*) FROM threads t
     WHERE t.project_id = p.id AND t.kind = 'direct'::thread_kind) AS thread_count
";

/// Predicate (aliases `p` = projects, `a` = artifacts): the project's own conversations
/// produced the artifact or carry it as a visible attachment, OR the artifact was uploaded
/// directly into the project's workspace uploads directory (`<workspace_path>/uploads/...`).
const PROJECT_HAS_ARTIFACT: &str = "(
    EXISTS (
        SELECT 1 FROM threads src
        WHERE src.project_id = p.id AND src.user_id = a.user_id AND (
            src.id = a.thread_id
            OR EXISTS (
                SELECT 1 FROM messages m
                WHERE m.thread_id = src.id AND NOT m.archived
                  AND m.attachments @> jsonb_build_array(jsonb_build_object('id', a.id::text))
            )
        )
    )
    OR (
        p.workspace_path <> ''
        AND left(a.path, char_length(p.workspace_path) + 9) = p.workspace_path || '/uploads/'
        AND EXISTS (
            SELECT 1 FROM assistants main_asst
            WHERE main_asst.user_id = p.user_id
              AND main_asst.kind = 'main'::assistant_kind
              AND main_asst.computer_id = a.computer_id
        )
    )
)";

/// One artifact reachable through a project.
#[derive(Debug, Clone, PartialEq, Eq, FromRow)]
pub struct ProjectFile {
    pub project_id: ProjectId,
    pub artifact_id: ArtifactId,
    pub name: String,
}

/// Identity of the run asking to read a stored artifact.
#[derive(Debug, Clone)]
pub struct ArtifactAccessScope<'a> {
    pub user_id: UserId,
    pub assistant_id: AssistantId,
    pub thread_id: ThreadId,
    pub run_id: RunId,
    /// The Bot's Computer; `None` for the main assistant, whose files carry no Computer.
    pub bot_computer_id: Option<&'a ComputerId>,
}

/// Where a Bot-to-Bot delivery may copy files from: the sender's own Computer, thread, or
/// files already granted to the sender's run.
#[derive(Debug, Clone)]
pub(crate) struct GrantSource<'a> {
    pub computer: &'a ComputerId,
    pub thread: ThreadId,
    pub run: RunId,
}

impl Store {
    // ── Projects ──────────────────────────────────────────────────────────────

    /// Creates a project with its stable workspace path.
    pub async fn create_project(
        &self,
        user_id: UserId,
        name: &str,
        instructions: &str,
    ) -> StoreResult<ProjectDto> {
        let name = validate_project(name, instructions)?;
        let project_id = ProjectId::new_v7();
        let workspace_path = format!("/data/projects/{}-{project_id}", project_slug(name));
        sqlx::query(
            "INSERT INTO projects (id, user_id, name, instructions, workspace_path)
             VALUES ($1, $2, $3, $4, $5)",
        )
        .bind(project_id)
        .bind(user_id)
        .bind(name)
        .bind(instructions)
        .bind(&workspace_path)
        .execute(&self.pool)
        .await?;
        self.get_project(user_id, project_id).await
    }

    /// Updates a project's name and instructions; the workspace path never changes.
    pub async fn update_project(
        &self,
        user_id: UserId,
        project_id: ProjectId,
        name: &str,
        instructions: &str,
    ) -> StoreResult<ProjectDto> {
        let name = validate_project(name, instructions)?;
        let updated = sqlx::query(
            "UPDATE projects SET name = $3, instructions = $4, updated_at = now()
             WHERE id = $1 AND user_id = $2",
        )
        .bind(project_id)
        .bind(user_id)
        .bind(name)
        .bind(instructions)
        .execute(&self.pool)
        .await?;
        if updated.rows_affected() == 0 {
            return Err(StoreError::NotFound);
        }
        self.get_project(user_id, project_id).await
    }

    /// Loads one project owned by `user_id`.
    pub async fn get_project(
        &self,
        user_id: UserId,
        project_id: ProjectId,
    ) -> StoreResult<ProjectDto> {
        let row = sqlx::query_as::<_, ProjectDto>(&format!(
            "SELECT {PROJECT_SELECT_COLUMNS} FROM projects p WHERE p.id = $1 AND p.user_id = $2"
        ))
        .bind(project_id)
        .bind(user_id)
        .fetch_optional(&self.pool)
        .await?
        .ok_or(StoreError::NotFound)?;
        Ok(row)
    }

    /// Lists the account's projects, most recently updated first.
    pub async fn list_projects(&self, user_id: UserId) -> StoreResult<Vec<ProjectDto>> {
        let rows = sqlx::query_as::<_, ProjectDto>(&format!(
            "SELECT {PROJECT_SELECT_COLUMNS}
             FROM projects p
             WHERE p.user_id = $1
             ORDER BY p.updated_at DESC, p.id ASC"
        ))
        .bind(user_id)
        .fetch_all(&self.pool)
        .await?;
        Ok(rows)
    }

    /// Deletes a project. Its conversations detach (their workspace files stay), while
    /// project-scoped memories, skills and Bot file grants are removed with it.
    pub async fn delete_project(&self, user_id: UserId, project_id: ProjectId) -> StoreResult<()> {
        let deleted = sqlx::query("DELETE FROM projects WHERE id = $1 AND user_id = $2")
            .bind(project_id)
            .bind(user_id)
            .execute(&self.pool)
            .await?;
        if deleted.rows_affected() == 0 {
            return Err(StoreError::NotFound);
        }
        Ok(())
    }

    /// Lists artifacts reachable through a project's conversations, newest first.
    pub async fn list_project_files(
        &self,
        user_id: UserId,
        project_id: ProjectId,
    ) -> StoreResult<Vec<ProjectFile>> {
        self.get_project(user_id, project_id).await?;
        let rows = sqlx::query_as::<_, ProjectFile>(&format!(
            "SELECT p.id AS project_id, a.id AS artifact_id, a.name
             FROM projects p
             JOIN artifacts a ON a.user_id = p.user_id
             WHERE p.id = $2 AND p.user_id = $1 AND {PROJECT_HAS_ARTIFACT}
             ORDER BY a.created_at DESC, a.id ASC
             LIMIT $3"
        ))
        .bind(user_id)
        .bind(project_id)
        .bind(PROJECT_FILE_LIMIT)
        .fetch_all(&self.pool)
        .await?;
        Ok(rows)
    }

    // ── Bot project file grants ───────────────────────────────────────────────

    /// Lists the project files a Bot may currently read. Grants whose artifact is no longer
    /// reachable through the project are filtered out, not trusted.
    pub async fn list_bot_project_files(
        &self,
        user_id: UserId,
        bot_id: AssistantId,
    ) -> StoreResult<Vec<ProjectFile>> {
        self.get_assistant(user_id, bot_id).await?;
        let rows = sqlx::query_as::<_, ProjectFile>(&format!(
            "SELECT g.project_id, a.id AS artifact_id, a.name
             FROM file_grants g
             JOIN projects p ON p.id = g.project_id
             JOIN artifacts a ON a.id = g.artifact_id AND a.user_id = p.user_id
             WHERE g.assistant_id = $1 AND {PROJECT_HAS_ARTIFACT}
             ORDER BY a.name ASC, a.id ASC"
        ))
        .bind(bot_id)
        .fetch_all(&self.pool)
        .await?;
        Ok(rows)
    }

    /// Grants one project artifact version to a Bot. The Bot's version advances so a parked
    /// run notices that its authority changed.
    pub async fn grant_project_file_to_bot(
        &self,
        user_id: UserId,
        bot_id: AssistantId,
        project_id: ProjectId,
        artifact_id: ArtifactId,
    ) -> StoreResult<()> {
        let mut tx = self.pool.begin().await?;
        touch_active_bot_tx(&mut tx, user_id, bot_id).await?;
        let granted = sqlx::query(&format!(
            "INSERT INTO file_grants (artifact_id, assistant_id, project_id)
             SELECT a.id, $2, p.id
             FROM projects p
             JOIN artifacts a ON a.user_id = p.user_id
             WHERE p.user_id = $1 AND p.id = $3 AND a.id = $4 AND {PROJECT_HAS_ARTIFACT}
             ON CONFLICT (artifact_id, assistant_id, run_id)
             DO UPDATE SET project_id = EXCLUDED.project_id"
        ))
        .bind(user_id)
        .bind(bot_id)
        .bind(project_id)
        .bind(artifact_id)
        .execute(&mut *tx)
        .await?;
        if granted.rows_affected() == 0 {
            return Err(StoreError::NotFound);
        }
        tx.commit().await?;
        Ok(())
    }

    /// Revokes a Bot's project file grant (idempotent).
    pub async fn revoke_project_file_from_bot(
        &self,
        user_id: UserId,
        bot_id: AssistantId,
        project_id: ProjectId,
        artifact_id: ArtifactId,
    ) -> StoreResult<()> {
        let mut tx = self.pool.begin().await?;
        touch_active_bot_tx(&mut tx, user_id, bot_id).await?;
        sqlx::query(
            "DELETE FROM file_grants
             WHERE assistant_id = $1 AND project_id = $2 AND artifact_id = $3",
        )
        .bind(bot_id)
        .bind(project_id)
        .bind(artifact_id)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(())
    }

    // ── Run file grants ───────────────────────────────────────────────────────

    /// Grants artifacts the account owns to one of its runs.
    pub async fn grant_files_to_run(
        &self,
        user_id: UserId,
        run_id: RunId,
        artifact_ids: &[ArtifactId],
    ) -> StoreResult<()> {
        let mut tx = self.pool.begin().await?;
        let owned: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM runs r JOIN threads t ON t.id = r.thread_id
                           WHERE r.id = $1 AND t.user_id = $2)",
        )
        .bind(run_id)
        .bind(user_id)
        .fetch_one(&mut *tx)
        .await?;
        if !owned {
            return Err(StoreError::NotFound);
        }
        let ids = distinct_artifact_ids(artifact_ids)?;
        let expected = u64::try_from(ids.len()).unwrap_or(u64::MAX);
        if grant_run_files_tx(&mut tx, user_id, run_id, &ids).await? != expected {
            return Err(StoreError::NotFound);
        }
        tx.commit().await?;
        Ok(())
    }

    /// Revokes one artifact grant from a run (idempotent).
    pub async fn revoke_run_file_grant(
        &self,
        user_id: UserId,
        run_id: RunId,
        artifact_id: ArtifactId,
    ) -> StoreResult<()> {
        sqlx::query(
            "DELETE FROM file_grants g
             USING artifacts a
             WHERE g.run_id = $2 AND g.artifact_id = $3
               AND a.id = g.artifact_id AND a.user_id = $1",
        )
        .bind(user_id)
        .bind(run_id)
        .bind(artifact_id)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    /// Lists the artifacts granted to a run.
    pub async fn list_run_file_grants(
        &self,
        user_id: UserId,
        run_id: RunId,
    ) -> StoreResult<Vec<ArtifactRecord>> {
        let rows = sqlx::query_as::<_, ArtifactRecord>(&format!(
            "SELECT {ARTIFACT_SELECT_COLUMNS}
             FROM file_grants g
             JOIN artifacts a ON a.id = g.artifact_id
             WHERE g.run_id = $2 AND a.user_id = $1
             ORDER BY a.created_at ASC, a.id ASC"
        ))
        .bind(user_id)
        .bind(run_id)
        .fetch_all(&self.pool)
        .await?;
        Ok(rows)
    }

    // ── Access recheck ────────────────────────────────────────────────────────

    /// Resolves an artifact on behalf of a run, re-evaluating every grant at call time.
    ///
    /// Readable are: the run's own thread and visible attachments, files of the Bot's own
    /// Computer, files granted to this run, and Bot project grants that still hold. Anything
    /// else is reported as [`StoreError::NotFound`].
    pub async fn get_run_artifact(
        &self,
        scope: &ArtifactAccessScope<'_>,
        artifact_id: ArtifactId,
    ) -> StoreResult<ArtifactRecord> {
        let row = sqlx::query_as::<_, ArtifactRecord>(&format!(
            "SELECT {ARTIFACT_SELECT_COLUMNS}
             FROM artifacts a
             WHERE a.id = $2 AND a.user_id = $1 AND (
                 ($3::text IS NULL AND a.computer_id = '')
                 OR ($3::text IS NOT NULL AND a.computer_id = $3)
                 OR a.thread_id = $4
                 OR EXISTS (
                     SELECT 1 FROM file_grants g WHERE g.run_id = $5 AND g.artifact_id = a.id
                 )
                 OR EXISTS (
                     SELECT 1 FROM file_grants g
                     JOIN projects p ON p.id = g.project_id AND p.user_id = a.user_id
                     WHERE g.assistant_id = $6 AND g.artifact_id = a.id AND {PROJECT_HAS_ARTIFACT}
                 )
                 OR EXISTS (
                     SELECT 1 FROM messages m
                     WHERE m.thread_id = $4 AND NOT m.archived
                       AND m.attachments @> jsonb_build_array(jsonb_build_object('id', a.id::text))
                 )
             )"
        ))
        .bind(scope.user_id)
        .bind(artifact_id)
        .bind(scope.bot_computer_id)
        .bind(scope.thread_id)
        .bind(scope.run_id)
        .bind(scope.assistant_id)
        .fetch_optional(&self.pool)
        .await?
        .ok_or(StoreError::NotFound)?;
        Ok(row)
    }

    /// Resolves several distinct artifacts through [`Store::get_run_artifact`]; any id outside
    /// the run's reach fails the whole request.
    pub async fn get_run_artifacts(
        &self,
        scope: &ArtifactAccessScope<'_>,
        artifact_ids: &[ArtifactId],
    ) -> StoreResult<Vec<ArtifactRecord>> {
        let ids = distinct_artifact_ids(artifact_ids)?;
        let mut records = Vec::with_capacity(ids.len());
        for artifact_id in ids {
            records.push(self.get_run_artifact(scope, artifact_id).await?);
        }
        Ok(records)
    }

    /// Like [`Store::list_project_files`], returning the artifacts themselves.
    pub async fn list_project_artifacts(
        &self,
        user_id: UserId,
        project_id: ProjectId,
    ) -> StoreResult<Vec<ArtifactDto>> {
        self.get_project(user_id, project_id).await?;
        let rows = sqlx::query_as::<_, ArtifactRecord>(&format!(
            "SELECT {ARTIFACT_SELECT_COLUMNS}
             FROM projects p
             JOIN artifacts a ON a.user_id = p.user_id
             WHERE p.id = $2 AND p.user_id = $1 AND {PROJECT_HAS_ARTIFACT}
             ORDER BY a.created_at DESC, a.id ASC
             LIMIT $3"
        ))
        .bind(user_id)
        .bind(project_id)
        .bind(PROJECT_FILE_LIMIT)
        .fetch_all(&self.pool)
        .await?;
        Ok(rows.into_iter().map(|record| record.artifact).collect())
    }

    /// Deletes a direct upload of the project, returning its storage key, or `None`
    /// when `artifact_id` is not one of the project's uploads.
    pub async fn delete_project_upload(
        &self,
        user_id: UserId,
        project_id: ProjectId,
        main_computer_id: &str,
        artifact_id: ArtifactId,
    ) -> StoreResult<Option<String>> {
        Ok(sqlx::query_scalar(
            "DELETE FROM artifacts a USING projects p
             WHERE a.id = $4 AND a.user_id = $1 AND a.computer_id = $3
               AND p.id = $2 AND p.user_id = $1 AND p.workspace_path <> ''
               AND left(a.path, char_length(p.workspace_path) + 9) = p.workspace_path || '/uploads/'
             RETURNING a.storage_key",
        )
        .bind(user_id)
        .bind(project_id)
        .bind(main_computer_id)
        .bind(artifact_id)
        .fetch_optional(&self.pool)
        .await?)
    }
}

/// Bumps an active Bot's version inside `tx`, failing when the Bot is unknown or archived.
async fn touch_active_bot_tx(
    tx: &mut Transaction<'_, Postgres>,
    user_id: UserId,
    bot_id: AssistantId,
) -> StoreResult<()> {
    let touched = sqlx::query(
        "UPDATE assistants SET version = version + 1
         WHERE id = $1 AND user_id = $2 AND kind = 'bot'::assistant_kind AND archived_at IS NULL",
    )
    .bind(bot_id)
    .bind(user_id)
    .execute(&mut **tx)
    .await?;
    if touched.rows_affected() == 0 {
        return Err(StoreError::NotFound);
    }
    Ok(())
}

/// Deduplicates ids (keeping request order) and enforces the per-request artifact limit.
pub(crate) fn distinct_artifact_ids(artifact_ids: &[ArtifactId]) -> StoreResult<Vec<ArtifactId>> {
    if artifact_ids.len() > MAX_ARTIFACTS_PER_REQUEST {
        return Err(StoreError::InvalidInput(ErrorCode::AttachmentsLimit));
    }
    let mut seen = HashSet::with_capacity(artifact_ids.len());
    Ok(artifact_ids
        .iter()
        .copied()
        .filter(|id| seen.insert(*id))
        .collect())
}

/// Grants artifacts the account owns to `run_id`; returns how many grants were newly written.
pub(crate) async fn grant_run_files_tx(
    tx: &mut Transaction<'_, Postgres>,
    user_id: UserId,
    run_id: RunId,
    artifact_ids: &[ArtifactId],
) -> StoreResult<u64> {
    let granted = sqlx::query(
        "INSERT INTO file_grants (artifact_id, run_id)
         SELECT a.id, $1 FROM artifacts a WHERE a.user_id = $2 AND a.id = ANY($3)
         ON CONFLICT DO NOTHING",
    )
    .bind(run_id)
    .bind(user_id)
    .bind(artifact_ids)
    .execute(&mut **tx)
    .await?;
    Ok(granted.rows_affected())
}

/// Grants a sender's files to a recipient run. Each file must belong to the sender's Computer
/// or thread, or already be granted to the sender's run; otherwise the whole delivery fails.
pub(crate) async fn grant_delivery_files_tx(
    tx: &mut Transaction<'_, Postgres>,
    user_id: UserId,
    recipient_run_id: RunId,
    sender: &GrantSource<'_>,
    artifact_ids: &[ArtifactId],
) -> StoreResult<()> {
    for artifact_id in distinct_artifact_ids(artifact_ids)? {
        let granted = sqlx::query(
            "INSERT INTO file_grants (artifact_id, run_id)
             SELECT a.id, $2 FROM artifacts a
             WHERE a.id = $3 AND a.user_id = $1 AND (
                 a.computer_id = $4
                 OR a.thread_id = $5
                 OR EXISTS (SELECT 1 FROM file_grants g WHERE g.run_id = $6 AND g.artifact_id = a.id)
             )
             ON CONFLICT DO NOTHING",
        )
        .bind(user_id)
        .bind(recipient_run_id)
        .bind(artifact_id)
        .bind(sender.computer)
        .bind(sender.thread)
        .bind(sender.run)
        .execute(&mut **tx)
        .await?;
        if granted.rows_affected() == 0 {
            return Err(StoreError::NotFound);
        }
    }
    Ok(())
}

fn validate_project<'a>(name: &'a str, instructions: &str) -> StoreResult<&'a str> {
    let name = name.trim();
    if name.is_empty()
        || name.chars().count() > PROJECT_NAME_MAX_CHARS
        || instructions.len() > PROJECT_INSTRUCTIONS_MAX_BYTES
    {
        return Err(StoreError::InvalidInput(ErrorCode::ProjectInvalid));
    }
    Ok(name)
}

/// Lowercase ASCII slug (at most 48 characters) used inside a project's workspace path.
fn project_slug(name: &str) -> String {
    let mut slug = String::new();
    for ch in name.to_lowercase().chars() {
        if ch.is_ascii_alphanumeric() {
            slug.push(ch);
        } else if !slug.is_empty() && !slug.ends_with('-') {
            slug.push('-');
        }
        if slug.len() >= 48 {
            break;
        }
    }
    let slug = slug.trim_matches('-');
    if slug.is_empty() {
        "project".to_owned()
    } else {
        slug.to_owned()
    }
}
