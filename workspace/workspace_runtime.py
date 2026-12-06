"""Shared scoped filesystem, subprocess and artifact primitives for the bridge."""
from __future__ import annotations

import base64
import contextlib
import contextvars
import hashlib
import io
import mimetypes
import os
import signal
import struct
import subprocess
import tempfile
import threading
import time
from pathlib import Path
from typing import Any, BinaryIO

DATA_ROOT = Path(os.environ.get("WORKSPACE_DATA", "/data"))
COMPUTE_ONLY = os.environ.get("COMPUTE_ONLY") == "1"
FILES_ROOT = DATA_ROOT / "files"
SCREENSHOT_ROOT = FILES_ROOT / "screenshots"
DISPLAY_SIZE = (1280, 800)
MAX_BODY_BYTES = 8 * 1024 * 1024
try:
    configured_file_bytes = os.environ.get("OCHI_MAX_FILE_BYTES", str(1 << 30))
    decimal_file_bytes = configured_file_bytes.removeprefix("+")
    if not decimal_file_bytes.isascii() or not decimal_file_bytes.isdecimal():
        raise ValueError()
    MAX_FILE_BYTES = int(configured_file_bytes)
    if not 0 < MAX_FILE_BYTES <= (1 << 63) - 1 - (1 << 20):
        raise ValueError()
except ValueError:
    MAX_FILE_BYTES = 1 << 30
FILE_CHUNK_BYTES = 64 * 1024
MAX_IMAGE_BYTES = 8 * 1024 * 1024
MAX_IMAGE_PIXELS = 64 * 1024 * 1024
MAX_PREVIEW_BYTES = 256 * 1024
MAX_PREVIEW_CHARS = 64_000
MAX_DOCUMENT_BYTES = 32 * 1024 * 1024
MAX_DOCUMENT_XML_BYTES = 8 * 1024 * 1024
MAX_OUTPUT_CHARS = 20_000
MAX_TEXT_CHARS = 24_000
RUN_SCOPE: contextvars.ContextVar[dict[str, Any]] = contextvars.ContextVar("run_scope", default={})
PROCESS_LOCK = threading.Lock()
RUN_PROCESSES: dict[str, set[Any]] = {}
CANCELLED_RUNS: set[str] = set()
OPERATION_PROCESSES: dict[str, Any] = {}
INTERRUPTED_OPERATIONS: dict[str, float] = {}

def _clamp_int(value: Any, default: int, low: int, high: int) -> int:
    try:
        value = int(value)
    except (TypeError, ValueError):
        return default
    return max(low, min(high, value))


def _truncate(value: str, limit: int = MAX_OUTPUT_CHARS) -> tuple[str, bool]:
    if len(value) <= limit:
        return value, False
    return value[:limit] + "\n...[truncated]", True


def mark_not_executed(exc: BaseException) -> BaseException:
    setattr(exc, "_ochi_not_executed", True)
    return exc


def mark_uncertain(exc: BaseException) -> BaseException:
    setattr(exc, "_ochi_uncertain", True)
    return exc


def is_not_executed(exc: BaseException) -> bool:
    return bool(getattr(exc, "_ochi_not_executed", False))


def is_uncertain(exc: BaseException) -> bool:
    return bool(getattr(exc, "_ochi_uncertain", False))


def _json_error(message: str, *, not_executed: bool = False, terminal: bool = False, uncertain: bool = False) -> dict[str, Any]:
    payload: dict[str, Any] = {"ok": False, "error": message}
    if not_executed:
        payload["not_executed"] = True
    if terminal:
        payload["terminal"] = True
    if uncertain:
        payload["uncertain"] = True
    return payload


def _execution_environment(args: dict[str, Any], *, compute: bool = COMPUTE_ONLY) -> str:
    environment = "compute" if compute else "desktop"
    if args.get("environment", environment) != environment:
        raise mark_not_executed(ValueError("execution environment does not match this container"))
    return environment


def _scope_cwd() -> Path:
    scope = RUN_SCOPE.get()
    path = Path(scope.get("cwd") or FILES_ROOT).resolve()
    path.relative_to(DATA_ROOT.resolve())
    path.mkdir(parents=True, exist_ok=True)
    return path


