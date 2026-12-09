import type { ArtifactDto, ClientReleasesDto, ModelDto, UserAccountDto } from "../settings/api";
import type { Step } from "../../../shared/contracts";

export type { ClientReleasesDto, ModelDto, UserAccountDto };

// ── Providers & models ───────────────────────────────────────────────────────

export type ProviderProtocol = "open_ai" | "open_ai_responses" | "anthropic" | "gemini";

export interface ProviderDto {
  id: string;
  name: string;
  protocol: ProviderProtocol;
  base_url: string;
  enabled: boolean;
  has_api_key: boolean;
  header_names?: string[];
  timeout_seconds: number;
  discover_models: boolean;
  allow_no_key: boolean;
  last_synced_at?: string | null;
  last_test?: ProviderTestResult | null;
  catalog_provider_id: string;
}

export interface ProviderTestResult {
  ok: boolean;
  models?: string[];
  model_count?: number;
  tools?: unknown[];
  error?: string;
  detail?: string;
  error_code?: string;
  status?: number;
  checked_at?: string;
  latency_ms?: number;
}

export interface ProviderSyncResult {
  imported: number;
  unavailable: number;
  models?: ModelDto[];
}

export type ReasoningKind = "unknown" | "none" | "effort" | "toggle" | "budget" | "always";

export interface CatalogProviderSummary {
  id: string;
  name: string;
  model_count: number;
}

export interface CatalogReference {
  id?: string;
  provider_id?: string;
  name?: string;
  match?: string;
  limit?: { context?: number | null; output?: number | null } | null;
}

export interface CatalogModelSummary extends CatalogReference {
  id: string;
  provider_id: string;
}

export interface AdminModelDto extends ModelDto {
  source?: string;
  icon?: string;
  provider_icon?: string;
  structured_output: boolean;
  catalog?: CatalogReference | null;
  metadata_overrides?: Record<string, boolean> | null;
  metadata?: ModelReasoningConfig;
  image_config?: ModelImageConfig;
  last_test?: {
    ok: boolean;
    checked_at?: string;
    parameter_accepted?: boolean;
    error?: string;
    detail?: string;
    artifact?: ArtifactDto;
  } | null;
}

export interface ModelImageConfig {
  size?: string;
  quality?: string;
  output_format?: string;
  background?: string;
  supports_edit?: boolean;
}

export interface ModelReasoningConfig {
  effort_parameter?: string;
  effort_mapping?: Record<string, unknown>;
  reasoning_budget?: number;
  reasoning_budget_min?: number;
  reasoning_budget_max?: number;
}

export type CatalogSelection =
  | { mode: "auto" }
  | { mode: "selected"; catalog_provider_id: string; catalog_model_id: string };

export type CatalogCapabilities = Pick<AdminModelDto,
  "name" | "kind" | "context_window" | "max_output_tokens" | "supports_tools" | "supports_vision" |
  "supports_image_generation" | "image_config" | "structured_output" | "efforts" | "default_effort"
> & { reasoning_kind: ReasoningKind; metadata?: ModelReasoningConfig };

export type CatalogResolveResult = { matched: false } | {
  matched: true;
  reference: CatalogReference;
  capabilities: CatalogCapabilities;
};

// ── Site settings ────────────────────────────────────────────────────────────

export interface SpeechSettingsDto {
  dictation_enabled: boolean;
  dictation_provider_id?: string | null;
  dictation_model: string;
  read_aloud_enabled: boolean;
  read_aloud_provider_id?: string | null;
  read_aloud_model: string;
  read_aloud_voice: string;
  read_aloud_format: "mp3" | "wav";
  max_text_characters: number;
}

export interface AdminSettingsDto {
  system_prompt: string;
  max_tool_rounds: number;
  compaction_model_id?: string | null;
  memory_model_id?: string | null;
  embedding_model_id?: string | null;
  title_model_id?: string | null;
  image_model_id?: string | null;
  debug_mode: boolean;
  embedding_revision: number;
  speech_settings: SpeechSettingsDto;
  bot_model_id?: string | null;
  bot_effort: string;
  bot_process_visible: boolean;
  client_releases?: unknown;
}

// ── Search ───────────────────────────────────────────────────────────────────

export type SearchEngine = "exa" | "brave" | "searxng";

export interface SearchSettingsDto {
  enabled: boolean;
  provider: SearchEngine;
  base_url: string;
  has_api_key: boolean;
  max_results: number;
  timeout_seconds: number;
}

export interface SearchTestResult {
  query: string;
  count: number;
  results: { title: string; url: string; description?: string }[];
}

// ── Plugins ──────────────────────────────────────────────────────────────────

export interface AdminPluginDto {
  id: string;
  name: string;
  description: string;
  enabled: boolean;
  default_enabled: boolean;
  skill_ids: string[];
  mcp_ids: string[];
}

export interface PluginComponentDto {
  id: string;
  name: string;
  description: string;
  enabled: boolean;
}

export interface PluginComponentsDto {
  skills: PluginComponentDto[];
  mcp: PluginComponentDto[];
}

