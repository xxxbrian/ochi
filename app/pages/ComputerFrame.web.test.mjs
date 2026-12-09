import assert from "node:assert/strict";
import { test } from "node:test";
import { createHost } from "./ComputerFrame.web.js";

const origin = "https://ochi.test";
const target = `${origin}/computer-frame?control=1`;

function fixture(t) {
  const window = new EventTarget();
  const element = new EventTarget();
  const attributes = new Map();
  element.setAttribute = (name, value) => attributes.set(name, value);
  element.removeAttribute = (name) => { delete element[name]; };
  const document = {
    createElement(name) {
      assert.equal(name, "iframe");
      return element;
    },
  };
  const globals = { location: { origin }, window, document };
  for (const [key, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, key, { configurable: true, value });
  }
  const statuses = [];
  let component;
  t.after(() => {
    component?.destroy();
    for (const key of Object.keys(globals)) delete globalThis[key];
  });
  createHost({ registerComponent(name, factory) {
    assert.equal(name, "ochi.computerFrame");
    component = factory({ emit(event, data) { statuses.push([event, data.type, data.control]); } });
  } });
  return { window, element, component, statuses, attributes };
}

test("only the exact same-origin Computer document can be embedded", async (t) => {
  const { element, component, statuses, attributes } = fixture(t);
  component.setProp("target", target);
  assert.equal(element.src, target);
  assert.equal(attributes.get("sandbox"), "allow-same-origin allow-scripts");
  assert.equal(element.tabIndex, 0);

  for (const refused of [
    `https://artifact.test/computer-frame`,
    `${origin}/api/v1/artifacts/uploaded-html/content`,
    `${target}&token=anything`,
  ]) {
    component.setProp("target", refused);
    await Promise.resolve();
    assert.equal(element.src, undefined);
    assert.deepEqual(statuses.pop(), ["status", "error", undefined]);
  }
});

test("only the mounted frame at its active URL can report a matching connection", (t) => {
  const { window, element, component, statuses } = fixture(t);
  component.setProp("target", target);
  element.contentWindow = { location: { href: target }, ochiNshView: {} };
  const status = (eventOrigin = origin, source = element.contentWindow, control = true, type = "connected") => {
    const event = new Event("message");
    Object.assign(event, { origin: eventOrigin, source, data: { source: "ochi-computer-frame", type, control } });
    window.dispatchEvent(event);
  };

  status("null");
  status("https://artifact.test");
  status(origin, {});
  status(origin, element.contentWindow, false);
  status(origin, element.contentWindow, true, "take-control");
  element.contentWindow.location.href = `${origin}/computer-frame`;
  status();
  assert.deepEqual(statuses, []);

  element.contentWindow.location.href = target;
  status();
  component.destroy();
  status();
  assert.deepEqual(statuses, [["status", "connected", true]]);
});

test("Escape is bridged from the active viewer only while it is full screen", (t) => {
  const { window, element, component, statuses } = fixture(t);
  const setPresentation = (fullscreen) => component.setProp("presentation", {
    fullscreen, fit: true, pan: false, theme: "light", locale: "en",
  });
  const configure = t.mock.fn();
  const child = { location: { href: target }, ochiNshView: { configure, localize() {} } };
  component.setProp("target", target);
  element.contentWindow = child;
  const escape = (source = child) => {
    const event = new Event("message");
    Object.assign(event, { origin, source, data: { source: "ochi-computer-frame", type: "exit-fullscreen" } });
    window.dispatchEvent(event);
  };

  setPresentation(false);
  escape();
  setPresentation(true);
  escape({ ...child });
  assert.deepEqual(statuses, []);
  escape();
  assert.deepEqual(statuses, [["status", "exit-fullscreen", undefined]]);
  assert.deepEqual(configure.mock.calls.map(({ arguments: args }) => args), [
    [true, false, false], [true, false, true],
  ]);
});