def _safe_relative(path: Any, root: Path | None = None) -> Path:
    if not isinstance(path, str) or not path.strip():
        raise ValueError("path is required")
    root = (root or _scope_cwd()).resolve()
    result = (root / Path(path)).resolve()
    result.relative_to(DATA_ROOT.resolve())
    # Session/project files plus explicitly staged attachments are readable. Shell is
    # a general computer; this boundary prevents accidental tool path drift.
    if RUN_SCOPE.get():
        allowed = [root, FILES_ROOT.resolve(), (DATA_ROOT / "published").resolve(), (DATA_ROOT / "logs").resolve()]
        if not any(result == item or result.is_relative_to(item) for item in allowed):
            raise ValueError("path is outside this session/project workspace")
    return result


def _safe_cwd(path: Any) -> Path:
    root = _scope_cwd()
    if path in (None, ""):
        return root
    if not isinstance(path, str):
        raise ValueError("cwd must be a string")
    result = (root / Path(path)).resolve()
    if not result.is_dir():
        raise ValueError("cwd must be an existing directory in the workspace container")
    return result


def _file_metadata(path: Path) -> dict[str, Any]:
    stat = path.stat()
    return {"path": str(path.resolve()), "name": path.name,
            "type": "directory" if path.is_dir() else "file",
            "size": stat.st_size if path.is_file() else None,
            "mime_type": mimetypes.guess_type(path.name)[0] or "application/octet-stream",
            "modified_at": stat.st_mtime}


def _file_digest(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as source:
        while chunk := source.read(FILE_CHUNK_BYTES):
            digest.update(chunk)
    return digest.hexdigest()[:20]


def _stage_file(source: BinaryIO, directory: Path, *, expected_bytes: int | None = None) -> tuple[Path, int, str]:
    if expected_bytes is not None and not 0 <= expected_bytes <= MAX_FILE_BYTES:
        raise ValueError("file exceeds the configured transfer limit")
    directory.mkdir(parents=True, exist_ok=True)
    temporary: Path | None = None
    try:
        with tempfile.NamedTemporaryFile(dir=directory, prefix=".ochi-transfer-", delete=False) as target:
            temporary = Path(target.name)
            size = 0
            digest = hashlib.sha256()
            while expected_bytes is None or size < expected_bytes:
                wanted = min(FILE_CHUNK_BYTES, MAX_FILE_BYTES - size + 1)
                if expected_bytes is not None:
                    wanted = min(wanted, expected_bytes - size)
                chunk = source.read(wanted)
                if not chunk:
                    break
                size += len(chunk)
                if size > MAX_FILE_BYTES:
                    raise ValueError("file exceeds the configured transfer limit")
                target.write(chunk)
                digest.update(chunk)
            if expected_bytes is not None and size != expected_bytes:
                raise ValueError("incomplete file transfer")
        return temporary, size, digest.hexdigest()[:20]
    except BaseException:
        if temporary is not None:
            temporary.unlink(missing_ok=True)
        raise


def _publish_file(path: Any) -> dict[str, Any]:
    scope = RUN_SCOPE.get()
    if not scope.get("run_id"):
        raise ValueError("run scope is required")
    source = _safe_relative(path)
    if not source.is_file():
        raise FileNotFoundError("file does not exist")
    if source.stat().st_size > MAX_FILE_BYTES:
        raise ValueError("file exceeds the configured transfer limit")
    directory = DATA_ROOT / "published" / scope["run_id"]
    with source.open("rb") as handle:
        temporary, _, digest = _stage_file(handle, directory)
    try:
        target = directory / digest / source.name
        target.parent.mkdir(parents=True, exist_ok=True)
        try:
            os.link(temporary, target)
        except FileExistsError:
            pass
    finally:
        temporary.unlink(missing_ok=True)
    return {**_file_metadata(target), "source_path": str(source)}


def _cancel_run() -> dict[str, Any]:
    run_id = RUN_SCOPE.get().get("run_id")
    if not run_id:
        raise ValueError("run scope is required")
    with PROCESS_LOCK:
        CANCELLED_RUNS.add(run_id)
        processes = list(RUN_PROCESSES.get(run_id, set()))
    for process in processes:
        with contextlib.suppress(ProcessLookupError):
            os.killpg(process.pid, signal.SIGTERM)
    for process in processes:
        try:
            process.wait(timeout=1)
        except subprocess.TimeoutExpired:
            with contextlib.suppress(ProcessLookupError):
                os.killpg(process.pid, signal.SIGKILL)
            process.wait(timeout=2)
    from workspace_jobs import JOBS
    result = JOBS.finish(RUN_SCOPE.get(), services=True)
    return {**result, "processes": len(processes)}


def _interrupt_operation() -> dict[str, Any]:
    operation = RUN_SCOPE.get().get("operation_id")
    if not operation:
        raise ValueError("operation scope is required")
    with PROCESS_LOCK:
        # A revoke may reach the bridge just before the exec request. Keep a
        # short-lived marker so that operation cannot start after cancellation.
        now = time.monotonic()
        for key, at in list(INTERRUPTED_OPERATIONS.items()):
            if now - at > 900:
                INTERRUPTED_OPERATIONS.pop(key, None)
        INTERRUPTED_OPERATIONS[operation] = now
        process = OPERATION_PROCESSES.get(operation)
    if process is not None:
        with contextlib.suppress(ProcessLookupError):
            os.killpg(process.pid, signal.SIGTERM)
        try:
            process.wait(timeout=1)
        except subprocess.TimeoutExpired:
            pass
        # The shell can exit on TERM while children in its group ignore it.
        # Finish the group even when waiting for the shell already succeeded.
        with contextlib.suppress(ProcessLookupError):
            os.killpg(process.pid, signal.SIGKILL)
        process.wait(timeout=2)
    from workspace_jobs import JOBS
    jobs = JOBS.interrupt(operation)
    return {"interrupted": True, "processes": int(process is not None), "jobs": jobs}


def _workspace_env(extra: Any = None) -> dict[str, str]:
    if extra is not None and (not isinstance(extra, dict) or not all(isinstance(k, str) and isinstance(v, str) for k, v in extra.items())):
        raise ValueError("env must be an object of string values")
    return {**os.environ, "PATH": f"{DATA_ROOT}/venv/bin:{DATA_ROOT}/npm/bin:" + os.environ.get("PATH", ""), "VIRTUAL_ENV": str(DATA_ROOT / "venv"), "NODE_PATH": f"{DATA_ROOT}/npm/lib/node_modules", "ASSISTANT_WORKDIR": str(_scope_cwd()), "ASSISTANT_SESSION_ID": str(RUN_SCOPE.get().get("session_id", "")), "ASSISTANT_PROJECT_ID": str(RUN_SCOPE.get().get("project_id", "")), "ASSISTANT_RUN_ID": str(RUN_SCOPE.get().get("run_id", "")), **(extra or {})}


def _run_command(argv: list[str], timeout_ms: int = 20_000, *, cwd: Path | None = None, input_text: str | None = None) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        argv,
        check=False,
        capture_output=True,
        text=True,
        errors="replace",
        timeout=timeout_ms / 1000,
        cwd=str(cwd) if cwd else None,
        input=input_text,
        env={**os.environ, "DISPLAY": os.environ.get("DISPLAY", ":99")},
    )


