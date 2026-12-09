import { t } from "nsh/i18n";
import { OchiInfo } from "ochi/core";
import { transport } from "../../lib/state";

export { transport };
import { getList } from "../settings/api";

export { errorText, type Page } from "../settings/api";
export { getList };

/** Contract surface for Bots, Bot groups and routines. Mirrors `crates/ochi-protocol` (`/api/v1`). */

export const enc = encodeURIComponent;

export function isAbort(error: unknown): boolean {
  return error instanceof Error && (error.name === "AbortError" || error.message === "Aborted");
}

// ── Bots & groups ────────────────────────────────────────────────────────────

export type LiveStatus = "running" | "waiting" | null;

export interface BotDto {
  id: string;
  name: string;
  description?: string | null;
  instructions?: string | null;
  /** `"shape:color"`; empty or absent derives both from the id. */
  avatar?: string | null;
  direct_thread_id?: string | null;
  archived_at?: string | null;
  version?: number | null;
  last_message_preview?: string | null;
  live_status?: LiveStatus;
  updated_at?: string | null;
}

export interface BotGroupDto {
  id: string;
  name: string;
  members?: { id: string; avatar?: string | null }[];
  member_assistant_ids?: string[];
  version?: number | null;
  last_message_preview?: string | null;
  live_status?: LiveStatus;
  updated_at?: string | null;
}

export interface BotProfile {
  name: string;
  description: string;
  instructions: string;
  avatar: string;
}

export interface ThreadRef {
  id: string;
  kind?: string;
  assistant_id?: string | null;
  title?: string;
  member_assistant_ids?: string[];
}

export interface ProjectRef {
  id: string;
  name: string;
}

export interface ProjectFileDto {
  id: string;
  name: string;
  mime_type?: string;
  size?: number;
  version?: number;
}

export interface ProjectFileGrantDto {
  project_id: string;
  artifact_id: string;
  name: string;
  version?: number;
}

export interface BotAccessDto {
  plugins: string[];
  files: ProjectFileGrantDto[];
}

export interface PluginDto {
  id: string;
  name: string;
  description: string;
  enabled: boolean;
  default_enabled?: boolean;
  effective_enabled: boolean;
}

export interface MemoryDto {
  id: string;
  scope: "account" | "project" | "assistant";
  assistant_id?: string | null;
  content: string;
  source_excerpt?: string | null;
  created_at: string;
  updated_at?: string;
}

export interface WorkspaceStatusDto {
  available: boolean;
  control_enabled?: boolean;
  view_only?: boolean;
  owner_run_id?: string | null;
}

export function groupMemberIds(group: BotGroupDto): string[] {
  return group.member_assistant_ids ?? (group.members ?? []).map((member) => member.id);
}

/** All Bots of the account (active + archived); archived ones carry `archived_at`. */
export function listBots(signal?: AbortSignal): Promise<BotDto[]> {
  return getList<BotDto>("/api/v1/bots?include_archived=1", signal);
}

export function getBot(id: string, signal?: AbortSignal): Promise<BotDto> {
  return transport.get<BotDto>(`/api/v1/bots/${enc(id)}`, signal);
}

export function listGroups(signal?: AbortSignal): Promise<BotGroupDto[]> {
  return getList<BotGroupDto>("/api/v1/bot-groups", signal);
}

export function getGroup(id: string, signal?: AbortSignal): Promise<BotGroupDto> {
  return transport.get<BotGroupDto>(`/api/v1/bot-groups/${enc(id)}`, signal);
}

export function saveBot(
  id: string | null,
  profile: BotProfile,
  extra?: { version?: number | null; archived?: boolean },
): Promise<BotDto> {
  const body = {
    name: profile.name.trim(),
    description: profile.description.trim(),
    instructions: profile.instructions,
    avatar: profile.avatar,
    expected_version: extra?.version ?? undefined,
    archived: extra?.archived,
  };
  return id
    ? transport.patch<BotDto>(`/api/v1/bots/${enc(id)}`, body)
    : transport.post<BotDto>("/api/v1/bots", body);
}

/** Archives or restores a Bot via the canonical archive/unarchive endpoints. */
export function setBotArchived(id: string, archived: boolean): Promise<BotDto> {
  return transport.post<BotDto>(`/api/v1/bots/${enc(id)}/${archived ? "archive" : "unarchive"}`, {});
}

export function saveGroup(
  id: string | null,
  name: string,
  memberIds: readonly string[],
  expectedVersion?: number | null,
): Promise<BotGroupDto> {
  const body = { name: name.trim(), member_assistant_ids: [...memberIds], expected_version: expectedVersion ?? undefined };
  return id
    ? transport.patch<BotGroupDto>(`/api/v1/bot-groups/${enc(id)}`, body)
    : transport.post<BotGroupDto>("/api/v1/bot-groups", body);
}

export function deleteGroup(id: string): Promise<void> {
  return transport.delete(`/api/v1/bot-groups/${enc(id)}`);
}

