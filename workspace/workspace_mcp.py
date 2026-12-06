"""Private MCP lifecycle and demand-discovered tools via the official SDK."""
from __future__ import annotations

import asyncio
import contextlib
import contextvars
import hashlib
import json
import queue
import re
import threading
import time
import urllib.parse
import uuid
from typing import Any

from workspace_control import CONTROL_ONLY, stdio_runtime
from workspace_extensions import EXTENSIONS_LOCK, _extension_id, _load_extensions, _save_extensions
from workspace_plugins import extension_allowed
from workspace_runtime import RUN_SCOPE, mark_not_executed, mark_uncertain
from workspace_schema import ToolArgumentError
from workspace_mcp_schema import validate_mcp_arguments, validate_mcp_schema

MAX_DISCOVERED_TOOLS = 6
MAX_DISCOVERY_CANDIDATES = 32
MAX_TOOL_SCHEMA_BYTES = 16 * 1024
MAX_DISCOVERY_BYTES = 64 * 1024
MCP_IDLE_SECONDS = 300
MAX_MCP_CONNECTIONS = 64


def _checked_tool(tool: dict[str, Any]) -> dict[str, Any]:
    value = dict(tool)
    try:
        if len(json.dumps(value.get("parameters"), ensure_ascii=True).encode()) > MAX_TOOL_SCHEMA_BYTES:
            raise ToolArgumentError("unsupported_schema", "$", "schema exceeds 16 KB")
        validate_mcp_schema(value.get("parameters"))
        value.pop("schema_error", None)
    except ToolArgumentError as exc:
        value["schema_error"] = exc.detail
    return value

def _mcp_tool_name(server_id: str, tool_name: str) -> str:
    prefix = "mcp_" + re.sub(r"[^a-zA-Z0-9_]", "_", server_id)[:20] + "_"
    suffix = re.sub(r"[^a-zA-Z0-9_]", "_", tool_name)
    digest = hashlib.sha256((server_id + ":" + tool_name).encode()).hexdigest()[:6]
    return prefix + suffix[:64 - len(prefix) - 7] + "_" + digest


def _mcp_public(config: dict[str, Any]) -> dict[str, Any]:
    result = {key: config.get(key) for key in ("id", "name", "transport", "command", "args", "url", "enabled", "tools", "status", "error", "updated_at")}
    result.update(env_keys=sorted(config.get("env", {})), header_keys=sorted(config.get("headers", {})))
    return result


def _mcp_error(config: dict[str, Any], error: BaseException, http_status: int | None = None) -> str:
    secrets: set[str] = set()
    for mapping in (config.get("env", {}), config.get("headers", {})):
        for value in mapping.values():
            if isinstance(value, str) and value:
                secrets.add(value)
                if match := re.fullmatch(r"Bearer\s+(.+)", value.strip(), re.IGNORECASE):
                    secrets.add(match[1])

    pending, seen, messages = [(error, 0)], set(), []
    truncated = False
    while pending and len(seen) < 32 and len(messages) < 8:
        current, depth = pending.pop()
        if id(current) in seen:
            continue
        seen.add(id(current))
        if isinstance(current, BaseExceptionGroup):
            if depth >= 8:
                truncated = True
                continue
            children = current.exceptions[:8]
            truncated |= len(children) < len(current.exceptions)
            pending.extend((child, depth + 1) for child in reversed(children))
            continue
        message = type(current).__name__ + ": " + (str(current) or "no details")
        for value in sorted(secrets, key=len, reverse=True):
            message = message.replace(value, "[redacted]")
        if len(message) > 600:
            message = message[:600] + "..."
        if message not in messages:
            messages.append(message)
        if current.__cause__ is not None and depth < 8:
            pending.append((current.__cause__, depth + 1))
    if pending or truncated:
        messages.append("additional error details truncated")
    if not messages:
        messages.append(type(error).__name__)
    if http_status is not None:
        messages.insert(0, f"HTTP {http_status}")
    return "; ".join(messages)[:4000]


