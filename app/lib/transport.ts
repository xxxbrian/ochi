import { UrlScheme, platform } from "nsh";
import { connect as wsConnect, type WebSocketConnection } from "websocket";
import { ConversationEngine, OchiInfo, SecureAuth } from "ochi/core";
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
  action: "ignored" | "updated" | "head_updated" | "needs_snapshot" | "terminal" | "stream_error";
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

function toWebSocketUrl(origin: string, path: string): string {
  const base = normalizeOrigin(origin);
  if (base.startsWith("https://")) {
    return `wss://${base.slice("https://".length)}${path}`;
  }
  if (base.startsWith("http://")) {
    return `ws://${base.slice("http://".length)}${path}`;
  }
  return path;
}

/**
 * Thin transport client for Ochi's Rust HTTP API (`/api/v1/*`), multiplexed
 * WebSocket (`/api/v1/ws`), SSE run-stream fallback, and attachment uploads/downloads.
 *
 * Security invariants:
 * - On web (`SecureAuth.usesCookies() === true`), uses `credentials: "include"`
 *   HttpOnly cookies and never injects bearer tokens into URLs or storage.
 * - On native targets, reads the bearer token from `SecureAuth.getToken(origin)`
 *   and sends it exclusively in the `Authorization` header to the configured origin.
 */
export class OchiTransport {
  private readonly cfg: TransportConfig;
  private ws: WebSocketConnection | null = null;
  private wsAttempt: object | null = null;
  private wsClosing = true;
  private wsFallback = false;
  private wsReconnectTimer: number | undefined;
  private wsRetryCount = 0;
  private readonly subscribedThreads = new Set<string>();
  private readonly subscribedRuns = new Map<string, number | undefined>();
  private readonly fallbackRuns = new Map<string, AbortController>();
  private readonly frameListeners = new Set<(rawFrame: string) => void>();
  private readonly statusListeners = new Set<(connected: boolean, reconnected: boolean) => void>();

  constructor(cfg: TransportConfig) {
    this.cfg = cfg;
  }

  get origin(): string {
    return normalizeOrigin(this.cfg.getOrigin());
  }

  /**
   * Effective HTTP(S) origin for API/WebSocket resolution.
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

  // ── Multiplexed WebSocket (`/api/v1/ws`) ───────────────────────────────────

  onFrame(listener: (rawFrame: string) => void): () => void {
    this.frameListeners.add(listener);
    return () => {
      this.frameListeners.delete(listener);
    };
  }

  onConnectionChange(listener: (connected: boolean, reconnected: boolean) => void): () => void {
    this.statusListeners.add(listener);
    return () => {
      this.statusListeners.delete(listener);
    };
  }

  /** Connects the multiplexed `/api/v1/ws` socket with automatic bounded backoff. */
  async connectRealtime(): Promise<void> {
    if (this.ws || this.wsAttempt) return;
    const effective = this.effectiveOrigin;
    if (!effective) return;
    const headers = SecureAuth.usesCookies() ? undefined : this.authHeaders();
    if (headers && !headers.Authorization) return;
    const attempt = {};
    this.wsAttempt = attempt;
    this.wsClosing = false;
    const wsUrl = toWebSocketUrl(effective, "/api/v1/ws");

    try {
      const conn = await wsConnect(wsUrl, headers ? { headers } : undefined);
      if (this.wsAttempt !== attempt) {
        await conn.close(1000, "session_changed");
        return;
      }
      this.ws = conn;
      this.wsRetryCount = 0;
      const reconnected = this.wsFallback;
      this.stopRunFallbacks();
      this.notifyConnected(true, reconnected);
      void this.readLoop(conn);

      await this.sendFrame({
        type: "hello",
        protocol_version: OchiInfo.wsProtocolVersion(),
        locale: this.cfg.getLocale() || "en",
      }, conn);

      for (const tid of this.subscribedThreads) {
        await this.sendFrame({ type: "subscribe_thread", thread_id: tid }, conn);
      }
      for (const [rid, afterSeq] of this.subscribedRuns.entries()) {
        await this.sendFrame({
          type: "subscribe_run",
          run_id: rid,
          ...(afterSeq !== undefined ? { after_seq: afterSeq } : {}),
        }, conn);
      }
    } catch (reason) {
      logFailure("Connecting realtime")(reason);
      if (this.wsAttempt === attempt) this.recoverRealtime();
    } finally {
      if (this.wsAttempt === attempt) this.wsAttempt = null;
    }
  }

