//! Shared PostgreSQL harness for the `ochi-store` and `ochi-engine` integration suites.
//!
//! Safety model (mirrors `server/AGENTS.md`):
//!
//! * Every test that needs the database carries
//!   `#[ignore = "requires OCHI_PROCESS_TEST_DATABASE_URL"]`, so a plain `cargo test` runs
//!   only the hermetic tests. Running an ignored one without the variable is a hard failure.
//! * The URL must name the disposable `ochi_process_qa` database *exactly* and must not smuggle
//!   its own `options`/`search_path`. Anything else is a hard failure, never a skip.
//! * Every test owns one `qa_test_<uuid>` schema, reached through a `search_path` startup
//!   option, so the application's own tables are never resolvable. The schema is dropped with
//!   `CASCADE` by [`TestDb::teardown`] and, as a safety net for panicking tests, on `Drop`.
//!
//! The engine suite includes this file through `#[path]`; it therefore only relies on crates
//! both packages already depend on (`sqlx`, `uuid`, `tokio`, `ochi_store`).

#![allow(dead_code)]

use std::fmt::Debug;
use std::str::FromStr;
use std::sync::LazyLock;

use ochi_protocol::api::{ModelDto, ProviderDto};
use ochi_protocol::domain::{ModelKind, ProviderProtocol, ReasoningControlKind, UserDto, UserRole};
use ochi_protocol::i18n::ErrorCode;
use ochi_store::providers::{ModelRecord, ProviderRecord, SaveModelInput, SaveProviderInput};
use ochi_store::users::NewUser;
use ochi_store::{Store, StoreError, StoreResult};
use serde_json::Value;
use sqlx::postgres::{PgConnectOptions, PgPoolOptions};
use sqlx::{Connection, PgConnection, PgPool};
use uuid::Uuid;

/// Environment variable that opts a run into the real-PostgreSQL suites.
pub const DATABASE_ENV: &str = "OCHI_PROCESS_TEST_DATABASE_URL";
/// The only database name these suites are allowed to touch.
pub const REQUIRED_DATABASE: &str = "ochi_process_qa";
/// Serializes `CREATE EXTENSION` across concurrently starting tests.
const EXTENSION_LOCK: i64 = 7_301_990;

pub type TestResult<T = ()> = Result<T, Box<dyn std::error::Error + Send + Sync>>;

/// An isolated, fully bootstrapped schema plus the [`Store`] bound to it.
#[derive(Debug)]
pub struct TestDb {
    schema: String,
    admin_url: String,
    scoped_url: String,
    store: Store,
    finished: bool,
}

impl TestDb {
    /// Bootstraps a fresh schema through [`Store::connect`] (schema install only; a fresh
    /// schema carries no in-flight work to recover).
    ///
    /// Fails loudly when the variable is unset: an explicitly included ignored test
    /// (`--include-ignored`) must never pass without a database.
    pub async fn acquire() -> TestResult<Self> {
        let (admin_url, schema) = Self::prepare_schema().await?;
        let scoped_url = scoped_url(&admin_url, &schema);
        let store = match Store::connect(&scoped_url, 8).await {
            Ok(store) => store,
            Err(err) => {
                drop_schema(&admin_url, &schema).await;
                return Err(err.into());
            }
        };
        Ok(Self {
            schema,
            admin_url,
            scoped_url,
            store,
            finished: false,
        })
    }

    /// Creates an *empty* schema (no tables) and a store over it that has neither been
    /// bootstrapped nor recovered, so bootstrap behaviour itself can be observed.
    pub async fn acquire_empty() -> TestResult<Self> {
        let (admin_url, schema) = Self::prepare_schema().await?;
        let scoped_url = scoped_url(&admin_url, &schema);
        let options = PgConnectOptions::from_str(&scoped_url)?;
        let pool = match PgPoolOptions::new()
            .max_connections(4)
            .connect_with(options)
            .await
        {
            Ok(pool) => pool,
            Err(err) => {
                drop_schema(&admin_url, &schema).await;
                return Err(err.into());
            }
        };
        Ok(Self {
            schema,
            admin_url,
            scoped_url,
            store: Store::from_pool(pool),
            finished: false,
        })
    }