class _MCPHTTPStatus:
    """Keep only the current RPC's HTTP status, never response bodies or headers."""

    def __init__(self) -> None:
        self.status: int | None = None

    def reset(self) -> None:
        self.status = None

    async def begin(self, request: Any) -> None:
        if request.method == "POST":
            self.reset()

    async def observe(self, response: Any) -> None:
        # Optional GET streams and DELETE cleanup must not mask the RPC's error.
        if response.request.method == "POST":
            self.status = response.status_code if response.status_code >= 400 else None


def save_mcp(args: dict[str, Any], server_id: str | None = None) -> dict[str, Any]:
    with EXTENSIONS_LOCK:
        data = _load_extensions()
        server_id = _extension_id(server_id or args.get("id") or ("server-" + uuid.uuid4().hex[:8]))
        previous = data["mcp"].get(server_id, {})
        config = {**previous, **{key: value for key, value in args.items() if key in {"name", "transport", "command", "args", "url", "enabled"}}, "id": server_id, "updated_at": time.time()}
        for key in ("env", "headers"):
            incoming = args.get(key, {})
            if not isinstance(incoming, dict) or not all(isinstance(k, str) and isinstance(v, str) for k, v in incoming.items()):
                raise ValueError(f"{key} must contain string values")
            config[key] = {**previous.get(key, {}), **{k: v for k, v in incoming.items() if v != ""}}
            cleared = args.get("clear_" + key, [])
            if not isinstance(cleared, list) or not all(isinstance(k, str) for k in cleared):
                raise ValueError(f"clear_{key} must be a list of keys")
            for name in cleared:
                config[key].pop(name, None)
        config.setdefault("name", server_id)
        config.setdefault("transport", "http" if config.get("url") else "stdio")
        config.setdefault("enabled", True)
        config.setdefault("args", [])
        config.setdefault("env", {})
        config.setdefault("headers", {})
        if config["transport"] == "stdio" and not config.get("runtime_uid"):
            # Persist the component identity; changing a token never changes its
            # private filesystem owner. Allocate outside normal image user IDs.
            used = {item.get("runtime_uid") for item in data["mcp"].values()}
            uid = 20_000 + int(hashlib.sha256(server_id.encode()).hexdigest()[:7], 16)
            while uid in used:
                uid += 1
            config["runtime_uid"] = uid
        if config["transport"] not in {"stdio", "http"}:
            raise ValueError("transport must be stdio or http")
        if config["transport"] == "stdio" and not isinstance(config.get("command"), str):
            raise ValueError("stdio MCP requires command")
        if config["transport"] == "http" and urllib.parse.urlsplit(config.get("url", "")).scheme not in {"http", "https"}:
            raise ValueError("HTTP MCP requires an http or https URL")
        if not isinstance(config["args"], list) or not all(isinstance(value, str) for value in config["args"]):
            raise ValueError("args must be a list of strings")
        for name in ("env", "headers"):
            if not isinstance(config[name], dict) or not all(isinstance(k, str) and isinstance(v, str) for k, v in config[name].items()):
                raise ValueError(f"{name} must contain string values")
        connection_keys = ("transport", "command", "args", "env", "url", "headers")
        if not previous or any(config.get(key) != previous.get(key) for key in connection_keys):
            config["status"], config["error"], config["tools"] = "untested", "", []
        data["mcp"][server_id] = config
        _save_extensions(data)
    MCP.close(server_id)
    return _mcp_public(config)


