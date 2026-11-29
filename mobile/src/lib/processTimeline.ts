import { orderedProcessEntries, projectRun, transcriptRows, toolGroupFamily as toolFamily } from "../../../shared/conversation/projection";
import { computerQueueProgress, isExecutedStep } from "../../../shared/conversation/computerQueue";
import { parseSearchOutput, website } from "../../../shared/conversation/searchSources";
import { computerQueueLabel } from "../../../shared/i18n/process";
export { toolGroupFamily as toolFamily } from "../../../shared/conversation/projection";
export { website } from "../../../shared/conversation/searchSources";
import { t } from "./i18n";
import type { ProcessEntry, Snapshot, Step } from './types';

export type ToolFamily = 'commands' | 'files' | 'browser' | 'computer' | 'integration';
export type ProcessRow =
  | { kind: 'entry'; id: string; entry: ProcessEntry }
  | { kind: 'tools'; id: string; family: ToolFamily | null; steps: Step[] };

function appendTool(rows: ProcessRow[], step: Step, id: string) {
  const family = toolFamily(step);
  const previous = rows.at(-1);
  if (family && previous?.kind === 'tools' && previous.family === family) previous.steps.push(step);
  else rows.push({ kind: 'tools', id, family, steps: [step] });
}

export function processRows(entries: ProcessEntry[]): ProcessRow[] {
  const rows: ProcessRow[] = [];
  for (const entry of orderedProcessEntries(entries)) {
    if (entry.kind === 'tool' && entry.step) appendTool(rows, entry.step, entry.id);
    else rows.push({ kind: 'entry', id: entry.id, entry });
  }
  return rows;
}

export type TimelineSegment =
  | { kind: 'text'; id: string; entry: ProcessEntry }
  | { kind: 'details'; id: string; entries: ProcessEntry[] };

export function hasPublicText(snapshot: Snapshot) { return projectRun(snapshot).hasPublicText; }
export function finalPublicEntries(snapshot: Snapshot) { return projectRun(snapshot).finalEntries; }
export function hasProcessHistory(snapshot: Snapshot) { return projectRun(snapshot).plan.hasWork; }
export function timelineSegments(entries: ProcessEntry[]): TimelineSegment[] {
  return transcriptRows(entries).map((row) => row.kind === 'public'
    ? { kind: 'text', id: row.id, entry: row.entry }
    : { kind: 'details', id: row.id, entries: row.entries });
}
export { publicReply, formatReasoningText } from '../../../shared/conversation/projection';

export function detailLabel(entries: ProcessEntry[]): string {
  let searches = 0, pages = 0, tools = 0;
  for (const entry of entries) {
    if (!entry.step || !isExecutedStep(entry.step)) continue;
    if (entry.step.name === 'web_search') searches++;
    else if (entry.step.name === 'web_fetch') pages++;
    else tools++;
  }
  const parts: string[] = [];
  if (searches) parts.push(t("process.searchCount", { count: searches }));
  if (pages) parts.push(t("process.pageCount", { count: pages }));
  if (tools) parts.push(t("process.toolCount", { count: tools }));
  if (parts.length) return parts.join(' · ');
  const lastQueue = entries.findLast((entry) => entry.step && computerQueueProgress(entry.step));
  const queue = lastQueue?.step && computerQueueProgress(lastQueue.step);
  return queue ? computerQueueLabel(queue) : t("process.reasoningHistory");
}

export function latestProgress(snapshot: Snapshot): string {
  return snapshot.items.findLast((item) => item.kind === 'text' && item.text?.trim())?.text ?? '';
}

export function processPanelLimit(availableHeight?: number): number {
  return availableHeight && Number.isFinite(availableHeight)
    ? Math.min(280, Math.max(48, Math.floor(availableHeight * 0.64)))
    : 280;
}

export function processNearBottom(offset: number, content: number, viewport: number): boolean {
  return content - Math.max(0, offset) - viewport <= 24;
}

export type SearchResult = { title: string; url: string; description?: string; publishedAt?: string };
export type SearchResults = { query: string; results: SearchResult[] };

export function searchResults(step: Step): SearchResults | null {
  const parsed = parseSearchOutput(step, 30);
  if (!parsed) return null;
  return {
    query: parsed.query,
    results: parsed.results.map((item) => ({
      title: item.title,
      url: item.url,
      description: item.description,
      publishedAt: item.published_at,
    })),
  };
}

export function stepTarget(step: Step): string {
  for (const key of ['command', 'cmd', 'path', 'url', 'query', 'name', 'reason', 'text']) {
    const value = step.arguments?.[key];
    if (typeof value === 'string' && value.trim()) return value;
  }
  return '';
}
