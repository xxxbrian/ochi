import { expect, open, test, type OpenOptions, type StubRequest } from "nsh/test";
import type { ModelDto } from "../pages/SessionChatTypes";

const ORIGIN = "https://ochi.test";
/** Where `fakeEvents.ts` records the streams' connections: it must match that file's `SIGNALS`. */
const SIGNALS = "https://sse.ochi.test/signals";
const NOW = "2026-12-07T08:00:00Z";
const USER = "99999999-9999-4999-8999-999999999999";
const MAIN = "00000000-0000-4000-8000-000000000001";
const THREAD = "66666666-6666-4666-8666-666666666666";
const RUN = "77777777-7777-4777-8777-777777777777";
const QUEUED = "77777777-7777-4777-8777-777777777778";
const REPLACEMENT = "77777777-7777-4777-8777-777777777779";
const ARTIFACT = "33333333-3333-4333-8333-333333333333";
const RUNS = `/api/v1/threads/${THREAD}/runs`;
const QUEUE = `/api/v1/threads/${THREAD}/queue`;
const STOP = `/api/v1/runs/${RUN}/cancel`;
const INSTRUCTIONS = `/api/v1/runs/${RUN}/instructions`;
const MESSAGE = "label:Message";
const STOP_AND_SEND = "label:Stop and send now";
const STOP_TASK = "label:Stop current task";

const model: ModelDto = {
  id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1",
  provider_id: "88888888-8888-4888-8888-888888888888",
  provider_name: "Budget provider",
  name: "Budget model",
  remote_model: "budget-model",
  kind: "chat",
  enabled: true,
  available: true,
  is_default: true,
  sort_order: 0,
  context_window: 128_000,
  max_output_tokens: 8192,
  supports_tools: true,
  supports_vision: false,
  supports_image_generation: false,
  reasoning_kind: "none",
  default_effort: "",
};

const snapshot = (run_id: string, status: "queued" | "running" | "cancelling", seq = 1) => ({
  run_id,
  thread_id: THREAD,
  phase: status === "cancelling" ? { phase: status, actor: "user" } : { phase: status },
  seq,
  origin: { origin: "human" },
  background: false,
  holds_thread: true,
  items: [],
  usage: {},
  computer_granted: false,
  created_at: NOW,
  updated_at: NOW,
});

