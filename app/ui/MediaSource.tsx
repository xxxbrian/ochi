import { mkdir, writeFile } from "fs/promises";
import { Image, View, cleanup, effect, openUrl, platform, reduceMotion, signal, type ViewRef } from "nsh";
import { Share } from "nsh-extra";
import { t } from "nsh/i18n";
import { OchiInfo, SecureAuth } from "ochi/core";
import { desktopSave, saveDesktopExport } from "../lib/DesktopExportHost";
import { logFailure } from "../lib/log";
import { pruneStagedFiles, removeStagedFile, STAGING_DIR } from "../lib/staging";
import { activeLocale, sessionUser, transport } from "../lib/state";
import { artifactDownloadUrl, downloadSameOriginUrl } from "../lib/transfer";
import { Icon } from "./Icon";

const IMAGE_LIMIT = 24 * 1024 * 1024;
export const TEXT_PREVIEW_LIMIT = 4 * 1024 * 1024;
/** Bound the bytes held for a native save or staged for the share sheet. */
const NATIVE_EXPORT_LIMIT = 8 * 1024 * 1024;
const NATIVE_SHARE_PLATFORM = platform.os === "ios" || platform.os === "macos" || platform.os === "android";
const nativeShareAvailable = signal(NATIVE_SHARE_PLATFORM);
const activeMediaShares = new Set<string>();
let mediaShareSequence = 0;

if (NATIVE_SHARE_PLATFORM) {
  void Share.available().then((ok) => nativeShareAvailable.set(ok)).catch((reason) => {
    logFailure("Checking the share sheet")(reason);
    nativeShareAvailable.set(false);
  });
}

function mediaHttpUrl(raw: string): URL | null {
  try {
    const url = new URL(raw, transport.effectiveOrigin || undefined);
    return (url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password
      ? url
      : null;
  } catch {
    return null;
  }
}

function isLocalMediaUri(raw: string): boolean {
  return raw.startsWith("blob:") || raw.startsWith("data:image/");
}

function isOwnMedia(url: URL): boolean {
  return url.origin === mediaHttpUrl(transport.effectiveOrigin)?.origin;
}

export function isAbortError(reason: unknown): boolean {
  return reason instanceof Error && reason.name === "AbortError";
}

function abortError(): DOMException {
  return new DOMException("Aborted", "AbortError");
}

function buildOwnHeaders(own: boolean): { cookies: boolean; bearer: string | null; headers?: Record<string, string> } {
  const cookies = own && SecureAuth.usesCookies();
  const bearer = own && !cookies && transport.origin ? SecureAuth.getToken(transport.origin) : null;
  const headers: Record<string, string> = {};
  if (own) headers["Accept-Language"] = activeLocale() || "en";
  if (bearer) headers.Authorization = `Bearer ${bearer}`;
  return { cookies, bearer, headers: Object.keys(headers).length ? headers : undefined };
}

async function readBoundedMedia(
  raw: string,
  limit: number,
  signal: AbortSignal,
  tooLargeKey: "error.previewTooLarge" | "error.fileDownload",
): Promise<Blob> {
  const url = mediaHttpUrl(raw);
  const local = isLocalMediaUri(raw);
  if (!url && !local) throw new Error(t("files.loadError"));
  const own = url !== null && isOwnMedia(url);
  const { cookies, bearer, headers } = buildOwnHeaders(own);
  if (own && !cookies && !bearer) throw new Error(t("files.loadError"));
  let response: Response;
  try {
    response = await fetch(url?.href ?? raw, {
      credentials: cookies ? "same-origin" : "omit",
      headers,
      redirect: "error",
      signal,
    });
  } catch (reason) {
    if (isAbortError(reason) || signal.aborted) throw abortError();
    throw new Error(t("files.loadError"));
  }
  const tooLarge = () => new Error(t(tooLargeKey));
  const oversized = response.status === 413 || (response.ok && Number(response.headers.get("content-length")) > limit);
  if (signal.aborted || !response.ok || oversized) {
    void response.body?.cancel().catch(logFailure("Cancelling a download"));
    if (signal.aborted) throw abortError();
    if (oversized) throw tooLarge();
    throw new Error(t("files.loadError"));
  }
  if (!response.body) {
    const blob = await response.blob();
    if (signal.aborted) throw abortError();
    if (blob.size > limit) throw tooLarge();
    return blob;
  }
  const reader = response.body.getReader();
  const chunks: BlobPart[] = [];
  let size = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      size += next.value.byteLength;
      if (size > limit) {
        void reader.cancel().catch(logFailure("Cancelling a download"));
        throw tooLarge();
      }
      chunks.push(next.value);
    }
  } catch (reason) {
    if (isAbortError(reason) || signal.aborted) throw abortError();
    if (reason instanceof Error && reason.message === t(tooLargeKey)) throw reason;
    throw new Error(t("files.loadError"));
  } finally {
    reader.releaseLock();
  }
  if (signal.aborted) throw abortError();
  return new Blob(chunks, { type: response.headers.get("content-type") ?? "" });
}

