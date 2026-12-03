export type User = {
  id: string;
  username: string;
  display_name: string;
  role: "admin" | "user";
  enabled?: boolean;
};

export type UpdateBuild = {
  version: string;
  revision: string;
  built_at: string;
  schema_sha256: string;
  workspace_contract_sha256: string;
};

export type UpdateState = {
  current: UpdateBuild;
  latest?: UpdateBuild;
  supported: boolean;
  unsupported_reason?: string;
  unsupported_reason_code?: string;
  available: boolean;
  blocked_reason?: string;
  blocked_reason_code?: string;
  phase: "idle" | "checking" | "downloading" | "ready" | "restarting" | "failed";
  downloaded_bytes: number;
  total_bytes: number;
  pending?: UpdateBuild;
  backup?: UpdateBuild;
  error?: string;
  error_code?: string;
  error_params?: Record<string, string | number>;
  checked_at?: string;
};

export type UserPreferences = {
  memory_enabled: boolean;
  computer_default: boolean;
  preferred_model_id: string;
  language: import("./i18n").LanguagePreference;
};

export type SpeechCapabilities = {
  dictation: boolean;
  read_aloud: boolean;
  max_recording_seconds: number;
  max_upload_bytes: number;
  max_text_characters: number;
};

export type SpeechSettings = {
  dictation: { enabled: boolean; provider_id: string; model: string };
  read_aloud: {
    enabled: boolean;
    provider_id: string;
    model: string;
    voice: string;
    output_format: import("./speech").SpeechOutputFormat;
    max_text_characters: number;
  };
};

export type ReasoningOption = {
  type: "toggle" | "effort" | "budget_tokens";
  values?: string[];
  min?: number;
  max?: number;
};

export type Model = {
  kind?: "chat" | "embedding" | "image";
  id: string;
  name: string;
  provider_id: string;
  provider_name?: string;
  model: string;
  source?: "remote" | "custom" | "catalog";
  enabled: boolean;
  available?: boolean;
  is_default: boolean;
  sort_order?: number;
  context_window: number;
  max_output_tokens?: number;
  supports_tools: boolean;
  supports_vision: boolean;
  supports_image_generation?: boolean;
  image_config?: {
    size?: string;
    quality?: string;
    output_format?: "png" | "jpeg" | "webp";
    background?: "auto" | "opaque" | "transparent";
    supports_edit?: boolean;
  };
  modalities?: { input?: string[]; output?: string[] };
  structured_output?: boolean;
  efforts: string[];
  default_effort: string;
  reasoning_kind?:
    | "unknown"
    | "none"
    | "effort"
    | "toggle"
    | "budget"
    | "always";
  reasoning_options?: ReasoningOption[];
  reasoning_budget_min?: number;
  reasoning_budget_max?: number;
  reasoning_budget_default?: number;
  effort_parameter?: string;
  effort_mapping?: Record<string, unknown>;
  metadata_source?: string;
  metadata_updated_at?: string;
  catalog_provider_id?: string;
  catalog_model_id?: string;
  last_test?: {
    ok: boolean;
    status?: number;
    error?: string;
    error_code?: string;
    error_params?: Record<string, string | number>;
    detail?: string;
    checked_at?: string;
    effort?: string;
    parameter_accepted?: boolean;
  };
  metadata_overrides?: Record<string, boolean>;
  metadata_known?: Record<string, boolean>;
  metadata_match?: string;
  icon?: string;
  provider_icon?: string;
};

