use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use ochi_engine::artifacts::user_prefix as artifact_user_prefix;
use ochi_protocol::api::{RespondToRunRequest, RunSnapshotDto};
use ochi_protocol::domain::{
    CancelActor, EffectState, ItemBody, ModelKind, RunPhase, RunStatus, ToolStepOutcome, WaitKind,
    WaitingPrompt,
};
use ochi_protocol::ids::{ArtifactId, ModelId, RunId, ThreadId, UserId};
use ochi_store::artifacts::SaveArtifactInput;
use serde_json::{Value, json};
use tokio::io::AsyncWriteExt;

use super::pg::{create_user, model_input};
use super::support::{Gate, Reply, TestResult, call, eventually};
use super::{Harness, bot_rig};

const PNG: &str =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jF1sAAAAASUVORK5CYII=";
const MIB: u64 = 1 << 20;

async fn add_model(
    h: &Harness,
    name: &str,
    supports_generation: bool,
    order: i32,
) -> TestResult<ModelId> {
    let provider = h.store().get_provider(h.default_model.provider_id).await?;
    let metadata = json!({"image_config": {
        "size": "1024x1024", "quality": "low", "output_format": "png",
        "background": "opaque", "supports_edit": true
    }});
    let mut input = model_input(&provider.provider, name);
    input.kind = ModelKind::Image;
    input.supports_image_generation = supports_generation;
    input.metadata = &metadata;
    let id = h.store().save_model(input).await?.model.id;
    sqlx::query("UPDATE models SET sort_order = $2 WHERE id = $1")
        .bind(id.as_uuid())
        .bind(order)
        .execute(h.store().pool())
        .await?;
    Ok(id)
}

async fn set_model(h: &Harness, id: ModelId) -> TestResult {
    let mut settings = h.store().get_app_settings().await?;
    settings.image_model_id = Some(id);
    h.store().save_app_settings(&settings).await?;
    Ok(())
}

async fn invoke(h: &Harness, thread_id: ThreadId, arguments: Value) -> TestResult<RunSnapshotDto> {
    h.mock()?.push_chat(Reply::Tools(vec![call(
        "image-tool",
        "generate_image",
        &arguments,
    )]));
    h.mock()?.push_chat(Reply::text("Done."));
    let run = h.submit(thread_id, "Use the image tool.").await?;
    h.wait_settled(run.run_id).await?;
    Ok(h.store().get_run(run.run_id).await?)
}

fn output(run: &RunSnapshotDto, expected: ToolStepOutcome) -> TestResult<&str> {
    call_output(run, "image-tool", expected)
}

fn call_output<'a>(
    run: &'a RunSnapshotDto,
    id: &str,
    expected: ToolStepOutcome,
) -> TestResult<&'a str> {
    let (outcome, output) = run
        .items
        .iter()
        .find_map(|item| match &item.body {
            ItemBody::Tool {
                outcome, output, ..
            } if item.source_id == id => Some((*outcome, output.as_deref())),
            _ => None,
        })
        .ok_or("missing image tool result")?;
    assert_eq!(outcome, Some(expected), "{output:?}");
    Ok(output.ok_or("missing image tool output")?)
}

fn advertises_image(request: &Value) -> bool {
    request["tools"].as_array().is_some_and(|tools| {
        tools
            .iter()
            .any(|tool| tool["function"]["name"] == "generate_image")
    })
}

async fn add_reference(
    h: &Harness,
    owner: UserId,
    name: &str,
    recorded_size: u64,
    contents: Option<(&[u8], u64)>,
) -> TestResult<ArtifactId> {
    let key = format!("{}/data/files/uploads/{name}", artifact_user_prefix(owner));
    if let Some((bytes, length)) = contents {
        let path = h.artifacts.path().join(&key);
        tokio::fs::create_dir_all(path.parent().ok_or("missing fixture parent")?).await?;
        let mut file = tokio::fs::File::create(path).await?;
        file.write_all(bytes).await?;
        file.flush().await?;
        file.set_len(length).await?;
    }
    let record = h
        .store()
        .save_artifact(SaveArtifactInput {
            user_id: owner,
            thread_id: None,
            run_id: None,
            computer_id: "",
            name,
            path: &format!("/data/files/uploads/{name}"),
            source_path: "",
            storage_key: &key,
            mime_type: "image/png",
            size: i64::try_from(recorded_size)?,
            generation: None,
        })
        .await?;
    Ok(record.artifact.id)
}

