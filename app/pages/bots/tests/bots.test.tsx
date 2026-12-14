import { describe, expect, open, test } from "nsh/test";

const ORIGIN = "http://localhost:8080";
// Where `fakeEvents.ts` records the streams' connections: it must match that file's `SIGNALS`.
const SIGNALS = "https://sse.ochi.test/signals";
const ENTRY = "App.tsx";

// `SecureAuth` reads a private token file through the host data directory, which the headless runner
// cannot answer, so these tests use cookie auth (as the web build does).

const USER = "99999999-9999-4999-8999-999999999999";
const MAIN = "00000000-0000-4000-8000-000000000001";
const BOT = "11111111-1111-4111-8111-111111111111";
const BOT2 = "22222222-2222-4222-8222-222222222222";
const GROUP = "33333333-3333-4333-8333-333333333333";
const PROJECT = "12345678-0000-4000-8000-000000000001";
const THREAD = "66666666-6666-4666-8666-666666666666";
const RUN = "77777777-7777-4777-8777-777777777777";
const NOW = "2026-12-07T08:00:00Z";

const me = (processVisible: boolean) => ({
  user: { id: USER, username: "brian", display_name: "Brian", role: "admin", enabled: true, created_at: NOW },
  preferences: { memory_enabled: true, computer_default: false, language: "en", dictation_mode: "auto" },
  main_assistant_id: MAIN,
  bot_process_visible: processVisible,
});

const bots = [
  { id: BOT, name: "Atlas", description: "Reads my inbox", instructions: "Be brief", avatar: "orb:blue", version: 3, updated_at: NOW, last_message_preview: "All caught up" },
  { id: BOT2, name: "Nova", description: "Plans trips", avatar: "star:red", version: 1, updated_at: NOW },
  { id: "88888888-8888-4888-8888-888888888888", name: "Dusty", description: "", avatar: "cloud:gray", version: 1, updated_at: NOW, archived_at: NOW },
];

const thread = (kind: string) => ({
  id: THREAD,
  kind,
  assistant_id: kind === "bot_direct" ? BOT : undefined,
  title: "Atlas",
  title_source: "manual",
  effort: "",
  workspace_path: "",
  computer_enabled: false,
  memory_enabled: true,
  created_at: NOW,
  updated_at: NOW,
  queued_count: 0,
  member_assistant_ids: kind === "bot_group" ? [BOT, BOT2] : undefined,
});

const message = (id: string, role: "user" | "assistant", content: string, extra: object = {}) => ({
  id,
  thread_id: THREAD,
  role,
  content,
  step_count: 0,
  has_reasoning: false,
  has_process: false,
  created_at: NOW,
  ...extra,
});

const ITEM_A = "b0000000-0000-4000-8000-000000000001";
const ITEM_B = "b0000000-0000-4000-8000-000000000002";
const ITEM_TEXT = "b0000000-0000-4000-8000-000000000003";
const ROUND = "c0000000-0000-4000-8000-000000000001";
const CHECKPOINT = "d0000000-0000-4000-8000-000000000001";

type Phase = { phase: string; outcome?: string; prompt?: object };

function liveRun(phase: Phase) {
  return {
    run_id: RUN,
    thread_id: THREAD,
    phase,
    seq: 5,
    origin: { origin: "human" },
    background: false,
    holds_thread: false,
    items: [
      { id: ITEM_A, seq: 1, source_id: "s1", round_id: ROUND, state: "completed", kind: "reasoning", reasoning_kind: "reasoning", text: "SECRET-REASONING about inbox rules" },
      { id: ITEM_B, seq: 2, source_id: "s2", round_id: ROUND, state: "streaming", kind: "tool", name: "read_file", status: "running" },
    ] as object[],
    usage: {},
    computer_granted: false,
    created_at: NOW,
    updated_at: NOW,
  };
}

/** The head a thread's stream carries first, and again after every change. */
function headOf(kind: "bot_direct" | "bot_group", live?: ReturnType<typeof liveRun>) {
  return {
    thread: kind === "bot_group" ? { ...thread(kind), id: GROUP } : thread(kind),
    latest_run: live ? { run_id: RUN, seq: 5, status: live.phase.phase, updated_at: NOW } : undefined,
    history_revision: "r1",
    queue_revision: "q1",
    bot_runs: [],
  };
}

