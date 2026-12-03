import type { BotGroupMessage, Message, RunStatus } from "./contracts";

export const HANDOFF_MARKER =
  "\n\nSelected excerpts from another conversation, provided for this request:\n";

export type HandoffExcerpt = {
  role: "user" | "assistant" | "other";
  text: string;
};

export function splitHandoff(content: string): {
  text: string;
  excerpts: HandoffExcerpt[];
} {
  const index = content.lastIndexOf(HANDOFF_MARKER);
  if (index === -1) return { text: content, excerpts: [] };
  const raw = content.slice(index + HANDOFF_MARKER.length);
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { text: content, excerpts: [] };
  }
  if (!Array.isArray(parsed) || !parsed.every((item): item is string => typeof item === "string")) {
    return { text: content, excerpts: [] };
  }
  return {
    text: content.slice(0, index),
    excerpts: parsed.map(parseExcerpt),
  };
}

function parseExcerpt(entry: string): HandoffExcerpt {
  if (entry.startsWith("user: ")) return { role: "user", text: entry.slice(6) };
  if (entry.startsWith("assistant: ")) return { role: "assistant", text: entry.slice(11) };
  if (entry.startsWith("system: ")) return { role: "other", text: entry.slice(8) };
  return { role: "other", text: entry };
}

export type PeerReply = {
  requestRunId: string;
  /** The recipient run's end; "expired" when its wait expired unanswered (the run itself was cancelled). */
  status: RunStatus | "expired" | "unknown";
  body: string;
};

const RUN_STATUSES = new Set<RunStatus | "expired">([
  "running",
  "queued",
  "waiting_user",
  "waiting_resource",
  "cancelling",
  "completed",
  "cancelled",
  "failed",
  "interrupted",
  "expired",
]);

const PEER_REPLY_PATTERN = /^Result for request ([^\s()]+) \(([^()]+)\)\.(?:\r?\n([\s\S]*))?$/;

export function parsePeerReply(content: string): PeerReply | null {
  const match = PEER_REPLY_PATTERN.exec(content);
  if (!match) return null;
  const [, requestRunId, rawStatus, body = ""] = match;
  if (requestRunId === undefined || rawStatus === undefined) return null;
  const status: PeerReply["status"] = RUN_STATUSES.has(rawStatus as RunStatus)
    ? (rawStatus as RunStatus)
    : "unknown";
  return { requestRunId, status, body };
}

export type ApprovalField = {
  key: string;
  label: string;
  value: string;
  kind: "text" | "json" | "empty";
  long: boolean;
};

export type ApprovalRequest = {
  tool: string;
  service?: string;
  action: string;
  fields: ApprovalField[];
  raw: string;
};

function splitWords(raw: string): string[] {
  return raw
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .split(/[_\-\s/]+/)
    .filter(Boolean);
}

function capitalize(word: string): string {
  return word.charAt(0).toUpperCase() + word.slice(1).toLowerCase();
}

function sentenceCase(raw: string): string {
  const parts = splitWords(raw);
  if (parts.length === 0) return raw.trim();
  return parts.map((word, index) => (index === 0 ? capitalize(word) : word.toLowerCase())).join(" ");
}

function titleCase(raw: string): string {
  const parts = splitWords(raw);
  if (parts.length === 0) return raw.trim();
  return parts.map(capitalize).join(" ");
}

export function humanizeTool(name: string): { service?: string; action: string } {
  const trimmed = name.trim();
  if (trimmed.startsWith("mcp_")) {
    const rest = trimmed.slice(4);
    const sep = rest.indexOf("_");
    if (sep > 0 && sep < rest.length - 1) {
      return {
        service: titleCase(rest.slice(0, sep)),
        action: sentenceCase(rest.slice(sep + 1)),
      };
    }
  }
  if (trimmed.startsWith("bot_") && trimmed.length > 4) {
    return { action: sentenceCase(trimmed.slice(4)) };
  }
  return { action: sentenceCase(trimmed) };
}

function isLongValue(value: string): boolean {
  return value.length > 160 || value.split(/\r?\n/).length > 3;
}