def _image_result(path: Path, *, coordinate_space: str = "1280x800") -> dict[str, Any]:
    if path.stat().st_size > MAX_FILE_BYTES:
        raise ValueError("image exceeds the configured transfer limit")
    mime_type = mimetypes.guess_type(path.name)[0] or "image/png"
    original_size = None
    try:
        from PIL import Image
        with Image.open(path) as image:
            width, height = image.size
            if width * height > MAX_IMAGE_PIXELS:
                raise ValueError("image dimensions exceed the preview budget; resize it with exec")
            if coordinate_space == "file":
                original_size = image.size
                image.draft("RGB", (1280, 1280))
                image.thumbnail((1280, 1280))
                if image.mode in {"RGBA", "LA"} or "transparency" in image.info:
                    rgba = image.convert("RGBA")
                    preview = Image.new("RGB", rgba.size, "white")
                    preview.paste(rgba, mask=rgba.getchannel("A"))
                else:
                    preview = image.convert("RGB")
                output = io.BytesIO()
                preview.save(output, format="JPEG", quality=90)
                raw, mime_type = output.getvalue(), "image/jpeg"
                width, height = preview.size
            else:
                with path.open("rb") as handle:
                    raw = handle.read(MAX_IMAGE_BYTES + 1)
    except ImportError:
        with path.open("rb") as handle:
            raw = handle.read(MAX_IMAGE_BYTES + 1)
        width, height = struct.unpack(">II", raw[16:24]) if len(raw) >= 24 and raw.startswith(b"\x89PNG") else (0, 0)
    if len(raw) > MAX_IMAGE_BYTES:
        raise ValueError("image exceeds the model preview budget; resize it with exec")
    return {
        "mime_type": mime_type,
        "data": base64.b64encode(raw).decode("ascii"),
        "width": width,
        "height": height,
        "path": str(path.resolve().relative_to(DATA_ROOT.resolve())),
        "coordinate_space": coordinate_space,
        **({"original_width": original_size[0], "original_height": original_size[1]} if original_size else {}),
    }