export type CatalogModel = {
  id: string;
  name: string;
  provider_id: string;
  canonical_model_id?: string;
  type?: string;
  tool_call?: boolean;
  reasoning?: boolean;
  reasoning_options?: ReasoningOption[];
  modalities?: { input?: string[]; output?: string[] };
  limit?: { context: number; output: number };
};
export type Provider = {
  id: string;
  name: string;
  base_url: string;
  protocol: string;
  enabled: boolean;
  has_api_key: boolean;
  timeout_seconds?: number;
  discover_models?: boolean;
  allow_no_key?: boolean;
  catalog_provider_id?: string;
  headers?: Record<string, string>;
  header_names?: string[];
  last_sync_at?: string;
  status?: string;
  error?: string;
  icon?: string;
  sync_error?: string;
  sync_error_code?: string;
  imported?: number;
};
export type Artifact = {
  id: string;
  name: string;
  path: string;
  mime_type: string;
  size: number;
  url: string;
  created_at: string;
  source_path?: string;
  version?: number;
  generation?: {
    prompt: string;
    revised_prompt?: string;
    model_id: string;
    model_name: string;
    size?: string;
    quality?: string;
    output_format?: string;
    width?: number;
    height?: number;
  };
};
export type Usage = {
  input_tokens?: number;
  output_tokens?: number;
  total_tokens?: number;
  cached_tokens?: number;
  cache_read_tokens?: number;
  prompt_tokens?: number;
  completion_tokens?: number;
  reasoning_tokens?: number;
};
export type Memory = {
  id: string;
  content: string;
  admission: "curated" | "durable" | "episodic";
  kind?: "fact" | "preference" | "session_summary" | "project_summary";
  project_id?: string;
  source_session_id?: string;
  source_run_id?: string;
  source_excerpt?: string;
  source?: "user" | "automatic" | "agent";
  created_at: string;
  updated_at?: string;
  has_embedding?: boolean;
};
export type Schedule = {
  id: string;
  name: string;
  prompt: string;
  recurrence?: "interval" | "once" | "daily" | "weekly";
  timezone?: string;
  time_of_day?: string;
  weekdays?: number[];
  once_at?: string;
  session_id?: string;
  project_id?: string;
  model_id?: string;
  effort?: string;
  context_mode?: "independent" | "session";
  interval_minutes: number;
  enabled: boolean;
  last_run_at?: string;
  next_run_at?: string;
  last_run_id?: string;
  last_error?: string;
  last_error_code?: string;
  last_status?: string;
  execution_count?: number;
};
export type ScheduleExecution = {
  id: string;
  schedule_id: string;
  run_id?: string;
  session_id?: string;
  status:
    | "running"
    | "queued"
    | "completed"
    | "skipped"
    | "failed"
    | "cancelled";
  error?: string;
  error_code?: string;
  output?: string;
  artifacts?: Artifact[];
  started_at?: string;
  finished_at?: string;
  snapshot?: Snapshot;
};
export type Skill = {
  id: string;
  name: string;
  description: string;
  version?: string;
  source?: string;
  ref?: string;
  subdir?: string;
  path?: string;
  enabled: boolean;
  installed_at?: string;
  updated_at?: string;
  content?: string;
  compatibility?: string;
  files: { path: string; size: number }[];
};
export type SkillDetail = Skill & { content: string };
export type MCPServer = {
  id: string;
  name: string;
  transport: "stdio" | "http";
  command?: string;
  args?: string[];
  url?: string;
  enabled: boolean;
  env?: Record<string, string>;
  headers?: Record<string, string>;
  env_keys?: string[];
  header_keys?: string[];
  tools?: unknown[];
  status?: string;
  error?: string;
  updated_at?: string;
};
export type Plugin = {
  id: string;
  name: string;
  description: string;
  enabled: boolean;
  default_enabled: boolean;
  skill_ids: string[];
  mcp_ids: string[];
  created_at: string;
  updated_at: string;
  effective_enabled?: boolean;
  locked?: boolean;
};
export type PluginConfig = Pick<
  Plugin,
  "id" | "name" | "description" | "enabled" | "default_enabled" | "skill_ids" | "mcp_ids"
