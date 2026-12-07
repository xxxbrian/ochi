-- Ochi clean ground-up PostgreSQL schema (Rust / /api/v1).
-- Extensions: pgcrypto (UUID generation), pg_trgm (fuzzy search), vector (pgvector embeddings).
-- Design principles:
--   * Strictly separate canonical provider/tool history from visible chat projections.
--   * Unified assistants (main + named bots), threads (direct / bot_direct / bot_group),
--     routines (main + bot), scoped memories (account / project / assistant),
--     and background_jobs (memory_extract / memory_reindex).
--   * PostgreSQL enums & partial unique indexes enforce invariants at the database boundary.

CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE EXTENSION IF NOT EXISTS vector;

-- ── Enum Types ────────────────────────────────────────────────────────────────

CREATE TYPE user_role AS ENUM ('admin', 'user');
CREATE TYPE dictation_mode AS ENUM ('auto', 'system', 'server');
CREATE TYPE assistant_kind AS ENUM ('main', 'bot');
CREATE TYPE thread_kind AS ENUM ('direct', 'bot_direct', 'bot_group');
CREATE TYPE title_source AS ENUM ('pending', 'automatic', 'manual', 'fallback');
CREATE TYPE message_role AS ENUM ('user', 'assistant', 'system');
CREATE TYPE run_status AS ENUM (
    'queued',
    'running',
    'waiting_user',
    'waiting_resource',
    'cancelling',
    'completed',
    'cancelled',
    'failed',
    'interrupted'
);
CREATE TYPE run_origin AS ENUM ('human', 'handoff', 'peer', 'peer_reply', 'routine', 'group');
CREATE TYPE effect_state AS ENUM ('dispatched', 'confirmed', 'uncertain');
CREATE TYPE model_kind AS ENUM ('chat', 'embedding', 'image');
CREATE TYPE provider_protocol AS ENUM ('open_ai', 'open_ai_responses', 'anthropic', 'gemini');
CREATE TYPE reasoning_control_kind AS ENUM ('unknown', 'none', 'effort', 'toggle', 'budget', 'always');
CREATE TYPE memory_scope AS ENUM ('account', 'project', 'assistant');
CREATE TYPE memory_admission AS ENUM ('curated', 'durable', 'episodic');
CREATE TYPE memory_kind AS ENUM ('fact', 'preference', 'thread_summary', 'project_summary');
CREATE TYPE memory_source AS ENUM ('user', 'automatic', 'agent');
CREATE TYPE routine_delivery_mode AS ENUM ('alongside', 'in_chat');
CREATE TYPE background_job_kind AS ENUM ('memory_extract', 'memory_reindex');
CREATE TYPE background_job_status AS ENUM ('queued', 'leased', 'completed', 'skipped', 'failed');
CREATE TYPE plugin_component_kind AS ENUM ('skills', 'mcp');

-- ── 1. Users, Sessions & Preferences ──────────────────────────────────────────