function toApprovalField(key: string, value: unknown): ApprovalField {
  const label = sentenceCase(key);
  if (value === null || value === undefined || value === "") {
    return { key, label, value: "", kind: "empty", long: false };
  }
  if (typeof value === "object") {
    const compact = JSON.stringify(value);
    return { key, label, value: compact, kind: "json", long: isLongValue(compact) };
  }
  const text = String(value);
  return { key, label, value: text, kind: "text", long: isLongValue(text) };
}

export function parseApproval(question: string): ApprovalRequest {
  const nl = question.indexOf("\n");
  const tool = (nl === -1 ? question : question.slice(0, nl)).replace(/\r$/, "").trim();
  const remainder = nl === -1 ? "" : question.slice(nl + 1).trim();
  const { service, action } = humanizeTool(tool);
  const head = service ? { tool, service, action } : { tool, action };

  if (!remainder) {
    return { ...head, fields: [], raw: "" };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(remainder);
  } catch {
    return {
      ...head,
      fields: [{ key: "", label: "", value: remainder, kind: "text", long: isLongValue(remainder) }],
      raw: remainder,
    };
  }

  const raw = JSON.stringify(parsed, null, 2);
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {
      ...head,
      fields: [{ key: "", label: "", value: remainder, kind: "text", long: isLongValue(remainder) }],
      raw,
    };
  }

  return {
    ...head,
    fields: Object.entries(parsed).map(([key, value]) => toApprovalField(key, value)),
    raw,
  };
}

/** Interface keys the approval field localization needs; every client dictionary must define them. */
export type ApprovalMessageKey =
  | "common.name"
  | "schedule.frequency"
  | "schedule.once"
  | "schedule.daily"
  | "schedule.weekly"
  | "schedule.interval"
  | "schedule.time"
  | "schedule.timezone"
  | "schedule.intervalMinutes"
  | "bot.instruction"
  | "bot.instructions"
  | "bot.description"
  | "bot.active"
  | "bot.routineMode"
  | "bot.routineAlongside"
  | "bot.routineQueued"
  | "bot.field.bot"
  | "bot.field.id"
  | "bot.field.version"
  | "bot.field.weekdays"
  | "bot.field.onceAt"
  | "bot.field.archived"
  | "bot.field.message"
  | "bot.field.attachments"
  | "bot.field.note"
  | "bot.field.quote"
  | "bot.yes"
  | "bot.no";

export type ApprovalTranslator = (key: ApprovalMessageKey) => string;

type FieldSpec = { label: ApprovalMessageKey; value?: "recurrence" | "weekdays" | "yesNo" | "delivery" };

// Arguments of Ochi's own Bot tools (server/internal/api/bot_tools.go). Anything else, including
// every MCP or connector argument, keeps its humanized key: those names belong to the service.
const BOT_ID: FieldSpec = { label: "bot.field.bot" };
const VERSION: FieldSpec = { label: "bot.field.version" };
const APPROVAL_FIELDS: Record<string, Record<string, FieldSpec>> = {
  bot_manage_routine: {
    bot_id: BOT_ID,
    id: { label: "bot.field.id" },
    version: VERSION,
    name: { label: "common.name" },
    prompt: { label: "bot.instruction" },
    recurrence: { label: "schedule.frequency", value: "recurrence" },
    timezone: { label: "schedule.timezone" },
    time_of_day: { label: "schedule.time" },
    weekdays: { label: "bot.field.weekdays", value: "weekdays" },
    once_at: { label: "bot.field.onceAt" },
    interval_minutes: { label: "schedule.intervalMinutes" },
    in_chat: { label: "bot.routineMode", value: "delivery" },
    enabled: { label: "bot.active", value: "yesNo" },
  },
  bot_manage_profile: {
    bot_id: BOT_ID,
    name: { label: "common.name" },
    description: { label: "bot.description" },
    instructions: { label: "bot.instructions" },
    archived: { label: "bot.field.archived", value: "yesNo" },
    version: VERSION,
  },
  bot_message_send: {
    bot_id: BOT_ID,
    message: { label: "bot.field.message" },
    attachment_ids: { label: "bot.field.attachments" },
  },
  bot_memory_save: {
    content: { label: "bot.field.note" },
    excerpt: { label: "bot.field.quote" },
  },
};

const RECURRENCE: Record<string, ApprovalMessageKey> = {
  once: "schedule.once",
  daily: "schedule.daily",
  weekly: "schedule.weekly",
  interval: "schedule.interval",
};