test("the Web host downloads named UTF-8 export blobs from its own document", async (t) => {
  const blobs = [];
  const clicks = [];
  let mounted;
  t.mock.method(URL, "createObjectURL", (blob) => {
    blobs.push(blob);
    return `blob:${origin}/${blobs.length}`;
  });
  const revoked = t.mock.method(URL, "revokeObjectURL", () => {});
  t.mock.timers.enable({ apis: ["setTimeout"] });
  Object.defineProperty(globalThis, "document", { configurable: true, value: {
    body: { append(link) { mounted = link; } },
    createElement(tag) {
      assert.equal(tag, "a");
      return {
        download: "",
        click() {
          assert.equal(mounted, this);
          clicks.push([this.href, this.download]);
        },
        remove() { mounted = undefined; },
      };
    },
  } });
  t.after(() => { delete globalThis.document; });
  const host = createHost({ registerComponent() {} });

  for (const filename of ["../secret.md", "report.html", "https://other.test/memory.md"]) {
    assert.throws(() => host.call("ochi.downloadExport", { filename, text: "private" }), /Invalid Ochi export/);
  }
  assert.throws(() => host.call("ochi.other", { text: "private" }), /Unknown Ochi Web host call/);
  assert.equal(host.call("ochi.downloadExport", { filename: "对话.md", text: "# 对话\n" }), true);
  assert.equal(host.call("ochi.downloadExport", { filename: "ochi-memories.json", text: "[]" }), true);

  assert.deepEqual(clicks, [[`blob:${origin}/1`, "对话.md"], [`blob:${origin}/2`, "ochi-memories.json"]]);
  assert.deepEqual(blobs.map((blob) => blob.type), ["text/markdown;charset=utf-8", "application/json;charset=utf-8"]);
  assert.deepEqual(await Promise.all(blobs.map((blob) => blob.text())), ["# 对话\n", "[]"]);
  assert.equal(mounted, undefined);
  assert.equal(revoked.mock.callCount(), 0);
  t.mock.timers.tick(1000);
  assert.deepEqual(revoked.mock.calls.map((call) => call.arguments[0]), [`blob:${origin}/1`, `blob:${origin}/2`]);
});

test("PDF thumbnail navigation uses the browser's smooth scroll on the open dialog", (t) => {
  const scrollTo = t.mock.fn();
  let open = true;
  Object.defineProperty(globalThis, "document", { configurable: true, value: {
    querySelector(selector) {
      assert.equal(selector, '[aria-modal="true"] [data-testid="pdf-pages"]');
      return open ? { scrollTo } : null;
    },
  } });
  t.after(() => { delete globalThis.document; });
  const host = createHost({ registerComponent() {} });
  assert.equal(host.call("ochi.scrollPdf", { y: 946 }), true);
  open = false;
  assert.equal(host.call("ochi.scrollPdf", { y: 946 }), false);
  assert.equal(host.call("ochi.scrollPdf", { y: Infinity }), false);
  assert.deepEqual(scrollTo.mock.calls.map(({ arguments: args }) => args), [[{ top: 946, behavior: "smooth" }]]);
});

