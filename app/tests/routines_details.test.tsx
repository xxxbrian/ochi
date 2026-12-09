import { expect, open, test, type OpenOptions } from "nsh/test";
import type { RoutineDto, RoutineRunDto } from "../pages/bots/api";
import type { ModelDto } from "../pages/settings/api";

const ORIGIN = "https://tasks-detail.test";
const MAIN = "00000000-0000-4000-8000-000000000001";
const USER = "99999999-9999-4999-8999-999999999999";
const DEFAULT_MODEL = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1";
const ALT_MODEL = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2";

const publishedModels: ModelDto[] = [
  {
    id: DEFAULT_MODEL,
    provider_id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1",
    name: "mock-gpt-4o",
    remote_model: "mock-gpt-4o",
    kind: "chat",
    enabled: true,
    available: true,
    is_default: true,
    sort_order: 0,
    context_window: 128000,
    max_output_tokens: 4096,
    supports_tools: true,
    supports_vision: false,
    supports_image_generation: false,
    reasoning_kind: "none",
    default_effort: "",
  },
  {
    id: ALT_MODEL,
    provider_id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1",
    name: "claude-sonnet",
    remote_model: "claude-sonnet",
    kind: "chat",
    enabled: true,
    available: true,
    is_default: false,
    sort_order: 1,
    context_window: 200000,
    max_output_tokens: 8192,
    supports_tools: true,
    supports_vision: false,
    supports_image_generation: false,
    reasoning_kind: "none",
    default_effort: "",
  },
];

function makeApp(options: {
  routines: RoutineDto[];
  runsByRoutine?: Record<string, RoutineRunDto[]>;
  preferredModelId?: string | null;
}) {
  const body = (value: unknown) => ({ body: value });
  const list = (items: unknown[] = []) => body({ items });
  const network: Exclude<NonNullable<OpenOptions["network"]>, "live"> = {
    [`GET ${ORIGIN}/api/v1/auth/me`]: body({
      user: { id: USER, username: "qa-member", display_name: "QA Member", role: "user", enabled: true },
      preferences: {
        language: "en",
        memory_enabled: true,
        computer_default: false,
        preferred_model_id: options.preferredModelId ?? null,
        dictation_mode: "auto",
      },
      main_assistant_id: MAIN,
    }),
    [`GET ${ORIGIN}/api/v1/models`]: list(publishedModels),
    [`GET ${ORIGIN}/api/v1/threads?kind=direct&limit=40`]: list(),
    [`GET ${ORIGIN}/api/v1/bots`]: list(),
    [`GET ${ORIGIN}/api/v1/bot-groups`]: list(),
    [`GET ${ORIGIN}/api/v1/projects`]: list(),
    [`GET ${ORIGIN}/api/v1/routines?assistant_id=${MAIN}`]: list(options.routines),
    [`GET ${ORIGIN}/api/v1/speech/capabilities`]: body({ dictation: false, read_aloud: false }),
  };
  for (const routine of options.routines) {
    network[`GET ${ORIGIN}/api/v1/routines/${routine.id}/runs`] = list(options.runsByRoutine?.[routine.id] ?? []);
  }
  return open("App.tsx", {
    width: 1280,
    height: 800,
    platform: "web",
    locale: "en-US",
    reducedMotion: true,
    network,
    storage: { "ochi.serverOrigin": ORIGIN },
    host: {},
    modules: {
      websocket: { connect: () => ({}) },
      "ochi/core": { "SecureAuth.usesCookies": true, "SecureAuth.getToken": null },
    },
  });
}

test("Scheduled task detail resolves default/explicit model, avoids duplicate Disabled, and shows exact execution count", async () => {
  const zeroRunsDisabled: RoutineDto = {
    id: "task-disabled-zero",
    assistant_id: MAIN,
    name: "QA Task Cand",
    prompt: "Summarize the QA checklist and list open items.",
    schedule: { recurrence: "daily", time_of_day: "09:00", timezone: "Asia/Singapore" },
    delivery_mode: "alongside",
    model_id: null,
    enabled: false,
    next_run_at: "2026-12-11T01:00:00Z",
    execution_count: 0,
    version: 1,
  };
  const truncatedHistoryTask: RoutineDto = {
    id: "task-many-runs",
    assistant_id: MAIN,
    name: "Frequent Check",
    prompt: "Check build health.",
    schedule: { recurrence: "interval", interval_minutes: 30 },
    delivery_mode: "alongside",
    model_id: ALT_MODEL,
    enabled: true,
    next_run_at: "2026-12-10T02:00:00Z",
    last_run_at: "2026-12-10T01:30:00Z",
    last_run_id: "run-latest",
    execution_count: 55,
    version: 2,
  };
  const truncatedRuns: RoutineRunDto[] = [
    { run_id: "run-latest", status: "completed", origin_name: "Frequent Check", created_at: "2026-12-10T01:30:00Z" },
    { run_id: "run-prev", status: "completed", origin_name: "Frequent Check", created_at: "2026-12-10T01:00:00Z" },
  ];

  const app = await makeApp({
    routines: [zeroRunsDisabled, truncatedHistoryTask],
    runsByRoutine: {
      [zeroRunsDisabled.id]: [],
      [truncatedHistoryTask.id]: truncatedRuns,
    },
  });

  await app.waitFor("What shall we work on today?");
  await app.press("label:Scheduled tasks >> nth=0");
  await app.waitFor("QA Task Cand");
  expect(
    app.requests().some((request) => request.url === `${ORIGIN}/api/v1/routines?assistant_id=${MAIN}`),
  ).toBe(true);

  // Open disabled isolated task with 0 executions and default model resolution.
  await app.press("text:QA Task Cand");
  await app.waitFor("Isolated execution");
  await app.waitFor("text:mock-gpt-4o");
  await app.waitFor("text:0 executions");
  // Disabled appears once next to the toggle switch, not repeated in the metadata facts row.
  expect(app.shows("text:Disabled >> nth=0")).toBe(true);
  expect(app.shows("text:Disabled >> nth=1")).toBe(false);

  // Go back and open enabled task with explicit model and exact count > truncated history length.
  await app.press("label:Back to tasks");
  await app.waitFor("Frequent Check");
  await app.press("text:Frequent Check");
  await app.waitFor("text:claude-sonnet");
  await app.waitFor("text:55 executions");
  expect(app.shows("text:2 executions")).toBe(false);
});

test("Scheduled task detail respects preferred_model_id and singular execution count", async () => {
  const singleRunTask: RoutineDto = {
    id: "task-single-run",
    assistant_id: MAIN,
    name: "Single Run Task",
    prompt: "Run once.",
    schedule: { recurrence: "daily", time_of_day: "10:00", timezone: "UTC" },
    delivery_mode: "alongside",
    model_id: null,
    enabled: true,
    next_run_at: "2026-12-11T10:00:00Z",
    last_run_at: "2026-12-10T10:00:00Z",
    last_run_id: "run-1",
    execution_count: 1,
    version: 1,
  };
  const app = await makeApp({
    routines: [singleRunTask],
    preferredModelId: ALT_MODEL,
    runsByRoutine: {
      [singleRunTask.id]: [
        { run_id: "run-1", status: "completed", origin_name: "Single Run Task", created_at: "2026-12-10T10:00:00Z" },
      ],
    },
  });
  await app.waitFor("What shall we work on today?");
  await app.press("label:Scheduled tasks >> nth=0");
  await app.waitFor("Single Run Task");
  await app.press("text:Single Run Task");
  await app.waitFor("text:claude-sonnet");
  await app.waitFor("text:1 execution");
});
