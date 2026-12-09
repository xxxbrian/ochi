import { OchiInfo, SecureAuth } from "ochi/core";
import { t } from "nsh/i18n";
import { activeLocale, transport } from "../../lib/state";
import { OchiApiError } from "../../lib/transport";

export { transport };

// ── Shared list envelope ─────────────────────────────────────────────────────

export interface Page<T> {
  items: T[];
  next_cursor?: string | null;
}

/** The items of an `/api/v1` list endpoint, which answers with a cursor page. */
export async function getList<T>(path: string, signal?: AbortSignal): Promise<T[]> {
  return (await transport.get<Page<T>>(path, signal)).items;
}

// ── Domain DTOs (mirror crates/ochi-protocol) ────────────────────────────────

export interface ArtifactDto {
  id: string;
  name: string;
  path?: string;
  mime_type: string;
  size: number;
  url: string;
  created_at?: string;
  version?: number;
}

export interface ThreadDto {
  id: string;
  title: string;
  kind?: string;
  project_id?: string | null;
  updated_at: string;
  latest_run_status?: string | null;
  active_run_id?: string | null;
}

export interface ProjectDto {
  id: string;
  name: string;
  instructions: string;
  workspace_path: string;
  created_at: string;
  updated_at: string;
  thread_count?: number | null;
}

export interface ProjectDetailDto extends ProjectDto {
  threads?: ThreadDto[];
}

export interface BotSummaryDto {
  id: string;
  name: string;
  avatar?: string | null;
  archived_at?: string | null;
}

export interface ProjectFileGrantDto {
  project_id: string;
  artifact_id: string;
  name: string;
}

export interface BotAccessDto {
  plugins: string[];
  files: ProjectFileGrantDto[];
}

export type MemoryScope = "account" | "project" | "assistant";
export type MemoryAdmission = "curated" | "durable" | "episodic";

export interface MemoryDto {
  id: string;
  scope: MemoryScope;
  project_id?: string | null;
  assistant_id?: string | null;
  content: string;
  admission: MemoryAdmission;
  kind: string;
  source: "user" | "automatic" | "agent";
  source_thread_id?: string | null;
  source_excerpt?: string | null;
  has_embedding?: boolean;
  created_at: string;
  updated_at: string;
}

export interface MemoryJobDto {
  id?: string;
  kind: "memory_extract" | "memory_reindex";
  status: "queued" | "leased" | "completed" | "skipped" | "failed";
  updated_at?: string;
}

export interface LearnedSkillDto {
  id: string;
  name: string;
  description: string;
  verified_at?: string | null;
}

export interface ModelDto {
  id: string;
  provider_id: string;
  name: string;
  remote_model: string;
  kind: "chat" | "embedding" | "image";
  enabled: boolean;
  available: boolean;
  is_default: boolean;
  sort_order: number;
  context_window: number;
  max_output_tokens: number;
  supports_tools: boolean;
  supports_vision: boolean;
  supports_image_generation: boolean;
  reasoning_kind: string;
  efforts?: string[];
  default_effort: string;
  provider_name?: string;
}

export interface PluginDto {
  id: string;
  name: string;
  description: string;
  enabled: boolean;
  default_enabled: boolean;
  effective_enabled: boolean;
  skill_ids?: string[];
  mcp_ids?: string[];
  locked?: boolean;
}

export interface UserAccountDto {
  id: string;
  username: string;
  display_name: string;
  role: "admin" | "user";
  enabled: boolean;
  created_at?: string;
}

export interface SpeechCapabilitiesDto {
  dictation: boolean;
  read_aloud: boolean;
  max_recording_seconds: number;
  max_upload_bytes: number;
  max_text_characters: number;
}

export interface AndroidReleaseDto {
  version_name: string;
  version_code: number;
  size_bytes: number;
  sha256: string;
  published_at: string;
  download_url: string;
  release_notes: string;
}

export interface ClientReleasesDto {
  android: AndroidReleaseDto | null;
  ios: { url: string } | null;
}

export interface ComputerStateDto {
  available: boolean;
  control_enabled: boolean;
  view_only: boolean;
  owner_thread_id?: string | null;
  owner_run_id?: string | null;
  assistant_id?: string | null;
  desktop_url?: string;
}

// ── Authenticated transport helpers ──────────────────────────────────────────

/** Displays the localized API message, including any values formatted by the server. */
export function errorText(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return t("admin.operationFailedRetry");
}

export function isAbort(error: unknown): boolean {
  return error instanceof Error && (error.name === "AbortError" || error.message === "Aborted");
}

function authHeaders(accept: string, extra?: Record<string, string>): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: accept,
    "Accept-Language": activeLocale() || "en",
    ...extra,
  };
  if (!SecureAuth.usesCookies() && transport.origin) {
    const token = SecureAuth.getToken(transport.origin);
    if (token) headers.Authorization = `Bearer ${token}`;
  }
  return headers;
}

async function failure(res: Response): Promise<OchiApiError> {
  const text = await res.text();
  let code = "internal_error";
  let message = res.statusText || `HTTP ${res.status}`;
  try {
    const parsed = JSON.parse(text) as { code?: string; message?: string; error?: string };
    if (parsed.code) code = parsed.code;
    message = parsed.message ?? parsed.error ?? OchiInfo.translateError(code, activeLocale());
  } catch {
    // Non-JSON error body keeps the status text.
  }
  return new OchiApiError({ status: res.status, code, message });
}

export interface AuthedRequest {
  body?: BodyInit | null;
  headers?: Record<string, string>;
  signal?: AbortSignal;
  accept?: string;
  duplex?: "half";
}

/** Raw authenticated request for binary bodies/responses the JSON transport does not cover. */
export async function authedFetch(
  method: string,
  path: string,
  init: AuthedRequest = {},
): Promise<Response> {
  const res = await fetch(transport.url(path), {
    method,
    headers: authHeaders(init.accept ?? "application/json", init.headers),
    body: init.body ?? undefined,
    duplex: init.duplex,
    signal: init.signal,
    credentials: SecureAuth.usesCookies() ? "include" : "omit",
  });
  if (!res.ok) throw await failure(res);
  return res;
}

/** Downloads a same-origin binary (artifact content, release files) with account credentials. */
export async function fetchBytes(path: string, signal?: AbortSignal): Promise<Uint8Array> {
  const { bytes } = await transport.downloadBytes(path, signal);
  return bytes;
}

/** Builds the `GET` query string from defined values only. */
export function query(params: Record<string, string | number | boolean | null | undefined>): string {
  const parts: string[] = [];
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === "") continue;
    parts.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`);
  }
  return parts.length > 0 ? `?${parts.join("&")}` : "";
}

export const enc = encodeURIComponent;
