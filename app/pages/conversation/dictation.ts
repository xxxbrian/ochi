import { platform, signal } from "nsh";
import { hapticLight } from "../bots/kit";
import { t } from "nsh/i18n";
import { Haptics } from "nsh/mobile";
import { Speech, type SpeechSession } from "nsh-extra";
import { AudioRecorder, OchiInfo } from "ochi/core";
import { activeLocale, preferences, speechCapabilities, transport } from "../../lib/state";
import { toast } from "../../ui";

export type DictationState = "idle" | "starting" | "recording" | "transcribing" | "failed";

// The web capture API, which the NSH type library omits; absent on native.
interface MediaStreamLike {
  getTracks(): { stop(): void }[];
}
interface BrowserRecorder {
  readonly state: "inactive" | "recording" | "paused";
  readonly mimeType: string;
  ondataavailable: ((event: { data: Blob }) => void) | null;
  onstop: (() => void) | null;
  start(): void;
  stop(): void;
}
interface WebCaptureGlobals {
  navigator?: { mediaDevices?: { getUserMedia(constraints: { audio: boolean }): Promise<MediaStreamLike> } };
  MediaRecorder?: new (stream: MediaStreamLike) => BrowserRecorder;
}

type Capture =
  | { kind: "system"; session: SpeechSession }
  | { kind: "native"; recorder: AudioRecorder }
  | { kind: "browser"; recorder: BrowserRecorder; stream: MediaStreamLike; chunks: Blob[] };

interface Recording {
  bytes: Uint8Array;
  mimeType: string;
  name: string;
}

const LIMIT_MS = 90_000;

/**
 * Voice input into the composer: the system recognizer, or a recording (native or browser) that
 * the server transcribes.
 */