/** The persisted direct thread that holds a Bot's main chat. */
export async function findBotThreadId(botId: string, signal?: AbortSignal): Promise<string | null> {
  const threads = await getList<ThreadRef>("/api/v1/threads?kind=bot_direct&limit=200", signal);
  return threads.find((thread) => thread.assistant_id === botId)?.id ?? null;
}

/** The persisted group thread that holds a group conversation. */
export async function findGroupThreadId(groupId: string, signal?: AbortSignal): Promise<string | null> {
  const threads = await getList<ThreadRef>("/api/v1/threads?kind=bot_group&limit=200", signal);
  return threads.find((thread) => thread.id === groupId)?.id ?? null;
}

export function getBotAccess(botId: string, signal?: AbortSignal): Promise<BotAccessDto> {
  return transport.get<BotAccessDto>(`/api/v1/bots/${enc(botId)}/access`, signal);
}

export function setBotPlugin(botId: string, pluginId: string, enabled: boolean): Promise<void> {
  return transport.requestJson<void>("PUT", `/api/v1/bots/${enc(botId)}/plugins/${enc(pluginId)}`, {
    body: { enabled },
  });
}

export function setBotProjectFile(
  botId: string,
  projectId: string,
  artifactId: string,
  enabled: boolean,
): Promise<void> {
  return transport.requestJson<void>(
    "PUT",
    `/api/v1/bots/${enc(botId)}/projects/${enc(projectId)}/files/${enc(artifactId)}`,
    { body: { enabled } },
  );
}

export function listPlugins(signal?: AbortSignal): Promise<PluginDto[]> {
  return getList<PluginDto>("/api/v1/plugins", signal);
}

export function listProjects(signal?: AbortSignal): Promise<ProjectRef[]> {
  return getList<ProjectRef>("/api/v1/projects", signal);
}

export function listProjectFiles(projectId: string, signal?: AbortSignal): Promise<ProjectFileDto[]> {
  return getList<ProjectFileDto>(`/api/v1/projects/${enc(projectId)}/files`, signal);
}

/** A Bot's private memories (`scope === "assistant"`). */
export async function listBotMemories(botId: string, signal?: AbortSignal): Promise<MemoryDto[]> {
  const all = await getList<MemoryDto>("/api/v1/memories", signal);
  return all.filter((memory) => memory.scope === "assistant" && memory.assistant_id === botId);
}

export function deleteMemory(id: string): Promise<void> {
  return transport.delete(`/api/v1/memories/${enc(id)}`);
}

export function restoreMemory(id: string): Promise<MemoryDto> {
  return transport.post<MemoryDto>(`/api/v1/memories/${enc(id)}/restore`, {});
}

export function getComputerStatus(assistantId: string, signal?: AbortSignal): Promise<WorkspaceStatusDto> {
  return transport.get<WorkspaceStatusDto>(
    `/api/v1/computer/state?assistant_id=${enc(assistantId)}`,
    signal,
  );
}

// ── Avatars ──────────────────────────────────────────────────────────────────

export interface AvatarCatalog {
  shapes: string[];
  colors: string[];
}

export function avatarCatalog(): AvatarCatalog {
  return JSON.parse(OchiInfo.botAvatarCatalog()) as AvatarCatalog;
}

/** `{ shape, color }` of a Bot, derived from its id when no avatar is stored. */
export function resolveAvatar(botId: string, avatar?: string | null): { shape: string; color: string } {
  const [shape = "orb", color = "blue"] = OchiInfo.resolveBotAvatar(botId, avatar ?? null).split(":");
  return { shape, color };
}

// ── Routines ─────────────────────────────────────────────────────────────────

export type RoutineSchedule =
  | { recurrence: "interval"; interval_minutes: number }
  | { recurrence: "once"; run_at: string }
  | { recurrence: "daily"; time_of_day: string; timezone: string }
  | { recurrence: "weekly"; time_of_day: string; weekdays: number[]; timezone: string };

export type RoutineRecurrence = RoutineSchedule["recurrence"];
export type RoutineDeliveryMode = "alongside" | "in_chat";

export interface RoutineDto {
  id: string;
  assistant_id: string;
  thread_id?: string | null;
  project_id?: string | null;
  model_id?: string | null;
  effort?: string;
  name: string;
  prompt: string;
  schedule: RoutineSchedule;
  delivery_mode: RoutineDeliveryMode;
  enabled: boolean;
  next_run_at?: string | null;
  last_run_at?: string | null;
  last_run_id?: string | null;
  execution_count?: number;
  version?: number | null;
  created_at?: string;
  updated_at?: string;
}

export interface RoutineDraft {
  assistant_id: string;
  thread_id?: string | null;
  project_id?: string | null;
  model_id?: string | null;
  effort?: string;
  name: string;
  prompt: string;
  schedule: RoutineSchedule;
  delivery_mode: RoutineDeliveryMode;
  enabled: boolean;
}

/** One execution of a routine; `origin_name` is the routine's name when the run was created. */
export interface RoutineRunDto {
  run_id: string;
  status: string;
  origin_name?: string | null;
  created_at: string;
  finished_at?: string | null;
  /** A cancelled run whose wait expired unanswered (never a person's Stop). */
  expired?: boolean;
  thread_id?: string | null;
}

