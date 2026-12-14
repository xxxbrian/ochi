/**
 * The Web start at `/` reopens the account's last ordinary chat, through the production app.
 * Run with `nsh test app/tests/chat_restore.test.tsx`.
 */
import { describe, expect, open, test, type OpenOptions, type StubResponse } from "nsh/test";

const ORIGIN = "https://ochi.test";
/** Where `fakeEvents.ts` records the streams' connections: it must match that file's `SIGNALS`. */
const SIGNALS = "https://sse.ochi.test/signals";
const NOW = "2026-12-07T08:00:00Z";
const USER = "99999999-9999-4999-8999-999999999999";
const OTHER = "99999999-9999-4999-8999-999999999998";
const THREAD = "66666666-6666-4666-8666-666666666666";
const LATEST = "66666666-6666-4666-8666-666666666667";
const KEY = `ochi.selectedChat.v1.${ORIGIN}\n${USER}`;
const GET_THREAD = `/api/v1/threads/${THREAD}`;
const CREATED = "66666666-6666-4666-8666-666666666668";
const RUN = "77777777-7777-4777-8777-777777777777";
const CREATE = "/api/v1/threads";
const CREATED_RUNS = `/api/v1/threads/${CREATED}/runs`;
const MESSAGE = "label:Message";

const thread = (id: string, title: string, kind = "direct") => ({
  id, kind, assistant_id: "00000000-0000-4000-8000-000000000001", title, title_source: "automatic",
  effort: "", workspace_path: `/data/sessions/${id}`, computer_enabled: false, memory_enabled: true,
  created_at: NOW, updated_at: NOW, queued_count: 0,
});

async function launch(options: {
  storage?: Record<string, string>;
  stored?: () => StubResponse | Promise<StubResponse>;
  platform?: OpenOptions["platform"];
  signedOut?: boolean;
  messages?: unknown[];
  width?: number;
  stubs?: Exclude<NonNullable<OpenOptions["network"]>, "live">;
} = {}) {
  let signedIn = !options.signedOut;
  const list = (items: unknown[]) => ({ body: { items } });
  const prefs = { language: "en", dictation_mode: "auto", memory_enabled: true, computer_default: false };
  const get = (path: string) => `GET ${ORIGIN}${path}`;
  const user = { id: USER, username: "fixture", display_name: "Fixture", role: "admin", enabled: true, created_at: NOW };
  const network: Exclude<NonNullable<OpenOptions["network"]>, "live"> = {
    [`POST ${SIGNALS}`]: { status: 204 },
    [get("/api/v1/auth/me")]: () => signedIn
      ? { body: { user, preferences: prefs, main_assistant_id: "00000000-0000-4000-8000-000000000001" } }
      : { status: 401, body: { code: "unauthenticated", message: "Sign in required" } },
    [`POST ${ORIGIN}/api/v1/auth/login`]: () => {
      signedIn = true;
      return { body: { user } };
    },
    [get("/api/v1/models")]: list([]),
    [get("/api/v1/speech/capabilities")]: { body: { dictation: false, read_aloud: false } },
    [get("/api/v1/threads?kind=direct&limit=40")]: list([thread(LATEST, "Latest chat"), thread(THREAD, "Stored chat")]),
    [get("/api/v1/bots")]: list([]),
    [get("/api/v1/bot-groups")]: list([]),
    [get("/api/v1/projects")]: list([]),
    [get("/api/v1/routines")]: list([]),
    [get(GET_THREAD)]: options.stored ?? { body: thread(THREAD, "Stored chat") },
    [get(`${GET_THREAD}/messages?limit=200`)]: list(options.messages ?? []),
    [get(`${GET_THREAD}/queue`)]: list([]),
    ...options.stubs,
  };
  const app = await open("App.tsx", {
    platform: options.platform ?? "web", width: options.width ?? 1280, height: 800, network, host: {},
    storage: { "ochi.serverOrigin": ORIGIN, ...options.storage },
    modules: { "ochi/core": { "SecureAuth.usesCookies": true } },
  });
  // The server pushes each chat's head down its stream; these are the two the tests open.
  await app.host.send("sse-head", { thread_id: THREAD, head: {
    thread: thread(THREAD, "Stored chat"), latest_run: null, history_revision: "h1", queue_revision: "q0", bot_runs: [],
  } });
  await app.host.send("sse-head", { thread_id: CREATED, head: {
    thread: thread(CREATED, "Created chat"), latest_run: null, history_revision: "h1", queue_revision: "q0", bot_runs: [],
  } });
  await app.waitFor(options.signedOut ? "Sign in" : "text:Stored chat");
  return app;
}

type App = Awaited<ReturnType<typeof launch>>;
const asked = (app: App, path: string) => app.requests().some((r) => r.method === "GET" && r.url === `${ORIGIN}${path}`);

/** What `fakeEvents.ts` recorded of the streams' connections. */
const streams = (app: App) => app.requests()
  .filter((r) => r.url === SIGNALS)
  .map((r) => JSON.parse(r.body ?? "{}") as { event: string; kind: string; id: string });