function network(options: { processVisible: boolean; kind?: "bot_direct" | "bot_group"; live?: ReturnType<typeof liveRun>; receipts?: boolean }) {
  const kind = options.kind ?? "bot_direct";
  const messages = [
    message("a0000000-0000-4000-8000-000000000001", "user", "Hello Atlas"),
    message("a0000000-0000-4000-8000-000000000002", "assistant", "Hi there, Brian", {
      run_id: RUN,
      sender_assistant_id: BOT,
      run_status: "completed",
      step_count: 3,
      has_process: true,
      has_reasoning: true,
    }),
  ];
  if (options.receipts) {
    messages.splice(
      0,
      messages.length,
      message("a0000000-0000-4000-8000-0000000000a1", "user", "Can you check the budget?", {
        origin: { origin: "peer", delivery_id: "e0000000-0000-4000-8000-000000000001", sender_assistant_id: BOT2 },
      }),
      message("a0000000-0000-4000-8000-0000000000a2", "user", "Result for request abc123 (completed).\nBudget looks fine", {
        origin: { origin: "peer_reply", delivery_id: "e0000000-0000-4000-8000-000000000002", sender_assistant_id: BOT2 },
      }),
      message("a0000000-0000-4000-8000-0000000000a3", "user", "Summarize my inbox", {
        origin: { origin: "routine", routine_id: "f0000000-0000-4000-8000-000000000001", origin_name: "Morning brief" },
      }),
      message("a0000000-0000-4000-8000-0000000000a4", "assistant", "Three new messages", {
        run_id: RUN,
        sender_assistant_id: BOT,
        run_status: "completed",
        origin: { origin: "routine", routine_id: "f0000000-0000-4000-8000-000000000001", origin_name: "Morning brief" },
      }),
    );
  }
  const live = options.live;
  if (live) {
    messages[1] = message("a0000000-0000-4000-8000-000000000002", "assistant", "", {
      run_id: RUN,
      sender_assistant_id: BOT,
      run_status: live.phase.phase,
    });
  }
  const ok = (body: unknown) => ({ body });
  const list = (items: unknown[]) => ok({ items });
  const project = { id: PROJECT, name: "Launch project", instructions: "Use the launch checklist", thread_count: 2, workspace_path: "/launch", created_at: NOW, updated_at: NOW };
  const pageQuery = `/api/v1/threads?kind=direct&limit=25&project_id=${PROJECT}`;
  const projectThread = { ...thread("direct"), title: "Launch plan", project_id: PROJECT };
  const mainTask = { id: "r2", assistant_id: MAIN, name: "Weekly review", prompt: "Review", schedule: { recurrence: "weekly", time_of_day: "17:30", weekdays: [5], timezone: "UTC" }, delivery_mode: "in_chat", enabled: false, version: 1 };
  const scheduledResult = { ...liveRun({ phase: "terminal", outcome: "completed" }), run_id: "run-weekly", origin: { origin: "routine", routine_id: mainTask.id }, items: [{ id: ITEM_A, kind: "text", phase: "final", text: "Report ready" }] };
  return {
    [`GET ${ORIGIN}/api/v1/auth/me`]: ok(me(options.processVisible)),
    [`GET ${ORIGIN}/api/v1/bots?include_archived=1`]: list(bots),
    [`GET ${ORIGIN}/api/v1/bots`]: list(bots),
    [`GET ${ORIGIN}/api/v1/bots/${BOT}`]: ok(bots[0]),
    [`GET ${ORIGIN}/api/v1/bot-groups`]: list([{ id: GROUP, name: "Trip crew", member_assistant_ids: [BOT, BOT2], updated_at: NOW }]),
    [`GET ${ORIGIN}/api/v1/bot-groups/${GROUP}`]: ok({ id: GROUP, name: "Trip crew", member_assistant_ids: [BOT, BOT2], updated_at: NOW }),
    [`GET ${ORIGIN}/api/v1/threads?kind=bot_direct&limit=200`]: ok({ items: [thread("bot_direct")] }),
    [`GET ${ORIGIN}/api/v1/threads?kind=bot_group&limit=200`]: ok({ items: [{ ...thread("bot_group"), id: GROUP }] }),
    [`POST ${SIGNALS}`]: { status: 204 },
    [`GET ${ORIGIN}/api/v1/threads/${THREAD}/messages?limit=200`]: ok({ items: messages }),
    [`GET ${ORIGIN}/api/v1/threads/${GROUP}/messages?limit=200`]: ok({ items: messages.map((m) => ({ ...m, thread_id: GROUP })) }),
    [`GET ${ORIGIN}/api/v1/threads/${THREAD}/queue`]: ok({ items: [] }),
    [`GET ${ORIGIN}/api/v1/threads/${GROUP}/queue`]: ok({ items: [] }),
    [`GET ${ORIGIN}/api/v1/bots/${BOT}/access`]: ok({ plugins: ["p1"], files: [{ project_id: "pr1", artifact_id: "f1", name: "plan.pdf", version: 2 }] }),
    [`GET ${ORIGIN}/api/v1/plugins`]: list([{ id: "p1", name: "Calendar", description: "Reads events", enabled: true, effective_enabled: true }]),
    [`GET ${ORIGIN}/api/v1/projects`]: list([{ id: "pr1", name: "Launch" }, project]),
    [`GET ${ORIGIN}/api/v1/projects/${PROJECT}`]: ok(project),
    [`GET ${ORIGIN}/api/v1/projects/${PROJECT}/files`]: ok({ items: [] }),
    [`GET ${ORIGIN}/api/v1/projects/pr1/files`]: ok({ items: [{ id: "f1", name: "plan.pdf", version: 2 }, { id: "f2", name: "notes.md", version: 1 }] }),
    [`GET ${ORIGIN}${pageQuery}`]: ok({ items: [projectThread], next_cursor: "page2" }),
    [`GET ${ORIGIN}${pageQuery}&cursor=page2`]: ok({ items: [projectThread, { ...projectThread, id: "66666666-6666-4666-8666-666666666667", title: "Older notes" }] }),
    [`GET ${ORIGIN}${pageQuery}&q=checklist`]: ok({ items: [{ ...projectThread, title: "Checklist notes" }] }),
    [`GET ${ORIGIN}/api/v1/models`]: ok({ items: [] }),
    [`POST ${ORIGIN}/api/v1/threads`]: ok(projectThread),
    [`GET ${ORIGIN}/api/v1/memories/jobs`]: ok({ items: [] }),
    [`GET ${ORIGIN}/api/v1/skills/learned`]: ok({ items: [] }),
    [`GET ${ORIGIN}/api/v1/routines?assistant_id=${BOT}`]: list([
      { id: "r1", assistant_id: BOT, name: "Morning brief", prompt: "Summarize", schedule: { recurrence: "daily", time_of_day: "09:00", timezone: "UTC" }, delivery_mode: "alongside", enabled: true, next_run_at: "2026-12-08T09:00:00Z", version: 1 },
    ]),
    [`GET ${ORIGIN}/api/v1/routines?assistant_id=${MAIN}`]: list([
      mainTask,
    ]),
    [`GET ${ORIGIN}/api/v1/runs/run-weekly`]: ok(scheduledResult),
    [`POST ${ORIGIN}/api/v1/routines/r2/run`]: ok({ routine: mainTask, run: scheduledResult, created: true }),
    [`GET ${ORIGIN}/api/v1/routines/r1/runs`]: list([
      { run_id: "ra", status: "completed", origin_name: "Morning brief", created_at: NOW },
      { run_id: "rb", status: "cancelled", origin_name: "Old name", created_at: NOW, expired: true },
      { run_id: "rc", status: "cancelled", origin_name: "Morning brief", created_at: NOW },
    ]),
    [`GET ${ORIGIN}/api/v1/runs/ra`]: ok({
      ...liveRun({ phase: "terminal", outcome: "completed" }),
      run_id: "ra",
      origin: { origin: "routine", routine_id: "r1" },
      items: [{ id: ITEM_A, kind: "text", phase: "final", text: "Briefing complete" }],
    }),
    [`GET ${ORIGIN}/api/v1/memories`]: list([
      { id: "m1", scope: "assistant", assistant_id: BOT, content: "Prefers short replies", kind: "preference", admission: "curated", source: "user", created_at: NOW },
      { id: "m2", scope: "project", project_id: PROJECT, content: "A launch fact", kind: "fact", admission: "durable", source: "automatic", source_thread_id: THREAD, source_excerpt: "See the launch checklist", created_at: NOW },
    ]),
    [`GET ${ORIGIN}/api/v1/computer/state?assistant_id=${BOT}`]: ok({ available: true, control_enabled: false, view_only: false }),
    [`GET ${ORIGIN}/api/v1/threads/${THREAD}/messages?limit=200&before=*`]: ok({ items: [] }),
    [`GET ${ORIGIN}/api/v1/threads/*/messages?limit=200`]: ok({ items: [] }),
    [`GET ${ORIGIN}/api/v1/runs/${RUN}`]: live ? ok(live) : { status: 404, body: {} },
    [`POST ${ORIGIN}/api/v1/runs/${RUN}/respond`]: ok(live ? { ...live, phase: { phase: "running" } } : {}),
    [`POST ${ORIGIN}/api/v1/runs/${RUN}/cancel`]: ok(live ?? {}),
    [`POST ${ORIGIN}/api/v1/threads/${THREAD}/runs`]: ok({ run: liveRun({ phase: "queued" }) }),
    [`POST ${ORIGIN}/api/v1/threads/${GROUP}/runs`]: ok({ run: { ...liveRun({ phase: "queued" }), thread_id: GROUP } }),
    [`POST ${ORIGIN}/api/v1/threads/${GROUP}/runs?reply_to_assistant_id=${BOT}`]: ok({ run: { ...liveRun({ phase: "queued" }), thread_id: GROUP } }),
    [`PUT ${ORIGIN}/api/v1/bots/${BOT}/plugins/p1`]: { status: 204 },
    [`PUT ${ORIGIN}/api/v1/bots/${BOT}/projects/pr1/files/f1`]: { status: 204 },
    [`PUT ${ORIGIN}/api/v1/bots/${BOT}/projects/pr1/files/f2`]: { status: 204 },
    [`PATCH ${ORIGIN}/api/v1/bot-groups/${GROUP}`]: ok({ id: GROUP, name: "Crew v2", member_assistant_ids: [BOT, BOT2], version: 2 }),
    [`DELETE ${ORIGIN}/api/v1/bot-groups/${GROUP}`]: { status: 204 },
    [`PATCH ${ORIGIN}/api/v1/memories/m1`]: ok({ id: "m1", scope: "assistant", assistant_id: BOT, content: "Keep replies short", kind: "preference", admission: "curated", source: "user", created_at: NOW, updated_at: NOW }),
    [`DELETE ${ORIGIN}/api/v1/memories/m1`]: { status: 204 },
    [`POST ${ORIGIN}/api/v1/memories/m1/restore`]: ok({ id: "m1", scope: "assistant", assistant_id: BOT, content: "Prefers short replies", kind: "preference", admission: "curated", source: "user", created_at: NOW }),
    [`POST ${ORIGIN}/api/v1/routines/r1/run`]: ok({}),
    [`PATCH ${ORIGIN}/api/v1/routines/r1`]: ok({ id: "r1", assistant_id: BOT, name: "Morning brief", prompt: "Summarize", schedule: { recurrence: "daily", time_of_day: "09:00", timezone: "UTC" }, delivery_mode: "alongside", enabled: false, version: 2 }),
    [`POST ${ORIGIN}/api/v1/routines`]: ok({ id: "r9", assistant_id: BOT, name: "Created", prompt: "Do it", schedule: { recurrence: "interval", interval_minutes: 120 }, delivery_mode: "in_chat", enabled: true, version: 1 }),
    [`POST ${ORIGIN}/api/v1/bots`]: ok({ id: "99999999-0000-4000-8000-000000000009", name: "Fresh", version: 1 }),
    [`POST ${ORIGIN}/api/v1/bot-groups`]: ok({ id: GROUP, name: "New crew", member_assistant_ids: [BOT, BOT2] }),
    [`PATCH ${ORIGIN}/api/v1/bots/${BOT}`]: ok({ ...bots[0], archived_at: NOW }),
    [`POST ${ORIGIN}/api/v1/bots/${BOT}/archive`]: ok({ ...bots[0], archived_at: NOW }),
    [`POST ${ORIGIN}/api/v1/bots/${BOT}/unarchive`]: ok({ ...bots[0], archived_at: null }),
  };
}