>;
export type PluginComponent = {
  id: string;
  name: string;
  description: string;
  enabled: boolean;
};
export type PluginComponents = {
  skills: PluginComponent[];
  mcp: PluginComponent[];
};
export type Workspace = {
  kind: "control" | "workspace";
  user_id: string;
  container: string;
  state: string;
  running: boolean;
  image: string;
  configured_image: string;
  image_id?: string;
  configured_image_id?: string;
  update_available: boolean | null;
};
export type Project = {
  id: string;
  name: string;
  instructions?: string;
  workspace_path?: string;
  created_at: string;
  updated_at: string;
  session_count?: number;
};
export type ProjectDetail = Project & {
  sessions: Session[];
  next_cursor?: string;
};
/** Unfinished work shown on a list row. */
export type RunActivity = {
  run_status?: Extract<RunStatus, "running" | "queued" | "waiting_user" | "waiting_resource" | "cancelling">;
  waiting?: boolean;
  waiting_kind?: "approval" | "question" | "computer_permission" | "uncertain";
};
export type Bot = RunActivity & {
  id: string;
  session_id: string;
  name: string;
  description: string;
  instructions?: string;
  /** "shape:color"; empty or absent derives both from the id. */
  avatar?: string;
  archived_at?: string;
  version: number;
  /** The activity and run fields come from list and get responses, not from saves. */
  last_activity_at?: string;
  excerpt?: string;
};
/** Site-wide Bot presentation set by an administrator (`GET /api/bot-settings`). */
export type BotPolicy = {
  /** Show processing steps, tool calls and reasoning in Bot chats. Off by default. */
  process_visible: boolean;
};
export type BotMemory = { id: string; content: string; excerpt: string; created_at: string };
export type ProjectFileGrant = { project_id: string; artifact_id: string; name: string };
export type BotAccess = { plugins: string[]; files: ProjectFileGrant[] };
export type BotRoutine = {
  id: string;
  bot_id: string;
  schedule: Schedule;
  in_chat: boolean;
  version: number;
  /** Recent runs; `expired` marks a cancelled run whose wait expired unanswered. */
  results?: (Pick<Snapshot, "run_id" | "status" | "created_at"> & { expired?: boolean })[];
};
export type BotGroup = RunActivity & {
  id: string;
  name: string;
  members: string[];
  version: number;
  /** The activity and run fields come from the group list, not from saves. */
  last_activity_at?: string;
  excerpt?: string;
  excerpt_bot_name?: string;
};
export type BotGroupMessage = {
  id: string;
  bot_id?: string;
  bot_name?: string;
  run_id?: string;
  status?: RunStatus;
  body: string;
  created_at: string;
  attachments?: Artifact[];
  waiting_input?: WaitingInput;
  decisions?: RunDecision[];
  /** Process summary of the reply's run, as on direct-chat messages. */
  step_count?: number;
  has_reasoning?: boolean;
  has_process?: boolean;
};
export type BotHandoff = { source_session_id: string; source_message_ids: string[] };
export type BotDraft = BotHandoff & { botId: string; message: string; files: Artifact[] };
export type BotDraftState = {
  draft: BotDraft;
  composer: { current?: { text: string; files: Artifact[] } };
};
export type RunOrigin = {
  origin?: "human" | "handoff" | "peer" | "peer_reply" | "routine" | "group" | "legacy_schedule";
  origin_id?: string;
  /** The source's name when the run was created (a routine's name); kept after a rename or removal. */
  origin_name?: string;
  sender_id?: string;
  background?: boolean;
};
export type PendingRun = {
  run_id: string;
  session_id: string;
  status: "queued";
  message: string;
  model_id?: string;
  model_name?: string;
  effort?: string;
  attachment_ids?: string[];
  created_at: string;
};
export type ComputerState = {
  available: boolean;
  session_id?: string;
  owner_session_id?: string;
  owner_run_id?: string;
  owner_status?: RunStatus;
  owner_title?: string;
  busy?: boolean;
  control_enabled: boolean;
  view_only: boolean;
  desktop_url?: string;
};
export type ComputerPermissionAnswer = "allow_once" | "allow_session" | "deny";
export type WaitingInput = {
  id?: string;
  kind?: "question" | "computer_permission" | "approval" | "uncertain";
  question: string;
  options?: string[];
  renewed?: boolean;
  /** RFC3339; set on Bot decisions. */
  expires_at?: string;
};
/** How a settled Bot wait ended, as recorded by the server. Never inferred from run status. */
export type DecisionOutcome = "approved" | "denied" | "allowed_once" | "allowed_chat" | "continued" | "stopped" | "answered" | "expired";
/** A settled Bot wait: the request as it was shown, the answer given and its outcome. */
export type RunDecision = WaitingInput & {
  answer?: string;
  outcome: DecisionOutcome;
  /** RFC3339 */
  at: string;
};

