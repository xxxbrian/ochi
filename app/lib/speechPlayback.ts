import { lstat, mkdir, readdir, unlink, writeFile } from "fs/promises";
import { AudioPlayer, platform, signal } from "nsh";
import { t } from "nsh/i18n";
import { OchiInfo } from "ochi/core";
import type { SpeechCapabilitiesDto } from "../pages/settings/api";
import { logFailure } from "./log";
import { pruneStagedLooseFiles, STAGING_DIR, STAGING_DIRNAME } from "./staging";
import { sessionUser, serverOrigin, transport } from "./state";

const SPEECH_TEMP_PREFIX = "speech-";
const activeSpeechTempFiles = new Set<string>();
let speechFileSequence = 0;

export function speechAudioExtension(contentType: string | null | undefined): string {
  const mime = (contentType ?? "").split(";")[0].trim().toLowerCase();
  if (mime === "audio/wav" || mime === "audio/x-wav" || mime === "audio/wave") return "wav";
  if (mime === "audio/ogg" || mime === "application/ogg") return "ogg";
  if (mime === "audio/aac") return "aac";
  if (mime === "audio/mp4" || mime === "audio/m4a" || mime === "audio/x-m4a") return "m4a";
  return "mp3";
}

export interface PreparedSpeechSource {
  src: string;
  cleanup: () => Promise<void>;
}

/**
 * Stages synthesized speech bytes into a source `AudioPlayer` can open on the
 * current platform: a `blob:` URL on Web, or a canonical local file path inside
 * `${dataDir}/ochi-exports` on native platforms (NSH `AudioPlayer` rejects
 * `blob:` URLs via `Access::media_url` and `AVPlayer` cannot open them).
 */
export async function stageSpeechAudioSource(
  bytes: Uint8Array,
  contentType: string | null | undefined,
  options?: {
    isWeb?: boolean;
    tempDir?: string;
    resolvedDir?: string | null;
    fs?: {
      mkdir: typeof mkdir;
      writeFile: typeof writeFile;
      unlink: typeof unlink;
      readdir: typeof readdir;
      lstat: typeof lstat;
    };
  },
): Promise<PreparedSpeechSource> {
  if (bytes.byteLength === 0) {
    throw new Error("empty_speech_audio");
  }
  const isWeb = options?.isWeb ?? platform.os === "web";
  if (isWeb) {
    const blob = new Blob([bytes], {
      type: contentType || "audio/mpeg",
    });
    const blobUrl = URL.createObjectURL(blob);
    return {
      src: blobUrl,
      cleanup: async () => URL.revokeObjectURL(blobUrl),
    };
  }

  const fsOps = options?.fs ?? { mkdir, writeFile, unlink, readdir, lstat };
  const tempDir = options?.tempDir ?? STAGING_DIR;
  await fsOps.mkdir(tempDir, { recursive: true });
  if (!options?.fs) void pruneStagedLooseFiles(SPEECH_TEMP_PREFIX, activeSpeechTempFiles);
  const ext = speechAudioExtension(contentType);
  const filename = `${SPEECH_TEMP_PREFIX}${Date.now()}-${++speechFileSequence}-${Math.random().toString(36).slice(2, 8).padEnd(6, "0")}.${ext}`;
  const logicalPath = `${tempDir}/${filename}`;
  activeSpeechTempFiles.add(filename);
  const discard = async () => {
    activeSpeechTempFiles.delete(filename);
    await fsOps.unlink(logicalPath).catch(logFailure("Removing a speech file"));
  };
  try {
    await fsOps.writeFile(logicalPath, bytes);
    const dataDir =
      options?.resolvedDir !== undefined
        ? options.resolvedDir
        : process.dataDir;
    const playerSrc = dataDir
      ? `${dataDir.replace(/\/+$/, "")}/${STAGING_DIRNAME}/${filename}`
      : logicalPath;
    return { src: playerSrc, cleanup: discard };
  } catch (err) {
    await discard();
    throw err;
  }
}

export interface SpeechPlayerLike {
  on(event: "end", cb: () => void): unknown;
  on(event: "error", cb: (err: { code: string; message?: string }) => void): unknown;
  play(): Promise<void>;
  pause(): void;
  dispose(): void;
}

type SpeechCapabilities = Pick<SpeechCapabilitiesDto, "read_aloud" | "max_text_characters">;

export interface SpeechPlaybackDeps {
  synthesize?: (text: string, signal: AbortSignal) => Promise<{ bytes: Uint8Array; contentType: string | null }>;
  stageSource?: (bytes: Uint8Array, contentType: string | null) => Promise<PreparedSpeechSource>;
  createPlayer?: (src: string) => SpeechPlayerLike;
  fetchCapabilities?: (signal: AbortSignal) => Promise<SpeechCapabilities>;
  chunkMarkdown?: (text: string, maxChars: number) => string[];
  getOwnerKey?: () => string;
  onToast?: (opts: { title: string; tone?: "default" | "warning" | "danger" }) => void;
}

export interface SpeechPlaybackController {
  speakingMessageId: () => string | null;
  speakingLoading: () => boolean;
  toggle: (msg: { id: string; answer_text?: string | null; copy_text?: string | null }) => Promise<void>;
  stop: () => void;
}

function defaultOwnerKey(): string {
  return `${serverOrigin()}::${sessionUser()?.id ?? ""}`;
}

