import { expect, open, test } from "nsh/test";

const ORIGIN = "https://admin.test";
const API = `${ORIGIN}/api/v1/admin`;
const me = {
  id: "eaf52997-dc17-4357-b844-cf86949395ab",
  username: "admin",
  display_name: "Admin",
  role: "admin",
  enabled: true,
};
const account = {
  id: "c8cac803-aad8-4aa8-b1ae-2ee7722e720e",
  username: "alex",
  display_name: "Alex Silva",
  role: "user",
  enabled: true,
};
const provider = {
  id: "3bad5e16-7b9e-43b7-b116-dc3b2ec90c58",
  name: "Fixture Provider",
  protocol: "open_ai",
  catalog_provider_id: "",
  enabled: true,
  has_api_key: true,
  header_names: ["X-Keep", "X-Remove", "X-Replace"],
  base_url: "https://fixture.test/v1",
  timeout_seconds: 60,
  discover_models: true,
  allow_no_key: false,
};

const session = {
  platform: "web" as const,
  width: 1280,
  height: 900,
  reducedMotion: true,
  storage: { "ochi.serverOrigin": ORIGIN },
  modules: { "ochi/core": { "SecureAuth.usesCookies": () => true, "SecureAuth.getToken": () => null } },
};
const common = {
  [`GET ${ORIGIN}/api/v1/auth/me`]: { body: { user: me, preferences: { language: "en", memory_enabled: true, computer_default: false, dictation_mode: "auto" } } },
  [`GET ${ORIGIN}/api/v1/models`]: { body: { items: [] } },
  [`GET ${API}/updates`]: { body: { current: { version: "1.0.0" }, available: false } },
};

test("Admin fixture keeps saved headers secret and sends explicit removals", async () => {
  const app = await open("./App.tsx", {
    ...session,
    network: {
      ...common,
      [`GET ${API}/providers`]: { body: { items: [provider] } },
      [`GET ${API}/models`]: { body: { items: [] } },
      [`PATCH ${API}/providers/${provider.id}`]: { body: { ...provider, header_names: ["X-Keep", "X-Replace"] } },
    },
  });
  await app.waitFor("Fixture Provider");
  await app.press("label:Edit provider Fixture Provider");
  await app.press("Advanced settings");
  await app.waitFor("label:Delete setting");
  await app.press("label:Delete setting >> nth=1");
  await app.type("label:Value >> nth=1", "fixture-secret");
  await app.press("role:button[Save]");
  await app.waitUntil(() => app.requests().some((request) => request.method === "PATCH"));
  const patch = JSON.parse(app.requests().find((request) => request.method === "PATCH")!.body!);
  expect(patch.headers).toEqual({ "X-Replace": "fixture-secret" });
  expect(patch.clear_headers).toEqual(["X-Remove"]);
  expect(patch.api_key).toBeUndefined();
});

test("Admin fixture requires the exact account name before deletion", async () => {
  const app = await open("./App.tsx", {
    ...session,
    host: { params: { section: "users" } },
    network: {
      ...common,
      [`GET ${API}/users`]: { body: { items: [me, account] } },
      [`DELETE ${API}/users/${account.id}`]: { status: 204 },
    },
  });
  await app.waitFor("Alex Silva");
  await app.press("label:Edit user Alex Silva");
  await app.press("text:Delete user");
  const confirmation = "label:Type alex to confirm";
  await app.waitFor(confirmation);
  await app.type(confirmation, "Alex Silva");
  expect(app.accessibility("role:button[Delete user]")?.disabled).toBe(true);
  expect(app.requests().filter((request) => request.method === "DELETE")).toHaveLength(0);
  await app.keyboard.press("mod+a");
  await app.type(confirmation, " alex ");
  await app.press("role:button[Delete user]");
  await app.waitUntil(() => app.requests().some((request) => request.method === "DELETE"));
  expect(
    app
      .requests()
      .filter((request) => request.method === "DELETE")
      .map((request) => request.url),
  ).toEqual([`${API}/users/${account.id}`]);
});

