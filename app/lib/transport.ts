import { UrlScheme, platform } from "nsh";
import { OchiInfo, SecureAuth } from "ochi/core";
import { logFailure } from "./log";

export interface ApiErrorShape {
  status: number;
  code: string;
  message: string;
  raw?: unknown;
}

export class OchiApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly raw?: unknown;

  constructor(info: ApiErrorShape) {
    super(info.message);
    this.name = "OchiApiError";
    this.status = info.status;
    this.code = info.code;
    this.raw = info.raw;
  }
}

export interface StreamActionResult {
  action: "ignored" | "updated" | "needs_snapshot" | "terminal";
  run_id?: string;
  expected_seq?: number;
  received_seq?: number;
  terminal_status?: string;
  error?: { code?: string; message?: string };
}

export interface TransportConfig {
  getOrigin: () => string;
  getLocale: () => string;
  /** Bumped whenever the signed-in account or server origin changes. */
  getSession?: () => number;
  onUnauthorized?: () => void;
}

/** The body and headers of one authenticated HTTP request. */
export interface AuthedRequest {
  body?: BodyInit | null;
  headers?: Record<string, string>;
  signal?: AbortSignal;
  accept?: string;
  duplex?: "half";
}

/** An `/api/v1` list endpoint's cursor page. */
export interface Page<T> {
  items: T[];
  next_cursor?: string | null;
}

/** The path segment, encoded once. */
export const enc = encodeURIComponent;

