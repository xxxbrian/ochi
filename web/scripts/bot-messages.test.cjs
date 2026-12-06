const assert = require("node:assert/strict");
const path = require("node:path");
const test = require("node:test");
const load = require("../../shared/conversation/test-loader.cjs").createLoader(
  require("typescript"),
  require,
);

const {
  HANDOFF_MARKER,
  EVERYONE_ID,
  splitHandoff,
  parsePeerReply,
  parseApproval,
  localizeApproval,
  humanizeTool,
  messageOrigin,
  mentionQuery,
  filterMentions,
  applyMention,
  mentionSpans,
  chronologicalGroupEntries,
} = load(path.resolve(__dirname, "../../shared/botMessages.ts"));
const { needsDateSeparator } = load(path.resolve(__dirname, "../../shared/conversation/messageTime.ts"));

test("splitHandoff parses server handoff suffix and strips marker + array", () => {
  const payload = JSON.stringify([
    "user: Please summarize Q3 revenue",
    "assistant: Revenue grew 18% YoY.",
    "system: Workspace note",
    "plain note without prefix",
  ]);
  const content = `Continue this in Finance.${HANDOFF_MARKER}${payload}`;
  assert.deepEqual(splitHandoff(content), {
    text: "Continue this in Finance.",
    excerpts: [
      { role: "user", text: "Please summarize Q3 revenue" },
      { role: "assistant", text: "Revenue grew 18% YoY." },
      { role: "other", text: "Workspace note" },
      { role: "other", text: "plain note without prefix" },
    ],
  });
});

test("splitHandoff handles CJK text, missing marker, malformed JSON, and non-string arrays", () => {
  const cjk = `帮我跟进这件事${HANDOFF_MARKER}${JSON.stringify([
    "user: 请把这份报告发给设计团队：包含最新截图",
    "assistant: 好的，我先整理要点。",
  ])}`;
  assert.deepEqual(splitHandoff(cjk), {
    text: "帮我跟进这件事",
    excerpts: [
      { role: "user", text: "请把这份报告发给设计团队：包含最新截图" },
      { role: "assistant", text: "好的，我先整理要点。" },
    ],
  });

  assert.deepEqual(splitHandoff("Regular user prompt"), {
    text: "Regular user prompt",
    excerpts: [],
  });

  const malformed = `Draft${HANDOFF_MARKER}["user: unclosed`;
  assert.deepEqual(splitHandoff(malformed), { text: malformed, excerpts: [] });

  const notArray = `Draft${HANDOFF_MARKER}{"role":"user"}`;
  assert.deepEqual(splitHandoff(notArray), { text: notArray, excerpts: [] });

  const nonStringItem = `Draft${HANDOFF_MARKER}["user: ok", 42]`;
  assert.deepEqual(splitHandoff(nonStringItem), { text: nonStringItem, excerpts: [] });

  const quotedMarker = `Prompt mentioning ${HANDOFF_MARKER}text${HANDOFF_MARKER}["user: real"]`;
  assert.deepEqual(splitHandoff(quotedMarker), {
    text: `Prompt mentioning ${HANDOFF_MARKER}text`,
    excerpts: [{ role: "user", text: "real" }],
  });
});

test("parsePeerReply parses all run statuses, unknown status, and rejects non-peer text", () => {
  const statuses = [
    "running",
    "queued",
    "waiting_user",
    "waiting_resource",
    "cancelling",
    "completed",
    "cancelled",
    "failed",
    "interrupted",
  ];
  for (const status of statuses) {
    assert.deepEqual(
      parsePeerReply(`Result for request 754ee93a-1234-5678-9abc-def012345678 (${status}).\nDone.`),
      {
        requestRunId: "754ee93a-1234-5678-9abc-def012345678",
        status,
        body: "Done.",
      },
    );
  }

  assert.deepEqual(parsePeerReply("Result for request req-9 (timed_out).\nLine 1\nLine 2"), {
    requestRunId: "req-9",
    status: "unknown",
    body: "Line 1\nLine 2",
  });

  assert.deepEqual(parsePeerReply("Result for request req-10 (completed).\n"), {
    requestRunId: "req-10",
    status: "completed",
    body: "",
  });

  assert.deepEqual(parsePeerReply("Result for request req-11 (completed)."), {
    requestRunId: "req-11",
    status: "completed",
    body: "",
  });

  assert.equal(parsePeerReply("Hello world"), null);
  assert.equal(parsePeerReply("Result for request req-1 (completed). trailing text"), null);
});