test("the Web host downloads same-origin APKs and artifacts via anchor click without credentials in URLs", (t) => {
  const clicks = [];
  let mounted;
  Object.defineProperty(globalThis, "location", { configurable: true, value: { origin } });
  Object.defineProperty(globalThis, "document", { configurable: true, value: {
    body: { append(link) { mounted = link; } },
    createElement(tag) {
      assert.equal(tag, "a");
      return {
        download: "",
        rel: "",
        click() {
          assert.equal(mounted, this);
          clicks.push([this.href, this.download, this.rel]);
        },
        remove() { mounted = undefined; },
      };
    },
  } });
  t.after(() => {
    delete globalThis.document;
    delete globalThis.location;
  });

  const host = createHost({ registerComponent() {} });
  const sha = "a".repeat(64);

  assert.equal(
    host.call("ochi.downloadUrl", {
      url: `/api/v1/client-releases/android/${sha}.apk`,
      filename: "Ochi-1.2.3.apk",
    }),
    true,
  );
  assert.equal(
    host.call("ochi.downloadUrl", {
      url: `${origin}/api/v1/artifacts/report-1/content?download=1`,
      filename: "report.html",
    }),
    true,
  );
  assert.equal(
    host.call("ochi.downloadUrl", {
      url: `/api/v1/artifacts/report-2/content?download=1`,
    }),
    true,
  );

  assert.deepEqual(clicks, [
    [`${origin}/api/v1/client-releases/android/${sha}.apk`, "Ochi-1.2.3.apk", "noopener"],
    [`${origin}/api/v1/artifacts/report-1/content?download=1`, "report.html", "noopener"],
    [`${origin}/api/v1/artifacts/report-2/content?download=1`, "", "noopener"],
  ]);
  assert.equal(mounted, undefined);

  for (const refused of [
    `https://other.test/api/v1/client-releases/android/${sha}.apk`,
    `https://user:pass@ochi.test/api/v1/client-releases/android/${sha}.apk`,
    `/api/v1/client-releases/android/${sha}.apk?token=secret`,
    `/api/v1/artifacts/report-1/content?download=1&token=secret`,
    `/api/v1/artifacts/report-1/content#frag`,
    `/api/v1/auth/me`,
    `javascript:alert(1)`,
    `blob:${origin}/1`,
  ]) {
    assert.throws(() => host.call("ochi.downloadUrl", { url: refused }), /Invalid Ochi download/);
  }
  for (const badFilename of ["../evil.apk", "sub/file.apk", "..", ""]) {
    assert.throws(
      () => host.call("ochi.downloadUrl", {
        url: `/api/v1/client-releases/android/${sha}.apk`,
        filename: badFilename,
      }),
      /Invalid Ochi download filename/,
    );
  }
});

test("the Web host keeps one tab-scoped chat route and fails closed on bad input or storage", (t) => {
  const store = new Map();
  let broken = false;
  Object.defineProperty(globalThis, "sessionStorage", { configurable: true, value: {
    getItem(key) { if (broken) throw new Error("denied"); return store.get(key) ?? null; },
    setItem(key, value) { if (broken) throw new Error("denied"); store.set(key, value); },
    removeItem(key) { if (broken) throw new Error("denied"); store.delete(key); },
  } });
  t.after(() => { delete globalThis.sessionStorage; });
  const host = createHost({ registerComponent() {} });
  const call = (args) => host.call("ochi.tabRoute", args);

  assert.equal(call({ action: "get" }), null);
  assert.equal(call({ action: "set", owner: `${origin}\nu1`, path: "/" }), true);
  assert.deepEqual(call({ action: "get" }), { owner: `${origin}\nu1`, path: "/" });
  for (const path of ["//evil.test", "https://evil.test/", 5, undefined]) {
    assert.throws(() => call({ action: "set", owner: "o", path }), /Invalid Ochi tab route/);
  }
  assert.throws(() => call({ action: "nope" }), /Invalid Ochi tab route/);
  assert.deepEqual(call({ action: "get" }), { owner: `${origin}\nu1`, path: "/" });
  store.set("ochi.chatPath.v1", "not json");
  assert.equal(call({ action: "get" }), null);
  assert.equal(call({ action: "clear" }), true);
  assert.equal(store.size, 0);
  broken = true;
  assert.equal(call({ action: "get" }), null);
  assert.equal(call({ action: "set", owner: "o", path: "/" }), false);
  assert.equal(call({ action: "clear" }), false);
});