class MCPConnection:
    """Keep the official SDK's transport and subprocess alive on one async task."""

    def __init__(self, config: dict[str, Any]) -> None:
        self.config = config
        self.jobs: queue.Queue[tuple[str, dict[str, Any], threading.Event, list[Any]]] = queue.Queue()
        self.ready = threading.Event()
        self.tools: list[dict[str, Any]] = []
        self.error = ""
        self.state_lock = threading.Lock()
        self.last_used = time.monotonic()
        self.busy = 0
        self.closing = False
        call_context = contextvars.copy_context()
        self.thread = threading.Thread(target=lambda: call_context.run(asyncio.run, self._loop()), name=f"mcp-{config['id']}", daemon=True)
        self.thread.start()

    async def _loop(self) -> None:
        http_status = _MCPHTTPStatus()
        try:
            from mcp import Client, StdioServerParameters
            from mcp.client.streamable_http import streamable_http_client
            async with contextlib.AsyncExitStack() as stack:
                if self.config["transport"] == "stdio":
                    command, args, env, cwd = stdio_runtime(self.config)
                    target = StdioServerParameters(command=command, args=args, env=env, cwd=cwd)
                else:
                    import httpx2
                    http = await stack.enter_async_context(httpx2.AsyncClient(
                        headers=self.config.get("headers", {}), timeout=60, follow_redirects=True,
                        event_hooks={"request": [http_status.begin], "response": [http_status.observe]},
                    ))
                    target = streamable_http_client(self.config["url"], http_client=http)
                client = await stack.enter_async_context(Client(target, read_timeout_seconds=60))
                cursor = None
                for _ in range(20):
                    listing = await client.list_tools(cursor=cursor)
                    for tool in listing.tools:
                        raw = tool.model_dump(mode="json", by_alias=True)
                        # Annotations remain visible to the administrator, but an
                        # untrusted server cannot grant itself scheduler safety.
                        self.tools.append(_checked_tool({"name": raw["name"], "description": raw.get("description", ""), "parameters": raw.get("inputSchema", {"type": "object", "properties": {}}), "annotations": raw.get("annotations")}))
                    cursor = listing.next_cursor
                    if not cursor:
                        break
                if cursor:
                    raise ValueError("MCP catalog exceeds 20 pages; the server must narrow its advertised catalog")
                self.ready.set()
                while True:
                    name, args, done, result = await asyncio.to_thread(self.jobs.get)
                    http_status.reset()
                    if name == "__close__":
                        done.set()
                        return
                    try:
                        called = await client.call_tool(name, args, read_timeout_seconds=120)
                        payload = called.model_dump(mode="json", by_alias=True)
                        blocks = payload.get("content", [])
                        payload["text"] = "\n".join(block.get("text", "") for block in blocks if block.get("type") == "text")
                        image = next((block for block in blocks if block.get("type") == "image"), None)
                        if image:
                            payload["image"] = {"mime_type": image.get("mimeType", "image/png"), "data": image.get("data", ""), "coordinate_space": "mcp"}
                            payload["content"] = [{key: value for key, value in block.items() if key != "data"} if block.get("type") == "image" else block for block in blocks]
                        result.append(payload)
                    except Exception as exc:
                        err = RuntimeError(_mcp_error(self.config, exc, http_status.status))
                        rpc_code = getattr(getattr(exc, "error", None), "code", None)
                        is_client_http_refusal = http_status.status in {400, 401, 403, 404, 405, 413, 415, 422, 429}
                        is_protocol_refusal = rpc_code in (-32600, -32601, -32602)
                        if not is_client_http_refusal and not is_protocol_refusal:
                            mark_uncertain(err)
                        result.append(err)
                    finally:
                        done.set()
        except BaseException as exc:
            self.error = _mcp_error(self.config, exc, http_status.status)
            self.ready.set()
        finally:
            while not self.jobs.empty():
                _, _, done, result = self.jobs.get_nowait()
                result.append(mark_not_executed(RuntimeError(self.error or "MCP connection closed")))
                done.set()

    def wait_ready(self) -> None:
        if not self.ready.wait(60):
            raise mark_not_executed(TimeoutError("MCP initialization timed out"))
        if self.error:
            raise mark_not_executed(RuntimeError(self.error))
        if not self.thread.is_alive():
            raise mark_not_executed(RuntimeError("MCP connection is closed"))

    def call(self, name: str, args: dict[str, Any]) -> dict[str, Any]:
        if not CONTROL_ONLY:
            raise mark_not_executed(PermissionError("MCP invocation belongs to plugin control"))
        with self.state_lock:
            if self.closing:
                raise mark_not_executed(RuntimeError("MCP connection is closing"))
            self.busy += 1
        try:
            self.wait_ready()
            done, result = threading.Event(), []
            self.jobs.put((name, args, done, result))
            if not done.wait(125):
                raise mark_uncertain(TimeoutError("MCP tool call timed out"))
            if not result:
                raise mark_uncertain(RuntimeError("MCP connection closed before a result"))
            if isinstance(result[0], BaseException):
                raise result[0]
            return result[0]
        finally:
            with self.state_lock:
                self.busy -= 1
                self.last_used = time.monotonic()

    def close(self) -> None:
        with self.state_lock:
            if self.closing:
                return
            self.closing = True
        self.jobs.put(("__close__", {}, threading.Event(), []))

    def available_for_eviction(self, now: float, idle: float) -> bool:
        with self.state_lock:
            return self.busy == 0 and self.ready.is_set() and now - self.last_used >= idle

    def touch(self) -> None:
        with self.state_lock:
            self.last_used = time.monotonic()