async function openPage(
  page: string,
  opts: {
    processVisible?: boolean;
    kind?: "bot_direct" | "bot_group";
    width?: number;
    live?: ReturnType<typeof liveRun>;
    desktop?: boolean;
    android?: boolean;
    receipts?: boolean;
    overrides?: Record<string, { status?: number; body?: unknown }>;
  } = {},
) {
  return open(ENTRY, {
    network: {
      ...network({ processVisible: opts.processVisible ?? false, kind: opts.kind, live: opts.live, receipts: opts.receipts }),
      ...opts.overrides,
    },
    storage: { "harness.page": page },
    width: opts.width ?? 1200,
    height: 800,
    platform: opts.desktop ? "macos" : opts.android ? "android" : undefined,
    host: {},
    modules: {
      "ochi/core": {
        "SecureAuth.usesCookies": true,
        "SecureAuth.getToken": null,
      },
    },
  }).then(async (app) => {
    // A page learns its thread's head from that thread's stream; the run's snapshot is what its own
    // stream carries first.
    await app.host.send("sse-head", { thread_id: THREAD, head: headOf("bot_direct", opts.live) });
    await app.host.send("sse-head", { thread_id: GROUP, head: headOf("bot_group") });
    if (opts.live) await app.host.send("sse-run-state", { run_id: RUN, snapshot: opts.live });
    return app;
  });
}