function apkHostFixture(t, initialOrigin = origin) {
  const window = new EventTarget();
  const events = [];
  const inputs = [];
  const xhrs = [];
  let currentOrigin = initialOrigin;

  class FakeXhr {
    constructor() {
      this.upload = { onprogress: null, onload: null };
      this.status = 0;
      this.statusText = "";
      this.responseText = "";
      this.withCredentials = false;
      this.headers = {};
      this.method = "";
      this.url = "";
      this.body = null;
      this.aborted = false;
      this.onload = null;
      this.onerror = null;
      this.onabort = null;
      xhrs.push(this);
    }
    open(method, url) {
      this.method = method;
      this.url = url;
    }
    setRequestHeader(name, value) {
      this.headers[name] = value;
    }
    send(body) {
      this.body = body;
    }
    abort() {
      this.aborted = true;
      this.onabort?.();
    }
  }

  const document = {
    body: {
      mounted: [],
      append(node) { this.mounted.push(node); },
    },
    createElement(tag) {
      assert.equal(tag, "input");
      const input = new EventTarget();
      input.type = "";
      input.accept = "";
      input.multiple = false;
      input.style = {};
      input.files = [];
      input.clicked = 0;
      input.removed = false;
      input.click = () => { input.clicked += 1; };
      input.remove = () => {
        input.removed = true;
        document.body.mounted = document.body.mounted.filter((n) => n !== input);
      };
      inputs.push(input);
      return input;
    },
  };

  const globals = {
    location: { get origin() { return currentOrigin; } },
    window,
    document,
    XMLHttpRequest: FakeXhr,
  };
  for (const [key, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, key, { configurable: true, value });
  }

  const host = createHost({
    registerComponent() {},
    hostEvent(event, payload) { events.push([event, payload]); },
  });

  t.after(() => {
    host.dispose();
    for (const key of Object.keys(globals)) delete globalThis[key];
  });

  return {
    host,
    window,
    document,
    events,
    inputs,
    xhrs,
    setOrigin(next) { currentOrigin = next; },
  };
}

test("the Web host picks a real browser File synchronously, uploads via same-origin cookie XHR with progress, and releases on success", async (t) => {
  const { host, inputs, xhrs, events } = apkHostFixture(t);

  // Picker must create and click <input type="file"> synchronously before any await.
  const pickPromise = host.call("ochi.apkRelease", { action: "pick" });
  assert.equal(inputs.length, 1);
  assert.equal(inputs[0].type, "file");
  assert.equal(inputs[0].accept, ".apk,application/vnd.android.package-archive");
  assert.equal(inputs[0].multiple, false);
  assert.equal(inputs[0].clicked, 1);

  const realFile = new File([new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x01, 0x02])], "Ochi-420.apk", {
    type: "application/vnd.android.package-archive",
  });
  inputs[0].files = [realFile];
  inputs[0].dispatchEvent(new Event("change"));

  const picked = await pickPromise;
  assert.equal(inputs[0].removed, true);
  assert.deepEqual(Object.keys(picked).sort(), ["handle", "name", "size"]);
  assert.equal(picked.name, "Ochi-420.apk");
  assert.equal(picked.size, 6);

  const uploadPromise = host.call("ochi.apkRelease", {
    action: "upload",
    handle: picked.handle,
    uploadId: "up-1",
    notes: "HTTP/1.1 release notes",
    locale: "zh-CN",
  });
  assert.equal(xhrs.length, 1);
  const xhr = xhrs[0];
  assert.equal(xhr.method, "POST");
  assert.equal(xhr.url, `${origin}/api/v1/admin/client-releases/android`);
  assert.equal(xhr.withCredentials, true);
  assert.equal(xhr.headers.Accept, "application/json");
  assert.equal(xhr.headers["Accept-Language"], "zh-CN");
  assert.equal(xhr.headers.Authorization, undefined);
  assert.equal(xhr.body.get("release_notes"), "HTTP/1.1 release notes");
  const sentFile = xhr.body.get("file");
  assert.equal(sentFile instanceof File, true);
  assert.equal(sentFile.name, "Ochi-420.apk");
  assert.equal(sentFile.size, 6);
  assert.equal(sentFile.type, "application/vnd.android.package-archive");
  assert.deepEqual(new Uint8Array(await sentFile.arrayBuffer()), new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x01, 0x02]));

  xhr.upload.onprogress({ lengthComputable: true, loaded: 3, total: 6 });
  xhr.upload.onload();
  assert.deepEqual(events, [
    ["ochi.apkReleaseProgress", { uploadId: "up-1", loaded: 3, total: 6, fraction: 0.5 }],
    ["ochi.apkReleaseProgress", { uploadId: "up-1", loaded: 6, total: 6, fraction: 1 }],
  ]);

  xhr.status = 200;
  xhr.responseText = JSON.stringify({ android: { version_code: 420 }, ios: null });
  xhr.onload();

  const res = await uploadPromise;
  assert.deepEqual(res, { ok: true, status: 200, data: { android: { version_code: 420 }, ios: null } });

  // Handle is automatically released after 2xx publish.
  const stale = await host.call("ochi.apkRelease", {
    action: "upload",
    handle: picked.handle,
    uploadId: "up-2",
    notes: "",
  });
  assert.deepEqual(stale, { ok: false, invalidHandle: true, status: 0, code: "stale_file" });
});