function localizedValue(spec: FieldSpec, value: unknown, translate: ApprovalTranslator, locale: string): string | null {
  switch (spec.value) {
    case "recurrence":
      return typeof value === "string" && RECURRENCE[value] ? translate(RECURRENCE[value]) : null;
    case "yesNo":
      return typeof value === "boolean" ? translate(value ? "bot.yes" : "bot.no") : null;
    case "delivery":
      return typeof value === "boolean" ? translate(value ? "bot.routineQueued" : "bot.routineAlongside") : null;
    case "weekdays": {
      // ISO weekdays, 1 = Monday … 7 = Sunday; 2024-01-01 was a Monday.
      if (!Array.isArray(value) || value.length === 0) return null;
      if (!value.every((day) => Number.isInteger(day) && day >= 1 && day <= 7)) return null;
      const format = new Intl.DateTimeFormat(locale, { weekday: "short", timeZone: "UTC" });
      return value.map((day: number) => format.format(new Date(Date.UTC(2024, 0, day)))).join(locale.startsWith("zh") ? "、" : ", ");
    }
    default:
      return null;
  }
}

/**
 * Interface-language labels for the arguments of Ochi's own Bot tools, with typed booleans,
 * frequencies and weekdays in words. Values the model wrote (names, prompts, time zones, IDs) and
 * the raw request stay exactly as sent; unknown tools and keys keep their humanized key.
 */
export function localizeApproval(request: ApprovalRequest, translate: ApprovalTranslator, locale: string): ApprovalRequest {
  const specs = APPROVAL_FIELDS[request.tool];
  if (!specs || !request.raw) return request;
  let args: Record<string, unknown>;
  try {
    args = JSON.parse(request.raw) as Record<string, unknown>;
  } catch {
    return request;
  }
  return {
    ...request,
    fields: request.fields.map((field) => {
      const spec = Object.prototype.hasOwnProperty.call(specs, field.key) ? specs[field.key] : undefined;
      if (!spec) return field;
      const value = localizedValue(spec, args[field.key], translate, locale);
      return value === null
        ? { ...field, label: translate(spec.label) }
        : { ...field, label: translate(spec.label), value, kind: "text" as const, long: false };
    }),
  };
}

export type OriginKind =
  | "human"
  | "handoff"
  | "peer"
  | "peer_reply"
  | "routine"
  | "group"
  | "legacy_schedule";

const ORIGINS = new Set<OriginKind>([
  "human",
  "handoff",
  "peer",
  "peer_reply",
  "routine",
  "group",
  "legacy_schedule",
]);

export function messageOrigin(
  message: Pick<Message, "origin" | "sender_id" | "origin_id" | "role">,
): OriginKind {
  return message.origin && ORIGINS.has(message.origin) ? message.origin : "human";
}

export type MentionQuery = {
  start: number;
  end: number;
  query: string;
};

const MAX_MENTION_QUERY_LENGTH = 40;
const BOUNDARY_BEFORE = /[\s\p{P}]$/u;
const BOUNDARY_AFTER = /^[\s\p{P}]/u;

function hasBoundaryBefore(text: string, index: number): boolean {
  return index === 0 || BOUNDARY_BEFORE.test(text.slice(Math.max(0, index - 2), index));
}

function hasBoundaryAfter(text: string, index: number): boolean {
  return index >= text.length || BOUNDARY_AFTER.test(text.slice(index, index + 2));
}

export function mentionQuery(text: string, caret: number): MentionQuery | null {
  const end = Math.min(caret, text.length);
  if (end <= 0) return null;
  const at = text.lastIndexOf("@", end - 1);
  if (at === -1 || !hasBoundaryBefore(text, at)) return null;
  const query = text.slice(at + 1, end);
  if (
    query.length > MAX_MENTION_QUERY_LENGTH ||
    query.startsWith(" ") ||
    query.includes("  ") ||
    /[^\S ]/.test(query)
  ) {
    return null;
  }
  return { start: at, end, query };
}

export type MentionCandidate = {
  id: string;
  name: string;
  description?: string;
};

export const EVERYONE_ID = "everyone";

