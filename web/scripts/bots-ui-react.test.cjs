const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { JSDOM } = require("jsdom");
const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "https://client.example.invalid/" });
Object.assign(globalThis, {
  window: dom.window, document: dom.window.document, HTMLElement: dom.window.HTMLElement,
  Element: dom.window.Element, Node: dom.window.Node, MutationObserver: dom.window.MutationObserver,
  getComputedStyle: dom.window.getComputedStyle, IS_REACT_ACT_ENVIRONMENT: true,
  requestAnimationFrame: (callback) => setTimeout(callback, 0), cancelAnimationFrame: clearTimeout,
});
Object.defineProperty(globalThis, "navigator", { value: dom.window.navigator, configurable: true });
const React = require("react");
const { render, act, cleanup, fireEvent } = require("@testing-library/react");
const { createLoader } = require("../../shared/conversation/test-loader.cjs");
const { createI18nHarness } = require("./i18n-harness.cjs");
const root = path.resolve(__dirname, "../..");
const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); await new Promise((resolve) => setTimeout(resolve, 20)); };

function setup() {
  const locale = createI18nHarness("en");
  const load = createLoader(require("typescript"), require, {
    [path.join(root, "web/src/lib/i18n.ts")]: locale.web,
    [path.join(root, "web/src/lib/api.ts")]: { isActiveStatus: (status) => ["running", "queued", "waiting_user", "waiting_resource", "cancelling"].includes(status), api: {}, botsApi: {} },
  });
  return {
    t: locale.web.t,
    runtime: locale.runtime,
    ...load(path.join(root, "web/src/components/WaitingInputCard.tsx")),
    ...load(path.join(root, "web/src/components/bots/MentionPicker.tsx")),
    ...load(path.join(root, "web/src/components/bots/SidebarBots.tsx")),
  };
}
const bot = (id, name, extra = {}) => ({ id, session_id: `s-${id}`, name, description: `${name} duties`, version: 1, ...extra });
async function mount(element) {
  let view;
  await act(async () => { view = render(element); await flush(); });
  return view;
}
const buttons = (view) => [...view.container.querySelectorAll("button")];
const button = (view, label) => buttons(view).find((node) => node.textContent === label);
test.afterEach(cleanup);

test("Computer permission offers once, the persistent chat grant and deny, then settles in one line", async () => {
  const { WaitingInputCard, t } = setup();
  const answers = [];
  const view = await mount(React.createElement(WaitingInputCard, {
    waiting: { id: "W", kind: "computer_permission", question: "Open the invoices folder" }, runId: "R", bot: bot("b1", "Mailroom"),
    onResume: async (run, answer, checkpoint) => { answers.push([run, answer, checkpoint]); },
  }));
  assert.match(view.container.textContent, /Mailroom wants to use the Computer/);
  assert.deepEqual(buttons(view).map((node) => node.textContent), [t("bot.allowOnce"), t("bot.alwaysAllowChat"), t("bot.deny")]);
  await act(async () => { fireEvent.click(button(view, t("bot.alwaysAllowChat"))); await flush(); });
  assert.deepEqual(answers, [["R", "allow_session", "W"]]);
  assert.equal(view.container.querySelector(".wc-settled")?.textContent, t("bot.allowedChat"));
  assert.equal(buttons(view).length, 0, "a settled card has no buttons");
});

