import { describe, expect, open, test, type OpenOptions, type StubRequest, type StubResponse } from "nsh/test";

const ORIGIN = "http://localhost:8080";
const SEARCH_INPUT = "label:Search conversations or run a command";
const USER_A = "99999999-9999-4999-8999-999999999991";
const USER_B = "99999999-9999-4999-8999-999999999992";
const MAIN = "00000000-0000-4000-8000-000000000001";
const THREAD_RELEASE = "11111111-1111-4111-8111-111111111111";
const THREAD_NOTES = "22222222-2222-4222-8222-222222222222";
const NOW = "2026-12-09T12:00:00Z";

function ok(body: unknown) {
  return {
    status: 200,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  };
}

function searchNetwork(
  searchHandler: (request: StubRequest) => StubResponse,
  currentUser: () => string = () => USER_A,
): Exclude<NonNullable<OpenOptions["network"]>, "live"> {
  return {
    [`GET ${ORIGIN}/api/v1/auth/me`]: () => ok({
      user: { id: currentUser(), username: "qa-iphone", display_name: "QA iPhone", role: "user", enabled: true },
      preferences: { language: "en", memory_enabled: true, computer_default: false, dictation_mode: "auto" },
      main_assistant_id: MAIN,
    }),
    [`GET ${ORIGIN}/api/v1/threads?kind=direct&limit=25*`]: (request: StubRequest) => searchHandler(request),
  };
}

async function openHarness(network: Exclude<NonNullable<OpenOptions["network"]>, "live">) {
  const app = await open("App.tsx", {
    platform: "ios",
    width: 402,
    height: 874,
    safeArea: { top: 59, bottom: 34, left: 0, right: 0 },
    network,
    storage: { "harness.mode": "search", "ochi.serverOrigin": ORIGIN },
    host: {},
    modules: {
      "ochi/core": {
        "SecureAuth.usesCookies": false,
        "SecureAuth.getToken": "qa-iphone-token",
        "SecureAuth.setToken": () => true,
        "SecureAuth.clearToken": () => true,
      },
    },
  });
  await app.waitFor("label:Open search");
  return app;
}

describe("S07 native session body search", () => {
  test("matches body-only query via /api/v1/threads, displays snippet, preserves native commands, and opens matched thread", async () => {
    const searchQueries: string[] = [];
    using app = await openHarness(
      searchNetwork((request) => {
        const q = new URL(request.url).searchParams.get("q") ?? "";
        searchQueries.push(q);
        if (q.toLowerCase() === "indigo") {
          return ok({
            items: [
              {
                id: THREAD_RELEASE,
                kind: "direct",
                title: "Release Readiness Review",
                created_at: NOW,
                updated_at: NOW,
                excerpt: "## Turn Three Verification\n**Indigo checkpoint.** All checks green.",
              },
            ],
            next_cursor: null,
          });
        }
        return ok({ items: [], next_cursor: null });
      }),
    );

    await app.press("label:Open search");
    await app.waitFor("text:Settings");

    // Native commands remain searchable.
    await app.type(SEARCH_INPUT, "Settings");
    await app.waitFor("text:Settings");

    // Body-only query ("Indigo") hits /api/v1/threads?kind=direct&limit=25&q=Indigo and shows thread + normalized snippet.
    await app.clear(SEARCH_INPUT);
    await app.type(SEARCH_INPUT, "Indigo");
    await app.waitUntil(() => searchQueries.includes("Indigo"));
    await app.waitFor("text:Release Readiness Review");
    await app.waitFor("text:## Turn Three Verification **Indigo checkpoint.** All checks green.");

    // Selecting the matched thread navigates to that thread and closes the modal.
    await app.press("text:Release Readiness Review");
    await app.waitFor(`text:action:route:{"page":"chat","threadId":"${THREAD_RELEASE}"}`);
    await app.waitFor("text:open:false");
  });

  test("falls back to local thread titles on remote error and guards stale query, dismissal, and account changes", async () => {
    let failRemote = false;
    let activeUser = USER_A;
    using app = await openHarness(
      searchNetwork((request) => {
        const q = new URL(request.url).searchParams.get("q") ?? "";
        if (failRemote) {
          return { status: 503, body: JSON.stringify({ message: "unavailable" }) };
        }
        if (q === "Stale") {
          return {
            status: 200,
            delay: 350,
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              items: [
                {
                  id: "33333333-3333-4333-8333-333333333333",
                  kind: "direct",
                  title: "Stale Thread That Must Not Appear",
                  created_at: NOW,
                  updated_at: NOW,
                  excerpt: "Stale excerpt",
                },
              ],
              next_cursor: null,
            }),
          };
        }
        if (q === "Indigo") {
          return ok({
            items: [
              {
                id: THREAD_RELEASE,
                kind: "direct",
                title: "Release Readiness Review",
                created_at: NOW,
                updated_at: NOW,
                excerpt: "Indigo checkpoint.",
              },
            ],
            next_cursor: null,
          });
        }
        return ok({ items: [], next_cursor: null });
      }, () => activeUser),
    );

    await app.press("label:Open search");
    await app.waitFor("text:Release Readiness Review");

    // Stale query guard: slow "Stale" response must not override newer "Indigo" query.
    await app.type(SEARCH_INPUT, "Stale");
    await app.waitUntil(() => app.requests().some((req) => req.url.includes("q=Stale")));
    await app.clear(SEARCH_INPUT);
    await app.type(SEARCH_INPUT, "Indigo");
    await app.waitFor("text:Indigo checkpoint.");
    expect(app.shows("text:Stale Thread That Must Not Appear")).toBe(false);

    // Title fallback on remote search failure.
    failRemote = true;
    await app.clear(SEARCH_INPUT);
    await app.type(SEARCH_INPUT, "Renderer");
    await app.waitUntil(() => app.requests().some((req) => req.url.includes("q=Renderer")));
    await app.waitFor("text:Renderer Field Notes");
    expect(app.shows("text:Indigo checkpoint.")).toBe(false);

    // Account switch resets stale remote results and re-queries cleanly under the new account.
    failRemote = false;
    await app.clear(SEARCH_INPUT);
    await app.type(SEARCH_INPUT, "Stale");
    await app.waitUntil(() => app.requests().filter((req) => req.url.includes("q=Stale")).length === 2);
    activeUser = USER_B;
    await app.keyboard.press("f8");
    await app.waitFor(`text:user:${USER_B}`);
    expect(app.shows("text:Stale Thread That Must Not Appear")).toBe(false);

    // Dismissal clears query and ignores late responses.
    await app.keyboard.press("f9");
    await app.waitFor("text:open:false");
    await app.press("label:Open search");
    await app.waitFor("text:open:true");
    await app.waitFor("text:Renderer Field Notes");
    expect(app.shows("text:Stale Thread That Must Not Appear")).toBe(false);
  });
});