function fixture({ models = [model], running = false, mod = false, newChat = false, computerDefault = false }: {
  models?: ModelDto[];
  running?: boolean;
  mod?: boolean;
  newChat?: boolean;
  computerDefault?: boolean;
} = {}) {
  const state = {
    hasThread: !newChat,
    run: running ? snapshot(RUN, "running") : null,
    queue: [] as { run_id: string; thread_id: string; message: string; created_at: string }[],
    queueVersion: 0,
    postErrorStatus: 0,
    editError: false,
    stopError: false,
  };
  const thread = {
    id: THREAD, kind: "direct", assistant_id: MAIN, title: "Composer check", title_source: "automatic",
    model_id: models[0].id, effort: "", workspace_path: `/data/sessions/${THREAD}`,
    computer_enabled: false, memory_enabled: true, created_at: NOW, updated_at: NOW, queued_count: 0,
  };
  const prefs = { language: "en", dictation_mode: "auto", memory_enabled: true, computer_default: computerDefault };
  const list = (items: unknown[]) => ({ body: { items } });
  const requestBody = (request: StubRequest) => JSON.parse(request.body ?? "{}");
  const network: Exclude<NonNullable<OpenOptions["network"]>, "live"> = {
    [`POST ${SIGNALS}`]: { status: 204 },
    [`GET ${ORIGIN}/api/v1/auth/me`]: { body: {
      user: { id: USER, username: "fixture", display_name: "Fixture", role: "admin", enabled: true, created_at: NOW },
      preferences: prefs, main_assistant_id: MAIN,
    } },
    [`PATCH ${ORIGIN}/api/v1/preferences`]: (request) => ({ body: { ...prefs, ...requestBody(request) } }),
    [`GET ${ORIGIN}/api/v1/models`]: list(models),
    [`GET ${ORIGIN}/api/v1/speech/capabilities`]: { body: { dictation: false, read_aloud: false } },
    [`GET ${ORIGIN}/api/v1/threads?kind=direct&limit=40`]: () => list(state.hasThread ? [thread] : []),
    [`GET ${ORIGIN}/api/v1/bots`]: list([]),
    [`GET ${ORIGIN}/api/v1/bot-groups`]: list([]),
    [`GET ${ORIGIN}/api/v1/projects`]: list([]),
    [`GET ${ORIGIN}/api/v1/routines`]: list([]),
    [`POST ${ORIGIN}/api/v1/threads`]: () => {
      state.hasThread = true;
      return { status: 201, body: thread };
    },
    [`GET ${ORIGIN}/api/v1/threads/${THREAD}/messages?limit=200`]: list([]),
    [`GET ${ORIGIN}${QUEUE}`]: () => list(state.queue),
    [`GET ${ORIGIN}/api/v1/runs/${RUN}`]: () => ({ body: state.run }),
    [`POST ${ORIGIN}${STOP}`]: () => {
      if (state.stopError) return { status: 409, body: { code: "bad_request", message: "Stop temporarily unavailable" } };
      state.run = snapshot(RUN, "cancelling", 2);
      return { body: state.run };
    },
    [`POST ${ORIGIN}${RUNS}`]: (request) => {
      if (state.postErrorStatus) {
        return {
          status: state.postErrorStatus,
          body: { code: "bad_request", message: "Turn temporarily unavailable" },
        };
      }
      const body = requestBody(request);
      const run = snapshot(body.stop_current ? REPLACEMENT : QUEUED, "queued");
      if (body.stop_current) state.run = snapshot(RUN, "cancelling", 2);
      state.queue.push({ run_id: run.run_id, thread_id: THREAD, message: body.message, created_at: NOW });
      state.queueVersion += 1;
      return { status: 202, body: { run, runs: [run] } };
    },
    [`PATCH ${ORIGIN}${QUEUE}/${QUEUED}`]: (request) => {
      if (state.editError) return { status: 409, body: { code: "queued_input_started", message: "Queue edit temporarily unavailable" } };
      const item = state.queue.find((turn) => turn.run_id === QUEUED)!;
      item.message = requestBody(request).message;
      state.queueVersion += 1;
      return { body: item };
    },
    [`DELETE ${ORIGIN}${QUEUE}/${QUEUED}`]: () => {
      state.queue = state.queue.filter((turn) => turn.run_id !== QUEUED);
      state.queueVersion += 1;
      return { status: 204 };
    },
    [`PATCH ${ORIGIN}/api/v1/threads/${THREAD}`]: (request) => {
      Object.assign(thread, requestBody(request));
      return { body: thread };
    },
    [`POST ${ORIGIN}/api/v1/files`]: { body: {
      id: ARTIFACT, name: "notes.txt", mime_type: "text/plain", kind: "text", type_label: "TXT",
      size: 4, size_bytes: 4, size_label: "4 B", url: `/api/v1/artifacts/${ARTIFACT}/content`,
      opens_in_dock: true, path: "/data/uploads/notes.txt", created_at: NOW, version: 1,
    } },
  };

  /** The head the server pushes: its first frame on the thread's stream, and again after each change. */
  const head = () => ({
    thread,
    latest_run: state.run && { run_id: state.run.run_id, seq: state.run.seq, status: state.run.phase.phase, updated_at: NOW },
    history_revision: "h1",
    queue_revision: `q${state.queueVersion}`,
    bot_runs: [],
  });
  /** Pushes the chat's current head: the server's answer to a change the page must follow. */
  const serve = (target: { host: { send(name: string, data?: unknown): Promise<void> } }) =>
    target.host.send("sse-head", { thread_id: THREAD, head: head() });

  const launch = async (
    platform: OpenOptions["platform"] = "web",
    width = 1280,
    extra: Pick<OpenOptions, "height" | "safeArea"> = {},
  ) => {
    const app = await open("App.tsx", {
      platform, width, height: 800, network, host: {}, ...extra,
      storage: { "ochi.serverOrigin": ORIGIN, ...(mod ? { "assistant.sendkey.v1": "mod" } : {}) },
      modules: { "ochi/core": { "SecureAuth.usesCookies": true } },
    });
    // The server pushes the head down the chat's stream, so it waits for the chat to follow it,
    // and the run's snapshot as what that stream carries first.
    await serve(app);
    if (running) await app.host.send("sse-run-state", { run_id: RUN, snapshot: state.run! });
    if (!newChat) {
      if (width < 720) await app.press("label:Open sidebar");
      await app.press("text:Composer check >> nth=0");
    }
    await app.waitFor(running ? STOP_TASK : MESSAGE);
    return app;
  };
  return { state, launch, serve };
}