test("humanizeTool formats mcp, bot, and snake/kebab/camel tool names", () => {
  assert.deepEqual(humanizeTool("mcp_gmail_send_message"), {
    service: "Gmail",
    action: "Send message",
  });
  assert.deepEqual(humanizeTool("mcp_google-calendar_create_event"), {
    service: "Google Calendar",
    action: "Create event",
  });
  assert.deepEqual(humanizeTool("mcp_slack_postMessage"), {
    service: "Slack",
    action: "Post message",
  });
  assert.deepEqual(humanizeTool("mcp_untrusted"), {
    action: "Mcp untrusted",
  });
  assert.deepEqual(humanizeTool("bot_manage_routine"), {
    action: "Manage routine",
  });
  assert.deepEqual(humanizeTool("bot_manage_profile"), {
    action: "Manage profile",
  });
  assert.deepEqual(humanizeTool("exec"), {
    action: "Exec",
  });
  assert.deepEqual(humanizeTool("send-followUpEmail"), {
    action: "Send follow up email",
  });
  assert.deepEqual(humanizeTool(""), { action: "" });
});

test("parseApproval parses JSON objects, nested values, long values, empty args, and invalid JSON", () => {
  const args = {
    time_of_day: "09:00",
    in_chat: true,
    interval_minutes: 60,
    notes: "",
    deleted_at: null,
    weekdays: [1, 3, 5],
    config: { retry: 2, mode: "strict" },
  };
  const parsed = parseApproval(`mcp_gmail_send_message\n${JSON.stringify(args)}`);
  assert.equal(parsed.tool, "mcp_gmail_send_message");
  assert.equal(parsed.service, "Gmail");
  assert.equal(parsed.action, "Send message");
  assert.equal(parsed.raw, JSON.stringify(args, null, 2));
  assert.deepEqual(parsed.fields, [
    { key: "time_of_day", label: "Time of day", value: "09:00", kind: "text", long: false },
    { key: "in_chat", label: "In chat", value: "true", kind: "text", long: false },
    { key: "interval_minutes", label: "Interval minutes", value: "60", kind: "text", long: false },
    { key: "notes", label: "Notes", value: "", kind: "empty", long: false },
    { key: "deleted_at", label: "Deleted at", value: "", kind: "empty", long: false },
    { key: "weekdays", label: "Weekdays", value: "[1,3,5]", kind: "json", long: false },
    {
      key: "config",
      label: "Config",
      value: '{"retry":2,"mode":"strict"}',
      kind: "json",
      long: false,
    },
  ]);

  const boundary = parseApproval(
    `bot_manage_routine\n${JSON.stringify({
      exact_chars: "a".repeat(160),
      over_chars: "a".repeat(161),
      exact_lines: "1\n2\n3",
      over_lines: "1\n2\n3\n4",
    })}`,
  );
  assert.deepEqual(
    boundary.fields.map((field) => [field.key, field.long]),
    [
      ["exact_chars", false],
      ["over_chars", true],
      ["exact_lines", false],
      ["over_lines", true],
    ],
  );

  assert.deepEqual(parseApproval("exec"), {
    tool: "exec",
    action: "Exec",
    fields: [],
    raw: "",
  });
  assert.deepEqual(parseApproval("exec\n   "), {
    tool: "exec",
    action: "Exec",
    fields: [],
    raw: "",
  });

  const invalid = parseApproval("exec\n{not json");
  assert.deepEqual(invalid, {
    tool: "exec",
    action: "Exec",
    fields: [{ key: "", label: "", value: "{not json", kind: "text", long: false }],
    raw: "{not json",
  });

  const nonObject = parseApproval('exec\n["ls", "-la"]');
  assert.deepEqual(nonObject, {
    tool: "exec",
    action: "Exec",
    fields: [{ key: "", label: "", value: '["ls", "-la"]', kind: "text", long: false }],
    raw: '[\n  "ls",\n  "-la"\n]',
  });
});

