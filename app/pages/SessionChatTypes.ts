import type {
  DecisionReceiptView,
  HeaderModel,
  ProcessRowView,
  WaitingCardView,
} from "../ui";

export interface ArtifactViewDto {
  id: string;
  name: string;
  mime_type: string;
  kind: string;
  type_label: string;
  size_bytes: number;
  size_label: string;
  url: string;
  opens_in_dock: boolean;
  version: number;
}

export type TranscriptBlockViewDto =
  | { kind: "prose"; key: string; text: string; streaming: boolean }
  | { kind: "process"; key: string; role: string; rows: ProcessRowView[] };

export interface RunOriginDto {
  origin: "human" | "handoff" | "peer" | "peer_reply" | "routine" | "group";
  sender_assistant_id?: string;
  origin_name?: string;
  source_thread_id?: string;
}

export interface MessageViewDto {
  key: string;
  id: string;
  run_id?: string | null;
  sender_assistant_id?: string | null;
  role: "user" | "assistant" | "system";
  origin?: RunOriginDto | null;
  answer_text: string;
  copy_text: string;
  show_process: boolean;
  needs_terminal_snapshot: boolean;
  transcript_blocks?: TranscriptBlockViewDto[];
  process_header?: HeaderModel | null;
  work_status?: { state?: string; label?: string; detail?: string } | null;
  waiting_card?: WaitingCardView | null;
  decisions?: DecisionReceiptView[];
  attachments?: ArtifactViewDto[];
  live_artifacts?: ArtifactViewDto[];
  routine_header?: string | null;
  error_message?: string | null;
  model_name?: string | null;
  effort?: string | null;
  run_duration?: string | null;
  run_status?: string | null;
  is_live: boolean;
  created_at: string;
}

export interface PendingRunDto {
  run_id: string;
  thread_id: string;
  message: string;
  attachments?: ArtifactViewDto[];
  created_at: string;
}

export interface BotRunHeadDto {
  run_id: string;
  status: string;
  waiting_prompt?: {
    checkpoint_id: string;
    kind: WaitingCardView["kind"];
    question: string;
    options?: string[];
    renewed?: boolean;
    expires_at?: string;
  } | null;
}

export interface ConversationViewModelDto {
  owner_key: string;
  thread_id?: string | null;
  thread_kind: "direct" | "bot_direct" | "bot_group";
  supports_model_picker: boolean;
  title?: string | null;
  model_id?: string | null;
  effort: string;
  computer_enabled: boolean;
  memory_enabled: boolean;
  loading: boolean;
  posting: boolean;
  loading_older: boolean;
  has_older: boolean;
  reconnecting: boolean;
  can_supplement: boolean;
  error?: string | null;
  messages: MessageViewDto[];
  pending_runs?: PendingRunDto[];
  bot_runs?: BotRunHeadDto[];
  instructions: {
    items: {
      dto: {
        id: string;
        content: string;
        canonical_seq?: number | null;
        queued_run_id?: string | null;
      };
      status: string;
    }[];
    submitting: boolean;
    retry_available: boolean;
  };
}

export interface HeadReconciliationDto {
  accepted: boolean;
  thread_changed: boolean;
  bot_runs_changed: boolean;
  fetch_messages: boolean;
  fetch_queue: boolean;
  fetch_run?: string | null;
  clear_run: boolean;
  guard: unknown;
}

export interface ModelDto {
  id: string;
  provider_id: string;
  provider_name?: string;
  name: string;
  remote_model: string;
  kind: string;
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
  reasoning_budget_default?: number;
  reasoning_budget_min?: number;
  reasoning_budget_max?: number;
  efforts?: string[];
  default_effort: string;
}

export type ComposerReasoning =
  | { kind: "budget"; value: number; min: number; max: number }
  | { kind: "toggle"; enabled: boolean };

export interface RawMessageForMeta {
  id: string;
  role: string;
  content: string;
  bot_suggestion?: string | null;
  attachments?: { id: string; name: string }[];
}

export interface ComposerAttachment {
  localId: string;
  name: string;
  mimeType: string;
  size: number;
  bytes: Uint8Array;
  status: "uploading" | "ready" | "error";
  progressPct: number;
  artifact?: ArtifactViewDto;
  error?: string;
  abort?: AbortController;
}
