/**
 * One auth path for HTTP: a 401 ends only the session that sent the request, and a third-party
 * response never carries or clears this account.
 */
import { expect, open, test } from "nsh/test";

const ORIGIN = "https://ochi.test";

function webSession(mode: string) {
  return {
    platform: "web" as const,
    width: 900,
    height: 700,
    reducedMotion: true,
    storage: { "ochi.serverOrigin": ORIGIN },
    host: { params: { mode } },
    modules: {
      "ochi/core": {
        "SecureAuth.usesCookies": () => true,
        "SecureAuth.getToken": () => null,
      },
    },
  };
}

test("T1: a same-origin 401 ends the sending session once", async () => {
  const app = await open("./App.tsx", {
    ...webSession("same-origin"),
    network: {
      [`GET ${ORIGIN}/api/v1/private`]: {
        status: 401,
        body: { code: "unauthenticated", message: "Sign in required" },
      },
    },
  });
  await app.waitFor("result=401 Sign in required");
  expect(app.shows("text:unauthorized=1")).toBe(true);
});

test("T2: a 401 that arrives after the account changed does not sign out the new session", async () => {
  const app = await open("./App.tsx", {
    ...webSession("late"),
    network: {
      [`GET ${ORIGIN}/api/v1/private`]: {
        status: 401,
        body: { code: "unauthenticated", message: "Sign in required" },
        delay: 300,
      },
    },
  });
  await app.waitFor("result=failed");
  expect(app.shows("text:unauthorized=0")).toBe(true);
});

test("T3: a third-party 401 is an error, not this account's sign-out", async () => {
  const app = await open("./App.tsx", {
    ...webSession("third-party"),
    network: {
      "GET https://cdn.other.test/private": {
        status: 401,
        body: { code: "unauthenticated", message: "Third party denied" },
      },
    },
  });
  await app.waitFor("result=401 Third party denied");
  expect(app.shows("text:unauthorized=0")).toBe(true);
  const request = app.requests().find((entry) => entry.url.includes("cdn.other.test"));
  expect(request?.headers.authorization).toBeUndefined();
});

test("T4: authedFetch returns a streamed response with its Accept header", async () => {
  const app = await open("./App.tsx", {
    ...webSession("stream"),
    network: {
      [`GET ${ORIGIN}/api/v1/runs/one/events`]: {
        headers: { "content-type": "text/event-stream" },
        body: "data: {\"type\":\"snapshot\"}\n\n",
      },
    },
  });
  await app.waitFor('result=200 data: {"type":"snapshot"}');
  const request = app.requests().find((entry) => entry.url.endsWith("/runs/one/events"));
  expect(request?.headers.accept).toBe("text/event-stream");
});
