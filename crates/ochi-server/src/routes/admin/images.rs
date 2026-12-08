use std::time::Duration;

use axum::Json;
use chrono::Utc;
use ochi_engine::models::provider_config_from_records;
use ochi_llm::images::{
    GeneratedImage, ImageOptions, generate_image, validate_image_model_options,
};
use ochi_llm::trace::TraceContext;
use ochi_protocol::domain::ArtifactDto;
use ochi_protocol::i18n::ErrorCode;
use ochi_protocol::ids::UserId;
use ochi_store::artifacts::SaveArtifactInput;
use ochi_store::providers::{ModelImageConfig, ModelRecord, ProviderRecord};
use ochi_store::{StoreError, StoreResult};
use serde::Deserialize;
use serde_json::{Value, json};
use uuid::Uuid;

use crate::error::ApiResult;
use crate::extractors::AdminUser;
use crate::routes::util::double_option;
use crate::state::AppState;
use ochi_engine::artifacts::ArtifactError;

use super::localized;

const TEST_PROMPT: &str = "A small orange circle on a plain white background. No text.";
const TEST_TIMEOUT_SECONDS: u32 = 180;

// A patch field is absent (keep), `null` (clear) or a value (set).
#[allow(clippy::option_option)]
#[derive(Deserialize)]
pub(super) struct ImageConfigPatch {
    #[serde(default, deserialize_with = "double_option")]
    size: Option<Option<String>>,
    #[serde(default, deserialize_with = "double_option")]
    quality: Option<Option<String>>,
    #[serde(default, deserialize_with = "double_option")]
    output_format: Option<Option<String>>,
    #[serde(default, deserialize_with = "double_option")]
    background: Option<Option<String>>,
    #[serde(default, deserialize_with = "double_option")]
    supports_edit: Option<Option<bool>>,
}

#[allow(clippy::option_option)]
fn update_option(current: &mut Option<String>, supplied: Option<Option<String>>) {
    if let Some(supplied) = supplied {
        *current = supplied
            .map(|text| text.trim().to_owned())
            .filter(|text| !text.is_empty());
    }
}

fn options(config: ModelImageConfig) -> ImageOptions {
    ImageOptions {
        size: config.size,
        quality: config.quality,
        output_format: config.output_format,
        background: config.background,
        ..ImageOptions::default()
    }
}

pub(super) fn apply_config(
    model: &mut ModelRecord,
    patch: Option<ImageConfigPatch>,
) -> StoreResult<()> {
    let mut config = model.image_config();
    if let Some(patch) = patch {
        update_option(&mut config.size, patch.size);
        update_option(&mut config.quality, patch.quality);
        update_option(&mut config.output_format, patch.output_format);
        update_option(&mut config.background, patch.background);
        if let Some(supports_edit) = patch.supports_edit {
            config.supports_edit = supports_edit;
        }
        model.metadata["image_config"] = json!(config);
    }
    validate_image_model_options(&model.model.remote_model, &options(config))
        .map_err(|err| StoreError::InvalidInput(err.code))
}

pub(super) fn visible_model_test(raw: &Value, user_id: UserId) -> Value {
    let Some(obj) = raw.as_object() else {
        return json!({});
    };
    let mut out = serde_json::Map::new();
    let is_owner = obj.get("artifact_owner_id") == Some(&json!(user_id));
    for key in [
        "ok",
        "checked_at",
        "effort",
        "parameter_accepted",
        "error",
        "error_code",
        "error_params",
        "detail",
    ] {
        if let Some(value) = obj.get(key) {
            out.insert(key.to_owned(), value.clone());
        }
    }
    if is_owner && let Some(artifact) = obj.get("artifact") {
        out.insert("artifact".to_owned(), artifact.clone());
    }
    Value::Object(out)
}

pub(super) async fn test_model(
    state: &AppState,
    admin: &AdminUser,
    provider: &ProviderRecord,
    model: &ModelRecord,
) -> ApiResult<Json<Value>> {
    let owner = admin.user.id;
    let _account = state.engine.accounts().begin(owner)?;
    let computer = state.store.ensure_main_assistant(owner).await?;
    let mut config = state
        .engine
        .traces()
        .attach(provider_config_from_records(provider, model, ""));
    config.timeout_seconds = config.timeout_seconds.min(TEST_TIMEOUT_SECONDS);
    let mut options = options(model.image_config());
    TEST_PROMPT.clone_into(&mut options.prompt);

    let generated = tokio::time::timeout(
        Duration::from_secs(u64::from(TEST_TIMEOUT_SECONDS)),
        generate_image(
            &config,
            &options,
            TraceContext::with_purpose("test_connection"),
        ),
    )
    .await;
    let outcome = match generated {
        Ok(Ok(image)) => save_sample(
            state,
            owner,
            computer.computer_id.as_str(),
            model,
            &options,
            image,
        )
        .await
        .map_err(|code| {
            (
                code,
                None,
                "failed to save the generated image sample".to_owned(),
            )
        }),
        Ok(Err(err)) => {
            let detail = err.display_message();
            Err((err.code, err.params, detail))
        }
        Err(_) => Err((
            ErrorCode::ProviderConnectionFailed,
            None,
            "image model test timed out".to_owned(),
        )),
    };
    let mut result = json!({
        "ok": outcome.is_ok(),
        "checked_at": Utc::now(),
        "effort": "",
        "parameter_accepted": false,
    });
    match outcome {
        Ok(artifact) => {
            result["artifact"] = json!(artifact);
            result["artifact_owner_id"] = json!(owner);
        }
        Err((code, params, detail)) => {
            result["error_code"] = json!(code);
            result["error"] = json!(localized(code, params.as_ref(), admin.locale));
            result["detail"] = json!(detail);
        }
    }
    state.store.save_model_test(model.model.id, &result).await?;
    Ok(Json(visible_model_test(&result, owner)))
}

async fn save_sample(
    state: &AppState,
    owner: UserId,
    computer_id: &str,
    model: &ModelRecord,
    options: &ImageOptions,
    image: GeneratedImage,
) -> Result<ArtifactDto, ErrorCode> {
    let id = Uuid::new_v4().simple().to_string();
    let name = format!("image-{}.{}", &id[..8], image.extension);
    let path = format!("/data/published/{id}/{name}");
    let size = i64::try_from(image.data.len()).map_err(|_| ErrorCode::PayloadTooLarge)?;
    let (storage_key, _) = state
        .artifacts
        .store_stream(owner, &path, image.data.as_slice())
        .await
        .map_err(|err| match err {
            ArtifactError::TooLarge => ErrorCode::PayloadTooLarge,
            _ => ErrorCode::InternalError,
        })?;
    let generation = json!({
        "prompt": options.prompt,
        "revised_prompt": image.revised_prompt,
        "model_id": model.model.id,
        "model_name": model.model.name,
        "size": image.size.unwrap_or_else(|| format!("{}x{}", image.width, image.height)),
        "quality": image.quality.as_ref().or(options.quality.as_ref()),
        "output_format": image.extension,
        "width": image.width,
        "height": image.height,
    });
    match state
        .store
        .save_artifact(SaveArtifactInput {
            user_id: owner,
            thread_id: None,
            run_id: None,
            computer_id,
            name: &name,
            path: &path,
            source_path: &path,
            storage_key: &storage_key,
            mime_type: &image.mime_type,
            size,
            generation: Some(&generation),
        })
        .await
    {
        Ok(record) => Ok(record.artifact),
        Err(err) => {
            state.artifacts.remove(&storage_key).await;
            Err(err.error_code())
        }
    }
}