export type SessionPage = {
  items: Session[];
  next_cursor?: string;
};

export type Session = {
  id: string;
  source?: "chat" | "schedule" | "bot";
  assistant_id?: string;
  title: string;
  title_source?: "pending" | "automatic" | "manual" | "fallback";
  excerpt?: string;
  project_name?: string;
  created_at: string;
  updated_at: string;
  pinned_at?: string | null;
  model_id?: string;
  effort?: string;
  project_id?: string;
  workspace_path?: string;
  computer_enabled: boolean;
  memory_enabled: boolean;
  run_status?: RunStatus | "queued" | "waiting_resource";
  active_run_id?: string;
  queued_count?: number;
  latest_run?: Snapshot | null;
};

export type Message = RunOrigin & {
  id: string;
  run_id?: string;
  run_status?: RunStatus;
  run_error?: string;
  run_error_code?: string;
  run_created_at?: string;
  run_updated_at?: string;
  role: "user" | "assistant" | "system";
  content: string;
  step_count?: number;
  has_reasoning?: boolean;
  has_process?: boolean;
  created_at: string;
  model_id?: string;
  model_name?: string;
  effort?: string;
  attachments?: Artifact[];
  bot_suggestion?: string;
  bot_suggestion_name?: string;
  /** Settled Bot waits of this assistant row's run, oldest first. */
  decisions?: RunDecision[];
};

export type RunStatus =
  | "running"
  | "queued"
  | "waiting_user"
  | "waiting_resource"
  | "cancelling"
  | "completed"
  | "cancelled"
  | "failed"
  | "interrupted";

export type Step = {
  id: string;
  name: string;
  status: "running" | "completed" | "failed";
  outcome?: "success" | "failure" | "needs_user" | "not_executed";
  arguments?: Record<string, unknown> | null;
  output?: string;
  screenshot?: string;
  duration_ms?: number;
};

export type Snapshot = RunOrigin & {
  run_id: string;
  session_id: string;
  status: RunStatus;
  items: RunItem[];
  error?: string;
  error_code?: string;
  seq: number;
  created_at: string;
  updated_at: string;
  model_id?: string;
  model_name?: string;
  effort?: string;
  usage?: Usage;
  waiting_input?: WaitingInput;
  computer_granted?: boolean;
  resource?: string;
  artifacts?: Artifact[];
  /** Settled Bot waits of this run, oldest first. */
  decisions?: RunDecision[];
};

export type ReasoningPart = {
  id: string;
  kind: "reasoning" | "summary";
  text: string;
  done: boolean;
};

export type ProcessEntry = {
  id: string;
  seq: number;
  kind: "reasoning" | "progress" | "tool";
  source_id: string;
  round_id: string;
  reasoning?: ReasoningPart;
  text?: string;
  pending?: boolean;
  final?: boolean;
  step?: Step;
};

export type RunItem = {
  id: string;
  seq: number;
  kind: "text" | "reasoning" | "tool";
  source_id: string;
  round_id: string;
  phase?: "pending" | "commentary" | "final";
  state: "streaming" | "completed" | "interrupted";
  text?: string;
  reasoning_kind?: "reasoning" | "summary";
  step?: Step;
};

