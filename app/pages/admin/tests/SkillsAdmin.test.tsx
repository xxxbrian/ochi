import { expect, open, test } from "nsh/test";

test("Skill dependency preparation sends the selected account and shows its output", async () => {
  const origin = "https://admin.test";
  const api = `${origin}/api/v1/admin`;
  const admin = { id: "99999999-9999-4999-8999-999999999999", username: "admin", role: "admin", enabled: true };
  const target = { id: "fixture-target", username: "alex", role: "user", enabled: true };
  const skill = { id: "fixture-skill", name: "fixture-skill", description: "Fixture Skill", enabled: true, source: "bundle" };
  const install = `${api}/skills/${skill.id}/install`;
  const app = await open("./App.tsx", {
    platform: "web",
    width: 1280,
    height: 900,
    reducedMotion: true,
    storage: { "ochi.serverOrigin": origin },
    modules: { "ochi/core": { "SecureAuth.usesCookies": () => true, "SecureAuth.getToken": () => null } },
    host: { params: { section: "plugins" } },
    network: {
      [`GET ${origin}/api/v1/auth/me`]: { body: { user: admin, preferences: { language: "en", memory_enabled: true, computer_default: false, dictation_mode: "auto" } } },
      [`GET ${origin}/api/v1/models`]: { body: { items: [] } },
      [`GET ${api}/updates`]: { body: { current: { version: "1.0.0" }, available: false } },
      [`GET ${api}/plugins`]: { body: { items: [] } },
      [`GET ${api}/plugins/components`]: { body: { skills: [skill], mcp: [] } },
      [`GET ${api}/skills`]: { body: [skill] },
      [`GET ${api}/mcp`]: { body: [] },
      [`GET ${api}/users`]: { body: { items: [admin, target] } },
      [`POST ${install}`]: { body: { exit_code: 0, stdout: "Fixture output" } },
    },
  });

  await app.waitFor("fixture-skill");
  await app.press("label:Skill actions");
  await app.press("Install dependencies");
  await app.waitFor("My workspace");
  await app.press("label:Prepare in workspace");
  await app.press("alex");
  await app.type("label:Command", "fixture preparation");
  await app.press("role:button[Run]");
  await app.waitFor("Fixture output");
  expect(JSON.parse(app.requests().find((request) => request.url === install)!.body!)).toEqual({
    command: "fixture preparation",
    user_id: target.id,
    timeout_ms: 120000,
  });
});
