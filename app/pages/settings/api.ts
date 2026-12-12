// ── Domain DTOs (mirror crates/ochi-protocol) ────────────────────────────────

// These describe the wire payloads only: `lib/transport` owns HTTP, `lib/async` the view state.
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