    async fn prepare_schema() -> TestResult<(String, String)> {
        let Ok(admin_url) = std::env::var(DATABASE_ENV) else {
            return Err(format!(
                "{DATABASE_ENV} is not set: this test needs the disposable `{REQUIRED_DATABASE}` \
                 database"
            )
            .into());
        };
        let options = PgConnectOptions::from_str(&admin_url)
            .map_err(|_| format!("{DATABASE_ENV} is not a valid PostgreSQL URL"))?;
        let lowered = admin_url.to_ascii_lowercase();
        if options.get_database() != Some(REQUIRED_DATABASE)
            || lowered.contains("options=")
            || lowered.contains("search_path")
        {
            return Err(format!(
                "refusing to run: {DATABASE_ENV} must name exactly the disposable \
                 `{REQUIRED_DATABASE}` database without custom options"
            )
            .into());
        }

        let mut conn = PgConnection::connect(&admin_url).await?;
        let actual: String = sqlx::query_scalar("SELECT current_database()")
            .fetch_one(&mut conn)
            .await?;
        if actual != REQUIRED_DATABASE {
            return Err(format!("refusing to run: connected to `{actual}`").into());
        }

        // Extension types live in `public`, never in a schema that teardown drops.
        sqlx::query("SELECT pg_advisory_lock($1)")
            .bind(EXTENSION_LOCK)
            .execute(&mut conn)
            .await?;
        let extensions = sqlx::raw_sql(
            "CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA public;
             CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public;
             CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public;",
        )
        .execute(&mut conn)
        .await;
        sqlx::query("SELECT pg_advisory_unlock($1)")
            .bind(EXTENSION_LOCK)
            .execute(&mut conn)
            .await?;
        extensions?;

        let schema = format!("qa_test_{}", Uuid::new_v4().simple());
        sqlx::raw_sql(&format!("CREATE SCHEMA \"{schema}\""))
            .execute(&mut conn)
            .await?;
        conn.close().await?;
        Ok((admin_url, schema))
    }

    pub const fn store(&self) -> &Store {
        &self.store
    }

    pub const fn pool(&self) -> &PgPool {
        self.store.pool()
    }

    pub fn schema(&self) -> &str {
        &self.schema
    }

    /// Connection URL whose session `search_path` is this test's schema.
    pub fn scoped_url(&self) -> &str {
        &self.scoped_url
    }

    /// Runs one parameterless statement and returns the number of affected rows.
    pub async fn exec(&self, sql: &str) -> TestResult<u64> {
        Ok(sqlx::query(sql).execute(self.pool()).await?.rows_affected())
    }

    /// Runs a `SELECT count(*)`-style query.
    pub async fn count(&self, sql: &str) -> TestResult<i64> {
        Ok(sqlx::query_scalar(sql).fetch_one(self.pool()).await?)
    }

    /// Closes the pool and drops the schema with `CASCADE`, failing loudly if that is impossible.
    pub async fn teardown(mut self) -> TestResult {
        self.finished = true;
        self.store.close().await;
        drop_schema_checked(&self.admin_url, &self.schema).await
    }
}

impl Drop for TestDb {
    fn drop(&mut self) {
        if self.finished {
            return;
        }
        // A test panicked before `teardown`: clean up from a dedicated thread/runtime so the
        // disposable database does not accumulate schemas.
        let (url, schema) = (self.admin_url.clone(), self.schema.clone());
        let _ = std::thread::spawn(move || {
            if let Ok(runtime) = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
            {
                runtime.block_on(drop_schema(&url, &schema));
            }
        })
        .join();
    }
}

async fn drop_schema(admin_url: &str, schema: &str) {
    let _ = drop_schema_checked(admin_url, schema).await;
}