test("Admin fixture offers account workspace reset only on its main row", async () => {
  const workspace = {
    id: "main-alex",
    kind: "workspace",
    user_id: account.id,
    container: "alx-main",
    image: "fixture:1",
    state: "running",
    running: true,
    update_available: false,
  };
  const app = await open("./App.tsx", {
    ...session,
    host: { params: { section: "workspaces" } },
    network: {
      ...common,
      [`GET ${API}/users`]: { body: { items: [me, account] } },
      [`GET ${API}/workspaces`]: {
        body: {
          items: [
            { ...workspace, id: "__admin__", kind: "control", user_id: "__admin__", container: "plugin-control" },
            workspace,
          ],
        },
      },
      [`DELETE ${API}/workspaces/${workspace.id}`]: { status: 204 },
    },
  });
  await app.waitFor("Plugin management workspace");
  await app.waitFor("label:Delete workspace for Alex Silva");
  expect(app.shows("label:Delete workspace for Plugin management workspace")).toBe(false);
  await app.press("label:Delete workspace for Alex Silva");
  const confirmation = "label:Type Alex Silva to confirm";
  await app.waitFor(confirmation);
  await app.type(confirmation, workspace.container);
  expect(app.accessibility("role:button[Delete]")?.disabled).toBe(true);
  expect(app.requests().filter((request) => request.method === "DELETE")).toHaveLength(0);
  await app.keyboard.press("mod+a");
  await app.type(confirmation, "Alex Silva");
  await app.submit(confirmation);
  await app.waitUntil(() => app.requests().some((request) => request.method === "DELETE"));
  expect(
    app
      .requests()
      .filter((request) => request.method === "DELETE")
      .map((request) => request.url),
  ).toEqual([`${API}/workspaces/${workspace.id}`]);
});

test("Admin fixture displays Rust run items and fetches scoped request details", async () => {
  const run = {
    run_id: "fixture-run",
    thread_id: "fixture-thread",
    user_id: me.id,
    username: me.username,
    display_name: me.display_name,
    prompt: "A synthetic prompt",
    thread_title: "Fixture conversation",
    model_id: "fixture-model",
    model_name: "Fixture model",
    provider_name: "Fixture provider",
    status: "completed",
    duration_ms: 390,
    step_count: 1,
    artifact_count: 1,
    usage: { input_tokens: 20, total_tokens: 34 },
    created_at: "2026-12-08T12:00:00Z",
    updated_at: "2026-12-08T12:01:00Z",
  };
  const request = {
    id: "fixture-request",
    run_id: run.run_id,
    attempt: 1,
    purpose: "chat",
    model: run.model_name,
    protocol: "open_ai",
    method: "POST",
    url: "https://fixture.test/v1",
    status_code: 200,
    duration_ms: 260,
    request_bytes: 100,
    response_bytes: 32,
    started_at: run.created_at,
  };
  const runPath = `${API}/runs/${run.run_id}`;
  const tracePath = `${runPath}/requests/${request.id}`;
  const app = await open("./App.tsx", {
    ...session,
    host: { params: { section: "runs" } },
    network: {
      ...common,
      [`GET ${API}/models`]: { body: { items: [] } },
      [`GET ${API}/users`]: { body: { items: [me] } },
      [`GET ${API}/runs?*`]: { body: { items: [run], offset: 0, limit: 30, total: 1 } },
      [`GET ${API}/runs/stats?*`]: {
        body: { runs: 1, completed: 1, failed: 0, interrupted: 0, active: 0, cancelled: 0, models: [] },
      },
      [`GET ${runPath}`]: {
        body: {
          ...run,
          artifacts: [{ id: "fixture-artifact", name: "synthetic.txt" }],
          items: [
            {
              id: "progress",
              kind: "text",
              phase: "commentary",
              text: "The progress text",
              source_id: "turn",
              round_id: "first",
            },
            {
              id: "tool",
              kind: "tool",
              name: "fixture_tool",
              arguments: { synthetic: true },
              output: "Synthetic tool output",
              status: "completed",
              duration_ms: 25,
            },
            {
              id: "final",
              kind: "text",
              phase: "final",
              text: "The final fixture reply",
              source_id: "turn",
              round_id: "second",
            },
          ],
        },
      },
      [`GET ${runPath}/requests?*`]: {
        body: { items: [request], total: 1, limit: 30, offset: 0, retention_days: 7, max_requests_per_run: 64 },
      },
      [`GET ${tracePath}`]: {
        body: {
          ...request,
          request_headers: { authorization: ["[REDACTED]"] },
          request_body: '{"synthetic":true}',
          stream_chunks: [],
        },
      },
    },
  });
  await app.waitFor("A synthetic prompt");
  await app.press("label:View run A synthetic prompt");
  await app.waitFor("The final fixture reply");
  expect(app.shows("The progress text")).toBe(false);
  await app.waitFor("synthetic.txt");
  await app.press("role:tab[Tools (1)]");
  await app.waitFor("fixture tool");
  await app.press("label:Tool call");
  await app.waitFor("Synthetic tool output");
  await app.press("role:dialog[A synthetic prompt] >> role:tab[Request diagnostics]");
  await app.waitFor("chat · Fixture model");
  await app.press("label:chat · Fixture model");
  await app.waitFor("Upstream request ID");
  await app.press("role:tab[Request]");
  await app.waitFor("Headers");
  expect(app.requests().some((entry) => entry.url === tracePath)).toBe(true);
});

