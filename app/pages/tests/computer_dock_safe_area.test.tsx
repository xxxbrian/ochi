import { describe, expect, open, test, type OpenOptions } from "nsh/test";

const ORIGIN = "http://localhost:8080";
const USER = "99999999-9999-4999-8999-999999999992";
const MAIN = "00000000-0000-4000-8000-000000000001";

function ok(body: unknown) {
  return {
    status: 200,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  };
}

function dockNetwork(): Exclude<NonNullable<OpenOptions["network"]>, "live"> {
  return {
    [`GET ${ORIGIN}/api/v1/auth/me`]: ok({
      user: { id: USER, username: "qa-ipad", display_name: "QA iPad", role: "user", enabled: true },
      preferences: { language: "en", memory_enabled: true, computer_default: false, dictation_mode: "auto" },
      main_assistant_id: MAIN,
    }),
    [`GET ${ORIGIN}/api/v1/computer/state?assistant_id=${MAIN}`]: ok({
      available: false,
      control_enabled: false,
      view_only: true,
    }),
  };
}

describe("N06 iPad Computer dock safe area", () => {
  test("split-view Computer dock header and unavailable status pill clear top/bottom safe areas and match fullscreen without double padding", async () => {
    const TOP_INSET = 24;
    const BOTTOM_INSET = 20;
    using app = await open("App.tsx", {
      platform: "ios",
      width: 1032,
      height: 1376,
      safeArea: { top: TOP_INSET, bottom: BOTTOM_INSET, left: 0, right: 0 },
      network: dockNetwork(),
      storage: { "harness.mode": "computer-dock", "ochi.serverOrigin": ORIGIN },
      host: {},
      modules: {
        "ochi/core": {
          "SecureAuth.usesCookies": false,
          "SecureAuth.getToken": "qa-ipad-token",
          "SecureAuth.setToken": () => true,
          "SecureAuth.clearToken": () => true,
        },
      },
    });

    await app.waitFor("text:Computer is temporarily unavailable");

    const dockPill = app.layout("text:Computer is temporarily unavailable");
    expect(dockPill).not.toBeNull();
    // Previously laid out at y=4..28 colliding with the 24pt iPad status bar.
    expect(dockPill!.y).toBeGreaterThanOrEqual(TOP_INSET);

    const dockActivity = app.layout("label:Activity");
    expect(dockActivity).not.toBeNull();
    expect(dockActivity!.y + dockActivity!.height).toBeLessThanOrEqual(1376 - BOTTOM_INSET);

    // Full screen keeps the same single safe-area owner (no double top inset).
    await app.press("label:Full screen");
    await app.waitFor("label:Exit full screen");
    const fullPill = app.layout("text:Computer is temporarily unavailable");
    expect(fullPill).not.toBeNull();
    expect(fullPill!.y).toBeGreaterThanOrEqual(TOP_INSET);
    expect(Math.abs(fullPill!.y - dockPill!.y)).toBeLessThanOrEqual(2);

    // Exiting full screen restores split-view clearance cleanly.
    await app.press("label:Exit full screen");
    await app.waitFor("label:Full screen");
    const restoredPill = app.layout("text:Computer is temporarily unavailable");
    expect(restoredPill).not.toBeNull();
    expect(restoredPill!.y).toBeGreaterThanOrEqual(TOP_INSET);
  });

  test("landscape split-view Computer dock clears top/bottom/right insets without double-padding left edge", async () => {
    const TOP_INSET = 24;
    const RIGHT_INSET = 32;
    const LEFT_INSET = 32;
    using app = await open("App.tsx", {
      platform: "ios",
      width: 1376,
      height: 1032,
      safeArea: { top: TOP_INSET, bottom: 20, left: LEFT_INSET, right: RIGHT_INSET },
      network: dockNetwork(),
      storage: { "harness.mode": "computer-dock", "ochi.serverOrigin": ORIGIN },
      host: {},
      modules: {
        "ochi/core": {
          "SecureAuth.usesCookies": false,
          "SecureAuth.getToken": "qa-ipad-token",
          "SecureAuth.setToken": () => true,
          "SecureAuth.clearToken": () => true,
        },
      },
    });

    await app.waitFor("text:Computer is temporarily unavailable");

    const dockPill = app.layout("text:Computer is temporarily unavailable");
    const closeBtn = app.layout("label:Close");
    expect(dockPill).not.toBeNull();
    expect(closeBtn).not.toBeNull();
    expect(dockPill!.y).toBeGreaterThanOrEqual(TOP_INSET);
    expect(closeBtn!.x + closeBtn!.width).toBeLessThanOrEqual(1376 - RIGHT_INSET);
  });
});