#[tokio::test]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn generate_image_delivers_and_edits_with_the_selected_models() -> TestResult {
    let h = Harness::live(vec![]).await?;
    let thread = h.thread(false).await?;
    let explicit = add_model(&h, "explicit-image", true, 3).await?;
    let fallback = add_model(&h, "fallback-image", true, 2).await?;
    add_model(&h, "ineligible-image", false, 1).await?;
    h.mock()?.set_image_response(json!({
        "data": [{"b64_json": PNG, "revised_prompt": "A small clay bowl"}],
        "usage": {"input_tokens": 9, "output_tokens": 10, "total_tokens": 19}
    }));

    let run = invoke(&h, thread.id, json!({"prompt": "  A clay bowl  "})).await?;
    assert!(advertises_image(&h.mock()?.chat_requests()[0]));
    let delivered: Value = serde_json::from_str(output(&run, ToolStepOutcome::Success)?)?;
    let [artifact] = run.artifacts.as_slice() else {
        return Err("expected one delivered image".into());
    };
    let generation = artifact
        .generation
        .as_ref()
        .ok_or("missing generation metadata")?;
    assert_eq!(delivered["delivered"], true);
    assert_eq!(delivered["url"], artifact.url);
    assert_eq!(delivered["artifact"], json!(artifact));
    assert_eq!(&delivered["generation"], generation);
    assert_eq!(generation["model_id"], json!(fallback));
    assert_eq!(generation["model_name"], "fallback-image");
    assert_eq!(generation["prompt"], "A clay bowl");
    assert_eq!(generation["revised_prompt"], "A small clay bowl");
    assert_eq!(generation["size"], "1x1");
    assert_eq!(generation["quality"], "low");
    assert_eq!(generation["output_format"], "png");
    assert_eq!(run.usage.total_tokens, Some(49));
    let record = h.store().get_artifact(h.user.id, artifact.id).await?;
    let png = STANDARD.decode(PNG)?;
    assert_eq!(
        tokio::fs::read(h.artifacts.path().join(record.storage_key)).await?,
        png
    );
    assert!(record.artifact.path.starts_with("/data/published/"));

    let uploaded = add_reference(
        &h,
        h.user.id,
        "upload.png",
        png.len() as u64,
        Some((&png, png.len() as u64)),
    )
    .await?;
    set_model(&h, explicit).await?;
    let run = invoke(
        &h,
        thread.id,
        json!({
            "prompt": "Change the glaze", "size": "512x512", "quality": "high",
            "image_ids": [artifact.id, uploaded, artifact.id]
        }),
    )
    .await?;
    assert!(advertises_image(&h.mock()?.chat_requests()[2]));
    let edited: Value = serde_json::from_str(output(&run, ToolStepOutcome::Success)?)?;
    assert_eq!(edited["generation"]["model_id"], json!(explicit));
    assert_eq!(edited["generation"]["quality"], "high");

    let requests = h.mock()?.image_requests();
    let [generation, edit] = requests.as_slice() else {
        return Err("expected one generation and one edit request".into());
    };
    assert!(generation.path.ends_with("/images/generations"));
    assert_eq!(generation.content_type, "application/json");
    assert_eq!(
        serde_json::from_slice::<Value>(&generation.body)?,
        json!({
            "n": 1, "model": "fallback-image", "prompt": "A clay bowl",
            "size": "1024x1024", "quality": "low", "output_format": "png", "background": "opaque"
        })
    );
    assert!(edit.path.ends_with("/images/edits"));
    assert!(
        edit.content_type
            .starts_with("multipart/form-data; boundary=")
    );
    let body = String::from_utf8_lossy(&edit.body);
    assert_eq!(body.matches("name=\"image[]\"").count(), 2);
    assert!(body.contains("filename=\"reference-1.png\""));
    assert!(body.contains("filename=\"reference-2.png\""));
    for (field, value) in [
        ("model", "explicit-image"),
        ("prompt", "Change the glaze"),
        ("size", "512x512"),
        ("quality", "high"),
        ("output_format", "png"),
        ("background", "opaque"),
    ] {
        assert!(body.contains(&format!("name=\"{field}\"\r\n\r\n{value}\r\n")));
    }
    assert_eq!(
        edit.body
            .windows(png.len())
            .filter(|window| *window == png)
            .count(),
        2
    );
    h.finish().await
}