// ── Workspaces ───────────────────────────────────────────────────────────────

export interface WorkspaceDto {
  /** Workspace key for lifecycle actions; falls back to `user_id` for main workspaces. */
  id?: string;
  kind: "control" | "workspace" | "bot" | "compute";
  user_id: string;
  container: string;
  state: string;
  running: boolean;
  image: string;
  configured_image: string;
  update_available: boolean | null;
}

// ── Runs & diagnostics ───────────────────────────────────────────────────────

export interface UsageDto {
  input_tokens?: number;
  output_tokens?: number;
  total_tokens?: number;
  cached_tokens?: number;
  prompt_tokens?: number;
  completion_tokens?: number;
  reasoning_tokens?: number;
}

export type AdminRunItem = {
  id: string;
  source_id: string;
  round_id: string;
} & (
  | { kind: "text"; phase: "pending" | "commentary" | "final"; text: string }
  | { kind: "reasoning"; text: string }
  | ({ kind: "tool" } & Pick<Step, "name" | "status" | "outcome" | "arguments" | "output" | "duration_ms">)
);

export interface AdminRunDto {
  run_id: string;
  session_id?: string;
  thread_id?: string;
  status: string;
  model_name?: string;
  effort?: string;
  error?: string;
  error_code?: string;
  usage?: UsageDto;
  updated_at: string;
  created_at: string;
  user_id: string;
  username: string;
  display_name: string;
  session_title?: string;
  thread_title?: string;
  prompt: string;
  model_id: string;
  provider_name: string;
  duration_ms: number;
  step_count: number;
  artifact_count: number;
}

export interface AdminRunPageDto {
  items: AdminRunDto[];
  total: number;
  limit: number;
  offset: number;
}

export type AdminRunArtifactDto = Pick<ArtifactDto, "id" | "name"> &
  Partial<Pick<ArtifactDto, "mime_type" | "size" | "url" | "version">>;

export interface AdminRunDetailDto extends AdminRunDto {
  items: AdminRunItem[];
  resource?: string;
  artifacts?: AdminRunArtifactDto[];
  archived?: boolean;
}

export interface AdminModelUsageDto {
  model_id: string;
  model_name: string;
  provider_name: string;
  runs: number;
  failed: number;
  total_tokens: number;
  prompt_tokens: number;
  completion_tokens: number;
  cached_tokens: number | null;
}

export interface AdminRunStatsDto {
  runs: number;
  completed: number;
  failed: number;
  interrupted: number;
  cancelled: number;
  active: number;
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  cached_tokens: number | null;
  usage_reported_runs: number;
  average_duration_ms: number | null;
  from: string;
  to: string;
  models: AdminModelUsageDto[];
}

export interface ProviderRequestSummaryDto {
  id: string;
  run_id?: string;
  thread_id?: string;
  round?: string;
  attempt: number;
  purpose: string;
  provider_id?: string;
  model_id?: string;
  model: string;
  protocol: string;
  method: string;
  url: string;
  stream: boolean;
  status_code?: number;
  started_at: string;
  duration_ms: number;
  error?: string;
  truncated: boolean;
  redacted: boolean;
}

export interface ProviderRequestDetailDto extends ProviderRequestSummaryDto {
  request_id?: string;
  first_byte_at?: string;
  first_token_at?: string;
  last_data_at?: string;
  finished_at?: string;
  ttfb_ms?: number;
  ttft_ms?: number;
  finish_reason?: string;
  response_status?: string;
  saw_done: boolean;
  saw_completed: boolean;
  saw_eof: boolean;
  usage?: UsageDto;
  error_class?: string;
  read_error?: string;
  upstream_error_code?: string;
  upstream_error_type?: string;
  upstream_error?: string;
  request_bytes: number;
  response_bytes: number;
  captured_bytes: number;
  request_truncated: boolean;
  response_truncated: boolean;
  request_headers: Record<string, string[]>;
  request_body?: string;
  response_headers?: Record<string, string[]>;
  response_body?: string;
  stream_chunks?: { sequence: number; at_ms: number; data: string }[];
}

export interface ProviderRequestPageDto {
  items: ProviderRequestSummaryDto[];
  total: number;
  limit: number;
  offset: number;
  retention_days: number;
  max_requests_per_run: number;
}

// ── System ───────────────────────────────────────────────────────────────────

export interface UpdateBuildDto {
  version: string;
  revision: string;
  built_at: string;
  schema_sha256: string;
  workspace_contract_sha256: string;
}

export interface UpdateStateDto {
  current: UpdateBuildDto;
  latest?: UpdateBuildDto;
  supported: boolean;
  unsupported_reason?: string;
  available: boolean;
  blocked_reason?: string;
  phase: "idle" | "checking" | "downloading" | "ready" | "restarting" | "failed";
  downloaded_bytes: number;
  total_bytes: number;
  pending?: UpdateBuildDto;
  backup?: UpdateBuildDto;
  error?: string;
  error_code?: string;
  checked_at?: string;
}

export interface HealthDto {
  status: string;
  [extra: string]: unknown;
}
