const assert = require("node:assert/strict");
const path = require("node:path");
const test = require("node:test");
const { createLoader } = require("./test-loader.cjs");

const root = path.resolve(__dirname, "../..");

function registerSharedPresentationTests(ts, clientRequire) {
  const load = createLoader(ts, clientRequire);
  const { isStreamableStatus, isLiveRunStatus } = load(path.join(root, "shared/conversation/events.ts"));
  const { createConversationController } = load(path.join(root, "shared/conversation/controller.ts"));
  const { createRunDetail } = load(path.join(root, "shared/conversation/runDetail.ts"));
  const { messagePresentation } = load(path.join(root, "shared/conversation/projection.ts"));
  const { countedSteps, stepFamilies, stepState, toolInfo, toolSubject, subjectKeys } = load(path.join(root, "shared/conversation/tools.ts"));
  const { groupProcessEntries, isGroupableStep, processHasContent } = load(path.join(root, "shared/conversation/processRows.ts"));
  const { describeHeader } = load(path.join(root, "shared/conversation/processHeader.ts"));
  const { planTranscript, stabiliseTranscript } = load(path.join(root, "shared/conversation/transcriptPlan.ts"));
  const { publicWebUrl, website, parseSearchOutput } = load(path.join(root, "shared/conversation/searchSources.ts"));
  const { permissionDecision, permissionAnswerDecision } = load(path.join(root, "shared/conversation/permission.ts"));
  const { effortLabel } = load(path.join(root, "shared/conversation/reasoningLabels.ts"));
  const { stepMotion } = load(path.join(root, "shared/conversation/stepMotion.ts"));
  const { createEntryClock, updateEntryClock, blockTimeRange } = load(path.join(root, "shared/conversation/entryClock.ts"));
  const { processElapsedMilliseconds } = load(path.join(root, "shared/conversation/timing.ts"));
  const { scheduleWallTime, scheduleInstant } = load(path.join(root, "shared/conversation/scheduling.ts"));
  const { preferredChatModel, moveModel, contextLabel } = load(path.join(root, "shared/conversation/models.ts"));
  const { clipText, fileKind, fileLanguage, fileTypeLabel, isSameOrigin, opensInDock, parseDelimited, splitLines } = load(path.join(root, "shared/files.ts"));
  const { groupSessions } = load(path.join(root, "shared/sessionGroups.ts"));
  const { flavorOf, highlightLines } = load(path.join(root, "shared/highlight.ts"));
  const i18n = load(path.join(root, "shared/i18n/index.ts"));
  const { processT } = load(path.join(root, "shared/i18n/process.ts"));

  const step = (id, name, patch = {}) => ({
    id,
    name,
    status: "completed",
    arguments: {},
    ...patch,
  });
  const toolEntry = (id, seq, name, patch = {}) => ({
    id,
    seq,
    source_id: id,
    round_id: "r1",
    kind: "tool",
    step: step(id, name, patch),
  });
  const reasoningEntry = (id, seq, text = "Thinking", done = true) => ({
    id,
    seq,
    source_id: id,
    round_id: "r1",
    kind: "reasoning",
    reasoning: { id, kind: "reasoning", text, done },
  });
  const progressEntry = (id, seq, text, extra = {}) => ({
    id,
    seq,
    source_id: id,
    round_id: "r1",
    kind: "progress",
    text,
    ...extra,
  });

  test("shared status predicates separate streamable runs from live queued runs", () => {
    for (const status of ["running", "waiting_user", "waiting_resource", "cancelling"]) {
      assert.equal(isStreamableStatus(status), true, status);
      assert.equal(isLiveRunStatus(status), true, status);
    }
    assert.equal(isStreamableStatus("queued"), false);
    assert.equal(isLiveRunStatus("queued"), true);
    for (const terminal of ["completed", "failed", "cancelled", "interrupted", undefined]) {
      assert.equal(isStreamableStatus(terminal), false);
      assert.equal(isLiveRunStatus(terminal), false);
    }
  });

  test("queued runs hand off cleanly to streamable and terminal states", async () => {
    const queuedSnapshot = {
      run_id: "r-q",
      session_id: "s1",
      status: "queued",
      seq: 1,
      created_at: "2026-11-10T10:00:00Z",
      updated_at: "2026-11-10T10:00:00Z",
      items: [],
      usage: { input_tokens: 0, output_tokens: 0 },
      artifacts: [],
    };
    const runningSnapshot = { ...queuedSnapshot, status: "running", seq: 2 };
    const completedSnapshot = {
      ...queuedSnapshot,
      status: "completed",
      seq: 3,
      items: [{ id: "t1", seq: 3, source_id: "t1", round_id: "r1", kind: "text", phase: "final", text: "Done." }],
    };

    // 1. messagePresentation immediately surfaces persisted answer when cached snapshot is still queued.
    const pres = messagePresentation(
      { id: "m1", session_id: "s1", role: "assistant", content: "Done.", run_id: "r-q", run_status: "completed", created_at: "2026-11-10T10:00:02Z" },
      queuedSnapshot,
    );
    assert.equal(pres.needsTerminal, true);
    assert.equal(pres.fallback, "Done.");
    assert.equal(pres.copyText, "Done.");

    // 2. createRunDetail reloads terminal snapshot when cached snapshot is queued and history is completed.
    let detailFetches = 0;
    const detail = createRunDetail({
      async run() {
        detailFetches += 1;
        return completedSnapshot;
      },
    });
    detail.setEnabled(true);
    detail.select("r-q", queuedSnapshot, "completed", false);
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(detailFetches, 1);
    assert.equal(detail.getSnapshot().snapshot?.status, "completed");
    detail.setEnabled(false);

    // 3. createConversationController fetches snapshot and opens SSE when head advances queued -> running (same run_id).
    let headCalls = 0;
    let runCalls = 0;
    let streamOpens = 0;
    const controller = createConversationController({
      sessionHead: async () => {
        headCalls += 1;
        return {
          session: { id: "s1", title: "T", model_id: "m", updated_at: "2026-11-10T10:00:00Z", created_at: "2026-11-10T10:00:00Z" },
          history_revision: "h1",
          queue_revision: "q1",
          latest_run: { run_id: "r-q", status: headCalls === 1 ? "queued" : "running", seq: headCalls, updated_at: "2026-11-10T10:00:01Z" },
        };
      },
      messages: async () => [],
      queue: async () => [],
      run: async () => {
        runCalls += 1;
        return runCalls === 1 ? queuedSnapshot : runningSnapshot;
      },
      connect: () => {
        streamOpens += 1;
        return () => {};
      },
      createSession: async () => { throw new Error("unused"); },
      startRun: async () => { throw new Error("unused"); },
      cancelRun: async () => { throw new Error("unused"); },
      resumeRun: async () => { throw new Error("unused"); },
      updateSession: async () => { throw new Error("unused"); },
      listInstructions: async () => [],
      sendInstruction: async () => { throw new Error("unused"); },
      cancelQueuedRun: async () => { throw new Error("unused"); },
      updateQueuedRun: async () => { throw new Error("unused"); },
    }, {});
    try {
      controller.select({ origin: "test", accountId: "u1", sessionId: "s1", draftKey: "d1" });
      controller.setEnabled(true);
      await new Promise((resolve) => setTimeout(resolve, 15));
      assert.equal(controller.getSnapshot().run?.status, "queued");
      assert.equal(headCalls, 1);
      assert.equal(runCalls, 1);
      assert.equal(streamOpens, 0);
      await controller.refresh(true);
      assert.equal(controller.getSnapshot().run?.status, "running");
      assert.equal(headCalls, 2);
      assert.equal(runCalls, 2);
      assert.equal(streamOpens, 1);
    } finally {
      controller.dispose();
    }
  });

  test("mixed-family consecutive groupable executed steps group together", () => {
    const mixed = [
      toolEntry("t5", 5, "generate_image"),
      toolEntry("t1", 1, "exec"),
      toolEntry("t2", 2, "files_read"),
      toolEntry("t3", 3, "web_search"),
      toolEntry("t4", 4, "browser_goto"),
      toolEntry("t6", 6, "mcp_github_search"),
    ];
    const rows = groupProcessEntries(mixed);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].kind, "tools");
    assert.equal(rows[0].id, "t1");
    assert.deepEqual(rows[0].entries.map((e) => e.id), ["t1", "t2", "t3", "t4", "t5", "t6"]);
    assert.equal(stepFamilies(rows[0].entries.map((e) => e.step)).length, 6);

    const broken = groupProcessEntries([
      toolEntry("a", 1, "exec"),
      toolEntry("b", 2, "files_read"),
      toolEntry("bad", 3, "files_write", { status: "failed", outcome: "failure" }),
      toolEntry("c", 4, "browser_goto"),
      toolEntry("req", 5, "request_computer_permission", { status: "running" }),
      toolEntry("q", 6, "computer_queue", { status: "running", output: JSON.stringify({ executed: false }) }),
      toolEntry("skip", 7, "exec", { outcome: "not_executed" }),
      toolEntry("d", 8, "computer_click"),
    ]);
    assert.deepEqual(
      broken.map((r) => [r.kind, r.id]),
      [
        ["tools", "a"],
        ["entry", "bad"],
        ["entry", "c"],
        ["entry", "req"],
        ["entry", "q"],
        ["entry", "skip"],
        ["entry", "d"],
      ],
    );
    assert.equal(isGroupableStep(step("x", "exec", { outcome: "needs_user" })), false);
    assert.equal(processHasContent([progressEntry("p", 1, "Working")]), true);
  });

  test("countedSteps matches canonical server/web executed tool counting rule", () => {
    const entries = [
      toolEntry("ok", 1, "exec", { status: "completed", outcome: "success" }),
      toolEntry("running", 2, "web_search", { status: "running" }),
      toolEntry("failed", 3, "files_read", { status: "failed", outcome: "failure" }),
      toolEntry("needs_user", 4, "browser_resume", { status: "completed", outcome: "needs_user" }),
      toolEntry("req_input", 5, "request_user_input", { status: "completed", outcome: "success" }),
      toolEntry("req_perm", 6, "request_computer_permission", { status: "completed", outcome: "success" }),
      toolEntry("cqueue", 7, "computer_queue", { status: "completed", outcome: "success" }),
      toolEntry("not_exec_outcome", 8, "exec", { status: "completed", outcome: "not_executed", output: '{"executed":true}' }),
      toolEntry("not_exec_json", 9, "computer_click", { status: "completed", output: '  {"executed": false, "status": "paused"}' }),
      toolEntry("empty_outcome_true", 10, "computer_click", { status: "completed", output: '{"executed": true}' }),
      toolEntry("nested_json", 11, "exec", { status: "completed", output: '{"nested":{"executed":false}}' }),
      toolEntry("string_false", 12, "exec", { status: "completed", output: '{"executed":"false"}' }),
      toolEntry("array_json", 13, "exec", { status: "completed", output: '[{"executed":false}]' }),
      toolEntry("malformed_json", 14, "exec", { status: "completed", output: '{"executed": false' }),
      toolEntry("override_outcome", 15, "exec", { status: "completed", outcome: "success", output: '{"executed":false}' }),
    ];
    assert.deepEqual(
      countedSteps(entries).map((s) => s.id),
      [
        "ok",
        "running",
        "failed",
        "needs_user",
        "empty_outcome_true",
        "nested_json",
        "string_false",
        "array_json",
        "malformed_json",
        "override_outcome",
      ],
    );
  });

  test("describeHeader ids roll per phase, not per token, and localize via shared translator", () => {
    i18n.setLanguage("en");
    const thinking1 = describeHeader({
      status: "running",
      active: true,
      entries: [reasoningEntry("r1", 1, "First token", false)],
      durationMs: 1000,
    });
    const thinking2 = describeHeader({
      status: "running",
      active: true,
      entries: [reasoningEntry("r1", 1, "First token and more reasoning", false)],
      durationMs: 2000,
    });
    assert.equal(thinking1.id, "think");
    assert.equal(thinking2.id, "think");
    assert.equal(thinking1.label, "Thinking");

    const runningTool = describeHeader({
      status: "running",
      active: true,
      entries: [
        reasoningEntry("r1", 1, "Done", true),
        toolEntry("t1", 2, "exec", { status: "running", arguments: { command: "echo " + "x".repeat(90) } }),
      ],
      durationMs: 3000,
    });
    assert.equal(runningTool.id, "tool:t1");
    assert.equal(runningTool.state, "running");
    assert.equal(runningTool.label, "Running a command");
    assert.equal(runningTool.mono, true);
    assert.equal(runningTool.sub.length, 81);
    assert.ok(runningTool.sub.endsWith("…"));

    const writing = describeHeader({
      status: "running",
      active: true,
      entries: [reasoningEntry("r1", 1, "Done", true)],
      durationMs: 4000,
    });
    assert.equal(writing.id, "write");
    assert.equal(writing.label, "Writing the reply");

    const replying = describeHeader({
      status: "running",
      active: true,
      entries: [toolEntry("t1", 1, "exec"), progressEntry("p1", 2, "Interim")],
      durationMs: 4500,
    });
    assert.equal(replying.id, "write");
    assert.equal(replying.label, "Responding");

    const waitingQueue = describeHeader({
      status: "waiting_resource",
      active: true,
      entries: [
        toolEntry("q1", 1, "computer_queue", {
          status: "running",
          output: JSON.stringify({
            status: "waiting",
            resource: "project",
            executed: false,
            request_id: "req-1",
            active_wait_ms: 5000,
            waiting_ahead: 1,
          }),
        }),
      ],
      resource: "project:p1",
      durationMs: 5000,
    });
    assert.equal(waitingQueue.state, "waiting");
    assert.equal(waitingQueue.id, "wait:Waiting for workspace");
    assert.equal(waitingQueue.queue?.resource, "project");

    const done = describeHeader({
      status: "completed",
      active: false,
      entries: [toolEntry("t1", 1, "exec"), toolEntry("t2", 2, "files_read")],
      durationMs: 65_000,
    });
    assert.equal(done.id, "done");
    assert.equal(done.state, "done");
    assert.equal(done.label, "Processed");
    assert.equal(done.sub, "2 tool calls");
    assert.equal(done.duration, "1m 5s");

    const custom = describeHeader(
      { status: "queued", active: true, entries: [], durationMs: null },
      (key) => `custom:${key}`,
    );
    assert.equal(custom.id, "queued");
    assert.equal(custom.label, "custom:status.queued");
  });

  test("planTranscript handles unmarked-final, commentary-only, terminal-prose and stabilisation", () => {
    // 1. Unmarked final after work: folds work + earlier commentary into folded block above ending prose
    const unmarkedAfterWork = [
      progressEntry("p1", 1, "Checking repo"),
      reasoningEntry("r1", 2, "Inspecting files"),
      toolEntry("t1", 3, "files_read"),
      progressEntry("p2", 4, "Final unmarked answer"),
    ];
    const unmarkedPlan = planTranscript(unmarkedAfterWork, "completed");
    assert.equal(unmarkedPlan.folded, true);
    assert.deepEqual(unmarkedPlan.answers.map((e) => e.id), ["p2"]);
    assert.deepEqual(
      unmarkedPlan.items.map((item) => [item.kind, item.kind === "process" ? item.role : item.entry.id]),
      [["process", "folded"], ["prose", "p2"]],
    );
    assert.deepEqual(unmarkedPlan.items[0].entries.map((e) => e.id), ["p1", "r1", "t1"]);

    // 2. Unmarked without work: stays plain prose, never folded
    const unmarkedPure = [progressEntry("p1", 1, "Hello"), progressEntry("p2", 2, "World")];
    const purePlan = planTranscript(unmarkedPure, "completed");
    assert.equal(purePlan.folded, false);
    assert.deepEqual(purePlan.items.map((i) => i.key), ["p1", "p2"]);

    // 3. Commentary-only after work (work came last, no final answer): never folded; interim prose stays visible
    const commentaryOnly = [
      progressEntry("p1", 1, "Looking into it", { pending: false }),
      toolEntry("t1", 2, "exec"),
    ];
    const commentaryPlan = planTranscript(commentaryOnly, "completed");
    assert.equal(commentaryPlan.folded, false);
    assert.equal(commentaryPlan.answers.length, 0);
    assert.deepEqual(
      commentaryPlan.items.map((i) => [i.kind, i.key]),
      [["prose", "p1"], ["process", "process:t1"]],
    );

    // 4. Queued active run ending in prose gets live tail process block
    const queuedPlan = planTranscript([progressEntry("p1", 1, "Starting")], "queued");
    assert.equal(queuedPlan.items.at(-1)?.key, "process:tail");
    assert.equal(queuedPlan.items.at(-1)?.role, "tail");

    // 5. Terminal failed/interrupted/cancelled keeps all public prose in place
    for (const status of ["failed", "interrupted", "cancelled"]) {
      const terminal = planTranscript(
        [progressEntry("p1", 1, "First"), toolEntry("t1", 2, "exec"), progressEntry("p2", 3, "Answer", { final: true })],
        status,
      );
      assert.equal(terminal.folded, false);
      assert.equal(terminal.answers.length, 0);
      assert.deepEqual(terminal.items.map((i) => i.key), ["p1", "process:t1", "p2"]);
    }

    // 6. stabiliseTranscript preserves unchanged process block object references
    const first = planTranscript([toolEntry("t1", 1, "exec"), progressEntry("p1", 2, "Mid")], "running").items;
    const prev = new Map(first.map((item) => [item.key, item]));
    const second = planTranscript([first[0].entries[0], progressEntry("p1", 2, "Mid"), toolEntry("t2", 3, "files_read")], "running").items;
    const stabilised = stabiliseTranscript(second, prev);
    assert.equal(stabilised[0], first[0]);
    assert.notEqual(stabilised[2], first[2]);
  });

  test("toolSubject covers every key in priority order, coordinates, paths and unknown humanization", () => {
    assert.ok(subjectKeys.length >= 19);
    for (let index = 0; index < subjectKeys.length; index++) {
      const key = subjectKeys[index];
      const args = { [key]: `val-${key}` };
      for (let later = index + 1; later < subjectKeys.length; later++) {
        args[subjectKeys[later]] = `later-${subjectKeys[later]}`;
      }
      if (index > 0) args[subjectKeys[0]] = "   ";
      assert.equal(toolSubject(step("s", "exec", { arguments: args })), `val-${key}`, key);
    }
    assert.equal(toolSubject(step("s", "computer_click", { arguments: { x: 120, y: 340 } })), "(120, 340)");
    assert.equal(toolSubject(step("s", "files_read", { arguments: { paths: ["a.ts", "b.ts"] } })), "a.ts, b.ts");
    assert.equal(toolSubject(step("s", "exec", { arguments: {} })), "");
    assert.equal(toolSubject(step("s", "mcp_github_list_issues", { arguments: {} })), "github list issues");
    assert.equal(toolSubject(step("s", "custom_vendor_tool", { arguments: {} })), "custom vendor tool");
  });

  test("shared presentation utilities satisfy Web and Mobile invariants across locales", () => {
    i18n.setLanguage("zh-TW");
    assert.equal(effortLabel(""), "提供者預設");
    assert.equal(effortLabel("xhigh"), "極高");
    assert.equal(effortLabel("budget:2048"), "思考預算 · 2,048 tokens");
    assert.equal(toolInfo("unknown_tool", processT).known, false);

    assert.equal(permissionDecision(step("p", "request_computer_permission", { status: "running" })), null);
    assert.equal(permissionDecision(step("p", "request_computer_permission", { output: "Allowed for this turn only." })), "once");
    assert.equal(permissionDecision(step("p", "request_computer_permission", { output: "Computer access denied." })), "denied");
    assert.equal(permissionAnswerDecision("allow_session"), "conversation");

    assert.equal(publicWebUrl("http://127.0.0.1/x"), null);
    assert.equal(website("https://www.example.com/a")?.host, "example.com");
    assert.equal(parseSearchOutput(step("s", "web_search", { output: JSON.stringify({ query: "q", results: [{ url: "https://example.com" }] }) }))?.results.length, 1);

    assert.equal(stepMotion("web_fetch", "search"), "ripple");
    assert.equal(fileKind({ name: "table.csv", mime_type: "text/plain" }), "csv");
    assert.equal(fileTypeLabel({ name: "icon.svg", mime_type: "image/svg+xml" }), "SVG");
    assert.equal(opensInDock({ name: "icon.svg", mime_type: "image/svg+xml" }), true);
    assert.deepEqual(parseDelimited("a,b\n1,2"), [["a", "b"], ["1", "2"]]);

    const clock = createEntryClock([toolEntry("hist", 1, "exec")]);
    updateEntryClock(clock, [toolEntry("hist", 1, "exec"), toolEntry("live", 2, "exec", { status: "running" })], 1000);
    updateEntryClock(clock, [toolEntry("hist", 1, "exec"), toolEntry("live", 2, "exec", { status: "completed" })], 2500);
    assert.deepEqual(blockTimeRange([toolEntry("live", 2, "exec")], clock), {
      createdAt: new Date(1000).toISOString(),
      updatedAt: new Date(2500).toISOString(),
    });
    assert.equal(processElapsedMilliseconds("2026-01-01T00:00:00Z", "2026-01-01T00:00:10Z", false, 9999999999999), 10_000);

    assert.equal(scheduleWallTime("2026-06-01T12:00:00Z", "UTC"), "2026-06-01T12:00");
    assert.equal(scheduleInstant("2026-06-01T12:00", "UTC"), "2026-06-01T12:00:00.000Z");

    assert.equal(preferredChatModel([{ id: "a", is_default: false }, { id: "b", is_default: true }], "")?.id, "b");
    assert.deepEqual(moveModel(["a", "b", "c"], "c", -1), ["a", "c", "b"]);
    assert.equal(contextLabel(128000), "128K");

    const grouped = groupSessions(
      [{ id: "1", updated_at: "2026-11-10T10:00:00Z", pinned_at: "2026-11-10T11:00:00Z" }],
      new Date("2026-11-10T12:00:00Z"),
    );
    assert.equal(grouped[0].items[0].pinned_at, "2026-11-10T11:00:00Z");

    assert.equal(flavorOf("main.py"), "hash");
    const pyLines = highlightLines("def f():\n  s = 'hi' # note\n  return 1", "hash");
    assert.equal(pyLines.length, 3);
    assert.equal(pyLines[1].some((tok) => tok.cls === "tk-s" && tok.text === "'hi'"), true);
    assert.equal(pyLines[1].some((tok) => tok.cls === "tk-c" && tok.text === "# note"), true);
    const mdLines = highlightLines("# Title\n`code`", "markdown");
    assert.equal(mdLines[0].some((tok) => tok.cls === "tk-f"), true);
    assert.equal(mdLines[1].some((tok) => tok.cls === "tk-s"), true);

    // Prototype-chain safety and private-origin boundaries.
    assert.equal(toolInfo("toString", processT).known, false);
    assert.equal(effortLabel("toString", processT), "toString");
    assert.equal(fileKind({ name: "a.constructor", mime_type: "application/octet-stream" }), "binary");
    assert.equal(fileLanguage("a.constructor"), "text");
    assert.equal(isSameOrigin("/api/files/1/content", "https://ochi.example/chat"), true);
    assert.equal(isSameOrigin("https://evil.example/x", "https://ochi.example/chat"), false);
    assert.equal(isSameOrigin("javascript:alert(1)", "about:blank"), false);
    assert.deepEqual(splitLines("a\r\nb\n"), ["a", "b"]);
    assert.equal(clipText("short").truncated, false);
  });
}

module.exports = { registerSharedPresentationTests };