  async disconnectRealtime(): Promise<void> {
    this.wsClosing = true;
    this.wsAttempt = null;
    this.wsRetryCount = 0;
    this.stopRunFallbacks();
    if (this.wsReconnectTimer !== undefined) {
      clearTimeout(this.wsReconnectTimer);
      this.wsReconnectTimer = undefined;
    }
    const conn = this.ws;
    this.ws = null;
    this.notifyConnected(false);
    if (conn) {
      // The socket is already abandoned; a failed close handshake changes nothing.
      await conn.close(1000, "client_disconnect").catch(logFailure("Closing realtime"));
    }
  }

  async subscribeThread(threadId: string): Promise<void> {
    this.subscribedThreads.add(threadId);
    if (this.ws) {
      await this.sendFrame({ type: "subscribe_thread", thread_id: threadId });
    }
  }

  async unsubscribeThread(threadId: string): Promise<void> {
    this.subscribedThreads.delete(threadId);
    if (this.ws) {
      await this.sendFrame({ type: "unsubscribe_thread", thread_id: threadId });
    }
  }

  async subscribeRun(runId: string, afterSeq?: number): Promise<void> {
    this.subscribedRuns.set(runId, afterSeq);
    if (this.ws) {
      await this.sendFrame({
        type: "subscribe_run",
        run_id: runId,
        ...(afterSeq !== undefined ? { after_seq: afterSeq } : {}),
      });
    } else if (this.wsFallback) {
      this.startRunFallback(runId);
    }
  }

  async unsubscribeRun(runId: string): Promise<void> {
    this.subscribedRuns.delete(runId);
    this.fallbackRuns.get(runId)?.abort();
    this.fallbackRuns.delete(runId);
    if (this.ws) {
      await this.sendFrame({ type: "unsubscribe_run", run_id: runId });
    }
  }

  async sendLocaleUpdate(locale: string): Promise<void> {
    if (this.ws) {
      await this.sendFrame({
        type: "hello",
        protocol_version: OchiInfo.wsProtocolVersion(),
        locale,
      });
    }
  }

  /**
   * Feeds a realtime WebSocket stream directly into a Rust `ConversationEngine`,
   * automatically recovering from sequence gaps (`needs_snapshot`) via `GET /api/v1/runs/:id`.
   */
  bindConversationEngine(
    engine: ConversationEngine,
    onUpdate: () => void,
    onTerminal?: (runId: string, status?: string) => void,
    onThreadHead?: (force: boolean) => Promise<void> | undefined,
  ): () => void {
    const pendingReads = new AbortController();
    const recoveringRuns = new Set<string>();
    let headPoll: ReturnType<typeof setTimeout> | undefined;

    const pollHead = () => {
      if (headPoll !== undefined || this.ws || this.wsClosing || pendingReads.signal.aborted) return;
      headPoll = setTimeout(async () => {
        headPoll = undefined;
        if (this.ws || this.wsClosing || pendingReads.signal.aborted) return;
        try {
          await onThreadHead?.(false);
        } finally {
          pollHead();
        }
      }, 2500);
    };

    const unsubConn = this.onConnectionChange((connected, reconnected) => {
      if (connected) {
        clearTimeout(headPoll);
        headPoll = undefined;
        engine.markStreamConnected();
      } else {
        engine.markStreamDisconnected();
        pollHead();
      }
      onUpdate();
      // A socket can reopen before any of its subscription frames arrive.
      if (reconnected) void onThreadHead?.(false);
    });
    if (onThreadHead) pollHead();

    const applyAction = (action: StreamActionResult) => {
      if (action.action === "ignored") return;
      onUpdate();
      if (action.action === "terminal" && action.run_id) {
        onTerminal?.(action.run_id, action.terminal_status);
        return;
      }
      if (action.action !== "needs_snapshot" || !action.run_id || recoveringRuns.has(action.run_id)) return;
      const runId = action.run_id;
      recoveringRuns.add(runId);
      const guard = engine.currentGuard();
      void this.requestRaw("GET", `/api/v1/runs/${runId}`, { signal: pendingReads.signal })
        .then(({ text }) => {
          if (pendingReads.signal.aborted) return;
          applyAction(JSON.parse(engine.applyRunSnapshot(guard, text)) as StreamActionResult);
        })
        // The next frame past the gap asks for the snapshot again.
        .catch(logFailure("Recovering a run snapshot"))
        .finally(() => recoveringRuns.delete(runId));
    };

    const unsubFrames = this.onFrame((rawFrame) => {
      let action: StreamActionResult;
      try {
        action = JSON.parse(engine.applyWsFrame(rawFrame)) as StreamActionResult;
      } catch (reason) {
        // One unreadable frame must not end the read loop; the next one shows any gap.
        logFailure("Applying a realtime frame")(reason);
        return;
      }
      applyAction(action);
      if (action.action === "head_updated") void onThreadHead?.(true);
    });

    return () => {
      unsubFrames();
      unsubConn();
      clearTimeout(headPoll);
      pendingReads.abort();
    };
  }