CREATE TABLE users (
    id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    username      text NOT NULL UNIQUE,
    display_name  text NOT NULL,
    password_hash text NOT NULL, -- bcrypt hash compatible with legacy accounts
    role          user_role NOT NULL DEFAULT 'user',
    enabled       boolean NOT NULL DEFAULT true,
    created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE login_sessions (
    token_hash text PRIMARY KEY,
    user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at timestamptz NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX login_sessions_user_idx ON login_sessions (user_id);
CREATE INDEX login_sessions_expiry_idx ON login_sessions (expires_at);

CREATE TABLE user_preferences (
    user_id            uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    memory_enabled     boolean NOT NULL DEFAULT true,
    memory_revision    bigint NOT NULL DEFAULT 0,
    computer_default   boolean NOT NULL DEFAULT false,
    preferred_model_id uuid,
    language           text NOT NULL DEFAULT 'system'
                       CHECK (language IN ('system', 'en', 'zh-CN', 'zh-TW')),
    dictation_mode     dictation_mode NOT NULL DEFAULT 'auto',
    updated_at         timestamptz NOT NULL DEFAULT now()
);

-- ── 2. Providers, Models & Site Settings ──────────────────────────────────────

CREATE TABLE providers (
    id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    name                text NOT NULL,
    protocol            provider_protocol NOT NULL DEFAULT 'open_ai',
    base_url            text NOT NULL,
    api_key             text NOT NULL DEFAULT '',
    enabled             boolean NOT NULL DEFAULT true,
    timeout_seconds     integer NOT NULL DEFAULT 480 CHECK (timeout_seconds BETWEEN 5 AND 3600),
    discover_models     boolean NOT NULL DEFAULT true,
    allow_no_key        boolean NOT NULL DEFAULT false,
    catalog_provider_id text NOT NULL DEFAULT '',
    headers             jsonb NOT NULL DEFAULT '{}'::jsonb,
    last_synced_at      timestamptz,
    last_test           jsonb NOT NULL DEFAULT '{}'::jsonb,
    created_at          timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE models (
    id                        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    provider_id               uuid NOT NULL REFERENCES providers(id) ON DELETE CASCADE,
    name                      text NOT NULL,
    remote_model              text NOT NULL,
    kind                      model_kind NOT NULL DEFAULT 'chat',
    source                    text NOT NULL DEFAULT 'custom',
    enabled                   boolean NOT NULL DEFAULT true,
    available                 boolean NOT NULL DEFAULT true,
    is_default                boolean NOT NULL DEFAULT false,
    sort_order                integer NOT NULL DEFAULT 2147483647,
    context_window            integer NOT NULL DEFAULT 64000 CHECK (context_window > 0),
    max_output_tokens         integer NOT NULL DEFAULT 0 CHECK (max_output_tokens >= 0),
    supports_tools            boolean NOT NULL DEFAULT true,
    supports_vision           boolean NOT NULL DEFAULT false,
    supports_image_generation boolean NOT NULL DEFAULT false,
    structured_output         boolean NOT NULL DEFAULT false,
    reasoning_kind            reasoning_control_kind NOT NULL DEFAULT 'unknown',
    efforts                   jsonb NOT NULL DEFAULT '[]'::jsonb,
    default_effort            text NOT NULL DEFAULT '',
    metadata                  jsonb NOT NULL DEFAULT '{}'::jsonb,
    last_test                 jsonb NOT NULL DEFAULT '{}'::jsonb,
    created_at                timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX models_one_default_chat_idx ON models (kind) WHERE is_default AND kind = 'chat';
CREATE INDEX models_provider_remote_idx ON models (provider_id, remote_model);

ALTER TABLE user_preferences
    ADD CONSTRAINT user_preferences_preferred_model_fkey
    FOREIGN KEY (preferred_model_id) REFERENCES models(id) ON DELETE SET NULL;

CREATE TABLE app_settings (
    id                  boolean PRIMARY KEY DEFAULT true CHECK (id),
    system_prompt       text NOT NULL DEFAULT '',
    max_tool_rounds     integer NOT NULL DEFAULT 48 CHECK (max_tool_rounds BETWEEN 1 AND 256),
    compaction_model_id uuid REFERENCES models(id) ON DELETE SET NULL,
    memory_model_id     uuid REFERENCES models(id) ON DELETE SET NULL,
    embedding_model_id  uuid REFERENCES models(id) ON DELETE SET NULL,
    title_model_id      uuid REFERENCES models(id) ON DELETE SET NULL,
    image_model_id      uuid REFERENCES models(id) ON DELETE SET NULL,
    debug_mode          boolean NOT NULL DEFAULT false,
    embedding_revision  bigint NOT NULL DEFAULT 1,
    speech_settings     jsonb NOT NULL DEFAULT '{}'::jsonb,
    bot_model_id        uuid REFERENCES models(id) ON DELETE SET NULL,
    bot_effort          text NOT NULL DEFAULT '',
    bot_process_visible boolean NOT NULL DEFAULT false,
    client_releases     jsonb NOT NULL DEFAULT '{}'::jsonb,
    updated_at          timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE search_settings (
    id              boolean PRIMARY KEY DEFAULT true CHECK (id),
    enabled         boolean NOT NULL DEFAULT false,
    provider        text NOT NULL DEFAULT 'exa',
    base_url        text NOT NULL DEFAULT 'https://api.exa.ai',
    api_key         text NOT NULL DEFAULT '',
    max_results     integer NOT NULL DEFAULT 6 CHECK (max_results BETWEEN 1 AND 20),
    timeout_seconds integer NOT NULL DEFAULT 20 CHECK (timeout_seconds BETWEEN 3 AND 60),
    updated_at      timestamptz NOT NULL DEFAULT now()
);

-- ── 3. Projects, Assistants (Main + Bots) & Plugins ───────────────────────────

CREATE TABLE projects (
    id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id        uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name           text NOT NULL,
    instructions   text NOT NULL DEFAULT '',
    workspace_path text NOT NULL DEFAULT '',
    created_at     timestamptz NOT NULL DEFAULT now(),
    updated_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX projects_user_updated_idx ON projects (user_id, updated_at DESC);

CREATE TABLE assistants (
    id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id      uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    kind         assistant_kind NOT NULL,
    computer_id  text NOT NULL UNIQUE,
    name         text NOT NULL DEFAULT '',
    description  text NOT NULL DEFAULT '',
    instructions text NOT NULL DEFAULT '',
    avatar       text NOT NULL DEFAULT '',
    archived_at  timestamptz,
    version      bigint NOT NULL DEFAULT 1,
    created_at   timestamptz NOT NULL DEFAULT now(),
    UNIQUE (user_id, id)
);
CREATE UNIQUE INDEX assistants_main_user_idx ON assistants (user_id) WHERE kind = 'main';
CREATE INDEX assistants_bot_directory_idx ON assistants (user_id, name, id)
    WHERE kind = 'bot' AND archived_at IS NULL;

CREATE TABLE plugins (
    id              text PRIMARY KEY CHECK (id ~ '^[a-z0-9][a-z0-9_-]{0,63}$'),
    name            text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 100),
    description     text NOT NULL DEFAULT '' CHECK (octet_length(description) <= 4000),
    enabled         boolean NOT NULL DEFAULT true,
    default_enabled boolean NOT NULL DEFAULT false,
    created_at      timestamptz NOT NULL DEFAULT now(),
    updated_at      timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE plugin_components (
    plugin_id    text NOT NULL REFERENCES plugins(id) ON DELETE CASCADE,
    kind         plugin_component_kind NOT NULL,
    component_id text NOT NULL,
    PRIMARY KEY (kind, component_id)
);
CREATE INDEX plugin_components_plugin_idx ON plugin_components (plugin_id);

CREATE TABLE plugin_grants (
    user_id      uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    assistant_id uuid REFERENCES assistants(id) ON DELETE CASCADE,
    plugin_id    text NOT NULL REFERENCES plugins(id) ON DELETE CASCADE,
    enabled      boolean NOT NULL DEFAULT true,
    updated_at   timestamptz NOT NULL DEFAULT now(),
    -- NULL assistant_id = account-level plugin toggle; non-NULL = Bot plugin grant.
    UNIQUE NULLS NOT DISTINCT (user_id, assistant_id, plugin_id)
);

-- ── 4. Unified Threads (Direct, Bot Direct, Bot Group) ────────────────────────

CREATE TABLE threads (
    id                        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id                   uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    kind                      thread_kind NOT NULL DEFAULT 'direct',
    assistant_id              uuid,
    project_id                uuid REFERENCES projects(id) ON DELETE SET NULL,
    title                     text NOT NULL DEFAULT '',
    title_source              title_source NOT NULL DEFAULT 'pending',
    title_attempts            integer NOT NULL DEFAULT 0,
    title_claimed_at          timestamptz,
    model_id                  uuid REFERENCES models(id) ON DELETE SET NULL,
    effort                    text NOT NULL DEFAULT '',
    system_prompt             text NOT NULL DEFAULT '',
    workspace_path            text NOT NULL DEFAULT '',
    computer_enabled          boolean NOT NULL DEFAULT false,
    memory_enabled            boolean NOT NULL DEFAULT true,
    memory_context            text,
    memory_profile_expires_at timestamptz,
    task_state                jsonb,
    task_revision             bigint NOT NULL DEFAULT 0,
    compaction_through_seq    bigint,
    compaction_summary        text,
    pinned_at                 timestamptz,
    version                   bigint NOT NULL DEFAULT 1,
    created_at                timestamptz NOT NULL DEFAULT now(),
    updated_at                timestamptz NOT NULL DEFAULT now(),
    FOREIGN KEY (user_id, assistant_id) REFERENCES assistants(user_id, id) ON DELETE CASCADE,
    CHECK (kind <> 'bot_direct' OR assistant_id IS NOT NULL),
    CHECK (kind <> 'bot_group' OR assistant_id IS NULL)
);
CREATE UNIQUE INDEX threads_bot_direct_assistant_idx ON threads (assistant_id)
    WHERE kind = 'bot_direct';
CREATE INDEX threads_user_cursor_idx
    ON threads (user_id, kind, (pinned_at IS NOT NULL) DESC, COALESCE(pinned_at, updated_at) DESC, id DESC);
CREATE INDEX threads_title_trgm_idx ON threads USING gin (title gin_trgm_ops);

CREATE TABLE thread_members (
    thread_id    uuid NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
    assistant_id uuid NOT NULL REFERENCES assistants(id) ON DELETE CASCADE,
    joined_at    timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (thread_id, assistant_id)
);

-- ── 5. Runs, Pending Inputs, Steering, Effects & Deliveries ───────────────────

CREATE TABLE runs (
    id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    thread_id         uuid NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
    assistant_id      uuid REFERENCES assistants(id) ON DELETE SET NULL,
    status            run_status NOT NULL DEFAULT 'queued',
    origin            run_origin NOT NULL DEFAULT 'human',
    origin_id         uuid,
    origin_name       text NOT NULL DEFAULT '',
    sender_id         uuid REFERENCES assistants(id) ON DELETE SET NULL,
    hops              integer NOT NULL DEFAULT 0 CHECK (hops >= 0),
    background        boolean NOT NULL DEFAULT false,
    queue_priority    boolean NOT NULL DEFAULT false,
    holds_thread      boolean NOT NULL DEFAULT true,
    attempt           bigint NOT NULL DEFAULT 0,
    seq               bigint NOT NULL DEFAULT 0,
    base_seq          bigint,
    observed_seq      bigint NOT NULL DEFAULT 0,
    model_id          uuid REFERENCES models(id) ON DELETE SET NULL,
    model_name        text NOT NULL DEFAULT '',
    effort            text NOT NULL DEFAULT '',
    timezone          text NOT NULL DEFAULT 'UTC',
    computer_granted  boolean NOT NULL DEFAULT false,
    resource          text NOT NULL DEFAULT '',
    cancel_actor      text NOT NULL DEFAULT '',
    error_code        text NOT NULL DEFAULT '',
    error_message     text,
    error_params      jsonb,
    items             jsonb NOT NULL DEFAULT '[]'::jsonb,
    artifacts         jsonb NOT NULL DEFAULT '[]'::jsonb,
    usage             jsonb NOT NULL DEFAULT '{}'::jsonb,
    waiting_prompt    jsonb,
    checkpoint        jsonb,
    checkpoint_answer text,
    decisions         jsonb NOT NULL DEFAULT '[]'::jsonb,
    run_compaction    jsonb,
    bot_suggestion    uuid REFERENCES assistants(id) ON DELETE SET NULL,
    archived          boolean NOT NULL DEFAULT false,
    created_at        timestamptz NOT NULL DEFAULT now(),
    updated_at        timestamptz NOT NULL DEFAULT now()
);
-- Only one foreground run may hold a thread's execution slot at a time.
CREATE UNIQUE INDEX runs_thread_active_slot_idx ON runs (thread_id)
    WHERE holds_thread AND status IN ('running', 'cancelling', 'waiting_user', 'waiting_resource');
CREATE INDEX runs_thread_created_idx ON runs (thread_id, created_at DESC, id DESC);
CREATE INDEX runs_waiting_thread_idx ON runs (thread_id, updated_at, id)
    WHERE status = 'waiting_user';
CREATE INDEX runs_queued_thread_idx ON runs (thread_id, created_at, id)
    WHERE status = 'queued';
CREATE INDEX runs_routine_idx ON runs (origin_id, created_at DESC)
    WHERE origin = 'routine';

CREATE TABLE run_inputs (
    run_id         uuid PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
    user_id        uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    thread_id      uuid NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
    message        text NOT NULL,
    model_id       uuid REFERENCES models(id) ON DELETE SET NULL,
    effort         text NOT NULL DEFAULT '',
    attachment_ids jsonb NOT NULL DEFAULT '[]'::jsonb,
    revision       jsonb NOT NULL DEFAULT '{}'::jsonb,
    timezone       text NOT NULL DEFAULT 'UTC',
    created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX run_inputs_thread_created_idx ON run_inputs (thread_id, created_at, run_id);

CREATE TABLE run_instructions (
    id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    run_id        uuid NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
    user_id       uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    client_key    text NOT NULL,
    content       text NOT NULL,
    canonical_seq bigint,
    queued_run_id uuid REFERENCES runs(id) ON DELETE SET NULL,
    created_at    timestamptz NOT NULL DEFAULT now(),
    UNIQUE (run_id, client_key)
);
CREATE INDEX run_instructions_pending_idx ON run_instructions (run_id, created_at, id)
    WHERE canonical_seq IS NULL AND queued_run_id IS NULL;

CREATE TABLE run_effects (
    run_id     uuid NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
    occurrence text NOT NULL,
    tool       text NOT NULL,
    arguments  jsonb NOT NULL,
    state      effect_state NOT NULL,
    result     jsonb,
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (run_id, occurrence)
);

CREATE TABLE bot_deliveries (
    id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    sender_run_id    uuid NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
    sender_id        uuid NOT NULL REFERENCES assistants(id) ON DELETE CASCADE,
    recipient_id     uuid NOT NULL REFERENCES assistants(id) ON DELETE CASCADE,
    recipient_run_id uuid NOT NULL UNIQUE REFERENCES runs(id) ON DELETE CASCADE,
    response_run_id  uuid UNIQUE REFERENCES runs(id) ON DELETE SET NULL,
    occurrence       text NOT NULL,
    created_at       timestamptz NOT NULL DEFAULT now(),
    UNIQUE (sender_run_id, occurrence)
);
CREATE INDEX bot_deliveries_sender_open_idx ON bot_deliveries (sender_id, recipient_id)
    WHERE response_run_id IS NULL;

-- ── 6. Visible Chat Projections vs. Canonical Provider History ────────────────

CREATE TABLE messages (
    id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    thread_id           uuid NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
    run_id              uuid REFERENCES runs(id) ON DELETE SET NULL,
    sender_assistant_id uuid REFERENCES assistants(id) ON DELETE SET NULL,
    role                message_role NOT NULL,
    content             text NOT NULL,
    model_id            uuid REFERENCES models(id) ON DELETE SET NULL,
    model_name          text NOT NULL DEFAULT '',
    effort              text NOT NULL DEFAULT '',
    attachments         jsonb NOT NULL DEFAULT '[]'::jsonb,
    archived            boolean NOT NULL DEFAULT false,
    created_at          timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX messages_assistant_run_idx ON messages (run_id)
    WHERE role = 'assistant' AND run_id IS NOT NULL;
CREATE INDEX messages_user_run_idx ON messages (run_id)
    WHERE role = 'user' AND run_id IS NOT NULL AND NOT archived;
CREATE INDEX messages_thread_created_idx ON messages (thread_id, created_at, id);
CREATE INDEX messages_content_trgm_idx ON messages USING gin (content gin_trgm_ops)
    WHERE NOT archived;

CREATE TABLE canonical_messages (
    seq           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    thread_id     uuid NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
    run_id        uuid REFERENCES runs(id) ON DELETE CASCADE,
    round_id      text NOT NULL DEFAULT '',
    provider_id   uuid REFERENCES providers(id) ON DELETE SET NULL,
    model_id      uuid REFERENCES models(id) ON DELETE SET NULL,
    payload       jsonb NOT NULL,
    staged        boolean NOT NULL DEFAULT false,
    published_seq bigint,
    archived      boolean NOT NULL DEFAULT false,
    created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX canonical_thread_pub_idx
    ON canonical_messages (thread_id, (COALESCE(published_seq, seq)))
    WHERE NOT staged AND NOT archived;
CREATE INDEX canonical_run_seq_idx ON canonical_messages (run_id, seq);

-- ── 7. Artifacts & File Grants ────────────────────────────────────────────────

CREATE TABLE artifacts (
    id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    thread_id   uuid REFERENCES threads(id) ON DELETE SET NULL,
    run_id      uuid REFERENCES runs(id) ON DELETE SET NULL,
    computer_id text NOT NULL DEFAULT '',
    name        text NOT NULL,
    path        text NOT NULL,
    source_path text NOT NULL DEFAULT '',
    storage_key text NOT NULL DEFAULT '',
    mime_type   text NOT NULL DEFAULT 'application/octet-stream',
    size        bigint NOT NULL DEFAULT 0 CHECK (size >= 0),
    version     integer NOT NULL DEFAULT 1 CHECK (version >= 1),
    generation  jsonb,
    created_at  timestamptz NOT NULL DEFAULT now(),
    updated_at  timestamptz NOT NULL DEFAULT now(),
    UNIQUE (user_id, computer_id, path)
);
CREATE INDEX artifacts_user_created_idx ON artifacts (user_id, created_at DESC);

CREATE TABLE file_grants (
    id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    artifact_id  uuid NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
    assistant_id uuid REFERENCES assistants(id) ON DELETE CASCADE,
    project_id   uuid REFERENCES projects(id) ON DELETE CASCADE,
    run_id       uuid REFERENCES runs(id) ON DELETE CASCADE,
    created_at   timestamptz NOT NULL DEFAULT now(),
    CHECK ((assistant_id IS NOT NULL) <> (run_id IS NOT NULL)),
    UNIQUE NULLS NOT DISTINCT (artifact_id, assistant_id, run_id)
);

-- ── 8. Unified Routines (Main Assistant + Bots) ───────────────────────────────

CREATE TABLE routines (
    id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id       uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    assistant_id  uuid NOT NULL REFERENCES assistants(id) ON DELETE CASCADE,
    thread_id     uuid REFERENCES threads(id) ON DELETE SET NULL,
    project_id    uuid REFERENCES projects(id) ON DELETE SET NULL,
    name          text NOT NULL,
    prompt        text NOT NULL,
    schedule      jsonb NOT NULL,
    delivery_mode routine_delivery_mode NOT NULL DEFAULT 'alongside',
    model_id      uuid REFERENCES models(id) ON DELETE SET NULL,
    effort        text NOT NULL DEFAULT '',
    enabled       boolean NOT NULL DEFAULT true,
    next_run_at   timestamptz NOT NULL,
    last_run_at   timestamptz,
    last_run_id   uuid REFERENCES runs(id) ON DELETE SET NULL,
    last_error    text NOT NULL DEFAULT '',
    version       bigint NOT NULL DEFAULT 1,
    created_at    timestamptz NOT NULL DEFAULT now(),
    updated_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX routines_assistant_idx ON routines (assistant_id, id);
CREATE INDEX routines_due_idx ON routines (next_run_at, id) WHERE enabled;

-- ── 9. Unified Scoped Memories, Verified Skills & Background Jobs ─────────────

CREATE TABLE memories (
    id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id            uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    scope              memory_scope NOT NULL DEFAULT 'account',
    project_id         uuid REFERENCES projects(id) ON DELETE CASCADE,
    assistant_id       uuid REFERENCES assistants(id) ON DELETE CASCADE,
    content            text NOT NULL,
    content_hash       text NOT NULL DEFAULT '',
    admission          memory_admission NOT NULL DEFAULT 'episodic',
    kind               memory_kind NOT NULL DEFAULT 'fact',
    source             memory_source NOT NULL DEFAULT 'user',
    source_thread_id   uuid REFERENCES threads(id) ON DELETE SET NULL,
    source_run_id      uuid REFERENCES runs(id) ON DELETE SET NULL,
    source_excerpt     text NOT NULL DEFAULT '',
    embedding          vector,
    embedding_model_id uuid REFERENCES models(id) ON DELETE SET NULL,
    embedding_revision bigint NOT NULL DEFAULT 0,
    observed_at        timestamptz NOT NULL DEFAULT now(),
    expires_at         timestamptz,
    superseded_at      timestamptz,
    superseded_by      uuid REFERENCES memories(id) ON DELETE SET NULL,
    deleted_at         timestamptz,
    created_at         timestamptz NOT NULL DEFAULT now(),
    updated_at         timestamptz NOT NULL DEFAULT now(),
    CHECK (scope <> 'project' OR project_id IS NOT NULL),
    CHECK (scope <> 'assistant' OR assistant_id IS NOT NULL)
);
CREATE INDEX memories_active_scope_idx
    ON memories (user_id, scope, project_id, assistant_id, updated_at DESC)
    WHERE superseded_at IS NULL AND deleted_at IS NULL;
CREATE INDEX memories_content_trgm_idx ON memories USING gin (content gin_trgm_ops)
    WHERE superseded_at IS NULL AND deleted_at IS NULL;
CREATE INDEX memories_tombstone_idx ON memories (user_id, scope, content_hash)
    WHERE deleted_at IS NOT NULL;

CREATE TABLE verified_skills (
    id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id              uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    project_id           uuid REFERENCES projects(id) ON DELETE CASCADE,
    name                 text NOT NULL,
    description          text NOT NULL,
    body                 text NOT NULL CHECK (octet_length(body) BETWEEN 1 AND 16384),
    source_thread_id     uuid REFERENCES threads(id) ON DELETE SET NULL,
    source_run_id        uuid REFERENCES runs(id) ON DELETE SET NULL,
    source_objective     text NOT NULL,
    source_task_revision bigint NOT NULL,
    source_evidence      jsonb NOT NULL,
    created_at           timestamptz NOT NULL DEFAULT now(),
    updated_at           timestamptz NOT NULL DEFAULT now(),
    UNIQUE (user_id, name)
);

CREATE TABLE background_jobs (
    id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    kind            background_job_kind NOT NULL,
    dedupe_key      text NOT NULL UNIQUE,
    user_id         uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    payload         jsonb NOT NULL DEFAULT '{}'::jsonb,
    status          background_job_status NOT NULL DEFAULT 'queued',
    attempts        integer NOT NULL DEFAULT 0,
    next_attempt_at timestamptz NOT NULL DEFAULT now(),
    lease_until     timestamptz,
    lease_token     uuid,
    last_error      text NOT NULL DEFAULT '',
    created_at      timestamptz NOT NULL DEFAULT now(),
    updated_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX background_jobs_ready_idx ON background_jobs (kind, next_attempt_at, created_at)
    WHERE status IN ('queued', 'leased');

-- ── 10. Diagnostics & Request Traces ──────────────────────────────────────────

CREATE TABLE run_diagnostics (
    id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    run_id     uuid NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
    kind       text NOT NULL,
    payload    jsonb NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX run_diagnostics_run_idx ON run_diagnostics (run_id, id);

CREATE TABLE provider_traces (
    id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    run_id     uuid REFERENCES runs(id) ON DELETE CASCADE,
    started_at timestamptz NOT NULL,
    summary    jsonb NOT NULL,
    detail     jsonb NOT NULL CHECK (octet_length(detail::text) <= 8388608),
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX provider_traces_started_idx ON provider_traces (started_at DESC, id DESC);
CREATE INDEX provider_traces_run_idx ON provider_traces (run_id, started_at DESC, id DESC);

-- ── Singleton Defaults ────────────────────────────────────────────────────────

INSERT INTO app_settings (id) VALUES (true);
INSERT INTO search_settings (id) VALUES (true);
