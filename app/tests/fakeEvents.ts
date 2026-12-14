/**
 * The server's event streams, driven by the end-to-end suite.
 *
 * Two endpoints carry everything realtime:
 *
 * - `GET /api/v1/threads/{id}/events`: the thread's head as its first frame
 *   (`data: {"type":"thread_head","head":…}`), and again after every change. There is no separate
 *   head read.
 * - `GET /api/v1/runs/{id}/events`: the run's `ServerFrame`s as `id: <seq>` + `data: <frame>`,
 *   starting with the run's snapshot (or, at `after_seq`, the frames after it that the server still
 *   holds), and resumed there after a hang-up.
 *
 * `nsh test` answers `fetch` from stub routes, which cannot add a body part once the response began,
 * so this replaces the global `fetch` for those two paths with a `ReadableStream` the test drives
 * through the host channel. Every other request is the stub network's.
 *
 * - `app.host.send("sse-head", { thread_id, head })`: the head of a thread, kept and replayed on
 *   each connection.
 * - `app.host.send("sse-run", { run_id, frame, seq })`: one more `ServerFrame` of a run, kept for a
 *   stream that is not open yet (or has just hung up).
 * - `app.host.send("sse-run-state", { run_id, snapshot })`: the run's snapshot, what its stream
 *   carries first and what a resumed one falls back to past the frames it still has.
 * - `app.host.send("sse-drop", { kind, id })`: the server hangs up; the app reconnects.
 * - `app.host.send("sse-fail", { kind, id, status, count })`: the next `count` connections (1) answer
 *   an error instead of a stream.
 *
 * Each connection, end and failure is a `POST` to `SIGNALS`, so a test reads what the app opened and
 * when it hung up from `app.requests()`.
 */
import { host } from "nsh";

/** Where streams' connections and ends go, for `app.requests()`: a test that asserts lists it. */
export const SIGNALS = "https://sse.ochi.test/signals";

type Kind = "thread" | "run";

/** A frame a run's stream has not read yet, with its sequence when it has one. */
interface Kept {
  text: string;
  seq?: number;
}

/** The frames each stream keeps for a connection that has not opened yet. */
const pending = new Map<string, Kept[]>();

/** The open connection of a stream, by `<kind>:<id>`. */
const open = new Map<string, { token: object; write: (text: string) => void; end: (reason: string) => void }>();

/** The last head of each thread, as the frame its stream carries. */
const heads = new Map<string, string>();

/** Each run's snapshot and sequence, as its stream carries them. */
const runs = new Map<string, { snapshot: unknown; seq: number }>();

/** Connections still to answer with an error, by `<kind>:<id>`. */
const failures = new Map<string, { status: number; count: number }>();

/** How many frames one stream keeps for a connection that has not opened yet. */
const LIMIT = 512;

const realFetch = globalThis.fetch;
const encoder = new TextEncoder();

const keyOf = (kind: Kind, id: string) => `${kind}:${id}`;

const frameOf = (data: string, id?: number) =>
  id === undefined ? `data: ${data}\n\n` : `id: ${id}\ndata: ${data}\n\n`;

const snapshotOf = (snapshot: unknown, seq: number) =>
  frameOf(JSON.stringify({ type: "run_snapshot", snapshot }), seq);

/** What a test reads from `app.requests()`; a run with no such route just drops the record. */
const report = (body: Record<string, unknown>): void => {
  void realFetch(SIGNALS, { method: "POST", body: JSON.stringify(body) }).catch(() => undefined);
};

/** Hands a frame to the stream's connection, or keeps it for the next one. */
const write = (kind: Kind, id: string, kept: Kept): void => {
  const key = keyOf(kind, id);
  const live = open.get(key);
  if (live) {
    live.write(kept.text);
    return;
  }
  const queue = pending.get(key) ?? [];
  queue.push(kept);
  if (queue.length > LIMIT) queue.shift();
  pending.set(key, queue);
};

host.on<{ thread_id: string; head: unknown }>("sse-head", (payload) => {
  const text = frameOf(JSON.stringify({ type: "thread_head", head: payload.head }));
  heads.set(payload.thread_id, text);
  open.get(keyOf("thread", payload.thread_id))?.write(text);
});

host.on<{ run_id: string; frame: unknown; seq?: number }>("sse-run", (payload) => {
  write("run", payload.run_id, { text: frameOf(JSON.stringify(payload.frame), payload.seq), seq: payload.seq });
});

