import { Picker, effect, host, openUrl, platform } from "nsh";
import { t } from "nsh/i18n";
import { OchiInfo } from "ochi/core";
import { logFailure } from "./log";
import { activeLocale, serverOrigin, sessionUser, transport } from "./state";
import { OchiApiError } from "./transport";
import { authedFetch } from "../pages/settings/api";

const SHA256_RE = /^[a-f0-9]{64}$/i;
const ARTIFACT_CONTENT_PATH_RE = /^\/api(?:\/v1)?\/artifacts\/[A-Za-z0-9._-]+\/content$/;
const INVALID_FILENAME_CHARS_RE = /[\\/:*?"<>|\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]+/gu;
const UPLOAD_CHUNK_BYTES = 256 * 1024;
const ANDROID_RELEASE_PUBLISH_PATH = "/api/v1/admin/client-releases/android";
const APK_RELEASE_HOST_CALL = "ochi.apkRelease";
const APK_RELEASE_PROGRESS_EVENT = "ochi.apkReleaseProgress";

export type AndroidReleaseSelection =
  | { kind: "host"; handle: string; name: string; size: number; scope: string }
  | { kind: "file"; file: File; name: string; size: number; scope: string };

interface HostPickMetadata {
  handle?: unknown;
  name?: unknown;
  size?: unknown;
}

interface HostUploadResult<T> {
  ok?: boolean;
  aborted?: boolean;
  invalidHandle?: boolean;
  status?: number;
  statusText?: string;
  code?: string;
  responseText?: string;
  data?: T;
}

interface HostUploadProgressPayload {
  uploadId?: unknown;
  loaded?: unknown;
  total?: unknown;
  fraction?: unknown;
}

let hostUploadSeq = 0;
let hostTouched = false;
const activeHostAborts = new Set<() => void>();

// Per-upload progress listeners, fanned out from one module-lifetime
// subscription. `host.on` binds the current reactive owner and the nsh Web
// runtime does not deliver events to listeners whose owner is a view (the
// owner an upload's `host.on` call inherits inside a press handler), so a
// per-upload subscription there never fires. Subscribing once outside any
// owner, in a macrotask, is delivered reliably; per-upload listeners are
// plain callbacks the hub invokes synchronously.
const hostProgressListeners = new Map<string, (fraction: number) => void>();
let hostProgressHubArmed = false;

function armHostProgressHub() {
  if (hostProgressHubArmed || platform.os !== "web") return;
  hostProgressHubArmed = true;
  setTimeout(() => {
    try {
      host.on<HostUploadProgressPayload>(APK_RELEASE_PROGRESS_EVENT, (payload) => {
        if (!payload || typeof payload !== "object") return;
        if (typeof payload.uploadId !== "string") return;
        if (typeof payload.fraction !== "number" || !Number.isFinite(payload.fraction)) return;
        const listener = hostProgressListeners.get(payload.uploadId);
        if (!listener) return;
        listener(Math.min(1, Math.max(0, payload.fraction)));
      });
    } catch (reason) {
      logFailure("Listening for upload progress")(reason);
      hostProgressHubArmed = false;
    }
  }, 0);
}

function listenHostProgress(uploadId: string, listener: (fraction: number) => void): () => void {
  armHostProgressHub();
  hostProgressListeners.set(uploadId, listener);
  return () => {
    if (hostProgressListeners.get(uploadId) === listener) hostProgressListeners.delete(uploadId);
  };
}

/** Returns the active origin + account scope used to invalidate picked Web APK handles on change. */
export function currentAndroidReleaseScope(): string {
  const user = sessionUser();
  return `${serverOrigin()}\0${user?.id ?? ""}\0${user?.role ?? ""}`;
}

let lastScope = currentAndroidReleaseScope();
effect(() => {
  const next = currentAndroidReleaseScope();
  if (next === lastScope) return;
  lastScope = next;
  for (const abort of [...activeHostAborts]) abort();
  if (hostTouched && platform.os === "web" && host.available()) {
    hostTouched = false;
    void host.call(APK_RELEASE_HOST_CALL, { action: "clear" }).catch(logFailure("Clearing picked APK files"));
  }
});

/** Resolves a relative or absolute path against the active server origin and rejects cross-origin or credentialed URLs. */
export function resolveSameOriginUrl(pathOrUrl: string): URL | null {
  const baseOrigin = transport.effectiveOrigin;
  if (!baseOrigin || !pathOrUrl.trim()) return null;
  try {
    const base = new URL(baseOrigin);
    if (base.protocol !== "http:" && base.protocol !== "https:") return null;
    const parsed = new URL(pathOrUrl, base);
    if (
      (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
      parsed.origin !== base.origin ||
      parsed.username ||
      parsed.password
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

/** Validates a published Android release link against its SHA-256 digest and resolves it to an absolute same-origin URL. */
export function androidReleaseDownloadUrl(
  release: { sha256?: string | null; download_url?: string | null } | null | undefined,
): URL | null {
  const sha = release?.sha256?.trim() ?? "";
  const raw = release?.download_url?.trim() ?? "";
  if (!SHA256_RE.test(sha) || !raw) return null;
  const parsed = resolveSameOriginUrl(raw);
  if (!parsed || parsed.search || parsed.hash) return null;
  const lowerPath = parsed.pathname.toLowerCase();
  return lowerPath === `/api/v1/client-releases/android/${sha.toLowerCase()}.apk` ? parsed : null;
}

/** Validates an artifact content URL and returns its absolute same-origin download URL (`download=1`). */
export function artifactDownloadUrl(rawUrl: string): URL | null {
  const parsed = resolveSameOriginUrl(rawUrl);
  if (!parsed || parsed.hash || !ARTIFACT_CONTENT_PATH_RE.test(parsed.pathname)) return null;
  if (![...parsed.searchParams.keys()].every((key) => key === "download")) return null;
  parsed.searchParams.set("download", "1");
  return parsed;
}

/** Sanitizes a suggested download filename for anchor `download` attributes. */
export function sanitizeDownloadFilename(name?: string | null): string | undefined {
  if (!name) return undefined;
  const cleaned = name.trim().replace(INVALID_FILENAME_CHARS_RE, "_").replace(/^\.+/, "");
  if (!cleaned || cleaned === "." || cleaned === "..") return undefined;
  return cleaned.slice(0, 180);
}

/**
 * Triggers a same-origin file download.
 * On Web, uses the page host's anchor download (`ochi.downloadUrl`) so cookie-authenticated
 * artifacts and public APKs stream directly to the browser download manager without popup
 * blockers, navigation, or JS buffering. Falls back to absolute `openUrl` when no host is attached.
 */
export async function downloadSameOriginUrl(url: URL, filename?: string | null): Promise<void> {
  const safeFilename = sanitizeDownloadFilename(filename);
  if (platform.os === "web" && host.available()) {
    await host.call(
      "ochi.downloadUrl",
      safeFilename ? { url: url.href, filename: safeFilename } : { url: url.href },
    );
    return;
  }
  const { opened } = await openUrl(url.href);
  if (!opened) throw new Error(t("error.download"));
}

/**
 * Streams a multipart upload in bounded slices for native runtimes where Fetch supports
 * streaming bodies without buffering the whole APK in JS memory.
 */
function multipartStream(
  file: Blob,
  fileName: string,
  notes: string,
  onProgress: (fraction: number) => void,
  signal: AbortSignal,
): { body: ReadableStream<Uint8Array>; contentType: string } {
  const random = crypto.getRandomValues(new Uint8Array(16));
  const boundary = `----ochi-${Array.from(random, (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
  const encoder = new TextEncoder();
  const safeName = fileName.replace(/["\r\n\\]/g, "_");
  const head = encoder.encode(
    `--${boundary}\r\nContent-Disposition: form-data; name="release_notes"\r\n\r\n${notes}\r\n` +
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${safeName}"\r\n` +
      `Content-Type: application/vnd.android.package-archive\r\n\r\n`,
  );
  const tail = encoder.encode(`\r\n--${boundary}--\r\n`);
  let sent = 0;
  let headerSent = false;

  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (signal.aborted) {
        controller.error(new DOMException("Aborted", "AbortError"));
        return;
      }
      if (!headerSent) {
        controller.enqueue(head);
        headerSent = true;
      } else if (sent < file.size) {
        const end = Math.min(file.size, sent + UPLOAD_CHUNK_BYTES);
        const chunk = await file.slice(sent, end).bytes();
        sent = end;
        controller.enqueue(chunk);
        onProgress(file.size > 0 ? sent / file.size : 1);
      } else {
        controller.enqueue(tail);
        controller.close();
      }
    },
  });
  return { body, contentType: `multipart/form-data; boundary=${boundary}` };
}

function parseHostUploadError(
  status: number,
  statusText: string,
  responseText: string,
  fallbackCode?: string,
): OchiApiError {
  let code = fallbackCode || "internal_error";
  let message = statusText || `HTTP ${status}`;
  try {
    const parsed = JSON.parse(responseText) as { code?: string; message?: string; error?: string };
    if (parsed.code) code = parsed.code;
    message = parsed.message ?? parsed.error ?? OchiInfo.translateError(code, activeLocale());
  } catch {
    if (fallbackCode) message = OchiInfo.translateError(fallbackCode, activeLocale());
  }
  return new OchiApiError({ status, code, message });
}

/** Releases a single Web host-held APK handle without touching other selections. */
export async function releaseAndroidReleaseSelection(
  selection: AndroidReleaseSelection | null | undefined,
): Promise<void> {
  if (selection?.kind !== "host" || platform.os !== "web" || !host.available()) return;
  try {
    await host.call(APK_RELEASE_HOST_CALL, { action: "release", handle: selection.handle });
  } catch (reason) {
    // The host may already be disposed.
    logFailure("Releasing a picked APK")(reason);
  }
}

/**
 * Picks an Android APK release file.
 * On Web, invokes the page host (`ochi.apkRelease` `pick`) synchronously before any `await`
 * so the real browser `File` stays in the page host without copying bytes into WASM.
 * On native runtimes, uses `Picker.pickFiles`.
 */
export async function pickAndroidReleaseFile(): Promise<AndroidReleaseSelection | { error: string } | null> {
  const scope = currentAndroidReleaseScope();
  if (platform.os === "web") {
    if (!host.available()) return { error: t("admin.uploadFailed") };
    hostTouched = true;
    const picked = (await host.call(
      APK_RELEASE_HOST_CALL,
      { action: "pick" },
      { timeout: 0 },
    )) as HostPickMetadata | null;
    if (!picked) return null;
    if (typeof picked.handle !== "string" || !picked.handle || typeof picked.name !== "string") {
      return { error: t("admin.uploadFailed") };
    }
    const selection: AndroidReleaseSelection = {
      kind: "host",
      handle: picked.handle,
      name: picked.name,
      size: typeof picked.size === "number" && Number.isFinite(picked.size) && picked.size >= 0 ? picked.size : 0,
      scope,
    };
    if (currentAndroidReleaseScope() !== scope) {
      await releaseAndroidReleaseSelection(selection);
      return null;
    }
    if (!selection.name.toLowerCase().endsWith(".apk")) {
      await releaseAndroidReleaseSelection(selection);
      return { error: t("admin.uploadFailed") };
    }
    return selection;
  }

  const [item] = await Picker.pickFiles({
    multiple: false,
    filters: [{ name: t("pages.admin.apkFile"), extensions: ["apk"] }],
  });
  if (!item || currentAndroidReleaseScope() !== scope) return null;
  if (!item.name.toLowerCase().endsWith(".apk")) return { error: t("admin.uploadFailed") };
  if (!item.file) return { error: t("error.fileTooLarge") };
  return { kind: "file", file: item.file, name: item.name, size: item.file.size, scope };
}

/**
 * Uploads an Android APK release with genuine byte progress and abort support.
 * On Web, delegates to the page host (`ochi.apkRelease` `upload`) which uses browser
 * `XMLHttpRequest` + `FormData` against the hardcoded same-origin publish path with cookies.
 * On native runtimes, streams slices via `authedFetch`.
 */
export async function uploadAndroidReleaseFile<T>(
  selection: AndroidReleaseSelection,
  notes: string,
  onProgress: (fraction: number) => void,
  signal: AbortSignal,
): Promise<T> {
  if (signal.aborted) throw new DOMException("Aborted", "AbortError");
  if (selection.scope !== currentAndroidReleaseScope()) {
    await releaseAndroidReleaseSelection(selection);
    throw new OchiApiError({ status: 0, code: "stale_file", message: t("admin.uploadFailed") });
  }

  if (selection.kind === "host") {
    if (platform.os !== "web" || !host.available()) {
      throw new OchiApiError({ status: 0, code: "unavailable", message: t("admin.uploadFailed") });
    }
    hostTouched = true;
    const uploadId = `apk-up-${++hostUploadSeq}-${Date.now().toString(36)}`;
    let aborted = false;

    const triggerCancel = () => {
      if (aborted) return;
      aborted = true;
      void host.call(APK_RELEASE_HOST_CALL, { action: "cancel", uploadId }).catch(logFailure("Cancelling an APK upload"));
    };

    const unsubscribe = listenHostProgress(uploadId, (fraction) => {
      if (aborted) return;
      onProgress(fraction);
    });

    signal.addEventListener("abort", triggerCancel, { once: true });
    activeHostAborts.add(triggerCancel);

    try {
      const result = (await host.call(
        APK_RELEASE_HOST_CALL,
        {
          action: "upload",
          handle: selection.handle,
          uploadId,
          notes,
          locale: activeLocale() || "en",
        },
        { timeout: 0 },
      )) as HostUploadResult<T> | null;

      if (aborted || signal.aborted || result?.aborted) {
        throw new DOMException("Aborted", "AbortError");
      }
      if (selection.scope !== currentAndroidReleaseScope()) {
        throw new OchiApiError({ status: 0, code: "stale_file", message: t("admin.uploadFailed") });
      }
      if (result?.ok) {
        return result.data as T;
      }
      if (result?.invalidHandle) {
        throw new OchiApiError({ status: 0, code: "stale_file", message: t("admin.uploadFailed") });
      }
      if (result && typeof result.status === "number" && result.status > 0) {
        throw parseHostUploadError(
          result.status,
          result.statusText ?? "",
          result.responseText ?? "",
          result.code,
        );
      }
      throw new OchiApiError({
        status: 0,
        code: result?.code || "network_error",
        message: t("admin.uploadFailed"),
      });
    } finally {
      unsubscribe();
      signal.removeEventListener("abort", triggerCancel);
      activeHostAborts.delete(triggerCancel);
    }
  }

  const { body, contentType } = multipartStream(selection.file, selection.name, notes, onProgress, signal);
  const res = await authedFetch("POST", ANDROID_RELEASE_PUBLISH_PATH, {
    body,
    headers: { "Content-Type": contentType },
    signal,
    duplex: "half",
  });
  return (await res.json()) as T;
}