/** The chat's own event stream was opened: the app follows it, as it follows a chat's head. */
const opened = (app: App, id = THREAD) =>
  streams(app).some((s) => s.event === "open" && s.kind === "thread" && s.id === id);

const settle = () => new Promise((resolve) => setTimeout(resolve, 500));

/**
 * Signs in with the confirmation held, presses `destination` meanwhile, then answers. `open` and a
 * step resolve only once no request is pending, so neither press is awaited before the answer.
 */
async function leaveDuringStart(destination: string) {
  let answer: (response: StubResponse) => void = () => {};
  const response = new Promise<StubResponse>((resolve) => (answer = resolve));
  const app = await launch({ storage: { [KEY]: THREAD }, stored: () => response, signedOut: true });
  await app.type("label:Username", "fixture");
  await app.type("label:Password", "secret");
  const signingIn = app.press("Sign in");
  await settle();
  expect(asked(app, GET_THREAD)).toBe(true);
  const leaving = app.press(destination);
  await settle();
  answer({ body: thread(THREAD, "Stored chat") });
  await Promise.all([signingIn, leaving]);
  // A restore that wrongly won would load the chat just after the steps resolve.
  await app.wait(500);
  return app;
}

/** A response the test answers when it chooses. */
function held() {
  let answer: (response: StubResponse) => void = () => {};
  const response = new Promise<StubResponse>((resolve) => (answer = resolve));
  return { answer, response };
}

const createdThread = { status: 201, body: thread(CREATED, "Created chat") };
const acceptedRun = (() => {
  const run = {
    run_id: RUN, thread_id: CREATED, phase: { phase: "running" }, seq: 1, origin: { origin: "human" },
    background: false, holds_thread: true, items: [], usage: {}, computer_granted: false,
    created_at: NOW, updated_at: NOW,
  };
  return { status: 202, body: { run, runs: [run] } };
})();
const unavailable = { status: 500, body: { code: "internal", message: "Unavailable" } };

/**
 * Signs in at `/` with the confirmation held, then sends the first message of a new chat. `confirm`
 * answers the restore; `create` and `run` answer the send's two writes in the order they are made.
 */
async function sendDuringStart() {
  const confirm = held();
  const create = held();
  const runs = [held(), held()];
  let posted = 0;
  const app = await launch({
    storage: { [KEY]: THREAD }, stored: () => confirm.response, signedOut: true,
    stubs: {
      [`POST ${ORIGIN}${CREATE}`]: () => create.response,
      [`POST ${ORIGIN}${CREATED_RUNS}`]: () => runs[posted++]!.response,
      [`GET ${ORIGIN}/api/v1/threads/${CREATED}/messages?limit=200`]: { body: { items: [] } },
      [`GET ${ORIGIN}/api/v1/threads/${CREATED}/queue`]: { body: { items: [] } },
    },
  });
  await app.type("label:Username", "fixture");
  await app.type("label:Password", "secret");
  const steps = [app.press("Sign in")];
  await settle();
  expect(asked(app, GET_THREAD)).toBe(true);
  steps.push(app.type(MESSAGE, "First message"));
  await settle();
  steps.push(app.press("label:Send"));
  await settle();
  expect(posts(app, CREATE)).toHaveLength(1);
  const answer = async (to: ReturnType<typeof held>, response: StubResponse) => {
    to.answer(response);
    await settle();
  };
  return {
    app,
    confirm: () => answer(confirm, { body: thread(THREAD, "Stored chat") }),
    create: (response: StubResponse = createdThread) => answer(create, response),
    run: (response: StubResponse = acceptedRun, attempt = 0) => answer(runs[attempt]!, response),
    finish: () => Promise.all(steps),
  };
}

const posts = (app: App, path: string) =>
  app.requests().filter((r) => r.method === "POST" && r.url === `${ORIGIN}${path}`);

/** The send made one chat and one run, and the page is that chat rather than the restored one. */
async function expectSentToCreated(app: App) {
  await app.waitUntil(() => app.storage()[KEY] === CREATED);
  expect(posts(app, CREATE)).toHaveLength(1);
  expect(posts(app, CREATED_RUNS)).toHaveLength(1);
  expect(JSON.parse(posts(app, CREATED_RUNS)[0]!.body ?? "{}").message).toBe("First message");
  expect(opened(app)).toBe(false);
  expect(opened(app, CREATED)).toBe(true);
}

