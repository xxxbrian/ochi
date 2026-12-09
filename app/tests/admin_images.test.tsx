import { expect, open, test, type OpenOptions, type StubRequest } from "nsh/test";
import type { AdminModelDto } from "../pages/admin/api";

const ORIGIN = "https://ochi.test";
const ADMIN = "/api/v1/admin";
const PROVIDER = "88888888-8888-4888-8888-888888888888";
const MODEL = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1";
const SAMPLE = "/api/v1/artifacts/bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb/content";
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP438AAAAQBAYDFKhhdAAAAAElFTkSuQmCC";

test("the admin image model saves edited defaults and displays the owned sample", async () => {
  let model: AdminModelDto = {
    id: MODEL,
    provider_id: PROVIDER,
    name: "Image fixture",
    remote_model: "gpt-image-2",
    kind: "image",
    enabled: true,
    available: true,
    is_default: false,
    sort_order: 0,
    context_window: 64000,
    max_output_tokens: 0,
    supports_tools: false,
    supports_vision: true,
    supports_image_generation: true,
    structured_output: false,
    reasoning_kind: "none",
    efforts: [],
    default_effort: "",
    image_config: { size: "1024x1024", quality: "low", output_format: "png", background: "opaque", supports_edit: true },
  };
  const image = { id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", name: "image-sample.png", url: SAMPLE, mime_type: "image/png", size: 69 };
  const settings = { language: "en", memory_enabled: true, computer_default: false, dictation_mode: "auto" };
  const body = (value: unknown) => ({ body: value });
  const list = (items: unknown[] = []) => body({ items });
  const network: Exclude<NonNullable<OpenOptions["network"]>, "live"> = {
    [`GET ${ORIGIN}/api/v1/auth/me`]: body({
      user: { id: "99999999-9999-4999-8999-999999999999", username: "image-qa", display_name: "Image QA", role: "admin", enabled: true },
      preferences: settings,
      main_assistant_id: "00000000-0000-4000-8000-000000000001",
    }),
    [`GET ${ORIGIN}/api/v1/models`]: list(),
    [`GET ${ORIGIN}/api/v1/threads?kind=direct&limit=40`]: list(),
    [`GET ${ORIGIN}/api/v1/bots`]: list(),
    [`GET ${ORIGIN}/api/v1/bot-groups`]: list(),
    [`GET ${ORIGIN}/api/v1/projects`]: list(),
    [`GET ${ORIGIN}/api/v1/routines*`]: list(),
    [`GET ${ORIGIN}/api/v1/speech/capabilities`]: body({ dictation: false, read_aloud: false }),
    [`GET ${ORIGIN}${ADMIN}/providers`]: list([{
      id: PROVIDER, name: "Images provider", protocol: "open_ai", base_url: "https://fixture.invalid",
      enabled: true, has_api_key: false, allow_no_key: true, timeout_seconds: 60, discover_models: false,
    }]),
    [`GET ${ORIGIN}${ADMIN}/models`]: () => list([model]),
    [`PATCH ${ORIGIN}${ADMIN}/models/${MODEL}`]: (request: StubRequest) => {
      const patch = JSON.parse(request.body ?? "{}");
      model = { ...model, image_config: { ...model.image_config, ...patch.image_config } };
      return body(model);
    },
    [`POST ${ORIGIN}${ADMIN}/models/${MODEL}/test`]: body({ ok: true, parameter_accepted: false, artifact: image }),
    [`GET ${ORIGIN}${SAMPLE}`]: { headers: { "content-type": "image/png" }, body: Uint8Array.from(atob(PNG), (byte) => byte.charCodeAt(0)) },
  };
  const app = await open("App.tsx", {
    width: 1280,
    height: 800,
    platform: "macos",
    network,
    storage: { "ochi.serverOrigin": ORIGIN },
    host: {},
    modules: {
      websocket: { connect: () => ({}) },
      "ochi/core": { "SecureAuth.usesCookies": false, "SecureAuth.getToken": "fixture-session" },
    },
  });
  await app.waitFor("What shall we work on today?");
  await app.press("label:Account menu");
  await app.press("text:Administration");
  await app.waitFor("1/1 models");
  if (!app.shows("label:Image fixture")) await app.press("text:1/1 models");
  await app.press("label:Image fixture");
  await app.press("role:tab[Images]");
  await app.waitFor("Output format");
  await app.press("role:switch[Reference image editing]");
  await app.press("role:button[Save]");
  const sent = (method: string, path: string) => app.requests().filter((request) => request.method === method && request.url === `${ORIGIN}${path}`);
  await app.waitUntil(() => sent("PATCH", `${ADMIN}/models/${MODEL}`).length === 1);
  expect(JSON.parse(sent("PATCH", `${ADMIN}/models/${MODEL}`)[0].body ?? "{}")).toEqual({ image_config: { supports_edit: false } });

  await app.press("label:Model actions");
  await app.press("text:Test model");
  await app.waitFor(image.name);
  expect(sent("POST", `${ADMIN}/models/${MODEL}/test`)).toHaveLength(1);
  await app.waitUntil(() => sent("GET", SAMPLE).length === 1);
});
