//! Immutable artifact metadata (`artifacts`) and per-platform client release records.
//!
//! An artifact row is identified by `(user_id, computer_id, path)`; every published
//! version of a source path receives a new row so earlier [`ArtifactId`]s keep resolving
//! to the exact bytes they were granted for.

use std::collections::HashMap;

use chrono::{DateTime, Utc};
use ochi_protocol::domain::ArtifactDto;
use ochi_protocol::i18n::ErrorCode;
use ochi_protocol::ids::{ArtifactId, RunId, ThreadId, UserId};
use serde_json::Value;
use sqlx::postgres::PgRow;
use sqlx::{FromRow, Row};

use crate::Store;
use crate::error::{StoreError, StoreResult};

/// Maximum number of distinct artifacts a single message, delivery or tool call may carry.
pub const MAX_ARTIFACTS_PER_REQUEST: usize = 12;

/// Columns selected by every artifact query (`FROM artifacts a`).
pub(crate) const ARTIFACT_SELECT_COLUMNS: &str = "
    a.id, a.user_id, a.thread_id, a.run_id, a.computer_id, a.name, a.path, NULLIF(a.source_path, '') AS source_path,
    a.storage_key, a.mime_type, a.size, a.version, a.generation, a.created_at, a.updated_at
";

/// Client platform whose release metadata is stored in `app_settings.client_releases`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum ClientPlatform {
    Android,
    Ios,
}

impl ClientPlatform {
    /// Returns the JSON key of this platform inside `client_releases`.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Android => "android",
            Self::Ios => "ios",
        }
    }
}

/// Stored artifact including its private storage identity.
#[derive(Debug, Clone)]
pub struct ArtifactRecord {
    pub artifact: ArtifactDto,
    pub user_id: UserId,
    pub thread_id: Option<ThreadId>,
    pub run_id: Option<RunId>,
    pub computer_id: String,
    pub storage_key: String,
    pub updated_at: DateTime<Utc>,
}

/// Input for publishing (or re-publishing the same path of) an artifact.
#[derive(Debug, Clone)]
pub struct SaveArtifactInput<'a> {
    pub user_id: UserId,
    pub thread_id: Option<ThreadId>,
    pub run_id: Option<RunId>,
    pub computer_id: &'a str,
    pub name: &'a str,
    pub path: &'a str,
    /// Logical path versions are numbered under; defaults to `path` when empty.
    pub source_path: &'a str,
    pub storage_key: &'a str,
    pub mime_type: &'a str,
    pub size: i64,
    pub generation: Option<&'a Value>,
}

/// Returns the authenticated content URL of an artifact.
pub fn artifact_content_url(artifact_id: ArtifactId) -> String {
    format!("/api/v1/artifacts/{artifact_id}/content")
}