test("messageOrigin returns known origins and defaults to human", () => {
  for (const origin of [
    "human",
    "handoff",
    "peer",
    "peer_reply",
    "routine",
    "group",
    "legacy_schedule",
  ]) {
    assert.equal(messageOrigin({ role: "user", origin }), origin);
  }
  assert.equal(messageOrigin({ role: "user" }), "human");
  assert.equal(messageOrigin({ role: "assistant", origin: undefined }), "human");
  assert.equal(messageOrigin({ role: "user", origin: "unexpected" }), "human");
});

test("mentionQuery detects valid @ tokens and rejects word-internal, multiline, and overlong queries", () => {
  assert.deepEqual(mentionQuery("@", 1), { start: 0, end: 1, query: "" });
  assert.deepEqual(mentionQuery("@Res", 4), { start: 0, end: 4, query: "Res" });
  assert.deepEqual(mentionQuery("Hi @Research QA", 15), {
    start: 3,
    end: 15,
    query: "Research QA",
  });
  assert.deepEqual(mentionQuery("(@alpha", 7), { start: 1, end: 7, query: "alpha" });
  assert.deepEqual(mentionQuery("你好，@研究", 6), { start: 3, end: 6, query: "研究" });
  assert.deepEqual(mentionQuery("Hi @re and more", 6), { start: 3, end: 6, query: "re" });

  assert.equal(mentionQuery("email@example", 13), null);
  assert.equal(mentionQuery("@alpha\nbeta", 11), null);
  assert.equal(mentionQuery("@alpha\tbeta", 11), null);
  assert.equal(mentionQuery("@ ", 2), null);
  assert.equal(mentionQuery("@Research  QA", 13), null);
  assert.equal(mentionQuery("@alpha", 0), null);

  const exact40 = `@${"a".repeat(40)}`;
  assert.deepEqual(mentionQuery(exact40, exact40.length), {
    start: 0,
    end: 41,
    query: "a".repeat(40),
  });
  const over40 = `@${"a".repeat(41)}`;
  assert.equal(mentionQuery(over40, over40.length), null);
});

test("filterMentions puts matching everyone first, then prefix before contains, stably", () => {
  const bots = [
    { id: "1", name: "Beta Research", description: "Checks sources" },
    { id: "2", name: "Research QA", description: "Verifies claims" },
    { id: "3", name: "Researcher", description: "Deep dives" },
    { id: "4", name: "Ops", description: "Deployments" },
  ];

  assert.deepEqual(
    filterMentions(bots, "", "everyone").map((item) => item.id),
    [EVERYONE_ID, "1", "2", "3", "4"],
  );

  assert.deepEqual(
    filterMentions(bots, "res", "everyone").map((item) => item.id),
    ["2", "3", "1"],
  );

  assert.deepEqual(
    filterMentions(bots, "EV", "everyone").map((item) => item.id),
    [EVERYONE_ID],
  );

  assert.deepEqual(
    filterMentions(bots, "所有", "所有人").map((item) => [item.id, item.name]),
    [[EVERYONE_ID, "所有人"]],
  );

  const withEveryone = [{ id: EVERYONE_ID, name: "everyone", description: "All bots" }, ...bots];
  assert.deepEqual(
    filterMentions(withEveryone, "", "everyone").map((item) => item.id),
    [EVERYONE_ID, "1", "2", "3", "4"],
  );
});

