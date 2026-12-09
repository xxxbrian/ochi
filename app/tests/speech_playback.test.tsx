import { expect, test } from "nsh/test";
import {
  createSpeechPlaybackController,
  speechAudioExtension,
  stageSpeechAudioSource,
  type SpeechPlayerLike,
} from "../lib/speechPlayback";

test("speechAudioExtension maps audio MIME types and strips parameters", () => {
  expect(speechAudioExtension("audio/mpeg")).toBe("mp3");
  expect(speechAudioExtension("audio/wav; charset=binary")).toBe("wav");
  expect(speechAudioExtension("audio/x-wav")).toBe("wav");
  expect(speechAudioExtension("audio/ogg")).toBe("ogg");
  expect(speechAudioExtension("audio/mp4")).toBe("m4a");
  expect(speechAudioExtension("audio/aac")).toBe("aac");
  expect(speechAudioExtension(null)).toBe("mp3");
});

test("stageSpeechAudioSource rejects empty audio bytes", async () => {
  await expect(stageSpeechAudioSource(new Uint8Array(0), "audio/mpeg", { isWeb: false })).rejects.toThrow();
});

test("stageSpeechAudioSource stages a real local file path on native and unlinks on cleanup", async () => {
  const sample = new Uint8Array([0x49, 0x44, 0x33, 0x03, 0x00, 0x00]);
  const files = new Map<string, Uint8Array>();
  let mkdirTarget = "";
  const prepared = await stageSpeechAudioSource(sample, "audio/mpeg", {
    isWeb: false,
    tempDir: "${dataDir}/ochi-exports",
    resolvedDir: "/var/mobile/Containers/Data/Application/TEST/Documents",
    fs: {
      mkdir: async (path) => {
        mkdirTarget = String(path);
        return undefined;
      },
      writeFile: async (path, data) => {
        files.set(String(path), data as Uint8Array);
      },
      unlink: async (path) => {
        files.delete(String(path));
      },
      readdir: async () => [],
      lstat: async () => ({ mtimeMs: 0, birthtimeMs: 0 }) as never,
    },
  });
  expect(mkdirTarget).toBe("${dataDir}/ochi-exports");
  expect(prepared.src.startsWith("/var/mobile/Containers/Data/Application/TEST/Documents/ochi-exports/speech-")).toBe(true);
  expect(prepared.src.startsWith("blob:")).toBe(false);
  expect(prepared.src.endsWith(".mp3")).toBe(true);
  expect(files.size).toBe(1);

  await prepared.cleanup();
  expect(files.size).toBe(0);
});

test("createSpeechPlaybackController plays chunks sequentially and cleans up on end", async () => {
  const cleanups: number[] = [];
  const playedSrcs: string[] = [];
  const toasts: string[] = [];
  let disposed = 0;

  const controller = createSpeechPlaybackController({
    fetchCapabilities: async () => ({ read_aloud: true, max_text_characters: 2000 }),
    chunkMarkdown: () => ["First chunk", "Second chunk"],
    synthesize: async (text) => ({
      bytes: new Uint8Array([text.length, 1, 2, 3]),
      contentType: "audio/mpeg",
    }),
    stageSource: async (bytes) => {
      const id = cleanups.length + 1;
      return {
        src: `/tmp/speech-test-${id}-${bytes[0]}.mp3`,
        cleanup: async () => {
          cleanups.push(id);
        },
      };
    },
    createPlayer: (src) => {
      playedSrcs.push(src);
      let onEnd: (() => void) | undefined;
      const player: SpeechPlayerLike = {
        on(event, cb) {
          if (event === "end") onEnd = cb as () => void;
        },
        play: async () => {
          queueMicrotask(() => onEnd?.());
        },
        pause: () => {},
        dispose: () => {
          disposed += 1;
        },
      };
      return player;
    },
    getOwnerKey: () => "https://ochi.example::user-1",
    onToast: (opts) => toasts.push(opts.title),
  });

  await controller.toggle({ id: "msg-1", answer_text: "Hello" });
  expect(playedSrcs.length).toBe(2);
  expect(cleanups).toEqual([1, 2]);
  expect(disposed).toBe(2);
  expect(controller.speakingMessageId()).toBeNull();
  expect(controller.speakingLoading()).toBe(false);
  expect(toasts).toEqual([]);
});