impl Store {
    /// Publishes an artifact. A new path receives the next version number of its source path;
    /// re-saving an existing `(user, computer, path)` refreshes its metadata in place.
    pub async fn save_artifact(&self, input: SaveArtifactInput<'_>) -> StoreResult<ArtifactRecord> {
        if input.name.trim().is_empty() || input.path.trim().is_empty() || input.size < 0 {
            return Err(StoreError::InvalidInput(ErrorCode::BadRequest));
        }
        let source_path = if input.source_path.is_empty() {
            input.path
        } else {
            input.source_path
        };
        let mime_type = if input.mime_type.is_empty() {
            "application/octet-stream"
        } else {
            input.mime_type
        };

        let mut tx = self.pool.begin().await?;
        // Concurrent publications of one source path must not draw the same version.
        sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))")
            .bind(format!(
                "artifact:{}:{}:{source_path}",
                input.user_id.as_uuid(),
                input.computer_id
            ))
            .execute(&mut *tx)
            .await?;

        let row = sqlx::query_as::<_, ArtifactRecord>(&format!(
            "INSERT INTO artifacts AS a (
                 id, user_id, thread_id, run_id, computer_id, name, path, source_path,
                 storage_key, mime_type, size, version, generation
             ) VALUES (
                 $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11,
                 COALESCE((SELECT max(v.version) + 1 FROM artifacts v
                           WHERE v.user_id = $2 AND v.computer_id = $5 AND v.source_path = $8), 1),
                 $12
             )
             ON CONFLICT (user_id, computer_id, path) DO UPDATE SET
                 name = EXCLUDED.name,
                 mime_type = EXCLUDED.mime_type,
                 size = EXCLUDED.size,
                 thread_id = COALESCE(EXCLUDED.thread_id, a.thread_id),
                 run_id = COALESCE(EXCLUDED.run_id, a.run_id),
                 storage_key = CASE WHEN EXCLUDED.storage_key = ''
                                    THEN a.storage_key ELSE EXCLUDED.storage_key END,
                 generation = COALESCE(EXCLUDED.generation, a.generation),
                 updated_at = now()
             RETURNING {ARTIFACT_SELECT_COLUMNS}"
        ))
        .bind(ArtifactId::new_v7())
        .bind(input.user_id)
        .bind(input.thread_id)
        .bind(input.run_id)
        .bind(input.computer_id)
        .bind(input.name)
        .bind(input.path)
        .bind(source_path)
        .bind(input.storage_key)
        .bind(mime_type)
        .bind(input.size)
        .bind(input.generation)
        .fetch_one(&mut *tx)
        .await?;

        tx.commit().await?;
        Ok(row)
    }

    /// Loads one artifact owned by `user_id`.
    pub async fn get_artifact(
        &self,
        user_id: UserId,
        artifact_id: ArtifactId,
    ) -> StoreResult<ArtifactRecord> {
        let row = sqlx::query_as::<_, ArtifactRecord>(&format!(
            "SELECT {ARTIFACT_SELECT_COLUMNS} FROM artifacts a WHERE a.id = $1 AND a.user_id = $2"
        ))
        .bind(artifact_id)
        .bind(user_id)
        .fetch_optional(&self.pool)
        .await?
        .ok_or(StoreError::NotFound)?;
        Ok(row)
    }

    /// Loads distinct artifacts owned by `user_id` in request order. Any unknown id fails the
    /// whole request; more than [`MAX_ARTIFACTS_PER_REQUEST`] ids are rejected.
    pub async fn get_artifacts(
        &self,
        user_id: UserId,
        artifact_ids: &[ArtifactId],
    ) -> StoreResult<Vec<ArtifactRecord>> {
        if artifact_ids.len() > MAX_ARTIFACTS_PER_REQUEST {
            return Err(StoreError::InvalidInput(ErrorCode::AttachmentsLimit));
        }
        let mut ordered: Vec<ArtifactId> = Vec::with_capacity(artifact_ids.len());
        for id in artifact_ids {
            if !ordered.contains(id) {
                ordered.push(*id);
            }
        }
        let rows = sqlx::query_as::<_, ArtifactRecord>(&format!(
            "SELECT {ARTIFACT_SELECT_COLUMNS}
             FROM artifacts a
             WHERE a.user_id = $1 AND a.id = ANY($2)"
        ))
        .bind(user_id)
        .bind(&ordered)
        .fetch_all(&self.pool)
        .await?;

        let mut found: HashMap<ArtifactId, ArtifactRecord> = rows
            .into_iter()
            .map(|record| (record.artifact.id, record))
            .collect();
        ordered
            .iter()
            .map(|id| found.remove(id).ok_or(StoreError::NotFound))
            .collect()
    }

    /// Resolves an artifact by its stable `(user, computer, path)` identity.
    pub async fn find_artifact_by_path(
        &self,
        user_id: UserId,
        computer_id: &str,
        path: &str,
    ) -> StoreResult<ArtifactRecord> {
        let row = sqlx::query_as::<_, ArtifactRecord>(&format!(
            "SELECT {ARTIFACT_SELECT_COLUMNS}
             FROM artifacts a
             WHERE a.user_id = $1 AND a.computer_id = $2 AND a.path = $3"
        ))
        .bind(user_id)
        .bind(computer_id)
        .bind(path)
        .fetch_optional(&self.pool)
        .await?
        .ok_or(StoreError::NotFound)?;
        Ok(row)
    }

    /// Lists the account's most recently updated artifacts.
    pub async fn list_artifacts(
        &self,
        user_id: UserId,
        limit: i64,
    ) -> StoreResult<Vec<ArtifactRecord>> {
        let rows = sqlx::query_as::<_, ArtifactRecord>(&format!(
            "SELECT {ARTIFACT_SELECT_COLUMNS}
             FROM artifacts a
             WHERE a.user_id = $1
             ORDER BY a.updated_at DESC, a.id DESC
             LIMIT $2"
        ))
        .bind(user_id)
        .bind(limit.clamp(1, 200))
        .fetch_all(&self.pool)
        .await?;
        Ok(rows)
    }

    /// Lists artifacts published by one run in publication order.
    pub async fn list_run_artifacts(
        &self,
        user_id: UserId,
        run_id: RunId,
    ) -> StoreResult<Vec<ArtifactRecord>> {
        let rows = sqlx::query_as::<_, ArtifactRecord>(&format!(
            "SELECT {ARTIFACT_SELECT_COLUMNS}
             FROM artifacts a
             WHERE a.user_id = $1 AND a.run_id = $2
             ORDER BY a.created_at ASC, a.id ASC"
        ))
        .bind(user_id)
        .bind(run_id)
        .fetch_all(&self.pool)
        .await?;
        Ok(rows)
    }

    /// Lists artifacts published inside one thread in publication order.
    pub async fn list_thread_artifacts(
        &self,
        user_id: UserId,
        thread_id: ThreadId,
    ) -> StoreResult<Vec<ArtifactRecord>> {
        let rows = sqlx::query_as::<_, ArtifactRecord>(&format!(
            "SELECT {ARTIFACT_SELECT_COLUMNS}
             FROM artifacts a
             WHERE a.user_id = $1 AND a.thread_id = $2
             ORDER BY a.created_at ASC, a.id ASC"
        ))
        .bind(user_id)
        .bind(thread_id)
        .fetch_all(&self.pool)
        .await?;
        Ok(rows)
    }

    /// Lists artifacts the user attached to visible messages of a thread.
    pub async fn list_thread_input_artifacts(
        &self,
        user_id: UserId,
        thread_id: ThreadId,
    ) -> StoreResult<Vec<ArtifactRecord>> {
        let rows = sqlx::query_as::<_, ArtifactRecord>(&format!(
            "SELECT {ARTIFACT_SELECT_COLUMNS}
             FROM artifacts a
             WHERE a.user_id = $1
               AND EXISTS (
                   SELECT 1 FROM messages m
                   WHERE m.thread_id = $2 AND m.role = 'user'::message_role AND NOT m.archived
                     AND m.attachments @> jsonb_build_array(jsonb_build_object('id', a.id::text))
               )
             ORDER BY a.created_at ASC, a.id ASC"
        ))
        .bind(user_id)
        .bind(thread_id)
        .fetch_all(&self.pool)
        .await?;
        Ok(rows)
    }

    // ── Client releases ───────────────────────────────────────────────────────

    /// Reads the `client_releases` document (`{"android": {...}, "ios": {...}}`).
    pub async fn get_client_releases(&self) -> StoreResult<Value> {
        let releases: Value = sqlx::query_scalar(
            "INSERT INTO app_settings (id) VALUES (true)
             ON CONFLICT (id) DO UPDATE SET id = EXCLUDED.id
             RETURNING client_releases",
        )
        .fetch_one(&self.pool)
        .await?;
        Ok(releases)
    }

    /// Replaces one platform's release record without touching the other platform, so
    /// concurrent Android and iOS publications never overwrite each other.
    pub async fn set_client_release(
        &self,
        platform: ClientPlatform,
        release: &Value,
    ) -> StoreResult<Value> {
        let releases: Value = sqlx::query_scalar(
            "INSERT INTO app_settings (id, client_releases)
             VALUES (true, jsonb_build_object($1::text, $2::jsonb))
             ON CONFLICT (id) DO UPDATE SET
                 client_releases = app_settings.client_releases || EXCLUDED.client_releases,
                 updated_at = now()
             RETURNING client_releases",
        )
        .bind(platform.as_str())
        .bind(release)
        .fetch_one(&self.pool)
        .await?;
        Ok(releases)
    }
}

/// Decodes a row selected with [`ARTIFACT_SELECT_COLUMNS`].
impl<'r> FromRow<'r, PgRow> for ArtifactRecord {
    fn from_row(row: &'r PgRow) -> sqlx::Result<Self> {
        let mut artifact = ArtifactDto::from_row(row)?;
        artifact.url = artifact_content_url(artifact.id);
        Ok(Self {
            artifact,
            user_id: row.try_get("user_id")?,
            thread_id: row.try_get("thread_id")?,
            run_id: row.try_get("run_id")?,
            computer_id: row.try_get("computer_id")?,
            storage_key: row.try_get("storage_key")?,
            updated_at: row.try_get("updated_at")?,
        })
    }
}