test("applyMention inserts @Name with a single trailing space and updates caret", () => {
  const q1 = mentionQuery("Hi @re", 6);
  assert.deepEqual(applyMention("Hi @re", q1, "Research QA"), {
    text: "Hi @Research QA ",
    caret: 16,
  });

  const q2 = mentionQuery("Hi @re please check", 6);
  assert.deepEqual(applyMention("Hi @re please check", q2, "Research"), {
    text: "Hi @Research please check",
    caret: 13,
  });

  const q3 = mentionQuery("Hi @re  please", 6);
  assert.deepEqual(applyMention("Hi @re  please", q3, "Research"), {
    text: "Hi @Research please",
    caret: 13,
  });
});

test("mentionSpans mirrors server groupMention rules, longest match, aliases, and excludes emails", () => {
  assert.deepEqual(mentionSpans("", ["Research"]), []);
  assert.deepEqual(mentionSpans("No mentions here", ["Research"]), [
    { text: "No mentions here" },
  ]);

  assert.deepEqual(
    mentionSpans("@Research QA, ask @research and @Researcher", ["Research", "Research QA"]),
    [
      { text: "@Research QA", mention: "Research QA" },
      { text: ", ask " },
      { text: "@research", mention: "Research" },
      { text: " and @Researcher" },
    ],
  );

  assert.deepEqual(mentionSpans("Write to email@example.com today", ["example", "example.com"]), [
    { text: "Write to email@example.com today" },
  ]);

  assert.deepEqual(mentionSpans("Hi @everyone, @ALL and @所有人！", ["Ops"]), [
    { text: "Hi " },
    { text: "@everyone", mention: "everyone" },
    { text: ", " },
    { text: "@ALL", mention: "all" },
    { text: " and " },
    { text: "@所有人", mention: "所有人" },
    { text: "！" },
  ]);

  assert.deepEqual(mentionSpans("Ping @all now", ["All"]), [
    { text: "Ping " },
    { text: "@all", mention: "All" },
    { text: " now" },
  ]);
});

test("needsDateSeparator checks missing previous, local day change, and gap boundaries", () => {
  const local = (year, month, day, hour, minute, second = 0) =>
    new Date(year, month - 1, day, hour, minute, second).toISOString();

  const t1 = local(2026, 12, 5, 10, 0, 0);
  assert.equal(needsDateSeparator(undefined, t1), true);
  assert.equal(needsDateSeparator("", t1), true);
  assert.equal(needsDateSeparator(t1, "not-a-date"), false);
  assert.equal(needsDateSeparator("not-a-date", t1), true);

  assert.equal(needsDateSeparator(t1, local(2026, 12, 5, 10, 14, 59)), false);
  assert.equal(needsDateSeparator(t1, local(2026, 12, 5, 10, 15, 0)), true);
  assert.equal(needsDateSeparator(t1, local(2026, 12, 5, 10, 5, 0), 5), true);
  assert.equal(needsDateSeparator(t1, local(2026, 12, 5, 10, 4, 59), 5), false);

  const late = local(2026, 12, 5, 23, 59, 0);
  const earlyNextDay = local(2026, 12, 6, 0, 1, 0);
  assert.equal(needsDateSeparator(late, earlyNextDay), true);
});

test("chronologicalGroupEntries puts the user's input before a reply started at the same instant", () => {
  const at = "2026-12-06T07:37:00.123456Z";
  const entries = [
    { id: "run-b", bot_id: "bot-1", created_at: at },
    { id: "input", bot_id: "", created_at: at },
    { id: "older", bot_id: "bot-2", created_at: "2026-12-06T07:30:00Z" },
    { id: "later", bot_id: "bot-1", created_at: "2026-12-06T07:38:00Z" },
  ];
  assert.deepEqual(chronologicalGroupEntries(entries).map((entry) => entry.id), ["older", "input", "run-b", "later"]);
  const replies = [{ id: "a", bot_id: "x", created_at: at }, { id: "b", bot_id: "y", created_at: at }];
  assert.deepEqual(chronologicalGroupEntries(replies).map((entry) => entry.id), ["a", "b"], "ties between replies keep server order");
});

