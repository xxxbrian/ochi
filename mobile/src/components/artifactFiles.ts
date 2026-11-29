import { LocalizedError, localizedError } from "../lib/errors";
import { formatNumber, type MessageKey } from "../lib/i18n";
import * as FileSystem from "expo-file-system/legacy";
import * as Sharing from "expo-sharing";
import BlobUtil from "react-native-blob-util";
import { fileURL, getAPIBaseURL, resourceHeaders } from "../lib/api";
import type { Artifact } from "../lib/types";

export function fileSize(bytes: number) {
  return bytes < 1024
    ? `${formatNumber(bytes)} B`
    : bytes < 1048576
      ? `${formatNumber(bytes / 1024, { minimumFractionDigits: 1, maximumFractionDigits: 1 })} KB`
      : `${formatNumber(bytes / 1048576, { minimumFractionDigits: 1, maximumFractionDigits: 1 })} MB`;
}

export function fileType(file: Artifact) {
  const mime = file.mime_type.toLowerCase().split(";")[0]!.trim();
  if (/\.svg$/i.test(file.name) || mime === "image/svg+xml") return "html";
  if (/\.html?$/i.test(file.name) || mime === "text/html") return "html";
  if (/^image\//.test(mime)) return "image";
  if (/\.(md|markdown)$/i.test(file.name)) return "markdown";
  if (mime === "application/pdf" || /\.pdf$/i.test(file.name)) return "pdf";
  if (
    /^text\//.test(mime) || /^application\/(?:[\w.+-]+\+)?(?:json|xml)$/.test(mime) ||
    /^application\/(?:x-)?(?:javascript|ecmascript)$/.test(mime) ||
    /\.(txt|csv|log|json|xml|py|go|js|ts|tsx|jsx|css|sh|rs|yml|yaml)$/i.test(file.name)
  ) return "code";
  return "binary";
}

export type LocalArtifact = { uri: string; dispose: () => Promise<void> };
let downloadSequence = 0;
class ArtifactFileError extends LocalizedError {
  constructor(key: MessageKey) { super({ key }); }
}

async function artifactDestination(file: Artifact): Promise<LocalArtifact> {
  if (!FileSystem.cacheDirectory) throw new ArtifactFileError("error.saveFile");
  const directory = `${FileSystem.cacheDirectory}ochi-artifact-${Date.now()}-${++downloadSequence}`;
  const safe = file.name.replace(/[<>:"/\\|?*\u0000-\u001f\uD800-\uDFFF]/gu, "-").trim();
  const extension = safe.match(/\.[a-z0-9]{1,10}$/i)?.[0] ?? "";
  // Bound UTF-8 filename bytes without cutting a code point or dropping its extension.
  let name = Array.from(safe.slice(0, safe.length - extension.length)).slice(0, 54).join("") + extension;
  if (!name || name === "." || name === "..") name = "file";
  if (fileType(file) === "pdf" && !/\.pdf$/i.test(name)) name += ".pdf";
  await FileSystem.makeDirectoryAsync(directory, { intermediates: true });
  return {
    uri: `${directory}/${encodeURIComponent(name)}`,
    dispose: () => FileSystem.deleteAsync(directory, { idempotent: true }),
  };
}

function artifactURL(value: string, base?: string) {
  let url: URL;
  try { url = new URL(value, base); }
  catch { throw new ArtifactFileError("error.fileURL"); }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password)
    throw new ArtifactFileError("error.fileURL");
  return url;
}

/** Download to a per-open private file; the native PDF renderer never receives credentials. */
export async function downloadArtifact(file: Artifact, signal?: AbortSignal, options?: { maxBytes?: number }): Promise<LocalArtifact> {
  const maxBytes = options?.maxBytes;
  if (maxBytes !== undefined && file.size > maxBytes) throw new ArtifactFileError("error.previewTooLarge");
  const original = artifactURL(fileURL(file));
  const server = getAPIBaseURL();
  const headers = resourceHeaders(file);
  const credential = () => {
    const current = resourceHeaders(file);
    return "Authorization" in current ? current.Authorization : undefined;
  };
  const credentials = credential();
  const checkActive = () => {
    if (signal?.aborted || getAPIBaseURL() !== server || credential() !== credentials)
      throw new ArtifactFileError("error.fileCancelled");
  };
  checkActive();
  const local = await artifactDestination(file);
  let task: ReturnType<typeof BlobUtil.fetch> | undefined;
  let tooLarge = false;
  const cancel = () => {
    try {
      const result = task?.cancel?.() as unknown;
      if (result && typeof (result as Promise<unknown>).catch === "function") {
        void (result as Promise<unknown>).catch(() => undefined);
      }
    } catch {
      // Native cancellation rejects the awaited fetch promise; ignore synchronous cancel races.
    }
  };
  signal?.addEventListener("abort", cancel);
  try {
    let url = original;
    for (let redirects = 0; redirects <= 5; redirects++) {
      checkActive();
      // Do not let the HTTP implementation carry bearer headers across a redirect.
      task = BlobUtil.config({ path: decodeURIComponent(local.uri.replace(/^file:\/\//, "")), followRedirect: false, trusty: false, overwrite: true, timeout: 600000 })
        .fetch("GET", url.href, url.origin === original.origin ? headers : {});
      if (maxBytes !== undefined) task.progress({ interval: 100 }, (received, total) => {
        if (Number(received) > maxBytes || Number(total) > maxBytes) { tooLarge = true; cancel(); }
      });
      const response = await task;
      task = undefined;
      checkActive();
      const info = response.info();
      if ([301, 302, 303, 307, 308].includes(info.status)) {
        const location = Object.entries(info.headers).find(([name]) => name.toLowerCase() === "location")?.[1];
        if (!location || redirects === 5) throw new ArtifactFileError("error.fileAddressDownload");
        const next = artifactURL(String(location), url.href);
        if (url.protocol === "https:" && next.protocol !== "https:") throw new ArtifactFileError("error.fileInsecure");
        url = next;
        continue;
      }
      if (info.status < 200 || info.status >= 300) throw new ArtifactFileError("error.fileDownload");
      if (maxBytes !== undefined) {
        const info = await FileSystem.getInfoAsync(local.uri);
        if (!info.exists || info.size > maxBytes) throw new ArtifactFileError("error.previewTooLarge");
      }
      return local;
    }
    throw new ArtifactFileError("error.fileDownload");
  } catch (reason) {
    await local.dispose().catch(() => undefined);
    if (signal?.aborted) throw new ArtifactFileError("error.fileCancelled");
    if (tooLarge) throw new ArtifactFileError("error.previewTooLarge");
    // Native transport errors can contain private URLs; keep those out of the UI.
    throw reason instanceof ArtifactFileError ? reason : new ArtifactFileError("error.fileDownload");
  } finally {
    signal?.removeEventListener("abort", cancel);
  }
}

export async function shareArtifact(file: Artifact, localURI?: string, signal?: AbortSignal) {
  if (!(await Sharing.isAvailableAsync())) throw localizedError("error.shareUnavailable");
  const local = localURI ? await artifactDestination(file) : await downloadArtifact(file, signal);
  try {
    if (signal?.aborted) throw new ArtifactFileError("error.fileCancelled");
    if (localURI) await FileSystem.copyAsync({ from: localURI, to: local.uri });
    if (signal?.aborted) throw new ArtifactFileError("error.fileCancelled");
    await Sharing.shareAsync(local.uri, { mimeType: file.mime_type, dialogTitle: file.name });
    // The receiving app can read this immutable cache file after the chooser closes.
  } catch (reason) {
    await local.dispose().catch(() => undefined);
    throw reason instanceof ArtifactFileError ? reason : new ArtifactFileError("error.share");
  }
}