const joined = (app: { texts(): string[] }) => app.texts().join("|");

describe("directory", () => {
  test("lists active bots, groups and archived section", async () => {
    const app = await openPage("bots");
    await app.waitFor("Atlas");
    expect(joined(app)).toContain("Nova");
    expect(joined(app)).toContain("Trip crew");
    expect(joined(app)).toContain("Archived");
    expect(joined(app)).not.toContain("Dusty");
  });

  test("create bot dialog offers shape and color pickers", async () => {
    const app = await openPage("bots");
    await app.waitFor("Atlas");
    await app.press("New Bot");
    await app.waitFor("Shape");
    expect(joined(app)).toContain("Color");
    expect(app.count("label:Shape 16")).toBe(1);
    expect(app.count("label:Violet")).toBe(1);
  });

  test("sidebar create route opens the Bot form and clears the create request on exit", async () => {
    const app = await openPage("bots-create");
    await app.waitFor("Shape");
    await app.press("label:Cancel");
    await app.waitFor('text:nav:{"page":"bots"}');
    expect(joined(app)).not.toContain("Shape");
  });

  test("group dialog lists bots with the 2 to 10 hint", async () => {
    const app = await openPage("bots");
    await app.waitFor("Atlas");
    await app.press("label:New group chat >> nth=0");
    await app.waitFor("Group name");
    expect(joined(app)).toContain("Choose 2 to 10 bots");
    expect(joined(app)).toContain("Members (0)");
  });

  test("strips raw markdown from active, group and archived previews", async () => {
    const mdBots = [
      { ...bots[0], description: "**Inbox** triage", last_message_preview: "**Done** checking [mail](https://example.com)" },
      { ...bots[1], description: "## Travel planner" },
      { ...bots[2], description: "## Legacy *notes*\nSecond line" },
    ];
    const app = await openPage("bots", {
      overrides: {
        [`GET ${ORIGIN}/api/v1/bots?include_archived=1`]: { body: { items: mdBots } },
        [`GET ${ORIGIN}/api/v1/bots`]: { body: { items: mdBots } },
        [`GET ${ORIGIN}/api/v1/bot-groups`]: {
          body: { items: [{ id: GROUP, name: "Trip crew", member_assistant_ids: [BOT, BOT2], updated_at: NOW, last_message_preview: "**Ready** for _departing_" }] },
        },
      },
    });
    await app.waitFor("Atlas");
    let text = joined(app);
    // The directory row shows the Bot's duties, not its last reply, as the reference does.
    expect(text).toContain("Inbox triage");
    expect(text).not.toContain("Done checking mail");
    expect(text).toContain("Travel planner");
    expect(text).toContain("Ready for departing");
    expect(text).not.toContain("**Done**");
    expect(text).not.toContain("## Travel");
    expect(text).not.toContain("_departing_");

    await app.press("Archived");
    await app.waitFor("Dusty");
    text = joined(app);
    expect(text).toContain("Legacy notes");
    expect(text).not.toContain("## Legacy");
  });
});

