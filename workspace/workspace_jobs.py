"""Owned process groups, durable logs and explicit task/service lifetimes."""
from __future__ import annotations

import codecs
import contextlib
import functools
import hashlib
import json
import os
import re
import shutil
import signal
import subprocess
import threading
import time
import uuid
from pathlib import Path
from typing import Any

from workspace_runtime import (DATA_ROOT, COMPUTE_ONLY, RUN_SCOPE, PROCESS_LOCK,
                               CANCELLED_RUNS, INTERRUPTED_OPERATIONS,
                               _clamp_int, _execution_environment, _safe_cwd, _workspace_env,
                               mark_not_executed, mark_uncertain)

MAX_ACTIVE_JOBS = 32
MAX_LOG_CHUNK = 32 * 1024


def _owner(scope: dict[str, Any]) -> tuple[str, str]:
    user, session = scope.get("user_id"), scope.get("session_id")
    if not user or not session:
        raise mark_not_executed(ValueError("job requires explicit user and session scope"))
    return user, session


def _job_occurrence(scope: dict[str, Any]) -> str:
    occurrence = scope.get("occurrence")
    return occurrence.strip() if isinstance(occurrence, str) else ""


def _occurrence_job_id(user_id: str, session_id: str, run_id: str, occurrence: str) -> str:
    raw = json.dumps(["ochi-job-v1", user_id, session_id, run_id, occurrence], separators=(",", ":"))
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()[:32]


