/**
 * End to end through the wired production `app/App.tsx`: real shell, pages, transport and Rust
 * client engines against a stateful stub of `/api/v1/*` and of the server's event streams
 * (`fakeEvents.ts`).
 *
 * Run with `nsh test app/tests/`.
 */
import { describe, expect, open, test } from "nsh/test";

const ORIGIN = "https://ochi.test";
/** Where `fakeEvents.ts` records the streams' connections: it must match that file's `SIGNALS`. */
const SIGNALS = "https://sse.ochi.test/signals";
const TOKEN = "native-session-token";
const NOW = "2026-12-07T08:00:00Z";

const USER = "99999999-9999-4999-8999-999999999999";
const MEMBER = "99999999-9999-4999-8999-999999999998";
const MAIN = "00000000-0000-4000-8000-000000000001";
const BOT = "11111111-1111-4111-8111-111111111111";
const PROJECT = "22222222-2222-4222-8222-222222222222";
const ARTIFACT = "33333333-3333-4333-8333-333333333333";
const ROUTINE = "44444444-4444-4444-8444-444444444444";
const MEMORY = "55555555-5555-4555-8555-555555555555";
const THREAD = "66666666-6666-4666-8666-666666666666";
const RUN = "77777777-7777-4777-8777-777777777777";
const RUN_2 = "77777777-7777-4777-8777-777777777778";
const RUN_3 = "77777777-7777-4777-8777-777777777779";
const RUN_IDS = [RUN, RUN_2, RUN_3];
const PROVIDER = "88888888-8888-4888-8888-888888888888";
const MODEL_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1";
const MODEL_B = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2";
const ROUND = "c0000000-0000-4000-8000-000000000001";
const ITEM_REASONING = "b0000000-0000-4000-8000-000000000001";
const ITEM_TOOL = "b0000000-0000-4000-8000-000000000002";
const ITEM_TEXT = "b0000000-0000-4000-8000-000000000003";

type App = Awaited<ReturnType<typeof open>>;
type Request = ReturnType<App["requests"]>[number];

// ── Stub server ──────────────────────────────────────────────────────────────

const bot = { id: BOT, kind: "bot", name: "Atlas", description: "Reads my inbox", avatar: "orb:blue", version: 1, created_at: NOW, updated_at: NOW };
const project = { id: PROJECT, name: "Launch", instructions: "Ship the release", workspace_path: "/data/projects/launch", created_at: NOW, updated_at: NOW };
const artifact = { id: ARTIFACT, name: "plan.pdf", path: "/data/projects/launch/uploads/1/plan.pdf", mime_type: "application/pdf", size: 2048, url: `/api/v1/artifacts/${ARTIFACT}/content`, created_at: NOW, version: 1 };
const routine = { id: ROUTINE, assistant_id: MAIN, name: "Morning brief", prompt: "Summarize", schedule: { recurrence: "daily", time_of_day: "09:00", timezone: "UTC" }, delivery_mode: "alongside", effort: "", enabled: true, next_run_at: "2026-12-08T09:00:00Z", version: 1 };
const memory = { id: MEMORY, scope: "account", content: "Prefers short replies", admission: "curated", kind: "fact", source: "user", has_embedding: false, created_at: NOW, updated_at: NOW };
const provider = { id: PROVIDER, name: "Primary provider", protocol: "open_ai", base_url: "https://llm.example/v1", enabled: true, has_api_key: true, timeout_seconds: 60, discover_models: false, allow_no_key: true };

const model = (id: string, name: string, sort_order: number, is_default: boolean) => ({
  id,
  provider_id: PROVIDER,
  name,
  remote_model: name.toLowerCase().replace(/ /g, "-"),
  kind: "chat",
  enabled: true,
  available: true,
  is_default,
  sort_order,
  context_window: 128000,
  max_output_tokens: 0,
  supports_tools: true,
  supports_vision: false,
  supports_image_generation: false,
  reasoning_kind: "none",
  default_effort: "",
});

const thread = (title: string, memory_enabled: boolean, project_id?: string) => ({
  id: THREAD,
  kind: "direct",
  assistant_id: MAIN,
  title,
  title_source: "automatic",
  effort: "",
  workspace_path: `/data/sessions/${THREAD}`,
  computer_enabled: false,
  memory_enabled,
  project_id,
  created_at: new Date().toISOString(),
  updated_at: new Date().toISOString(),
  queued_count: 0,
});

const snapshot = (phase: object, seq: number, items: object[] = [], runId: string = RUN) => ({
  run_id: runId,
  thread_id: THREAD,
  phase,
  seq,
  origin: { origin: "human" },
  background: false,
  holds_thread: true,
  items,
  usage: {},
  computer_granted: false,
  created_at: NOW,
  updated_at: NOW,
});

const COMPLETED = { phase: "terminal", outcome: "completed" };
/** Long enough to leave a page before its request is answered. */
const RESPONSE_DELAY = 2000;

function backend() {
  const state = {
    signedIn: true,
    preferences: { memory_enabled: true, computer_default: false, language: "en", dictation_mode: "auto" },
    threads: [] as ReturnType<typeof thread>[],
    messages: [] as object[],
    run: null as ReturnType<typeof snapshot> | null,
    runsById: new Map<string, ReturnType<typeof snapshot>>(),
    runCount: 0,
    revision: 1,
    models: [model(MODEL_A, "Fast model", 0, true), model(MODEL_B, "Deep model", 1, false)],
  };

  const me = () => ({
    user: { id: USER, username: "brian", display_name: "Brian", role: "admin", enabled: true, created_at: NOW },
    preferences: state.preferences,
    main_assistant_id: MAIN,
    bot_process_visible: false,
  });
  const body = (value: unknown) => ({ body: value });
  const list = (items: unknown[]) => body({ items });
  const parsed = (request: Request) => JSON.parse(request.body ?? "{}");

  const routes: Record<string, unknown> = { [`POST ${SIGNALS}`]: { status: 204 } };
  const on = (method: string, path: string, reply: unknown) => {
    routes[`${method} ${ORIGIN}${path}`] = reply;
  };

  // Session and preferences. A native app with no saved server first asks the default one.
  routes["GET http://localhost:8080/api/v1/auth/me"] = { status: 401, body: { code: "unauthenticated", message: "Sign in required" } };
  on("GET", "/api/v1/auth/me", () =>
    state.signedIn ? body(me()) : { status: 401, body: { code: "unauthenticated", message: "Sign in required" } },
  );
  on("POST", "/api/v1/auth/login", (request: Request) => {
    if (parsed(request).password !== "correct-horse") {
      return { status: 401, body: { code: "invalid_credentials", message: "Incorrect username or password" } };
    }
    state.signedIn = true;
    return body({ token: TOKEN, expires_at: "2027-01-06T08:00:00Z", user: me().user });
  });
  on("PATCH", "/api/v1/preferences", (request: Request) => {
    state.preferences = { ...state.preferences, ...parsed(request) };
    return body(state.preferences);
  });

  // Shell datasets. The sidebar asks for its own page size (40) and continues with a keyset
  // cursor; the main assistant's Scheduled tasks are scoped to it.
  const sidebarThreads = (request: Request) => {
    const query = new URL(request.url).searchParams;
    const after = query.get("cursor");
    const items = state.threads.filter((item) => !after || item.id < after);
    const page = items.slice(0, Number(query.get("limit") ?? 40));
    const next = items.length > page.length ? page[page.length - 1].id : null;
    return body({ items: page, next_cursor: next });
  };
  on("GET", "/api/v1/threads?kind=direct&limit=40", sidebarThreads);
  on("GET", "/api/v1/threads?kind=direct&limit=40&cursor=*", sidebarThreads);
  on("GET", "/api/v1/bots", list([bot]));
  on("GET", "/api/v1/bot-groups", list([]));
  on("GET", "/api/v1/projects", list([project]));
  on("GET", "/api/v1/routines", list([routine]));
  on("GET", `/api/v1/routines?assistant_id=${MAIN}`, list([routine]));
  on("GET", `/api/v1/routines?assistant_id=${BOT}`, list([]));
  on("GET", "/api/v1/speech/capabilities", body({ dictation: true, read_aloud: false }));
  on("GET", "/api/v1/models", () => list(state.models));

  // Chat.
  on("POST", "/api/v1/threads", (request: Request) => {
    const input = parsed(request);
    const created = thread("", input.memory_enabled, input.project_id);
    state.threads = [created];
    return { status: 201, body: created };
  });
  // The thread's head travels down its stream, not as a read of its own.
  const head = () => ({
    thread: state.threads[0] ?? thread("", true),
    latest_run: state.run
      ? { run_id: state.run.run_id, seq: state.run.seq, status: state.run.phase === COMPLETED ? "completed" : "running", updated_at: NOW }
      : undefined,
    history_revision: `h${state.revision}`,
    queue_revision: "q1",
    bot_runs: [],
  });
  on("GET", `/api/v1/threads/${THREAD}/messages?limit=200`, () => list(state.messages));
  on("GET", `/api/v1/threads/${THREAD}/queue`, list([]));
  on("POST", `/api/v1/threads/${THREAD}/runs`, (request: Request) => {
    state.runCount += 1;
    const runId = RUN_IDS[state.runCount - 1] ?? `77777777-7777-4777-8777-${String(state.runCount).padStart(12, "0")}`;
    const userMsgId = `d0000000-0000-4000-8000-${String(state.runCount * 2 - 1).padStart(12, "0")}`;
    state.messages = [
      ...state.messages,
      { id: userMsgId, thread_id: THREAD, run_id: runId, role: "user", content: parsed(request).message, step_count: 0, has_reasoning: false, has_process: false, created_at: NOW },
    ];
    state.run = snapshot({ phase: "queued" }, 1, [], runId);
    state.runsById.set(runId, state.run);
    state.revision += 1;
    return { status: 202, body: { runs: [state.run], run: state.run } };
  });
  for (const runId of RUN_IDS) {
    on("GET", `/api/v1/runs/${runId}`, () => {
      const found = state.runsById.get(runId) ?? (state.run?.run_id === runId ? state.run : null);
      return found ? body(found) : { status: 404, body: {} };
    });
  }

  // Bot chats and a Project's own conversation list (its page size and project filter).
  on("GET", "/api/v1/bots?include_archived=1", list([bot]));
  on("GET", "/api/v1/threads?kind=bot_direct&limit=200", list([]));
  on("GET", "/api/v1/threads?kind=bot_group&limit=200", list([]));
  on("GET", `/api/v1/bots/${BOT}/access`, body({ plugins: [], files: [] }));
  const projectThreads = (request: Request) => {
    const query = new URL(request.url).searchParams;
    return body({ items: state.threads.filter((item) => item.project_id === PROJECT), next_cursor: query.get("cursor") });
  };
  on("GET", `/api/v1/threads?kind=direct&limit=25&project_id=${PROJECT}`, projectThreads);
  on("GET", `/api/v1/threads?kind=direct&limit=25&project_id=${PROJECT}&q=*`, projectThreads);
  on("GET", `/api/v1/threads?kind=direct&limit=25&project_id=${PROJECT}&cursor=*`, projectThreads);
  on("GET", "/api/v1/threads?kind=direct&limit=100", () => list(state.threads));

  // Projects.
  on("GET", `/api/v1/projects/${PROJECT}`, body({ ...project, threads: [], files: [artifact] }));
  on("GET", `/api/v1/projects/${PROJECT}/files`, list([artifact]));
  on("PUT", `/api/v1/bots/${BOT}/projects/${PROJECT}/files/${ARTIFACT}`, body({ plugins: [], files: [] }));

  // Routines.
  on("POST", `/api/v1/routines/${ROUTINE}/run`, { status: 202, body: { routine, run: snapshot({ phase: "queued" }, 1), created: true } });
  on("GET", `/api/v1/routines/${ROUTINE}/runs`, list([]));

  // Memory.
  on("GET", "/api/v1/memories", list([memory]));
  on("GET", "/api/v1/memories/jobs", list([]));
  on("GET", "/api/v1/skills/learned", list([]));
  on("DELETE", `/api/v1/memories/${MEMORY}`, { status: 204 });
  on("POST", `/api/v1/memories/${MEMORY}/restore`, body(memory));

  // Administration.
  on("GET", "/api/v1/admin/settings", body({
    system_prompt: "", max_tool_rounds: 40, debug_mode: false, embedding_revision: 0,
    bot_effort: "", bot_process_visible: false,
    speech_settings: {
      dictation_enabled: false, dictation_model: "", read_aloud_enabled: false,
      read_aloud_model: "", read_aloud_voice: "", read_aloud_format: "mp3", max_text_characters: 2000,
    },
  }));
  on("GET", "/api/v1/admin/providers", list([provider]));
  on("POST", `/api/v1/admin/providers/${PROVIDER}/test`, body({ ok: true, status: 200, models: ["a", "b", "c"] }));
  on("GET", "/api/v1/admin/models", () => list(state.models));
  on("PUT", "/api/v1/admin/models/order", { status: 204 });
  on("GET", "/api/v1/admin/users", list([
    me().user,
    { id: MEMBER, username: "casey", display_name: "Casey", role: "user", enabled: true, created_at: NOW },
  ]));
  on("PATCH", `/api/v1/admin/users/${MEMBER}`, (request: Request) =>
    body({ id: MEMBER, username: "casey", display_name: "Casey", role: "user", enabled: parsed(request).enabled, created_at: NOW }),
  );
  on("GET", "/api/v1/admin/updates", body({
    current: { version: "9.8.7-qa", revision: "abc123", built_at: NOW, schema_sha256: "schema", workspace_contract_sha256: "contract" },
    supported: false,
    unsupported_reason: "Online updates need a release build",
    available: false,
    phase: "idle",
    downloaded_bytes: 0,
    total_bytes: 0,
  }));
  on("GET", "/api/v1/admin/client-releases", body({ android: null, ios: null }));

  return { state, routes, head };
}