describe("bot chat", () => {
  test("shows the transcript without model, memory or computer toggles", async () => {
    const app = await openPage("chat");
    await app.waitFor("Hi there, Brian");
    const text = joined(app);
    expect(text).toContain("Hello Atlas");
    expect(text).not.toContain("Memory ·");
    expect(text).not.toContain("Computer use");
    expect(text).not.toContain("Choose model");
  });

  test("a running Bot reply shows only a status line while process is hidden", async () => {
    const app = await openPage("chat", { processVisible: false, live: liveRun({ phase: "running" }) });
    await app.waitFor("Working");
    const text = joined(app);
    expect(text).not.toContain("SECRET-REASONING");
    expect(text).not.toContain("read_file");
    expect(text).not.toContain("Show process");
    expect(text).not.toContain("Calling a tool");
  });

  test("a running Bot reply shows its process row when the admin enables it", async () => {
    const app = await openPage("chat", { processVisible: true, live: liveRun({ phase: "running" }) });
    await app.waitFor("read file");
    expect(joined(app)).toContain("Calling a tool");
  });

  test("a reply remains in a bubble when its prose is interleaved with process steps", async () => {
    const run = liveRun({ phase: "running" });
    const app = await openPage("chat", { processVisible: true, live: {
      ...run,
      items: [...run.items, {
        id: ITEM_TEXT, seq: 3, source_id: "s3", round_id: ROUND,
        state: "streaming", kind: "text", phase: "final", text: "The deployment is ready.",
      }],
    } });
    await app.waitFor("id:bot-assistant-bubble");
    expect(app.shows("id:bot-assistant-bubble >> text:The deployment is ready.\uFFFC")).toBe(true);
    expect(joined(app)).toContain("Calling a tool");
  });

  test("Android direct Bot prose renders in a selectable bubble with the whole-reply selection menu", async () => {
    const run = liveRun({ phase: "running" });
    const app = await openPage("chat", { android: true, processVisible: true, live: {
      ...run,
      items: [...run.items, {
        id: ITEM_TEXT, seq: 3, source_id: "s3", round_id: ROUND,
        state: "completed", kind: "text", phase: "final", text: "The **deployment** is ready.",
      }],
    } });
    await app.waitFor("id:bot-assistant-bubble");
    expect(app.shows("id:bot-assistant-bubble >> text:The deployment is ready.\uFFFC")).toBe(true);
  });

  test("a parked approval stays answerable and posts the decision to its run", async () => {
    const prompt = {
      checkpoint_id: CHECKPOINT, kind: "approval", question: "Approve this action?",
      action: { tool: "mcp_gmail_send_message", arguments: { subject: "Reminder email" } },
      options: ["approve", "deny"], renewed: false,
    };
    const app = await openPage("chat", { processVisible: false, live: liveRun({ phase: "waiting_user", prompt }) });
    await app.waitFor("Gmail · Send message");
    await app.waitFor("Reminder email");
    await app.press("Approve");
    await app.waitUntil(() => app.requests().some((r) => r.method === "POST" && r.url.endsWith(`/api/v1/runs/${RUN}/respond`)));
  });

  test("a free-form question sends the typed reply to its checkpoint", async () => {
    const prompt = { checkpoint_id: CHECKPOINT, kind: "question", question: "Which colour?" };
    const app = await openPage("chat", { live: liveRun({ phase: "waiting_user", prompt }) });
    await app.waitFor("Which colour?");
    await app.type("label:Enter a reply", "Blue");
    await app.press("label:Reply");
    const path = `/api/v1/runs/${RUN}/respond`;
    await app.waitUntil(() => posted(app, "POST", path).length === 1);
    expect(JSON.parse(posted(app, "POST", path)[0].body ?? "{}")).toEqual({
      kind: "question", checkpoint_id: CHECKPOINT, answer: "Blue",
    });
  });

  test("peer and routine origins render as receipts, not as the user's bubbles", async () => {
    const app = await openPage("chat", { receipts: true });
    await app.waitFor("Three new messages");
    const text = joined(app);
    expect(text).toContain("From Nova");
    expect(text).toContain("Can you check the budget?");
    expect(text).toContain("Nova replied · Completed");
    expect(text).toContain("Budget looks fine");
    expect(text).not.toContain("Result for request");
    expect(text).toContain("Routine · Morning brief");
  });

  test("medium widths overlay the panel with a scrim and close from it", async () => {
    const app = await openPage("chat", { width: 900, desktop: true });
    await app.waitFor("Hi there, Brian");
    await app.press("label:Manage Atlas");
    await app.waitFor("Open Computer");
    expect(app.count("label:Close")).toBeGreaterThan(1);
    await app.press("label:Close >> nth=0");
    expect(joined(app)).not.toContain("Connections");
  });

  test("header pill opens the settings panel with every group", async () => {
    const app = await openPage("chat");
    await app.waitFor("Hi there, Brian");
    await app.press("label:Manage Atlas");
    await app.waitFor("Open Computer");
    const text = joined(app);
    for (const part of ["Connections", "Routines", "Bot memory", "Archive Bot", "Morning brief", "Calendar", "Project files", "Open Computer"]) {
      expect(text).toContain(part);
    }
    expect(text).not.toContain("plan.pdf");
    expect(text).not.toContain("Prefers short replies");
  });

  test("opening Computer and Bot details keeps only the requested pane open", async () => {
    const app = await openPage("chat", { desktop: true });
    await app.waitFor("Hi there, Brian");
    await app.press("label:Manage Atlas");
    await app.waitFor("Connections");
    await app.press("label:Open Computer >> nth=0");
    await app.waitFor(`text:nav:computer:${BOT}`);
    expect(joined(app)).not.toContain("Connections");
    await app.press("label:Manage Atlas");
    await app.waitFor("Connections");
  });

  test("route can open the panel directly", async () => {
    const app = await openPage("chat-panel");
    await app.waitFor("Open Computer");
  });

  test("compact width shows the panel as a page", async () => {
    const app = await openPage("chat-panel", { width: 390 });
    await app.waitFor("Open Computer");
    expect(app.count("label:Back")).toBeGreaterThan(0);
  });

  test("handoff draft shows attributed context and an editable prompt", async () => {
    const app = await openPage("chat-handoff");
    await app.waitFor("Hi there, Brian");
    const text = joined(app);
    expect(text).toContain("From “Quarterly plan”");
    expect(text).toContain("Attached excerpts · 1");
    expect(app.value("label:Message Atlas")).toContain("Please handle my previous request");
  });
});

const posted = (app: { requests(): { method: string; url: string; body?: string | null }[] }, method: string, path: string) =>
  app.requests().filter((r) => r.method === method && r.url === `${ORIGIN}${path}`);

