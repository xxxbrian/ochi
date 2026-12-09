const VIEWER_PATH = "/computer-frame";
const VIEWER_PARAMS = new Set(["assistant_id", "locale", "theme", "control"]);

function viewerTarget(value) {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    if ((url.protocol === "https:" || url.protocol === "http:") &&
        url.origin === location.origin && url.pathname === VIEWER_PATH &&
        !url.username && !url.password && !url.hash &&
        [...url.searchParams.keys()].every((key) => VIEWER_PARAMS.has(key))) return url;
  } catch { /* Invalid viewer target. */ }
  return null;
}

function createComputerFrame({ emit }) {
  const element = document.createElement("iframe");
  // This component loads the app's own viewer, which needs its origin for the authenticated WebSocket.
  element.setAttribute("sandbox", "allow-same-origin allow-scripts");
  element.referrerPolicy = "no-referrer";
  let target;
  let presentation;

  function currentViewer() {
    const child = element.contentWindow;
    try {
      if (target && child?.location.href === target.href) return child.ochiNshView;
    } catch { /* A frame outside the app's origin is inaccessible. */ }
  }

  function updatePresentation(viewer) {
    if (!viewer || !presentation) return;
    viewer.configure(presentation.fit, presentation.pan, presentation.fullscreen);
    viewer.localize(presentation.theme, presentation.locale);
  }

  function reportError() {
    emit("status", { source: "ochi-computer-frame", type: "error" });
  }

  function onLoad() {
    if (!target) return;
    const viewer = currentViewer();
    if (viewer) updatePresentation(viewer);
    else reportError();
  }

  function onMessage(event) {
    if (event.origin !== location.origin || event.source !== element.contentWindow || !currentViewer()) return;
    const data = event.data;
    if (data?.source !== "ochi-computer-frame") return;
    if (data.type === "connected" && data.control === (target.searchParams.get("control") === "1")) {
      emit("status", { source: data.source, type: data.type, control: data.control });
    } else if (data.type === "exit-fullscreen") {
      if (presentation?.fullscreen) emit("status", { source: data.source, type: data.type });
    } else if (data.type === "disconnected" || data.type === "error") {
      emit("status", { source: data.source, type: data.type });
    }
  }

  element.addEventListener("load", onLoad);
  window.addEventListener("message", onMessage);
  return {
    element,
    setProp(name, value) {
      if (name === "title") element.title = value ?? "";
      if (name === "presentation") {
        presentation = value;
        updatePresentation(currentViewer());
      }
      if (name === "target") {
        target = viewerTarget(value);
        element.tabIndex = target?.searchParams.get("control") === "1" ? 0 : -1;
        if (target) element.src = target.href;
        else {
          element.removeAttribute("src");
          queueMicrotask(reportError);
        }
      }
    },
    command(name) {
      if (name === "focusKeyboard") currentViewer()?.focus();
    },
    destroy() {
      element.removeEventListener("load", onLoad);
      window.removeEventListener("message", onMessage);
    },
  };
}

