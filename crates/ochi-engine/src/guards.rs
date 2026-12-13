//! Loop detection, shared execution budgets, and TaskState continuity.

use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};

use chrono::{DateTime, Utc};
use ochi_protocol::domain::ToolStepStatus;
use ochi_protocol::i18n::ErrorCode;
use ochi_protocol::ids::RunId;
use ochi_protocol::tools::ToolExecutionPolicy;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};

use crate::error::{EngineError, EngineResult};

// ── Shared Execution Budget ───────────────────────────────────────────────────

/// Model-round budget shared by a run and its isolated `research` children.
#[derive(Debug, Clone)]
pub struct ExecutionBudget {
    remaining: Arc<AtomicUsize>,
}

impl ExecutionBudget {
    /// Creates a budget allowing at least 1 model round.
    pub fn new(rounds: usize) -> Self {
        Self {
            remaining: Arc::new(AtomicUsize::new(rounds.max(1))),
        }
    }

    /// Consumes one model round.
    pub fn acquire_round(&self) -> EngineResult<()> {
        self.remaining
            .try_update(Ordering::Relaxed, Ordering::Relaxed, |rounds| {
                rounds.checked_sub(1)
            })
            .map(drop)
            .map_err(|_| {
                EngineError::domain(ErrorCode::RunTimeout, "shared model-round budget exhausted")
            })
    }

    pub fn acquire_research_round(&self) -> bool {
        self.remaining
            .try_update(Ordering::Relaxed, Ordering::Relaxed, |rounds| {
                (rounds > 1).then(|| rounds - 1)
            })
            .is_ok()
    }

    /// Returns the rounds left.
    pub fn remaining(&self) -> usize {
        self.remaining.load(Ordering::Relaxed)
    }
}

// ── Loop Detector ─────────────────────────────────────────────────────────────

/// Reason why [`LoopDetector`] intervened to break a non-progressing tool loop.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LoopStopReason {
    /// 3+ identical failed invocations in the recent window.
    RepeatedFailure,
    /// 6+ identical read-only invocations with identical output in the recent window.
    NoProgress,
    /// 8-element alternating A-B-A-B-A-B-A-B cycle with no state-mutating progress.
    NoProgressCycle,
}

impl LoopStopReason {
    /// Canonical machine-readable wire label.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::RepeatedFailure => "repeated_failure",
            Self::NoProgress => "no_progress",
            Self::NoProgressCycle => "no_progress_cycle",
        }
    }
}

#[derive(Debug, Clone)]
struct LoopObservation {
    fingerprint: String,
    failed: bool,
}

/// Sliding-window loop detector matching Ochi's exact progress invariants:
/// - Successful side-effecting calls reset the window (real state progress).
/// - Volatile `exec` timing/log-path fields (`duration_ms`, `stdout_path`, `stderr_path`)
///   are normalized out of the fingerprint while real stdout/stderr/exit status remain.
/// - Detects repeated failures (>= 3), read-only stalls (>= 6), and 2-step cycles (8).
#[derive(Debug, Default)]
pub struct LoopDetector {
    recent: Vec<LoopObservation>,
}

impl LoopDetector {
    const WINDOW: usize = 12;

    /// Creates an empty detector.
    pub fn new() -> Self {
        Self::default()
    }

    /// Observes one completed tool invocation and returns `Some(reason)` if the
    /// loop must stop.
    pub fn observe(
        &mut self,
        tool_name: &str,
        arguments: &str,
        output: &str,
        status: ToolStepStatus,
        policy: Option<&ToolExecutionPolicy>,
    ) -> Option<LoopStopReason> {
        let failed = status == ToolStepStatus::Failed;
        let read_only = policy.is_some_and(|p| p.read_only && !p.external_send && !p.irreversible);
        if !failed && !read_only {
            // A successful side-effecting call is possible real progress even if
            // its visible output matches a preceding call.
            self.recent.clear();
            return None;
        }

        let fp = tool_fingerprint(tool_name, arguments, output);
        self.recent.push(LoopObservation {
            fingerprint: fp.clone(),
            failed,
        });
        if self.recent.len() > Self::WINDOW {
            let excess = self.recent.len() - Self::WINDOW;
            self.recent.drain(0..excess);
        }

        let repeats = self
            .recent
            .iter()
            .filter(|obs| obs.fingerprint == fp && obs.failed == failed)
            .count();

        if failed && repeats >= 3 {
            return Some(LoopStopReason::RepeatedFailure);
        }
        if read_only && repeats >= 6 {
            return Some(LoopStopReason::NoProgress);
        }
        if self.recent.len() >= 8 {
            let tail = &self.recent[self.recent.len() - 8..];
            let is_cycle = (2..tail.len()).all(|i| tail[i].fingerprint == tail[i % 2].fingerprint);
            if is_cycle {
                return Some(LoopStopReason::NoProgressCycle);
            }
        }
        None
    }
}

/// Computes a deterministic SHA-256 fingerprint for a tool call and its output,
/// canonicalizing JSON arguments and stripping volatile `exec` bridge metadata.
pub fn tool_fingerprint(name: &str, raw_arguments: &str, raw_output: &str) -> String {
    let canonical_args = serde_json::from_str::<Value>(raw_arguments)
        .ok()
        .map(canonicalize_json)
        .and_then(|v| serde_json::to_string(&v).ok())
        .unwrap_or_else(|| raw_arguments.to_owned());

    let normalized_output = if name == "exec" {
        normalize_exec_output(raw_output)
    } else {
        raw_output.to_owned()
    };

    let mut hasher = Sha256::new();
    hasher.update(name.as_bytes());
    hasher.update(b"\n");
    hasher.update(canonical_args.as_bytes());
    hasher.update(b"\n");
    hasher.update(normalized_output.as_bytes());
    hex::encode(hasher.finalize())
}

