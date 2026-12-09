import { expect, open, test } from "nsh/test";

const ENTRY = "./SettingsFixture.tsx";
const ORIGIN = "https://settings.test";
const OTHER_ORIGIN = "https://other-settings.test";
const COMPUTER = "role:switch[Computer access]";

for (const platform of ["web", "ios", "android"] as const) {
  test(`${platform} Settings card keeps the first row inside one outer ring`, async () => {
    const app = await open(ENTRY, { platform, reducedMotion: true, host: { params: { geometry: true } } });
    const group = () => app.layout("id:settings-group")!;
    const row = (label: string) => app.layout(`role:button[${label}]`)!;
    const inset = row("Leading row").y - group().y;
    // Web draws its single ring outside the card box; native keeps a hairline border inside it.
    if (platform === "web") expect(inset).toBe(0);
    else expect(inset).toBeGreaterThan(0);
    expect(inset).toBeLessThan(2);
    if (platform === "web") {
      const first = app.layout("id:first-block")!;
      const second = app.layout("id:second-block")!;
      const admin = app.layout("id:admin-group")!;
      expect(first.y - admin.y).toBe(15);
      expect(second.y - first.y - first.height).toBe(29);
    } else {
      const gap = row("Remaining row").y - row("Leading row").y - row("Leading row").height;
      expect(Math.abs(gap - inset)).toBeLessThan(0.01);
    }
    await app.press("role:button[Leading row]");
    expect(Math.abs(row("Remaining row").y - group().y - inset)).toBeLessThan(0.01);
  });
}

const MODELS = ["Alpha", "Beta"].map((name, index) => ({
  id: `00000000-0000-4000-8000-00000000000${index + 2}`, provider_id: "provider", provider_name: "Provider",
  name, remote_model: name.toLowerCase(), context_window: 0, is_default: index === 0,
}));

function openSettings(platform: "web" | "ios" | "android", switchesServer = false, models: typeof MODELS = []) {
  let rejects = !switchesServer && models.length === 0;
  let updateChecks = 0;
  const prefs = { language: "en", computer_default: false, memory_enabled: true, dictation_mode: "auto" };
  const account = { user: { id: "99999999-9999-4999-8999-999999999999", username: "tester", display_name: "Tester", role: "user" }, preferences: prefs, main_assistant_id: "00000000-0000-4000-8000-000000000001" };
  const NOW = "2026-12-08T12:00:00Z";
  const PROJECT_ID = "12345678-0000-4000-8000-000000000001";
  let nextMemoryId = 100;
  let memories = [
    ...Array.from({ length: 12 }, (_, index) => ({
      id: `pref-${index + 1}`,
      scope: "account",
      content: `Preference item ${index + 1} for scroll preservation`,
      admission: "curated",
      kind: "preference",
      source: "user",
      created_at: NOW,
      updated_at: NOW,
    })),
    {
      id: "fact-1",
      scope: "project",
      project_id: PROJECT_ID,
      content: "Project fact outside preference filter",
      admission: "curated",
      kind: "fact",
      source: "user",
      created_at: NOW,
      updated_at: NOW,
    },
  ];
  return open(ENTRY, {
    platform, width: platform === "web" ? 1280 : 390, height: 844, reducedMotion: true,
    storage: { "ochi.serverOrigin": ORIGIN },
    network: {
      [`GET ${ORIGIN}/api/v1/auth/me`]: { body: account },
      [`GET ${ORIGIN}/api/v1/models`]: { body: { items: models } },
      [`GET ${OTHER_ORIGIN}/api/v1/auth/me`]: { body: { ...account, user: { ...account.user, display_name: "Other Tester" }, preferences: { ...prefs } } },
      [`GET ${OTHER_ORIGIN}/api/v1/models`]: { body: { items: [] } },
      [`GET ${ORIGIN}/api/v1/preferences`]: () => ({ body: prefs }),
      [`GET ${ORIGIN}/api/v1/memories`]: () => ({ body: { items: memories } }),
      [`POST ${ORIGIN}/api/v1/memories`]: (request) => {
        const input = JSON.parse(request.body!);
        const created = {
          id: `mem-${++nextMemoryId}`,
          scope: input.scope ?? "account",
          project_id: input.project_id ?? null,
          assistant_id: input.assistant_id ?? null,
          content: input.content,
          admission: "curated",
          kind: input.kind ?? "fact",
          source: "user",
          created_at: NOW,
          updated_at: NOW,
        };
        memories = [created, ...memories];
        return { status: 201, body: created };
      },
      [`PATCH ${ORIGIN}/api/v1/memories/*`]: (request) => {
        const id = request.url.split("/").pop()!;
        const input = JSON.parse(request.body!);
        const existing = memories.find((item) => item.id === id);
        if (!existing) return { status: 404, body: { code: "not_found", message: "Not found" } };
        const updated = { ...existing, content: input.content, updated_at: "2026-12-08T12:05:00Z" };
        memories = memories.map((item) => (item.id === id ? updated : item));
        return { body: updated };
      },
      [`GET ${ORIGIN}/api/v1/memories/jobs`]: { body: { items: [] } },
      [`GET ${ORIGIN}/api/v1/skills/learned`]: { body: { items: [] } },
      [`GET ${ORIGIN}/api/v1/projects`]: { body: { items: [{ id: PROJECT_ID, name: "Launch", instructions: "", workspace_path: "/data/projects/launch", created_at: NOW, updated_at: NOW }] } },
      [`GET ${ORIGIN}/api/v1/bots`]: { body: { items: [] } },
      [`GET ${ORIGIN}/api/v1/client-releases`]: () => {
        updateChecks += 1;
        const sha = "a".repeat(64);
        return { body: {
          ios: null,
          android: updateChecks === 1 ? null : {
            version_code: 50, version_name: "2.0.0", size_bytes: 1024,
            sha256: sha, published_at: "2026-12-08T12:00:00Z", release_notes: "New Android release",
            download_url: `/api/v1/client-releases/android/${sha}.apk`,
          },
        } };
      },
      [`PATCH ${ORIGIN}/api/v1/preferences`]: (request) => {
        if (rejects) {
          rejects = false;
          return { status: 409, body: { code: "conflict", message: "Preference rejected" } };
        }
        Object.assign(prefs, JSON.parse(request.body!));
        return { body: prefs, delay: switchesServer ? 500 : 200 };
      },
    },
    host: {
      params: switchesServer ? { alternateOrigin: OTHER_ORIGIN } : {},
      handlers: {
        "ochi/core#SecureAuth.usesCookies": () => true,
        "ochi/core#SecureAuth.getToken": () => null,
      },
    },
    modules: {
      websocket: { connect: () => Promise.reject(new Error("offline")) },
      "ochi/core": {
        "SecureAuth.usesCookies": () => true,
        "SecureAuth.getToken": () => null,
        "AndroidUpdater.installed": JSON.stringify({ versionName: "1.0.0", versionCode: 10 }),
        "AndroidUpdater.select": true,
      },
    },
  });
}