async fn drop_schema_checked(admin_url: &str, schema: &str) -> TestResult {
    let mut conn = PgConnection::connect(admin_url).await?;
    // A test that bailed out mid-transaction leaves pooled sessions idle-in-transaction (sqlx
    // rolls back lazily). Their table locks would block `DROP SCHEMA`, so end exactly the
    // sessions this test owns first; they are tagged with the schema name as `application_name`.
    sqlx::query(
        "SELECT pg_terminate_backend(pid) FROM pg_stat_activity
         WHERE application_name = $1 AND pid <> pg_backend_pid()",
    )
    .bind(schema)
    .execute(&mut conn)
    .await?;
    sqlx::raw_sql("SET lock_timeout = '20s'")
        .execute(&mut conn)
        .await?;
    sqlx::raw_sql(&format!("DROP SCHEMA IF EXISTS \"{schema}\" CASCADE"))
        .execute(&mut conn)
        .await?;
    conn.close().await?;
    Ok(())
}

/// Appends the percent-encoded `options=-c search_path=<schema>,public` startup option and tags
/// every session with the schema name (`application_name`) so teardown can find its own sessions.
fn scoped_url(admin_url: &str, schema: &str) -> String {
    let separator = if admin_url.contains('?') { '&' } else { '?' };
    format!(
        "{admin_url}{separator}application_name={schema}\
         &options=-c%20search_path%3D{schema}%2Cpublic"
    )
}

// ── Seed helpers ────────────────────────────────────────────────────────────

static EMPTY_OBJECT: LazyLock<Value> = LazyLock::new(|| Value::Object(serde_json::Map::new()));

pub async fn create_user(store: &Store, username: &str) -> StoreResult<UserDto> {
    create_user_with_role(store, username, UserRole::User).await
}

pub async fn create_user_with_role(
    store: &Store,
    username: &str,
    role: UserRole,
) -> StoreResult<UserDto> {
    store
        .create_user(NewUser {
            username,
            display_name: username,
            password_hash: "not-a-login",
            role,
            enabled: true,
        })
        .await
}

pub async fn seed_provider(store: &Store, base_url: &str) -> StoreResult<ProviderRecord> {
    store
        .save_provider(SaveProviderInput {
            id: None,
            name: "QA provider",
            protocol: ProviderProtocol::OpenAi,
            base_url,
            api_key: Some("sk-qa-fixture"),
            enabled: true,
            headers: &EMPTY_OBJECT,
            timeout_seconds: 30,
            discover_models: false,
            allow_no_key: false,
            catalog_provider_id: "",
        })
        .await
}

/// Builds a published-by-default model definition (chat unless changed by the caller).
pub fn model_input<'a>(provider: &ProviderDto, name: &'a str) -> SaveModelInput<'a> {
    SaveModelInput {
        id: None,
        provider_id: provider.id,
        name,
        remote_model: name,
        kind: ModelKind::Chat,
        source: "custom",
        enabled: true,
        available: true,
        is_default: false,
        context_window: 64_000,
        max_output_tokens: 0,
        supports_tools: true,
        supports_vision: false,
        supports_image_generation: false,
        structured_output: false,
        reasoning_kind: ReasoningControlKind::None,
        efforts: &[],
        default_effort: "",
        metadata: &EMPTY_OBJECT,
    }
}

pub async fn seed_model(
    store: &Store,
    provider: &ProviderDto,
    name: &str,
    kind: ModelKind,
    is_default: bool,
) -> StoreResult<ModelDto> {
    let mut input = model_input(provider, name);
    input.kind = kind;
    input.is_default = is_default;
    store
        .save_model(input)
        .await
        .map(|record: ModelRecord| record.model)
}

// ── Error assertions (StoreError is not PartialEq) ──────────────────────────

pub fn expect_conflict<T: Debug>(result: StoreResult<T>, code: ErrorCode) -> TestResult {
    match result {
        Err(StoreError::Conflict(actual)) if actual == code => Ok(()),
        other => Err(format!("expected Conflict({code:?}), got {other:?}").into()),
    }
}

pub fn expect_invalid<T: Debug>(result: StoreResult<T>, code: ErrorCode) -> TestResult {
    match result {
        Err(StoreError::InvalidInput(actual)) if actual == code => Ok(()),
        other => Err(format!("expected InvalidInput({code:?}), got {other:?}").into()),
    }
}

pub fn expect_not_found<T: Debug>(result: StoreResult<T>) -> TestResult {
    match result {
        Err(StoreError::NotFound) => Ok(()),
        other => Err(format!("expected NotFound, got {other:?}").into()),
    }
}
