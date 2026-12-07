//! Singleton site-wide application settings (`app_settings`).

use ochi_protocol::domain::AppSettings;
use sqlx::types::Json;

use crate::Store;
use crate::error::StoreResult;

const APP_SETTINGS_COLUMNS: &str = "
    system_prompt, max_tool_rounds, compaction_model_id, memory_model_id, embedding_model_id,
    title_model_id, image_model_id, debug_mode, embedding_revision, speech_settings,
    bot_model_id, bot_effort, bot_process_visible, client_releases
";

impl Store {
    /// Reads the singleton `app_settings` row, creating it with defaults if missing.
    pub async fn get_app_settings(&self) -> StoreResult<AppSettings> {
        let query = format!(
            "INSERT INTO app_settings (id) VALUES (true)
             ON CONFLICT (id) DO UPDATE SET id = EXCLUDED.id
             RETURNING {APP_SETTINGS_COLUMNS}"
        );
        Ok(sqlx::query_as(&query).fetch_one(&self.pool).await?)
    }

    /// Persists updated site-wide application settings, bumping `embedding_revision`
    /// automatically when `embedding_model_id` changes.
    pub async fn save_app_settings(&self, settings: &AppSettings) -> StoreResult<AppSettings> {
        let query = format!(
            "INSERT INTO app_settings (
                 id, system_prompt, max_tool_rounds, compaction_model_id, memory_model_id,
                 embedding_model_id, title_model_id, image_model_id, debug_mode,
                 speech_settings, bot_model_id, bot_effort, bot_process_visible,
                 client_releases, updated_at
             ) VALUES (
                 true, $1, $2, $3, $4,
                 $5, $6, $7, $8,
                 $9, $10, $11, $12,
                 $13, now()
             )
             ON CONFLICT (id) DO UPDATE SET
                 embedding_revision = CASE
                     WHEN app_settings.embedding_model_id IS DISTINCT FROM EXCLUDED.embedding_model_id
                     THEN app_settings.embedding_revision + 1
                     ELSE app_settings.embedding_revision
                 END,
                 system_prompt = EXCLUDED.system_prompt,
                 max_tool_rounds = EXCLUDED.max_tool_rounds,
                 compaction_model_id = EXCLUDED.compaction_model_id,
                 memory_model_id = EXCLUDED.memory_model_id,
                 embedding_model_id = EXCLUDED.embedding_model_id,
                 title_model_id = EXCLUDED.title_model_id,
                 image_model_id = EXCLUDED.image_model_id,
                 debug_mode = EXCLUDED.debug_mode,
                 speech_settings = EXCLUDED.speech_settings,
                 bot_model_id = EXCLUDED.bot_model_id,
                 bot_effort = EXCLUDED.bot_effort,
                 bot_process_visible = EXCLUDED.bot_process_visible,
                 client_releases = EXCLUDED.client_releases,
                 updated_at = now()
             RETURNING {APP_SETTINGS_COLUMNS}"
        );
        Ok(sqlx::query_as(&query)
            .bind(&settings.system_prompt)
            .bind(settings.max_tool_rounds)
            .bind(settings.compaction_model_id)
            .bind(settings.memory_model_id)
            .bind(settings.embedding_model_id)
            .bind(settings.title_model_id)
            .bind(settings.image_model_id)
            .bind(settings.debug_mode)
            .bind(Json(&settings.speech_settings))
            .bind(settings.bot_model_id)
            .bind(&settings.bot_effort)
            .bind(settings.bot_process_visible)
            .bind(&settings.client_releases)
            .fetch_one(&self.pool)
            .await?)
    }
}