test("Web account preferences roll back on failure and confirm the retry across reopen", async () => {
  const app = await openSettings("web");
  await app.press("label:Open settings");
  await app.waitFor(COMPUTER);
  await app.press(COMPUTER);
  await app.waitFor("Preference rejected");
  expect(app.shows("text:Saved")).toBe(false);
  expect(app.accessibility(COMPUTER)?.checked).toBe("false");
  await app.press("Retry");
  await app.waitFor("Preference rejected", { state: "gone" });
  await app.press(COMPUTER);
  expect(app.shows("text:Saved")).toBe(false);
  await app.waitFor("Saved");
  expect(app.accessibility(COMPUTER)?.checked).toBe("true");
  await app.press("label:Close");
  await app.waitFor("Settings categories", { state: "gone" });
  await app.press("label:Open settings");
  await app.waitFor(COMPUTER);
  expect(app.accessibility(COMPUTER)?.checked).toBe("true");
  expect(app.shows("text:Saved")).toBe(false);
});

test("Web acknowledges every confirmed default-model write without remounting Models", async () => {
  const app = await openSettings("web", false, MODELS);
  await app.press("label:Open settings");
  await app.press("role:tab[Models]");
  await app.waitFor("Beta");
  const reads = () => app.requests().filter((request) => request.url.endsWith("/api/v1/models")).length;
  const initialReads = reads();
  for (let write = 0; write < 3; write += 1) {
    await app.press("role:button[Set as default]");
    expect(app.shows("text:Saved")).toBe(false);
    await app.waitFor("text:Saved");
    expect(reads()).toBe(initialReads);
    await app.waitFor("text:Saved", { state: "gone" });
  }
  expect(app.requests().filter((request) => request.method === "PATCH").map((request) => JSON.parse(request.body!).preferred_model_id))
    .toEqual([MODELS[1]!.id, MODELS[0]!.id, MODELS[1]!.id]);
});