async function defaultSynthesize(
  text: string,
  abortSignal: AbortSignal,
): Promise<{ bytes: Uint8Array; contentType: string | null }> {
  const res = await transport.authedFetch("POST", "/api/v1/speech/synthesize", {
    headers: { "Content-Type": "application/json" },
    accept: "audio/mpeg, audio/wav, audio/*",
    body: JSON.stringify({ text, format: "mp3" }),
    signal: abortSignal,
  });
  const buf = await res.arrayBuffer();
  return {
    bytes: new Uint8Array(buf),
    contentType: res.headers.get("content-type"),
  };
}

async function defaultFetchCapabilities(abortSignal: AbortSignal): Promise<SpeechCapabilities> {
  const res = await transport.authedFetch("GET", "/api/v1/speech/capabilities", { signal: abortSignal });
  return (await res.json()) as SpeechCapabilities;
}

function defaultChunkMarkdown(text: string, maxChars: number): string[] {
  return JSON.parse(OchiInfo.chunkSpeechMarkdown(text, maxChars)) as string[];
}

/**
 * Creates an isolated read-aloud playback controller with abortable synthesis,
 * native temp-file / web blob lifecycle management, and owner-key isolation.
 */
export function createSpeechPlaybackController(
  deps: SpeechPlaybackDeps = {},
): SpeechPlaybackController {
  const speakingMessageIdSig = signal<string | null>(null);
  const speakingLoadingSig = signal(false);

  let activePlayer: SpeechPlayerLike | null = null;
  let activeSourceCleanup: (() => Promise<void>) | null = null;
  let activeAbort: AbortController | null = null;
  let runSeq = 0;

  const synthesize = deps.synthesize ?? defaultSynthesize;
  const stageSource = deps.stageSource ?? ((bytes, contentType) => stageSpeechAudioSource(bytes, contentType));
  const createPlayer = deps.createPlayer ?? ((src: string) => new AudioPlayer(src));
  const fetchCapabilities = deps.fetchCapabilities ?? defaultFetchCapabilities;
  const chunkMarkdown = deps.chunkMarkdown ?? defaultChunkMarkdown;
  const getOwnerKey = deps.getOwnerKey ?? defaultOwnerKey;
  const notify = deps.onToast ?? (() => {});

  const cleanupActiveMedia = () => {
    if (activePlayer) {
      try {
        activePlayer.pause();
        activePlayer.dispose();
      } catch (reason) {
        logFailure("Stopping speech playback")(reason);
      }
      activePlayer = null;
    }
    if (activeSourceCleanup) {
      const clean = activeSourceCleanup;
      activeSourceCleanup = null;
      void clean();
    }
  };

  const stop = () => {
    runSeq += 1;
    if (activeAbort) {
      activeAbort.abort();
      activeAbort = null;
    }
    speakingMessageIdSig.set(null);
    speakingLoadingSig.set(false);
    cleanupActiveMedia();
  };

  const toggle = async (msg: { id: string; answer_text?: string | null; copy_text?: string | null }) => {
    if (speakingMessageIdSig() === msg.id) {
      stop();
      return;
    }
    stop();

    const myRun = ++runSeq;
    const ownerKey = getOwnerKey();
    const controller = new AbortController();
    activeAbort = controller;
    speakingMessageIdSig.set(msg.id);
    speakingLoadingSig.set(true);

    const isStale = () =>
      runSeq !== myRun || controller.signal.aborted || getOwnerKey() !== ownerKey;

    try {
      // Fetched per playback: the server cap is admin-settable at any time.
      const capabilities = await fetchCapabilities(controller.signal);
      if (isStale()) return;
      if (!capabilities.read_aloud) throw new Error("speech_unavailable");
      const chunks = chunkMarkdown(msg.answer_text || msg.copy_text || "", capabilities.max_text_characters);
      if (chunks.length === 0) {
        notify({ title: t("chat.message.noSpeechText") });
        return;
      }

      for (const chunk of chunks) {
        if (isStale()) return;
        const { bytes, contentType } = await synthesize(chunk, controller.signal);
        if (isStale()) return;

        const prepared = await stageSource(bytes, contentType);
        if (isStale()) {
          void prepared.cleanup();
          return;
        }
        activeSourceCleanup = prepared.cleanup;

        await new Promise<void>((resolve, reject) => {
          const player = createPlayer(prepared.src);
          activePlayer = player;
          speakingLoadingSig.set(false);
          let settled = false;
          const finish = (err?: unknown) => {
            if (settled) return;
            settled = true;
            if (activePlayer === player) {
              activePlayer = null;
            }
            try {
              player.dispose();
            } catch (reason) {
              logFailure("Releasing the speech player")(reason);
            }
            if (err !== undefined) reject(err);
            else resolve();
          };
          player.on("end", () => finish());
          player.on("error", (err) => finish(new Error(err?.code || "playback_failed")));
          void player.play().catch((err) => finish(err));
        });

        if (isStale()) return;
        cleanupActiveMedia();
      }
    } catch {
      if (!isStale()) {
        notify({ title: t("chat.message.speechPlaybackFailed"), tone: "danger" });
      }
    } finally {
      if (activeAbort === controller) {
        activeAbort = null;
      }
      // A replacement has already cleaned up this run and now owns the active media.
      if (runSeq === myRun) stop();
    }
  };

  return {
    speakingMessageId: () => speakingMessageIdSig(),
    speakingLoading: () => speakingLoadingSig(),
    toggle,
    stop,
  };
}