describe("restore the last chat at /", () => {
  test("reopens the account's stored chat after the server confirms it", async () => {
    const app = await launch({ storage: { [KEY]: THREAD } });
    await app.waitUntil(() => opened(app));
    expect(asked(app, GET_THREAD)).toBe(true);
    expect(app.storage()[KEY]).toBe(THREAD);
  });

  test("never selects a chat when this account and origin stored none", async () => {
    const app = await launch({ storage: {
      [`ochi.selectedChat.v1.${ORIGIN}\n${OTHER}`]: THREAD,
      [`ochi.selectedChat.v1.https://elsewhere.test\n${USER}`]: THREAD,
    } });
    await app.wait(200);
    expect(asked(app, GET_THREAD)).toBe(false);
    expect(opened(app, LATEST)).toBe(false);
    expect(app.storage()[KEY]).toBeUndefined();
  });

  for (const [name, response] of [
    ["deleted or foreign", { status: 404, body: { code: "not_found", message: "Not found" } }],
    ["Bot", { body: thread(THREAD, "Stored chat", "bot_direct") }],
  ] as const) {
    test(`stays home and drops a stored ${name} thread`, async () => {
      const app = await launch({ storage: { [KEY]: THREAD }, stored: () => response });
      await app.waitUntil(() => app.storage()[KEY] === undefined);
      expect(opened(app)).toBe(false);
    });
  }

  test("keeps the selection when the confirmation fails for another reason", async () => {
    const app = await launch({
      storage: { [KEY]: THREAD },
      stored: () => ({ status: 500, body: { code: "internal", message: "Unavailable" } }),
    });
    await app.waitUntil(() => asked(app, GET_THREAD));
    await app.wait(200);
    expect(opened(app)).toBe(false);
    expect(app.storage()[KEY]).toBe(THREAD);
  });

  test("New chat during a slow start wins and clears the selection", async () => {
    const app = await leaveDuringStart("text:New conversation >> nth=0");
    expect(opened(app)).toBe(false);
    expect(app.storage()[KEY]).toBeUndefined();
  });

  test("another destination during a slow start wins and keeps the selection", async () => {
    const app = await leaveDuringStart("text:Projects >> nth=0");
    expect(opened(app)).toBe(false);
    expect(app.storage()[KEY]).toBe(THREAD);
  });

  test("a send still creating its chat when the confirmation arrives keeps it", async () => {
    const start = await sendDuringStart();
    await start.confirm();
    await start.create();
    await start.run();
    await start.finish();
    await expectSentToCreated(start.app);
  });

  test("a send still posting its first run when the confirmation arrives keeps its chat", async () => {
    const start = await sendDuringStart();
    await start.create();
    expect(posts(start.app, CREATED_RUNS)).toHaveLength(1);
    await start.confirm();
    await start.run();
    await start.finish();
    await expectSentToCreated(start.app);
  });

  test("a failed chat creation stays home with the draft", async () => {
    const start = await sendDuringStart();
    await start.confirm();
    await start.create(unavailable);
    await start.finish();
    await start.app.waitUntil(() => start.app.value(MESSAGE) === "First message");
    expect(opened(start.app)).toBe(false);
    expect(posts(start.app, CREATE)).toHaveLength(1);
    expect(posts(start.app, CREATED_RUNS)).toHaveLength(0);
  });

  test("a failed first run keeps the draft, and the retry reuses the created chat", async () => {
    const start = await sendDuringStart();
    await start.create();
    await start.confirm();
    await start.run(unavailable);
    await start.finish();
    await start.app.waitUntil(() => start.app.value(MESSAGE) === "First message");
    expect(opened(start.app)).toBe(false);
    const retry = start.app.press("label:Send");
    await settle();
    await start.run(acceptedRun, 1);
    await retry;
    await start.app.waitUntil(() => start.app.storage()[KEY] === CREATED);
    expect(posts(start.app, CREATE)).toHaveLength(1);
    expect(posts(start.app, CREATED_RUNS)).toHaveLength(2);
    expect(opened(start.app)).toBe(false);
  });

  test("typing without sending still lets the restore win", async () => {
    const confirm = held();
    const app = await launch({ storage: { [KEY]: THREAD }, stored: () => confirm.response, signedOut: true });
    await app.type("label:Username", "fixture");
    await app.type("label:Password", "secret");
    const signingIn = app.press("Sign in");
    await settle();
    const typing = app.type(MESSAGE, "Not sent");
    await settle();
    confirm.answer({ body: thread(THREAD, "Stored chat") });
    await Promise.all([signingIn, typing]);
    await app.waitUntil(() => opened(app));
    expect(posts(app, CREATE)).toHaveLength(0);
  });

  test("opening a chat stores it and New chat clears it", async () => {
    const app = await launch();
    await app.press("text:Stored chat >> nth=0");
    await app.waitUntil(() => app.storage()[KEY] === THREAD);
    await app.press("text:New conversation >> nth=0");
    await app.waitUntil(() => app.storage()[KEY] === undefined);
  });

  test("the compact header's New chat clears it too", async () => {
    // The header shows its New chat action once the chat has a message.
    const app = await launch({ width: 390, storage: { [KEY]: THREAD }, messages: [{
      id: "d0000000-0000-4000-8000-000000000001", thread_id: THREAD, role: "user", content: "Earlier question",
      step_count: 0, has_reasoning: false, has_process: false, created_at: NOW,
    }] });
    await app.waitFor("text:Earlier question");
    await app.press("label:New chat >> nth=0");
    await app.waitUntil(() => app.storage()[KEY] === undefined);
  });

  test("native clients neither restore nor store", async () => {
    const app = await launch({ platform: "ios", storage: { [KEY]: THREAD } });
    await app.wait(200);
    expect(asked(app, GET_THREAD)).toBe(false);
  });
});