fn normalize_exec_output(raw_output: &str) -> String {
    let Ok(Value::Object(mut obj)) = serde_json::from_str::<Value>(raw_output) else {
        return raw_output.to_owned();
    };
    let mut volatile_paths = Vec::new();
    for key in ["stdout_path", "stderr_path"] {
        if let Some(Value::String(path)) = obj.remove(key)
            && !path.is_empty()
        {
            volatile_paths.push(path);
        }
    }
    obj.remove("duration_ms");
    for key in ["stdout", "stderr"] {
        if let Some(Value::String(text)) = obj.get_mut(key) {
            for path in &volatile_paths {
                *text = text.replace(path.as_str(), "[execution-log]");
            }
        }
    }
    let canonical = canonicalize_json(Value::Object(obj));
    serde_json::to_string(&canonical).unwrap_or_else(|_| raw_output.to_owned())
}

fn canonicalize_json(value: Value) -> Value {
    match value {
        Value::Object(map) => {
            let mut entries: Vec<(String, Value)> = map
                .into_iter()
                .map(|(k, v)| (k, canonicalize_json(v)))
                .collect();
            entries.sort_by(|a, b| a.0.cmp(&b.0));
            let mut out = Map::with_capacity(entries.len());
            for (k, v) in entries {
                out.insert(k, v);
            }
            Value::Object(out)
        }
        Value::Array(items) => Value::Array(items.into_iter().map(canonicalize_json).collect()),
        other => other,
    }
}

// ── Active TaskState & Execution Evidence Verification ────────────────────────

/// One attributed task constraint citing an exact accepted user excerpt and run.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TaskConstraint {
    pub rule: String,
    pub source_excerpt: String,
    pub source_run_id: RunId,
}

/// Active complex-task state persisted in `threads.task_state`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TaskState {
    pub objective: String,
    #[serde(default)]
    pub constraints: Vec<TaskConstraint>,
    #[serde(default)]
    pub remaining_work: Vec<String>,
    #[serde(default)]
    pub acceptance_checks: Vec<String>,
    #[serde(default)]
    pub completed: bool,
    pub updated_at: DateTime<Utc>,
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ro_policy() -> ToolExecutionPolicy {
        ToolExecutionPolicy {
            read_only: true,
            parallel_safe: true,
            retry_safe: true,
            external_send: false,
            irreversible: false,
            resources: Vec::new(),
        }
    }

    fn write_policy() -> ToolExecutionPolicy {
        ToolExecutionPolicy {
            read_only: false,
            parallel_safe: false,
            retry_safe: false,
            external_send: false,
            irreversible: true,
            resources: Vec::new(),
        }
    }

    #[test]
    fn loop_detector_catches_repeated_exec_failures_ignoring_volatile_fields() {
        let mut detector = LoopDetector::new();
        let out1 = r#"{"exit_code":1,"duration_ms":12,"stdout_path":"/tmp/a1.out","stderr":"see /tmp/a1.out: boom"}"#;
        let out2 = r#"{"exit_code":1,"duration_ms":99,"stdout_path":"/tmp/b2.out","stderr":"see /tmp/b2.out: boom"}"#;
        let out3 = r#"{"exit_code":1,"duration_ms":42,"stdout_path":"/tmp/c3.out","stderr":"see /tmp/c3.out: boom"}"#;

        assert_eq!(
            detector.observe(
                "exec",
                r#"{"command":"false"}"#,
                out1,
                ToolStepStatus::Failed,
                None
            ),
            None
        );
        assert_eq!(
            detector.observe(
                "exec",
                r#"{"command": "false"}"#,
                out2,
                ToolStepStatus::Failed,
                None
            ),
            None
        );
        assert_eq!(
            detector.observe(
                "exec",
                r#"{"command":"false"}"#,
                out3,
                ToolStepStatus::Failed,
                None
            ),
            Some(LoopStopReason::RepeatedFailure)
        );
    }

    #[test]
    fn loop_detector_catches_readonly_no_progress_and_resets_on_mutation() {
        let mut detector = LoopDetector::new();
        let ro = ro_policy();
        let wr = write_policy();

        for _ in 0..5 {
            assert_eq!(
                detector.observe(
                    "read_file",
                    r#"{"path":"a"}"#,
                    "same",
                    ToolStepStatus::Completed,
                    Some(&ro)
                ),
                None
            );
        }
        // A successful write resets the window.
        assert_eq!(
            detector.observe(
                "write_file",
                r#"{"path":"a"}"#,
                "ok",
                ToolStepStatus::Completed,
                Some(&wr)
            ),
            None
        );
        // Now 6 consecutive identical read-only calls trigger NoProgress.
        for i in 0..6 {
            let res = detector.observe(
                "read_file",
                r#"{"path":"a"}"#,
                "same",
                ToolStepStatus::Completed,
                Some(&ro),
            );
            if i < 5 {
                assert_eq!(res, None);
            } else {
                assert_eq!(res, Some(LoopStopReason::NoProgress));
            }
        }
    }

    #[test]
    fn loop_detector_catches_two_step_cycle() {
        let mut detector = LoopDetector::new();
        let ro = ro_policy();
        for i in 0..8 {
            let (name, args) = if i % 2 == 0 {
                ("read_a", r#"{"x":1}"#)
            } else {
                ("read_b", r#"{"x":2}"#)
            };
            let res = detector.observe(name, args, "ok", ToolStepStatus::Completed, Some(&ro));
            if i < 7 {
                assert_eq!(res, None);
            } else {
                assert_eq!(res, Some(LoopStopReason::NoProgressCycle));
            }
        }
    }
}