test("approval cards humanize the tool, list arguments and keep raw JSON behind a disclosure", async () => {
  const { WaitingInputCard, t } = setup();
  const answers = [];
  const question = `mcp_gmail_send_message\n${JSON.stringify({ to: "ada@example.invalid", subject: "Invoices", body: { lines: 3 } })}`;
  const view = await mount(React.createElement(WaitingInputCard, {
    waiting: { kind: "approval", question, options: ["approve", "deny"], renewed: true }, runId: "R", bot: bot("b1", "Mailroom"),
    onResume: async (_run, answer) => { answers.push(answer); },
  }));
  const text = view.container.textContent;
  assert.match(text, /Mailroom wants to use Gmail · Send message/);
  assert.deepEqual([...view.container.querySelectorAll("dt")].map((node) => node.textContent), ["To", "Subject", "Body"]);
  assert.equal(view.container.querySelector(".wc-renewed")?.textContent, t("bot.renewedApproval"));
  assert.ok(!view.container.querySelector(".bot-collapse[data-open='true']"), "raw request starts collapsed");
  await act(async () => { fireEvent.click(button(view, t("bot.showRaw")) ?? [...view.container.querySelectorAll(".wc-raw-toggle")][0]); await flush(); });
  assert.ok(view.container.querySelector(".bot-collapse[data-open='true'] pre")?.textContent.includes("\"subject\": \"Invoices\""));
  await act(async () => { fireEvent.click(button(view, t("bot.deny"))); await flush(); });
  assert.deepEqual(answers, ["deny"]);
  assert.equal(view.container.querySelector(".wc-settled")?.textContent, `${t("bot.denied")} · Gmail · Send message`);
});

test("an unknown outcome names its action, and recorded decisions render without the live card", async () => {
  const { WaitingInputCard, SettledDecision, t } = setup();
  const view = await mount(React.createElement(WaitingInputCard, {
    waiting: { id: "c1", kind: "uncertain", question: "generate_image", options: ["verified", "stop"] }, runId: "R", bot: bot("b1", "Alpha"),
    onResume: async () => undefined,
  }));
  assert.equal(view.container.querySelector(".wc-title")?.textContent, t("bot.uncertainActionTitle", { name: "Alpha", action: "Generate image" }));
  await act(async () => { fireEvent.click(button(view, t("bot.checkedContinue"))); await flush(); });
  assert.equal(view.container.querySelector(".wc-settled")?.textContent, `${t("bot.continued")} · Generate image`);
  cleanup();
  const recorded = await mount(React.createElement(SettledDecision, {
    decision: { id: "c2", kind: "approval", question: 'bot_manage_routine\n{"name":"x"}', outcome: "expired", at: "2026-12-06T00:00:00Z" },
  }));
  assert.equal(recorded.container.querySelector(".wc-settled")?.textContent, `${t("bot.expired")} · Change a routine`);
  assert.equal(recorded.container.querySelector(".wc-settled")?.dataset.kind, "expired");
});

test("questions render lettered options that answer in one tap", async () => {
  const { WaitingInputCard, t } = setup();
  const answers = [];
  const view = await mount(React.createElement(WaitingInputCard, {
    waiting: { kind: "question", question: "Which answer?", options: ["Ready", "Later"] }, runId: "R",
    onResume: async (_run, answer) => { answers.push(answer); },
  }));
  assert.deepEqual([...view.container.querySelectorAll(".wc-letter")].map((node) => node.textContent), ["A", "B"]);
  await act(async () => { fireEvent.click(view.container.querySelectorAll(".wc-option")[1]); await flush(); });
  assert.deepEqual(answers, ["Later"]);
  assert.equal(view.container.querySelector(".wc-settled")?.textContent, t("bot.answered", { answer: "Later" }));
});

test("the @ picker filters members, moves with arrows and inserts the name at the caret", async () => {
  const { useMentions } = setup();
  const members = [bot("a", "Research QA"), bot("b", "Mailroom QA"), bot("c", "Acceptance Alpha")];
  function Harness() {
    const [draft, setDraft] = React.useState("");
    const input = React.useRef(null);
    const mention = useMentions({ bots: members }, draft, setDraft, input);
    return React.createElement("div", null, mention.popover,
      React.createElement("textarea", { ref: input, value: draft, onChange: (event) => setDraft(event.target.value), onKeyDown: (event) => mention.onKeyDown(event), onSelect: mention.onSelect }));
  }
  const view = await mount(React.createElement(Harness));
  const textarea = view.container.querySelector("textarea");
  await act(async () => { fireEvent.change(textarea, { target: { value: "hi @qa", selectionStart: 6 } }); textarea.setSelectionRange(6, 6); await flush(); });
  assert.deepEqual([...view.container.querySelectorAll(".mention-row b")].map((node) => node.textContent), ["@Research QA", "@Mailroom QA"]);
  await act(async () => { fireEvent.keyDown(textarea, { key: "ArrowDown" }); await flush(); });
  assert.equal(view.container.querySelector(".mention-row[aria-selected='true'] b")?.textContent, "@Mailroom QA");
  await act(async () => { fireEvent.keyDown(textarea, { key: "Enter" }); await flush(); });
  assert.equal(textarea.value, "hi @Mailroom QA ");
  assert.equal(view.container.querySelector(".mention-pop"), null);
  await act(async () => { fireEvent.change(textarea, { target: { value: "@", selectionStart: 1 } }); textarea.setSelectionRange(1, 1); await flush(); });
  assert.equal(view.container.querySelector(".mention-row b")?.textContent, "@everyone", "everyone leads the list");
  await act(async () => { fireEvent.keyDown(textarea, { key: "Escape" }); await flush(); });
  assert.equal(view.container.querySelector(".mention-pop"), null);
});