test("localizeApproval labels Ochi's own Bot tool arguments and keeps external values and the raw request", () => {
  const { botMessages } = load(path.resolve(__dirname, "../../shared/i18n/bots.ts"));
  const shared = {
    "common.name": "名称", "schedule.frequency": "频率", "schedule.once": "单次", "schedule.daily": "每天",
    "schedule.weekly": "每周", "schedule.interval": "固定间隔", "schedule.time": "时间", "schedule.timezone": "时区",
    "schedule.intervalMinutes": "间隔（分钟）",
  };
  const zh = (key) => shared[key] ?? botMessages[key]["zh-CN"];
  const args = {
    name: "Daily brief", prompt: "Summarize", recurrence: "weekly", timezone: "Asia/Shanghai", time_of_day: "09:00",
    weekdays: [1, 3, 5], in_chat: false, enabled: true, unknown_key: true,
  };
  const request = parseApproval(`bot_manage_routine\n${JSON.stringify(args)}`);
  const localized = localizeApproval(request, zh, "zh-CN");
  assert.deepEqual(localized.fields.map((field) => [field.key, field.label, field.value]), [
    ["name", "名称", "Daily brief"],
    ["prompt", "指令", "Summarize"],
    ["recurrence", "频率", "每周"],
    ["timezone", "时区", "Asia/Shanghai"],
    ["time_of_day", "时间", "09:00"],
    ["weekdays", "星期", "周一、周三、周五"],
    ["in_chat", "运行方式", "与聊天并行"],
    ["enabled", "启用", "是"],
    ["unknown_key", "Unknown key", "true"],
  ]);
  assert.equal(localized.fields.find((field) => field.key === "weekdays").kind, "text");
  assert.equal(localized.raw, request.raw);

  const odd = localizeApproval(parseApproval(`bot_manage_routine\n${JSON.stringify({ recurrence: "hourly", enabled: "yes", weekdays: [0, 9] })}`), zh, "zh-CN");
  assert.deepEqual(odd.fields.map((field) => [field.label, field.value, field.kind]), [
    ["频率", "hourly", "text"],
    ["启用", "yes", "text"],
    ["星期", "[0,9]", "json"],
  ]);

  const external = parseApproval(`mcp_gmail_send_message\n${JSON.stringify({ name: "x", enabled: true })}`);
  assert.equal(localizeApproval(external, zh, "zh-CN"), external);
});