type Server = ReturnType<typeof backend>;

type Handler = (request: Request) => object;

/** Replaces a handler route with one that can still ask the original for its reply. */
function intercept(server: Server, route: string, reply: (request: Request, original: Handler) => object) {
  const [method, path] = route.split(" ");
  const key = `${method} ${ORIGIN}${path}`;
  const original = server.routes[key] as Handler;
  server.routes[key] = (request: Request) => reply(request, original);
}

// ── Driving the app ──────────────────────────────────────────────────────────

interface Launch {
  width?: number;
  height?: number;
  platform?: "ios" | "macos" | "web";
  /** Native bearer auth instead of the web build's cookies. */
  bearer?: boolean;
  nativeToken?: string;
  storage?: Record<string, string>;
  clock?: boolean;
  /** The device language (BCP 47). */
  locale?: string;
}

async function launch(server: Server, options: Launch = {}) {
  const savedTokens: string[][] = [];
  const app = await open("App.tsx", {
    network: server.routes as Record<string, { status?: number; body?: unknown }>,
    width: options.width ?? 1280,
    height: options.height ?? 800,
    platform: options.platform ?? "macos",
    storage: options.storage ?? { "ochi.serverOrigin": ORIGIN },
    clock: options.clock ? {} : undefined,
    locale: options.locale,
    host: {},
    modules: {
      "ochi/core": {
        "SecureAuth.usesCookies": !options.bearer,
        "SecureAuth.getToken": options.nativeToken ?? null,
        "SecureAuth.setToken": (origin: string, token: string) => {
          savedTokens.push([origin, token]);
          return true;
        },
      },
    },
  });
  // The server pushes the head down the thread's stream, so it is there when a chat opens it.
  await app.host.send("sse-head", { thread_id: THREAD, head: server.head() });
  return { app, savedTokens };
}

const screen = (app: App) => app.texts().join("|");

const requestsTo = (app: App, method: string, path: string) =>
  app.requests().filter((r) => r.method === method && r.url === `${ORIGIN}${path}`);

const bodies = (app: App, method: string, path: string) =>
  requestsTo(app, method, path).map((r) => JSON.parse(r.body ?? "{}"));

/** The sidebar's own thread page: limit 40, then a keyset `cursor`. */
const sidebarLoads = (app: App) =>
  app.requests().filter((r) => r.method === "GET" && r.url.startsWith(`${ORIGIN}/api/v1/threads?kind=direct&limit=40`));

const bodiesAt = (app: App, method: string, prefix: string) =>
  app.requests().filter((r) => r.method === method && r.url.startsWith(`${ORIGIN}${prefix}`)).map((r) => JSON.parse(r.body ?? "{}"));

/** One connection or end of an event stream, as `fakeEvents.ts` recorded it. */
interface StreamSignal {
  event: "open" | "end" | "failed";
  kind: "thread" | "run";
  id: string;
  after_seq: number | null;
  reason?: string;
  status?: number;
  headers: Record<string, string>;
}

const streamSignals = (app: App): StreamSignal[] =>
  app.requests().filter((r) => r.url === SIGNALS).map((r) => JSON.parse(r.body ?? "{}") as StreamSignal);

const streamOpens = (app: App, kind?: "thread" | "run", id?: string) =>
  streamSignals(app).filter((s) => s.event === "open" && (!kind || s.kind === kind) && (!id || s.id === id));

/** The server pushes a thread's head: its stream's first frame, and again after every change. */
const serveHead = (app: App, server: Server, head: Record<string, unknown> = server.head()) =>
  app.host.send("sse-head", { thread_id: (head.thread as { id: string }).id, head });

/** The run's state: what its stream carries first, and again after every change. */
const serveRun = (app: App, run: { seq: number; run_id: string }) =>
  app.host.send("sse-run-state", { run_id: run.run_id, snapshot: run });

/** One `ServerFrame` of a run's stream, written with its sequence as the stream's `id`. */
const push = (
  app: App,
  frame: { seq?: number; run_id?: string; snapshot?: { seq?: number; run_id?: string } } & Record<string, unknown>,
) =>
  app.host.send("sse-run", {
    run_id: frame.run_id ?? frame.snapshot?.run_id ?? RUN,
    seq: frame.seq ?? frame.snapshot?.seq,
    frame,
  });

/** The server hangs up a stream: the app reconnects (a run stream at `after_seq`). */
const drop = (app: App, kind: "thread" | "run", id: string) => app.host.send("sse-drop", { kind, id });

/** `waitUntil` whose timeout names what was awaited. */
const until = (app: App, what: string, condition: () => boolean) =>
  app.waitUntil(condition).catch((error: Error) => {
    throw new Error(`timed out waiting for ${what}: ${error.message}`);
  });

/** Every request the app made must be one the stub (and so the API contract) knows. */
const unknownRequests = (app: App, server: Server) =>
  app
    .requests()
    .map((r) => `${r.method} ${r.url}`)
    .filter((key) => !(key in server.routes));

// ── Sign-in ──────────────────────────────────────────────────────────────────