export type RunHead = Pick<Snapshot, "run_id" | "seq" | "status" | "updated_at">;
export type BotRunHead = RunHead & RunOrigin & { waiting_input?: WaitingInput; decisions?: RunDecision[] };
export type SessionHead = {
  session: Session;
  latest_run: RunHead | null;
  history_revision: string;
  queue_revision: string;
  bot_runs?: BotRunHead[];
};

export type RunOptions = Partial<BotHandoff> & {
  model_id?: string;
  effort?: string;
  attachment_ids?: string[];
  edit_message_id?: string;
  retry_run_id?: string;
  stop_current?: boolean;
  budget_tokens?: number;
  reasoning_enabled?: boolean;
};
export type SessionPatch = {
  title?: string;
  model_id?: string;
  effort?: string;
  computer_enabled?: boolean;
  remember_computer_default?: boolean;
  pinned?: boolean;
};

export type AdminRun = Pick<
  Snapshot,
  | "run_id"
  | "session_id"
  | "status"
  | "model_name"
  | "effort"
  | "error"
  | "error_code"
  | "usage"
  | "updated_at"
> & {
  user_id: string;
  username: string;
  display_name: string;
  session_title: string;
  prompt: string;
  model_id: string;
  provider_name: string;
  duration_ms: number;
  step_count: number;
  artifact_count: number;
  created_at: string;
};

export type AdminRunFilter = {
  q?: string;
  status?: string;
  model_id?: string;
  user_id?: string;
  from?: string;
  to?: string;
  limit?: number;
  offset?: number;
};
export type AdminRunPage = {
  items: AdminRun[];
  total: number;
  limit: number;
  offset: number;
};
export type AdminRunDetail = AdminRun & {
  items: RunItem[];
  artifacts: Artifact[];
  resource?: string;
  archived: boolean;
};
export type ProviderRequestSummary = {
  id: string;
  run_id?: string;
  session_id?: string;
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
  request_id?: string;
  started_at: string;
  first_byte_at?: string;
  first_token_at?: string;
  last_data_at?: string;
  finished_at: string;
  duration_ms: number;
  ttfb_ms?: number;
  ttft_ms?: number;
  finish_reason?: string;
  response_status?: string;
  saw_done: boolean;
  saw_completed: boolean;
  saw_eof: boolean;
  usage?: Usage;
  error_class?: string;
  error?: string;
  read_error?: string;
  upstream_error_code?: string;
  upstream_error_type?: string;
  upstream_error?: string;
  request_bytes: number;
  response_bytes: number;
  captured_bytes: number;
  request_truncated: boolean;
  response_truncated: boolean;
  truncated: boolean;
  redacted: boolean;
};
export type ProviderRequestDetail = ProviderRequestSummary & {
  request_headers: Record<string, string[]>;
  request_body?: string;
  response_headers?: Record<string, string[]>;
  response_body?: string;
  stream_chunks?: { sequence: number; at_ms: number; data: string }[];
};
export type ProviderRequestPage = {
  items: ProviderRequestSummary[];
  total: number;
  limit: number;
  offset: number;
  retention_days: number;
  max_requests_per_run: number;
};
export type AdminModelUsage = {
  model_id: string;
  model_name: string;
  provider_name: string;
  runs: number;
  failed: number;
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  cached_tokens: number | null;
};
export type AdminRunStats = {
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
  models: AdminModelUsage[];
};

export type ApiError = Error & {
  status?: number;
  detail?: string;
  code?: string;
  params?: Record<string, string | number>;
};

export type AndroidClientRelease = {
  version_name: string;
  version_code: number;
  size_bytes: number;
  sha256: string;
  published_at: string;
  download_url: string;
  release_notes: string;
};

export type IOSClientRelease = { url: string };

export type ClientReleases = {
  android: AndroidClientRelease | null;
  ios: IOSClientRelease | null;
};

export type RunInstruction = {
  id: string;
  content: string;
  client_key: string;
  created_at: string;
  canonical_seq?: number;
  queued_run_id?: string;
  status: "pending" | "applied" | "queued" | "not_applied";
  run_status?: RunStatus;
};
