import { expect, open, test } from "nsh/test";
import type { AdminRunDto, AdminRunStatsDto } from "../api";

const origin = "https://records.test";
const api = `${origin}/api/v1/admin`;
const admin = { id: "99999999-9999-4999-8999-999999999999", username: "admin", display_name: "Admin", role: "admin", enabled: true };
const own = {
  run_id: "own-run",
  thread_id: "own-thread",
  user_id: admin.id,
  username: admin.username,
  display_name: admin.display_name,
  prompt: "Owned run fixture",
  status: "completed",
  model_id: "fixture-model-id",
  model_name: "mock-gpt-4o",
  provider_name: "Fixture provider",
  duration_ms: 1430,
  step_count: 2,
  artifact_count: 1,
  usage: { input_tokens: 290, output_tokens: 480, total_tokens: 770, cached_tokens: 44 },
  created_at: new Date(Date.now() - 5 * 60_000).toISOString(),
  updated_at: new Date().toISOString(),
} satisfies AdminRunDto;
const foreign = { ...own, run_id: "foreign-run", user_id: "another-user", prompt: "Other account fixture" };
const from = "2026-12-01T00:00:00Z";
const to = "2026-12-31T00:00:00Z";
const stats = {
  runs: 2, completed: 2, failed: 0, interrupted: 0, cancelled: 0, active: 0,
  prompt_tokens: 580, completion_tokens: 960, total_tokens: 1540, cached_tokens: 88,
  usage_reported_runs: 2, average_duration_ms: 1430, from, to,
  models: [{
    model_id: own.model_id, model_name: own.model_name, provider_name: own.provider_name,
    runs: 2, failed: 0, prompt_tokens: 580, completion_tokens: 960, total_tokens: 1540, cached_tokens: 88,
  }],
} satisfies AdminRunStatsDto;

test("Run records show usage, readable tool results and owner-scoped previews", async () => {
  const ownFile = { id: "own-file", name: "own.md", mime_type: "text/markdown", size: 35, url: "/api/v1/artifacts/own-file/content" };
  const foreignFile = { ...ownFile, id: "other-file", name: "private.md", url: "/api/v1/artifacts/other-file/content" };
  const app = await open("./App.tsx", {
    platform: "web",
    width: 1280,
    height: 800,
    locale: "en-US",
    reducedMotion: true,
    storage: { "ochi.serverOrigin": origin },
    modules: { "ochi/core": { "SecureAuth.usesCookies": () => true, "SecureAuth.getToken": () => null } },
    host: { params: { section: "runs" } },
    network: {
      [`GET ${origin}/api/v1/auth/me`]: { body: { user: admin, preferences: { language: "en", memory_enabled: true, computer_default: false, dictation_mode: "auto" } } },
      [`GET ${origin}/api/v1/models`]: { body: { items: [] } },
      [`GET ${api}/updates`]: { body: { current: { version: "1.0.0" }, available: false } },
      [`GET ${api}/models`]: { body: { items: [] } },
      [`GET ${api}/users`]: { body: { items: [admin] } },
      [`GET ${api}/runs?*`]: { body: { items: [own, foreign], total: 2, offset: 0, limit: 30 } },
      [`GET ${api}/runs/stats?*`]: { body: stats },
      [`GET ${api}/runs/${own.run_id}`]: {
        body: {
          ...own,
          artifacts: [ownFile],
          items: [
            {
              id: "progress", kind: "tool", name: "task_update", status: "completed",
              arguments: { objective: "Prepare a comparison", fixture_marker: "raw detail only" },
              output: '{"updated":true,"completed":false}',
            },
            {
              id: "command", kind: "tool", name: "exec", status: "completed",
              arguments: { command: "printf result" },
              output: '{"stdout":"Readable command result","exit_code":0}',
            },
          ],
        },
      },
      [`GET ${api}/runs/${foreign.run_id}`]: { body: { ...foreign, items: [], artifacts: [foreignFile] } },
      [`GET ${origin}${ownFile.url}`]: { body: "# Preview for the signed-in account", headers: { "Content-Type": "text/markdown" } },
    },
  });
  await app.waitFor("mock-gpt-4o · Admin");
  await app.waitFor("text:Cache");
  await app.waitFor("text:88");
  await app.waitFor("text:770");
  await app.waitFor("text:5 minutes ago");
  await app.press("label:View run Owned run fixture");
  await app.waitFor("label:Open own.md");
  expect(app.requests().some((request) => request.url.endsWith(ownFile.url))).toBe(false);
  await app.press("label:Open own.md");
  await app.waitUntil(() => app.requests().some((request) => request.url.endsWith(ownFile.url)));
  await app.waitFor("Preview for the signed-in account");
  await app.press("label:Close file");

  await app.press("role:tab[Tools (2)]");
  await app.press("label:Progress");
  await app.waitFor("Prepare a comparison");
  await app.waitFor("label:Technical details");
  expect(app.accessibility("label:Technical details")?.expanded).toBe(false);
  expect(app.shows("raw detail only")).toBe(false);
  await app.press("label:Technical details");
  expect(app.accessibility("label:Technical details")?.expanded).toBe(true);
  await app.press("label:Run code");
  await app.waitFor("Readable command result");
  await app.press("label:Close");

  await app.press("label:View run Other account fixture");
  await app.waitFor("private.md");
  expect(app.shows("label:Open private.md")).toBe(false);
  expect(app.shows("Open conversation")).toBe(false);
  expect(app.requests().some((request) => request.url.endsWith(foreignFile.url))).toBe(false);

  await app.press("label:Close");
  await app.setViewport(720, 800);
  await app.waitFor("label:View run Owned run fixture");
  expect(app.shows("text:Cache")).toBe(false);
  expect(app.shows("text:770")).toBe(false);
  expect(app.shows("text:1.4 s")).toBe(true);
  await app.setViewport(721, 800);
  await app.waitFor("text:Cache");
  await app.waitFor("text:770");
});