export function listRoutines(signal?: AbortSignal, assistantId?: string): Promise<RoutineDto[]> {
  const path = assistantId ? `/api/v1/routines?assistant_id=${enc(assistantId)}` : "/api/v1/routines";
  return getList<RoutineDto>(path, signal);
}

export function saveRoutine(
  id: string | null,
  draft: RoutineDraft,
  version?: number | null,
): Promise<RoutineDto> {
  return id
    ? transport.patch<RoutineDto>(`/api/v1/routines/${enc(id)}`, { ...draft, expected_version: version ?? undefined })
    : transport.post<RoutineDto>("/api/v1/routines", draft);
}

export function patchRoutine(
  id: string,
  patch: Partial<Pick<RoutineDraft, "enabled">>,
  version?: number | null,
): Promise<RoutineDto> {
  return transport.patch<RoutineDto>(`/api/v1/routines/${enc(id)}`, {
    ...patch,
    expected_version: version ?? undefined,
  });
}

export function deleteRoutine(id: string): Promise<void> {
  return transport.delete(`/api/v1/routines/${enc(id)}`);
}

export interface RunWaitPrompt {
  checkpoint_id: string;
  kind: "approval" | "question" | "uncertain" | "computer_permission";
  question: string;
  options?: string[];
  renewed?: boolean;
  expires_at?: string;
}

export function waitResponseBody(card: Pick<RunWaitPrompt, "checkpoint_id" | "kind">, answer: string): Record<string, unknown> {
  if (card.kind === "computer_permission") {
    const choice =
      answer === "allow_once" || answer === t("computer.permission.allowOnce")
        ? "allow_once"
        : answer === "deny" || answer === t("computer.permission.deny")
          ? "deny"
          : "allow_thread";
    return { kind: "computer_permission", checkpoint_id: card.checkpoint_id, choice };
  }
  if (card.kind === "approval") {
    return {
      kind: "approval",
      checkpoint_id: card.checkpoint_id,
      approved: answer !== "deny" && answer !== t("bots.deny"),
    };
  }
  if (card.kind === "uncertain") {
    return { kind: "uncertain_ack", checkpoint_id: card.checkpoint_id, continue_run: answer === "continue" };
  }
  return { kind: "question", checkpoint_id: card.checkpoint_id, answer };
}

export interface RoutineRunSnapshot {
  run_id: string;
  thread_id: string;
  created_at: string;
  origin?: { origin: string; routine_id?: string };
  phase: { phase: string; outcome?: string; message?: string; prompt?: RunWaitPrompt };
  decisions?: { outcome: string }[];
  items?: { id: string; kind: string; phase?: string; text?: string }[];
  artifacts?: { id: string; name: string; mime_type: string; url: string; size: number; version?: number }[];
  updated_at?: string;
}

export function routineRunExpired(run: RoutineRunSnapshot): boolean {
  return run.phase.outcome === "cancelled" && run.decisions?.at(-1)?.outcome === "expired";
}

export function runRoutineNow(id: string): Promise<{ routine: RoutineDto; run: RoutineRunSnapshot; created: boolean }> {
  return transport.post(`/api/v1/routines/${enc(id)}/run`, {});
}

export function getRoutineRun(id: string, signal?: AbortSignal): Promise<RoutineRunSnapshot> {
  return transport.get(`/api/v1/runs/${enc(id)}`, signal);
}

export function listRoutineRuns(id: string, signal?: AbortSignal): Promise<RoutineRunDto[]> {
  return getList<RoutineRunDto>(`/api/v1/routines/${enc(id)}/runs`, signal);
}

// ── Time zones ───────────────────────────────────────────────────────────────

export function deviceTimeZone(): string {
  try {
    return new Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

/** Offset of an IANA zone from UTC in minutes at `at`, or `null` for an unknown zone. */
export function zoneOffsetMinutes(timeZone: string, at: Date = new Date()): number | null {
  try {
    const parts = new Intl.DateTimeFormat("en-US", { timeZone, timeZoneName: "longOffset" }).formatToParts(at);
    const raw = parts.find((part) => part.type === "timeZoneName")?.value ?? "GMT";
    if (raw === "GMT") return 0;
    const match = /^GMT([+-])(\d{1,2})(?::?(\d{2}))?$/.exec(raw);
    if (!match) return null;
    const minutes = Number(match[2]) * 60 + Number(match[3] ?? 0);
    return match[1] === "-" ? -minutes : minutes;
  } catch {
    return null;
  }
}

/** `YYYY-MM-DDTHH:MM` in the device's local time (the wall-clock format of the once-schedule field). */
export function toLocalInput(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

// ── UTF-16 / UTF-8 caret conversion for the mention helpers (byte offsets) ───

const encoder = new TextEncoder();

export function utf16ToByte(text: string, index: number): number {
  return encoder.encode(text.slice(0, Math.max(0, Math.min(index, text.length)))).length;
}

export function byteToUtf16(text: string, byteOffset: number): number {
  let bytes = 0;
  let index = 0;
  for (const char of text) {
    if (bytes >= byteOffset) break;
    bytes += encoder.encode(char).length;
    index += char.length;
  }
  return index;
}
