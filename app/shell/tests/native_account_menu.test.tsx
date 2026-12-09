import { describe, expect, open, test } from "nsh/test";

const ORIGIN = "http://localhost:8080";
const ENTRY = "App.tsx";
const USER = "99999999-9999-4999-8999-999999999999";
const MAIN = "00000000-0000-4000-8000-000000000001";
const NOW = "2026-12-07T08:00:00Z";

function ok(body: unknown) {
  return {
    status: 200,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  };
}

function sessionNetwork(role: "admin" | "user" = "admin") {
  return {
    [`GET ${ORIGIN}/api/v1/auth/me`]: ok({
      user: {
        id: USER,
        username: "brian",
        display_name: "Brian",
        role,
        enabled: true,
        created_at: NOW,
      },
      preferences: {
        memory_enabled: true,
        computer_default: false,
        language: "en",
        dictation_mode: "auto",
      },
      main_assistant_id: MAIN,
      bot_process_visible: false,
    }),
    [`POST ${ORIGIN}/api/v1/auth/logout`]: ok({ ok: true }),
  };
}

const nativeAuthModules = {
  "ochi/core": {
    "SecureAuth.usesCookies": false,
    "SecureAuth.getToken": "test-native-token",
    "SecureAuth.setToken": () => true,
    "SecureAuth.clearToken": () => true,
  },
};

