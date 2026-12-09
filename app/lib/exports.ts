import { mkdir, writeFile } from "fs/promises";
import { host, platform } from "nsh";
import { Share } from "nsh-extra";
import { t } from "nsh/i18n";
import { OchiInfo } from "ochi/core";
import { desktopSave, saveDesktopExport } from "./DesktopExportHost";
import { pruneStagedFiles, removeStagedFile, STAGING_DIR } from "./staging";
import { sessionUser, transport } from "./state";

const activeShares = new Set<string>();

function transcriptFilename(title: string): string {
  const stem = Array.from(title
    .replace(/[\\/:*?"<>|\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]+|\$\{/g, " ")
    .replace(/^[.\s]+/, ""))
    .slice(0, 60).join("").replace(/[.\s]+$/, "") || "conversation";
  const reserved = /^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])(?:\.|$)/i.test(stem);
  return `${reserved ? "_" : ""}${stem}.md`;
}

async function shareFile(filename: string, title: string, text: string, ensureOwner: () => void): Promise<boolean> {
  await mkdir(STAGING_DIR, { recursive: true });
  await pruneStagedFiles(/^\d+-[0-9a-z-]+$/, activeShares);
  const entry = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const directory = `${STAGING_DIR}/${entry}`;
  const file = `${directory}/${filename}`;
  await mkdir(directory);
  activeShares.add(entry);
  let keepForReceiver = false;
  try {
    ensureOwner();
    await writeFile(file, text);
    ensureOwner();
    const result = await Share.show({ title, files: [file] });
    // Android resolves once the recipient is chosen, before it may have read the file.
    keepForReceiver = platform.os === "android" && result.action === "shared";
    return result.action === "shared";
  } finally {
    activeShares.delete(entry);
    if (!keepForReceiver) await removeStagedFile(directory, filename);
  }
}

/** Exports authenticated data as a named file. False means the system action was dismissed. */
async function exportTextFile(
  filename: string,
  title: string,
  loadText: (ensureOwner: () => void) => Promise<string>,
): Promise<boolean> {
  const user = sessionUser();
  const origin = transport.origin;
  const ensureOwner = () => {
    if (!user || user !== sessionUser() || origin !== transport.origin) {
      throw new Error(t("nav.sidebar.exportFailed"));
    }
  };
  const web = platform.os === "web";
  if (!web && !desktopSave && !await Share.available()) throw new Error(t("error.shareUnavailable"));
  ensureOwner();
  const text = await loadText(ensureOwner);
  ensureOwner();

  try {
    if (web) {
      await host.call("ochi.downloadExport", { filename, text });
      return true;
    }
    if (desktopSave) return await saveDesktopExport(filename, text, ensureOwner);
    return await shareFile(filename, title, text, ensureOwner);
  } catch (error) {
    const unavailable = (error as { code?: string } | null)?.code === "ERR_FEATURE_UNAVAILABLE_ON_PLATFORM";
    throw new Error(t(unavailable ? "error.shareUnavailable" : "nav.sidebar.exportFailed"));
  }
}

export function exportMemoryFile(loadJson: () => Promise<string>): Promise<boolean> {
  return exportTextFile("ochi-memories.json", t("settings.exportMemories"), loadJson);
}

export function exportTranscript(threadId: string, title: string): Promise<boolean> {
  return exportTextFile(transcriptFilename(title), title, async (ensureOwner) => {
    const path = `/api/v1/threads/${encodeURIComponent(threadId)}/messages?limit=100`;
    const pages: { id: string }[][] = [];
    let before: string | undefined;
    for (let page = 0; page < 200; page += 1) {
      ensureOwner();
      const { items } = await transport.get<{ items: { id: string }[] }>(
        before ? `${path}&before=${encodeURIComponent(before)}` : path,
      );
      if (!items.length) break;
      pages.push(items);
      if (items.length < 100) break;
      const oldest = items[0].id;
      if (!oldest || oldest === before) throw new Error(t("nav.sidebar.exportFailed"));
      before = oldest;
    }
    return OchiInfo.exportTranscriptMarkdown(
      title, JSON.stringify(pages.reverse().flat()), t("chat.export.you"), t("chat.export.assistant"),
    );
  });
}
