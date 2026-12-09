import { expect, open, test } from "nsh/test";

const ORIGIN = "http://127.0.0.1:8091";
const SHA = "a".repeat(64);
const NOW = "2026-12-09T12:00:00Z";
const PROJECT_ID = "11111111-1111-4111-8111-111111111111";
const ARTIFACT_ID = "22222222-2222-4222-8222-222222222222";

const androidRelease = {
  version_name: "1.2.3",
  version_code: 321,
  size_bytes: 66_405,
  sha256: SHA,
  published_at: NOW,
  download_url: `/api/v1/client-releases/android/${SHA}.apk`,
  release_notes: "Includes transfer fixes.",
};

const adminUser = {
  id: "33333333-3333-4333-8333-333333333333",
  username: "admin",
  display_name: "Admin",
  role: "admin",
  enabled: true,
};

function webSession(extra?: { width?: number; height?: number }) {
  return {
    platform: "web" as const,
    width: extra?.width ?? 1280,
    height: extra?.height ?? 800,
    reducedMotion: true,
    storage: { "ochi.serverOrigin": ORIGIN },
    modules: {
      "ochi/core": {
        "SecureAuth.usesCookies": () => true,
        "SecureAuth.getToken": () => null,
      },
    },
  };
}

test("L06/L07: Web Login Download clients dialog shows full version at 390px and triggers anchor download", async () => {
  const app = await open("./App.tsx", {
    ...webSession({ width: 390, height: 844 }),
    host: {
      params: { mode: "login" },
      handlers: { "ochi.downloadUrl": () => true },
    },
    network: {
      [`GET ${ORIGIN}/api/v1/client-releases`]: {
        body: {
          android: androidRelease,
          ios: { url: "https://testflight.apple.com/join/ochi-beta" },
        },
      },
    },
  });

  await app.waitFor("Download clients");
  await app.press("Download clients");
  await app.waitFor("1.2.3 (321) · 64.8 KB");
  await app.waitFor("Includes transfer fixes.");

  await app.press("role:button[Download APK]");
  await app.waitUntil(() => app.host.calls().some((call) => call.name === "ochi.downloadUrl"));
  expect(app.host.calls().find((call) => call.name === "ochi.downloadUrl")?.data).toEqual({
    url: `${ORIGIN}/api/v1/client-releases/android/${SHA}.apk`,
    filename: "Ochi-1.2.3.apk",
  });

  await app.press("role:button[Get iOS app]");
  await app.waitUntil(() => app.openedUrls().includes("https://testflight.apple.com/join/ochi-beta"));
});

test("L10: Web Download clients catalog 503 shows retry without unpublished cards and recovers on retry", async () => {
  let attempts = 0;
  const app = await open("./App.tsx", {
    ...webSession(),
    host: {
      params: { mode: "login" },
      handlers: { "ochi.downloadUrl": () => true },
    },
    network: {
      [`GET ${ORIGIN}/api/v1/client-releases`]: () => {
        attempts += 1;
        if (attempts === 1) {
          return { status: 503, body: { code: "service_unavailable", message: "Service unavailable" } };
        }
        return { body: { android: androidRelease, ios: null } };
      },
    },
  });

  await app.waitFor("Download clients");
  await app.press("Download clients");
  await app.waitFor("Unable to load right now");
  await app.waitFor("role:button[Retry]");
  expect(app.accessibility("text:The administrator has not published an Android APK yet.")).toBeNull();
  expect(app.accessibility("text:The administrator has not added an iOS download link yet.")).toBeNull();

  await app.press("role:button[Retry]");
  await app.waitFor("1.2.3 (321) · 64.8 KB");
  await app.waitFor("The administrator has not added an iOS download link yet.");
  expect(attempts).toBe(2);
});

test("F06: Web Project file preview download triggers cookie-authenticated same-origin anchor download", async () => {
  const project = {
    id: PROJECT_ID,
    name: "QA Project",
    instructions: "",
    workspace_path: "/data/projects/qa",
    created_at: NOW,
    updated_at: NOW,
    file_count: 1,
  };
  const projectFile = {
    id: ARTIFACT_ID,
    name: "report.html",
    path: "/data/projects/qa/report.html",
    mime_type: "text/html",
    size: 42,
    url: `/api/v1/artifacts/${ARTIFACT_ID}/content`,
    created_at: NOW,
    version: 1,
  };

  const app = await open("./App.tsx", {
    ...webSession(),
    host: {
      params: { mode: "projects", projectId: PROJECT_ID },
      handlers: { "ochi.downloadUrl": () => true },
    },
    network: {
      [`GET ${ORIGIN}/api/v1/auth/me`]: { body: { user: adminUser, preferences: { language: "en", memory_enabled: true, computer_default: false, dictation_mode: "auto" } } },
      [`GET ${ORIGIN}/api/v1/models`]: { body: { items: [] } },
      [`GET ${ORIGIN}/api/v1/threads?kind=direct&limit=25&project_id=${PROJECT_ID}`]: { body: { items: [] } },
      [`GET ${ORIGIN}/api/v1/projects/${PROJECT_ID}`]: { body: project },
      [`GET ${ORIGIN}/api/v1/projects/${PROJECT_ID}/files`]: { body: { items: [projectFile] } },
      [`GET ${ORIGIN}/api/v1/projects/${PROJECT_ID}/threads`]: { body: { items: [] } },
      [`GET ${ORIGIN}/api/v1/artifacts/${ARTIFACT_ID}/content`]: {
        headers: { "content-type": "text/html" },
        body: "<h1>Report</h1>",
      },
    },
  });

  await app.waitFor("Project files");
  await app.press("Project files");
  await app.waitFor("report.html");
  await app.press("report.html");
  await app.waitFor("role:button[Download]");
  await app.press("role:button[Download]");

  await app.waitUntil(() => app.host.calls().some((call) => call.name === "ochi.downloadUrl"));
  expect(app.host.calls().find((call) => call.name === "ochi.downloadUrl")?.data).toEqual({
    url: `${ORIGIN}/api/v1/artifacts/${ARTIFACT_ID}/content?download=1`,
    filename: "report.html",
  });
});