describe("writes", () => {
  test("panel toggles a plugin grant, revokes a file grant and deletes a memory through the grant endpoints", async () => {
    const app = await openPage("chat-panel");
    await app.waitFor("Calendar");
    await app.press("role:switch[Calendar]");
    await app.waitUntil(() => posted(app, "PUT", `/api/v1/bots/${BOT}/plugins/p1`).length === 1);
    expect(JSON.parse(posted(app, "PUT", `/api/v1/bots/${BOT}/plugins/p1`)[0].body ?? "{}")).toEqual({ enabled: false });

    await app.press("label:Project files");
    await app.waitFor("plan.pdf");
    await app.press("label:Revoke access to plan.pdf");
    await app.waitUntil(() => posted(app, "PUT", `/api/v1/bots/${BOT}/projects/pr1/files/f1`).length === 1);
    expect(JSON.parse(posted(app, "PUT", `/api/v1/bots/${BOT}/projects/pr1/files/f1`)[0].body ?? "{}")).toEqual({ enabled: false });

    await app.press("label:Back");
    await app.press("label:Bot memory");
    await app.waitFor("Prefers short replies");
    await app.press("label:Delete memory");
    await app.waitUntil(() => posted(app, "DELETE", "/api/v1/memories/m1").length === 1);
    await app.waitFor("Memory deleted");
  });

  test("memory delete shows a pinned Undo that restores the note, and re-entering the page refetches", async () => {
    const app = await openPage("chat-panel");
    await app.waitFor("Bot memory");
    await app.press("label:Bot memory");
    await app.waitFor("Prefers short replies");
    const listFetches = () => app.requests().filter((r) => r.method === "GET" && r.url === `${ORIGIN}/api/v1/memories`).length;
    await app.press("label:Delete memory");
    await app.waitFor("Memory deleted");
    await app.press("label:Undo");
    await app.waitUntil(() => posted(app, "POST", "/api/v1/memories/m1/restore").length === 1);
    await app.waitFor("Prefers short replies");
    const before = listFetches();
    await app.press("label:Back");
    await app.press("label:Bot memory");
    await app.waitUntil(() => listFetches() > before);
    await app.waitFor("Prefers short replies");
  });

  test("panel runs a routine now and pauses it", async () => {
    const app = await openPage("chat-panel");
    await app.waitFor("Morning brief");
    await app.press("Morning brief");
    await app.press("Run now");
    await app.waitUntil(() => posted(app, "POST", "/api/v1/routines/r1/run").length === 1);
    await app.press("label:Back");
    await app.press("role:switch[Morning brief active]");
    await app.waitUntil(() => posted(app, "PATCH", "/api/v1/routines/r1").length === 1);
    expect(JSON.parse(posted(app, "PATCH", "/api/v1/routines/r1")[0].body ?? "{}").enabled).toBe(false);
  });

  test("archiving from the panel archives the Bot and leaves its chat", async () => {
    const app = await openPage("chat-panel", { desktop: true });
    await app.waitFor("Archive Bot");
    await app.press("Archive Bot");
    await app.waitFor("Archive Atlas?");
    await app.press("label:Archive Bot >> nth=0");
    await app.waitUntil(() => posted(app, "POST", `/api/v1/bots/${BOT}/archive`).length === 1);
    await app.waitFor("text:nav:{\"page\":\"bots\"}");
  });

  test("native archive sends only after confirming the system alert", async () => {
    const app = await openPage("chat-panel");
    await app.waitFor("Archive Bot");
    app.onDialog((dialog) => {
      expect(dialog.title).toBe("Archive Atlas?");
      expect(dialog.buttons).toEqual(["Cancel", "Archive Bot"]);
      return "Cancel";
    });
    await app.press("label:Archive Bot");
    expect(posted(app, "POST", `/api/v1/bots/${BOT}/archive`)).toHaveLength(0);
    app.onDialog(() => "Archive Bot");
    await app.press("label:Archive Bot");
    await app.waitUntil(() => posted(app, "POST", `/api/v1/bots/${BOT}/archive`).length === 1);
    await app.waitFor('text:nav:{"page":"bots"}');
  });

  test("routine editor saves a schedule with the chosen delivery mode", async () => {
    const app = await openPage("chat-panel");
    await app.waitFor("Morning brief");
    await app.press("label:New routine");
    await app.waitFor("When to run");
    await app.type("text:Daily brief", "Created");
    await app.type("text:What should it do each time?", "Do it");
    await app.press("Interval");
    await app.press("In chat queue");
    await app.press("Create routine");
    await app.waitUntil(() => posted(app, "POST", "/api/v1/routines").length === 1);
    const body = JSON.parse(posted(app, "POST", "/api/v1/routines")[0].body ?? "{}");
    expect(body.name).toBe("Created");
    expect(body.delivery_mode).toBe("in_chat");
    expect(body.schedule.recurrence).toBe("interval");
    expect(body.enabled).toBe(true);
  });

  test("history tells Expired from Stopped and keeps the recorded routine name", async () => {
    const app = await openPage("chat-panel");
    await app.waitFor("Morning brief");
    await app.press("Morning brief");
    await app.waitFor("Expired");
    const text = joined(app);
    expect(text).toContain("Stopped");
    expect(text).toContain("Completed");
    expect(text).toContain("Routine · Old name");
  });

  test("clicking a routine history run opens Execution result in-panel and edit profile keeps native instructions visible", async () => {
    const app = await openPage("chat-panel");
    await app.waitFor("Morning brief");
    await app.press("Edit profile >> nth=1");
    await app.waitFor("Be brief");
    await app.press("label:Cancel");

    await app.press("Morning brief");
    await app.waitFor("Routine · Morning brief · Dec 7, 2026, 4:00 PM");
    await app.press("Routine · Morning brief · Dec 7, 2026, 4:00 PM >> nth=0");
    await app.waitFor("Execution result");
    await app.waitFor("Briefing complete");
  });

  test("desktop project files panel shares a file inline", async () => {
    const app = await openPage("chat-panel", { desktop: true });
    await app.waitFor("Project files");
    await app.press("label:Project files");
    await app.waitFor("plan.pdf");
    await app.press("Share files…");
    await app.waitFor("notes.md");
    await app.press("role:switch[Allow read access to notes.md]");
    await app.waitUntil(() => posted(app, "PUT", `/api/v1/bots/${BOT}/projects/pr1/files/f2`).length === 1);
    expect(JSON.parse(posted(app, "PUT", `/api/v1/bots/${BOT}/projects/pr1/files/f2`)[0].body ?? "{}")).toEqual({ enabled: true });
  });

  test("create bot posts the profile with the chosen avatar", async () => {
    const app = await openPage("bots");
    await app.waitFor("Atlas");
    await app.press("New Bot");
    await app.waitFor("Shape");
    await app.type("text:Name your Bot", "Fresh");
    await app.press("label:Shape 2");
    await app.press("label:Violet");
    await app.press("Create");
    await app.waitUntil(() => posted(app, "POST", "/api/v1/bots").length === 1);
    const body = JSON.parse(posted(app, "POST", "/api/v1/bots")[0].body ?? "{}");
    expect(body.name).toBe("Fresh");
    expect(body.avatar).toMatch(/^[a-z]+:violet$/);
  });

  test("create bot random default color excludes white", async () => {
    const app = await openPage("bots");
    await app.waitFor("Atlas");
    await app.press("New Bot");
    await app.waitFor("Shape");
    await app.type("text:Name your Bot", "FreshDefault");
    await app.press("Create");
    await app.waitUntil(() => posted(app, "POST", "/api/v1/bots").length === 1);
    const body = JSON.parse(posted(app, "POST", "/api/v1/bots")[0].body ?? "{}");
    expect(body.name).toBe("FreshDefault");
    expect(body.avatar).toMatch(/^[a-z]+:(?!white$)[a-z]+$/);
  });

  test("handoff send carries the source thread, excerpt ids and the editable prompt", async () => {
    const app = await openPage("chat-handoff");
    await app.waitFor("From “Quarterly plan”");
    await app.type("label:Message Atlas", " Thanks!");
    await app.press("label:Send");
    await app.waitUntil(() => posted(app, "POST", `/api/v1/threads/${THREAD}/runs`).length === 1);
    const body = JSON.parse(posted(app, "POST", `/api/v1/threads/${THREAD}/runs`)[0].body ?? "{}");
    expect(body.message).toContain("Please handle my previous request");
    expect(body.handoff_source_thread_id).toBe("44444444-4444-4444-8444-444444444444");
    expect(body.handoff_source_message_ids).toEqual(["55555555-5555-4555-8555-555555555555"]);
  });

  test("group reply addresses the selected Bot without changing the typed message", async () => {
    const app = await openPage("group", { kind: "bot_group", desktop: true });
    await app.waitFor("Hi there, Brian");
    await app.hover("text:Hi there, Brian");
    await app.press("label:Reply to Atlas");
    await app.waitFor("Replying to Atlas");
    await app.type("label:Message Trip crew", "status?");
    await app.press("label:Send");
    const path = `/api/v1/threads/${GROUP}/runs?reply_to_assistant_id=${BOT}`;
    await app.waitUntil(() => posted(app, "POST", path).length === 1);
    expect(JSON.parse(posted(app, "POST", path)[0].body ?? "{}").message).toBe("status?");
    expect(app.shows("label:Add files")).toBe(false);
  });
});

