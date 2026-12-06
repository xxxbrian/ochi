"""The private HTTP lifecycle contract uses the same live job authority."""
from __future__ import annotations

import json
import sys
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from http.server import ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import bridge
import workspace_control
import workspace_jobs
import workspace_runtime


class JobHTTP(unittest.TestCase):
    def test_lifecycle_activity_scope_and_completion_over_real_http(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            jobs = workspace_jobs.JobRegistry(root / "jobs")
            scope = {"user_id": "fixture", "session_id": "conversation", "run_id": "turn", "cwd": str(root)}
            class QuietHandler(bridge.Handler):
                def log_message(self, *args):
                    pass
            with patch.object(bridge, "JOBS", jobs), patch.object(workspace_jobs, "JOBS", jobs), \
                 patch.object(workspace_runtime, "DATA_ROOT", root), \
                 patch.object(workspace_control, "BRIDGE_TOKEN", "fixture-private-token"):
                server = ThreadingHTTPServer(("127.0.0.1", 0), QuietHandler)
                worker = threading.Thread(target=server.serve_forever, daemon=True)
                worker.start()
                def request(path, value, token="fixture-private-token"):
                    req = urllib.request.Request(f"http://127.0.0.1:{server.server_port}" + path,
                        data=json.dumps(value).encode(), headers={"Content-Type": "application/json",
                        "Authorization": "Bearer " + token, "X-Run-Scope": json.dumps(scope)})
                    try:
                        with urllib.request.urlopen(req, timeout=5) as response:
                            return response.status, json.loads(response.read())
                    except urllib.error.HTTPError as exc:
                        with exc:
                            return exc.code, json.loads(exc.read())
                try:
                    self.assertEqual(request("/jobs/active", {}, "wrong")[0], 403)
                    state = request("/jobs/active", {})[1]["result"]
                    self.assertEqual(state["jobs"], [])
                    self.assertEqual(state["active_calls"], 0)
                    self.assertGreaterEqual(state["idle_seconds"], 0)
                    denied = request("/tools/exec", {"command": "true", "environment": "compute"})[1]
                    self.assertFalse(denied["ok"])
                    self.assertIn("does not match this container", denied["error"])
                    result = request("/tools/exec", {"command": "sleep 5", "wait_ms": 0,
                                                     "environment": "desktop"})[1]["result"]
                    self.assertEqual(result["status"], "running")
                    self.assertEqual(result["environment"], "desktop")
                    active = request("/jobs/active", {})[1]["result"]["jobs"]
                    self.assertEqual(active[0]["job_id"], result["job_id"])
                    self.assertEqual(active[0]["user_id"], "fixture")
                    finished = request("/runs/finish", {"cancel_services": False})[1]
                    self.assertTrue(finished["ok"])
                    self.assertEqual(finished["result"]["jobs"], 1)
                    scope["run_id"] = "next-turn"
                    # DISPATCH's callable is replaced for this isolated registry.
                    with patch.dict(bridge.DISPATCH, {"job": jobs.call}):
                        status = request("/tools/job", {"action": "status", "job_id": result["job_id"],
                                                        "environment": "desktop"})[1]["result"]
                    self.assertEqual(status["status"], "cancelled")
                    self.assertEqual(request("/jobs/active", {})[1]["result"]["jobs"], [])
                finally:
                    jobs.close()
                    server.shutdown()
                    server.server_close()
                    worker.join(2)

    def test_error_classification_web_fetch_and_occurrence_lookup_over_real_http(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            jobs = workspace_jobs.JobRegistry(root / "jobs")
            scope = {
                "user_id": "fixture", "session_id": "conversation", "run_id": "turn-http",
                "round_id": "round-1", "operation_id": "call-exec", "occurrence": "round-1/call-exec",
                "cwd": str(root),
            }
            class QuietHandler(bridge.Handler):
                def log_message(self, *args):
                    pass
            with patch.object(bridge, "JOBS", jobs), patch.object(workspace_jobs, "JOBS", jobs), \
                 patch.object(workspace_runtime, "DATA_ROOT", root), \
                 patch.object(workspace_control, "BRIDGE_TOKEN", "fixture-private-token"), \
                 patch.dict(bridge.DISPATCH, {"exec": jobs.execute, "job": jobs.call}):
                server = ThreadingHTTPServer(("127.0.0.1", 0), QuietHandler)
                worker = threading.Thread(target=server.serve_forever, daemon=True)
                worker.start()
                def request(path, value, req_scope=None):
                    req = urllib.request.Request(f"http://127.0.0.1:{server.server_port}" + path,
                        data=json.dumps(value).encode(), headers={"Content-Type": "application/json",
                        "Authorization": "Bearer fixture-private-token",
                        "X-Run-Scope": json.dumps(req_scope or scope)})
                    try:
                        with urllib.request.urlopen(req, timeout=5) as response:
                            return response.status, json.loads(response.read())
                    except urllib.error.HTTPError as exc:
                        with exc:
                            return exc.code, json.loads(exc.read())
                try:
                    # Wrong environment is marked not_executed.
                    _, wrong_env = request("/tools/exec", {"command": "true", "environment": "compute"})
                    self.assertFalse(wrong_env["ok"])
                    self.assertTrue(wrong_env.get("not_executed"))

                    # Blank command fails pre-spawn with not_executed.
                    _, blank_cmd = request("/tools/exec", {"command": "   ", "environment": "desktop"})
                    self.assertFalse(blank_cmd["ok"])
                    self.assertTrue(blank_cmd.get("not_executed"))

                    # Valid exec persists an occurrence receipt queryable via /jobs/by-occurrence.
                    _, ran = request("/tools/exec", {"command": "printf 'RECEIPT_OK'", "environment": "desktop", "wait_ms": 3000})
                    self.assertTrue(ran["ok"])
                    job_id = ran["result"]["job_id"]
                    _, found = request("/jobs/by-occurrence", {"occurrence": "round-1/call-exec", "environment": "desktop"})
                    self.assertTrue(found["ok"])
                    self.assertTrue(found["result"]["found"])
                    self.assertEqual(found["result"]["job"]["job_id"], job_id)
                    self.assertEqual(found["result"]["job"]["stdout"], "RECEIPT_OK")

                    _, missing = request("/jobs/by-occurrence", {"occurrence": "round-1/other", "environment": "desktop"})
                    self.assertTrue(missing["ok"])
                    self.assertFalse(missing["result"]["found"])

                    _, other_session = request("/jobs/by-occurrence", {"occurrence": "round-1/call-exec", "environment": "desktop"},
                                               req_scope={**scope, "session_id": "foreign"})
                    self.assertTrue(other_session["ok"])
                    self.assertFalse(other_session["result"]["found"])

                    # web_fetch validates destination path before opening network.
                    real_urlopen = urllib.request.urlopen
                    def guarded_urlopen(req, *args, **kwargs):
                        target = req.full_url if hasattr(req, "full_url") else str(req)
                        if target.startswith("https://example.invalid"):
                            raise AssertionError("must not fetch before path check")
                        return real_urlopen(req, *args, **kwargs)
                    with patch.object(bridge.urllib.request, "urlopen", side_effect=guarded_urlopen):
                        _, bad_path = request("/tools/web_fetch", {"url": "https://example.invalid/doc", "path": "/etc/passwd", "environment": "desktop"})
                    self.assertFalse(bad_path["ok"])
                    self.assertTrue(bad_path.get("not_executed"))

                    # Remote HTTP 404 during web_fetch returns terminal=True (not uncertain).
                    def fail404_urlopen(req, *args, **kwargs):
                        target = req.full_url if hasattr(req, "full_url") else str(req)
                        if target.startswith("https://example.invalid"):
                            raise urllib.error.HTTPError(target, 404, "Not Found", {}, None)
                        return real_urlopen(req, *args, **kwargs)
                    with patch.object(bridge.urllib.request, "urlopen", side_effect=fail404_urlopen):
                        _, fetch404 = request("/tools/web_fetch", {"url": "https://example.invalid/404", "path": "out.txt", "environment": "desktop"})
                    self.assertFalse(fetch404["ok"])
                    self.assertTrue(fetch404.get("terminal"))
                    self.assertFalse(fetch404.get("uncertain", False))

                    # Closed run refuses new exec with not_executed=True.
                    request("/runs/finish", {"cancel_services": True})
                    _, closed = request("/tools/exec", {"command": "true", "environment": "desktop"},
                                        req_scope={**scope, "occurrence": "round-2/call-after-finish"})
                    self.assertFalse(closed["ok"])
                    self.assertTrue(closed.get("not_executed"))
                finally:
                    jobs.close()
                    server.shutdown()
                    server.server_close()
                    worker.join(2)


if __name__ == "__main__":
    unittest.main()