test("A14 Web host bridge: a 409 keeps the selection for retry and changing origin clears it", async () => {
  let uploadCount = 0;

  const app = await open("./App.tsx", {
    ...webSession(),
    host: {
      params: { mode: "apk-bridge" },
      handlers: {
        "ochi.apkRelease": (raw: unknown) => {
          const data = raw as { action?: string; handle?: string; uploadId?: string; notes?: string; locale?: string };
          if (data.action === "pick") {
            return { handle: "apk-h-1", name: "Ochi-420.apk", size: 66_405 };
          }
          if (data.action === "upload") {
            uploadCount += 1;
            return uploadCount === 1
              ? {
                ok: false,
                status: 409,
                statusText: "Conflict",
                responseText: JSON.stringify({ code: "conflict", message: "Version code must increase" }),
              }
              : { ok: true, status: 200, data: { android: { version_code: 420 }, ios: null } };
          }
          if (data.action === "release" || data.action === "clear") {
            return true;
          }
          throw new Error(`Unexpected action: ${String(data.action)}`);
        },
      },
    },
  });

  await app.press("role:button[Pick APK]");
  await app.waitFor("status=picked:host:Ochi-420.apk:66405");

  await app.press("role:button[Upload APK]");
  await app.waitFor("status=err:OchiApiError:409:conflict:Version code must increase");

  await app.press("role:button[Upload APK]");
  await app.waitFor("status=done:420");

  const uploadCalls = app.host
    .calls()
    .filter((call) => call.name === "ochi.apkRelease" && (call.data as { action?: string })?.action === "upload");
  expect(uploadCalls.length).toBe(2);
  for (const call of uploadCalls) {
    const payload = call.data as Record<string, unknown>;
    expect(payload.handle).toBe("apk-h-1");
    expect(payload.notes).toBe("HTTP/1.1 notes");
    expect(payload.url).toBeUndefined();
    expect(payload.origin).toBeUndefined();
    expect(payload.token).toBeUndefined();
    expect(payload.authorization).toBeUndefined();
  }

  await app.press("role:button[Pick APK]");
  await app.press("role:button[Switch origin]");
  await app.waitUntil(() =>
    app.host.calls().some((call) => call.name === "ochi.apkRelease" && (call.data as { action?: string })?.action === "clear"),
  );
  await app.press("role:button[Upload APK]");
  await app.waitFor("status=err:OchiApiError:0:stale_file:Could not upload");
  expect(uploadCount).toBe(2);
});

test("A14 Native: iOS keeps Picker.pickFiles and streamed multipart authedFetch", async () => {
  let contentType = "";
  const app = await open("./App.tsx", {
    platform: "ios",
    width: 390,
    height: 844,
    reducedMotion: true,
    storage: { "ochi.serverOrigin": ORIGIN },
    modules: {
      "ochi/core": {
        "SecureAuth.usesCookies": () => false,
        "SecureAuth.getToken": () => "native-token",
      },
    },
    host: { params: { mode: "apk-bridge" } },
    network: {
      [`POST ${ORIGIN}/api/v1/admin/client-releases/android`]: (req) => {
        contentType = req.headers["content-type"] ?? req.headers["Content-Type"] ?? "";
        return { body: { android: { version_code: 421 }, ios: null } };
      },
    },
  });

  app.onPick(() => [
    { name: "Ochi-421.apk", type: "application/vnd.android.package-archive", data: new Uint8Array([0x50, 0x4b, 0x03, 0x04]) },
  ]);

  await app.press("role:button[Pick APK]");
  await app.waitFor("status=picked:file:Ochi-421.apk:4");
  await app.press("role:button[Upload APK]");
  await app.waitFor("status=done:421");
  expect(contentType.startsWith("multipart/form-data; boundary=----ochi-")).toBe(true);
});