describe("group chat", () => {
  test("credits each responding bot and offers members", async () => {
    const app = await openPage("group", { kind: "bot_group" });
    await app.waitFor("Hi there, Brian");
    const text = joined(app);
    expect(text).toContain("Trip crew");
    expect(text).toContain("2 bots");
    await app.press("label:Members");
    await app.waitFor("Members");
    expect(joined(app)).toContain("Plans trips");
  });

  test("typing @ opens the member picker", async () => {
    const app = await openPage("group", { kind: "bot_group" });
    await app.waitFor("Hi there, Brian");
    await app.type("label:Message Trip crew", "@");
    await app.waitFor("Mention a Bot");
    expect(joined(app)).toContain("everyone");
  });

  test("the @ query narrows the member list and closes when nothing matches", async () => {
    const app = await openPage("group", { kind: "bot_group" });
    await app.waitFor("Hi there, Brian");
    await app.type("label:Message Trip crew", "@At");
    await app.waitFor("Mention a Bot");
    expect(joined(app)).toContain("Atlas");
    expect(joined(app)).not.toContain("Nova");
    await app.type("label:Message Trip crew", "zzz");
    await app.waitUntil(() => !joined(app).includes("Mention a Bot"));
  });

  test("desktop group panel renames group inline and clicking a member opens its chat", async () => {
    const app = await openPage("group", { kind: "bot_group", desktop: true });
    await app.waitFor("Hi there, Brian");
    await app.press("label:Members of Trip crew >> nth=0");
    await app.waitFor("A group needs at least two bots");
    await app.waitFor("Rename");
    await app.press("Rename");
    await app.clear("label:Name");
    await app.type("label:Name", "Crew v2");
    await app.press("label:Save");
    await app.waitUntil(() => posted(app, "PATCH", `/api/v1/bot-groups/${GROUP}`).length === 1);
    await app.waitFor("Crew v2");
    await app.press("label:Open Nova");
    await app.waitFor(`text:nav:{"page":"bot_chat","botId":"${BOT2}"}`);
  });

  test("compact web member panel fills the width, scrolls to every action and keeps the draft", async () => {
    const crew = Array.from({ length: 10 }, (_, i) => ({ ...bots[1], id: `22222222-2222-4222-8222-2222222222${10 + i}`, name: `Member ${i}` }));
    const wide = "| Surface | Runtime | Sample |\n|---|---|---|\n| Android | Kotlin_host_with_a_long_identifier_value | 26_ms_value_for_the_sample |";
    const app = await openPage("group", {
      kind: "bot_group",
      width: 390,
      desktop: true,
      overrides: {
        [`GET ${ORIGIN}/api/v1/bots?include_archived=1`]: { body: { items: crew } },
        [`GET ${ORIGIN}/api/v1/bot-groups/${GROUP}`]: { body: { id: GROUP, name: "Trip crew", member_assistant_ids: crew.map((bot) => bot.id), updated_at: NOW } },
        [`GET ${ORIGIN}/api/v1/threads/${GROUP}/messages?limit=200`]: { body: { items: [message("a0000000-0000-4000-8000-000000000002", "assistant", wide, { thread_id: GROUP })] } },
      },
    });
    await app.waitFor("Android");
    await app.type("label:Message Trip crew", "unsent draft");
    await app.press("label:Members of Trip crew >> nth=0");
    await app.waitFor("Delete group");
    await app.wait(600);
    // The header pill and header button share the panel's label; the panel is the last match.
    const panel = () => app.layout("label:Members of Trip crew >> nth=2")!;
    expect([panel().x, panel().width]).toEqual([0, 390]);

    await app.setViewport(390, 480);
    expect(app.layout("Delete group")!.clipped).toBe(true);
    for (const target of [...crew.flatMap((bot) => [`label:Open ${bot.name}`, `label:Remove ${bot.name}`]), "Add bots", "Delete group"]) {
      const box = app.layout(target)!;
      expect(box.x >= 0 && box.x + box.width <= 390).toBe(true);
    }
    await app.scroll("Delete group", 2000);
    expect(app.layout("Delete group")!.clipped).toBe(false);
    expect(app.layout("label:Close")!.clipped).toBe(false);

    await app.press("label:Close");
    expect(app.count("label:Members of Trip crew")).toBe(2);
    expect(joined(app)).not.toContain("Delete group");
    expect(joined(app)).toContain("Android");
    expect(app.value("label:Message Trip crew")).toBe("unsent draft");
  });

  test("native group sheet strips member markdown and exposes destructive delete", async () => {
    const mdBots = [
      { ...bots[0], description: "**Inbox** triage" },
      { ...bots[1], description: "**Plans** _trips_" },
      bots[2],
    ];
    const app = await openPage("group", {
      kind: "bot_group",
      overrides: {
        [`GET ${ORIGIN}/api/v1/bots?include_archived=1`]: { body: { items: mdBots } },
        [`GET ${ORIGIN}/api/v1/bots`]: { body: { items: mdBots } },
      },
    });
    await app.waitFor("Hi there, Brian");
    await app.press("label:Members");
    await app.waitFor("Edit group");
    const text = joined(app);
    expect(text).toContain("Plans trips");
    expect(text).not.toContain("**Plans**");
    expect(text).not.toContain("_trips_");
    expect(text).toContain("Delete group");

    app.onDialog((dialog) => {
      expect(dialog.title).toBe("Delete Trip crew?");
      expect(dialog.buttons).toEqual(["Cancel", "Delete group"]);
      return "Cancel";
    });
    await app.press("label:Delete group");
    expect(posted(app, "DELETE", `/api/v1/bot-groups/${GROUP}`)).toHaveLength(0);
    expect(app.shows("Edit group")).toBe(true);
    app.onDialog(() => "Delete group");
    await app.press("label:Delete group");
    await app.waitUntil(() => posted(app, "DELETE", `/api/v1/bot-groups/${GROUP}`).length === 1);
    await app.waitFor('text:nav:{"page":"bots"}');
  });
});

