import * as FileSystem from 'expo-file-system/legacy';
import * as Sharing from 'expo-sharing';
import { api } from './api';
import { t } from './i18n';
import type { Message } from './types';

/** Formats visible messages into canonical Markdown matching Web's transcript export. */
export function formatTranscriptMarkdown(title: string, messages: readonly Message[]): string {
  const lines = [`# ${title}`, ''];
  for (const message of messages) {
    if (message.role !== 'user' && message.role !== 'assistant') continue;
    lines.push(`## ${message.role === 'user' ? t('export.you') : message.model_name || t('export.assistant')}`, '');
    if (message.content.trim()) lines.push(message.content.trim(), '');
    for (const file of message.attachments ?? []) lines.push(`- ${file.name}`);
    if (message.attachments?.length) lines.push('');
  }
  return lines.join('\n');
}

/** Reads the whole visible transcript (paged oldest-last) and returns Markdown. */
export async function transcriptMarkdown(sessionId: string, title: string): Promise<string> {
  const pages: Message[][] = [];
  let before: string | undefined;
  for (let guard = 0; guard < 200; guard += 1) {
    const page = await api.messages(sessionId, before);
    if (!page.length) break;
    pages.unshift(page);
    if (page.length < 100) break;
    before = page[0]!.id;
  }
  return formatTranscriptMarkdown(title, pages.flat());
}

export function safeExportFilename(title: string): string {
  return `${title.replace(/[\\/:*?"<>|]+/g, ' ').trim().slice(0, 80) || 'conversation'}.md`;
}

const EXPORT_DIR_NAME = 'ochi-exports';
const EXPORT_TTL_MS = 30 * 60 * 1000;
const EXPORT_MAX_FILES = 10;

async function pruneShareCache(exportDir: string, now: number) {
  try {
    const names = await FileSystem.readDirectoryAsync(exportDir);
    const entries = await Promise.all(
      names.map(async (name) => {
        const uri = `${exportDir}${name}`;
        const info = await FileSystem.getInfoAsync(uri).catch(() => null);
        const mtimeMs = info && info.exists && 'modificationTime' in info && typeof info.modificationTime === 'number'
          ? info.modificationTime * 1000
          : 0;
        return { uri, mtimeMs };
      }),
    );
    entries.sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (let index = 0; index < entries.length; index += 1) {
      const item = entries[index]!;
      if (index >= EXPORT_MAX_FILES - 1 || (item.mtimeMs > 0 && now - item.mtimeMs > EXPORT_TTL_MS)) {
        await FileSystem.deleteAsync(item.uri, { idempotent: true }).catch(() => undefined);
      }
    }
  } catch {
    // Directory may not exist yet or be unreadable; ignore cleanup errors.
  }
}

/**
 * Writes an export into a per-export private cache entry and retains it for a bounded TTL
 * so Android share receivers can read the URI after the chooser returns.
 */
export async function writeShareCacheFile(filename: string, content: string): Promise<string> {
  const base = FileSystem.cacheDirectory ?? FileSystem.documentDirectory;
  if (!base) throw new Error(t('sidebar.exportFailed'));
  const exportDir = `${base}${EXPORT_DIR_NAME}/`;
  await FileSystem.makeDirectoryAsync(exportDir, { intermediates: true }).catch(() => undefined);
  const now = Date.now();
  await pruneShareCache(exportDir, now);
  const unique = `${now}-${Math.random().toString(36).slice(2, 8)}-${filename.replace(/[^a-zA-Z0-9._-]+/g, '_')}`;
  const target = `${exportDir}${unique}`;
  await FileSystem.writeAsStringAsync(target, content, { encoding: FileSystem.EncodingType.UTF8 });
  return target;
}

/** Writes the conversation Markdown to a bounded private cache file and invokes the native share sheet. */
export async function exportTranscript(sessionId: string, title: string): Promise<void> {
  const markdown = await transcriptMarkdown(sessionId, title);
  const available = await Sharing.isAvailableAsync();
  if (!available) throw new Error(t('error.shareUnavailable'));
  const target = await writeShareCacheFile(safeExportFilename(title), markdown);
  try {
    await Sharing.shareAsync(target, {
      mimeType: 'text/markdown',
      dialogTitle: title,
      UTI: 'net.daringfireball.markdown',
    });
  } catch (reason) {
    void FileSystem.deleteAsync(target, { idempotent: true }).catch(() => undefined);
    throw reason;
  }
}