/** Keep credentials in the request and cap preview bytes before building any renderer input. */
export async function readMedia(raw: string, limit: number, signal: AbortSignal): Promise<Blob> {
  return readBoundedMedia(raw, limit, signal, "error.previewTooLarge");
}

export function canDownloadMedia(raw: string): boolean {
  const url = mediaHttpUrl(raw);
  return platform.os === "web" && Boolean(url && isOwnMedia(url));
}

function isNativeExportSource(raw: string): boolean {
  if (isLocalMediaUri(raw)) return true;
  const url = mediaHttpUrl(raw);
  return Boolean(url && isOwnMedia(url));
}

export function canShareMedia(raw: string): boolean {
  return nativeShareAvailable() && isNativeExportSource(raw);
}

export function canExportMedia(raw: string): boolean {
  return canDownloadMedia(raw) || canShareMedia(raw) || (desktopSave && isNativeExportSource(raw));
}

export async function downloadMedia(raw: string): Promise<void> {
  const target = artifactDownloadUrl(raw);
  if (target && canDownloadMedia(raw)) {
    await downloadSameOriginUrl(target);
    return;
  }
  const url = mediaHttpUrl(raw);
  if (!url || !canDownloadMedia(raw)) return;
  const { opened } = await openUrl(OchiInfo.downloadUrl(url.href));
  if (!opened) throw new Error(t("error.download"));
}

const MIME_EXTENSIONS: Record<string, string> = {
  "application/json": ".json",
  "application/pdf": ".pdf",
  "image/gif": ".gif",
  "image/jpeg": ".jpg",
  "image/png": ".png",
  "image/svg+xml": ".svg",
  "image/webp": ".webp",
  "text/csv": ".csv",
  "text/html": ".html",
  "text/markdown": ".md",
  "text/plain": ".txt",
};

function sanitizeAttachmentFilename(name: string | undefined, mimeType?: string): string {
  const cleaned = (name ?? "")
    .trim()
    .replace(/[\\/:*?"<>|\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069\uD800-\uDFFF]+|\$\{/gu, "-")
    .replace(/^[.\s]+/, "");
  const ext = /\.[a-z0-9]{1,10}$/i.exec(cleaned)?.[0] ?? "";
  const stem = Array.from(cleaned.slice(0, cleaned.length - ext.length))
    .slice(0, 54)
    .join("")
    .replace(/[.\s]+$/, "");
  let filename = stem ? `${stem}${ext}` : ext ? `file${ext}` : "attachment";
  if (filename === "." || filename === "..") filename = "attachment";
  if (/^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])(?:\.|$)/i.test(filename)) {
    filename = `_${filename}`;
  }
  const mime = mimeType?.toLowerCase().split(";")[0]?.trim() ?? "";
  if (mime === "application/pdf" && !/\.pdf$/i.test(filename)) {
    filename += ".pdf";
  } else if (!/\.[a-z0-9]{1,10}$/i.test(filename) && MIME_EXTENSIONS[mime]) {
    filename += MIME_EXTENSIONS[mime];
  }
  return filename;
}

interface ExportMediaOptions {
  rawUrl: string;
  filename?: string;
  mimeType?: string;
  signal?: AbortSignal;
  anchor?: ViewRef | null;
}

/** Exports a supported attachment using the platform's download, save, or share action. */
export async function exportMedia(options: ExportMediaOptions): Promise<void> {
  if (options.signal?.aborted) throw abortError();
  if (canDownloadMedia(options.rawUrl)) {
    await downloadMedia(options.rawUrl);
    return;
  }
  const failure = () => new Error(t(desktopSave ? "error.download" : "error.share"));
  if (!isNativeExportSource(options.rawUrl)) throw failure();
  const user = sessionUser();
  const origin = transport.origin;
  const remote = mediaHttpUrl(options.rawUrl) !== null;
  const ensureOwner = () => {
    if (options.signal?.aborted) throw abortError();
    if ((remote && !user) || user !== sessionUser() || origin !== transport.origin) {
      throw failure();
    }
  };
  if (!desktopSave && (!NATIVE_SHARE_PLATFORM || !(await Share.available()))) {
    nativeShareAvailable.set(false);
    throw new Error(t("error.shareUnavailable"));
  }
  ensureOwner();

  const safeErrors = new Set([
    t("error.share"),
    t("error.shareUnavailable"),
    t("error.fileDownload"),
    t("files.loadError"),
  ]);
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  options.signal?.addEventListener("abort", onAbort);
  let directory = "";
  let filename = "";
  let entry = "";
  let keepForReceiver = false;
  try {
    const blob = await readBoundedMedia(options.rawUrl, NATIVE_EXPORT_LIMIT, controller.signal, "error.fileDownload");
    ensureOwner();
    const bytes = new Uint8Array(await blob.arrayBuffer());
    if (bytes.byteLength > NATIVE_EXPORT_LIMIT) throw new Error(t("error.fileDownload"));
    ensureOwner();
    filename = sanitizeAttachmentFilename(options.filename, blob.type || options.mimeType);
    if (desktopSave) {
      await saveDesktopExport(filename, bytes, ensureOwner);
      return;
    }
    await mkdir(STAGING_DIR, { recursive: true });
    await pruneStagedFiles(/^media-\d+-\d+-[0-9a-z]+$/, activeMediaShares);
    ensureOwner();
    entry = `media-${Date.now()}-${++mediaShareSequence}-${Math.random().toString(36).slice(2, 8).padEnd(6, "0")}`;
    directory = `${STAGING_DIR}/${entry}`;
    const file = `${directory}/${filename}`;
    await mkdir(directory);
    activeMediaShares.add(entry);
    ensureOwner();
    await writeFile(file, bytes);
    ensureOwner();
    const result = await Share.show({
      title: filename,
      files: [file],
      anchor: options.anchor ?? undefined,
    });
    // Android resolves once a recipient app is picked, before it finishes reading the content URI.
    keepForReceiver = platform.os === "android" && result.action === "shared";
  } catch (reason) {
    if (isAbortError(reason) || options.signal?.aborted) throw abortError();
    const code = (reason as { code?: string } | null)?.code;
    if (code === "ERR_FEATURE_UNAVAILABLE_ON_PLATFORM") {
      throw new Error(t("error.shareUnavailable"));
    }
    if (reason instanceof Error && safeErrors.has(reason.message)) throw reason;
    throw failure();
  } finally {
    options.signal?.removeEventListener("abort", onAbort);
    if (entry) activeMediaShares.delete(entry);
    if (directory && !keepForReceiver) await removeStagedFile(directory, filename);
  }
}