test("Web Follow system language re-resolves immediately, after a failed write, and across reopen", async () => {
  const app = await openSettings("web", true);
  await app.press("label:Open settings");
  await app.waitFor("label:Language");
  await app.press("label:Language");
  await app.press("繁體中文");
  await app.waitFor("一般");
  await app.wait(550);
  await app.press("label:語言");
  await app.press("跟隨系統");
  await app.waitFor("General");
  expect(app.shows("text:一般")).toBe(false);
  expect(app.requests().filter((request) => request.method === "PATCH").map((request) => JSON.parse(request.body!).language)).toEqual(["zh-TW", "system"]);
  await app.press("label:Close");
  await app.press("label:Open settings");
  await app.waitFor("General");
  expect(app.shows("text:一般")).toBe(false);
});

test("Web Appearance keeps Theme, Style and Layout tiles on one three-column width", async () => {
  const app = await openSettings("web");
  await app.press("label:Open settings");
  await app.press("Appearance");
  await app.waitFor("role:tab[Light]");
  const width = (label: string) => app.layout(`role:tab[${label}]`)!.width;
  expect(Math.abs(width("Quiet") - width("Light"))).toBeLessThanOrEqual(1);
  expect(Math.abs(width("Mono") - width("Light"))).toBeLessThanOrEqual(1);
  expect(Math.abs(width("Flat") - width("Light"))).toBeLessThanOrEqual(1);
  expect(app.accessibility("label:Text size")?.role).toBe("adjustable");
});

test("a preference response from the previous origin cannot change the new account with the same ID", async () => {
  const app = await openSettings("web", true);
  await app.press("label:Open settings");
  await app.waitFor(COMPUTER);
  await app.press(COMPUTER);
  await app.waitUntil(() => app.requests().some((request) => request.method === "PATCH"));
  await app.press("label:Close");
  await app.press("Switch server");
  await app.waitFor("label:Open settings");
  await app.press("label:Open settings");
  await app.waitFor("Other Tester");
  await app.wait(550);
  expect(app.accessibility(COMPUTER)?.checked).toBe("false");
  expect(app.shows("text:Saved")).toBe(false);
  expect(app.requests().filter((request) => request.method === "PATCH").map((request) => request.url)).toEqual([`${ORIGIN}/api/v1/preferences`]);
});

for (const platform of ["ios", "android"] as const) {
  test(`${platform} nested Settings goes back and canceled sign-out keeps the session`, async () => {
    const app = await openSettings(platform);
    await app.press("label:Open settings");
    await app.waitFor("label:Close settings");
    expect(app.shows("text:Administration")).toBe(false);
    await app.press("label:Language");
    await app.waitFor("role:radio[English]");
    await app.back();
    await app.waitFor("label:Close settings");
    app.onDialog(() => "Cancel");
    const signOutBox = app.layout("label:Sign out");
    expect(signOutBox).not.toBeNull();
    // Pinned Expo e2f363ed centers the muted Sign out trigger at the bottom of Settings root.
    expect(Math.abs((signOutBox!.x + signOutBox!.width / 2) - 195)).toBeLessThan(8);
    await app.press("label:Sign out");
    expect(app.dialogs()).toHaveLength(1);
    expect(app.requests().filter((request) => request.url.endsWith("/api/v1/auth/logout"))).toHaveLength(0);
    await app.press("label:Close settings");
    await app.waitFor("label:Close settings", { state: "gone" });
  });

  test(`${platform} Memory pushes a NavStack editor, back pops editor then list preserving filter and scroll, and save returns cleanly`, async () => {
    const app = await openSettings(platform);
    await app.press("label:Open settings");
    await app.waitFor("label:Close settings");
    await app.press("label:Memory");
    await app.waitFor("Preference item 1 for scroll preservation");
    await app.waitFor("Project fact outside preference filter");

    // Apply Preference filter and scroll down the mounted list.
    await app.press("role:button[Preference]");
    await app.waitFor("Project fact outside preference filter", { state: "gone" });
    await app.waitFor("Reset filters");
    const beforeScrollY = app.layout("text:Preference item 8 for scroll preservation")!.y;
    await app.scroll("id:memory-list-scroll", 240);
    const scrolledY = app.layout("text:Preference item 8 for scroll preservation")!.y;
    expect(scrolledY).toBeLessThan(beforeScrollY - 100);

    // Open Edit editor as a real NavStack page, then pop with back() (iOS swipe / Android hardware back).
    await app.press("label:Edit memory: Preference item 8 for scroll preservation");
    await app.waitFor("text:Edit memory");
    expect(app.shows("label:Add memory")).toBe(false);
    await app.back();
    await app.waitFor("label:Add memory");
    // Editor popped cleanly to Memory list (not Settings root), preserving filter and scroll offset.
    expect(app.shows("label:Close settings")).toBe(false);
    expect(app.shows("Reset filters")).toBe(true);
    expect(app.shows("Project fact outside preference filter")).toBe(false);
    expect(Math.abs(app.layout("text:Preference item 8 for scroll preservation")!.y - scrolledY)).toBeLessThan(2);

    // Edit and Save returns to the Memory list with updated content and preserved filter/scroll.
    await app.press("label:Edit memory: Preference item 8 for scroll preservation");
    await app.waitFor("text:Edit memory");
    await app.clear("label:Content");
    await app.type("label:Content", "Updated preference item 8");
    await app.press("label:Save");
    await app.waitFor("Updated preference item 8");
    expect(app.shows("label:Add memory")).toBe(true);
    expect(app.shows("Reset filters")).toBe(true);
    expect(app.shows("Project fact outside preference filter")).toBe(false);
    expect(Math.abs(app.layout("text:Updated preference item 8")!.y - scrolledY)).toBeLessThan(2);

    // Add memory pushes editor with kind/scope chips and returns to Memory list on Save.
    await app.press("label:Add memory");
    await app.waitFor("text:Add memory");
    await app.type("label:Content", "New preference via NavStack");
    await app.press("role:button[Preference]");
    await app.press("role:button[Launch]");
    await app.press("label:Save");
    await app.waitFor("New preference via NavStack");
    const postReq = app.requests().find((req) => req.method === "POST" && req.url.endsWith("/api/v1/memories"));
    expect(JSON.parse(postReq?.body ?? "{}")).toMatchObject({
      content: "New preference via NavStack",
      kind: "preference",
      scope: "project",
    });

    // Next back() pops Memory list to Settings root, then another back() closes Settings.
    await app.back();
    await app.waitFor("label:Close settings");
    expect(app.shows("label:Add memory")).toBe(false);
    await app.back();
    await app.waitFor("label:Close settings", { state: "gone" });
  });
}

