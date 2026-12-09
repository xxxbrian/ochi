/**
 * Realtime socket stand-in for the end-to-end suite.
 *
 * `nsh test` refuses real WebSockets and can stub `websocket.connect` only with JSON, so the
 * stubbed connection is a plain object. This gives that object `read` / `write` / `close` as the
 * transport stores it; the handshake, subscriptions, read loop and Rust conversation engine are
 * all production code.
 *
 * - Server → app: the test calls `app.host.send("ws-frame", frame)`.
 * - App → server: every frame becomes a `POST` to `WIRE`, read from `app.requests()`.
 */
import { host } from "nsh";
import { transport } from "../lib/state";

const WIRE = "https://ws.ochi.test/frames";

const inbox: string[] = [];
let reader: ((frame: string | null) => void) | null = null;

const deliver = (frame: string | null): boolean => {
  const waiting = reader;
  reader = null;
  waiting?.(frame);
  return waiting !== null;
};

host.on<unknown>("ws-frame", (data) => {
  const frame = JSON.stringify(data);
  if (!deliver(frame)) inbox.push(frame);
});

// Server side hangs up: the read loop ends and the transport reconnects.
host.on<unknown>("ws-drop", () => {
  deliver(null);
});

const socket = {
  read: (): Promise<string | null> => {
    const next = inbox.shift();
    return next === undefined ? new Promise((resolve) => (reader = resolve)) : Promise.resolve(next);
  },
  write: async (data: string): Promise<void> => {
    await fetch(WIRE, { method: "POST", body: data });
  },
  close: async (): Promise<void> => {
    deliver(null);
  },
};

let connection: object | null = null;
Object.defineProperty(transport, "ws", {
  configurable: true,
  get: () => connection,
  set: (next: object | null) => {
    connection = next && Object.assign(next, socket);
  },
});
