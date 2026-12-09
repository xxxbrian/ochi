import { lstat, readdir, rmdir, unlink } from "fs/promises";
import { logFailure } from "./log";

/** Files handed to the share sheet or the audio player are written here first. */
export const STAGING_DIRNAME = "ochi-exports";
export const STAGING_DIR = "${dataDir}/" + STAGING_DIRNAME;
const RETENTION_MS = 30 * 60 * 1000;

export async function removeStagedFile(directory: string, filename?: string): Promise<void> {
  if (filename) await unlink(`${directory}/${filename}`).catch(logFailure("Removing a staged file"));
  await rmdir(directory).catch(logFailure("Removing a staging folder"));
}

const expired = (modifiedMs: number) => modifiedMs < Date.now() - RETENTION_MS;

/** Runs `prune` over the staged entries `owns` picks; pruning never blocks the share that triggered it. */
async function pruneEntries(owns: (entry: string) => boolean, prune: (path: string) => Promise<void>): Promise<void> {
  const entries = await readdir(STAGING_DIR).catch((reason) => {
    logFailure("Listing staged files")(reason);
    return [];
  });
  for (const entry of entries) {
    if (owns(entry)) await prune(`${STAGING_DIR}/${entry}`).catch(logFailure("Pruning a staged file"));
  }
}

/** Removes expired one-file share folders matching `entryName` that no share still holds. */
export function pruneStagedFiles(entryName: RegExp, active: ReadonlySet<string>): Promise<void> {
  return pruneEntries(
    (entry) => entryName.test(entry) && !active.has(entry),
    async (directory) => {
      const info = await lstat(directory);
      if (!info.isDirectory() || !expired(info.mtimeMs)) return;
      const files = await readdir(directory);
      if (files.length <= 1) await removeStagedFile(directory, files[0]);
    },
  );
}

/** Removes expired loose files named `prefix…` that nothing still holds. */
export function pruneStagedLooseFiles(prefix: string, active: ReadonlySet<string>): Promise<void> {
  return pruneEntries(
    (entry) => entry.startsWith(prefix) && !active.has(entry),
    async (path) => {
      if (expired((await lstat(path)).mtimeMs)) await unlink(path);
    },
  );
}