def _request_digest(command: str, kind: str, cwd: str, environment: str, timeout_ms: int, extra_env: Any) -> str:
    payload = json.dumps({
        "command": command,
        "kind": kind,
        "cwd": cwd,
        "environment": environment,
        "timeout_ms": timeout_ms,
        "env": extra_env or {},
    }, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()


def _kill_group(process: subprocess.Popen[Any]) -> None:
    with contextlib.suppress(ProcessLookupError):
        os.killpg(process.pid, signal.SIGTERM)
    with contextlib.suppress(subprocess.TimeoutExpired):
        process.wait(timeout=0.5)
    # The shell may already be gone while a child ignores TERM.
    with contextlib.suppress(ProcessLookupError):
        os.killpg(process.pid, signal.SIGKILL)
    with contextlib.suppress(subprocess.TimeoutExpired):
        process.wait(timeout=2)


class JobRegistry:
    def __init__(self, root: Path) -> None:
        self.root = root
        self.lock = threading.RLock()
        self.jobs: dict[str, dict[str, Any]] = {}
        self.active_calls = 0
        self.last_activity = time.monotonic()
        self.desktop_calls: dict[tuple[str, str], int] = {}
        self.closed_runs: dict[tuple[str, str, str], float] = {}

    @contextlib.contextmanager
    def activity(self, enabled: bool = True):
        if enabled:
            with self.lock:
                self.active_calls += 1
                self.last_activity = time.monotonic()
        try:
            yield
        finally:
            if enabled:
                with self.lock:
                    self.active_calls -= 1
                    self.last_activity = time.monotonic()

    def active(self) -> dict[str, Any]:
        with self.lock:
            fields = ("job_id", "user_id", "session_id", "run_id", "kind", "cwd", "resource_claims")
            return {"jobs": [{key: job[key] for key in fields} for job in self.jobs.values() if job["status"] == "running"],
                    "active_calls": self.active_calls, "idle_seconds": max(0, time.monotonic() - self.last_activity)}

    def _desktop_conflict(self, owner: tuple[str, str]) -> bool:
        return any(other != owner and count for other, count in self.desktop_calls.items()) or any(
            job["status"] == "running" and "desktop" in job["resource_claims"] and
            (job["user_id"], job["session_id"]) != owner for job in self.jobs.values())

    @contextlib.contextmanager
    def desktop(self, scope: dict[str, Any]):
        owner = _owner(scope)
        with self.lock:
            if self._desktop_conflict(owner):
                raise mark_not_executed(RuntimeError("desktop is in use by another session's job"))
            self.desktop_calls[owner] = self.desktop_calls.get(owner, 0) + 1
        try:
            yield
        finally:
            with self.lock:
                self.desktop_calls[owner] -= 1
                if not self.desktop_calls[owner]:
                    del self.desktop_calls[owner]

    def _persist(self, job: dict[str, Any]) -> None:
        fields = ("job_id", "user_id", "session_id", "run_id", "occurrence", "request_digest",
                  "kind", "environment", "cwd", "resource_claims",
                  "status", "exit_code", "created_at", "finished_at", "duration_ms", "stdout_path", "stderr_path")
        root = self.root / job["job_id"]
        temp = root / "state.tmp"
        temp.write_text(json.dumps({key: job.get(key) for key in fields}))
        os.replace(temp, root / "state.json")

    def _load_persisted(self, job_id: str) -> dict[str, Any] | None:
        try:
            job = json.loads((self.root / job_id / "state.json").read_text())
        except (FileNotFoundError, OSError, ValueError):
            return None
        # A container restart ends its process namespace; PIDs are never
        # restored from disk or signalled after they can be reused.
        if job.get("status") == "running":
            job = {**job, "status": "cancelled", "exit_code": None}
        return job

    def _lookup_occurrence(self, owner: tuple[str, str], run_id: str, occurrence: str) -> dict[str, Any] | None:
        key = (*owner, run_id, occurrence)
        job_id = _occurrence_job_id(*key)
        job = self.jobs.get(job_id) or self._load_persisted(job_id)
        if job is not None and (job.get("user_id"), job.get("session_id"), job.get("run_id"), job.get("occurrence")) == key:
            return job
        return None

    def find_by_occurrence(self, scope: dict[str, Any], occurrence: str, *, environment: str) -> dict[str, Any] | None:
        owner = _owner(scope)
        run_id = scope.get("run_id", "")
        if not run_id or not isinstance(occurrence, str) or not occurrence.strip():
            return None
        with self.lock:
            job = self._lookup_occurrence(owner, run_id, occurrence.strip())
            return job if job is not None and job.get("environment") == environment else None

    def start(self, args: dict[str, Any], scope: dict[str, Any], *, compute: bool = COMPUTE_ONLY) -> dict[str, Any]:
        owner = _owner(scope)
        environment = _execution_environment(args, compute=compute)
        command = args.get("command")
        if not isinstance(command, str) or not command.strip():
            raise mark_not_executed(ValueError("command is required"))
        kind = args.get("kind", "task")
        if kind not in {"task", "service"}:
            raise mark_not_executed(ValueError("job kind must be task or service"))
        if kind == "task" and args.get("timeout_ms", 20_000) > 600_000:
            raise mark_not_executed(ValueError("task deadline exceeds 600000 ms; persistent servers require kind=service"))
        timeout = _clamp_int(args.get("timeout_ms"), 20_000 if kind == "task" else 3_600_000,
                             1000, 600_000 if kind == "task" else 86_400_000)
        try:
            cwd, env = _safe_cwd(args.get("cwd")), _workspace_env(args.get("env"))
        except Exception as exc:
            raise mark_not_executed(exc) from None
        occurrence = _job_occurrence(scope)
        run_id = scope.get("run_id", "")
        digest = _request_digest(command, kind, str(cwd), environment, timeout, args.get("env")) if occurrence else None
        with self.lock, PROCESS_LOCK:
            now = time.monotonic()
            for key, stopped in list(self.closed_runs.items()):
                if now - stopped > 900:
                    del self.closed_runs[key]
            if (*owner, run_id) in self.closed_runs:
                raise mark_not_executed(RuntimeError("job scope has already finished"))
            if run_id in CANCELLED_RUNS or scope.get("operation_id") in INTERRUPTED_OPERATIONS:
                raise mark_not_executed(RuntimeError("operation was interrupted before execution"))
            if occurrence and run_id:
                existing = self._lookup_occurrence(owner, run_id, occurrence)
                if existing is not None:
                    if existing.get("environment") == environment and existing.get("request_digest") == digest:
                        return existing
                    raise mark_not_executed(ValueError("a job for this occurrence already exists with different parameters"))
            if not compute and self._desktop_conflict(owner):
                raise mark_not_executed(RuntimeError("desktop is in use by another session's job"))
            if sum(job["status"] == "running" for job in self.jobs.values()) >= MAX_ACTIVE_JOBS:
                raise mark_not_executed(RuntimeError("workspace has reached its active job limit"))
            job_id = _occurrence_job_id(*owner, run_id, occurrence) if (occurrence and run_id) else uuid.uuid4().hex
            root = self.root / job_id
            created_dir = False
            try:
                root.mkdir(parents=True)
                created_dir = True
                stdout, stderr = root / "stdout.log", root / "stderr.log"
                with stdout.open("wb") as out, stderr.open("wb") as err:
                    process = subprocess.Popen(["bash", "-c", command], cwd=str(cwd), env=env,
                                               stdin=subprocess.DEVNULL, stdout=out, stderr=err, start_new_session=True)
            except OSError as exc:
                if created_dir:
                    shutil.rmtree(root, ignore_errors=True)
                raise mark_not_executed(exc) from None
            job = {"job_id": job_id, "user_id": owner[0], "session_id": owner[1],
                   "run_id": scope.get("run_id", ""), "operation_id": scope.get("operation_id", ""),
                   "occurrence": occurrence, "request_digest": digest,
                   "kind": kind, "environment": environment, "cwd": str(cwd),
                   "resource_claims": [] if compute else ["desktop", "project"],
                   "status": "running", "exit_code": None, "created_at": time.time(), "duration_ms": 0,
                   "stdout_path": str(stdout), "stderr_path": str(stderr),
                   "process": process, "done": threading.Event(), "started": now, "stop_reason": ""}
            self.jobs[job_id] = job
            try:
                self._persist(job)
            except OSError as exc:
                self.jobs.pop(job_id, None)
                _kill_group(process)
                raise mark_uncertain(exc) from None
            self.last_activity = now
        threading.Thread(target=self._watch, args=(job, timeout / 1000), name="job-" + job_id[:8], daemon=True).start()
        return job

    def _watch(self, job: dict[str, Any], timeout: float) -> None:
        process = job["process"]
        try:
            process.wait(timeout=timeout)
        except subprocess.TimeoutExpired:
            with self.lock:
                job["stop_reason"] = job["stop_reason"] or "timed_out"
        finally:
            _kill_group(process)
        with self.lock:
            job["status"] = job["stop_reason"] or ("completed" if process.returncode == 0 else "failed")
            job["exit_code"] = 124 if job["status"] == "timed_out" else process.returncode
            job["finished_at"] = time.time()
            job["duration_ms"] = round((time.monotonic() - job["started"]) * 1000)
            try:
                self._persist(job)
            except OSError:
                # Process ownership and cancellation must still complete when
                # its volume is full or no longer writable.
                print(f"job {job['job_id']} final state could not be persisted", flush=True)
            finally:
                job["done"].set()
                self.last_activity = time.monotonic()
            # Durable state/logs remain queryable; completed Popen objects don't.
            finished = [item for item in self.jobs.values() if item["status"] != "running"]
            for old in sorted(finished, key=lambda item: item["created_at"])[:-128]:
                self.jobs.pop(old["job_id"], None)

    def _owned(self, job_id: Any, scope: dict[str, Any]) -> dict[str, Any]:
        owner = _owner(scope)
        if not isinstance(job_id, str) or not re.fullmatch("[0-9a-f]{32}", job_id):
            raise mark_not_executed(ValueError("invalid job id"))
        with self.lock:
            job = self.jobs.get(job_id)
            if job is None:
                job = self._load_persisted(job_id)
                if job is None:
                    raise mark_not_executed(ValueError("job does not exist"))
            if (job["user_id"], job["session_id"]) != owner:
                raise mark_not_executed(PermissionError("job belongs to another session"))
            return job

    @staticmethod
    def _log(path: str, offset: int, complete: bool) -> tuple[str, int, bool]:
        with open(path, "rb") as source:
            size = os.fstat(source.fileno()).st_size
            if offset > size:
                raise ValueError("log offset exceeds current output")
            source.seek(offset)
            raw = source.read(MAX_LOG_CHUNK)
        decoder = codecs.getincrementaldecoder("utf-8")("replace")
        text = decoder.decode(raw, final=complete and offset + len(raw) >= size)
        consumed = len(raw) - len(decoder.getstate()[0])
        return text, offset + consumed, offset + consumed < size

    def snapshot(self, job: dict[str, Any], args: dict[str, Any]) -> dict[str, Any]:
        fields = ("job_id", "kind", "environment", "status", "exit_code", "cwd", "resource_claims", "duration_ms", "stdout_path", "stderr_path")
        with self.lock:
            result = {key: job.get(key) for key in fields}
            if job["status"] == "running":
                result["duration_ms"] = round((time.monotonic() - job["started"]) * 1000)
        complete = result["status"] != "running"
        stdout, stdout_offset, out_more = self._log(job["stdout_path"], max(0, int(args.get("stdout_offset", 0))), complete)
        stderr, stderr_offset, err_more = self._log(job["stderr_path"], max(0, int(args.get("stderr_offset", 0))), complete)
        return {**result, "stdout": stdout, "stderr": stderr, "stdout_offset": stdout_offset,
                "stderr_offset": stderr_offset, "has_more": out_more or err_more,
                "truncated": out_more or err_more, "timed_out": result["status"] == "timed_out"}

    def execute(self, args: dict[str, Any], *, wait_until_done: bool = False) -> dict[str, Any]:
        job = self.start(args, RUN_SCOPE.get())
        wait = 86_401 if wait_until_done else _clamp_int(args.get("wait_ms"), 1000, 0, 10_000) / 1000
        if "done" in job:
            job["done"].wait(wait)
        return self.snapshot(job, {})

    def call(self, args: dict[str, Any]) -> dict[str, Any]:
        _execution_environment(args)
        job = self._owned(args.get("job_id"), RUN_SCOPE.get())
        action = args.get("action", "status")
        if action == "cancel":
            self._stop([job])
        elif action == "wait":
            if "done" in job:
                job["done"].wait(_clamp_int(args.get("wait_ms"), 1000, 0, 10_000) / 1000)
        elif action != "status":
            raise mark_not_executed(ValueError("unknown job action"))
        return self.snapshot(job, args)

    def _stop(self, jobs: list[dict[str, Any]]) -> None:
        for job in jobs:
            with self.lock:
                if job["status"] != "running":
                    continue
                job["stop_reason"] = job["stop_reason"] or "cancelled"
            _kill_group(job["process"])
            if not job["done"].wait(3):
                raise RuntimeError("job process group did not stop")

    def finish(self, scope: dict[str, Any], *, services: bool, session: bool = False) -> dict[str, Any]:
        owner = _owner(scope)
        run_id = scope.get("run_id", "")
        if not session and not run_id:
            raise ValueError("run scope is required")
        with self.lock:
            if not session:
                self.closed_runs[(*owner, run_id)] = time.monotonic()
            jobs = [job for job in self.jobs.values() if job["status"] == "running"
                    and (job["user_id"], job["session_id"]) == owner
                    and (session or job["run_id"] == run_id) and (services or job["kind"] == "task")]
        self._stop(jobs)
        return {"cancelled": True, "jobs": len(jobs)}

    def interrupt(self, operation: str) -> int:
        with self.lock:
            jobs = [job for job in self.jobs.values() if job["operation_id"] == operation and job["status"] == "running"]
        self._stop(jobs)
        return len(jobs)

    def close(self) -> None:
        with self.lock:
            jobs = [job for job in self.jobs.values() if job["status"] == "running"]
        self._stop(jobs)


JOBS = JobRegistry(DATA_ROOT / "jobs")


def tracked_request(handler):
    @functools.wraps(handler)
    def call(self):
        path = self.path.split("?", 1)[0].rstrip("/")
        with JOBS.activity(path not in {"/health", "/jobs/active"}):
            return handler(self)
    return call