test("sidebar rows mix bots and groups by activity and name the waiting decision", async () => {
  const { SidebarBots, t } = setup();
  const bots = [
    bot("a", "Older", { last_activity_at: "2026-12-01T08:00:00Z", excerpt: "**done** with `x`" }),
    bot("b", "Waiting", { last_activity_at: "2026-12-05T08:00:00Z", waiting: true, waiting_kind: "approval", run_status: "waiting_user" }),
  ];
  const groups = [{ id: "g", name: "Team", members: ["a", "b"], version: 1, last_activity_at: "2026-12-03T08:00:00Z", excerpt: "hello", excerpt_bot_name: "Older" }];
  const view = await mount(React.createElement(SidebarBots, { bots, groups, onOpenBot() {}, onOpenGroup() {}, onCreate() {}, onAll() {} }));
  assert.deepEqual([...view.container.querySelectorAll(".sb-chat-top b")].map((node) => node.textContent), ["Waiting", "Team", "Older"]);
  const subs = [...view.container.querySelectorAll(".sb-chat-sub")].map((node) => node.textContent);
  assert.deepEqual(subs, [t("bot.needsApproval"), "Older: hello", "done with x"]);
  assert.ok(view.container.querySelector(".sb-chat .bav-dot"), "waiting shows the attention dot");
});

test("a peer result reads Expired when the other Bot's wait expired, and a routine result names its recorded routine", async () => {
  const locale = createI18nHarness("en");
  const load = createLoader(require("typescript"), require, {
    [path.join(root, "web/src/lib/i18n.ts")]: locale.web,
    [path.join(root, "web/src/lib/router.ts")]: { statusLabel: (status) => ({ expired: locale.web.t("status.expired"), cancelled: locale.web.t("status.stopped") })[status] ?? status },
    [path.join(root, "web/src/components/MarkdownMessage.tsx")]: { MarkdownMessage: ({ message }) => React.createElement("p", null, message.content) },
    [path.join(root, "web/src/components/FileCards.tsx")]: { FileCards: () => null },
    [path.join(root, "web/src/components/bots/receipts.css")]: {},
  });
  const { PeerReplyReceipt, RoutineResultMeta } = load(path.join(root, "web/src/components/bots/Receipts.tsx"));
  const t = locale.web.t;
  const message = { id: "m1", role: "user", content: "", created_at: "2026-12-06T09:02:32Z" };
  for (const [status, word] of [["expired", t("status.expired")], ["cancelled", t("status.stopped")]]) {
    const view = await mount(React.createElement(PeerReplyReceipt, { message, replier: bot("b2", "Research"), status, body: "" }));
    const line = view.container.querySelector(".meta-sentence");
    assert.match(line.textContent, new RegExp(`Research.*${word}`));
    assert.equal(line.dataset.tone, "muted");
    cleanup();
  }
  const view = await mount(React.createElement(RoutineResultMeta, { at: "2026-12-06T09:02:32Z", name: "QA Live metadata 09:02:32" }));
  assert.match(view.container.textContent, /^Routine · QA Live metadata 09:02:32 · /);
});