export function createDictation(draft: () => string, setDraft: (value: string) => void) {
  const state = signal<DictationState>("idle");
  const elapsedMs = signal(0);
  const error = signal<string | null>(null);
  const failed = signal<Recording | null>(null);

  let capture: Capture | null = null;
  // Bumped by every start and abort; callbacks of an older run do nothing.
  let run = 0;
  let timer: ReturnType<typeof setInterval> | undefined;
  let transcription: AbortController | null = null;

  const idle = (message?: string) => {
    state.set("idle");
    if (message) toast({ title: message, tone: "warning" });
  };

  const noSpeech = () => {
    state.set("idle");
    toast({ title: t("composer.noSpeech") });
  };

  const startTimer = (elapsed: () => number, limitReached = () => false) => {
    const mine = run;
    clearInterval(timer);
    timer = setInterval(() => {
      if (mine !== run) return;
      const ms = elapsed();
      elapsedMs.set(ms);
      if (ms >= LIMIT_MS || limitReached()) void finish();
    }, 200);
  };

  const startClock = () => {
    const startedAt = Date.now();
    startTimer(() => Date.now() - startedAt);
  };

  const abort = () => {
    run += 1;
    transcription?.abort();
    transcription = null;
    clearInterval(timer);
    const active = capture;
    capture = null;
    if (active?.kind === "system") {
      active.session.abort();
      active.session.dispose();
    } else if (active?.kind === "native") {
      active.recorder.discard();
      active.recorder.dispose();
    } else if (active) {
      if (active.recorder.state !== "inactive") active.recorder.stop();
      for (const track of active.stream.getTracks()) track.stop();
    }
    elapsedMs.set(0);
    error.set(null);
    state.set("idle");
  };

  const transcribe = async (recording: Recording) => {
    const mine = run;
    state.set("transcribing");
    error.set(null);
    failed.set(recording);
    const request = new AbortController();
    transcription = request;
    try {
      const { text } = await transport.uploadFile<{ text: string }>(
        "/api/v1/speech/transcribe",
        { ...recording, fieldName: "file" },
        undefined,
        request.signal,
      );
      if (mine !== run) return;
      failed.set(null);
      state.set("idle");
      if (text.trim()) setDraft(OchiInfo.appendDictation(draft(), text.trim()));
      else toast({ title: t("composer.noSpeech"), tone: "default" });
    } catch (err) {
      if (mine !== run) return;
      error.set(err instanceof Error ? err.message : t("composer.transcriptionFailed"));
      state.set("failed");
    }
  };

  const finish = async () => {
    clearInterval(timer);
    if (state() !== "recording" && state() !== "starting") return;
    const active = capture;
    if (!active) return;
    // The recognizer reports its result through `end`.
    if (active.kind === "system") {
      active.session.stop();
      return;
    }
    capture = null;
    if (active.kind === "native") {
      let wav: Uint8Array;
      try {
        wav = active.recorder.stop();
      } catch {
        state.set("failed");
        error.set(t("speech.recordingFailed"));
        return;
      } finally {
        active.recorder.dispose();
      }
      if (wav.byteLength === 0) noSpeech();
      else await transcribe({ bytes: wav, mimeType: "audio/wav", name: "recording.wav" });
      return;
    }
    const { recorder, stream, chunks } = active;
    const mine = run;
    recorder.onstop = () => {
      for (const track of stream.getTracks()) track.stop();
      const mimeType = recorder.mimeType || "audio/webm";
      void new Blob(chunks, { type: mimeType }).arrayBuffer().then((buffer) => {
        if (mine !== run) return;
        if (buffer.byteLength === 0) noSpeech();
        else void transcribe({ bytes: new Uint8Array(buffer), mimeType, name: "recording.webm" });
      });
    };
    if (recorder.state !== "inactive") recorder.stop();
  };

  const recordInBrowser = async () => {
    const mine = run;
    const web = globalThis as WebCaptureGlobals;
    const devices = web.navigator?.mediaDevices;
    if (!devices || !web.MediaRecorder) {
      idle(t("error.microphone"));
      return;
    }
    try {
      const stream = await devices.getUserMedia({ audio: true });
      if (mine !== run) {
        for (const track of stream.getTracks()) track.stop();
        return;
      }
      const recorder = new web.MediaRecorder(stream);
      const chunks: Blob[] = [];
      recorder.ondataavailable = (event) => {
        if (event.data.size > 0) chunks.push(event.data);
      };
      recorder.start();
      capture = { kind: "browser", recorder, stream, chunks };
      state.set("recording");
      startClock();
    } catch {
      if (mine === run) idle(t("speech.microphoneDenied"));
    }
  };

  /** Records audio for server transcription. */
  const record = async () => {
    const recorder = new AudioRecorder();
    if (recorder.nativeCaptureAvailable) {
      if (!recorder.start(LIMIT_MS / 1000)) {
        const message = recorder.permissionDenied
          ? t("speech.microphoneDenied")
          : recorder.lastError || t("speech.recordingFailed");
        recorder.dispose();
        idle(message);
        return;
      }
      capture = { kind: "native", recorder };
      state.set("recording");
      startTimer(() => recorder.elapsedMs, () => recorder.limitReached);
      return;
    }
    const useBrowser = recorder.useBrowserMediaRecorder;
    recorder.dispose();
    if (useBrowser) await recordInBrowser();
    else idle(t("speech.dictationSource.unavailable"));
  };

  const recognize = async () => {
    const mine = run;
    const caps = speechCapabilities();
    const serverFallback = () =>
      (preferences().account?.dictation_mode ?? "auto") === "auto" &&
      caps.serverDictationEnabled &&
      caps.microphoneRecordingAvailable;
    const base = draft();
    let session: SpeechSession;
    try {
      session = Speech.start({ lang: activeLocale(), interim: true });
    } catch {
      if (serverFallback()) await record();
      else idle(t("speech.microphoneDenied"));
      return;
    }
    capture = { kind: "system", session };
    let started = false;
    const append = (text: string) => {
      if (text) setDraft(OchiInfo.appendDictation(base, text));
    };
    session.on("start", () => {
      if (mine !== run) return;
      started = true;
      state.set("recording");
      startClock();
    });
    session.on("result", ({ text }) => {
      if (mine === run) append(text);
    });
    session.on("end", ({ text, error: failure }) => {
      session.dispose();
      if (mine !== run) return;
      clearInterval(timer);
      capture = null;
      append(text);
      // A recognizer that never started can hand over to server transcription.
      if (!started && failure && failure !== "not-allowed" && failure !== "no-speech" && serverFallback()) {
        void record();
        return;
      }
      if (!failure || failure === "no-speech") idle();
      else idle(t(failure === "not-allowed" ? "speech.microphoneDenied" : "speech.recordingFailed"));
    });
  };

  const start = async () => {
    error.set(null);
    failed.set(null);
    const source = speechCapabilities().resolvedDictationSource;
    if (source === "unavailable") {
      toast({ title: t("speech.dictationSource.unavailable"), tone: "warning" });
      return;
    }
    hapticLight();
    run += 1;
    state.set("starting");
    elapsedMs.set(0);
    await (source === "system" ? recognize() : record());
  };

  const retry = () => {
    const recording = failed();
    if (recording) void transcribe(recording);
  };

  return {
    state,
    elapsedMs,
    error,
    canRetry: () => failed() !== null,
    start,
    finish,
    abort,
    retry,
  };
}

export type Dictation = ReturnType<typeof createDictation>;