test("createSpeechPlaybackController aborts synthesis and isolates signout/server switch", async () => {
  let owner = "https://ochi.example::user-1";
  let aborted = false;
  let cleaned = false;
  let playerCreated = false;
  const toasts: string[] = [];

  let resolveSynth: ((v: { bytes: Uint8Array; contentType: string | null }) => void) | undefined;

  const controller = createSpeechPlaybackController({
    fetchCapabilities: async () => ({ read_aloud: true, max_text_characters: 2000 }),
    chunkMarkdown: () => ["Chunk one"],
    synthesize: (_text, signal) =>
      new Promise((resolve) => {
        signal.addEventListener("abort", () => {
          aborted = true;
        });
        resolveSynth = resolve;
      }),
    stageSource: async () => ({
      src: "/tmp/should-not-play.mp3",
      cleanup: async () => {
        cleaned = true;
      },
    }),
    createPlayer: () => {
      playerCreated = true;
      return {
        on: () => {},
        play: async () => {},
        pause: () => {},
        dispose: () => {},
      };
    },
    getOwnerKey: () => owner,
    onToast: (opts) => toasts.push(opts.title),
  });

  const pending = controller.toggle({ id: "msg-2", answer_text: "Hello" });
  expect(controller.speakingMessageId()).toBe("msg-2");
  expect(controller.speakingLoading()).toBe(true);
  // Let the capability fetch settle so synthesis is the pending request.
  await new Promise((resolve) => setTimeout(resolve, 0));

  // Simulate signout / server change before synthesis resolves.
  owner = "https://other.example::";
  controller.stop();
  resolveSynth?.({ bytes: new Uint8Array([1, 2, 3]), contentType: "audio/mpeg" });
  await pending;

  expect(aborted).toBe(true);
  expect(playerCreated).toBe(false);
  expect(cleaned).toBe(false);
  expect(controller.speakingMessageId()).toBeNull();
  expect(toasts).toEqual([]);
});

test("createSpeechPlaybackController surfaces playback error toast and cleans up temp file", async () => {
  let cleaned = false;
  let disposed = false;
  const toasts: { title: string; tone?: string }[] = [];

  const controller = createSpeechPlaybackController({
    fetchCapabilities: async () => ({ read_aloud: true, max_text_characters: 2000 }),
    chunkMarkdown: () => ["Chunk one"],
    synthesize: async () => ({
      bytes: new Uint8Array([1, 2, 3]),
      contentType: "audio/mpeg",
    }),
    stageSource: async () => ({
      src: "/tmp/fail.mp3",
      cleanup: async () => {
        cleaned = true;
      },
    }),
    createPlayer: () => {
      let onError: ((err: { code: string }) => void) | undefined;
      return {
        on(event, cb) {
          if (event === "error") onError = cb as (err: { code: string }) => void;
        },
        play: async () => {
          onError?.({ code: "decode" });
        },
        pause: () => {},
        dispose: () => {
          disposed = true;
        },
      };
    },
    getOwnerKey: () => "https://ochi.example::user-1",
    onToast: (opts) => toasts.push(opts),
  });

  await controller.toggle({ id: "msg-3", answer_text: "Hello" });
  expect(disposed).toBe(true);
  expect(cleaned).toBe(true);
  expect(controller.speakingMessageId()).toBeNull();
  expect(toasts.length).toBe(1);
  expect(toasts[0]?.tone).toBe("danger");
});