function downloadExport({ filename, text } = {}) {
  if (typeof filename !== "string" || typeof text !== "string" ||
      (filename !== "ochi-memories.json" && !/^[^.].*\.md$/su.test(filename)) ||
      /[\\/:*?"<>|\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u.test(filename) ||
      !document.body) {
    throw new Error("Invalid Ochi export");
  }
  const type = filename.endsWith(".md") ? "text/markdown" : "application/json";
  const link = document.createElement("a");
  if (!("download" in link)) throw new Error("Browser downloads are unavailable");
  const url = URL.createObjectURL(new Blob([text], { type: `${type};charset=utf-8` }));
  try {
    link.href = url;
    link.download = filename;
    document.body.append(link);
    link.click();
  } finally {
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  return true;
}

const ANDROID_RELEASE_PATH = /^\/api(?:\/v1)?\/client-releases\/android\/[a-f0-9]{64}\.apk$/i;
const ARTIFACT_CONTENT_PATH = /^\/api(?:\/v1)?\/artifacts\/[A-Za-z0-9._-]+\/content$/;
const INVALID_FILENAME_CHARS = /[\\/:*?"<>|\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u;

function downloadTarget(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  try {
    const url = new URL(value, location.origin);
    if ((url.protocol !== "https:" && url.protocol !== "http:") ||
        url.origin !== location.origin ||
        url.username || url.password || url.hash) {
      return null;
    }
    if (ANDROID_RELEASE_PATH.test(url.pathname) && url.search === "") return url;
    if (ARTIFACT_CONTENT_PATH.test(url.pathname) &&
        [...url.searchParams.keys()].every((key) => key === "download")) {
      return url;
    }
  } catch { /* Invalid download target. */ }
  return null;
}

function downloadUrl({ url, filename } = {}) {
  const target = downloadTarget(url);
  if (!target || !document.body) throw new Error("Invalid Ochi download");
  let safeFilename = "";
  if (filename !== undefined && filename !== null) {
    if (typeof filename !== "string" || !filename.trim() ||
        filename === "." || filename === ".." ||
        INVALID_FILENAME_CHARS.test(filename)) {
      throw new Error("Invalid Ochi download filename");
    }
    safeFilename = filename.trim();
  }
  const link = document.createElement("a");
  if (!("download" in link)) throw new Error("Browser downloads are unavailable");
  link.href = target.href;
  link.download = safeFilename;
  link.rel = "noopener";
  document.body.append(link);
  try {
    link.click();
  } finally {
    link.remove();
  }
  return true;
}

function scrollPdf({ y } = {}) {
  if (!Number.isFinite(y) || y < 0) return false;
  const scroll = document.querySelector('[aria-modal="true"] [data-testid="pdf-pages"]');
  if (!scroll) return false;
  scroll.scrollTo({ top: y, behavior: "smooth" });
  return true;
}

const TAB_ROUTE_KEY = "ochi.chatPath.v1";
const TAB_ROUTE_MAX = 2048;

// The last chat, Bot or Bot-group address of this browser tab: sessionStorage is per tab and
// survives a hard reload, so a fresh tab starts at home. Storage failures read as "nothing saved".
function tabRoute({ action, owner, path } = {}) {
  try {
    if (action === "get") {
      const saved = JSON.parse(sessionStorage.getItem(TAB_ROUTE_KEY) ?? "null");
      return typeof saved?.owner === "string" && typeof saved.path === "string"
        ? { owner: saved.owner, path: saved.path } : null;
    }
    if (action === "clear") {
      sessionStorage.removeItem(TAB_ROUTE_KEY);
      return true;
    }
    if (action === "set") {
      if (typeof owner !== "string" || typeof path !== "string" ||
          !path.startsWith("/") || path.startsWith("//") ||
          owner.length > TAB_ROUTE_MAX || path.length > TAB_ROUTE_MAX) {
        throw new Error("Invalid Ochi tab route");
      }
      sessionStorage.setItem(TAB_ROUTE_KEY, JSON.stringify({ owner, path }));
      return true;
    }
  } catch (error) {
    if (error instanceof Error && error.message === "Invalid Ochi tab route") throw error;
    return action === "get" ? null : false;
  }
  throw new Error("Invalid Ochi tab route");
}

const APK_PUBLISH_PATH = "/api/v1/admin/client-releases/android";
const APK_PROGRESS_EVENT = "ochi.apkReleaseProgress";
const MAX_APK_HANDLES = 8;
const MAX_APK_NAME_CHARS = 255;
const MAX_APK_NOTES_CHARS = 10000;
const MAX_APK_ID_CHARS = 128;
const MAX_APK_ERROR_TEXT_CHARS = 16384;
const SAFE_LOCALE_RE = /^[A-Za-z0-9_-]{1,32}$/;
const FORBIDDEN_APK_ARGS = ["url", "origin", "token", "authorization"];

function sameOriginApkPublishUrl() {
  try {
    const url = new URL(APK_PUBLISH_PATH, location.origin);
    if ((url.protocol === "https:" || url.protocol === "http:") &&
        url.origin === location.origin &&
        url.pathname === APK_PUBLISH_PATH &&
        !url.search && !url.hash && !url.username && !url.password) {
      return url;
    }
  } catch { /* Invalid document origin. */ }
  return null;
}

function createApkReleaseHost(player) {
  let disposed = false;
  let handleSeq = 0;
  let pendingPick = null;
  const pickedFiles = new Map();
  const activeUploads = new Map();

  function assertAllowedArgs(args) {
    if (!args || typeof args !== "object") return;
    for (const key of FORBIDDEN_APK_ARGS) {
      if (args[key] !== undefined) throw new Error("Invalid Ochi APK upload request");
    }
  }

  function nextHandle() {
    handleSeq += 1;
    const suffix = typeof crypto?.randomUUID === "function"
      ? crypto.randomUUID()
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    return `apk-${handleSeq}-${suffix}`.slice(0, MAX_APK_ID_CHARS);
  }

  function isHandleUploading(handle) {
    for (const active of activeUploads.values()) {
      if (active.handle === handle) return true;
    }
    return false;
  }

  function trimHandles() {
    if (pickedFiles.size < MAX_APK_HANDLES) return;
    for (const key of pickedFiles.keys()) {
      if (pickedFiles.size < MAX_APK_HANDLES) break;
      if (!isHandleUploading(key)) pickedFiles.delete(key);
    }
  }

  function cancelPendingPick() {
    if (!pendingPick) return;
    const current = pendingPick;
    pendingPick = null;
    current.finish(null);
  }

  function abortUploadsForHandle(handle) {
    const matching = [];
    for (const active of activeUploads.values()) {
      if (active.handle === handle) matching.push(active.xhr);
    }
    for (const xhr of matching) {
      try { xhr.abort(); } catch { /* Already settled. */ }
    }
  }

  function clearAll() {
    cancelPendingPick();
    const xhrs = [...activeUploads.values()].map((active) => active.xhr);
    for (const xhr of xhrs) {
      try { xhr.abort(); } catch { /* Already settled. */ }
    }
    activeUploads.clear();
    pickedFiles.clear();
  }

  function pick() {
    if (disposed || !document?.body) throw new Error("Ochi APK picker unavailable");
    cancelPendingPick();
    const input = document.createElement("input");
    input.type = "file";
    input.accept = ".apk,application/vnd.android.package-archive";
    input.multiple = false;
    input.style.display = "none";

    return new Promise((resolve) => {
      let settled = false;
      const finish = (result) => {
        if (settled) return;
        settled = true;
        if (pendingPick?.finish === finish) pendingPick = null;
        input.removeEventListener("change", onChange);
        input.removeEventListener("cancel", onCancel);
        input.remove();
        resolve(result);
      };
      pendingPick = { finish };

      const onChange = () => {
        const file = input.files?.[0];
        if (!file || disposed) {
          finish(null);
          return;
        }
        trimHandles();
        const handle = nextHandle();
        const name = String(file.name ?? "").slice(0, MAX_APK_NAME_CHARS);
        const size = Number.isFinite(file.size) && file.size >= 0 ? file.size : 0;
        pickedFiles.set(handle, { file, origin: location.origin, name, size });
        finish({ handle, name, size });
      };
      const onCancel = () => finish(null);

      input.addEventListener("change", onChange, { once: true });
      input.addEventListener("cancel", onCancel, { once: true });
      document.body.append(input);
      // Triggered synchronously before any await to preserve the browser user gesture.
      try {
        input.click();
      } catch {
        finish(null);
      }
    });
  }

  function upload(args) {
    if (disposed) throw new Error("Ochi APK upload host disposed");
    assertAllowedArgs(args);
    const { handle, uploadId, notes = "", locale } = args;
    if (typeof handle !== "string" || !handle || handle.length > MAX_APK_ID_CHARS ||
        typeof uploadId !== "string" || !uploadId || uploadId.length > MAX_APK_ID_CHARS ||
        typeof notes !== "string" || notes.length > MAX_APK_NOTES_CHARS) {
      throw new Error("Invalid Ochi APK upload request");
    }
    if (locale !== undefined && locale !== null && (typeof locale !== "string" || !SAFE_LOCALE_RE.test(locale))) {
      throw new Error("Invalid Ochi APK upload request");
    }
    if (activeUploads.has(uploadId) || isHandleUploading(handle)) {
      throw new Error("Duplicate Ochi APK upload");
    }
    const entry = pickedFiles.get(handle);
    if (!entry || entry.origin !== location.origin) {
      if (entry) pickedFiles.delete(handle);
      return Promise.resolve({ ok: false, invalidHandle: true, status: 0, code: "stale_file" });
    }
    const target = sameOriginApkPublishUrl();
    if (!target || typeof XMLHttpRequest !== "function" || typeof FormData !== "function") {
      throw new Error("Ochi APK upload unavailable");
    }

    const safeLocale = typeof locale === "string" && SAFE_LOCALE_RE.test(locale) ? locale : "en";
    const xhr = new XMLHttpRequest();

    return new Promise((resolve) => {
      let settled = false;
      const done = (result) => {
        if (settled) return;
        settled = true;
        activeUploads.delete(uploadId);
        resolve(result);
      };
      const emitProgress = (loaded, total, fraction) => {
        if (disposed || settled) return;
        try {
          player?.hostEvent?.(APK_PROGRESS_EVENT, {
            uploadId,
            loaded: Number.isFinite(loaded) && loaded >= 0 ? loaded : 0,
            total: Number.isFinite(total) && total >= 0 ? total : 0,
            fraction: Math.min(1, Math.max(0, Number.isFinite(fraction) ? fraction : 0)),
          });
        } catch { /* Ignore listener/serialization failures during teardown. */ }
      };

      activeUploads.set(uploadId, { xhr, handle });
      if (xhr.upload) {
        xhr.upload.onprogress = (event) => {
          if (event?.lengthComputable && event.total > 0) {
            emitProgress(event.loaded, event.total, event.loaded / event.total);
          }
        };
        xhr.upload.onload = () => {
          emitProgress(entry.size, entry.size, 1);
        };
      }

      xhr.onload = () => {
        if (xhr.status >= 200 && xhr.status < 300) {
          try {
            const data = JSON.parse(xhr.responseText);
            pickedFiles.delete(handle);
            done({ ok: true, status: xhr.status, data });
          } catch {
            done({
              ok: false,
              status: 500,
              statusText: "Invalid JSON response",
              code: "internal_error",
              responseText: "",
            });
          }
        } else {
          done({
            ok: false,
            status: xhr.status,
            statusText: String(xhr.statusText ?? "").slice(0, 256),
            responseText: String(xhr.responseText ?? "").slice(0, MAX_APK_ERROR_TEXT_CHARS),
          });
        }
      };
      xhr.onerror = () => {
        done({ ok: false, status: 0, code: "network_error" });
      };
      xhr.onabort = () => {
        done({ ok: false, aborted: true });
      };

      try {
        xhr.open("POST", target.href);
        xhr.withCredentials = true;
        xhr.setRequestHeader("Accept", "application/json");
        xhr.setRequestHeader("Accept-Language", safeLocale);
        const form = new FormData();
        form.append("release_notes", notes);
        form.append("file", entry.file, entry.file.name);
        xhr.send(form);
      } catch {
        done({ ok: false, status: 0, code: "network_error" });
      }
    });
  }

  function cancel({ uploadId } = {}) {
    if (typeof uploadId !== "string" || !uploadId || uploadId.length > MAX_APK_ID_CHARS) {
      throw new Error("Invalid Ochi APK upload request");
    }
    const active = activeUploads.get(uploadId);
    if (!active) return false;
    active.xhr.abort();
    return true;
  }

  function release({ handle } = {}) {
    if (typeof handle !== "string" || !handle || handle.length > MAX_APK_ID_CHARS) {
      throw new Error("Invalid Ochi APK upload request");
    }
    abortUploadsForHandle(handle);
    return pickedFiles.delete(handle);
  }

  const onPageHide = () => clearAll();
  if (typeof globalThis.window?.addEventListener === "function") {
    globalThis.window.addEventListener("pagehide", onPageHide);
  }

  return {
    handle(args = {}) {
      if (disposed) throw new Error("Ochi APK upload host disposed");
      assertAllowedArgs(args);
      const { action } = args;
      if (action === "pick") return pick();
      if (action === "upload") return upload(args);
      if (action === "cancel") return cancel(args);
      if (action === "release") return release(args);
      if (action === "clear") {
        clearAll();
        return true;
      }
      throw new Error("Invalid Ochi APK upload request");
    },
    dispose() {
      if (disposed) return;
      clearAll();
      disposed = true;
      if (typeof globalThis.window?.removeEventListener === "function") {
        globalThis.window.removeEventListener("pagehide", onPageHide);
      }
    },
  };
}

export function createHost(player) {
  player.registerComponent("ochi.computerFrame", createComputerFrame);
  const apkRelease = createApkReleaseHost(player);
  return {
    call(name, args) {
      if (name === "ochi.downloadExport") return downloadExport(args);
      if (name === "ochi.downloadUrl") return downloadUrl(args);
      if (name === "ochi.scrollPdf") return scrollPdf(args);
      if (name === "ochi.tabRoute") return tabRoute(args);
      if (name === "ochi.apkRelease") return apkRelease.handle(args);
      throw new Error(`Unknown Ochi Web host call: ${name}`);
    },
    dispose() {
      apkRelease.dispose();
    },
  };
}