host.on<{ run_id: string; snapshot: { seq?: number }; seq?: number }>("sse-run-state", (payload) => {
  const seq = payload.seq ?? payload.snapshot?.seq ?? 0;
  runs.set(payload.run_id, { snapshot: payload.snapshot, seq });
  const key = keyOf("run", payload.run_id);
  // The snapshot carries what the frames it covers said.
  const kept = (pending.get(key) ?? []).filter((frame) => frame.seq === undefined || frame.seq > seq);
  pending.set(key, kept);
  open.get(key)?.write(snapshotOf(payload.snapshot, seq));
});

host.on<{ kind: Kind; id: string }>("sse-drop", (payload) => {
  open.get(keyOf(payload.kind, payload.id))?.end("dropped");
});

host.on<{ kind: Kind; id: string; status?: number; count?: number }>("sse-fail", (payload) => {
  const key = keyOf(payload.kind, payload.id);
  failures.set(key, { status: payload.status ?? 503, count: payload.count ?? 1 });
});

/** The frames a run's stream opens with: its snapshot, or the frames after `afterSeq` still held. */
function opening(kind: Kind, id: string, afterSeq: number | null): string[] {
  const key = keyOf(kind, id);
  const kept = pending.get(key) ?? [];
  pending.delete(key);
  if (kind === "thread") {
    const head = heads.get(id);
    return [...(head ? [head] : []), ...kept.map((frame) => frame.text)];
  }
  const run = runs.get(id);
  if (afterSeq === null) {
    const rest = run ? kept.filter((frame) => frame.seq === undefined || frame.seq > run.seq) : kept;
    return [...(run ? [snapshotOf(run.snapshot, run.seq)] : []), ...rest.map((frame) => frame.text)];
  }
  const after = kept.filter((frame) => frame.seq !== undefined && frame.seq > afterSeq);
  if (after.length === 0 && run && afterSeq < run.seq) return [snapshotOf(run.snapshot, run.seq)];
  return after.map((frame) => frame.text);
}

/** One `text/event-stream` response, as the server sends it. */
function streamed(kind: Kind, id: string, afterSeq: number | null, headers: Record<string, string>, signal?: AbortSignal): Response {
  const key = keyOf(kind, id);
  const token = {};
  let ended = false;
  let controller: ReadableStreamDefaultController<Uint8Array> | null = null;

  const end = (reason: string) => {
    if (ended) return;
    ended = true;
    if (open.get(key)?.token === token) open.delete(key);
    report({ event: "end", kind, id, after_seq: afterSeq, reason });
    try {
      controller?.close();
    } catch {
      // The stream is already closed or cancelled.
    }
  };

  report({ event: "open", kind, id, after_seq: afterSeq, headers });

  const body = new ReadableStream<Uint8Array>({
    start(started) {
      if (ended) {
        started.close();
        return;
      }
      controller = started;
      const send = (text: string) => {
        if (ended) return;
        try {
          started.enqueue(encoder.encode(text));
        } catch {
          // The consumer is gone; its abort (or the app's exit) ends the stream.
        }
      };
      open.set(key, { token, write: send, end });
      for (const text of opening(kind, id, afterSeq)) send(text);
    },
    cancel() {
      end("cancelled");
    },
  });

  signal?.addEventListener("abort", () => end("aborted"));
  return new Response(body, {
    status: 200,
    headers: { "content-type": "text/event-stream", "cache-control": "no-store", ...headers },
  });
}

const EVENTS = /\/api\/v1\/(threads|runs)\/([^/?#]+)\/events(?:\?([^#]*))?$/;

globalThis.fetch = ((
  input: Parameters<typeof fetch>[0],
  init?: Parameters<typeof fetch>[1],
): Promise<Response> => {
  const url = typeof input === "string" ? input : String((input as { url?: string }).url ?? input);
  const match = EVENTS.exec(url);
  if (!match) return realFetch(input, init);
  const kind: Kind = match[1] === "threads" ? "thread" : "run";
  const id = decodeURIComponent(match[2] ?? "");
  const after = /(?:^|&)after_seq=(\d+)/.exec(match[3] ?? "");
  const afterSeq = after ? Number(after[1]) : null;
  const headers = { ...((init?.headers ?? {}) as Record<string, string>) };
  const key = keyOf(kind, id);
  const failure = failures.get(key);
  if (failure && failure.count > 0) {
    failure.count -= 1;
    if (failure.count === 0) failures.delete(key);
    report({ event: "failed", kind, id, after_seq: afterSeq, status: failure.status, headers });
    return Promise.resolve(
      new Response(JSON.stringify({ code: "unavailable", message: "Event stream unavailable" }), {
        status: failure.status,
        headers: { "content-type": "application/json" },
      }),
    );
  }
  return Promise.resolve(streamed(kind, id, afterSeq, headers, init?.signal ?? undefined));
}) as typeof fetch;