/** Builds a `GET` query string from defined values only. */
export function query(params: Record<string, string | number | boolean | null | undefined>): string {
  const parts: string[] = [];
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === "") continue;
    parts.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`);
  }
  return parts.length > 0 ? `?${parts.join("&")}` : "";
}

function isAbsoluteUrl(value: string): boolean {
  return value.startsWith("http://") || value.startsWith("https://") || value.startsWith("//");
}

interface AuthSnapshot {
  session: number;
  token: string | null;
}

function normalizeOrigin(origin: string): string {
  return origin.trim().replace(/\/+$/, "");
}

function resolveWebPageOrigin(): string {
  if (platform.os !== "web") return "";
  const candidates: (string | null | undefined)[] = [UrlScheme.url()];
  const loc = (globalThis as { location?: { origin?: string; href?: string } }).location;
  if (loc) {
    candidates.push(loc.origin, loc.href);
  }
  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      const parsed = new URL(candidate);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        return normalizeOrigin(parsed.origin);
      }
    } catch {
      // Try next candidate.
    }
  }
  return "";
}

/**
 * HTTP client for Ochi's REST resources, file transfers and event streams.
 *
 * Security invariants:
 * - On web (`SecureAuth.usesCookies() === true`), uses `credentials: "include"`
 *   HttpOnly cookies and never injects bearer tokens into URLs or storage.
 * - On native targets, reads the bearer token from `SecureAuth.getToken(origin)`
 *   and sends it exclusively in the `Authorization` header to the configured origin.
 */
export class OchiTransport {
  private readonly cfg: TransportConfig;
  private readonly streams = new Set<() => void>();

  constructor(cfg: TransportConfig) {
    this.cfg = cfg;
  }

  get origin(): string {
    return normalizeOrigin(this.cfg.getOrigin());
  }

  /**
   * Effective HTTP(S) origin for API resolution.
   * On Web when `origin` is `""` (same-origin relative mode), resolves the hosting
   * page's origin from `UrlScheme.url()` / `globalThis.location`.
   */
  get effectiveOrigin(): string {
    return this.origin || resolveWebPageOrigin();
  }

  url(path: string): string {
    const cleanPath = path.startsWith("/") ? path : `/${path}`;
    return `${this.origin}${cleanPath}`;
  }

  private authHeaders(extra?: Record<string, string>): Record<string, string> {
    const headers: Record<string, string> = {
      Accept: "application/json",
      "Accept-Language": this.cfg.getLocale() || "en",
      ...extra,
    };
    if (!SecureAuth.usesCookies() && this.origin) {
      const token = SecureAuth.getToken(this.origin);
      if (token) {
        headers.Authorization = `Bearer ${token}`;
      }
    }
    return headers;
  }

  /** The credentials a request was built with, so its late 401 belongs to the session that sent it. */
  private authSnapshot(): AuthSnapshot {
    return {
      session: this.cfg.getSession?.() ?? 0,
      token: SecureAuth.usesCookies() ? null : SecureAuth.getToken(this.origin) || null,
    };
  }

  private sessionEnded(snapshot: AuthSnapshot): boolean {
    if ((this.cfg.getSession?.() ?? 0) !== snapshot.session) return true;
    return !SecureAuth.usesCookies() && (SecureAuth.getToken(this.origin) || null) !== snapshot.token;
  }

  /** Resolves a request path, and whether it may carry this account's credentials at all. */
  private target(pathOrUrl: string): { url: string; sameOrigin: boolean } {
    if (!isAbsoluteUrl(pathOrUrl)) return { url: this.url(pathOrUrl), sameOrigin: true };
    const base = this.effectiveOrigin;
    return {
      url: pathOrUrl,
      sameOrigin: base !== "" && OchiInfo.isSameOrigin(pathOrUrl, base),
    };
  }

  private async responseError(res: Response): Promise<OchiApiError> {
    const text = await res.text();
    let code = "internal_error";
    let message = res.statusText || `HTTP ${res.status}`;
    let raw: unknown;
    try {
      const parsed = JSON.parse(text) as { code?: string; message?: string; error?: string };
      raw = parsed;
      if (parsed.code) code = parsed.code;
      message =
        parsed.message ??
        parsed.error ??
        OchiInfo.translateError(code, this.cfg.getLocale());
    } catch {
      if (text.trim().length > 0 && text.length < 240) {
        message = text.trim();
      }
    }
    return new OchiApiError({ status: res.status, code, message, raw });
  }

  /**
   * One authenticated HTTP request for JSON, uploads/downloads, speech and streamed responses.
   * Only same-origin requests carry credentials, and only their 401 ends the session that sent
   * the request: a third-party response or one from a session since replaced is just an error.
   */
  async authedFetch(method: string, path: string, init: AuthedRequest = {}): Promise<Response> {
    const { url, sameOrigin } = this.target(path);
    const snapshot = sameOrigin ? this.authSnapshot() : null;
    const res = await fetch(url, {
      method,
      headers: sameOrigin
        ? this.authHeaders({ Accept: init.accept ?? "application/json", ...init.headers })
        : init.headers,
      body: init.body ?? undefined,
      duplex: init.duplex,
      signal: init.signal,
      credentials: sameOrigin && SecureAuth.usesCookies() ? "include" : "omit",
    });
    if (!res.ok) {
      const error = await this.responseError(res);
      if (res.status === 401 && snapshot && !this.sessionEnded(snapshot)) {
        this.cfg.onUnauthorized?.();
      }
      throw error;
    }
    return res;
  }

  /** Performs a JSON HTTP request returning the raw text body (for direct Rust engine ingestion). */
  async requestRaw(
    method: string,
    path: string,
    options?: {
      body?: unknown;
      signal?: AbortSignal;
      headers?: Record<string, string>;
    },
  ): Promise<{ status: number; text: string }> {
    const headers: Record<string, string> = { ...options?.headers };
    let bodyInit: BodyInit | undefined;
    if (options?.body !== undefined) {
      if (options.body instanceof FormData || options.body instanceof Uint8Array || typeof options.body === "string") {
        bodyInit = options.body as BodyInit;
      } else {
        headers["Content-Type"] = "application/json";
        bodyInit = JSON.stringify(options.body);
      }
    }

    const res = await this.authedFetch(method, path, { body: bodyInit, headers, signal: options?.signal });
    return { status: res.status, text: await res.text() };
  }

  /** A request whose successful response is a JSON body. */
  async requestJson<T>(
    method: string,
    path: string,
    options?: {
      body?: unknown;
      signal?: AbortSignal;
      headers?: Record<string, string>;
    },
  ): Promise<T> {
    const { text } = await this.requestRaw(method, path, options);
    return JSON.parse(text) as T;
  }

  /** A request answered with no content. */
  async send(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<void> {
    await this.requestRaw(method, path, { body, signal });
  }

  get<T>(path: string, signal?: AbortSignal): Promise<T> {
    return this.requestJson<T>("GET", path, { signal });
  }

  /** The items of an `/api/v1` list endpoint, which answers with a cursor page. */
  async getList<T>(path: string, signal?: AbortSignal): Promise<T[]> {
    return (await this.get<Page<T>>(path, signal)).items;
  }

  post<T>(path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
    return this.requestJson<T>("POST", path, { body, signal });
  }

  patch<T>(path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
    return this.requestJson<T>("PATCH", path, { body, signal });
  }

  delete(path: string, signal?: AbortSignal): Promise<void> {
    return this.send("DELETE", path, undefined, signal);
  }

  /** Uploads a single file or recorded audio blob using `FormData`. */
  async uploadFile<T>(
    path: string,
    file: { name: string; bytes: Uint8Array; mimeType: string; fieldName?: string },
    extraFields?: Record<string, string>,
    signal?: AbortSignal,
  ): Promise<T> {
    const form = new FormData();
    const blob = new Blob([file.bytes], { type: file.mimeType || "application/octet-stream" });
    form.append(file.fieldName ?? "file", blob, file.name);
    if (extraFields) {
      for (const [k, v] of Object.entries(extraFields)) {
        form.append(k, v);
      }
    }
    return this.requestJson<T>("POST", path, { body: form, signal });
  }

  /** Downloads a binary payload with this account's credentials only when it is same-origin. */
  async downloadBytes(pathOrUrl: string, signal?: AbortSignal): Promise<{ bytes: Uint8Array; contentType: string }> {
    const res = await this.authedFetch("GET", pathOrUrl, { accept: "*/*", signal });
    const buf = await res.arrayBuffer();
    return {
      bytes: new Uint8Array(buf),
      contentType: res.headers.get("content-type") ?? "application/octet-stream",
    };
  }

  disconnectRealtime(): void {
    for (const stop of this.streams) stop();
  }

  watchEvents(
    path: string,
    onEvent: (data: string) => "stop" | "snapshot" | void,
    onStatus: (connected: boolean, error?: unknown) => void,
  ): () => void {
    const session = this.authSnapshot();
    let request: AbortController | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let cursor: string | undefined;
    let failures = 0;
    const stop = () => {
      this.streams.delete(stop);
      clearTimeout(timer);
      request?.abort();
    };
    const connect = async () => {
      if (!this.streams.has(stop) || this.sessionEnded(session)) return stop();
      const controller = new AbortController();
      request = controller;
      const { signal } = controller;
      let failure: unknown;
      try {
        const response = await this.authedFetch("GET", path + query({ after_seq: cursor }), {
          accept: "text/event-stream", signal,
        });
        if (signal.aborted || this.sessionEnded(session)) return stop();
        if (!response.body) throw new Error("Missing event stream");
        onStatus(true);
        await readEvents(response.body, signal, (data, id) => {
          if (this.sessionEnded(session)) return stop();
          const result = onEvent(data);
          if (result === "stop") return stop();
          if (result === "snapshot") {
            cursor = undefined;
            throw new Error("Event gap");
          }
          failures = 0;
          cursor = id;
        });
      } catch (error) {
        failure = error;
      }
      if (signal.aborted || this.sessionEnded(session)) return stop();
      controller.abort();
      onStatus(false, failure);
      if (failure instanceof OchiApiError && [401, 403, 404].includes(failure.status)) return stop();
      if (failure) logFailure("Reading event stream")(failure);
      timer = setTimeout(connect, Math.min(5000, 500 * 2 ** failures++));
    };
    this.streams.add(stop);
    void connect();
    return stop;
  }
}

async function readEvents(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
  deliver: (data: string, id?: string) => void,
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    while (!signal.aborted) {
      const { done, value } = await reader.read();
      if (done || signal.aborted) break;
      buffer += decoder.decode(value, { stream: true });
      for (let boundary = /\r?\n\r?\n/.exec(buffer); boundary; boundary = /\r?\n\r?\n/.exec(buffer)) {
        if (signal.aborted) break;
        const chunk = buffer.slice(0, boundary.index);
        buffer = buffer.slice(boundary.index + boundary[0].length);
        const data = chunk
          .split(/\r?\n/)
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).replace(/^ /, ""));
        if (data.length) deliver(data.join("\n"), /^id: *(\d+)$/m.exec(chunk)?.[1]);
      }
    }
  } finally {
    reader.releaseLock();
  }
}