test("decision wording names the action in the interface language and follows the recorded outcome", () => {
  const { waitingAction, decisionOutcome, decisionReceipt, mergeDecisions } = load(path.resolve(__dirname, "../../shared/botDecisions.ts"));
  const { botMessages } = load(path.resolve(__dirname, "../../shared/i18n/bots.ts"));
  const { processMessages } = load(path.resolve(__dirname, "../../shared/i18n/process.ts"));
  const translator = (language) => (key, params = {}) => {
    const entry = botMessages[key] ?? processMessages[key];
    assert.ok(entry, `missing ${key}`);
    return entry[language].replace(/\{(\w+)\}/g, (_, name) => params[name] ?? "");
  };
  const zh = translator("zh-CN"), en = translator("en");
  const image = { kind: "uncertain", question: "generate_image" };
  assert.deepEqual(waitingAction(image, zh, "zh-CN"), { label: "生成图片", phrase: "生成图片" });
  assert.deepEqual(waitingAction(image, en, "en"), { label: "Generate image", phrase: "generate image" });
  const routine = { kind: "approval", question: 'bot_manage_routine\n{"name":"x"}' };
  assert.deepEqual(waitingAction(routine, en, "en"), { label: "Change a routine", phrase: "change a routine" });
  assert.deepEqual(waitingAction({ kind: "approval", question: "mcp_gmail_send_message\n{}" }, zh, "zh-CN"), { label: "Gmail · Send message", phrase: "使用 Gmail · Send message" });
  assert.deepEqual(waitingAction({ kind: "question", question: "Which?" }, zh, "zh-CN"), { label: "", phrase: "" });

  assert.equal(decisionOutcome("approval", "approve"), "approved");
  assert.equal(decisionOutcome("approval", "deny"), "denied");
  assert.equal(decisionOutcome("uncertain", "verified"), "continued");
  assert.equal(decisionOutcome("uncertain", "stop"), "stopped");
  assert.equal(decisionOutcome("computer_permission", "allow_session"), "allowed_chat");
  assert.equal(decisionOutcome("question", "Ready"), "answered");

  const receipt = (decision) => decisionReceipt(decision, zh, "zh-CN");
  assert.equal(receipt({ ...routine, outcome: "approved" }), "已批准 · 修改例程");
  assert.equal(receipt({ ...routine, outcome: "denied" }), "已拒绝 · 修改例程");
  assert.equal(receipt({ ...routine, outcome: "expired" }), "已失效 · 修改例程");
  assert.equal(receipt({ ...image, outcome: "continued" }), "已核对并继续 · 生成图片");
  assert.equal(receipt({ ...image, outcome: "stopped" }), "已停止 · 生成图片");
  assert.equal(receipt({ kind: "computer_permission", question: "", outcome: "allowed_chat" }), "已在此聊天中允许");
  assert.equal(receipt({ kind: "question", question: "Which?", outcome: "answered", answer: "Ready" }), "已回答 · Ready");

  const recorded = [{ id: "c1", kind: "approval", question: "x", outcome: "denied", at: "2026-12-06T00:00:00Z" }];
  const local = [{ id: "c1", kind: "approval", question: "x", outcome: "approved", at: "2026-12-06T00:00:01Z" },
    { id: "c2", kind: "approval", question: "x", outcome: "approved", at: "2026-12-06T00:00:02Z" }];
  assert.deepEqual(mergeDecisions(recorded, local).map((item) => [item.id, item.outcome]), [["c1", "denied"], ["c2", "approved"]],
    "the server's record wins; an answer it has not reported yet stays");
  assert.deepEqual(mergeDecisions(undefined, undefined), []);
});

test("a run's end distinguishes an expired wait from a person's Stop without changing its lifecycle", () => {
  const { runEnd } = load(path.resolve(__dirname, "../../shared/botDecisions.ts"));
  const decision = (outcome) => ({ kind: "approval", question: "bot_manage_routine\n{}", outcome, at: "2026-12-06T00:00:00Z" });
  assert.equal(runEnd("cancelled", [decision("expired")]), "expired");
  assert.equal(runEnd("cancelled", [decision("stopped")]), "cancelled", "Stop of a parked wait");
  assert.equal(runEnd("cancelled", undefined), "cancelled", "Stop of a working run");
  assert.equal(runEnd("cancelled", [decision("expired"), decision("approved")]), "cancelled", "the last decision decides");
  assert.equal(runEnd("failed", [decision("expired")]), "failed", "only a cancelled run reads expired");
  assert.equal(runEnd(undefined, undefined), undefined);
  assert.deepEqual(parsePeerReply("Result for request r1 (expired).\nNobody approved in time."),
    { requestRunId: "r1", status: "expired", body: "Nobody approved in time." });
  assert.equal(parsePeerReply("Result for request r1 (cancelled).\n").status, "cancelled");
});

test("routine results are labelled by the name their run recorded, never by a client-side routine lookup", () => {
  const fs = require("node:fs");
  const read = (file) => fs.readFileSync(path.resolve(__dirname, "../src", file), "utf8");
  const list = read("components/MessageList.tsx");
  assert.match(list, /<RoutineMeta message=\{message\} name=\{message\.origin_name\} \/>/, "in-chat routine turn");
  assert.match(list, /<RoutineResultMeta at=\{message\.run_created_at \?\? message\.created_at\} name=\{message\.origin_name\} \/>/, "alongside result");
  for (const file of ["App.tsx", "components/MessageList.tsx", "components/bots/BotPanel.tsx"]) {
    assert.doesNotMatch(read(file), /routineNames|routineRevision|onRoutineRan/, file);
  }
  assert.doesNotMatch(read("App.tsx"), /botsApi\.routines\(/, "the chat never fetches routines to name a result");
});