describe("routines", () => {
  test("lists only the main assistant’s Scheduled Tasks, with enabled and disabled counts", async () => {
    const app = await openPage("routines");
    await app.waitFor("Weekly review");
    expect(joined(app)).not.toContain("Morning brief");
    expect(posted(app, "GET", `/api/v1/routines?assistant_id=${MAIN}`).length).toBe(1);
    await app.press("Enabled");
    await app.waitFor("No tasks in this category");
    await app.press("Disabled");
    await app.waitFor("Weekly review");
  });

  test("running a Scheduled Task opens its execution result", async () => {
    const app = await openPage("routines", { desktop: true });
    await app.waitFor("Weekly review");
    await app.press("label:Run Weekly review now");
    await app.waitFor("Execution result");
    await app.waitFor("Report ready");
    await app.press("label:Open conversation");
    await app.waitFor(`text:nav:{"page":"chat","threadId":"${THREAD}"}`);
  });

  test("editor previews the next run", async () => {
    const app = await openPage("routines");
    await app.waitFor("Weekly review");
    await app.press("label:Create task");
    await app.waitFor("Frequency");
    expect(joined(app)).toContain("Advanced settings");
    expect(joined(app)).toContain("Next");
  });
});


describe("Projects", () => {
  test("shows its composer and scopes conversation search and pagination to the current project", async () => {
    const app = await openPage("project", { desktop: true });
    await app.waitFor("Launch plan");
    await app.waitFor("label:Message");
    await app.press("Project instructions");
    await app.waitFor("Use the launch checklist");
    await app.press("Earlier conversations");
    await app.waitFor("Older notes");
    expect(app.count("text:Launch plan")).toBe(1);
    await app.press("label:Search project conversations");
    await app.type("label:Search project conversations", "checklist");
    await app.waitFor("Checklist notes");
    expect(joined(app)).not.toContain("Older notes");
  });

  test("submits the first conversation turn with the same project owner", async () => {
    const app = await openPage("project", { desktop: true });
    await app.waitFor("label:Message");
    await app.type("label:Message", "Start the launch review");
    await app.press("label:Send");
    await app.waitUntil(() => posted(app, "POST", `/api/v1/threads/${THREAD}/runs`).length === 1);
    const created = posted(app, "POST", "/api/v1/threads")[0];
    expect(JSON.parse(created.body ?? "{}").project_id).toBe(PROJECT);
    await app.waitFor(`text:nav:{"page":"chat","threadId":"${THREAD}"}`);
  });
});

describe("Memory", () => {
  test("embeds the desktop list with its filter, provenance disclosure and inline editor", async () => {
    const app = await openPage("memory", { desktop: true });
    await app.waitFor("A launch fact");
    expect(app.count("label:Back")).toBe(0);
    await app.press("label:Filter memories");
    await app.waitFor("Memory type");
    await app.press("Source excerpt");
    await app.waitFor("See the launch checklist");
    await app.press("label:Edit memory >> nth=0");
    await app.waitFor("Save");
    expect(joined(app)).not.toContain("Prefers short replies");
    await app.clear("label:Content");
    await app.type("label:Content", "Keep replies short");
    await app.press("label:Save");
    await app.waitFor("Keep replies short");
    expect(JSON.parse(posted(app, "PATCH", "/api/v1/memories/m1")[0].body ?? "{}").content).toBe("Keep replies short");
  });
});
