//! Native Rust LLM transport, canonical IR, reasoning accumulator, context
//! budget & compaction engine, provider tracing, and auxiliary capabilities
//! (Speech STT/TTS, Images, Embeddings, titles/memory) for Ochi.
//!
//! Depends only on `ochi-protocol` (no database/store coupling).

pub mod auxiliary;
pub mod budget;
pub mod client;
pub mod compaction;
pub mod config;
pub mod error;
pub mod images;
pub mod ir;
pub mod openai_chat;
pub mod openai_responses;
pub mod protocol;
pub mod reasoning;
pub mod speech;
pub mod trace;

pub use auxiliary::{
    DEFAULT_MEMORY_MAX_TOKENS, DEFAULT_TITLE_MAX_TOKENS, assess_memory, complete_auxiliary,
    complete_auxiliary_with_usage, embed_texts, generate_title, test_completion,
};
pub use budget::{
    ContextBudget, ContextUsageAnchor, ESTIMATED_IMAGE_TOKENS, EstimateSource,
    UNKNOWN_CONTEXT_WINDOW, context_output_reserve, effective_context_window, estimate_text_tokens,
    estimate_tool_tokens, estimate_turn_tokens, validate_context_config,
};
pub use client::LlmClient;
pub use compaction::{
    CONTINUITY_MESSAGE_LIMIT, CONTINUITY_RESOURCE_LIMIT, CONTINUITY_RESOURCE_TOKEN_BUDGET,
    CONTINUITY_TOKEN_BUDGET, CompactionOutcome, CompactionRecord, bounded_excerpt, compact_turns,
    compaction_continuity_notes, deterministic_summary_within, is_valid_tool_boundary,
    token_excerpt, user_continuity_notes,
};
pub use config::{DEFAULT_PROVIDER_TIMEOUT, ObserveDiagnostic, ProviderConfig, USER_AGENT};
pub use error::{
    ContextBudgetError, Diagnostic, MAX_MODEL_ATTEMPTS, MAX_RETRY_AFTER, ModelError,
    ModelErrorClass, classify_http_error, classify_provider_error, classify_transport_error,
    parse_retry_after, retry_delay,
};
pub use images::{
    GeneratedImage, ImageError, ImageInput, ImageOptions, MAX_GENERATED_IMAGE_BYTES,
    MAX_REFERENCE_IMAGE_BYTES, MAX_REFERENCE_IMAGES, generate_image, inspect_image_bytes,
    validate_image_model_options, validate_image_options,
};
pub use ir::{
    CanonicalRole, CanonicalTurn, ContentPart, ModelOrigin, ReasoningOpaque, ToolCallSpec,
    ToolDefinition, TurnProvenance, project_for_model,
};
pub use protocol::{
    SseLineBuffer, StreamEvent, ToolCallAssembler, TurnRequest, TurnResponse, merge_usage,
    public_text_phase,
};
pub use reasoning::{
    ChatReasoningTracker, ReasoningAccumulator, ReasoningUpdate, ResponsesReasoningTracker,
};
pub use speech::{
    MAX_SYNTHESIS_RESPONSE_BYTES, MAX_TRANSCRIPTION_RESPONSE_BYTES, SpeechError,
    detect_recording_format, is_mp3, normalize_wav, speech_format_wire, speech_media_type,
    synthesize_speech, transcribe_speech,
};
pub use trace::{
    PROVIDER_TRACE_BODY_LIMIT, PROVIDER_TRACE_CHUNK_LIMIT, ProviderStreamChunk, ProviderTrace,
    TraceContext, TraceRecorder, TraceSink,
};