test("createSpeechPlaybackController chunks real Markdown to the server limit, in order", async () => {
  const sentence = "Spoken **prose** \u{1F3A7} sentence. ";
  const reply = "## Report\n\n" + sentence.repeat(60) + "\n\n```sh\nsecret-code\n```\n";
  const spoken: string[] = [];
  let fetches = 0;
  const controller = createSpeechPlaybackController({
    fetchCapabilities: async () => {
      fetches += 1;
      return { read_aloud: true, max_text_characters: 500 };
    },
    synthesize: async (text) => {
      spoken.push(text);
      return { bytes: new Uint8Array([1]), contentType: "audio/mpeg" };
    },
    stageSource: async () => ({ src: "/tmp/chunk.mp3", cleanup: async () => {} }),
    createPlayer: () => {
      let onEnd: (() => void) | undefined;
      return {
        on(event, cb) {
          if (event === "end") onEnd = cb as () => void;
        },
        play: async () => {
          queueMicrotask(() => onEnd?.());
        },
        pause: () => {},
        dispose: () => {},
      };
    },
    getOwnerKey: () => "https://ochi.example::user-1",
  });

  await controller.toggle({ id: "msg-4", answer_text: reply });
  expect(spoken.length).toBeGreaterThan(1);
  expect(spoken.every((chunk) => Array.from(chunk).length <= 500)).toBe(true);
  const prose = "Report " + "Spoken prose \u{1F3A7} sentence. ".repeat(60);
  expect(spoken.join(" ").replace(/\s+/g, " ")).toBe(prose.trim());
  await controller.toggle({ id: "msg-4", answer_text: reply });
  expect(fetches).toBe(2);
});

for (const change of ["same-message stop", "account change"] as const) {
  test(`createSpeechPlaybackController drops a pending capability fetch on ${change}`, async () => {
    let owner = "https://ochi.example::user-1";
    let abortSignal: AbortSignal | undefined;
    let resolveFetch: ((v: { read_aloud: boolean; max_text_characters: number }) => void) | undefined;
    let synthesized = 0;
    const toasts: string[] = [];
    const controller = createSpeechPlaybackController({
      fetchCapabilities: (signal) =>
        new Promise((resolve) => {
          abortSignal = signal;
          resolveFetch = resolve;
        }),
      synthesize: async () => {
        synthesized += 1;
        return { bytes: new Uint8Array([1]), contentType: "audio/mpeg" };
      },
      getOwnerKey: () => owner,
      onToast: (opts) => toasts.push(opts.title),
    });

    const msg = { id: "msg-5", answer_text: "Hello" };
    const pending = controller.toggle(msg);
    expect(controller.speakingLoading()).toBe(true);
    if (change === "same-message stop") {
      await controller.toggle(msg);
      expect(abortSignal?.aborted).toBe(true);
    } else {
      owner = "https://ochi.example::user-2";
    }
    resolveFetch?.({ read_aloud: true, max_text_characters: 500 });
    await pending;

    expect(synthesized).toBe(0);
    expect(controller.speakingMessageId()).toBeNull();
    expect(controller.speakingLoading()).toBe(false);
    expect(toasts).toEqual([]);
  });
}

test("a replaced reply cannot clean up the current playback when its request finishes", async () => {
  const capabilities = { read_aloud: true, max_text_characters: 500 };
  let resolveFirstRequest: () => void = () => {};
  let notifyPlaybackStarted: () => void = () => {};
  let finishPlayback: () => void = () => {};
  const firstRequest = new Promise<typeof capabilities>((resolve) => {
    resolveFirstRequest = () => resolve(capabilities);
  });
  const playbackStarted = new Promise<void>((resolve) => { notifyPlaybackStarted = resolve; });
  let requests = 0;
  let disposals = 0;
  let cleanups = 0;

  const controller = createSpeechPlaybackController({
    fetchCapabilities: async () => (++requests === 1 ? firstRequest : capabilities),
    synthesize: async () => ({ bytes: new Uint8Array([1]), contentType: "audio/mpeg" }),
    stageSource: async () => ({
      src: "/tmp/replacement.mp3",
      cleanup: async () => { cleanups += 1; },
    }),
    createPlayer: () => ({
      on(event, callback) {
        if (event === "end") finishPlayback = callback as () => void;
      },
      play: async () => { notifyPlaybackStarted(); },
      pause: () => {},
      dispose: () => { disposals += 1; },
    }),
  });

  const first = controller.toggle({ id: "old-reply", answer_text: "Old reply" });
  const replacement = controller.toggle({ id: "new-reply", answer_text: "New reply" });
  await playbackStarted;
  resolveFirstRequest();
  await first;
  const beforeEnd = { disposals, cleanups, message: controller.speakingMessageId() };

  finishPlayback();
  await replacement;

  expect(beforeEnd).toEqual({ disposals: 0, cleanups: 0, message: "new-reply" });
  expect(disposals).toBe(1);
  expect(cleanups).toBe(1);
  expect(controller.speakingMessageId()).toBeNull();
});