class MCPRuntime:
    def __init__(self) -> None:
        self.connections: dict[str, tuple[str, MCPConnection]] = {}
        self.lock = threading.RLock()
        self.stopping = threading.Event()
        self.reaper: threading.Thread | None = None

    def _prune(self, now: float) -> None:
        for key, (_, connection) in list(self.connections.items()):
            if not connection.thread.is_alive() or connection.available_for_eviction(now, MCP_IDLE_SECONDS):
                self.connections.pop(key)
                connection.close()

    def _reap(self) -> None:
        while not self.stopping.wait(30):
            with self.lock:
                self._prune(time.monotonic())

    @contextlib.contextmanager
    def borrowed(self, config: dict[str, Any]):
        # Admission and reservation are atomic with eviction. A just-discovered
        # client cannot be closed between lookup and its first call.
        with self.lock:
            connection = self.connection(config)
            with connection.state_lock:
                connection.busy += 1
        try:
            yield connection
        finally:
            with connection.state_lock:
                connection.busy -= 1
                connection.last_used = time.monotonic()

    def connection(self, config: dict[str, Any]) -> MCPConnection:
        if not CONTROL_ONLY:
            raise mark_not_executed(PermissionError("MCP transport belongs to plugin control"))
        fingerprint = json.dumps({key: config.get(key) for key in ("transport", "command", "args", "env", "url", "headers", "enabled")}, sort_keys=True)
        with self.lock:
            if self.reaper is None:
                self.reaper = threading.Thread(target=self._reap, name="mcp-idle", daemon=True)
                self.reaper.start()
            self._prune(time.monotonic())
            existing = self.connections.get(config.get("connection_id",config["id"]))
            if existing and existing[0] == fingerprint and existing[1].thread.is_alive() and not existing[1].error and not existing[1].closing:
                existing[1].touch()
                return existing[1]
            if existing:
                self.connections.pop(config.get("connection_id", config["id"]))
                existing[1].close()
            if len(self.connections) >= MAX_MCP_CONNECTIONS:
                candidates = [(connection.last_used, key) for key, (_, connection) in self.connections.items()
                              if connection.available_for_eviction(time.monotonic(), 0)]
                if not candidates:
                    raise mark_not_executed(RuntimeError("all MCP connection slots are busy"))
                _, oldest = min(candidates)
                self.connections.pop(oldest)[1].close()
            connection = MCPConnection(config)
            self.connections[config.get("connection_id",config["id"])] = (fingerprint, connection)
            return connection

    def close(self, server_id: str) -> None:
        with self.lock:
            for key in [key for key in self.connections if key == server_id or key.startswith(server_id + ":")]:
                existing = self.connections.pop(key)
                existing[1].close()

    def close_all(self) -> None:
        self.stopping.set()
        with self.lock:
            connections = [entry[1] for entry in self.connections.values()]
            self.connections.clear()
        for connection in connections:
            connection.close()
        deadline = time.monotonic() + 3
        for connection in connections:
            connection.thread.join(max(0, deadline - time.monotonic()))

    def definitions(self, names: set[str] | None = None) -> list[dict[str, Any]]:
        definitions = []
        configs = _load_extensions()["mcp"]
        with self.lock:
            removed = {key for key in self.connections if key.split(":",1)[0] not in configs}
        for server_id in removed:
            self.close(server_id)
        for server_id, config in sorted(configs.items()):
            if not config.get("enabled", True):
                self.close(server_id)
                continue
            if not extension_allowed("mcp", server_id):
                continue
            for tool in config.get("tools", []):
                name = _mcp_tool_name(server_id, tool["name"])
                if names is not None and name not in names:
                    continue
                checked = _checked_tool(tool)
                if "schema_error" in checked:
                    continue
                # Missing execution attributes mean conservative serial calls.
                definitions.append({"name": name, "description": f"[{config.get('name', server_id)}] {str(tool.get('description', ''))[:1200]}", "parameters": tool["parameters"]})
        return definitions

    def definition(self, name: str) -> dict[str, Any] | None:
        return next(iter(self.definitions({name})), None)

    def search(self, args: dict[str, Any]) -> dict[str, Any]:
        query = args.get("query", "").strip().casefold()
        words = set(re.findall(r"[^\W_]+", query)) - {"the", "a", "an", "to", "for", "and", "with", "tool", "tools"}
        candidates, unsupported = [], []
        # Discovery reads already tested metadata only. It never launches a
        # subprocess or connects to the extension merely to find a tool.
        for server_id, config in sorted(_load_extensions()["mcp"].items()):
            if not config.get("enabled", True) or not extension_allowed("mcp", server_id):
                continue
            for tool in config.get("tools", []):
                name = _mcp_tool_name(server_id, tool["name"])
                label = str(config.get("name", server_id)) + " " + tool["name"]
                description = str(tool.get("description", ""))[:1200]
                score = sum(4 * (word in label.casefold()) + (word in description.casefold()) for word in words)
                if words and not score:
                    continue
                candidates.append((-score, name, {"name": name, "description": f"[{config.get('name', server_id)}] {description}", "parameters": tool.get("parameters")}))
        candidates.sort(key=lambda item: (item[0], item[1]))
        limit = min(MAX_DISCOVERED_TOOLS, int(args.get("limit", MAX_DISCOVERED_TOOLS)))
        offset = max(0, int(args.get("offset", 0)))
        selected, size, consumed = [], 0, offset
        for _, name, definition in candidates[offset:offset + MAX_DISCOVERY_CANDIDATES]:
            checked = _checked_tool(definition)
            if "schema_error" in checked:
                consumed += 1
                if len(unsupported) < 6:
                    unsupported.append({"name": name, "error": checked["schema_error"]})
                continue
            encoded = len(json.dumps(definition, ensure_ascii=True).encode())
            if size + encoded > MAX_DISCOVERY_BYTES:
                break
            selected.append(definition)
            consumed += 1
            size += encoded
            if len(selected) >= limit:
                break
        more = consumed < len(candidates)
        return {"tools": selected, "matched": len(candidates), "truncated": more,
                "next_offset": consumed if more else None, "unsupported": unsupported}

    def call(self, name: str, args: dict[str, Any]) -> dict[str, Any]:
        for server_id, config in _load_extensions()["mcp"].items():
            if config.get("enabled", True) and extension_allowed("mcp", server_id):
                for tool in config.get("tools", []):
                    if _mcp_tool_name(server_id, tool["name"]) == name:
                        validate_mcp_arguments(name, tool["parameters"], args)
                        scope = RUN_SCOPE.get()
                        if scope.get("session_id"):
                            config = {**config, "connection_id": server_id + ":" + scope.get("user_id", "") + ":" + scope["session_id"]}
                        with self.borrowed(config) as connection:
                            return connection.call(tool["name"], args)
        raise mark_not_executed(ValueError("MCP tool is unavailable or disabled"))

    def test(self, server_id: str) -> dict[str, Any]:
        config = _load_extensions()["mcp"].get(server_id)
        if not config:
            raise ValueError("MCP server does not exist")
        try:
            with self.borrowed(config) as connection:
                connection.wait_ready()
                result = {"ok": True, "tools": connection.tools, "error": ""}
        except Exception as exc:
            result = {"ok": False, "tools": [], "error": _mcp_error(config, exc)}
        with EXTENSIONS_LOCK:
            data = _load_extensions()
            if server_id in data["mcp"]:
                data["mcp"][server_id].update(tools=result["tools"], status="connected" if result["ok"] else "error", error=result["error"])
                _save_extensions(data)
        return result


MCP = MCPRuntime()
