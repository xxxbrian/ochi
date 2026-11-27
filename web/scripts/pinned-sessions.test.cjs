const assert = require("node:assert/strict");
const path = require("node:path");
const test = require("node:test");
const { JSDOM } = require("jsdom");

const dom = new JSDOM("<!doctype html><html><body></body></html>");
Object.assign(globalThis, { window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true });
const { act, renderHook } = require("@testing-library/react");
const { createLoader } = require("../../shared/conversation/test-loader.cjs");

test("pinning overlays the server list, rolls back on failure, and accepts server time", async (context) => {
  const calls = [];
  let completeRequest;
  const updateSession = (id, patch) => {
    calls.push({ id, patch });
    return new Promise((resolve, reject) => { completeRequest = { resolve, reject }; });
  };
  const library = path.resolve(__dirname, "../src/lib");
  const load = createLoader(require("typescript"), require, {
    [path.join(library, "api.ts")]: { api: { updateSession } },
  });
  const { compareSessionOrder, usePinnedSessions } = load(path.join(library, "pinnedSessions.ts"));
  const session = { id: "fixture", pinned_at: null, updated_at: "2026-11-01T00:00:00Z" };
  const existing = { id: "existing", pinned_at: "2026-11-03T00:00:00Z", updated_at: "2026-11-08T00:00:00Z" };
  const view = renderHook(({ sessions }) => usePinnedSessions("owner", sessions, session), { initialProps: { sessions: [session, existing] } });
  context.after(view.unmount);

  const saved = [];
  let toggle;
  act(() => { toggle = view.result.current.toggle(session, (updated) => saved.push(updated)); });
  assert.ok(view.result.current.selected.pinned_at);
  assert.equal(view.result.current.selected.pinned_at, view.result.current.sessions[0].pinned_at);
  assert.equal(await view.result.current.toggle(view.result.current.selected, assert.fail), false);
  assert.deepEqual(calls, [{ id: "fixture", patch: { pinned: true } }]);
  await act(async () => {
    const rejected = assert.rejects(toggle, /fixture failure/);
    completeRequest.reject(new Error("fixture failure"));
    await rejected;
  });
  assert.equal(view.result.current.selected.pinned_at, null);
  assert.deepEqual(saved, []);

  const updated = { ...session, pinned_at: "2026-11-03T00:00:00.000001Z" };
  act(() => { toggle = view.result.current.toggle(session, (value) => saved.push(value)); });
  await act(async () => {
    completeRequest.resolve(updated);
    assert.equal(await toggle, true);
  });
  view.rerender({ sessions: [existing, saved[0]] });
  assert.equal(view.result.current.selected.pinned_at, updated.pinned_at);
  assert.equal([...view.result.current.sessions].sort(compareSessionOrder)[0].id, session.id);
});