export function filterMentions(
  candidates: readonly MentionCandidate[],
  query: string,
  everyoneLabel: string,
): MentionCandidate[] {
  const needle = query.toLowerCase();
  const result: MentionCandidate[] = [];
  const existingEveryone = candidates.find((candidate) => candidate.id === EVERYONE_ID);
  const everyone = existingEveryone ?? (everyoneLabel ? { id: EVERYONE_ID, name: everyoneLabel } : null);
  if (everyone && everyone.name.toLowerCase().includes(needle)) {
    result.push(everyone);
  }

  const prefix: MentionCandidate[] = [];
  const contains: MentionCandidate[] = [];
  for (const candidate of candidates) {
    if (candidate.id === EVERYONE_ID) continue;
    const lower = candidate.name.toLowerCase();
    if (lower.startsWith(needle)) {
      prefix.push(candidate);
    } else if (lower.includes(needle)) {
      contains.push(candidate);
    }
  }
  return result.concat(prefix, contains);
}

export function applyMention(
  text: string,
  q: MentionQuery,
  name: string,
): { text: string; caret: number } {
  const before = text.slice(0, q.start);
  const after = text.slice(q.end).replace(/^ +/, "");
  const inserted = `@${name} `;
  return {
    text: `${before}${inserted}${after}`,
    caret: before.length + inserted.length,
  };
}

export type MentionSpan = {
  text: string;
  mention?: string;
};

const EVERYONE_ALIASES = ["everyone", "all", "所有人"] as const;

export function mentionSpans(text: string, names: readonly string[]): MentionSpan[] {
  if (!text) return [];
  const seen = new Set<string>();
  const targets: { name: string; lower: string }[] = [];
  const addTarget = (name: string) => {
    if (!name.trim()) return;
    const lower = name.toLowerCase();
    if (seen.has(lower)) return;
    seen.add(lower);
    targets.push({ name, lower });
  };
  for (const name of names) addTarget(name);
  for (const alias of EVERYONE_ALIASES) addTarget(alias);
  targets.sort((a, b) => b.name.length - a.name.length);

  const spans: MentionSpan[] = [];
  let plainStart = 0;
  let pos = 0;

  while (pos < text.length) {
    const at = text.indexOf("@", pos);
    if (at === -1) break;
    if (!hasBoundaryBefore(text, at)) {
      pos = at + 1;
      continue;
    }
    let matched: { name: string; end: number } | null = null;
    for (const target of targets) {
      const end = at + 1 + target.name.length;
      if (end > text.length) continue;
      if (
        text.slice(at + 1, end).toLowerCase() === target.lower &&
        hasBoundaryAfter(text, end)
      ) {
        matched = { name: target.name, end };
        break;
      }
    }
    if (!matched) {
      pos = at + 1;
      continue;
    }
    if (at > plainStart) {
      spans.push({ text: text.slice(plainStart, at) });
    }
    spans.push({ text: text.slice(at, matched.end), mention: matched.name });
    plainStart = matched.end;
    pos = matched.end;
  }

  if (plainStart < text.length) {
    spans.push({ text: text.slice(plainStart) });
  }
  return spans;
}

export function needsDateSeparator(
  previous: string | undefined,
  next: string,
  gapMinutes = 15,
): boolean {
  const nextTime = Date.parse(next);
  if (!Number.isFinite(nextTime)) return false;
  if (!previous) return true;
  const prevTime = Date.parse(previous);
  if (!Number.isFinite(prevTime)) return true;
  const prevDate = new Date(prevTime);
  const nextDate = new Date(nextTime);
  if (
    prevDate.getFullYear() !== nextDate.getFullYear() ||
    prevDate.getMonth() !== nextDate.getMonth() ||
    prevDate.getDate() !== nextDate.getDate()
  ) {
    return true;
  }
  return Math.abs(nextTime - prevTime) >= gapMinutes * 60_000;
}

/**
 * Group entries in reading order. A reply that is still running carries its run's start time,
 * which equals the user's input when both were written in one transaction, and the server breaks
 * that tie by id: at the same instant the user's input comes first, otherwise server order holds.
 */
export function chronologicalGroupEntries<T extends Pick<BotGroupMessage, "bot_id" | "created_at">>(entries: readonly T[]): T[] {
  const at = (entry: T) => Date.parse(entry.created_at);
  return entries.map((entry, index) => ({ entry, index }))
    .sort((a, b) => at(a.entry) - at(b.entry) || Number(Boolean(a.entry.bot_id)) - Number(Boolean(b.entry.bot_id)) || a.index - b.index)
    .map(({ entry }) => entry);
}