#[tokio::test]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn generate_image_refuses_invalid_configuration_and_references_before_provider_dispatch()
-> TestResult {
    let h = Harness::live(vec![]).await?;
    let thread = h.thread(false).await?;
    let valid = add_model(&h, "eligible-image", true, 1).await?;
    set_model(&h, valid).await?;

    let png = STANDARD.decode(PNG)?;
    let owner = create_user(h.store(), "outside-image-owner").await?;
    let size = png.len() as u64;
    let own = add_reference(&h, h.user.id, "own.png", size, Some((&png, size))).await?;
    let foreign = add_reference(&h, owner.id, "foreign.png", size, Some((&png, size))).await?;
    let invalid_format = add_reference(&h, h.user.id, "invalid.png", 4, Some((b"text", 4))).await?;
    let oversized = add_reference(&h, h.user.id, "oversized.png", 32 * MIB + 1, None).await?;
    let first = add_reference(&h, h.user.id, "large-first.png", 32 * MIB, None).await?;
    let second = add_reference(&h, h.user.id, "large-second.png", 32 * MIB, None).await?;
    let actual_oversized = add_reference(
        &h,
        h.user.id,
        "actual-oversized.png",
        size,
        Some((&png, 32 * MIB + 1)),
    )
    .await?;
    let actual_first = add_reference(
        &h,
        h.user.id,
        "actual-first.png",
        size,
        Some((&png, 32 * MIB)),
    )
    .await?;
    let actual_second = add_reference(
        &h,
        h.user.id,
        "actual-second.png",
        size,
        Some((&png, 32 * MIB)),
    )
    .await?;
    for (ids, reason) in [
        (json!([own, foreign]), "reference image is unavailable"),
        (
            json!(["https://example.invalid/ref.png"]),
            "invalid image tool arguments",
        ),
        (json!(vec![own; 9]), "too many reference images"),
        (json!([invalid_format]), "invalid reference image format"),
        (
            json!([oversized]),
            "exceed 32 MiB per image or 64 MiB total",
        ),
        (
            json!([first, second, own]),
            "exceed 32 MiB per image or 64 MiB total",
        ),
        (
            json!([actual_oversized]),
            "exceed 32 MiB per image or 64 MiB total",
        ),
        (
            json!([actual_first, actual_second, own]),
            "exceed 32 MiB per image or 64 MiB total",
        ),
    ] {
        let run = invoke(
            &h,
            thread.id,
            json!({"prompt": "Edit the image", "image_ids": ids}),
        )
        .await?;
        assert!(run.artifacts.is_empty());
        let observed = output(&run, ToolStepOutcome::NotExecuted)?;
        assert!(
            observed.contains(reason),
            "expected {reason:?}, got {observed:?}"
        );
    }

    sqlx::query("UPDATE models SET metadata = jsonb_set(metadata, '{image_config,supports_edit}', 'false') WHERE id = $1")
        .bind(valid.as_uuid())
        .execute(h.store().pool())
        .await?;
    let run = invoke(
        &h,
        thread.id,
        json!({"prompt": "Edit the image", "image_ids": [own]}),
    )
    .await?;
    assert!(
        output(&run, ToolStepOutcome::NotExecuted)?
            .contains("does not support reference image edits")
    );
    assert!(h.mock()?.image_requests().is_empty());
    h.finish().await
}

