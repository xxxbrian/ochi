/**
 * A preference write must reach only what it changed. Runs the production app (see `App.tsx`), so
 * the shell's and chat page's own requests are observable beside the Settings write.
 */
import { expect, open, test } from "nsh/test";

const ORIGIN = "https://ochi.test";
const PATCH_URL = `${ORIGIN}/api/v1/preferences`;
const MODEL_B = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2";

async function openModels() {
  const preferences: Record<string, unknown> = { memory_enabled: true, computer_default: false, language: "en", dictation_mode: "auto" };
  const server = { rejects: false };
  const models = ["Fast model", "Deep model"].map((name, index) => ({
    id: `aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa${index + 1}`, provider_id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1",
    provider_name: "Provider", name, remote_model: name.toLowerCase(), context_window: 0, is_default: index === 0,
    kind: "chat", enabled: true, available: true, sort_order: index, max_output_tokens: 4096,
    supports_tools: true, supports_vision: false, supports_image_generation: false,
    reasoning_kind: "none", default_effort: "",
  }));
  const empty = { body: { items: [] } };
  const app = await open("App.tsx", {
    platform: "web", width: 1280, height: 800, reducedMotion: true,
    storage: { "ochi.serverOrigin": ORIGIN },
    network: {
      [`GET ${ORIGIN}/api/v1/auth/me`]: { body: {
        user: { id: "99999999-9999-4999-8999-999999999999", username: "tester", role: "user" },
        preferences, main_assistant_id: "00000000-0000-4000-8000-000000000001",
      } },
      [`PATCH ${PATCH_URL}`]: (request) => {
        if (server.rejects) return { status: 409, body: { code: "conflict", message: "Preference rejected" }, delay: 300 };
        Object.assign(preferences, JSON.parse(request.body!));
        return { body: preferences, delay: 300 };
      },
      [`GET ${ORIGIN}/api/v1/models`]: { body: { items: models } },
      [`GET ${ORIGIN}/api/v1/threads?kind=direct&limit=40`]: empty,
      [`GET ${ORIGIN}/api/v1/bots`]: empty,
      [`GET ${ORIGIN}/api/v1/bot-groups`]: empty,
      [`GET ${ORIGIN}/api/v1/projects`]: empty,
      [`GET ${ORIGIN}/api/v1/routines`]: empty,
      [`GET ${ORIGIN}/api/v1/speech/capabilities`]: { body: { dictation: false, read_aloud: false } },
    },
    host: {},
    modules: {
      "ochi/core": { "SecureAuth.usesCookies": true, "SecureAuth.getToken": null },
    },
  });
  await app.waitFor("What shall we work on today?");
  await app.press("label:Account menu");
  await app.press("text:Settings");
  await app.press("role:tab[Models]");
  await app.waitFor("role:button[Set as default]");
  // Let the launch requests settle before counting.
  await app.wait(300);
  const start = app.requests().length;
  const since = () => app.requests().slice(start).map((request) => `${request.method} ${request.url}`);
  return { app, server, since };
}

test("a default-model write shows Saving then Saved and sends nothing but its PATCH", async () => {
  const { app, since } = await openModels();
  await app.press("role:button[Set as default]");
  expect(app.shows("text:Saving…")).toBe(true);
  expect(app.shows("text:Saved")).toBe(false);
  await app.waitFor("text:Saved");
  expect(app.shows("text:Saving…")).toBe(false);
  await app.wait(100);
  // No second `hello`, and no shell or chat dataset read again.
  expect(since()).toEqual([`PATCH ${PATCH_URL}`]);
  expect(JSON.parse(app.requests().find((request) => request.method === "PATCH")!.body!)).toEqual({ preferred_model_id: MODEL_B });
});

test("a rejected default-model write restores the previous default without claiming Saved", async () => {
  const { app, server, since } = await openModels();
  server.rejects = true;
  const row = () => app.layout("role:button[Set as default]")!.y;
  const before = row();
  await app.press("role:button[Set as default]");
  expect(app.shows("text:Saving…")).toBe(true);
  expect(row()).not.toBe(before);
  await app.waitFor("Preference rejected");
  expect(app.shows("text:Saving…")).toBe(false);
  expect(app.shows("text:Saved")).toBe(false);
  expect(Math.abs(app.layout("text:Deep model")!.y - app.layout("role:button[Set as default]")!.y)).toBeLessThan(30);
  expect(since()).toEqual([`PATCH ${PATCH_URL}`]);
});

test("only a real language change is written, and the new locale rides the requests after it", async () => {
  const { app } = await openModels();
  const start = app.requests().length;
  const languagePatches = () => app.requests().slice(start).filter((request) => request.method === "PATCH")
    .map((request) => JSON.parse(request.body!).language as string);
  const localeOf = (index: number) => app.requests().slice(start).filter((request) => request.method === "PATCH")[index]
    .headers["accept-language"];

  // A device-only preference writes nothing at all.
  await app.press("role:tab[Appearance]");
  await app.press("role:tab[Quiet]");
  await app.wait(100);
  expect(languagePatches()).toEqual([]);

  await app.press("role:tab[General]");
  await app.press("role:combobox[Language]");
  await app.press("text:简体中文");
  await app.waitFor("通用");
  await app.wait(450);
  expect(languagePatches()).toEqual(["zh-CN"]);
  expect(localeOf(0)).toBe("zh-CN");

  await app.press("role:combobox[语言]");
  await app.press("text:跟随系统");
  await app.waitFor("General");
  await app.wait(450);
  expect(languagePatches()).toEqual(["zh-CN", "system"]);
  expect(localeOf(1)).toBe("en");
});