type App = Awaited<ReturnType<ReturnType<typeof fixture>["launch"]>>;
const requests = (app: App, method: string, path: string) => app.requests()
  .filter((request) => request.method === method && request.url === `${ORIGIN}${path}`);
const bodies = (app: App, method: string, path: string) => requests(app, method, path)
  .map((request) => JSON.parse(request.body ?? "{}"));

test("composer Web Enter queues a turn, which can be edited, retried and cancelled by run ID", async () => {
  const server = fixture({ running: true });
  const app = await server.launch();
  expect(app.shows(STOP_AND_SEND)).toBe(false);
  await app.type(MESSAGE, "Queue this");
  await app.waitFor(STOP_AND_SEND);
  await app.submit(MESSAGE);
  // The queue changed: the server pushes the chat's new head, and the page reads the queue.
  await server.serve(app);
  await app.waitFor("text:Queue this");
  expect(bodies(app, "POST", RUNS)[0]).toMatchObject({ message: "Queue this", stop_current: false });
  expect(requests(app, "POST", INSTRUCTIONS)).toHaveLength(0);
  expect(app.shows(STOP_TASK)).toBe(true);
  // The live run keeps its one stream: the queued turn changed nothing about it.
  const runOpens = () => app.requests()
    .filter((request) => request.url === SIGNALS)
    .map((request) => JSON.parse(request.body ?? "{}") as { event: string; kind: string; id: string })
    .filter((s) => s.event === "open" && s.kind === "run" && s.id === RUN);
  expect(runOpens()).toHaveLength(1);

  await app.press("label:Edit queued message");
  await app.clear("label:Queued message content");
  await app.type("label:Queued message content", "Edited in queue");
  server.state.editError = true;
  await app.press("label:Save");
  await app.waitFor("Queue edit temporarily unavailable");
  expect(app.value("label:Queued message content")).toBe("Edited in queue");
  server.state.editError = false;
  await app.press("label:Save");
  await server.serve(app);
  await app.waitFor("text:Edited in queue");
  expect(bodies(app, "PATCH", `${QUEUE}/${QUEUED}`)).toEqual([
    { message: "Edited in queue" }, { message: "Edited in queue" },
  ]);
  await app.press("label:Cancel queued message");
  await server.serve(app);
  await app.waitUntil(() => !app.shows("label:Cancel queued message"));
  expect(requests(app, "DELETE", `${QUEUE}/${QUEUED}`)).toHaveLength(1);
  expect(requests(app, "POST", STOP)).toHaveLength(0);
});

test("composer explicit Web stop-and-send retries the same draft and attachment in one request", async () => {
  const server = fixture({ running: true });
  const app = await server.launch();
  app.onPick(() => [{ name: "notes.txt", type: "text/plain", data: new Uint8Array([110, 111, 116, 101]) }]);
  await app.press("label:Add files");
  await app.press("text:Upload file");
  await app.waitFor(STOP_AND_SEND);
  await app.type(MESSAGE, "Replace the current turn");

  server.state.stopError = true;
  await app.press(STOP_TASK);
  await app.waitFor("Stop temporarily unavailable");
  expect(app.value(MESSAGE)).toBe("Replace the current turn");
  expect(app.enabled(STOP_TASK)).toBe(true);
  // The feedback banner sits over the composer row until it closes by itself.
  await app.waitFor("Stop temporarily unavailable", { state: "gone" });

  server.state.postErrorStatus = 400;
  await app.press(STOP_AND_SEND);
  await app.waitFor("Turn temporarily unavailable");
  expect(app.value(MESSAGE)).toBe("Replace the current turn");
  expect(app.texts()).toContain("notes.txt");
  expect(requests(app, "POST", STOP)).toHaveLength(1);
  const expected = { message: "Replace the current turn", stop_current: true, attachment_ids: [ARTIFACT] };
  expect(bodies(app, "POST", RUNS)[0]).toMatchObject(expected);

  server.state.postErrorStatus = 0;
  // The failed send reports twice, in the composer's banner and a toast over it; the toast closes.
  await app.waitUntil(() => app.texts().filter((text) => text === "Turn temporarily unavailable").length <= 1);
  await app.press(STOP_AND_SEND);
  await app.waitUntil(() => app.value(MESSAGE) === "" && !app.texts().includes("notes.txt"));
  expect(bodies(app, "POST", RUNS)[1]).toMatchObject(expected);
  expect(requests(app, "POST", STOP)).toHaveLength(1);
  expect(app.texts()).not.toContain("notes.txt");
  expect(app.enabled(STOP_TASK)).toBe(false);
  await app.host.send("sse-run", { run_id: RUN, seq: server.state.run!.seq, frame: { type: "run_snapshot", snapshot: server.state.run } });
  expect(app.shows(STOP_AND_SEND)).toBe(false);
});