#[tokio::test]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn image_catalog_uses_live_eligibility_and_dispatch_rechecks_it() -> TestResult {
    let h = Harness::live(vec![]).await?;
    let thread = h.thread(false).await?;
    let args = json!({"prompt": "Make an image"});
    let no_model = invoke(&h, thread.id, args.clone()).await?;
    assert!(output(&no_model, ToolStepOutcome::Failure)?.contains("not present"));
    assert!(!advertises_image(&h.mock()?.chat_requests()[0]));

    let invalid = add_model(&h, "ineligible-image", false, 1).await?;
    let valid = add_model(&h, "eligible-image", true, 2).await?;
    set_model(&h, invalid).await?;
    let configured = invoke(&h, thread.id, args.clone()).await?;
    assert!(output(&configured, ToolStepOutcome::Failure)?.contains("not present"));
    assert!(!advertises_image(&h.mock()?.chat_requests()[2]));

    set_model(&h, valid).await?;
    let gate = Gate::closed();
    h.mock()?.push_chat(Reply::gated(
        &gate,
        Reply::Tools(vec![call("image-tool", "generate_image", &args)]),
    ));
    h.mock()?.push_chat(Reply::text("Done."));
    let run = h
        .submit(thread.id, "Use the currently offered image tool.")
        .await?;
    h.wait_for_chat_requests(5).await?;
    assert!(advertises_image(&h.mock()?.chat_requests()[4]));
    set_model(&h, invalid).await?;
    gate.open();
    h.wait_settled(run.run_id).await?;
    let run = h.store().get_run(run.run_id).await?;
    assert!(
        output(&run, ToolStepOutcome::NotExecuted)?.contains("does not support image generation")
    );
    assert!(!advertises_image(&h.mock()?.chat_requests()[5]));
    assert!(h.mock()?.image_requests().is_empty());
    h.finish().await
}

async fn bot_wait(h: &Harness, run: RunId, kind: WaitKind) -> TestResult<WaitingPrompt> {
    h.wait_for_status(run, RunStatus::WaitingUser).await?;
    let RunPhase::WaitingUser { prompt } = h.store().get_run(run).await?.phase else {
        return Err("missing Bot wait".into());
    };
    assert_eq!(prompt.kind, kind);
    Ok(prompt)
}

async fn approve_image(h: &Harness, run: RunId, prompt: &WaitingPrompt) -> TestResult {
    h.engine
        .respond_to_run(
            h.user.id,
            run,
            &RespondToRunRequest::Approval {
                checkpoint_id: prompt.checkpoint_id,
                approved: true,
                note: None,
            },
        )
        .await?;
    Ok(())
}

#[tokio::test]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn bot_image_waits_for_approval_and_reuses_confirmed_delivery_on_resume() -> TestResult {
    let rig = bot_rig(vec![
        Reply::Tools(vec![
            call(
                "image-tool",
                "generate_image",
                &json!({"prompt": "A clay bowl"}),
            ),
            call(
                "second-image",
                "generate_image",
                &json!({"prompt": "A glass bowl"}),
            ),
        ]),
        Reply::text("Done."),
    ])
    .await?;
    let h = &rig.h;
    let model = add_model(h, "image-model", true, 1).await?;
    set_model(h, model).await?;
    h.mock()?
        .set_image_response(json!({"data": [{"b64_json": PNG}]}));
    let run = h.submit(rig.thread, "Make two bowl images.").await?.run_id;
    let first = bot_wait(h, run, WaitKind::Approval).await?;
    let action = first.action.as_ref().ok_or("missing image approval")?;
    assert_eq!(action.tool, "generate_image");
    assert_eq!(action.arguments["prompt"], "A clay bowl");
    assert!(h.mock()?.image_requests().is_empty());
    assert!(h.store().list_run_effects(run).await?.is_empty());
    approve_image(h, run, &first).await?;

    let second = bot_wait(h, run, WaitKind::Approval).await?;
    assert_ne!(first.checkpoint_id, second.checkpoint_id);
    let action = second.action.as_ref().ok_or("missing second approval")?;
    assert_eq!(action.arguments["prompt"], "A glass bowl");
    let effects = h.store().list_run_effects(run).await?;
    let [effect] = effects.as_slice() else {
        return Err("expected one image effect".into());
    };
    assert_eq!(effect.state, EffectState::Confirmed);
    assert_eq!(effect.occurrence, "r1/image-tool");
    assert_eq!(h.mock()?.image_requests().len(), 1);

    sqlx::query("UPDATE models SET available = false WHERE id = $1")
        .bind(model.as_uuid())
        .execute(h.store().pool())
        .await?;
    approve_image(h, run, &second).await?;
    h.wait_settled(run).await?;
    let snapshot = h.store().get_run(run).await?;
    let delivered = output(&snapshot, ToolStepOutcome::Success)?;
    assert_eq!(
        effect.result.as_ref().and_then(|r| r["output"].as_str()),
        Some(delivered)
    );
    assert!(
        call_output(&snapshot, "second-image", ToolStepOutcome::NotExecuted)?
            .contains("model_unavailable")
    );
    assert_eq!(snapshot.artifacts.len(), 1);
    assert_eq!(h.store().list_run_effects(run).await?.len(), 1);
    assert_eq!(h.mock()?.image_requests().len(), 1);
    rig.finish().await
}