describe("NativeSidebar account anchored glass menu", () => {
  test("iOS compact drawer: opens anchored glass menu below trigger with admin ordering, hit sizes, dark hint, and tap-outside dismiss", async () => {
    using app = await open(ENTRY, {
      platform: "ios",
      width: 393,
      height: 852,
      safeArea: { top: 59, bottom: 34, left: 0, right: 0 },
      colorScheme: "dark",
      storage: { "harness.mode": "compact", "ochi.serverOrigin": ORIGIN },
      network: sessionNetwork("admin"),
      modules: nativeAuthModules,
    });

    await app.waitFor("id:native-sidebar");
    const triggerBounds = app.layout("label:Account options");
    expect(triggerBounds).not.toBeNull();
    expect(triggerBounds!.height).toBeGreaterThanOrEqual(44);

    await app.press("label:Account options");
    await app.waitFor("id:native-account-menu");

    const menuBounds = app.layout("id:native-account-menu");
    expect(menuBounds).not.toBeNull();
    expect(menuBounds!.width).toBe(210);
    // Placed below the account header trigger with 6pt offset and within safe area.
    expect(menuBounds!.y).toBeGreaterThanOrEqual(triggerBounds!.y + triggerBounds!.height + 5);
    expect(menuBounds!.x).toBeGreaterThanOrEqual(12);

    // Pre-iOS 26 dark-mode UIBlurEffect hint is present on the glass surface (1/255 alpha black).
    const darkSurface = app.viewStyle("id:native-account-menu-surface");
    expect(darkSurface?.backgroundColor).toBe("#00000001");

    // Light mode clears the dark hint so UIBlurEffect uses SystemMaterialLight and glass stays untinted.
    await app.setColorScheme("light");
    const lightSurface = app.viewStyle("id:native-account-menu-surface");
    expect(lightSurface?.backgroundColor).toBeUndefined();

    // Action ordering (Administration before Sign out) and >= 46pt touch hit heights.
    const adminBounds = app.layout("role:menuitem[Administration]");
    const signOutBounds = app.layout("role:menuitem[Sign out]");
    expect(adminBounds).not.toBeNull();
    expect(signOutBounds).not.toBeNull();
    expect(adminBounds!.height).toBeGreaterThanOrEqual(46);
    expect(signOutBounds!.height).toBeGreaterThanOrEqual(46);
    expect(adminBounds!.y).toBeLessThan(signOutBounds!.y);

    // Menu exposes role=menu + menuitem roles, trigger reports expanded=true, backdrop is labelled Close.
    expect(app.accessibility("label:Account options")?.expanded).toBe(true);
    const menuA11y = app.accessibility("id:native-account-menu");
    expect(menuA11y?.role).toBe("menu");
    expect(menuA11y?.label).toBe("Account menu");
    expect(menuA11y?.children.map((child) => [child.role, child.label])).toEqual([
      ["menuitem", "Administration"],
      ["menuitem", "Sign out"],
    ]);
    expect(app.accessibility("id:native-account-menu-backdrop")?.label).toBe("Close");

    // Tap outside closes menu without firing any action or dialog, resetting trigger expanded=false.
    await app.press("id:native-account-menu-backdrop", { position: { x: 350, y: 700 } });
    await app.waitUntil(() => !app.shows("id:native-account-menu"));
    expect(app.accessibility("label:Account options")?.expanded).toBe(false);
    expect(app.shows("text:nav:none")).toBe(true);
    expect(app.dialogs()).toHaveLength(0);
  });

  test("iOS waits for menu close before entering Administration and before showing system sign-out Alert", async () => {
    using orderApp = await open(ENTRY, {
      platform: "ios",
      width: 393,
      height: 852,
      safeArea: { top: 59, bottom: 34, left: 0, right: 0 },
      storage: { "harness.mode": "order", "ochi.serverOrigin": ORIGIN },
      network: sessionNetwork("admin"),
      modules: nativeAuthModules,
    });
    await orderApp.waitFor("label:Open order menu");
    await orderApp.press("label:Open order menu");
    await orderApp.waitFor("role:menuitem[Administration]");
    await orderApp.press("role:menuitem[Administration]");
    await orderApp.waitUntil(() => !orderApp.shows("id:order-menu"));
    await orderApp.waitUntil(() => orderApp.shows("text:log:open,close,action-after-close"));

    using app = await open(ENTRY, {
      platform: "ios",
      width: 393,
      height: 852,
      safeArea: { top: 59, bottom: 34, left: 0, right: 0 },
      storage: { "harness.mode": "compact", "ochi.serverOrigin": ORIGIN },
      network: sessionNetwork("admin"),
      modules: nativeAuthModules,
    });

    await app.waitFor("id:native-sidebar");
    app.onDialog(() => "Cancel");

    // Administration: menu closes and unmounts before navigation runs.
    await app.press("label:Account options");
    await app.waitFor("role:menuitem[Administration]");
    await app.press("role:menuitem[Administration]");
    await app.waitUntil(() => !app.shows("id:native-account-menu"));
    await app.waitUntil(() => app.shows('text:nav:{"page":"admin","section":"providers"}'));

    // Sign out: menu closes and unmounts before AlertDialog presents.
    await app.press("label:Account options");
    await app.waitFor("role:menuitem[Sign out]");
    await app.press("role:menuitem[Sign out]");
    await app.waitUntil(() => !app.shows("id:native-account-menu"));
    await app.waitUntil(() => app.dialogs().length === 1);
    expect(app.dialogs()[0]?.title).toBe("Sign out?");
    expect(app.dialogs()[0]?.buttons).toEqual(["Cancel", "Sign out"]);
  });

  test("iOS reducedMotion unmounts immediately on close and still runs deferred Sign out alert cleanly", async () => {
    using app = await open(ENTRY, {
      platform: "ios",
      width: 393,
      height: 852,
      safeArea: { top: 59, bottom: 34, left: 0, right: 0 },
      reducedMotion: true,
      storage: { "harness.mode": "compact", "ochi.serverOrigin": ORIGIN },
      network: sessionNetwork("admin"),
      modules: nativeAuthModules,
    });

    await app.waitFor("id:native-sidebar");
    app.onDialog(() => "Cancel");

    await app.press("label:Account options");
    await app.waitFor("role:menuitem[Sign out]");
    await app.press("role:menuitem[Sign out]");
    await app.waitUntil(() => !app.shows("id:native-account-menu"));
    await app.waitUntil(() => app.dialogs().length === 1);
    expect(app.dialogs()[0]?.title).toBe("Sign out?");
  });

  test("iOS non-admin omits Administration and shows only Sign out", async () => {
    using app = await open(ENTRY, {
      platform: "ios",
      width: 393,
      height: 852,
      safeArea: { top: 59, bottom: 34, left: 0, right: 0 },
      storage: { "harness.mode": "compact", "ochi.serverOrigin": ORIGIN },
      network: sessionNetwork("user"),
      modules: nativeAuthModules,
    });

    await app.waitFor("id:native-sidebar");
    await app.press("label:Account options");
    await app.waitFor("id:native-account-menu");
    expect(app.shows("role:menuitem[Administration]")).toBe(false);
    expect(app.shows("role:menuitem[Sign out]")).toBe(true);
  });

  test("iPad wide rail opens above bottom avatar within safe area and invalidates cleanly on resize", async () => {
    using app = await open(ENTRY, {
      platform: "ios",
      width: 1024,
      height: 768,
      safeArea: { top: 24, bottom: 20, left: 0, right: 0 },
      storage: { "harness.mode": "rail", "ochi.serverOrigin": ORIGIN },
      network: sessionNetwork("admin"),
      modules: nativeAuthModules,
    });

    await app.waitFor("id:native-rail");
    const triggerBounds = app.layout("label:Account options");
    expect(triggerBounds).not.toBeNull();

    await app.press("label:Account options");
    await app.waitFor("id:native-account-menu");

    const menuBounds = app.layout("id:native-account-menu");
    expect(menuBounds).not.toBeNull();
    expect(menuBounds!.width).toBe(210);
    // Opens above the bottom rail avatar and clamps inside the 12pt left safe margin.
    expect(menuBounds!.y + menuBounds!.height).toBeLessThanOrEqual(triggerBounds!.y - 5);
    expect(menuBounds!.x).toBeGreaterThanOrEqual(12);

    // Rotation / split-view resize invalidates and closes the menu immediately.
    await app.setViewport(768, 1024);
    await app.waitUntil(() => !app.shows("id:native-account-menu"));
    expect(app.shows("text:nav:none")).toBe(true);
  });

  test("Android uses opaque raised surface fallback and closes on system back", async () => {
    using app = await open(ENTRY, {
      platform: "android",
      width: 412,
      height: 915,
      safeArea: { top: 32, bottom: 24, left: 0, right: 0 },
      colorScheme: "dark",
      storage: { "harness.mode": "compact", "ochi.serverOrigin": ORIGIN },
      network: sessionNetwork("admin"),
      modules: nativeAuthModules,
    });

    await app.waitFor("id:native-sidebar");
    await app.press("label:Account options");
    await app.waitFor("id:native-account-menu");

    const surfaceStyle = app.viewStyle("id:native-account-menu-surface");
    // Opaque dark raised surface (#1b1b1bff), never transparent.
    expect(surfaceStyle?.backgroundColor).toBe("#1b1b1bff");

    const menuBounds = app.layout("id:native-account-menu");
    expect(menuBounds?.width).toBe(210);

    await app.back();
    await app.waitUntil(() => !app.shows("id:native-account-menu"));
    expect(app.shows("text:nav:none")).toBe(true);
  });
});
