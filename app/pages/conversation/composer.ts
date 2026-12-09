import { Picker, Storage, signal, untracked } from "nsh";
import { t } from "nsh/i18n";
import { transport } from "../../lib/state";
import { OchiApiError } from "../../lib/transport";
import { toast } from "../../ui";
import type { ArtifactViewDto, ComposerAttachment } from "../SessionChatTypes";
import { logFailure } from "../../lib/log";

export function randomClientId(prefix: string): string {
  return `${prefix}-${crypto.randomUUID()}`;
}

// A draft that cannot be stored or read still lives in the composer, so storage failures are only logged.
const storageFailed = logFailure("Storing the draft");

/** The composer text and its debounced copy in storage, under the key of the open conversation. */
export function createDraftStore() {
  const text = signal("");
  let key = "";
  // Changes whenever the text is replaced, so a late read or send result can tell it is stale.
  let revision = 0;
  let edited = false;
  let pending: { key: string; value: string } | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const write = (target: string, value: string) =>
    (value.trim() ? Storage.setItem(target, value) : Storage.removeItem(target)).catch(storageFailed);

  const flush = () => {
    clearTimeout(timer);
    const next = pending;
    pending = null;
    if (next) void write(next.key, next.value);
  };

  const save = (value: string) => {
    if (!key) return;
    pending = { key, value };
    clearTimeout(timer);
    timer = setTimeout(flush, 250);
  };

  const update = (value: string) => {
    revision += 1;
    edited = true;
    text.set(value);
    save(value);
  };

  /** Empties the field and keeps the stored copy until the send is answered. Returns the revision. */
  const blank = () => {
    text.set("");
    return ++revision;
  };

  /** Switches to `nextKey` (`""`: nothing is stored), showing `initial` or else what is stored there. */
  const open = (nextKey: string, initial = "") => {
    flush();
    key = nextKey;
    edited = false;
    const opened = ++revision;
    text.set(initial);
    if (initial) save(initial);
    else if (nextKey) {
      void Storage.getItem(nextKey).then((stored) => {
        if (revision === opened && typeof stored === "string") text.set(stored);
      }, storageFailed);
    }
  };

  /** Drops the copy stored under `target` if it still is `value`. */
  const forget = async (target: string, value: string) => {
    try {
      if ((await Storage.getItem(target)) === value) await Storage.removeItem(target);
    } catch (error) {
      storageFailed(error);
    }
  };

  /** Moves the draft to `nextKey` when the conversation gets its permanent address. */
  const moveTo = async (nextKey: string) => {
    clearTimeout(timer);
    pending = null;
    if (key) void Storage.removeItem(key).catch(storageFailed);
    const value = untracked(text);
    if (value.trim()) await write(nextKey, value);
  };

  return {
    text,
    get key() {
      return key;
    },
    get revision() {
      return revision;
    },
    /** Whether the user changed the text since it was opened. */
    get edited() {
      return edited;
    },
    update,
    save,
    blank,
    open,
    flush,
    forget,
    moveTo,
  };
}

/**
 * The files attached to the composer and their uploads. `owner` names the conversation a file was
 * picked for; one that changes (or is empty) while the file is still being read drops it.
 */
export function createAttachments(owner: () => string, onUploadError?: (message: string) => void) {
  const items = signal<ComposerAttachment[]>([]);

  const patch = (localId: string, change: Partial<ComposerAttachment>) =>
    items.update((list) => list.map((a) => (a.localId === localId ? { ...a, ...change } : a)));

  const upload = async (localId: string) => {
    const current = untracked(items).find((a) => a.localId === localId);
    if (!current) return;
    const abort = new AbortController();
    patch(localId, { status: "uploading", progressPct: 25, error: undefined, abort });
    try {
      const artifact = await transport.uploadFile<ArtifactViewDto>(
        "/api/v1/files",
        { name: current.name, bytes: current.bytes, mimeType: current.mimeType, fieldName: "file" },
        undefined,
        abort.signal,
      );
      patch(localId, { status: "ready", progressPct: 100, artifact, abort: undefined });
    } catch (err) {
      if (abort.signal.aborted) return;
      const message =
        err instanceof OchiApiError && err.code === "payload_too_large"
          ? t("error.fileTooLarge")
          : err instanceof Error
            ? err.message
            : t("error.upload");
      patch(localId, { status: "error", progressPct: 0, error: message, abort: undefined });
      onUploadError?.(message);
    }
  };

  const add = async (file: File) => {
    const picked = owner();
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (!picked || picked !== owner()) return;
    const localId = randomClientId("att");
    items.update((list) => [
      ...list,
      {
        localId,
        name: file.name || "attachment",
        mimeType: file.type || "application/octet-stream",
        size: bytes.byteLength,
        bytes,
        status: "uploading",
        progressPct: 10,
      },
    ]);
    void upload(localId);
  };

  const pickerFailed = (error: unknown) =>
    toast({ title: error instanceof Error ? error.message : t("error.upload"), tone: "warning" });

  const pickFiles = async () => {
    try {
      for (const item of await Picker.pickFiles({ multiple: true })) {
        if (item.status === "tooLarge" || !item.file) {
          toast({ title: t("error.fileTooLarge"), description: item.name, tone: "warning" });
        } else {
          await add(item.file);
        }
      }
    } catch (error) {
      pickerFailed(error);
    }
  };

  const pickImages = async () => {
    try {
      for (const item of await Picker.pickImages({ multiple: true })) await add(item.file);
    } catch (error) {
      pickerFailed(error);
    }
  };

  const remove = (localId: string) => {
    untracked(items).find((a) => a.localId === localId)?.abort?.abort();
    items.update((list) => list.filter((a) => a.localId !== localId));
  };

  /** Aborts every upload and empties the list. */
  const clear = () => {
    for (const attachment of untracked(items)) attachment.abort?.abort();
    items.set([]);
  };

  return { items, add, upload, pickFiles, pickImages, remove, clear };
}

export type Attachments = ReturnType<typeof createAttachments>;