describe("sign-in", () => {
  test("native session restoration requires a stored bearer even if HTTP has a cookie", async () => {
    const server = backend();
    const { app } = await launch(server, { platform: "ios", bearer: true });

    await app.waitFor("Sign in");
    expect(requestsTo(app, "GET", "/api/v1/auth/me")).toHaveLength(0);
    expect(streamSignals(app)).toHaveLength(0);
  });

  test("renders the login page, sends the credentials and signs into the shell", async () => {
    const server = backend();
    server.state.signedIn = false;
    const { app, savedTokens } = await launch(server, { platform: "ios", bearer: true, nativeToken: TOKEN, storage: {} });

    // Language choices are plain system-language radios, not a download dialog entry.
    await app.waitFor("Sign in");
    for (const text of ["Username", "Password", "System", "English", "简体中文", "繁體中文"]) {
      expect(screen(app)).toContain(text);
    }
    expect(screen(app)).not.toContain("Server address");

    // The self-hosted server field stays collapsed behind its own expander until asked for.
    await app.press("Use a self-hosted server");
    await app.waitFor("label:Server address");
    await app.clear("label:Server address");
    await app.type("label:Server address", ORIGIN);
    await app.type("label:Username", "brian");
    await app.type("label:Password >> nth=0", "wrong");
    await app.press("Sign in");
    await app.waitUntil(() => requestsTo(app, "POST", "/api/v1/auth/login").length === 1);
    await app.waitFor("Sign in");
    expect(streamSignals(app)).toHaveLength(0);
    expect(savedTokens).toEqual([]);
    // The compact login stays on the credentials: downloads live in the signed-in account menu.
    expect(app.shows("text:Download clients")).toBe(false);

    // The server's 401 keeps the form mounted with the error and preserved inputs.
    await app.waitFor("Incorrect username or password");
    expect(app.value("label:Username")).toBe("brian");
    expect(app.value("label:Server address")).toBe(ORIGIN);
    await app.clear("label:Password >> nth=0");
    await app.type("label:Password >> nth=0", "correct-horse");
    await app.press("Sign in");
    await app.waitFor("What shall we work on today?");

    expect(screen(app)).toContain("Brian");
    expect(app.shows("Sign in")).toBe(false);
    expect(bodies(app, "POST", "/api/v1/auth/login")).toEqual([
      { username: "brian", password: "wrong" },
      { username: "brian", password: "correct-horse" },
    ]);
    expect(savedTokens).toEqual([[ORIGIN, TOKEN]]);
    expect(app.storage()["ochi.serverOrigin"]).toBe(ORIGIN);

    // The bearer token travels in headers only, for REST and for the event streams.
    expect(requestsTo(app, "GET", "/api/v1/auth/me").at(-1)?.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(app.requests().filter((r) => r.url.includes(TOKEN))).toHaveLength(0);
    // This iOS build inserts a line break for Return, so the send button posts the turn.
    await app.type("label:Message", "First message");
    await app.press("label:Send");
    await serveHead(app, server);
    await until(app, "the chat's stream", () => streamOpens(app, "thread", THREAD).length > 0);
    await until(app, "the run's stream", () => streamOpens(app, "run", RUN).length > 0);
    for (const opened of [...streamOpens(app, "thread", THREAD), ...streamOpens(app, "run", RUN)]) {
      expect(opened.headers.Authorization).toBe(`Bearer ${TOKEN}`);
    }
    expect(unknownRequests(app, server)).toEqual([]);
  });

  test("the login page follows a Chinese device language and offers the language menu", async () => {
    const server = backend();
    server.state.signedIn = false;
    const { app } = await launch(server, { platform: "ios", storage: {}, locale: "zh-CN" });

    await app.waitFor("登录");
    for (const text of ["账号", "密码", "跟随系统", "使用自部署后端"]) {
      expect(screen(app)).toContain(text);
    }
    expect(screen(app)).not.toContain("Sign in");
    // The expanded server field is localized too.
    await app.press("使用自部署后端");
    await app.waitFor("服务地址");

    await app.press("简体中文");
    await app.waitFor("English");
    expect(screen(app)).toContain("繁體中文");
  });

  test("choosing a language on the login page switches the interface", async () => {
    const server = backend();
    server.state.signedIn = false;
    const { app } = await launch(server, { platform: "ios", storage: {} });
    await app.waitFor("Sign in");
    await app.press("role:radio[English]");
    await app.press("role:radio[简体中文]");
    expect(app.shows("role:radio[繁體中文]")).toBe(true);
    await app.waitFor("登录");
  });
});

// ── Chat ─────────────────────────────────────────────────────────────────────

describe("chat", () => {
  test("saved reasoning opens on demand and keeps the final answer outside the process", async () => {
    const server = backend();
    server.state.threads = [thread("Historical process", true)];
    const answer = "The result is settled.";
    const reasoning = "I compared the available samples.";
    server.state.messages = [
      { id: "d0000000-0000-4000-8000-000000000002", thread_id: THREAD, role: "user", content: "Compare the samples", step_count: 0, has_reasoning: false, has_process: false, created_at: NOW },
      { id: "d0000000-0000-4000-8000-000000000003", thread_id: THREAD, run_id: RUN, role: "assistant", content: answer, run_status: "completed", run_duration_ms: 3000, step_count: 0, has_reasoning: true, has_process: true, created_at: NOW },
    ];
    server.state.runsById.set(RUN, snapshot(COMPLETED, 3, [
      { id: ITEM_REASONING, seq: 2, source_id: ITEM_REASONING, round_id: ROUND, state: "completed", kind: "reasoning", reasoning_kind: "summary", text: reasoning },
      { id: ITEM_TEXT, seq: 3, source_id: ITEM_TEXT, round_id: ROUND, state: "completed", kind: "text", phase: "final", text: answer },
    ]));
    const { app } = await launch(server);
    await app.waitFor("text:Historical process >> nth=0");
    await app.press("text:Historical process >> nth=0");
    await app.waitFor("Thought");
    expect(requestsTo(app, "GET", `/api/v1/runs/${RUN}`)).toHaveLength(0);
    expect(app.shows(reasoning)).toBe(false);

    await app.press("text:Thought >> nth=0");
    await until(app, "the disclosed reasoning row", () => app.texts().filter((value) => value === "Thought").length === 2);
    await app.press("text:Thought >> nth=1");
    await app.waitFor(reasoning);
    expect(app.texts().filter((value) => value === answer)).toHaveLength(1);
    expect(requestsTo(app, "GET", `/api/v1/runs/${RUN}`)).toHaveLength(1);
    expect(unknownRequests(app, server)).toEqual([]);
  });

  test("completed task_update step expands its summary and lazy Technical details JSON", async () => {
    const server = backend();
    server.state.threads = [thread("Task update detail", true)];
    const answer = "Turn Two Verification";
    const reasoning = "I will record the objective before replying.";
    const objective = "Use the task_update tool to track this work";
    server.state.messages = [
      { id: "d0000000-0000-4000-8000-000000000012", thread_id: THREAD, role: "user", content: objective, step_count: 0, has_reasoning: false, has_process: false, created_at: NOW },
      { id: "d0000000-0000-4000-8000-000000000013", thread_id: THREAD, run_id: RUN, role: "assistant", content: answer, run_status: "completed", run_duration_ms: 4000, step_count: 1, has_reasoning: true, has_process: true, created_at: NOW },
    ];
    server.state.runsById.set(RUN, snapshot(COMPLETED, 4, [
      { id: ITEM_REASONING, seq: 1, source_id: ITEM_REASONING, round_id: ROUND, state: "completed", kind: "reasoning", reasoning_kind: "summary", text: reasoning },
      {
        id: ITEM_TOOL, seq: 2, source_id: ITEM_TOOL, round_id: ROUND, state: "completed",
        kind: "tool", name: "task_update", status: "completed", outcome: "success", duration_ms: 37,
        arguments: { objective, constraints: [], expected_revision: 0 },
        output: JSON.stringify({ source_run_id: RUN, objective, status: "active", revision: 1 }),
      },
      { id: ITEM_TEXT, seq: 3, source_id: ITEM_TEXT, round_id: ROUND, state: "completed", kind: "text", phase: "final", text: answer },
    ]));
    const { app } = await launch(server);
    await app.waitFor("text:Task update detail >> nth=0");
    await app.press("text:Task update detail >> nth=0");
    await app.waitFor("text:Process");

    await app.press("text:Process");
    await app.waitFor("text:task update");
    expect(app.shows("source_run_id")).toBe(false);
    expect(app.shows("label:Technical details")).toBe(false);

    await app.press("text:task update");
    await app.waitFor("source_run_id");
    expect(app.shows(RUN)).toBe(true);
    expect(app.shows("objective")).toBe(true);
    expect(app.shows("status")).toBe(true);
    expect(app.shows("active")).toBe(true);
    expect(app.shows("revision")).toBe(true);
    expect(app.accessibility("label:Technical details")?.expanded).toBe(false);
    expect(app.shows("expected_revision")).toBe(false);

    await app.press("label:Technical details");
    expect(app.accessibility("label:Technical details")?.expanded).toBe(true);
    await until(app, "Technical details JSON", () => screen(app).includes('"expected_revision"'));
    expect(screen(app)).toContain('"arguments"');
    expect(screen(app)).toContain('"constraints"');
    expect(screen(app)).toContain('"result"');

    // Reasoning expansion remains intact alongside tool-step detail.
    await app.press("text:Thought >> nth=0");
    await app.waitFor(reasoning);
    expect(unknownRequests(app, server)).toEqual([]);
  });

  test("shows the empty hero with the memory control", async () => {
    const server = backend();
    const { app } = await launch(server);

    await app.waitFor("What shall we work on today?");
    expect(screen(app)).toContain("Brian");
    expect(screen(app)).toContain("Memory · On");
    expect(screen(app)).toContain("Write an LRU cache with unit tests");
    // Starter chips constrain text within their card borders without overflowing.
    const longChipText = app.layout("text:Generate an illustration of a snowy mountain under aurora");
    const longChipBtn = app.layout("role:button[Generate an illustration of a snowy mountain under aurora]");
    expect(longChipText).toBeDefined();
    expect(longChipBtn).toBeDefined();
    expect((longChipText?.x ?? 0) + (longChipText?.width ?? 0)).toBeLessThanOrEqual(
      (longChipBtn?.x ?? 0) + (longChipBtn?.width ?? 0) + 1,
    );
    expect(app.shows("label:Open sidebar")).toBe(false);
    // The sidebar's thread page is the app's own: 40 rows, no offset paging.
    const first = sidebarLoads(app)[0];
    expect(first).toBeDefined();
    expect(first.url).not.toContain("offset=");
    expect(unknownRequests(app, server)).toEqual([]);
  });

  test("the transcript scrolls behind the composer and the last reply clears a taller draft", async () => {
    const server = backend();
    const lastReply = "The final paragraph stays readable above the composer.";
    server.state.threads = [thread("Floating composer", true)];
    server.state.messages = Array.from({ length: 10 }, (_, index) => ({
      id: `d0000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
      thread_id: THREAD,
      role: "assistant",
      content: index === 9 ? lastReply : `Reply ${index + 1}\n\n${"A line of conversation for checking scroll. ".repeat(8)}`,
      step_count: 0,
      has_reasoning: false,
      has_process: false,
      created_at: NOW,
    }));
    const { app } = await launch(server, { platform: "web" });
    await app.press("label:Floating composer");
    await app.waitFor(lastReply);

    const transcript = "id:conversation-transcript";
    const composer = "id:conversation-composer";
    const list = app.layout(transcript)!;
    const initialDock = app.layout(composer)!;
    expect(Math.abs(list.y + list.height - initialDock.y - initialDock.height)).toBeLessThan(1);

    await app.scroll(transcript, -220);
    await app.waitFor("label:Jump to latest messages");
    await app.press("label:Jump to latest messages");
    await until(app, "the last reply above the composer", () => {
      const reply = app.layout(`text:${lastReply}`);
      return !!reply && reply.y + reply.height <= initialDock.y;
    });

    const draft = "Draft line one\nDraft line two\nDraft line three\nDraft line four\nDraft line five";
    await app.type("label:Message", draft);
    await until(app, "the composer to grow with the draft", () => (app.layout(composer)?.height ?? 0) > initialDock.height);
    const expandedDock = app.layout(composer)!;
    const expandedList = app.layout(transcript)!;
    expect(expandedList.height).toBe(list.height);
    expect(Math.abs(expandedList.y + expandedList.height - expandedDock.y - expandedDock.height)).toBeLessThan(1);
    await until(app, "the last reply above the expanded composer", () => {
      const reply = app.layout(`text:${lastReply}`);
      return !!reply && reply.y + reply.height <= expandedDock.y;
    });
    expect(app.value("label:Message")).toBe(draft);
    expect(unknownRequests(app, server)).toEqual([]);
  });

  test("a long conversation title leaves room for its options chevron", async () => {
    const server = backend();
    const title = "A long conversation title about testing desktop menus and checking that their controls can still be clicked";
    server.state.threads = [thread(title, true)];
    const { app } = await launch(server);
    await app.press(`label:${title}`);

    const options = "label:Chat options";
    await app.waitFor(options);
    const trigger = app.layout(options)!;
    const text = app.layout(`${options} >> label:${title}`)!;
    expect(trigger.x + trigger.width - text.x - text.width).toBeGreaterThanOrEqual(21);
    await app.press(options, { position: { x: trigger.width - 14, y: trigger.height / 2 } });
    await app.waitFor("Rename");
    expect(unknownRequests(app, server)).toEqual([]);
  });

  test("a tall native composer stays inside a short conversation viewport", async () => {
    const server = backend();
    server.state.threads = [thread("Short viewport", true)];
    server.state.messages = [{
      id: "d0000000-0000-4000-8000-000000000001", thread_id: THREAD,
      role: "user", content: "Keep the header and the send button reachable.",
      step_count: 0, has_reasoning: false, has_process: false, created_at: NOW,
    }];
    const { app } = await launch(server, { platform: "ios", width: 844 });
    await app.press("label:Short viewport");
    await app.waitFor("Keep the header and the send button reachable.");
    const draft = Array.from({ length: 9 }, (_, index) => `Draft line ${index + 1}`).join("\n");
    await app.type("label:Message", draft);
    await app.setViewport(844, 216);

    const list = app.layout("id:conversation-transcript")!;
    const dock = app.layout("id:conversation-composer")!;
    expect(dock.y).toBeGreaterThanOrEqual(list.y);
    expect(Math.abs(list.y + list.height - dock.y - dock.height)).toBeLessThan(1);
    await until(app, "the send button inside the composer", () => {
      const send = app.layout("label:Send");
      return !!send && !send.clipped && send.y + send.height <= dock.y + dock.height;
    });
    expect(app.value("label:Message")).toBe(draft);
  });

  test("an open chat streams a run, renders process rows and keeps the draft across a refresh", async () => {
    const server = backend();
    server.state.threads = [thread("Launch planning", true)];
    server.state.messages = [
      { id: "d0000000-0000-4000-8000-000000000009", thread_id: THREAD, role: "user", content: "Earlier question", step_count: 0, has_reasoning: false, has_process: false, created_at: NOW },
      { id: "d0000000-0000-4000-8000-00000000000a", thread_id: THREAD, run_id: "77777777-7777-4777-8777-77777777777a", role: "assistant", content: "Earlier answer", run_status: "completed", step_count: 0, has_reasoning: false, has_process: false, created_at: NOW },
    ];
    const { app } = await launch(server);
    await app.waitFor("text:Launch planning >> nth=0");
    await app.press("text:Launch planning >> nth=0");
    await until(app, "the chat history", () => screen(app).includes("Earlier answer"));
    expect(streamOpens(app, "thread", THREAD)).toHaveLength(1);

    await app.type("label:Message", "Plan the launch");
    await app.submit("label:Message");
    await until(app, "the run POST", () => requestsTo(app, "POST", `/api/v1/threads/${THREAD}/runs`).length === 1);
    expect(bodies(app, "POST", `/api/v1/threads/${THREAD}/runs`)[0].message).toBe("Plan the launch");
    // The run started: the server pushes the head that makes the chat follow its stream.
    await serveHead(app, server);
    await until(app, "the run stream", () => streamOpens(app, "run", RUN).length === 1);

    // Live frames, in the server's order and sequence.
    let seq = 2;
    server.state.run = snapshot({ phase: "running" }, seq);
    await push(app, { type: "run_snapshot", snapshot: server.state.run });
    const item = (id: string, itemSeq: number, body: object) => ({ id, seq: itemSeq, source_id: id, round_id: ROUND, state: "streaming", ...body });
    const frame = (type: string, rest: object) => push(app, { type, run_id: RUN, seq: ++seq, ...rest });
    await frame("item_started", { item: item(ITEM_REASONING, 3, { kind: "reasoning", reasoning_kind: "summary", text: "Checking the release notes" }) });
    await frame("item_started", { item: item(ITEM_TOOL, 4, { kind: "tool", name: "read_file", status: "running" }) });
    await until(app, "the tool row", () => screen(app).includes("read file"));
    await frame("item_updated", { item: { ...item(ITEM_TOOL, 4, { kind: "tool", name: "read_file", status: "completed" }), state: "completed" } });
    await frame("item_started", { item: item(ITEM_TEXT, 6, { kind: "text", phase: "final", text: "Here is " }) });
    await frame("item_delta", { item_id: ITEM_TEXT, delta: "the launch plan." });
    await until(app, "the streamed reply", () => screen(app).includes("Here is the launch plan."));
    expect(screen(app)).toContain("Plan the launch");
    expect(app.shows("label:Stop current task")).toBe(true);

    // A draft typed while the run streams.
    await app.type("label:Message", "and book the venue");
    expect(app.value("label:Message")).toBe("and book the venue");

    // The run ends; the app reloads history and the sidebar's thread list.
    const listLoads = sidebarLoads(app).length;
    server.state.messages = [
      ...server.state.messages,
      { id: "d0000000-0000-4000-8000-000000000002", thread_id: THREAD, run_id: RUN, role: "assistant", content: "Here is the launch plan.", run_status: "completed", step_count: 2, has_reasoning: true, has_process: true, created_at: NOW },
    ];
    server.state.run = snapshot(COMPLETED, seq + 1);
    server.state.revision += 1;
    await push(app, { type: "run_phase_changed", run_id: RUN, thread_id: THREAD, seq: ++seq, phase: COMPLETED, updated_at: NOW });
    // The run's end changed the history: the server pushes the thread's new head.
    await serveHead(app, server);
    await until(app, "the sidebar refresh", () => sidebarLoads(app).length > listLoads);
    await until(app, "the history reload", () => requestsTo(app, "GET", `/api/v1/threads/${THREAD}/messages?limit=200`).length >= 2);

    expect(app.value("label:Message")).toBe("and book the venue");
    expect(app.shows("label:Stop current task")).toBe(false);
    expect(unknownRequests(app, server)).toEqual([]);
  });

  test("a failed queue read still shows the history without a page error", async () => {
    const server = backend();
    server.state.threads = [thread("Launch planning", true)];
    server.state.messages = [
      { id: "d0000000-0000-4000-8000-000000000009", thread_id: THREAD, role: "user", content: "Earlier question", step_count: 0, has_reasoning: false, has_process: false, created_at: NOW },
    ];
    server.routes[`GET ${ORIGIN}/api/v1/threads/${THREAD}/queue`] = { status: 500, body: { code: "internal_error", message: "queue is unavailable" } };
    const { app } = await launch(server);
    await app.waitFor("text:Launch planning >> nth=0");
    await app.press("text:Launch planning >> nth=0");
    await until(app, "the chat history", () => screen(app).includes("Earlier question"));
    await until(app, "the queue read", () => requestsTo(app, "GET", `/api/v1/threads/${THREAD}/queue`).length > 0);
    expect(screen(app)).not.toContain("queue is unavailable");
  });

  test("a new chat replaces the empty hero with the first message and settled reply", async () => {
    const server = backend();
    const { app } = await launch(server);
    await app.waitFor("What shall we work on today?");
    const prompt = "Plan the launch";
    const reply = "The release checklist is ready.";
    await app.type("label:Message", prompt);
    await app.submit("label:Message");
    await until(app, "the run POST", () => requestsTo(app, "POST", `/api/v1/threads/${THREAD}/runs`).length === 1);
    await until(app, "the first user message", () => app.texts().includes(prompt));
    expect(app.shows("What shall we work on today?")).toBe(false);
    await serveHead(app, server);
    await until(app, "the run stream", () => streamOpens(app, "run", RUN).length === 1);

    server.state.messages.push({
      id: "d0000000-0000-4000-8000-000000000002",
      thread_id: THREAD,
      run_id: RUN,
      role: "assistant",
      content: reply,
      run_status: "completed",
      step_count: 0,
      has_reasoning: false,
      has_process: false,
      created_at: NOW,
    });
    const done = snapshot(COMPLETED, 2);
    server.state.run = done;
    server.state.runsById.set(RUN, done);
    server.state.revision += 1;
    await push(app, { type: "run_phase_changed", run_id: RUN, thread_id: THREAD, seq: 2, phase: COMPLETED, updated_at: NOW });
    await serveHead(app, server);
    await until(app, "the first settled reply", () => screen(app).includes(reply));
    expect(app.texts().filter((text) => text === prompt)).toHaveLength(1);

    await app.press("label:New conversation >> nth=0");
    await app.waitFor("What shall we work on today?");
    expect(screen(app)).not.toContain(reply);
  });

  test("a Project's first turn survives a rejected send and keeps its subscriptions in the full chat", async () => {
    const server = backend();
    const runs = `/api/v1/threads/${THREAD}/runs`;
    let rejected = false;
    intercept(server, `POST ${runs}`, (request, accept) => {
      if (rejected) return accept(request);
      rejected = true;
      return { status: 503, body: { code: "unavailable", message: "Try again" } };
    });
    const { app } = await launch(server);
    await app.waitFor("What shall we work on today?");
    await app.press("label:Projects >> nth=0");
    await app.waitFor("Launch");
    await app.press("text:Launch >> nth=0");
    await app.waitFor("Project instructions");

    await app.type("label:Message", "Plan the launch");
    await app.submit("label:Message");
    await until(app, "the rejected run", () => requestsTo(app, "POST", runs).length === 1);
    await until(app, "the restored draft", () => app.value("label:Message") === "Plan the launch");
    await app.submit("label:Message");
    await until(app, "the retried run", () => requestsTo(app, "POST", runs).length === 2);
    // The thread's head names the queued run, so the full chat follows it instead of clearing it.
    await serveHead(app, server);
    await until(app, "the run stream", () => streamOpens(app, "run", RUN).length === 1);
    // Let the Project composer unmount and flush whatever its cleanup sends.
    await app.wait(500);

    const handoffStreams = () =>
      streamOpens(app).filter((s) => s.id === THREAD || s.id === RUN).map((s) => s.kind);
    expect(handoffStreams()).toEqual(["thread", "run"]);
    expect(requestsTo(app, "POST", "/api/v1/threads")).toHaveLength(1);
    expect(bodies(app, "POST", "/api/v1/threads")[0].project_id).toBe(PROJECT);

    server.state.run = snapshot({ phase: "running" }, 2);
    await push(app, { type: "run_snapshot", snapshot: server.state.run });
    await push(app, { type: "item_started", run_id: RUN, seq: 3, item: { id: ITEM_TEXT, seq: 3, source_id: ITEM_TEXT, round_id: ROUND, state: "streaming", kind: "text", phase: "final", text: "Here is the launch plan." } });
    await until(app, "the streamed reply", () => screen(app).includes("Here is the launch plan."));
    server.state.messages = [
      ...server.state.messages,
      { id: "d0000000-0000-4000-8000-000000000002", thread_id: THREAD, run_id: RUN, role: "assistant", content: "Here is the launch plan.", run_status: "completed", step_count: 0, has_reasoning: false, has_process: false, created_at: NOW },
    ];
    server.state.run = snapshot(COMPLETED, 4);
    server.state.runsById.set(RUN, server.state.run);
    server.state.revision += 1;
    await push(app, { type: "run_phase_changed", run_id: RUN, thread_id: THREAD, seq: 4, phase: COMPLETED, updated_at: NOW });
    await serveHead(app, server);
    await until(app, "the completed reply", () => screen(app).includes("Here is the launch plan.") && !app.shows("label:Stop current task"));
    expect(handoffStreams()).toEqual(["thread", "run"]);
    expect(unknownRequests(app, server)).toEqual([]);
  });

  test("leaving a Project while its first send is pending keeps the page, the turn and the right draft", async () => {
    const draftKey = `ochi.draft.v1.project.${PROJECT}`;
    const runs = `/api/v1/threads/${THREAD}/runs`;
    for (const held of ["/api/v1/threads", runs]) {
      for (const rejected of [false, true]) {
        const server = backend();
        // The response arrives well after the test has left the page.
        let answered = false;
        intercept(server, `POST ${held}`, (request, accept) => {
          answered = true;
          const response = rejected ? { status: 503, body: { code: "unavailable", message: "Try again" } } : accept(request);
          return { ...response, delay: RESPONSE_DELAY };
        });
        const { app } = await launch(server);
        await app.waitFor("What shall we work on today?");
        await app.press("label:Projects >> nth=0");
        await app.waitFor("Launch");
        await app.press("text:Launch >> nth=0");
        await app.waitFor("Project instructions");
        // Sent and left within the draft's save debounce.
        await app.type("label:Message", "Plan the launch");
        await app.submit("label:Message");
        await until(app, "the held request", () => requestsTo(app, "POST", held).length === 1);
        await app.press("label:New conversation >> nth=0");
        await app.waitFor("What shall we work on today?");
        expect(answered).toBe(true);
        await app.wait(RESPONSE_DELAY + 500);

        const posted = held === runs || !rejected ? 1 : 0;
        expect(requestsTo(app, "POST", runs)).toHaveLength(posted);
        expect(app.shows("What shall we work on today?")).toBe(true);
        expect(app.storage()[draftKey]).toBe(rejected ? "Plan the launch" : undefined);
        expect(app.storage()[`ochi.draft.v1.thread.${THREAD}`]).toBeUndefined();
        expect(streamOpens(app).filter((s) => s.id === THREAD || s.id === RUN)).toEqual([]);
        expect(unknownRequests(app, server)).toEqual([]);
      }
    }
  });

  test("a Project draft edited while its send is pending survives the confirmation", async () => {
    const draftKey = `ochi.draft.v1.project.${PROJECT}`;
    const runs = `/api/v1/threads/${THREAD}/runs`;
    const server = backend();
    intercept(server, `POST ${runs}`, (request, accept) => ({ ...accept(request), delay: RESPONSE_DELAY }));
    const { app } = await launch(server);
    await app.waitFor("What shall we work on today?");
    await app.press("label:Projects >> nth=0");
    await app.waitFor("Launch");
    await app.press("text:Launch >> nth=0");
    await app.waitFor("Project instructions");
    await app.type("label:Message", "Plan the launch");
    await app.submit("label:Message");
    await until(app, "the held run", () => requestsTo(app, "POST", runs).length === 1);
    await app.type("label:Message", "Then the budget");
    await app.press("label:New conversation >> nth=0");
    await app.waitFor("What shall we work on today?");
    await app.wait(RESPONSE_DELAY + 500);

    expect(app.storage()[draftKey]).toBe("Then the budget");
    expect(app.storage()[`ochi.draft.v1.thread.${THREAD}`]).toBeUndefined();
  });

  test("a Project reopened while its first send is pending cannot send it twice", async () => {
    const runs = `/api/v1/threads/${THREAD}/runs`;
    for (const held of ["/api/v1/threads", runs]) {
      const server = backend();
      intercept(server, `POST ${held}`, (request, accept) => ({ ...accept(request), delay: RESPONSE_DELAY * 2 }));
      const { app } = await launch(server);
      const openProject = async () => {
        await app.press("label:Projects >> nth=0");
        await app.waitFor("Launch");
        await app.press("text:Launch >> nth=0");
        await app.waitFor("Project instructions");
      };
      await app.waitFor("What shall we work on today?");
      await openProject();
      await app.type("label:Message", "Plan the launch");
      await app.submit("label:Message");
      await until(app, "the held request", () => requestsTo(app, "POST", held).length === 1);
      await app.press("label:New conversation >> nth=0");
      await app.waitFor("What shall we work on today?");
      await openProject();
      await until(app, "the pending draft", () => app.value("label:Message") === "Plan the launch");
      const sendable = app.enabled("label:Send");
      await app.submit("label:Message");
      await app.wait(RESPONSE_DELAY * 2 + 500);

      expect(requestsTo(app, "POST", "/api/v1/threads")).toHaveLength(1);
      expect(requestsTo(app, "POST", runs)).toHaveLength(1);
      expect(sendable).toBe(false);
      expect(app.value("label:Message")).toBe("");
      expect(app.storage()[`ochi.draft.v1.project.${PROJECT}`]).toBeUndefined();
      expect(unknownRequests(app, server)).toEqual([]);
    }
  });

  test("a reopened Project composer retries a rejected first send and keeps a newer draft", async () => {
    const draftKey = `ochi.draft.v1.project.${PROJECT}`;
    const runs = `/api/v1/threads/${THREAD}/runs`;
    for (const rejected of [true, false]) {
      const server = backend();
      let first = true;
      intercept(server, `POST ${runs}`, (request, accept) => {
        if (!first) return accept(request);
        first = false;
        const response = rejected ? { status: 503, body: { code: "unavailable", message: "Try again" } } : accept(request);
        return { ...response, delay: RESPONSE_DELAY * 2 };
      });
      const { app } = await launch(server);
      const openProject = async () => {
        await app.press("label:Projects >> nth=0");
        await app.waitFor("Launch");
        await app.press("text:Launch >> nth=0");
        await app.waitFor("Project instructions");
      };
      await app.waitFor("What shall we work on today?");
      await openProject();
      await app.type("label:Message", "Plan the launch");
      await app.submit("label:Message");
      await until(app, "the held run", () => requestsTo(app, "POST", runs).length === 1);
      await app.press("label:New conversation >> nth=0");
      await app.waitFor("What shall we work on today?");
      await openProject();
      await until(app, "the pending draft", () => app.value("label:Message") === "Plan the launch");
      expect(app.enabled("label:Send")).toBe(false);
      if (!rejected) {
        await app.clear("label:Message");
        await app.type("label:Message", "Then the budget");
      }
      expect(app.enabled("label:Send")).toBe(false);
      await app.wait(RESPONSE_DELAY * 2 + 500);

      expect(app.enabled("label:Send")).toBe(true);
      if (rejected) {
        expect(app.value("label:Message")).toBe("Plan the launch");
        await app.submit("label:Message");
        await until(app, "the retried run", () => requestsTo(app, "POST", runs).length === 2);
      } else {
        expect(app.value("label:Message")).toBe("Then the budget");
        expect(app.storage()[draftKey]).toBe("Then the budget");
        expect(requestsTo(app, "POST", "/api/v1/threads")).toHaveLength(1);
        expect(requestsTo(app, "POST", runs)).toHaveLength(1);
      }
      expect(unknownRequests(app, server)).toEqual([]);
    }
  });

  test("a pending Project send does not block another Project or another account", async () => {
    const other = "22222222-2222-4222-8222-222222222223";
    const server = backend();
    const second = { ...project, id: other, name: "Orbit" };
    server.routes[`GET ${ORIGIN}/api/v1/projects`] = { body: { items: [project, second] } };
    server.routes[`GET ${ORIGIN}/api/v1/projects/${other}`] = { body: { ...second, threads: [], files: [] } };
    server.routes[`GET ${ORIGIN}/api/v1/projects/${other}/files`] = { body: { items: [] } };
    server.routes[`GET ${ORIGIN}/api/v1/threads?kind=direct&limit=25&project_id=${other}`] = { body: { items: [], next_cursor: null } };
    intercept(server, "POST /api/v1/threads", (request, accept) => ({ ...accept(request), delay: RESPONSE_DELAY * 6 }));
    // A second account on the same server, answering once `casey` is set.
    const member = { id: MEMBER, username: "casey", display_name: "Casey", role: "user", enabled: true, created_at: NOW };
    let casey = false;
    intercept(server, "GET /api/v1/auth/me", (request, ownSession) =>
      casey ? { body: { user: member, preferences: server.state.preferences, main_assistant_id: MAIN, bot_process_visible: false } } : ownSession(request),
    );
    server.routes[`POST ${ORIGIN}/api/v1/auth/logout`] = { status: 204 };
    const { app } = await launch(server);
    const openProject = async (name: string) => {
      await app.press("label:Projects >> nth=0");
      await app.waitFor(name);
      await app.press(`text:${name} >> nth=0`);
      await app.waitFor("Project instructions");
    };
    await app.waitFor("What shall we work on today?");
    await openProject("Launch");
    await app.type("label:Message", "Plan the launch");
    await app.submit("label:Message");
    await until(app, "the held thread", () => requestsTo(app, "POST", "/api/v1/threads").length === 1);

    await openProject("Orbit");
    await app.type("label:Message", "Map the orbit");
    expect(app.enabled("label:Send")).toBe(true);

    await app.press("label:Account menu");
    await app.press("text:Sign out");
    await app.waitFor("label:Username");
    casey = true;
    await app.type("label:Username", "casey");
    await app.type("label:Password", "correct-horse");
    await app.submit("label:Password");
    await app.waitFor("What shall we work on today?");
    expect(screen(app)).toContain("Casey");
    await openProject("Launch");
    await app.clear("label:Message");
    await app.type("label:Message", "Casey's own plan");
    expect(app.enabled("label:Send")).toBe(true);
  });

  test("a Project run that finishes before the full chat attaches settles from the head frame", async () => {
    const server = backend();
    const runs = `/api/v1/threads/${THREAD}/runs`;
    intercept(server, `POST ${runs}`, (request, accept) => {
      const accepted = accept(request);
      // The server is already done; no realtime frame about it will ever arrive.
      server.state.run = snapshot(COMPLETED, 3);
      server.state.runsById.set(RUN, server.state.run);
      server.state.messages = [
        ...server.state.messages,
        { id: "d0000000-0000-4000-8000-000000000002", thread_id: THREAD, run_id: RUN, role: "assistant", content: "Done during the handoff.", run_status: "completed", step_count: 0, has_reasoning: false, has_process: false, created_at: NOW },
      ];
      server.state.revision += 1;
      return accepted;
    });
    const { app } = await launch(server);
    await app.waitFor("What shall we work on today?");
    await app.press("label:Projects >> nth=0");
    await app.waitFor("Launch");
    await app.press("text:Launch >> nth=0");
    await app.waitFor("Project instructions");
    await app.type("label:Message", "Plan the launch");
    await app.submit("label:Message");
    // The run ended before the chat attached its stream: the head frame is what settles it.
    await serveHead(app, server);
    await until(app, "the settled reply", () => screen(app).includes("Done during the handoff.") && !app.shows("label:Stop current task"));
  });

  test("a run stream that cannot connect is retried and carries the run's frames", async () => {
    const server = backend();
    const prompt = "Verify the retry";
    const reply = "The retried stream finished.";
    const completed = snapshot(COMPLETED, 2, [{
      id: ITEM_TEXT, seq: 2, source_id: ITEM_TEXT, round_id: ROUND,
      state: "completed", kind: "text", phase: "final", text: reply,
    }]);
    const { app } = await launch(server);
    await app.waitFor("What shall we work on today?");
    // The server is unreachable for the first attempt, as an outage is.
    await app.host.send("sse-fail", { kind: "run", id: RUN, status: 503 });
    await app.type("label:Message", prompt);
    await app.submit("label:Message");
    await serveHead(app, server);
    await until(app, "the failed connection", () => streamSignals(app).some((s) => s.event === "failed" && s.kind === "run" && s.status === 503));
    await until(app, "the retried stream", () => streamOpens(app, "run", RUN).length === 1);

    server.state.run = completed;
    server.state.runsById.set(RUN, completed);
    server.state.revision += 1;
    await push(app, { type: "run_snapshot", snapshot: completed });
    await until(app, "the reply from the streamed snapshot", () => screen(app).includes(reply));
    await serveHead(app, server);

    expect(app.texts().filter((text) => text === prompt)).toHaveLength(1);
    expect(app.shows("label:Stop current task")).toBe(false);
    expect(unknownRequests(app, server)).toEqual([]);
  });

  test("a run that completes while its stream is down settles after reconnecting", async () => {
    const server = backend();
    server.state.threads = [thread("Launch planning", true)];
    const { app } = await launch(server);
    await app.waitFor("text:Launch planning >> nth=0");
    await app.press("text:Launch planning >> nth=0");
    await app.waitFor("Memory · On");
    await app.type("label:Message", "Plan the launch");
    await app.submit("label:Message");
    await serveHead(app, server);
    await until(app, "the run stream", () => streamOpens(app, "run", RUN).length === 1);
    server.state.run = snapshot({ phase: "running" }, 2);
    server.state.runsById.set(RUN, server.state.run);
    await push(app, { type: "run_snapshot", snapshot: server.state.run });
    await until(app, "the live run", () => app.shows("label:Stop current task"));

    await drop(app, "run", RUN);
    server.state.messages = [
      ...server.state.messages,
      { id: "d0000000-0000-4000-8000-000000000002", thread_id: THREAD, run_id: RUN, role: "assistant", content: "Done while offline.", run_status: "completed", step_count: 0, has_reasoning: false, has_process: false, created_at: NOW },
    ];
    server.state.run = snapshot(COMPLETED, 3);
    server.state.runsById.set(RUN, server.state.run);
    server.state.revision += 1;
    // The app reconnects where it left off, and the run's end arrives as its own state and the
    // thread's new head.
    await serveRun(app, server.state.run!);
    await until(app, "the run reconnection", () => streamOpens(app, "run", RUN).length === 2);
    expect(streamOpens(app, "run", RUN)[1].after_seq).toBe(2);
    await serveHead(app, server);
    await until(app, "the settled run", () => screen(app).includes("Done while offline.") && !app.shows("label:Stop current task"));
  });

  test("a Bot run completed while its stream is silent refreshes sidebar activity", async () => {
    const server = backend();
    const reply = "The Bot finished while realtime was silent.";
    const botDetail = { ...bot, direct_thread_id: THREAD };
    const activeThread = { ...thread("Atlas", true), kind: "bot_direct", assistant_id: BOT };
    const savedReply = (content: string, status: string) => ({
      id: "d0000000-0000-4000-8000-000000000001",
      thread_id: THREAD, role: "assistant", run_id: RUN, sender_assistant_id: BOT,
      content, run_status: status, step_count: 0, has_reasoning: false, has_process: false, created_at: NOW,
    });
    server.state.run = snapshot({ phase: "running" }, 1);
    server.state.messages = [savedReply("", "running")];
    server.routes[`GET ${ORIGIN}/api/v1/bots`] = () => ({ body: { items: [{
      ...botDetail,
      ...(server.state.run?.phase === COMPLETED ? { last_message_preview: "Completed Bot reply" } : { run_status: "running" }),
    }] } });
    server.routes[`GET ${ORIGIN}/api/v1/bots/${BOT}`] = { body: botDetail };
    const activeHead = () => ({
      thread: activeThread,
      latest_run: { run_id: RUN, seq: server.state.run?.seq, status: server.state.run?.phase === COMPLETED ? "completed" : "running", updated_at: NOW },
      history_revision: `h${server.state.revision}`,
      queue_revision: "q1",
      bot_runs: [],
    });
    const { app } = await launch(server);
    await serveHead(app, server, activeHead());
    await serveRun(app, server.state.run!);
    await app.press("label:Atlas");
    await app.waitFor("label:Manage Atlas");
    await until(app, "the active run snapshot", () => app.shows("label:Stop current task"));

    server.state.run = snapshot(COMPLETED, 2);
    server.state.messages = [savedReply(reply, "completed")];
    server.state.revision += 1;
    await serveHead(app, server, activeHead());
    await app.waitFor(reply);
    await app.waitFor("Completed Bot reply");
    expect(unknownRequests(app, server)).toEqual([]);
  });

  test("Bot reply metadata keeps run duration when bot process visibility is disabled", async () => {
    const server = backend();
    const botDetail = { ...bot, direct_thread_id: THREAD };
    const activeThread = { ...thread("Atlas", true), kind: "bot_direct", assistant_id: BOT };
    const olderRunId = "c0000000-0000-4000-8000-000000000099";
    server.routes[`GET ${ORIGIN}/api/v1/bots`] = { body: { items: [botDetail] } };
    server.routes[`GET ${ORIGIN}/api/v1/bots/${BOT}`] = { body: botDetail };
    const populatedHead = {
      thread: activeThread,
      latest_run: { run_id: RUN, seq: 3, status: "completed", updated_at: NOW },
      history_revision: "h1",
      queue_revision: "q1",
      bot_runs: [],
    };
    server.state.messages = [
      {
        id: "d0000000-0000-4000-8000-000000000001",
        thread_id: THREAD, role: "assistant", run_id: RUN, sender_assistant_id: BOT,
        content: "Current Bot reply", model_name: "Sonnet", effort: "high",
        run_status: "completed", run_duration_ms: 4000, step_count: 1,
        has_reasoning: true, has_process: true, created_at: NOW,
      },
      {
        id: "d0000000-0000-4000-8000-000000000002",
        thread_id: THREAD, role: "assistant", run_id: olderRunId, sender_assistant_id: BOT,
        content: "Older Bot reply", model_name: "Haiku", effort: "low",
        run_status: "completed", step_count: 0,
        has_reasoning: false, has_process: false, created_at: NOW,
      },
    ];
    server.state.runsById.set(RUN, {
      ...snapshot(COMPLETED, 3, [
        { id: ITEM_REASONING, seq: 1, source_id: ITEM_REASONING, round_id: ROUND, state: "completed", kind: "reasoning", reasoning_kind: "summary", text: "Hidden bot reasoning" },
        { id: ITEM_TEXT, seq: 2, source_id: ITEM_TEXT, round_id: ROUND, state: "completed", kind: "text", phase: "final", text: "Current Bot reply" },
      ]),
      updated_at: new Date(Date.parse(NOW) + 4000).toISOString(),
    });

    const { app } = await launch(server);
    await serveHead(app, server, populatedHead);
    await app.press("label:Atlas");
    await app.waitFor("Current Bot reply");
    await app.waitFor("Older Bot reply");
    expect(app.shows("Sonnet · High · 4s")).toBe(true);
    expect(app.shows("Haiku · Low")).toBe(true);
    expect(app.shows("Hidden bot reasoning")).toBe(false);
    expect(app.shows("Thought")).toBe(false);
    expect(app.shows("Process")).toBe(false);
    expect(unknownRequests(app, server)).toEqual([]);
  });

  test("the process card follows live workspace queue samples", async () => {
    const server = backend();
    const { app } = await launch(server);
    await app.waitFor("What shall we work on today?");
    await app.type("label:Message", "Wait for the fixture workspace");
    await app.submit("label:Message");
    await serveHead(app, server);
    await until(app, "the run stream", () => streamOpens(app, "run", RUN).length === 1);

    const sample = (ahead: number, activeWaitMs: number) => ({
      id: ITEM_TOOL, seq: 2, source_id: "fixture-workspace", round_id: ROUND,
      state: "streaming", kind: "tool", name: "files_write", status: "running",
      output: JSON.stringify({ status: "waiting", executed: false, resource: "project",
        request_id: "resource-3", waiting_ahead: ahead, active_wait_ms: activeWaitMs,
        observed_at: new Date().toISOString() }),
    });
    const phase = { phase: "waiting_resource", resource: "project" };
    await push(app, { type: "run_snapshot", snapshot: snapshot(phase, 3, [sample(1, 5000)]) });
    await app.waitFor("1 request ahead");
    expect(app.shows("Waited")).toBe(true);
    expect(app.shows("5s")).toBe(true);
    expect(app.shows("First come, first served. Continues automatically when the workspace is free.")).toBe(true);

    await push(app, { type: "item_updated", run_id: RUN, seq: 4, item: sample(0, 6000) });
    await app.waitFor("You're next");
    await push(app, { type: "run_phase_changed", run_id: RUN, thread_id: THREAD, seq: 5,
      phase: { phase: "running" }, updated_at: NOW });
    await until(app, "the live workspace wait to end", () => !app.shows("You're next"));
  });

  test("multi-turn conversation keeps every user prompt and assistant reply distinct and un-duplicated", async () => {
    const server = backend();
    server.state.threads = [thread("Multi-turn QA", true)];
    const { app } = await launch(server);
    await app.waitFor("text:Multi-turn QA >> nth=0");
    await app.press("text:Multi-turn QA >> nth=0");
    await app.waitFor("Memory · On");

    const turns = [
      { prompt: "First turn prompt", reply: "Demo reply for turn one" },
      { prompt: "Second turn prompt", reply: "Demo reply for turn two" },
      { prompt: "Third turn prompt", reply: "Demo reply for turn three" },
    ];

    for (let i = 0; i < turns.length; i += 1) {
      const { prompt, reply } = turns[i];
      await app.type("label:Message", prompt);
      await app.submit("label:Message");
      await until(app, `turn ${i + 1} POST`, () => requestsTo(app, "POST", `/api/v1/threads/${THREAD}/runs`).length === i + 1);

      const runId = server.state.run!.run_id;
      await serveHead(app, server);
      await until(app, `turn ${i + 1} run stream`, () => streamOpens(app, "run", runId).length === 1);
      const textItemId = `b0000000-0000-4000-8000-${String(i + 10).padStart(12, "0")}`;
      const completedItem = { id: textItemId, seq: 3, source_id: textItemId, round_id: ROUND, state: "completed", kind: "text", phase: "final", text: reply };
      const doneSnap = snapshot(COMPLETED, 4, [completedItem], runId);
      const msgFetchesBefore = requestsTo(app, "GET", `/api/v1/threads/${THREAD}/messages?limit=200`).length;
      server.state.run = doneSnap;
      server.state.runsById.set(runId, doneSnap);
      server.state.messages = [
        ...server.state.messages,
        { id: `d0000000-0000-4000-8000-${String((i + 1) * 2).padStart(12, "0")}`, thread_id: THREAD, run_id: runId, role: "assistant", content: reply, run_status: "completed", step_count: 0, has_reasoning: false, has_process: false, created_at: NOW },
      ];
      server.state.revision += 1;

      await push(app, { type: "run_snapshot", snapshot: snapshot({ phase: "running" }, 2, [], runId) });
      await push(app, { type: "item_started", run_id: runId, seq: 3, item: { ...completedItem, state: "streaming" } });
      await push(app, { type: "run_phase_changed", run_id: runId, thread_id: THREAD, seq: 4, phase: COMPLETED, updated_at: NOW });
      // The run's end changed the history: the server pushes the thread's new head.
      await serveHead(app, server);
      await until(app, `turn ${i + 1} history refresh`, () => requestsTo(app, "GET", `/api/v1/threads/${THREAD}/messages?limit=200`).length > msgFetchesBefore);
      await until(app, `turn ${i + 1} reply`, () => screen(app).includes(reply));

      const texts = app.texts();
      for (let j = 0; j <= i; j += 1) {
        const expectedPrompt = turns[j].prompt;
        const expectedReply = turns[j].reply;
        expect(texts.filter((entry) => entry === expectedPrompt)).toHaveLength(1);
        expect(texts.filter((entry) => entry.includes(expectedReply))).toHaveLength(1);
      }
    }
    expect(unknownRequests(app, server)).toEqual([]);
  });

  test("the conversation memory choice sticks before the first message", async () => {
    const server = backend();
    const { app } = await launch(server);
    await app.waitFor("Memory · On");
    await app.press("label:Conversation memory");
    await app.press("text:Off");
    await app.wait(300);
    expect(screen(app)).toContain("Memory · Off");
  });

  test("signing out ends the chat's event stream and does not reopen it", async () => {
    const server = backend();
    server.state.threads = [thread("Launch planning", true)];
    server.routes[`POST ${ORIGIN}/api/v1/auth/logout`] = { status: 204 };
    const { app } = await launch(server);
    await app.waitFor("text:Launch planning >> nth=0");
    await app.press("text:Launch planning >> nth=0");
    await until(app, "the chat's stream", () => streamOpens(app, "thread", THREAD).length === 1);

    await app.press("label:Account menu");
    await app.press("text:Sign out");
    await app.waitFor("label:Username");
    await until(app, "the stream's end", () =>
      streamSignals(app).some((s) => s.event === "end" && s.kind === "thread" && s.id === THREAD));
    const opened = streamOpens(app).length;
    // Nothing reconnects for the account that left.
    await app.wait(1000);
    expect(streamOpens(app)).toHaveLength(opened);
    expect(unknownRequests(app, server)).toEqual([]);
  });
});

// ── Navigation across wired routes ───────────────────────────────────────────

describe("navigation", () => {
  test("Computer cancels its own queued takeover using the server ticket", async () => {
    const server = backend();
    const statePath = `/api/v1/computer/state?assistant_id=${MAIN}`;
    const takeoverPath = "/api/v1/computer/control";
    const cancelPath = `${takeoverPath}/cancel`;
    const status = { available: true, control_enabled: false, view_only: true, owner_run_id: RUN };
    let attempt: string | undefined;
    server.routes[`GET ${ORIGIN}${statePath}`] = { body: status };
    server.routes[`POST ${ORIGIN}/api/v1/auth/webview`] = { status: 204 };
    server.routes[`POST ${ORIGIN}${takeoverPath}`] = (request: Request) => {
      attempt = JSON.parse(request.body ?? "{}").control_id;
      return { status: 409, delay: 3000, body: { code: "computer_wait_cancelled", message: "Cancelled" } };
    };
    server.routes[`GET ${ORIGIN}${statePath}&control_id=*`] = (request: Request) => ({
      body: { ...status, queue: attempt && new URL(request.url).searchParams.get("control_id") === attempt
        ? { request_id: "resource-17", waiting_ahead: 2, active_wait_ms: 8000, observed_at: new Date().toISOString() }
        : undefined },
    });
    server.routes[`POST ${ORIGIN}${cancelPath}`] = () => {
      attempt = undefined;
      return { status: 204 };
    };

    const { app } = await launch(server);
    await app.waitFor("What shall we work on today?");
    await app.press("label:Computer >> nth=0");
    await app.press("label:Take control");
    await app.waitFor("2 requests ahead");
    expect(app.shows("Waited")).toBe(true);
    expect(app.shows("8s")).toBe(true);
    await app.press("label:Cancel waiting >> nth=0");
    await app.waitFor("label:Take control");
    const [takeover] = bodies(app, "POST", takeoverPath);
    expect(bodies(app, "POST", cancelPath)).toEqual([{
      assistant_id: MAIN, control_id: takeover.control_id, request_id: "resource-17",
    }]);
    expect(requestsTo(app, "POST", `/api/v1/runs/${RUN}/cancel`)).toHaveLength(0);
    expect(app.shows("2 requests ahead")).toBe(false);
  });

  test("opens a project PDF from the compact drawer and reads its pages", async () => {
    const server = backend();
    let pdf = "%PDF-1.4\n";
    const offsets = [0];
    const contentStream = (operators: string) => `<< /Length ${operators.length} >>\nstream\n${operators}endstream`;
    for (const object of [
      "<< /Type /Catalog /Pages 2 0 R >>",
      "<< /Type /Pages /Count 2 /Kids [3 0 R 4 0 R] >>",
      "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 250] /Contents 5 0 R >>",
      "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 400] /Contents 6 0 R >>",
      contentStream("0 0 0 rg 20 20 40 80 re f\n"),
      contentStream("0.5 0 0 rg 40 20 100 125 re f\n"),
    ]) {
      const index = offsets.length;
      offsets.push(pdf.length);
      pdf += `${index} 0 obj\n${object}\nendobj\n`;
    }
    const xref = pdf.length;
    pdf += `xref\n0 ${offsets.length}\n0000000000 65535 f \n`;
    pdf += offsets.slice(1).map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("");
    pdf += `trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
    let response: "valid" | "invalid" | "oversized" = "valid";
    server.routes[`GET ${ORIGIN}${artifact.url}`] = () => ({
      headers: response === "oversized"
        ? { "Content-Type": "application/pdf", "Content-Length": "25165825" }
        : { "Content-Type": "application/pdf" },
      body: response === "invalid" ? "<html>Sign in</html>" : pdf,
    });

    const { app } = await launch(server, { platform: "ios", width: 390, bearer: true, nativeToken: TOKEN });
    await app.waitFor("What shall we work on today?");
    await app.press("label:Open sidebar");
    await app.press("label:Projects >> nth=0");
    await app.press("text:Launch >> nth=0");
    await app.press("text:Project files");
    await app.press("label:Open plan.pdf");
    await app.waitFor("label:Page 1");
    await app.waitFor("text:1 / 2");
    await app.press("label:Next page");
    await app.waitFor("label:Page 2");
    await app.waitFor("text:2 / 2");
    await app.press("label:Zoom in");
    await app.press("label:Fit width");
    await app.press("label:Close file");
    expect(requestsTo(app, "GET", artifact.url)).toHaveLength(1);
    const request = requestsTo(app, "GET", artifact.url)[0];
    expect(Object.entries(request.headers).some(([name, value]) =>
      name.toLowerCase() === "authorization" && value === `Bearer ${TOKEN}`)).toBe(true);

    response = "invalid";
    await app.press("label:Open plan.pdf");
    await app.waitFor("Could not preview this file");
    response = "oversized";
    await app.press("text:Retry");
    await app.waitFor("This file is large. Download it to view.");
    response = "valid";
    await app.press("text:Retry");
    await app.waitFor("label:Page 1");
    expect(requestsTo(app, "GET", artifact.url)).toHaveLength(4);
  });

  test("opens Bots, Projects and Routines from the sidebar and acts on each", async () => {
    const server = backend();
    const { app } = await launch(server);
    await app.waitFor("What shall we work on today?");

    await app.press("label:Bots >> nth=0");
    await app.waitFor("Reads my inbox");

    await app.press("label:Projects >> nth=0");
    await app.waitFor("Launch");
    await app.press("text:Launch >> nth=0");
    // The project's instructions stay behind their own disclosure on this page.
    await app.waitFor("Project instructions");
    await app.press("text:Project instructions");
    await app.waitFor("Ship the release");

    // A Project's own conversation list is a separate, project-filtered page.
    const projectPage = `/api/v1/threads?kind=direct&limit=25&project_id=${PROJECT}`;
    await app.waitUntil(() => requestsTo(app, "GET", projectPage).length > 0);
    expect(requestsTo(app, "GET", projectPage)[0].url).toContain(`project_id=${PROJECT}`);
    await app.press("text:Project files");
    await app.waitFor("plan.pdf");
    await app.press("label:Bot access");
    await app.waitFor("role:switch");
    await app.press("role:switch");
    const grant = `/api/v1/bots/${BOT}/projects/${PROJECT}/files/${ARTIFACT}`;
    await app.waitUntil(() => requestsTo(app, "PUT", grant).length === 1);
    expect(bodies(app, "PUT", grant)[0]).toEqual({ enabled: true });
    await app.keyboard.press("escape");

    await app.press("label:Scheduled tasks >> nth=0");
    await app.waitFor("Morning brief");
    // Scheduled tasks belong to the account's main assistant.
    expect(requestsTo(app, "GET", `/api/v1/routines?assistant_id=${MAIN}`).length).toBeGreaterThan(0);
    await app.press("label:View Morning brief");
    await app.waitFor("Execution history");
    await app.press("label:Back to tasks");
    await app.press("label:Run Morning brief now");
    await app.waitUntil(() => requestsTo(app, "POST", `/api/v1/routines/${ROUTINE}/run`).length === 1);
    expect(unknownRequests(app, server)).toEqual([]);
  });

  test("deletes a memory, undoes it, and lets the six second window close", async () => {
    const server = backend();
    const { app } = await launch(server, { clock: true });
    await app.waitFor("What shall we work on today?");
    // Memory is a Settings section, not a sidebar destination.
    expect(app.shows("label:Memory >> nth=0")).toBe(false);
    await app.press("label:Account menu");
    await app.press("text:Settings");
    await app.waitFor("Settings categories");
    await app.press("role:tab[Memory]");
    await app.waitFor("Prefers short replies");

    await app.press("label:Delete memory");
    await app.waitFor("Memory deleted");
    expect(screen(app)).not.toContain("Prefers short replies");
    expect(requestsTo(app, "DELETE", `/api/v1/memories/${MEMORY}`)).toHaveLength(1);

    await app.press("Undo");
    await app.waitFor("Prefers short replies");
    expect(requestsTo(app, "POST", `/api/v1/memories/${MEMORY}/restore`)).toHaveLength(1);
    expect(screen(app)).not.toContain("Memory deleted");

    await app.press("label:Delete memory");
    await app.waitFor("Memory deleted");
    await app.clock?.runFor(5000);
    expect(screen(app)).toContain("Undo");
    await app.clock?.runFor(1500);
    expect(screen(app)).not.toContain("Memory deleted");
    expect(screen(app)).not.toContain("Prefers short replies");
    expect(requestsTo(app, "POST", `/api/v1/memories/${MEMORY}/restore`)).toHaveLength(1);
    expect(unknownRequests(app, server)).toEqual([]);
  });

  test("Settings is a desktop dialog that switches Look, language and canvas live", async () => {
    const server = backend();
    const { app } = await launch(server);
    await app.waitFor("What shall we work on today?");

    const openSettings = async () => {
      await app.press("label:Account menu");
      await app.press("text:Settings");
    };
    await openSettings();
    // A modal desktop dialog: one pane with the section list and the general page together.
    await app.waitFor("Settings categories");
    expect(app.shows("label:Close")).toBe(true);
    expect(app.shows("label:Back")).toBe(false);
    // It is a modal panel over the chat: inset from both edges, with the chat behind it.
    const panel = app.layout("text:General >> nth=1");
    expect(panel).toBeDefined();
    expect(panel!.x).toBeGreaterThan(0);
    expect(panel!.x + panel!.width).toBeLessThan(1280);
    const scrim = app.layout("id:settings-scrim");
    expect(scrim?.width).toBe(1280);
    for (const section of ["General", "Appearance", "Models", "Memory", "Plugins", "Data & privacy", "Account"]) {
      expect(screen(app)).toContain(section);
    }

    // Language applies immediately, to the shell as well as the page, through
    // PATCH /api/v1/preferences.
    await app.press("role:combobox[Language]");
    await app.press("text:简体中文");
    await app.waitUntil(() => requestsTo(app, "PATCH", "/api/v1/preferences").length === 1);
    expect(bodies(app, "PATCH", "/api/v1/preferences")[0]).toEqual({ language: "zh-CN" });
    // The change reaches the server as the language of the requests that follow it.
    expect(requestsTo(app, "PATCH", "/api/v1/preferences")[0].headers["accept-language"]).toBe("zh-CN");
    await app.waitFor("通用");
    expect(screen(app)).not.toContain("General");
    // The locale travels on every request that follows: the server hears it without a frame of its own.
    await app.press("role:combobox[语言]");
    await app.press("text:English");
    await app.waitFor("General");
    expect(screen(app)).not.toContain("通用");

    // The composer combination is a device preference: applied live, persisted locally, never
    // PATCHed.
    const patches = requestsTo(app, "PATCH", "/api/v1/preferences").length;
    await app.press("role:tab[Cmd/Ctrl Enter]");
    await app.waitUntil(() => app.storage()["assistant.sendkey.v1"] === "mod");
    expect(requestsTo(app, "PATCH", "/api/v1/preferences")).toHaveLength(patches);

    // Look and canvas are device preferences: applied live and persisted locally, never PATCHed.
    // Mono and Quiet resolve different foreground ink, which `spanStyle` reads off a settings row.
    const lookOf = () => JSON.parse(app.storage()["ochi.uiPrefs"] ?? "{}").look;
    await app.press("role:tab[Appearance]");
    await app.waitFor("Text size");
    const monoInk = app.spanStyle("text:Text size").color;
    await app.press("role:tab[Quiet]");
    await app.waitUntil(() => lookOf() === "quiet");
    const quietInk = app.spanStyle("text:Text size").color;
    expect(quietInk).not.toBe(monoInk);
    await app.press("role:tab[Mono]");
    await app.waitUntil(() => lookOf() === "mono");
    expect(app.spanStyle("text:Text size").color).toBe(monoInk);
    // Web defaults to the Paper sheet and offers Flat.
    expect(app.storage()["assistant.canvas.v1"] ?? "paper").toBe("paper");
    await app.press("role:tab[Flat]");
    await app.waitUntil(() => app.storage()["assistant.canvas.v1"] === "flat");
    await app.press("role:tab[Paper]");
    await app.waitUntil(() => app.storage()["assistant.canvas.v1"] === "paper");
    expect(requestsTo(app, "PATCH", "/api/v1/preferences")).toHaveLength(patches);

    await app.press("label:Close");
    await app.waitFor("What shall we work on today?");
    expect(app.shows("Settings categories")).toBe(false);
    expect(unknownRequests(app, server)).toEqual([]);
  });

  test("the admin console keeps one pane, with Models under Providers, and serves Users and System", async () => {
    const server = backend();
    const { app } = await launch(server);
    await app.waitFor("What shall we work on today?");
    await app.press("label:Account menu");
    await app.press("text:Administration");

    await app.waitFor("Primary provider");
    expect(screen(app)).toContain("Key configured");
    await app.press("label:Test provider connection");
    await app.waitUntil(() => requestsTo(app, "POST", `/api/v1/admin/providers/${PROVIDER}/test`).length === 1);
    await app.waitFor("text:Connected successfully · Models: 3");

    // Models sits under Providers in the one admin sidebar, not as its own section.
    const sections = ["Model providers", "Web search", "Speech", "Plugins", "Users", "Workspaces", "Run records", "Request diagnostics", "System"];
    for (const section of sections) expect(screen(app)).toContain(section);
    expect(app.shows("role:tab[Models] >> nth=0")).toBe(false);

    await app.waitFor("2/2 models");
    expect(app.accessibility("label:2/2 models")?.expanded).toBe(true);
    await app.press("label:2/2 models");
    expect(app.accessibility("label:2/2 models")?.expanded).toBe(false);
    await app.press("label:2/2 models");
    expect(app.accessibility("label:2/2 models")?.expanded).toBe(true);
    await app.waitFor("Fast model");
    for (const text of ["Fast model", "Deep model"]) expect(screen(app)).toContain(text);
    await app.press("label:Order and default model");
    await app.press("label:Move Fast model down");
    await app.press("role:button[Save]");
    await app.waitUntil(() => requestsTo(app, "PUT", "/api/v1/admin/models/order").length === 1);
    expect(bodies(app, "PUT", "/api/v1/admin/models/order")[0]).toEqual({
      model_ids: [MODEL_B, MODEL_A],
      default_model_id: MODEL_A,
    });

    await app.press("role:tab[Speech]");
    await app.waitFor("Characters per request");
    await app.clear("label:Characters per request");
    await app.type("label:Characters per request", "2001");
    await app.waitFor("Set the characters per request to a whole number between 1 and 2000.");
    expect(requestsTo(app, "PATCH", "/api/v1/admin/settings")).toHaveLength(0);

    await app.press("role:tab[Users]");
    await app.waitFor("Casey");
    await app.press("label:Edit user Casey");
    await app.press("text:Disable");
    await app.waitUntil(() => requestsTo(app, "PATCH", `/api/v1/admin/users/${MEMBER}`).length === 1);
    expect(bodies(app, "PATCH", `/api/v1/admin/users/${MEMBER}`)[0]).toEqual({ enabled: false });

    await app.press("role:tab[System]");
    await app.waitFor("Software update");
    await app.waitFor("Online updates need a release build");
    expect(screen(app)).toContain("9.8.7-qa");
    expect(screen(app)).toContain("Auxiliary models");
    expect(requestsTo(app, "GET", "/api/v1/admin/settings").length).toBeGreaterThan(0);
    await app.press("label:Back to chat");
    await app.waitFor("What shall we work on today?");
    expect(unknownRequests(app, server)).toEqual([]);
  });

  test("the admin catalog previews and applies a chosen reference, then refreshes a provider", async () => {
    const server = backend();
    const prefix = "/api/v1/admin";
    const modelPath = `${prefix}/models/${MODEL_A}`;
    const refreshPath = `${prefix}/providers/${PROVIDER}/metadata/refresh`;
    const saved = { ...server.state.models[0], structured_output: true, supports_tools: false, supports_vision: true, context_window: 96000 };
    const reference = { id: "fixture-chat", provider_id: "fixture", name: "Fixture Chat", limit: { context: 96000 } };
    const resolve = `${prefix}/catalog/resolve?provider_id=${PROVIDER}&model=fast-model&model_id=${MODEL_A}`;
    server.routes[`GET ${ORIGIN}${prefix}/providers`] = { body: { items: [{ ...provider, catalog_provider_id: "fixture" }] } };
    server.routes[`GET ${ORIGIN}${prefix}/catalog/providers`] = { body: [{ id: "fixture", name: "Fixture directory", model_count: 1 }] };
    for (const query of ["", "chat"]) {
      server.routes[`GET ${ORIGIN}${prefix}/catalog/models?provider=fixture&q=${query}`] = { body: [reference] };
    }
    server.routes[`GET ${ORIGIN}${resolve}`] = { body: { matched: false } };
    server.routes[`GET ${ORIGIN}${resolve}&catalog_provider_id=fixture&catalog_model_id=fixture-chat`] = {
      body: { matched: true, reference, capabilities: { ...saved, supports_tools: true } },
    };
    server.routes[`PATCH ${ORIGIN}${modelPath}`] = { body: { ...saved, catalog: reference } };
    server.routes[`POST ${ORIGIN}${refreshPath}`] = { body: { matched: 1, unmatched: 1 } };

    const { app } = await launch(server);
    await app.waitFor("What shall we work on today?");
    await app.press("label:Account menu");
    await app.press("text:Administration");
    await app.waitFor("2/2 models");
    if (!app.shows("label:Fast model")) await app.press("text:2/2 models");
    await app.press("label:Fast model");
    await app.press("role:button[Match automatically]");
    await app.waitFor("Model not found in catalog");
    await app.press("role:button[Browse catalog]");
    await app.waitFor("Fixture directory");
    await app.type("label:Search catalog models", "chat");
    await app.waitUntil(() => requestsTo(app, "GET", `${prefix}/catalog/models?provider=fixture&q=chat`).length === 1);
    await app.press("label:Fixture Chat · fixture-chat");
    await app.waitFor("fixture · fixture-chat");
    expect(requestsTo(app, "PATCH", modelPath)).toHaveLength(0);
    await app.press("role:switch[Tool calling]");
    await app.press("role:button[Save]");
    await app.waitUntil(() => requestsTo(app, "PATCH", modelPath).length === 1);
    expect(bodies(app, "PATCH", modelPath)[0]).toEqual({
      supports_tools: false,
      catalog_selection: { mode: "selected", catalog_provider_id: "fixture", catalog_model_id: "fixture-chat" },
    });
    await app.press("role:button[Update metadata]");
    await app.waitFor("Models matched: 1 · Not listed: 1");
    expect(requestsTo(app, "POST", refreshPath)).toHaveLength(1);
    expect(unknownRequests(app, server)).toEqual([]);
  });

  test("providers restore persisted last_test status, model count, latency and timestamp on load", async () => {
    const server = backend();
    server.routes[`GET ${ORIGIN}/api/v1/admin/providers`] = {
      status: 200,
      body: {
        items: [{
          id: PROVIDER,
          name: "Primary provider",
          protocol: "open_ai",
          base_url: "https://api.example.com/v1",
          enabled: true,
          has_api_key: true,
          header_names: [],
          timeout_seconds: 60,
          discover_models: true,
          allow_no_key: false,
          catalog_provider_id: "openai",
          last_test: {
            ok: true,
            status: 200,
            model_count: 5,
            latency_ms: 42,
            checked_at: "2026-12-09T12:00:00Z",
          },
        }],
      },
    };
    const { app } = await launch(server);
    await app.waitFor("What shall we work on today?");
    await app.press("label:Account menu");
    await app.press("text:Administration");
    await app.waitFor("Primary provider");
    await app.waitUntil(() => screen(app).includes("Connected successfully · Models: 5 · 42 ms"));
  });
});

// ── Responsive layout ────────────────────────────────────────────────────────

describe("responsive layout", () => {
  test("the account name returns when the desktop sidebar expands after opening the compact drawer", async () => {
    const { app } = await launch(backend(), { width: 1280, height: 800, platform: "web" });
    const accountName = "id:sidebar-account-name";
    await app.waitFor(accountName);
    const original = app.layout(accountName);
    await app.press("label:Collapse sidebar");
    await app.setViewport(390, 844);
    await app.press("label:Open sidebar");
    await app.waitFor(accountName);
    await app.setViewport(1280, 800);
    await app.keyboard.press("mod+b");
    await app.waitFor(accountName);
    expect(app.texts()).toContain("Brian");
    expect(app.layout(accountName)?.width).toBe(original?.width);
  });

  test("wide desktop keeps a persistent sidebar; a compact phone uses a drawer", async () => {
    const server = backend();
    const { app } = await launch(server, { width: 1280, height: 800 });
    await app.waitFor("What shall we work on today?");
    expect(app.shows("label:Resize sidebar")).toBe(true);
    expect(app.shows("label:Account menu")).toBe(true);
    expect(app.shows("label:Open sidebar")).toBe(false);
    await app.type("label:Message", "keep me");

    await app.setViewport(390, 844);
    await app.waitFor("label:Open sidebar");
    expect(app.shows("label:Resize sidebar")).toBe(false);
    expect(app.shows("label:Account menu")).toBe(false);
    expect(app.value("label:Message")).toBe("keep me");
    const composer = app.layout("label:Message");
    expect(composer?.x ?? -1).toBeGreaterThanOrEqual(0);
    expect((composer?.x ?? 0) + (composer?.width ?? 0)).toBeLessThanOrEqual(390);
    const send = app.layout("label:Send")!;
    expect(send.x + send.width).toBeLessThanOrEqual(390);
  });

  test("a phone-sized launch opens destinations from the drawer, whose account is at the top", async () => {
    const server = backend();
    const { app } = await launch(server, { width: 390, height: 844, platform: "ios" });
    await app.waitFor("What shall we work on today?");
    expect(app.shows("label:Account menu")).toBe(false);

    await app.press("label:Open sidebar");
    await app.waitFor("label:Account options");
    // The Expo drawer leads with the account, then Bots, Scheduled tasks, Projects and Computer.
    const order = ["label:Account options", "label:Bots >> nth=0", "label:Scheduled tasks >> nth=0", "label:Projects >> nth=0", "label:Computer >> nth=0"];
    const ys = order.map((selector) => app.layout(selector)?.y ?? -1);
    expect(ys.every((y) => y >= 0)).toBe(true);
    expect([...ys].sort((a, b) => a - b)).toEqual(ys);
    // The footer holds Settings, Search then New chat, below the conversation list.
    const footer = ["label:Settings", "label:Search chats", "label:New chat >> nth=0"].map((selector) => app.layout(selector));
    expect(footer.every((box) => box !== null)).toBe(true);
    const footerYs = footer.map((box) => box!.y);
    expect([...footerYs].sort((a, b) => a - b)).toEqual(footerYs);
    expect(footerYs[0]).toBeGreaterThan(ys[ys.length - 1]);

    await app.press("label:Bots >> nth=0");
    await app.waitFor("Reads my inbox");
    // Choosing a destination closes the drawer.
    expect(app.shows("label:Account options")).toBe(false);
    expect(unknownRequests(app, server)).toEqual([]);
  });

  test("compact settings are nested pages reached from Settings in the drawer", async () => {
    const server = backend();
    const { app } = await launch(server, { width: 390, height: 844, platform: "ios" });
    await app.waitFor("What shall we work on today?");
    await app.press("label:Open sidebar");
    await app.press("label:Settings");

    // The root page lists the destinations and closes with an X, one page at a time.
    await app.waitFor("label:Close settings");
    for (const title of ["Language", "Appearance", "Models", "Plugins", "Memory", "Data & privacy"]) {
      expect(app.shows(`text:${title}`)).toBe(true);
    }

    // Memory lives in Settings with its kind/scope filters.
    await app.press("text:Memory");
    await app.waitFor("Prefers short replies");
    expect(app.shows("label:Close settings")).toBe(false);
    expect(app.shows("label:Back")).toBe(true);
    await app.press("label:Back");
    await app.waitFor("label:Close settings");
    expect(app.shows("Prefers short replies")).toBe(false);

    // Another destination drills into its own page and back out to the root.
    await app.press("text:Data & privacy");
    await app.waitFor("Export memories");
    expect(app.shows("label:Close settings")).toBe(false);
    await app.press("label:Back");
    await app.waitFor("label:Close settings");
    expect(app.shows("Export memories")).toBe(false);
    await app.press("label:Close settings");
    await app.waitFor("label:Account options");
    await app.press("label:Close sidebar");
    await app.waitFor("What shall we work on today?");
    expect(unknownRequests(app, server)).toEqual([]);
  });
});