test("the Web host supports cancel, HTTP error, retry with retained handle, release, origin invalidation, and dispose", async (t) => {
  const { host, inputs, xhrs, setOrigin } = apkHostFixture(t);

  // Cancel picker returns null.
  const cancelPick = host.call("ochi.apkRelease", { action: "pick" });
  inputs[0].dispatchEvent(new Event("cancel"));
  assert.equal(await cancelPick, null);
  assert.equal(inputs[0].removed, true);

  // Pick a real file.
  const pickPromise = host.call("ochi.apkRelease", { action: "pick" });
  const file = new File([new Uint8Array([1, 2, 3, 4])], "Ochi-421.apk");
  inputs[1].files = [file];
  inputs[1].dispatchEvent(new Event("change"));
  const picked = await pickPromise;

  // Rejects forbidden url/origin/token/authorization arguments and bad locale.
  for (const bad of [
    { action: "upload", handle: picked.handle, uploadId: "bad-1", url: "https://evil.test/upload" },
    { action: "upload", handle: picked.handle, uploadId: "bad-2", origin: "https://evil.test" },
    { action: "upload", handle: picked.handle, uploadId: "bad-3", token: "secret" },
    { action: "upload", handle: picked.handle, uploadId: "bad-4", authorization: "Bearer secret" },
    { action: "upload", handle: picked.handle, uploadId: "bad-5", locale: "en\r\nX-Evil: 1" },
  ]) {
    assert.throws(() => host.call("ochi.apkRelease", bad), /Invalid Ochi APK upload request/);
  }

  // Cancel active upload keeps handle for retry.
  const firstUpload = host.call("ochi.apkRelease", { action: "upload", handle: picked.handle, uploadId: "up-cancel", notes: "v1" });
  assert.equal(host.call("ochi.apkRelease", { action: "cancel", uploadId: "up-cancel" }), true);
  assert.equal(xhrs[0].aborted, true);
  assert.deepEqual(await firstUpload, { ok: false, aborted: true });

  // 409 error also keeps handle for retry.
  const secondUpload = host.call("ochi.apkRelease", { action: "upload", handle: picked.handle, uploadId: "up-409", notes: "v1" });
  xhrs[1].status = 409;
  xhrs[1].statusText = "Conflict";
  xhrs[1].responseText = JSON.stringify({ code: "conflict", message: "Version code must increase" });
  xhrs[1].onload();
  assert.deepEqual(await secondUpload, {
    ok: false,
    status: 409,
    statusText: "Conflict",
    responseText: JSON.stringify({ code: "conflict", message: "Version code must increase" }),
  });

  // Origin change invalidates the handle.
  setOrigin("https://other.test");
  const wrongOrigin = await host.call("ochi.apkRelease", { action: "upload", handle: picked.handle, uploadId: "up-origin", notes: "" });
  assert.deepEqual(wrongOrigin, { ok: false, invalidHandle: true, status: 0, code: "stale_file" });

  // Pick again, start upload, and dispose -> aborts active upload and rejects further calls.
  setOrigin(origin);
  const pick2 = host.call("ochi.apkRelease", { action: "pick" });
  inputs[2].files = [file];
  inputs[2].dispatchEvent(new Event("change"));
  const picked2 = await pick2;
  const inflight = host.call("ochi.apkRelease", { action: "upload", handle: picked2.handle, uploadId: "up-dispose", notes: "" });
  host.dispose();
  assert.equal(xhrs[2].aborted, true);
  assert.deepEqual(await inflight, { ok: false, aborted: true });
  assert.throws(() => host.call("ochi.apkRelease", { action: "pick" }), /disposed/);
});