test("Admin fixture guards update restart and verifies the target revision", async () => {
  const build = (version: string, revision: string) => ({
    version,
    revision,
    built_at: "2026-12-08T12:00:00Z",
    schema_sha256: "fixture",
    workspace_contract_sha256: "fixture",
  });
  const current = build("1.0.0", "revision-1");
  const next = build("2.0.0", "revision-2");
  const initial = { current, supported: true, available: false, phase: "idle", downloaded_bytes: 0, total_bytes: 0 };
  const app = await open("./App.tsx", {
    ...session,
    host: { params: { section: "settings" } },
    network: {
      ...common,
      [`GET ${API}/updates`]: { body: initial },
      [`POST ${API}/updates/check`]: { body: { ...initial, available: true, latest: next } },
      [`POST ${API}/updates/apply`]: {
        body: { ...initial, available: true, latest: next, pending: next, phase: "ready" },
      },
      [`POST ${API}/updates/restart`]: { body: { ...initial, current: next } },
      [`GET ${API}/client-releases`]: { body: { android: null, ios: null } },
      [`GET ${API}/settings`]: {
        body: {
          system_prompt: "",
          max_tool_rounds: 40,
          debug_mode: false,
          embedding_revision: 0,
          bot_effort: "",
          bot_process_visible: false,
        },
      },
      [`GET ${API}/models`]: { body: { items: [] } },
      [`GET ${API}/providers`]: { body: { items: [] } },
    },
  });
  await app.waitFor("Software update");
  await app.press("role:button[Check for updates]");
  await app.waitFor("role:button[Download update]");
  await app.press("role:button[Download update]");
  await app.waitFor("role:button[Restart and apply]");
  await app.press("role:button[Restart and apply]");
  expect(app.requests().some((entry) => entry.url === `${API}/updates/restart`)).toBe(false);
  await app.press("role:button[Cancel]");
  await app.press("role:button[Restart and apply]");
  await app.press("role:button[Confirm restart]");
  await app.waitFor("Updated successfully; the target build is running");
  expect(JSON.parse(app.requests().find((entry) => entry.url === `${API}/updates/apply`)!.body!)).toEqual({
    revision: next.revision,
  });
});

test("A14: Admin ClientReleases publishes Android APK with notes via Web host and downloads via Web host", async () => {
  const sha = "b".repeat(64);
  const published = {
    android: {
      version_name: "1.4.0",
      version_code: 420,
      size_bytes: 66_405,
      sha256: sha,
      published_at: "2026-12-09T12:00:00Z",
      download_url: `/api/v1/client-releases/android/${sha}.apk`,
      release_notes: "HTTP/1.1 release notes",
    },
    ios: null,
  };
  const app = await open("./App.tsx", {
    ...session,
    host: {
      params: { section: "settings" },
      handlers: {
        "ochi.downloadUrl": () => true,
        "ochi.apkRelease": (raw: unknown) => {
          const data = raw as Record<string, unknown>;
          if (data.action === "pick") return { handle: "apk-admin-1", name: "Ochi-420.apk", size: 66_405 };
          if (data.action === "upload") return { ok: true, status: 200, data: published };
          if (data.action === "release" || data.action === "clear" || data.action === "cancel") return true;
          throw new Error(`Unexpected apkRelease action: ${String(data.action)}`);
        },
      },
    },
    network: {
      ...common,
      [`GET ${API}/updates`]: {
        body: {
          current: { version: "1.0.0", revision: "rev-1", built_at: "2026-12-08T12:00:00Z", schema_sha256: "a", workspace_contract_sha256: "b" },
          supported: false,
          available: false,
          phase: "idle",
          downloaded_bytes: 0,
          total_bytes: 0,
        },
      },
      [`GET ${API}/client-releases`]: { body: { android: null, ios: null } },
      [`GET ${API}/settings`]: {
        body: {
          system_prompt: "",
          max_tool_rounds: 40,
          debug_mode: false,
          embedding_revision: 0,
          bot_effort: "",
          bot_process_visible: false,
        },
      },
      [`GET ${API}/models`]: { body: { items: [] } },
      [`GET ${API}/providers`]: { body: { items: [] } },
    },
  });

  await app.waitFor("Client downloads");
  await app.press("role:button[Android APK]");
  await app.waitFor("Ochi-420.apk");
  await app.type("label:Release notes", "HTTP/1.1 release notes");
  await app.press("role:button[Publish APK]");
  await app.waitFor("1.4.0 (420)");
  const upload = app.host.calls().find((call) =>
    call.name === "ochi.apkRelease" && (call.data as { action?: string })?.action === "upload"
  );
  expect(upload?.data).toMatchObject({ handle: "apk-admin-1", notes: "HTTP/1.1 release notes" });

  await app.press("role:button[Download current APK]");
  await app.waitUntil(() => app.host.calls().some((call) => call.name === "ochi.downloadUrl"));
  expect(app.host.calls().find((call) => call.name === "ochi.downloadUrl")?.data).toEqual({
    url: `${ORIGIN}/api/v1/client-releases/android/${sha}.apk`,
    filename: "Ochi-1.4.0.apk",
  });
});
