import { Text, View, host, mount, signal } from "nsh";
import { OchiApiError, OchiTransport } from "../../lib/transport";

const ORIGIN = "https://ochi.test";

const unauthorized = signal(0);
const result = signal("pending");
let session = 1;

const transport = new OchiTransport({
  getOrigin: () => ORIGIN,
  getLocale: () => "en",
  getSession: () => session,
  onUnauthorized: () => unauthorized.set(unauthorized() + 1),
});

function describe(reason: unknown): string {
  const error = reason as Partial<OchiApiError> | undefined;
  return error?.status ? `${error.status} ${error.message ?? ""}` : String(reason);
}

async function run(mode: string): Promise<void> {
  try {
    if (mode === "late") {
      const request = transport.get("/api/v1/private").catch(() => "failed");
      // The account changes while the first request is still in flight.
      await new Promise((resolve) => setTimeout(resolve, 80));
      session = 2;
      result.set(String(await request));
      return;
    }
    if (mode === "third-party") {
      await transport.downloadBytes("https://cdn.other.test/private");
      result.set("downloaded");
      return;
    }
    if (mode === "stream") {
      const res = await transport.authedFetch("GET", "/api/v1/runs/one/events", {
        accept: "text/event-stream",
      });
      result.set(`${res.status} ${await res.text()}`);
      return;
    }
    await transport.get("/api/v1/private");
    result.set("loaded");
  } catch (reason) {
    result.set(describe(reason));
  }
}

let started = false;

function Probe(props: { mode: string }) {
  if (!started) {
    started = true;
    void run(props.mode);
  }
  return (
    <View>
      <Text>{`unauthorized=${unauthorized()}`}</Text>
      <Text>{`result=${result()}`}</Text>
    </View>
  );
}

mount(() => <Probe mode={String(host.params.mode ?? "same-origin")} />);
