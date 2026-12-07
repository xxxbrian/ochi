//! Provider configuration, user-agent helpers, and observation outlets.

use std::collections::BTreeMap;
use std::sync::Arc;
use std::time::Duration;

use ochi_protocol::domain::{ProviderProtocol, ReasoningControlKind};
use ochi_protocol::ids::{ModelId, ProviderId};
use serde_json::Value;

use crate::error::Diagnostic;
use crate::ir::ModelOrigin;
use crate::trace::TraceSink;

/// Default HTTP request timeout when a provider has no custom timeout configured.
pub const DEFAULT_PROVIDER_TIMEOUT: Duration = Duration::from_mins(8);

/// Canonical `User-Agent` header sent on outbound provider HTTP requests.
pub const USER_AGENT: &str = "Ochi/0.1";

/// Non-blocking callback invoked when a diagnostic event occurs.
pub type ObserveDiagnostic = Arc<dyn Fn(Diagnostic) + Send + Sync>;

/// Immutable per-run provider and model configuration.
#[derive(Clone)]
pub struct ProviderConfig {
    pub base_url: String,
    pub protocol: ProviderProtocol,
    pub api_key: String,
    pub remote_model: String,
    pub model_id: Option<ModelId>,
    pub provider_id: Option<ProviderId>,
    pub headers: BTreeMap<String, String>,
    pub timeout_seconds: u32,
    pub allow_no_key: bool,
    pub effort: String,
    pub effort_parameter: String,
    pub effort_value: Option<Value>,
    pub effort_mapping: BTreeMap<String, Value>,
    pub reasoning_kind: ReasoningControlKind,
    pub reasoning_budget: u32,
    pub reasoning_budget_min: u32,
    pub reasoning_budget_max: u32,
    /// Configured model context window; `0` means unknown (falls back to 16,384).
    pub context_window: u32,
    /// Known model output token capability; `0` means unknown.
    /// Used ONLY for input-compaction headroom and auxiliary caps, never to
    /// inject an artificial output cap on ordinary chat turns.
    pub output_token_limit: u32,
    pub supports_tools: bool,
    pub supports_vision: bool,
    pub observe_diagnostic: Option<ObserveDiagnostic>,
    /// Receives a [`crate::ProviderTrace`] per HTTP attempt while debugging is on.
    pub trace_sink: Option<TraceSink>,
}

impl std::fmt::Debug for ProviderConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ProviderConfig")
            .field("base_url", &self.base_url)
            .field("protocol", &self.protocol)
            .field("has_api_key", &!self.api_key.is_empty())
            .field("remote_model", &self.remote_model)
            .field("model_id", &self.model_id)
            .field("provider_id", &self.provider_id)
            .field("timeout_seconds", &self.timeout_seconds)
            .field("allow_no_key", &self.allow_no_key)
            .field("effort", &self.effort)
            .field("reasoning_kind", &self.reasoning_kind)
            .field("context_window", &self.context_window)
            .field("output_token_limit", &self.output_token_limit)
            .finish_non_exhaustive()
    }
}

impl ProviderConfig {
    /// Returns the trimmed base URL without trailing slashes.
    pub fn normalized_base_url(&self) -> &str {
        self.base_url.trim_end_matches('/')
    }

    /// Returns the HTTP request timeout for this provider.
    pub fn timeout(&self) -> Duration {
        if self.timeout_seconds > 0 {
            Duration::from_secs(u64::from(self.timeout_seconds))
        } else {
            DEFAULT_PROVIDER_TIMEOUT
        }
    }

    /// Validates that required connection parameters are present.
    pub fn validate_credentials(&self) -> Result<(), crate::error::ModelError> {
        if self.normalized_base_url().is_empty()
            || (self.api_key.is_empty() && !self.allow_no_key)
            || self.remote_model.trim().is_empty()
        {
            return Err(crate::error::ModelError::new(
                crate::error::ModelErrorClass::Configuration,
            )
            .with_detail(
                "base_url, api_key (unless allow_no_key), and remote_model are required",
            ));
        }
        Ok(())
    }

    /// Returns the [`ModelOrigin`] stamp for opaque reasoning replay gating.
    pub fn model_origin(&self) -> ModelOrigin {
        ModelOrigin {
            provider_id: self.provider_id,
            model_id: self.model_id,
            protocol: self.protocol,
            remote_model: self.remote_model.clone(),
        }
    }

    /// Builds a low-cost / minimal-reasoning variant of this config suitable for
    /// auxiliary work (titles, compaction summaries, memory assessment).
    pub fn for_auxiliary(&self) -> Self {
        let mut cfg = self.clone();
        cfg.effort.clear();
        cfg.effort_value = None;
        cfg.reasoning_budget = 0;

        // Relays frequently accept off/low but reject native "none" spellings.
        for candidate in ["off", "low", "minimal", "none"] {
            if let Some(value) = cfg.effort_mapping.get(candidate).cloned() {
                candidate.clone_into(&mut cfg.effort);
                cfg.effort_value = Some(value);
                break;
            }
        }
        if cfg.reasoning_kind == ReasoningControlKind::Budget && cfg.reasoning_budget_min > 0 {
            cfg.reasoning_budget = cfg.reasoning_budget_min;
        }
        cfg
    }

    /// Emits a diagnostic event if a callback is configured.
    pub fn emit_diagnostic(&self, diagnostic: Diagnostic) {
        if let Some(ref cb) = self.observe_diagnostic {
            cb(diagnostic);
        }
    }

    /// Builds a configured `reqwest::Client` for this provider.
    pub fn build_http_client(&self) -> Result<reqwest::Client, crate::error::ModelError> {
        reqwest::Client::builder()
            .timeout(self.timeout())
            .user_agent(USER_AGENT)
            .build()
            .map_err(|err| {
                crate::error::ModelError::new(crate::error::ModelErrorClass::Configuration)
                    .with_source(err)
            })
    }
}