test("composer Web sends the selected model's bounded budget and then its replacement's toggle", async () => {
  const budget = { ...model, reasoning_kind: "budget", reasoning_budget_default: 2048, reasoning_budget_min: 1024, reasoning_budget_max: 4096 };
  const toggle = { ...model, id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2", provider_name: "Toggle provider", name: "Toggle model", reasoning_kind: "toggle", default_effort: "on", efforts: ["on", "off"], is_default: false };
  const { launch } = fixture({ models: [budget, toggle], mod: true });
  const app = await launch();
  await app.type(MESSAGE, "With a budget");
  await app.press("label:Thinking budget");
  await app.clear("label:Thinking budget >> nth=1");
  await app.type("label:Thinking budget >> nth=1", "7000");
  await app.submit("label:Thinking budget >> nth=1");
  await app.press("label:Thinking budget >> nth=0");
  expect(app.value(MESSAGE)).toBe("With a budget");
  await app.type(MESSAGE, "!");
  await app.keyboard.press("mod+enter");
  await app.waitUntil(() => bodies(app, "POST", RUNS).length === 1);
  const [first] = bodies(app, "POST", RUNS);
  expect(first).toMatchObject({ message: "With a budget!", model_id: budget.id, budget_tokens: 4096 });
  expect(first.reasoning_enabled).toBeUndefined();
  expect(first.effort).toBeUndefined();

  await app.type(MESSAGE, "With thinking off");
  await app.press("label:Choose model");
  await app.type("label:Search models", "Toggle provider");
  expect(app.shows("text:Budget provider")).toBe(false);
  await app.press("text:Toggle model");
  await app.press("label:Thinking");
  expect(app.value(MESSAGE)).toBe("With thinking off");
  await app.press("label:Send");
  await app.waitUntil(() => bodies(app, "POST", RUNS).length === 2);
  const [, second] = bodies(app, "POST", RUNS);
  expect(second).toMatchObject({ model_id: toggle.id, reasoning_enabled: false });
  expect(second.budget_tokens).toBeUndefined();
  expect(second.effort).toBeUndefined();
});

test("composer shows an attachment-only send failure and retries without uploading again", async () => {
  const server = fixture();
  const app = await server.launch();
  app.onPick(() => [{ name: "notes.txt", type: "text/plain", data: new Uint8Array([110, 111, 116, 101]) }]);
  await app.press("label:Add files");
  await app.press("text:Upload file");
  await app.waitUntil(() => app.enabled("label:Send"));

  server.state.postErrorStatus = 502;
  await app.press("label:Send");
  await app.waitFor("Turn temporarily unavailable");
  expect(app.value(MESSAGE)).toBe("");
  expect(app.texts()).toContain("notes.txt");
  const expected = { message: "", stop_current: false, attachment_ids: [ARTIFACT] };
  expect(bodies(app, "POST", RUNS)[0]).toMatchObject(expected);

  server.state.postErrorStatus = 0;
  await app.press("label:Send");
  await app.waitUntil(() => bodies(app, "POST", RUNS).length === 2);
  expect(bodies(app, "POST", RUNS)[1]).toMatchObject(expected);
  expect(requests(app, "POST", "/api/v1/files")).toHaveLength(1);
});

test("composer retries a rejected first turn in the already-created thread", async () => {
  const server = fixture({ newChat: true });
  const app = await server.launch();
  await app.type(MESSAGE, "First turn");
  server.state.postErrorStatus = 400;
  await app.press("label:Send");
  await app.waitFor("Turn temporarily unavailable");
  expect(app.value(MESSAGE)).toBe("First turn");
  server.state.postErrorStatus = 0;
  await app.press("label:Send");
  await app.waitUntil(() => bodies(app, "POST", RUNS).length === 2);
  expect(bodies(app, "POST", RUNS).map(({ message }) => message)).toEqual(["First turn", "First turn"]);
  expect(requests(app, "POST", "/api/v1/threads")).toHaveLength(1);
});

test("composer iOS Return inserts a newline and standalone Stop keeps the draft", async () => {
  const { launch } = fixture({ running: true });
  const app = await launch("ios", 390);
  await app.type(MESSAGE, "Native draft");
  expect(app.shows(STOP_AND_SEND)).toBe(false);
  await app.submit(MESSAGE);
  expect(app.value(MESSAGE)).toBe("Native draft\n");
  expect(requests(app, "POST", RUNS)).toHaveLength(0);
  expect(requests(app, "POST", INSTRUCTIONS)).toHaveLength(0);
  await app.press(STOP_TASK);
  await app.waitUntil(() => app.shows(STOP_TASK) && !app.enabled(STOP_TASK));
  expect(requests(app, "POST", STOP)).toHaveLength(1);
  expect(app.value(MESSAGE)).toBe("Native draft\n");
});

test("composer Android toolbar keeps Send inside a 448dp window and the input row visible", async () => {
  const wide: ModelDto = {
    ...model, name: "A deliberately long model display name", reasoning_kind: "effort",
    efforts: ["low", "medium", "high", "xhigh"], default_effort: "medium",
  };
  const { launch } = fixture({ newChat: true, models: [wide] });
  const app = await launch("android", 448, { height: 900, safeArea: { bottom: 24 } });
  await app.type(MESSAGE, "Native draft");
  const send = app.layout("label:Send");
  expect(send).not.toBeNull();
  expect(send!.width).toBeGreaterThanOrEqual(38);
  expect(send!.x + send!.width).toBeLessThanOrEqual(448);
  expect(app.layout(MESSAGE)!.height).toBeGreaterThanOrEqual(24);
});

test("composer iPad rests with its input row and a bottom safe-area inset", async () => {
  for (const [width, height] of [[820, 1180], [1180, 820]]) {
    const { launch } = fixture({ newChat: true });
    const app = await launch("ios", width, { height, safeArea: { bottom: 20 } });
    const input = app.layout(MESSAGE)!;
    const send = app.layout("label:Send")!;
    expect(input.height).toBeGreaterThanOrEqual(24);
    expect(send.y + send.height).toBeLessThanOrEqual(height - 20);
  }
});

test("composer shows the saved Computer default, including one saved while the chat stays mounted", async () => {
  const SWITCH = "label:Allow computer use";
  const on = (app: App) => Boolean(app.accessibility(SWITCH)?.selected || app.accessibility(SWITCH)?.checked);
  for (const [platform, width] of [["web", 1280], ["android", 448]] as const) {
    const { launch } = fixture({ newChat: true, computerDefault: true });
    const app = await launch(platform, width);
    await app.waitUntil(() => on(app));
  }
  const { launch } = fixture({ newChat: true });
  const app = await launch("web", 1280);
  expect(on(app)).toBe(false);
  await app.press("label:Account menu");
  await app.press("text:Settings");
  await app.waitFor("Settings categories");
  await app.press("label:Computer access");
  await app.waitUntil(() => requests(app, "PATCH", "/api/v1/preferences").length === 1);
  await app.press("label:Close");
  await app.waitUntil(() => on(app));
  await app.press(SWITCH);
  expect(on(app)).toBe(false);
});

test("composer iPad draws one placeholder that follows typing, composition and clearing", async () => {
  const { launch } = fixture({ newChat: true });
  const app = await launch("ios", 820, { height: 1180, safeArea: { bottom: 20 } });
  const shown = () => app.texts().filter((text) => text === "Ask anything…").length;
  expect(shown()).toBe(1);
  const resting = app.layout(MESSAGE);
  await app.type(MESSAGE, "Draft");
  expect(shown()).toBe(0);
  expect(app.value(MESSAGE)).toBe("Draft");
  await app.clear(MESSAGE);
  expect(shown()).toBe(1);
  expect(app.layout(MESSAGE)).toEqual(resting);
  await app.compose(MESSAGE, "ni");
  expect(shown()).toBe(0);
});