test("Run records fall back to saved titles and keep the narrow detail tabs usable", async () => {
  const fromThread: AdminRunDto = {
    ...own,
    run_id: "thread-title-run",
    prompt: "",
    thread_title: "Atlas Research",
  };
  const fromWhitespacePrompt: AdminRunDto = {
    ...own,
    run_id: "whitespace-prompt-run",
    prompt: "   \n  ",
    thread_title: "Cedar Release",
  };
  const fromSession: AdminRunDto = {
    ...own,
    run_id: "session-title-run",
    prompt: "",
    thread_title: "   ",
    session_title: "Legacy Session",
  };
  const untitled: AdminRunDto = {
    ...own,
    run_id: "untitled-run",
    prompt: " ",
    thread_title: "",
    session_title: "",
  };
  const app = await open("./App.tsx", {
    platform: "web",
    width: 1280,
    height: 800,
    locale: "en-US",
    reducedMotion: true,
    storage: { "ochi.serverOrigin": origin },
    modules: { "ochi/core": { "SecureAuth.usesCookies": () => true, "SecureAuth.getToken": () => null } },
    host: { params: { section: "runs" } },
    network: {
      [`GET ${origin}/api/v1/auth/me`]: { body: { user: admin, preferences: { language: "en", memory_enabled: true, computer_default: false, dictation_mode: "auto" } } },
      [`GET ${origin}/api/v1/models`]: { body: { items: [] } },
      [`GET ${api}/updates`]: { body: { current: { version: "1.0.0" }, available: false } },
      [`GET ${api}/models`]: { body: { items: [] } },
      [`GET ${api}/users`]: { body: { items: [admin] } },
      [`GET ${api}/runs?*`]: {
        body: { items: [fromThread, fromWhitespacePrompt, fromSession, untitled], total: 4, offset: 0, limit: 30 },
      },
      [`GET ${api}/runs/stats?*`]: { body: stats },
      [`GET ${api}/runs/${fromWhitespacePrompt.run_id}`]: { body: { ...fromWhitespacePrompt, items: [] } },
      [`GET ${api}/runs/${fromWhitespacePrompt.run_id}/requests?*`]: {
        body: { items: [], total: 0, offset: 0, limit: 30, retention_days: 7, max_requests_per_run: 64 },
      },
    },
  });
  await app.waitFor("label:View run Atlas Research");
  await app.waitFor("label:View run Cedar Release");
  await app.waitFor("label:View run Legacy Session");
  await app.waitFor("label:View run New chat");
  await app.press("label:View run Cedar Release");
  await app.waitFor("text:Cedar Release >> nth=1");

  await app.setViewport(390, 844);
  const diagnostics = "role:tab[Request diagnostics]";
  await app.waitFor(diagnostics);
  const tab = app.layout(diagnostics)!;
  const label = app.layout(`${diagnostics} >> text:Request diagnostics`)!;
  expect(label.x).toBeGreaterThanOrEqual(tab.x);
  expect(label.x + label.width).toBeLessThanOrEqual(tab.x + tab.width);
  await app.press(diagnostics);
  await app.waitFor("No request traces yet");
});