/** The reader receives only bounded bytes, scoped to the session that opened the preview. */
export async function readPdfMedia(raw: string, limit: number, signal: AbortSignal): Promise<Uint8Array> {
  const url = mediaHttpUrl(raw);
  const userId = sessionUser()?.id;
  const origin = transport.effectiveOrigin;
  const ensureOwner = () => {
    if (signal.aborted || userId !== sessionUser()?.id || origin !== transport.effectiveOrigin) throw abortError();
  };
  ensureOwner();
  if (url && isOwnMedia(url) && !userId) throw new Error(t("files.loadError"));
  const blob = await readMedia(raw, limit, signal);
  ensureOwner();
  const bytes = new Uint8Array(await blob.arrayBuffer());
  ensureOwner();
  return bytes;
}

export async function imageClipboardUrl(raw: string, signal: AbortSignal): Promise<string> {
  const blob = await readMedia(raw, IMAGE_LIMIT, signal);
  const mime = blob.type.split(";")[0]?.trim();
  if (!mime?.startsWith("image/") || mime === "image/svg+xml") {
    throw new Error(t("files.viewer.copyFailed"));
  }
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const chunks: string[] = [];
  // A multiple of three keeps base64 padding at the end of the complete image.
  for (let start = 0; start < bytes.length; start += 12_288) {
    chunks.push(btoa(String.fromCharCode(...bytes.subarray(start, start + 12_288))));
  }
  return `data:${mime};base64,${chunks.join("")}`;
}

/** The image renderer sees private images as local object URLs on native hosts. */
export function MediaImage(props: {
  url: string;
  fit: "cover" | "contain";
  onSize?: (width: number, height: number) => void;
}) {
  const src = signal<string | undefined>(undefined);
  const failed = signal(false);
  effect(() => {
    const raw = props.url;
    const url = mediaHttpUrl(raw);
    const direct = raw.startsWith("blob:") || raw.startsWith("data:image/") ||
      (url && (!isOwnMedia(url) || SecureAuth.usesCookies()));
    failed.set(false);
    src.set(undefined);
    if (direct) {
      src.set(url?.href ?? raw);
      return;
    }
    if (!url) {
      failed.set(true);
      return;
    }
    const controller = new AbortController();
    let localUrl: string | undefined;
    cleanup(() => {
      controller.abort();
      if (localUrl) URL.revokeObjectURL(localUrl);
    });
    void readMedia(url.href, IMAGE_LIMIT, controller.signal).then((blob) => {
      if (controller.signal.aborted) return;
      localUrl = URL.createObjectURL(blob);
      src.set(localUrl);
    }).catch((reason) => {
      if (controller.signal.aborted) return;
      logFailure("Loading an image")(reason);
      failed.set(true);
    });
  });
  return (
    <View class="absolute inset-0 overflow-hidden" style={{ pointerEvents: "none" }}>
      <If when={src()}>
        <Image
          src={src()}
          class={props.fit === "cover" ? "w-full h-full object-cover" : "w-full h-full object-contain"}
          fadeDuration={reduceMotion() ? 0 : undefined}
          onLoad={({ size }) => props.onSize?.(size.width, size.height)}
          onError={() => failed.set(true)}
        />
      </If>
      <If when={failed()}>
        <View class="absolute inset-0 items-center justify-center bg-sunken">
          <Icon name="image" size={22} tone="muted" />
        </View>
      </If>
    </View>
  );
}
