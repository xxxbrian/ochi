use super::{Fixture, Method, StatusCode, TestDb, TestResult, json, pg, response_json, to_bytes};
use ochi_protocol::domain::ModelKind;
use ochi_protocol::ids::{ModelId, RunId, UserId};
use ochi_store::Store;
use ochi_store::artifacts::SaveArtifactInput;

const RUNS: &str = "/api/v1/admin/runs";
const FILE_BYTES: &[u8] = b"isolated telemetry fixture bytes";

async fn seed_run(
    store: &Store,
    owner: UserId,
    model_id: ModelId,
    stored_name: &str,
) -> TestResult<RunId> {
    let thread = store
        .create_direct_thread(
            owner,
            ochi_store::threads::CreateDirectThreadInput::default(),
        )
        .await?;
    let run = RunId::new_v7();
    sqlx::query(
        "INSERT INTO runs (id, thread_id, model_id, model_name, status, usage, created_at)
         VALUES ($1, $2, $3, $4, 'completed', $5, '2025-01-02T00:00:00Z')",
    )
    .bind(run.as_uuid())
    .bind(thread.id.as_uuid())
    .bind(model_id.as_uuid())
    .bind(stored_name)
    .bind(
        json!({"input_tokens": 290, "output_tokens": 480, "total_tokens": 770, "cached_tokens": 0}),
    )
    .execute(store.pool())
    .await?;
    Ok(run)
}

async fn seed_artifact(
    fixture: &Fixture,
    owner: UserId,
    run: RunId,
    name: &str,
) -> TestResult<String> {
    let store = fixture.db.store();
    let logical_path = format!("/data/private/{name}");
    let storage_key = format!("{}/{name}", ochi_engine::artifacts::user_prefix(owner));
    let disk_path = fixture.files.path().join(&storage_key);
    tokio::fs::create_dir_all(disk_path.parent().unwrap()).await?;
    tokio::fs::write(&disk_path, FILE_BYTES).await?;
    let record = store
        .save_artifact(SaveArtifactInput {
            user_id: owner,
            thread_id: None,
            run_id: Some(run),
            computer_id: "fixture-computer",
            name,
            path: &logical_path,
            source_path: "/workspace/private/version.txt",
            storage_key: &storage_key,
            mime_type: "text/plain",
            size: i64::try_from(FILE_BYTES.len())?,
            generation: None,
        })
        .await?;
    let output = json!({ "artifact": record.artifact, "url": record.artifact.url });
    sqlx::query("UPDATE runs SET artifacts = $2, items = $3 WHERE id = $1")
        .bind(run.as_uuid())
        .bind(json!([record.artifact]))
        .bind(json!([{
            "id": "fixture-occurrence",
            "seq": 1,
            "source_id": "fixture",
            "round_id": "fixture-round",
            "state": "completed",
            "kind": "tool",
            "name": "publish_file",
            "status": "completed",
            "arguments": {"path": logical_path},
            "output": output.to_string(),
        }]))
        .execute(store.pool())
        .await?;
    Ok(record.artifact.url)
}

#[tokio::test]
#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]
async fn admin_run_records_share_model_projection_and_keep_previews_owner_scoped() -> TestResult {
    let db = TestDb::acquire().await?;
    let fixture = Fixture::start(db, None).await?;
    let admin = response_json(
        fixture
            .send(Method::GET, "/api/v1/auth/me", json!(null))
            .await?,
        StatusCode::OK,
    )
    .await?;
    let viewer: UserId = serde_json::from_value(admin["user"]["id"].clone())?;
    let other = fixture.create_account().await?;
    let store = fixture.db.store();
    let provider = pg::seed_provider(store, "http://127.0.0.1:1").await?;
    let model = pg::seed_model(
        store,
        &provider.provider,
        "fixture-model",
        ModelKind::Chat,
        true,
    )
    .await?;
    let own_run = seed_run(store, viewer, model.id, "fixture-model").await?;
    let other_run = seed_run(store, other.id, model.id, " ").await?;
    let own_url = seed_artifact(&fixture, viewer, own_run, "own.txt").await?;
    let other_url = seed_artifact(&fixture, other.id, other_run, "foreign.txt").await?;

    let filter = "from=2025-01-01T00:00:00Z&to=2025-01-03T00:00:00Z&q=fixture-model";
    let page = response_json(
        fixture
            .send(Method::GET, &format!("{RUNS}?{filter}"), json!(null))
            .await?,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(page["total"], 2);
    for run in page["items"].as_array().unwrap() {
        assert_eq!(run["model_name"], "fixture-model");
        assert_eq!(run["step_count"], 1);
        assert!(run.get("items").is_none());
    }
    let stats = response_json(
        fixture
            .send(Method::GET, &format!("{RUNS}/stats?{filter}"), json!(null))
            .await?,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(stats["usage_reported_runs"], 2);
    assert_eq!(stats["from"], "2025-01-01T00:00:00Z");
    assert_eq!(stats["to"], "2025-01-03T00:00:00Z");
    assert_eq!(
        stats["models"],
        json!([{
            "model_id": model.id, "model_name": "fixture-model", "provider_name": "QA provider",
            "runs": 2, "failed": 0, "prompt_tokens": 580, "completion_tokens": 960,
            "total_tokens": 1540, "cached_tokens": 0,
        }])
    );

    let own = response_json(
        fixture
            .send(Method::GET, &format!("{RUNS}/{own_run}"), json!(null))
            .await?,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(own["artifacts"][0]["url"], own_url);
    assert_eq!(own["artifacts"][0]["mime_type"], "text/plain");
    assert_eq!(own["artifacts"][0]["size"], FILE_BYTES.len());
    let owned = fixture.send(Method::GET, &own_url, json!(null)).await?;
    assert_eq!(owned.status(), StatusCode::OK);
    assert_eq!(&to_bytes(owned.into_body(), 1024).await?[..], FILE_BYTES);

    let foreign = response_json(
        fixture
            .send(Method::GET, &format!("{RUNS}/{other_run}"), json!(null))
            .await?,
        StatusCode::OK,
    )
    .await?;
    let file = &foreign["artifacts"][0];
    assert_eq!(file, &json!({ "id": file["id"], "name": "foreign.txt" }));
    assert_eq!(foreign["items"][0]["name"], "publish_file");
    assert!(foreign["items"][0].get("arguments").is_none());
    assert!(foreign["items"][0].get("output").is_none());
    assert_eq!(
        fixture
            .send(Method::GET, &other_url, json!(null))
            .await?
            .status(),
        StatusCode::NOT_FOUND
    );

    fixture.finish().await
}
