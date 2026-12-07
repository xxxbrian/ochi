//! Loop detection, shared execution budgets, TaskState continuity, and
//! deterministic execution-evidence verification (`exec` joined with `job`).

use std::collections::HashMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};

use chrono::{DateTime, Utc};
use ochi_protocol::domain::{ItemBody, RunItem, ToolStepStatus};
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

/// One observed command execution joined with any later `job` poll results in
/// execution order (not completion order).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ExecutionObservation {
    pub step_id: String,
    pub result_step_id: String,
    pub command: String,
    pub job_id: String,
    pub successful: bool,
    pub logs: Vec<String>,
}

#[derive(Debug, Deserialize)]
struct ExecArgsWire {
    #[serde(default)]
    command: String,
}

#[derive(Debug, Deserialize)]
struct JobArgsWire {
    #[serde(default)]
    job_id: String,
}

#[derive(Debug, Deserialize)]
struct ExecOutputWire {
    #[serde(default)]
    job_id: String,
    #[serde(default)]
    status: String,
    exit_code: Option<i64>,
    #[serde(default)]
    timed_out: bool,
    #[serde(rename = "isError", default)]
    is_error: bool,
    #[serde(default)]
    error: String,
    #[serde(default)]
    stdout: String,
    #[serde(default)]
    stderr: String,
}

impl ExecutionObservation {
    fn apply_outcome(&mut self, result_step_id: &str, status: ToolStepStatus, out: ExecOutputWire) {
        result_step_id.clone_into(&mut self.result_step_id);
        self.successful = status == ToolStepStatus::Completed
            && out.exit_code == Some(0)
            && !out.timed_out
            && !out.is_error
            && out.error.is_empty()
            && (out.status == "completed" || (out.job_id.is_empty() && out.status.is_empty()));
        if !out.stdout.is_empty() {
            self.logs.push(out.stdout);
        }
        if !out.stderr.is_empty() {
            self.logs.push(out.stderr);
        }
    }
}

/// Joins `exec` tool items with subsequent `job` observations in execution order.
///
/// Running services, cancelled jobs, and timed-out jobs never count as successful
/// checks. Both the initial execution step ID and the final result step ID remain
/// identifiable without rewriting the original `exec` tool item.
pub fn collect_execution_observations(items: &[RunItem]) -> Vec<ExecutionObservation> {
    let mut observations: Vec<ExecutionObservation> = Vec::new();
    let mut by_job_id: HashMap<String, usize> = HashMap::new();

    for item in items {
        let ItemBody::Tool {
            name,
            status,
            arguments,
            output,
            ..
        } = &item.body
        else {
            continue;
        };
        let Some(args_val) = arguments else {
            continue;
        };
        let output_str = output.as_deref().unwrap_or("");

        match name.as_str() {
            "exec" => {
                let Ok(args) = serde_json::from_value::<ExecArgsWire>(args_val.clone()) else {
                    continue;
                };
                if args.command.is_empty() {
                    continue;
                }
                let mut obs = ExecutionObservation {
                    step_id: item.source_id.clone(),
                    result_step_id: item.source_id.clone(),
                    command: args.command,
                    job_id: String::new(),
                    successful: false,
                    logs: Vec::new(),
                };
                if let Ok(parsed) = serde_json::from_str::<ExecOutputWire>(output_str) {
                    obs.job_id.clone_from(&parsed.job_id);
                    obs.apply_outcome(&item.source_id, *status, parsed);
                }
                let idx = observations.len();
                if !obs.job_id.is_empty() {
                    by_job_id.insert(obs.job_id.clone(), idx);
                }
                observations.push(obs);
            }
            "job" => {
                if *status != ToolStepStatus::Completed {
                    continue;
                }
                let Ok(args) = serde_json::from_value::<JobArgsWire>(args_val.clone()) else {
                    continue;
                };
                let Ok(parsed) = serde_json::from_str::<ExecOutputWire>(output_str) else {
                    continue;
                };
                if parsed.job_id.is_empty() || parsed.job_id != args.job_id {
                    continue;
                }
                if let Some(&idx) = by_job_id.get(&parsed.job_id)
                    && let Some(obs) = observations.get_mut(idx)
                {
                    obs.apply_outcome(&item.source_id, *status, parsed);
                }
            }
            _ => {}
        }
    }

    observations
}

#[cfg(test)]
mod tests {
    use ochi_protocol::domain::{ItemState, ToolStepOutcome};
    use ochi_protocol::ids::{OccurrenceId, RoundId};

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

    #[test]
    fn execution_evidence_joins_deferred_exec_with_job_in_execution_order() {
        let round = RoundId::from_raw("r1");
        let items = vec![
            RunItem {
                id: OccurrenceId::from_raw("o1"),
                seq: 1,
                source_id: "call_exec_1".to_owned(),
                round_id: round.clone(),
                state: ItemState::Completed,
                body: ItemBody::Tool {
                    name: "exec".to_owned(),
                    status: ToolStepStatus::Completed,
                    outcome: Some(ToolStepOutcome::Success),
                    arguments: Some(serde_json::json!({"command": "cargo test"})),
                    output: Some(r#"{"job_id":"j1","status":"running"}"#.to_owned()),
                    screenshot_artifact_id: None,
                    duration_ms: Some(100),
                },
            },
            RunItem {
                id: OccurrenceId::from_raw("o2"),
                seq: 2,
                source_id: "call_job_1".to_owned(),
                round_id: round,
                state: ItemState::Completed,
                body: ItemBody::Tool {
                    name: "job".to_owned(),
                    status: ToolStepStatus::Completed,
                    outcome: Some(ToolStepOutcome::Success),
                    arguments: Some(serde_json::json!({"job_id": "j1"})),
                    output: Some(
                        r#"{"job_id":"j1","status":"completed","exit_code":0,"stdout":"ok"}"#
                            .to_owned(),
                    ),
                    screenshot_artifact_id: None,
                    duration_ms: Some(50),
                },
            },
        ];

        let obs = collect_execution_observations(&items);
        assert_eq!(obs.len(), 1);
        assert_eq!(obs[0].step_id, "call_exec_1");
        assert_eq!(obs[0].result_step_id, "call_job_1");
        assert!(obs[0].successful);
        assert_eq!(obs[0].logs, vec!["ok".to_owned()]);
    }
}