#[tokio::test]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn bot_image_validation_precedes_effect_and_provider_rejection_is_confirmed() -> TestResult {
    let rig = bot_rig(vec![]).await?;
    let h = &rig.h;
    add_model(h, "gpt-image-2", true, 1).await?;
    for (args, reason) in [
        (
            json!({"prompt": "Make an image", "size": "514x514"}),
            "invalid dimensions",
        ),
        (
            json!({"prompt": "Edit an image", "image_ids": [ArtifactId::new_v4()]}),
            "reference image is unavailable",
        ),
    ] {
        h.mock()?.push_chat(Reply::Tools(vec![call(
            "image-tool",
            "generate_image",
            &args,
        )]));
        h.mock()?.push_chat(Reply::text("Done."));
        let run = h.submit(rig.thread, "Make an image.").await?.run_id;
        let prompt = bot_wait(h, run, WaitKind::Approval).await?;
        approve_image(h, run, &prompt).await?;
        h.wait_settled(run).await?;
        let snapshot = h.store().get_run(run).await?;
        assert!(output(&snapshot, ToolStepOutcome::NotExecuted)?.contains(reason));
        assert!(h.store().list_run_effects(run).await?.is_empty());
        assert!(h.mock()?.image_requests().is_empty());
    }

    h.mock()?.set_image_reply(
        422,
        json!({"error": {"message": "private provider detail"}}),
        None,
    );
    h.mock()?.push_chat(Reply::Tools(vec![call(
        "image-tool",
        "generate_image",
        &json!({"prompt": "A clay bowl"}),
    )]));
    h.mock()?.push_chat(Reply::text("Done."));
    let run = h.submit(rig.thread, "Try a valid request.").await?.run_id;
    let prompt = bot_wait(h, run, WaitKind::Approval).await?;
    approve_image(h, run, &prompt).await?;
    h.wait_settled(run).await?;
    let snapshot = h.store().get_run(run).await?;
    let failure = output(&snapshot, ToolStepOutcome::Failure)?;
    assert!(failure.contains("422"));
    assert!(!failure.contains("private provider detail"));
    let effects = h.store().list_run_effects(run).await?;
    let [effect] = effects.as_slice() else {
        return Err("expected one rejected image effect".into());
    };
    assert_eq!(effect.state, EffectState::Confirmed);
    assert_eq!(
        effect.result.as_ref().and_then(|r| r["output"].as_str()),
        Some(failure)
    );
    assert_eq!(h.mock()?.image_requests().len(), 1);
    rig.finish().await
}