test("Web Memory keeps its add and edit editor inline inside the Settings dialog", async () => {
  const app = await openSettings("web");
  await app.press("label:Open settings");
  await app.waitFor("Settings categories");
  await app.press("role:tab[Memory]");
  await app.waitFor("Preference item 1 for scroll preservation");

  await app.press("label:Add memory");
  await app.waitFor("label:Content");
  // List remains visible alongside the inline add card inside the dialog.
  expect(app.shows("Settings categories")).toBe(true);
  expect(app.shows("Preference item 1 for scroll preservation")).toBe(true);
  await app.type("label:Content", "Web inline memory");
  await app.press("label:Save");
  await app.waitFor("Web inline memory");

  await app.press("label:Edit memory >> nth=0");
  await app.waitFor("label:Cancel");
  expect(app.shows("Settings categories")).toBe(true);
  await app.press("label:Cancel");
  await app.waitFor("label:Cancel", { state: "gone" });
});

test("Android SettingsSwitch in Appearance and Memory renders inside a 44x44 target and toggles cleanly", async () => {
  const app = await openSettings("android");
  await app.press("label:Open settings");
  await app.waitFor("label:Close settings");
  await app.press("label:Appearance");
  await app.waitFor("role:switch[Reduce motion]");
  const reduceSwitch = app.layout("role:switch[Reduce motion]");
  expect(reduceSwitch).not.toBeNull();
  expect(reduceSwitch!.width).toBeGreaterThanOrEqual(44);
  expect(reduceSwitch!.height).toBeGreaterThanOrEqual(44);
  expect(app.accessibility("role:switch[Reduce motion]")?.checked).toBe("false");
  await app.press("role:switch[Reduce motion]");
  expect(app.accessibility("role:switch[Reduce motion]")?.checked).toBe("true");
  await app.back();
  await app.waitFor("label:Close settings");

  await app.press("label:Memory");
  await app.waitFor("role:switch[Save memory]");
  const memorySwitch = app.layout("role:switch[Save memory]");
  expect(memorySwitch).not.toBeNull();
  expect(memorySwitch!.width).toBeGreaterThanOrEqual(44);
  expect(memorySwitch!.height).toBeGreaterThanOrEqual(44);
  expect(app.accessibility("role:switch[Save memory]")?.checked).toBe("true");
});

test("Android update check refreshes the catalog and leaves the download explicit", async () => {
  const app = await openSettings("android");
  await app.press("label:Open settings");
  await app.press("label:App updates");
  await app.waitFor("This server hasn't published an Android update.");
  await app.press("label:Check for updates");
  await app.waitFor("New Android release");
  await app.waitFor("label:Download update");
  expect(app.requests().filter((request) => request.url.endsWith("/api/v1/client-releases"))).toHaveLength(2);
  expect(app.requests().some((request) => request.url.endsWith(".apk"))).toBe(false);
});