  private recoverRealtime(): void {
    if (this.wsClosing) return;
    this.wsFallback = true;
    for (const runId of this.subscribedRuns.keys()) this.startRunFallback(runId);
    this.scheduleReconnect();
  }

  private startRunFallback(runId: string): void {
    if (this.fallbackRuns.has(runId)) return;
    const controller = new AbortController();
    this.fallbackRuns.set(runId, controller);
    // Keep one attempt per outage and run. Head reconciliation covers a rejected
    // or closed stream until the socket reconnects.
    void this.readRunEvents(runId, controller.signal).catch((reason) => {
      if (!controller.signal.aborted) logFailure("Streaming run events")(reason);
    });
  }

  private stopRunFallbacks(): void {
    this.wsFallback = false;
    for (const controller of this.fallbackRuns.values()) controller.abort();
    this.fallbackRuns.clear();
  }

  /**
   * The SSE endpoint carries the same sequenced ServerFrames as the socket.
   * Feed both transports through the same reducer, including terminal recovery.
   */
  private async readRunEvents(runId: string, signal: AbortSignal): Promise<void> {
    const res = await fetch(this.url(`/api/v1/runs/${runId}/events`), {
      method: "GET",
      headers: this.authHeaders({ Accept: "text/event-stream" }),
      credentials: SecureAuth.usesCookies() ? "include" : "omit",
      signal,
    });
    if (!res.ok || !res.body) {
      throw new OchiApiError({
        status: res.status,
        code: "sse_failed",
        message: `SSE stream failed (${res.status})`,
      });
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done || signal.aborted) break;
        buffer += decoder.decode(value, { stream: true });
        for (let boundary = /\r?\n\r?\n/.exec(buffer); boundary; boundary = /\r?\n\r?\n/.exec(buffer)) {
          if (signal.aborted) break;
          const chunk = buffer.slice(0, boundary.index);
          buffer = buffer.slice(boundary.index + boundary[0].length);
          const dataLines = chunk
            .split(/\r?\n/)
            .filter((line) => line.startsWith("data:"))
            .map((line) => line.slice(5).replace(/^ /, ""));
          if (dataLines.length > 0) {
            this.deliverFrame(dataLines.join("\n"));
          }
        }
      }
    } finally {
      reader.releaseLock();
    }
  }

  private async sendFrame(frame: Record<string, unknown>, conn = this.ws): Promise<void> {
    if (!conn || this.ws !== conn) return;
    try {
      await conn.write(JSON.stringify(frame));
    } catch (reason) {
      // The read loop handles disconnect and reconnect.
      logFailure("Sending a realtime frame")(reason);
    }
  }

  private async readLoop(conn: WebSocketConnection): Promise<void> {
    try {
      while (this.ws === conn) {
        const msg = await conn.read();
        if (msg === null || this.ws !== conn) break;
        if (typeof msg === "string") this.deliverFrame(msg);
      }
    } catch (reason) {
      // Reconnected below.
      logFailure("Reading realtime")(reason);
    } finally {
      if (this.ws === conn) {
        this.ws = null;
        this.notifyConnected(false);
        this.recoverRealtime();
      }
    }
  }

  private deliverFrame(frame: string): void {
    for (const listener of this.frameListeners) listener(frame);
  }

  private scheduleReconnect(): void {
    if (this.wsClosing || this.wsReconnectTimer !== undefined) return;
    const delayMs = Math.min(5000, 500 * Math.pow(2, Math.min(this.wsRetryCount, 5)));
    this.wsRetryCount += 1;
    this.wsReconnectTimer = setTimeout(() => {
      this.wsReconnectTimer = undefined;
      void this.connectRealtime();
    }, delayMs);
  }

  private notifyConnected(connected: boolean, reconnected = false): void {
    for (const listener of this.statusListeners) {
      listener(connected, reconnected);
    }
  }
}
