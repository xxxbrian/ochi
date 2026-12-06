"""Real local subprocess checks, confined to temporary directories."""
from __future__ import annotations

import json
import os
import shlex
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import workspace_jobs as jobs
import workspace_runtime as runtime


def python(code: str) -> str:
    return shlex.quote(sys.executable) + " -c " + shlex.quote(code)


class OwnedJobs(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.registry = jobs.JobRegistry(self.root / "jobs")
        self.scope = {"user_id": "alice", "session_id": "one", "run_id": "run-a",
                      "operation_id": "op-a", "cwd": str(self.root)}
        self.context = runtime.RUN_SCOPE.set(self.scope)
        self.data = patch.object(runtime, "DATA_ROOT", self.root)
        self.data.start()

    def tearDown(self):
        self.registry.close()
        self.data.stop()
        runtime.RUN_SCOPE.reset(self.context)
        self.temp.cleanup()

    def test_short_wait_returns_owned_job_and_incremental_unicode_logs(self):
        command = python("import time; print('first', flush=True); time.sleep(.2); print('中' * 20000)")
        initial = self.registry.execute({"command": command, "wait_ms": 0, "timeout_ms": 3000})
        self.assertEqual(initial["status"], "running")
        job_id = initial["job_id"]
        collected = initial["stdout"]
        result = self.registry.call({"action": "wait", "job_id": job_id, "wait_ms": 3000,
                                     "stdout_offset": initial["stdout_offset"]})
        collected += result["stdout"]
        while result["has_more"]:
            result = self.registry.call({"action": "status", "job_id": job_id,
                                         "stdout_offset": result["stdout_offset"], "stderr_offset": result["stderr_offset"]})
            collected += result["stdout"]
        self.assertEqual(collected, "first\n" + "中" * 20000 + "\n")
        self.assertEqual(result["status"], "completed")
        self.assertEqual(result["exit_code"], 0)
        self.assertEqual(self.registry.active()["jobs"], [])
        restored = jobs.JobRegistry(self.root / "jobs")
        self.assertEqual(restored.call({"action": "status", "job_id": job_id})["status"], "completed")

    def test_owner_follows_session_across_turns_but_never_other_user_or_session(self):
        result = self.registry.execute({"command": python("import time; time.sleep(5)"),
                                        "kind": "service", "wait_ms": 0})
        for scope in ({**self.scope, "user_id": "bob"}, {**self.scope, "session_id": "two"}):
            token = runtime.RUN_SCOPE.set(scope)
            try:
                for action in ("status", "cancel"):
                    with self.assertRaises(PermissionError):
                        self.registry.call({"action": action, "job_id": result["job_id"]})
            finally:
                runtime.RUN_SCOPE.reset(token)
        token = runtime.RUN_SCOPE.set({**self.scope, "run_id": "next-turn"})
        try:
            cancelled = self.registry.call({"action": "cancel", "job_id": result["job_id"]})
            self.assertEqual(cancelled["status"], "cancelled")
        finally:
            runtime.RUN_SCOPE.reset(token)

    def test_run_finish_removes_tasks_but_service_requires_explicit_cancel(self):
        command = python("import time; time.sleep(5)")
        task = self.registry.execute({"command": command, "wait_ms": 0})
        service = self.registry.execute({"command": command, "kind": "service", "wait_ms": 0})
        self.assertEqual(self.registry.finish(self.scope, services=False)["jobs"], 1)
        self.assertEqual(self.registry.call({"action": "status", "job_id": task["job_id"]})["status"], "cancelled")
        self.assertEqual(self.registry.call({"action": "status", "job_id": service["job_id"]})["status"], "running")
        self.assertEqual(self.registry.finish(self.scope, services=True, session=True)["jobs"], 1)
        # Revoking a previous turn does not permanently disable later authorized turns.
        token = runtime.RUN_SCOPE.set({**self.scope, "run_id": "next-turn"})
        try:
            self.assertEqual(self.registry.execute({"command": "true"})["status"], "completed")
        finally:
            runtime.RUN_SCOPE.reset(token)

    def test_shell_exit_terminates_background_children_not_only_the_shell(self):
        script = "import subprocess,sys; p=subprocess.Popen([sys.executable,'-c','import time; time.sleep(60)']); print(p.pid,flush=True)"
        result = self.registry.execute({"command": python(script)})
        self.assertEqual(result["status"], "completed")
        pid = int(result["stdout"].strip())
        state = subprocess.run(["ps", "-o", "stat=", "-p", str(pid)], capture_output=True, text=True).stdout.strip()
        self.assertTrue(not state or state.startswith("Z"), f"background child still running: {state}")

    def test_session_revoke_does_not_close_a_reauthorized_run(self):
        self.registry.execute({"command": python("import time; time.sleep(5)"), "kind": "service", "wait_ms": 0})
        self.assertEqual(self.registry.finish(self.scope, services=True, session=True)["jobs"], 1)
        token = runtime.RUN_SCOPE.set({**self.scope, "operation_id": "reauthorized-operation"})
        try:
            self.assertEqual(self.registry.execute({"command": "true"})["status"], "completed")
        finally:
            runtime.RUN_SCOPE.reset(token)

    def test_timeout_and_interrupt_release_resource_claims(self):
        command = python("import time; time.sleep(5)")
        result = self.registry.execute({"command": command, "timeout_ms": 1000, "wait_ms": 3000})
        self.assertEqual(result["status"], "timed_out")
        self.assertEqual(result["exit_code"], 124)
        job = self.registry.execute({"command": command, "wait_ms": 0})
        self.assertEqual(self.registry.interrupt("op-a"), 1)
        self.assertEqual(self.registry.call({"action": "status", "job_id": job["job_id"]})["status"], "cancelled")
        self.assertFalse(self.registry.active()["jobs"])

    def test_live_jobs_and_calls_hold_desktop_claims_and_idle_clock(self):
        result = self.registry.execute({"command": python("import time; time.sleep(5)"), "wait_ms": 0})
        active = self.registry.active()
        self.assertEqual(active["jobs"][0]["resource_claims"], ["desktop", "project"])
        with self.assertRaisesRegex(RuntimeError, "another session"):
            with self.registry.desktop({**self.scope, "session_id": "two"}):
                self.fail("conflicting desktop admitted")
        with self.registry.desktop(self.scope):
            pass
        with self.registry.activity():
            self.assertEqual(self.registry.active()["active_calls"], 1)
            with self.registry.activity(False):
                self.assertEqual(self.registry.active()["active_calls"], 1)
        self.assertEqual(self.registry.active()["active_calls"], 0)
        self.registry.call({"action": "cancel", "job_id": result["job_id"]})
        with self.registry.desktop({**self.scope, "session_id": "two"}):
            with self.assertRaisesRegex(RuntimeError, "another session"):
                self.registry.start({"command": "true"}, self.scope)
        compute = self.registry.start({"command": "true"}, self.scope, compute=True)
        self.assertEqual(compute["resource_claims"], [])
        compute["done"].wait(2)

    def test_jobs_keep_their_physical_environment_and_claims(self):
        for compute, environment, claims in (
            (True, "compute", []), (False, "desktop", ["desktop", "project"])
        ):
            with self.subTest(environment=environment):
                job = self.registry.start({"command": "true", "environment": environment},
                                          self.scope, compute=compute)
                self.assertTrue(job["done"].wait(2))
                result = self.registry.snapshot(job, {})
                self.assertEqual(result["environment"], environment)
                self.assertEqual(result["resource_claims"], claims)
                state = json.loads((self.registry.root / job["job_id"] / "state.json").read_text())
                self.assertEqual(state["environment"], environment)
        with patch.object(jobs.subprocess, "Popen", side_effect=AssertionError("wrong target spawned")):
            for compute, environment in ((True, "desktop"), (False, "compute")):
                with self.assertRaisesRegex(ValueError, "does not match this container"):
                    self.registry.start({"command": "true", "environment": environment},
                                        self.scope, compute=compute)

    def test_job_queries_reject_a_different_environment_before_observing_logs(self):
        result = self.registry.execute({"command": "printf fixture", "environment": "desktop"})
        self.assertEqual(result["environment"], "desktop")
        for action in ("status", "wait", "cancel"):
            with self.assertRaisesRegex(ValueError, "does not match this container"):
                self.registry.call({"job_id": result["job_id"], "action": action, "environment": "compute"})

    def test_active_pool_is_bounded_and_prearrival_cancellation_prevents_spawn(self):
        with patch.object(jobs, "MAX_ACTIVE_JOBS", 1):
            self.registry.execute({"command": python("import time; time.sleep(5)"), "wait_ms": 0})
            with self.assertRaisesRegex(RuntimeError, "active job limit"):
                self.registry.execute({"command": "true"})
        self.registry.finish(self.scope, services=True)
        with patch.object(jobs.subprocess, "Popen", side_effect=AssertionError("closed run spawned")):
            with self.assertRaisesRegex(RuntimeError, "already finished"):
                self.registry.execute({"command": "true"})

    def test_live_output_does_not_consume_a_partial_utf8_character(self):
        command = python("import os,time; os.write(1,b'\\xe4'); time.sleep(.3); os.write(1,b'\\xb8\\xad')")
        result = self.registry.execute({"command": command, "wait_ms": 100})
        self.assertEqual(result["status"], "running")
        self.assertEqual(result["stdout"], "")
        self.assertEqual(result["stdout_offset"], 0)
        final = self.registry.call({"job_id": result["job_id"], "action": "wait", "wait_ms": 2000,
                                    "stdout_offset": result["stdout_offset"]})
        self.assertEqual(final["stdout"], "中")
        self.assertEqual(final["stdout_offset"], 3)

    def test_unwritable_state_never_leaks_process_or_blocks_completion(self):
        processes = []
        popen = jobs.subprocess.Popen
        def spawn(*args, **kwargs):
            process = popen(*args, **kwargs)
            processes.append(process)
            return process
        with patch.object(self.registry, "_persist", side_effect=OSError("fixture disk full")), \
             patch.object(jobs.subprocess, "Popen", side_effect=spawn):
            with self.assertRaises(OSError):
                self.registry.execute({"command": python("import time; time.sleep(5)")})
        self.assertEqual(self.registry.active()["jobs"], [])
        self.assertIsNotNone(processes[0].poll())
        job = self.registry.start({"command": python("import time; time.sleep(.2)")}, self.scope)
        with patch.object(self.registry, "_persist", side_effect=OSError("fixture disk full")), \
             patch("builtins.print"):
            self.assertTrue(job["done"].wait(2))
        self.assertEqual(job["status"], "completed")
        self.assertEqual(self.registry.active()["jobs"], [])

    def test_occurrence_receipt_uses_deterministic_id_avoids_dir_scan_and_recovers_after_restart(self):
        # Populate unrelated historical job dirs to prove normal start never scans disk.
        for idx in range(5):
            stale = self.registry.root / f"{idx:032x}"
            stale.mkdir(parents=True)
            (stale / "state.json").write_text(json.dumps({"job_id": stale.name, "user_id": "other", "session_id": "other", "status": "completed"}))

        scope = {**self.scope, "round_id": "round-1", "operation_id": "call-1", "occurrence": "round-1/call-1"}
        token = runtime.RUN_SCOPE.set(scope)
        try:
            with patch.object(Path, "iterdir", side_effect=AssertionError("normal start must not scan job directory")):
                started = self.registry.start(
                    {"command": python("print('SECRET_CMD_PAYLOAD')"), "env": {"SECRET_TOKEN": "super-secret-value"}, "timeout_ms": 5000},
                    scope,
                )
            self.assertEqual(started["job_id"], jobs._occurrence_job_id("alice", "one", "run-a", "round-1/call-1"))
            self.assertTrue(started["done"].wait(3))

            raw_state = (self.registry.root / started["job_id"] / "state.json").read_text()
            self.assertNotIn("SECRET_CMD_PAYLOAD", raw_state)
            self.assertNotIn("super-secret-value", raw_state)
            parsed = json.loads(raw_state)
            self.assertEqual(parsed["occurrence"], "round-1/call-1")
            self.assertTrue(parsed["request_digest"])

            # Re-submitting identical occurrence + args returns existing receipt without spawning a second process.
            with patch.object(jobs.subprocess, "Popen", side_effect=AssertionError("must not respawn duplicate occurrence")), \
                 patch.object(Path, "iterdir", side_effect=AssertionError("dedup lookup must be O(1)")):
                reused = self.registry.start(
                    {"command": python("print('SECRET_CMD_PAYLOAD')"), "env": {"SECRET_TOKEN": "super-secret-value"}, "timeout_ms": 5000},
                    scope,
                )
            self.assertEqual(reused["job_id"], started["job_id"])

            # Any execution-relevant parameter mismatch is refused as not_executed.
            for bad_args in (
                {"command": python("print('DIFFERENT')"), "env": {"SECRET_TOKEN": "super-secret-value"}, "timeout_ms": 5000},
                {"command": python("print('SECRET_CMD_PAYLOAD')"), "env": {"SECRET_TOKEN": "other"}, "timeout_ms": 5000},
                {"command": python("print('SECRET_CMD_PAYLOAD')"), "env": {"SECRET_TOKEN": "super-secret-value"}, "timeout_ms": 9000},
                {"command": python("print('SECRET_CMD_PAYLOAD')"), "env": {"SECRET_TOKEN": "super-secret-value"}, "timeout_ms": 5000, "kind": "service"},
            ):
                with self.assertRaises(ValueError) as raised:
                    self.registry.start(bad_args, scope)
                self.assertTrue(runtime.is_not_executed(raised.exception))

            # Fresh registry simulates container restart: O(1) disk lookup recovers receipt and isolates scope/environment.
            restarted = jobs.JobRegistry(self.registry.root)
            with patch.object(Path, "iterdir", side_effect=AssertionError("deterministic recovery lookup must not scan")):
                found = restarted.find_by_occurrence(scope, "round-1/call-1", environment="desktop")
            self.assertIsNotNone(found)
            self.assertEqual(found["job_id"], started["job_id"])
            self.assertEqual(found["status"], "completed")
            self.assertIsNone(restarted.find_by_occurrence(scope, "round-1/call-1", environment="compute"))
            self.assertIsNone(restarted.find_by_occurrence({**scope, "session_id": "other"}, "round-1/call-1", environment="desktop"))
            self.assertIsNone(restarted.find_by_occurrence({**scope, "run_id": "other-run"}, "round-1/call-1", environment="desktop"))

            # A persisted running job converts to cancelled on restart recovery.
            live_scope = {**self.scope, "round_id": "round-2", "operation_id": "call-2", "occurrence": "round-2/call-2"}
            live = self.registry.start({"command": python("import time; time.sleep(5)")}, live_scope)
            recovered_live = restarted.find_by_occurrence(live_scope, "round-2/call-2", environment="desktop")
            self.assertIsNotNone(recovered_live)
            self.assertEqual(recovered_live["job_id"], live["job_id"])
            self.assertEqual(recovered_live["status"], "cancelled")
        finally:
            runtime.RUN_SCOPE.reset(token)

    def test_pre_spawn_and_post_spawn_error_tags(self):
        with self.assertRaises(ValueError) as blank:
            self.registry.start({"command": "   "}, self.scope)
        self.assertTrue(runtime.is_not_executed(blank.exception))
        self.assertFalse(runtime.is_uncertain(blank.exception))

        self.registry.finish(self.scope, services=True)
        with self.assertRaises(RuntimeError) as closed:
            self.registry.start({"command": "true"}, self.scope)
        self.assertTrue(runtime.is_not_executed(closed.exception))

        fresh_scope = {**self.scope, "run_id": "r-persist-fail"}
        with patch.object(self.registry, "_persist", side_effect=OSError("disk full")):
            with self.assertRaises(OSError) as persist_err:
                self.registry.start({"command": python("import time; time.sleep(5)")}, fresh_scope)
        self.assertTrue(runtime.is_uncertain(persist_err.exception))
        self.assertFalse(runtime.is_not_executed(persist_err.exception))


if __name__ == "__main__":
    unittest.main()