#[tokio::test]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn bot_parks_and_blocks_repeated_image_requests_when_billing_is_uncertain() -> TestResult {
    let rig = bot_rig(vec![]).await?;
    let h = &rig.h;
    add_model(h, "image-model", true, 1).await?;
    let args = json!({"prompt": "A private clay bowl", "quality": "low"});
    for (idx, (status, body)) in [
        (500, json!({"error": "upstream failed"})),
        (200, json!({"data": [{"b64_json": "bm90IGFuIGltYWdl"}]})),
    ]
    .into_iter()
    .enumerate()
    {
        h.mock()?.set_image_reply(status, body, None);
        h.mock()?.push_chat(Reply::Tools(vec![call(
            "image-tool",
            "generate_image",
            &args,
        )]));
        h.mock()?.push_chat(Reply::Tools(vec![call(
            "repeat-image",
            "generate_image",
            &args,
        )]));
        h.mock()?.push_chat(Reply::text("Done."));
        let run = h.submit(rig.thread, "Make an image.").await?.run_id;
        let approval = bot_wait(h, run, WaitKind::Approval).await?;
        approve_image(h, run, &approval).await?;
        let uncertain = bot_wait(h, run, WaitKind::Uncertain).await?;
        assert_eq!(uncertain.options, ["verified", "stop"]);
        let action = uncertain.action.as_ref().ok_or("missing image details")?;
        assert_eq!(action.tool, "generate_image");
        assert_eq!(action.arguments, json!({"quality": "low"}));
        assert!(!uncertain.question.contains("private clay bowl"));
        assert_eq!(h.mock()?.image_requests().len(), idx + 1);
        let effects = h.store().list_run_effects(run).await?;
        let [effect] = effects.as_slice() else {
            return Err("expected one ambiguous image effect".into());
        };
        assert_eq!(effect.state, EffectState::Uncertain);

        h.engine
            .respond_to_run(
                h.user.id,
                run,
                &RespondToRunRequest::UncertainAck {
                    checkpoint_id: uncertain.checkpoint_id,
                    continue_run: true,
                },
            )
            .await?;
        h.wait_settled(run).await?;
        let snapshot = h.store().get_run(run).await?;
        assert!(output(&snapshot, ToolStepOutcome::Success)?.contains("may have run"));
        assert!(
            call_output(&snapshot, "repeat-image", ToolStepOutcome::NotExecuted)?
                .contains("earlier generate_image")
        );
        assert!(snapshot.artifacts.is_empty());
        let effects = h.store().list_run_effects(run).await?;
        let [effect] = effects.as_slice() else {
            return Err("expected one acknowledged image effect".into());
        };
        assert_eq!(effect.state, EffectState::Uncertain);
        assert_eq!(
            effect
                .result
                .as_ref()
                .and_then(|r| r["uncertain_ack"].as_bool()),
            Some(true)
        );
        assert_eq!(h.mock()?.image_requests().len(), idx + 1);
    }
    rig.finish().await
}

#[tokio::test]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn stopping_a_bot_image_post_keeps_the_in_flight_effect_uncertain() -> TestResult {
    let rig = bot_rig(vec![Reply::Tools(vec![call(
        "image-tool",
        "generate_image",
        &json!({"prompt": "A clay bowl"}),
    )])])
    .await?;
    let h = &rig.h;
    add_model(h, "image-model", true, 1).await?;
    let gate = Gate::closed();
    h.mock()?.set_image_reply(
        200,
        json!({"data": [{"b64_json": PNG}]}),
        Some(gate.clone()),
    );
    let run = h.submit(rig.thread, "Make an image.").await?.run_id;
    let approval = bot_wait(h, run, WaitKind::Approval).await?;
    approve_image(h, run, &approval).await?;
    eventually("provider to receive the image POST", || async {
        Ok(h.mock()?.image_requests().len() == 1)
    })
    .await?;
    assert_eq!(
        h.store().list_run_effects(run).await?[0].state,
        EffectState::Dispatched
    );
    h.engine
        .cancel_run(h.user.id, run, CancelActor::User)
        .await?;
    h.wait_for_status(run, RunStatus::Cancelled).await?;
    gate.open();
    assert_eq!(
        h.store().list_run_effects(run).await?[0].state,
        EffectState::Uncertain
    );
    assert_eq!(h.mock()?.image_requests().len(), 1);
    assert!(h.store().get_run(run).await?.artifacts.is_empty());
    rig.finish().await
}
