#!/usr/bin/env python3
"""Cross-platform local WebSocket bridge for Sub-In Connect MCP servers (fork of snapgent-connector)."""

import asyncio
import inspect
import contextlib
import json
import logging
import os
import re
import secrets
import signal
import socket
import subprocess
import sys
import time
from http import HTTPStatus
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple
from urllib.parse import urlsplit

try:
    import websockets
except ImportError:
    websockets = None

from ai_gateway import AIGateway, start_http_gateway
from native_host import install_native_host, run_native_host_loop
from snapgent_security import (
    DEFAULT_APPROVER_TOKEN_PATH,
    DEFAULT_TOKEN_PATH,
    PINNED_EXTENSION_ID,
    WS_SUBPROTOCOL,
    FILES_SERVER,
    call_meta,
    gate_tool_call,
    compute_args_hash,
    ensure_approver_token,
    ensure_auth_token,
    extract_token_with_source,
    is_allowed_host,
    is_allowed_origin,
    load_security_config,
    mode_auto_approves,
    normalize_approval_mode,
    redact_secrets,
    rotate_tokens,
    verify_ws_credential,
)


if getattr(sys, "frozen", False):
    # PyInstaller build: config.json and logs live next to the .exe, not in the temp extraction dir.
    ROOT = Path(sys.executable).resolve().parent
else:
    ROOT = Path(__file__).resolve().parent
CONFIG_PATH = ROOT / "config.json"
LOG_PATH = ROOT / "logs" / "bridge_debug.log"
HOST = "127.0.0.1"
HOSTS = ["127.0.0.1", "::1"]
STREAM_HOST = "127.0.0.1"
PORT = int(os.environ.get("ZS_BRIDGE_PORT", "17613"))
HTTP_PORT = int(os.environ.get("ZS_GATEWAY_PORT", str(PORT + 1)))
MCP_PROTOCOL_VERSION = "2024-11-05"
BRIDGE_VERSION = "3.12.0"
MAX_LOG_CHARS = 1000
MAX_CONCURRENT_REQUESTS = 32
BIG_PAYLOAD_THREAD_BYTES = 256 * 1024
REJECT_LOG_WINDOW_S = 300.0
_QUIET_STDOUT = False

# Live progress channel: GET /events (SSE) + GET /status on a plain HTTP port next to
# the websocket, so any consumer (curl, browser, an API wrapper) can watch what the
# bridge is doing while a tool call is still running instead of waiting for the result.
# PORT + 1 is the fork's AI gateway (ZS_GATEWAY_PORT), so the live view sits on PORT + 2.
STREAM_PORT = int(os.environ.get("ZS_BRIDGE_STREAM_PORT", str(PORT + 2)))
STREAM_BACKLOG = 200

# WebSocket origin policy. A browser always sends an Origin header on the handshake, so
# without a check any page the user has open could connect to ws://127.0.0.1:PORT and
# run MCP tools, including run_command and write_file through the VS Code server. Only
# extension origins are accepted. Requests without an Origin (CLI clients, tests,
# native apps) are allowed because they are not cross-site browser requests.
EXTRA_ORIGINS = tuple(
    origin.strip().lower()
    for origin in os.environ.get("ZS_BRIDGE_EXTRA_ORIGINS", "").split(",")
    if origin.strip()
)


def _origin_allowed(origin: Optional[str]) -> bool:
    """True for an absent Origin (CLI / native clients) or a browser-extension origin.

    Delegates to ``snapgent_security.is_allowed_origin`` so the bridge has one origin
    policy (extension-ID pinning, SNAPGENT_ALLOWED_ORIGINS) plus the upstream
    ``ZS_BRIDGE_EXTRA_ORIGINS`` escape hatch. Token auth still applies on top.
    """
    return is_allowed_origin(origin, allowed_origins=EXTRA_ORIGINS or None, allow_empty=True)


def _websocket_origin(websocket: Any) -> Optional[str]:
    request = getattr(websocket, "request", None)
    headers = getattr(request, "headers", None)
    if headers is None:
        return None
    try:
        return headers.get("Origin")
    except Exception:
        return None


# Self-contained live view served at "/" on the stream port. Kept as one small
# string so the bridge still has no template/build dependency: it renders the
# SAME frames /events already streams (event, tool, ms, chars/tok) plus a
# /status poll for the "running now" elapsed time.
INDEX_HTML = """<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<title>Sub-In Connect bridge · live</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>
 :root{color-scheme:dark}
 body{margin:0;background:#0b1020;color:#e6e6ea;font:13px/1.45 ui-sans-serif,"Segoe UI",sans-serif}
 header{display:flex;align-items:center;gap:12px;padding:14px 18px;border-bottom:1px solid #1e2a45;position:sticky;top:0;background:#0b1020}
 h1{font-size:14px;margin:0;font-weight:700;letter-spacing:.2px}
 .dot{width:8px;height:8px;border-radius:50%;background:#34d399;box-shadow:0 0 8px #34d399}
 .dot.busy{background:#fb7185;box-shadow:0 0 8px #fb7185}
 .muted{color:#8a8f9a}
 .mono{font-variant-numeric:tabular-nums;font-family:ui-monospace,SFMono-Regular,Menlo,monospace}
 #now{padding:12px 18px;border-bottom:1px solid #1e2a45}
 #now .row{display:flex;justify-content:space-between;gap:12px;padding:3px 0}
 table{width:100%;border-collapse:collapse}
 th,td{text-align:left;padding:6px 18px;border-bottom:1px solid #141d33;white-space:nowrap}
 th{color:#8a8f9a;font-weight:600;font-size:11px;text-transform:uppercase;letter-spacing:.6px}
 tr.start td:nth-child(2){color:#93c5fd}
 tr.end td:nth-child(2){color:#34d399}
 tr.end.bad td:nth-child(2){color:#ef6b6b}
 td.cmd{max-width:46vw;overflow:hidden;text-overflow:ellipsis}
</style></head><body>
<header><span class="dot" id="dot"></span><h1>Sub-In Connect bridge</h1>
 <span class="muted mono" id="meta">connecting…</span></header>
<div id="now"><div class="row muted"><span>running now</span><span class="mono" id="queue">0</span></div><div id="busy"></div></div>
<table><thead><tr><th>time</th><th>event</th><th>tool</th><th>ms</th><th>tok</th><th>detail</th></tr></thead>
<tbody id="rows"></tbody></table>
<script>
const rows=document.getElementById('rows'), dot=document.getElementById('dot'),
      meta=document.getElementById('meta'), busy=document.getElementById('busy'),
      queue=document.getElementById('queue');
const esc=(s)=>String(s==null?'':s).replace(/[&<>"]/g,(c)=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
function add(f){
  const tr=document.createElement('tr');
  const bad=f.ok===false||f.error;
  tr.className=(f.event==='tool_start'?'start':f.event==='tool_end'?'end':'')+(bad?' bad':'');
  const t=new Date((f.at||Date.now()/1000)*1000).toLocaleTimeString();
  const detail=f.error||f.detail||f.phase||f.server||(f.chars!=null?f.chars+' chars':'');
  tr.innerHTML='<td class="mono muted">'+t+'</td><td>'+esc(f.event)+'</td><td class="cmd">'+esc(f.tool||'')+
    '</td><td class="mono">'+(f.ms!=null?esc(f.ms):'')+'</td><td class="mono">'+(f.tok!=null?esc(f.tok):'')+
    '</td><td class="cmd muted">'+esc(detail)+'</td>';
  rows.prepend(tr);
  while(rows.children.length>200) rows.lastChild.remove();
}
async function poll(){
  try{
    const s=await (await fetch('/status',{cache:'no-store'})).json();
    meta.textContent='v'+(s.version||'?')+' · seq '+s.seq+' · '+s.subscribers+' subscriber(s)';
    queue.textContent=s.queue;
    dot.className='dot'+(s.queue?' busy':'');
    busy.innerHTML=(s.busy||[]).map(b=>'<div class="row"><span>'+esc(b.tool||'?')+
      '</span><span class="mono">'+(((b.elapsed_ms||0)/1000).toFixed(1))+'s</span></div>').join('')
      ||'<div class="row muted"><span>idle</span><span></span></div>';
  }catch(e){ meta.textContent='bridge unreachable'; dot.className='dot busy'; }
}
const es=new EventSource('/events');
es.onmessage=()=>{};
['tool_start','tool_end','tool_loading','stream','stall'].forEach(n=>es.addEventListener(n,e=>{
  try{ add(Object.assign({event:n},JSON.parse(e.data))); }catch(_){}
}));
poll(); setInterval(poll,1000);
</script></body></html>"""
# Transport-level replay guard. Two live extension instances can share this bridge
# (the daily Chrome and the CDP test Chrome both load the same unpacked folder), and
# a stale instance keeps re-sending one identical call - measured: the same
# `list_dir` every 30-40 s for over an hour because that process still runs the old
# bundle in memory. Re-running it cannot yield new information, so an identical call
# that arrives AGAIN right after itself is answered from the previous result.
# Deliberately narrow: only a consecutive repeat (list_dir -> write_file -> list_dir
# is never suppressed) and only within this window.
DUPLICATE_CALL_TTL = 300.0

# A caller that sends no turn id cannot be answered from the long cache: a repeat
# may be deliberate new work, and only the caller knows. But a byte-identical call
# that arrives seconds apart is a re-render replay, not a new request: the page
# re-dispatches the same DOM chip, and an extension that predates the turn threading
# (or the workspace probe, which never carries a turn) re-sends the identical call
# over and over. Running that again multiplies turns in a long chat and is one of
# the ways such a chat hits provider rate limits, so a turnless repeat is answered
# from the previous result - but only inside this short window. After it, the call
# is real work again, which keeps an intentional repeat honest.
TURNLESS_REPLAY_TTL = 5.0

LOG_PATH.parent.mkdir(parents=True, exist_ok=True)
logging.basicConfig(
    filename=str(LOG_PATH),
    level=logging.INFO,
    format="%(asctime)s %(message)s",
    datefmt="%Y-%m-%d %H:%M:%S",
)


def log(message: str) -> None:
    logging.info(message)
    if not _QUIET_STDOUT:
        print(message, flush=True)


def _json_line(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def _parse_version_tuple(version_str: str) -> Tuple[int, ...]:
    parts: List[int] = []
    for raw in str(version_str or "").split("."):
        m = re.match(r"^(\d+)", raw.strip())
        if not m:
            break
        parts.append(int(m.group(1)))
    return tuple(parts)


class MCPServer:
    def __init__(self, server_id: str, config: Dict[str, Any]) -> None:
        self.server_id = server_id
        self.config = config
        self.process: Optional[asyncio.subprocess.Process] = None
        self.tools: List[Dict[str, Any]] = []
        self._next_id = 1
        self._pending: Dict[int, asyncio.Future] = {}
        self._write_lock = asyncio.Lock()
        self._reader_task: Optional[asyncio.Task] = None
        self._stderr_task: Optional[asyncio.Task] = None
        self._start_lock = asyncio.Lock()
        self.error: Optional[str] = None
        self.ready = False

    @property
    def alive(self) -> bool:
        reader_dead = bool(self._reader_task and self._reader_task.done())
        return bool(self.process and self.process.returncode is None and not reader_dead)

    async def start(self) -> bool:
        async with self._start_lock:
            if self.alive and self.ready:
                return True
            await self.stop()
            command = self.config.get("command")
            args = self.config.get("args", [])
            if not isinstance(command, str) or not command.strip():
                self.error = "MCP server command is missing."
                log(f"[{self.server_id}] {self.error}")
                return False
            if not isinstance(args, list) or not all(isinstance(arg, str) for arg in args):
                self.error = "MCP server args must be an array of strings."
                log(f"[{self.server_id}] {self.error}")
                return False

            env = os.environ.copy()
            server_env = self.config.get("env", {})
            if not isinstance(server_env, dict):
                self.error = "MCP server env must be an object."
                log(f"[{self.server_id}] {self.error}")
                return False
            env.update({str(key): str(value) for key, value in server_env.items()})
            try:
                self.process = await asyncio.create_subprocess_exec(
                    command,
                    *args,
                    cwd=str(ROOT),
                    env=env,
                    stdin=asyncio.subprocess.PIPE,
                    stdout=asyncio.subprocess.PIPE,
                    stderr=asyncio.subprocess.PIPE,
                    limit=128 * 1024 * 1024,
                )
            except (OSError, ValueError) as error:
                self.error = str(error)
                log(f"[{self.server_id}] failed to launch: {self.error}")
                return False

            self.tools = []
            self.error = None
            self._reader_task = asyncio.create_task(self._read_stdout())
            self._stderr_task = asyncio.create_task(self._read_stderr())
            try:
                await self._request(
                    "initialize",
                    {
                        "protocolVersion": MCP_PROTOCOL_VERSION,
                        "capabilities": {},
                        "clientInfo": {"name": "snapgent-bridge", "version": BRIDGE_VERSION},
                    },
                    timeout=30,
                )
                await self._notify("notifications/initialized")
                result = await self._request("tools/list", {}, timeout=30)
                raw_tools = result.get("tools", []) if isinstance(result, dict) else []
                if not isinstance(raw_tools, list):
                    raise RuntimeError("MCP tools/list returned an invalid tool list.")
                self.tools = [
                    tool for tool in raw_tools
                    if isinstance(tool, dict) and isinstance(tool.get("name"), str)
                ]
                self.ready = True
                log(f"[{self.server_id}] MCP server up ({len(self.tools)} tools advertised)")
                return True
            except (asyncio.TimeoutError, RuntimeError, OSError, ValueError) as error:
                self.error = str(error)
                log(f"[{self.server_id}] MCP startup failed: {self.error}")
                await self.stop()
                return False

    async def stop(self) -> None:
        process = self.process
        self.process = None
        self.tools = []
        self.ready = False
        for task in (self._reader_task, self._stderr_task):
            if task and not task.done():
                task.cancel()
        tasks = [task for task in (self._reader_task, self._stderr_task) if task]
        self._reader_task = None
        self._stderr_task = None
        for future in self._pending.values():
            if not future.done():
                future.set_exception(RuntimeError(f"{self.server_id} MCP server stopped."))
        self._pending.clear()
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)
        if not process or process.returncode is not None:
            return
        if process.stdin:
            try:
                process.stdin.close()
            except (BrokenPipeError, OSError):
                pass
        try:
            await asyncio.wait_for(process.wait(), timeout=2)
        except asyncio.TimeoutError:
            process.terminate()
            try:
                await asyncio.wait_for(process.wait(), timeout=2)
            except asyncio.TimeoutError:
                process.kill()
                await process.wait()

    async def _send(self, payload: Dict[str, Any]) -> None:
        process = self.process
        if not process or process.returncode is not None or not process.stdin:
            raise RuntimeError(f"{self.server_id} MCP server is offline.")
        data = (_json_line(payload) + "\n").encode("utf-8")
        async with self._write_lock:
            process.stdin.write(data)
            await process.stdin.drain()

    async def _request(
        self, method: str, params: Dict[str, Any], timeout: float = 30
    ) -> Any:
        request_id = self._next_id
        self._next_id += 1
        future = asyncio.get_running_loop().create_future()
        self._pending[request_id] = future
        try:
            await self._send(
                {
                    "jsonrpc": "2.0",
                    "id": request_id,
                    "method": method,
                    "params": params,
                }
            )
            response = await asyncio.wait_for(future, timeout=timeout)
        finally:
            self._pending.pop(request_id, None)
        if "error" in response:
            detail = response["error"]
            if isinstance(detail, dict):
                raise RuntimeError(str(detail.get("message") or detail))
            raise RuntimeError(str(detail))
        return response.get("result")

    async def _notify(self, method: str, params: Optional[Dict[str, Any]] = None) -> None:
        await self._send(
            {
                "jsonrpc": "2.0",
                "method": method,
                "params": params or {},
            }
        )

    async def call_tool(
        self, tool_name: str, arguments: Dict[str, Any], timeout: float, meta: Optional[Dict[str, Any]] = None
    ) -> Dict[str, Any]:
        if not self.alive:
            raise RuntimeError(self.error or f"{self.server_id} MCP server is offline.")
        params = {"name": tool_name, "arguments": arguments}
        if meta:
            params["_meta"] = meta
        result = await self._request("tools/call", params, timeout=timeout)
        return result if isinstance(result, dict) else {"content": [{"text": str(result)}]}

    async def judge(self, tool_name: str, arguments: Dict[str, Any]) -> Optional[Dict[str, Any]]:
        """How a "files" server rates a call before it runs. None: it is another program and knows no such question.

        An error is no reason to ask the user. The call goes on without an approval, and the server,
        which judges again, answers with what is wrong.
        """
        try:
            return await self._request("snapgent/judge", {"name": tool_name, "arguments": arguments}, timeout=60)
        except RuntimeError as error:
            return None if "Method not found" in str(error) else {"level": "error"}
        except (asyncio.TimeoutError, OSError):
            return {"level": "error"}

    async def _read_stdout(self) -> None:
        process = self.process
        if not process or not process.stdout:
            return
        try:
            while True:
                try:
                    line = await process.stdout.readline()
                except ValueError:
                    # Response line exceeded the stream limit. Discard the rest of it,
                    # fail waiting requests with a clear error, and keep the server alive.
                    log(f"[{self.server_id}] MCP response exceeded the buffer limit; discarding it.")
                    while True:
                        chunk = await process.stdout.read(1024 * 1024)
                        if not chunk or b"\n" in chunk:
                            break
                    for future in list(self._pending.values()):
                        if not future.done():
                            future.set_exception(
                                RuntimeError(
                                    f"{self.server_id} MCP response was too large (over 128 MB). "
                                    "Request a smaller range or fewer items."
                                )
                            )
                    continue
                if not line:
                    break
                try:
                    if len(line) > BIG_PAYLOAD_THREAD_BYTES:
                        message = await asyncio.to_thread(lambda raw=line: json.loads(raw.decode("utf-8")))
                    else:
                        message = json.loads(line.decode("utf-8"))
                except (UnicodeDecodeError, json.JSONDecodeError):
                    log(f"[{self.server_id}] ignored non-JSON MCP stdout.")
                    continue
                request_id = message.get("id")
                if isinstance(request_id, int):
                    future = self._pending.get(request_id)
                    if future and not future.done():
                        future.set_result(message)
        except asyncio.CancelledError:
            raise
        except (ValueError, asyncio.LimitOverrunError) as error:
            log(f"[{self.server_id}] MCP stdout read failed: {error}")
        finally:
            if self.process is process and process.returncode is None:
                log(f"[{self.server_id}] MCP stdout closed.")
                for future in self._pending.values():
                    if not future.done():
                        future.set_exception(RuntimeError(f"{self.server_id} MCP server disconnected."))

    async def _read_stderr(self) -> None:
        process = self.process
        if not process or not process.stderr:
            return
        try:
            while True:
                line = await process.stderr.readline()
                if not line:
                    break
                text = line.decode("utf-8", errors="replace").strip()
                if text:
                    log(f"[{self.server_id}] stderr: {text[:MAX_LOG_CHARS]}")
        except asyncio.CancelledError:
            raise


class EventHub:
    """Fan-out of bridge progress frames to HTTP (SSE) and websocket consumers.

    Nothing here changes the tool result path: a frame is advisory only, so a slow or
    absent subscriber can never block or fail a tool call.
    """

    def __init__(self, backlog: int = STREAM_BACKLOG) -> None:
        self._backlog = backlog
        self._recent: List[Dict[str, Any]] = []
        self._subs: set = set()
        self._seq = 0
        self._busy: Dict[str, Dict[str, Any]] = {}

    def snapshot(self) -> Dict[str, Any]:
        # elapsed_ms is computed HERE, not stored: a consumer polling /status gets
        # a live "how long has this been running" number without doing clock math
        # against a `started` epoch it may render in another timezone.
        now = time.time()
        busy = []
        for entry in self._busy.values():
            row = dict(entry)
            started = row.get("started")
            if isinstance(started, (int, float)):
                row["elapsed_ms"] = int((now - started) * 1000)
            busy.append(row)
        return {
            "seq": self._seq,
            "queue": len(self._busy),
            "busy": busy,
            "subscribers": len(self._subs),
        }

    def publish(self, event: str, **payload: Any) -> Dict[str, Any]:
        self._seq += 1
        frame = {"seq": self._seq, "at": time.time(), "event": event, **payload}
        self._recent.append(frame)
        if len(self._recent) > self._backlog:
            del self._recent[: len(self._recent) - self._backlog]
        for queue in list(self._subs):
            try:
                queue.put_nowait(frame)
            except asyncio.QueueFull:
                # A stalled reader loses frames; it must never stall the bridge.
                pass
        return frame

    def begin(self, call_id: Any, tool: Optional[str], **extra: Any) -> Dict[str, Any]:
        entry = {"id": call_id, "tool": tool, "started": time.time(), **extra}
        self._busy[str(call_id)] = entry
        return self.publish("tool_start", **entry)

    def end(self, call_id: Any, ok: bool = True, **extra: Any) -> Dict[str, Any]:
        entry = self._busy.pop(str(call_id), {})
        started = entry.get("started", time.time())
        # Tokens are an ESTIMATE of the result text (chars/4): the bridge has no
        # tokenizer and the number is informational, not billed usage.
        chars = extra.get("chars")
        if isinstance(chars, int) and chars >= 0 and "tok" not in extra:
            extra["tok"] = chars // 4
        frame = {
            "id": call_id,
            "tool": entry.get("tool"),
            "ok": bool(ok),
            "ms": int((time.time() - started) * 1000),
            **extra,
        }
        return self.publish("tool_end", **frame)

    def busy_for(self, call_id: Any) -> Optional[Dict[str, Any]]:
        return self._busy.get(str(call_id))

    @contextlib.asynccontextmanager
    async def subscribe(self, since: int = 0):
        queue: asyncio.Queue = asyncio.Queue(maxsize=1024)
        for frame in self._recent:
            if frame["seq"] > since:
                try:
                    queue.put_nowait(frame)
                except asyncio.QueueFull:
                    break
        self._subs.add(queue)
        try:
            yield queue
        finally:
            self._subs.discard(queue)


class Bridge:
    def __init__(
        self,
        auth_token: Optional[str] = None,
        token_path: Optional[Path] = None,
        approver_token: Optional[str] = None,
        approver_token_path: Optional[Path] = None,
    ) -> None:
        self.servers: Dict[str, MCPServer] = {}
        self.clients = set()
        self._client_meta: Dict[Any, Dict[str, Any]] = {}
        self._client_lock = asyncio.Lock()
        self._catalog: List[Dict[str, Any]] = []
        self._last_studio: Optional[bool] = None
        self.hub = EventHub()
        # Replay guard state, keyed by a monotonic per-connection token instead of
        # id(websocket): the interpreter reuses an object id after a disconnect, and
        # an entry keyed by it would answer a later, unrelated connection.
        self._last_calls: Dict[int, Dict[str, Any]] = {}
        self._client_tokens: Dict[int, int] = {}
        self._next_client_token = 0
        self._browser_pending: Dict[str, asyncio.Future] = {}
        self._browser_pending_clients: Dict[str, Any] = {}
        self._pending_approvals: Dict[str, Dict[str, Any]] = {}
        self._insomnia_cmd = Path(
            os.environ.get(
                "INSOMNIA_WIN_CMD",
                str(Path.home() / "Documents" / "Insomnia-Windows" / "insomnia.cmd"),
            )
        )
        self._insomnia_auto_enabled = True
        self._insomnia_active_refs = 0
        self._insomnia_lock = asyncio.Lock()
        self.token_path = token_path or DEFAULT_TOKEN_PATH
        if approver_token_path is not None:
            self.approver_token_path = approver_token_path
        elif token_path is not None:
            self.approver_token_path = Path(token_path).with_name("approver-token")
        else:
            self.approver_token_path = DEFAULT_APPROVER_TOKEN_PATH
        self.auth_token = ensure_auth_token(token_path=self.token_path, explicit_token=auth_token)
        self.approver_token = ensure_approver_token(
            token_path=self.approver_token_path,
            explicit_token=approver_token,
            caller_token=self.auth_token,
        )
        # key -> [window_start_monotonic, muted_count]; see _log_ws_rejection.
        self._reject_log: Dict[str, List[float]] = {}
        self.security = load_security_config(CONFIG_PATH)
        self.emergency_stopped = False
        # Runtime approval mode ("ask" | "auto_edit" | "turbo"). Held only in memory so it
        # always resets to "ask" on restart; changeable solely by an approver client.
        self.approval_mode = "ask"
        self.gateway = AIGateway(
            CONFIG_PATH,
            logger=log,
            browser_executor=self.execute_browser_chat,
            approval_requester=self.request_tool_approval,
            approval_mode_getter=lambda: self.approval_mode,
        )

    def _reject_ws_http(
        self,
        connection: Any,
        status: HTTPStatus,
        message: str,
        is_modern: bool,
        auth_error: Optional[str] = None,
        cors_origin: Optional[str] = None,
    ) -> Any:
        body = (message + "\n").encode("utf-8")
        extra: List[Tuple[str, str]] = []
        if auth_error:
            extra.append(("X-Snapgent-Auth-Error", auth_error))
        if cors_origin:
            extra.append(("Access-Control-Allow-Origin", cors_origin))
            extra.append(("Vary", "Origin"))
            extra.append(("Access-Control-Expose-Headers", "X-Snapgent-Auth-Error"))
        if is_modern and hasattr(connection, "respond"):
            resp = connection.respond(status, message + "\n")
            for k, v in extra:
                resp.headers[k] = v
            return resp
        return (status, [("Content-Type", "text/plain; charset=utf-8"), *extra], body)

    def select_subprotocol(self, _connection: Any, client_subprotocols: Any) -> Optional[str]:
        """Accept `snapgent.v1` and never echo back secret `snapgent-auth.*` subprotocols."""
        if client_subprotocols and WS_SUBPROTOCOL in client_subprotocols:
            return WS_SUBPROTOCOL
        return None

    def _log_ws_rejection(self, reason: str, origin: str, user_agent: str) -> None:
        """Log a rejected upgrade once per client per window.

        Unpaired clients retry every few seconds, so logging every attempt buries
        the log. The first rejection names the client (Origin / User-Agent) so the
        user can tell which copy needs pairing; repeats are counted and reported
        when the window rolls over.
        """
        if origin.startswith("chrome-extension://"):
            ext_id = origin[len("chrome-extension://") :].strip("/")
            hint = (
                "reload unpacked extension to enable Native Messaging"
                if ext_id == PINNED_EXTENSION_ID
                else f"unpinned extension ID {ext_id} (reload updated extension so ID matches {PINNED_EXTENSION_ID})"
            )
            client = f"browser extension {ext_id} ({hint})"
        elif origin:
            client = f"origin {origin}"
        else:
            client = f"local client ua={user_agent[:60] or 'none'} (legacy IDE extension? upgrade to latest snapgent-companion VSIX)"
        key = f"{reason}|{client}"
        now = time.monotonic()
        entry = self._reject_log.get(key)
        if entry is not None and now - entry[0] < REJECT_LOG_WINDOW_S:
            entry[1] += 1
            return
        muted = int(entry[1]) if entry else 0
        if len(self._reject_log) > 256:
            self._reject_log.clear()
        self._reject_log[key] = [now, 0]
        note = f", {muted} repeats muted" if muted else ""
        log(f"[security] {reason} from {client}{note}; muting repeats for {int(REJECT_LOG_WINDOW_S)}s")

    def process_request(self, arg1: Any, arg2: Any) -> Any:
        """Enforce loopback Host, strict Origin, and split token auth before WS upgrade.

        Compatible with both websockets >= 13/14 `(connection, request)` and legacy
        `(path, request_headers)` signatures.
        """
        self.security = load_security_config(CONFIG_PATH)
        is_modern = hasattr(arg2, "headers") and hasattr(arg2, "path")
        if is_modern:
            connection = arg1
            raw_path = str(arg2.path or "/")
            headers = dict(arg2.headers.items())
        else:
            connection = None
            raw_path = str(arg1 or "/")
            headers = dict(arg2.items()) if hasattr(arg2, "items") else {}

        norm_headers = {str(k).lower(): str(v) for k, v in headers.items()}
        host_hdr = norm_headers.get("host", "").strip()
        if not is_allowed_host(host_hdr, allow_empty=False):
            self._log_ws_rejection(
                f"rejected WebSocket upgrade with non-loopback Host {host_hdr!r}",
                norm_headers.get("origin", "").strip(),
                norm_headers.get("user-agent", ""),
            )
            return self._reject_ws_http(
                connection,
                HTTPStatus.FORBIDDEN,
                "Forbidden Host (loopback only)",
                is_modern,
                auth_error="forbidden_host",
            )

        origin = norm_headers.get("origin", "").strip()
        if not is_allowed_origin(
            origin,
            allowed_origins=self.security.get("allowedOrigins"),
            allowed_extension_ids=self.security.get("allowedExtensionIds"),
            allow_empty=True,
        ):
            self._log_ws_rejection("rejected WebSocket upgrade from forbidden Origin", origin, norm_headers.get("user-agent", ""))
            return self._reject_ws_http(
                connection,
                HTTPStatus.FORBIDDEN,
                "Forbidden Origin",
                is_modern,
                auth_error="forbidden_origin",
            )

        cors_origin = origin if origin else None
        if self.security.get("requireAuth", True):
            query = urlsplit(raw_path).query
            allow_query = bool(self.security.get("allowQueryToken", False))
            candidate, source = extract_token_with_source(norm_headers, query, allow_query=allow_query)
            if source == "query_disallowed":
                self._log_ws_rejection(
                    "rejected WebSocket upgrade using deprecated ?token= URL",
                    origin,
                    norm_headers.get("user-agent", ""),
                )
                return self._reject_ws_http(
                    connection,
                    HTTPStatus.UNAUTHORIZED,
                    "Unauthorized: ?token= query string is disabled; use Sec-WebSocket-Protocol or Authorization header",
                    is_modern,
                    auth_error="query_token_deprecated",
                    cors_origin=cors_origin,
                )
            role, ok = verify_ws_credential(candidate, self.auth_token, self.approver_token)
            if not ok:
                err_code = "invalid_token" if candidate else "missing_token"
                is_http_probe = (
                    norm_headers.get("upgrade", "").lower() != "websocket"
                    and norm_headers.get("x-snapgent-probe") == "1"
                )
                if not is_http_probe:
                    self._log_ws_rejection(
                        "rejected unauthenticated WebSocket upgrade"
                        + (" (wrong token)" if candidate else " (no token)"),
                        origin,
                        norm_headers.get("user-agent", ""),
                    )
                return self._reject_ws_http(
                    connection,
                    HTTPStatus.UNAUTHORIZED,
                    "Unauthorized: provide a valid Sub-In Connect token via Native Messaging or Sec-WebSocket-Protocol",
                    is_modern,
                    auth_error=err_code,
                    cors_origin=cors_origin,
                )
            if connection is not None:
                connection._snapgent_role = role
                connection._snapgent_can_approve = role == "approver"
                connection._snapgent_origin = origin
        elif connection is not None:
            connection._snapgent_role = "caller"
            connection._snapgent_can_approve = False
            connection._snapgent_origin = origin
        return None

    async def set_emergency_stop(self, active: bool, reason: str = "") -> None:
        self.emergency_stopped = bool(active)
        if self.emergency_stopped:
            log(f"[security] emergency stop activated: {reason or 'manual'}")
            await self.broadcast({"type": "cancel_subagents", "reason": reason or "Emergency stop activated."})
            # An emergency stop always drops auto-approval modes back to "ask".
            if self.approval_mode != "ask":
                previous_mode = self.approval_mode
                self.approval_mode = "ask"
                log(f"[security] approval mode {previous_mode} -> ask (emergency stop)")
                await self.broadcast(
                    {"type": "approval_mode_changed", "mode": "ask", "previous": previous_mode}
                )
            # Also cancel any pending tool approvals immediately.
            for approval_id in list(self._pending_approvals):
                await self._cancel_pending_approval(approval_id, reason="emergency_stop")
        else:
            log("[security] emergency stop cleared")
        await self.broadcast(self._connected_message())

    async def _broadcast_approvers(self, message: Dict[str, Any]) -> None:
        async with self._client_lock:
            targets = [
                ws
                for ws in self.clients
                if self._client_meta.get(ws, {}).get("can_approve")
            ]
        if not targets:
            return
        await asyncio.gather(
            *(self._send_client(ws, message) for ws in targets),
            return_exceptions=True,
        )

    def _get_prioritized_approvers(self) -> List[Tuple[Any, Dict[str, Any]]]:
        """Return connected approver UIs ordered by priority (IDE/App first, then active extension)."""
        priority_map = {"vscode": 0, "antigravity": 0, "snapgent-app": 1, "extension": 2}
        items = [
            (ws, meta)
            for ws, meta in self._client_meta.items()
            if ws in self.clients and meta.get("can_approve")
        ]
        items.sort(
            key=lambda pair: (
                priority_map.get(str(pair[1].get("client_type") or ""), 3),
                0 if pair[1].get("focused") else 1,
                -float(pair[1].get("last_active_at") or 0.0),
            )
        )
        return items

    def _serialize_pending_approvals(self) -> List[Dict[str, Any]]:
        out: List[Dict[str, Any]] = []
        now = time.monotonic()
        for entry in self._pending_approvals.values():
            rem = max(0, int(entry["deadline"] - now))
            out.append(
                {
                    "approval_id": entry["approval_id"],
                    "server": entry["server_id"],
                    "tool": entry["tool_name"],
                    "category": entry["category"],
                    "reason": entry["reason"],
                    "args_hash": entry["args_hash"],
                    "arguments_preview": entry["arguments_preview"],
                    "requester": entry["requester"],
                    "remaining_seconds": rem,
                }
            )
        return out

    async def _cancel_pending_approval(self, approval_id: str, reason: str = "cancelled") -> None:
        entry = self._pending_approvals.pop(approval_id, None)
        if not entry:
            return
        fut = entry.get("future")
        if fut and not fut.done():
            fut.set_result({"approved": False, "kind": f"approval_{reason}", "resolved_by": "bridge", "reason": reason})
        await self._broadcast_approvers(
            {
                "type": "approval_resolved",
                "approval_id": approval_id,
                "approved": False,
                "reason": reason,
                "resolved_by": "bridge",
            }
        )

    async def _cancel_approvals_for_ws(self, websocket: Any) -> None:
        ids = [
            aid
            for aid, entry in list(self._pending_approvals.items())
            if entry.get("requester_ws") is websocket
        ]
        for aid in ids:
            await self._cancel_pending_approval(aid, reason="caller_disconnected")

    async def request_tool_approval(
        self,
        server_id: str,
        tool_name: str,
        arguments: Dict[str, Any],
        category: str,
        reason: str,
        requester_label: str = "",
        requester_ws: Any = None,
        timeout_s: Optional[float] = None,
    ) -> Dict[str, Any]:
        """Hold a gated tool call in a server-authoritative queue until an authenticated UI decides."""
        approvers = self._get_prioritized_approvers()
        if not approvers:
            log(f"[security] blocked gated tool '{server_id}/{tool_name}' ({category}): no approver UI connected")
            return {
                "approved": False,
                "kind": "no_approver_ui",
                "error": (
                    f"{reason} No authenticated approval UI (Antigravity/VS Code Companion, Sub-In Connect App, "
                    "or Native Messaging-paired extension popup) is currently connected."
                ),
            }

        approval_id = secrets.token_urlsafe(18)
        args_hash = compute_args_hash(arguments)
        raw_preview = json.dumps(arguments or {}, ensure_ascii=False, sort_keys=True)
        if self.security.get("redactOutboundSecrets", True):
            raw_preview = redact_secrets(raw_preview)
        arguments_preview = raw_preview[:500]
        wait_timeout = float(
            timeout_s if timeout_s is not None else self.security.get("approvalTimeoutSeconds", 60)
        )
        wait_timeout = max(1.0, min(wait_timeout, 300.0))

        loop = asyncio.get_running_loop()
        fut: asyncio.Future = loop.create_future()
        primary_client_id = approvers[0][1]["client_id"]
        entry = {
            "approval_id": approval_id,
            "server_id": server_id,
            "tool_name": tool_name,
            "category": category,
            "reason": reason,
            "args_hash": args_hash,
            "arguments_preview": arguments_preview,
            "requester": requester_label or "local",
            "requester_ws": requester_ws,
            "future": fut,
            "deadline": time.monotonic() + wait_timeout,
        }
        self._pending_approvals[approval_id] = entry

        log(
            f"[security] awaiting out-of-DOM approval {approval_id[:8]} for "
            f"{server_id}/{tool_name} ({category}, primary={primary_client_id})"
        )
        await self._broadcast_approvers(
            {
                "type": "approval_request",
                "approval_id": approval_id,
                "server": server_id,
                "tool": tool_name,
                "category": category,
                "reason": reason,
                "args_hash": args_hash,
                "arguments_preview": arguments_preview,
                "requester": entry["requester"],
                "timeout_seconds": int(wait_timeout),
                "primary_client_id": primary_client_id,
            }
        )

        try:
            res = await asyncio.wait_for(fut, timeout=wait_timeout)
        except asyncio.TimeoutError:
            await self._cancel_pending_approval(approval_id, reason="timeout")
            log(f"[security] approval {approval_id[:8]} timed out for {server_id}/{tool_name}")
            return {
                "approved": False,
                "kind": "approval_timeout",
                "error": f"Approval request for '{server_id}/{tool_name}' timed out after {int(wait_timeout)}s.",
            }
        except asyncio.CancelledError:
            await self._cancel_pending_approval(approval_id, reason="cancelled")
            raise

        if res.get("approved"):
            log(f"[security] approval {approval_id[:8]} GRANTED by {res.get('resolved_by')} for {server_id}/{tool_name}")
            return {"approved": True, "kind": "approved", "resolved_by": res.get("resolved_by", "")}

        kind = str(res.get("kind") or "approval_denied")
        log(f"[security] approval {approval_id[:8]} DENIED ({kind}) for {server_id}/{tool_name}")
        return {
            "approved": False,
            "kind": kind,
            "error": (
                f"User declined approval for '{server_id}/{tool_name}' ({reason}). "
                "Do NOT repeat this call without asking the user first."
            ),
        }

    async def resolve_tool_approval(self, websocket: Any, request: Dict[str, Any]) -> None:
        request_id = request.get("id")
        meta = self._client_meta.get(websocket, {})
        if not meta.get("can_approve"):
            log(
                f"[security] rejected approval_decision from non-approver client "
                f"{meta.get('client_id', 'unknown')} (role={meta.get('role')})"
            )
            await self._send_client(
                websocket,
                {
                    "type": "approval_decision_ack",
                    "id": request_id,
                    "ok": False,
                    "error": "Client is not authorized to resolve approvals (approver token required).",
                },
            )
            return

        approval_id = str(request.get("approval_id") or "").strip()
        entry = self._pending_approvals.get(approval_id)
        if not entry:
            await self._send_client(
                websocket,
                {
                    "type": "approval_decision_ack",
                    "id": request_id,
                    "ok": False,
                    "approval_id": approval_id,
                    "error": "Approval request not found, expired, or already resolved.",
                },
            )
            return

        provided_hash = request.get("args_hash")
        if provided_hash is not None and str(provided_hash).strip() != entry["args_hash"]:
            await self._send_client(
                websocket,
                {
                    "type": "approval_decision_ack",
                    "id": request_id,
                    "ok": False,
                    "approval_id": approval_id,
                    "error": "Approval args_hash mismatch.",
                },
            )
            return

        self._pending_approvals.pop(approval_id, None)
        approved = bool(request.get("approved", False))
        resolver_id = str(meta.get("client_id") or "ui")
        fut = entry.get("future")
        if fut and not fut.done():
            fut.set_result(
                {
                    "approved": approved,
                    "kind": "approved" if approved else "approval_denied",
                    "resolved_by": resolver_id,
                }
            )
        await self._broadcast_approvers(
            {
                "type": "approval_resolved",
                "approval_id": approval_id,
                "approved": approved,
                "resolved_by": resolver_id,
                "client_type": meta.get("client_type", "unknown"),
            }
        )
        await self._send_client(
            websocket,
            {
                "type": "approval_decision_ack",
                "id": request_id,
                "ok": True,
                "approval_id": approval_id,
                "approved": approved,
            },
        )

    def load_config(self) -> Dict[str, Dict[str, Any]]:
        if not CONFIG_PATH.exists():
            return {}
        try:
            config = json.loads(CONFIG_PATH.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as error:
            raise RuntimeError(f"Could not read {CONFIG_PATH.name}: {error}") from error
        servers = config.get("mcpServers") if isinstance(config, dict) else None
        if not isinstance(servers, dict):
            raise RuntimeError(f"{CONFIG_PATH.name} must contain an object named mcpServers.")
        return {
            server_id: value
            for server_id, value in servers.items()
            if isinstance(server_id, str)
            and isinstance(value, dict)
            and value.get("enabled", True) is not False
            and re.fullmatch(r"[A-Za-z0-9._-]{1,64}", server_id)
        }

    async def start_servers(self) -> None:
        self.security = load_security_config(CONFIG_PATH)
        self.gateway.config_path = CONFIG_PATH
        self.gateway.reload()
        config = self.load_config()
        self.servers = {
            server_id: MCPServer(server_id, server_config)
            for server_id, server_config in config.items()
        }
        async def _start_one(server: MCPServer) -> None:
            try:
                await server.start()
            except Exception as error:
                server.error = str(error)
                log(f"[{server.server_id}] unexpected startup error: {error}")
            # Publish each server as soon as it is ready so slow ones do not block the rest.
            self._rebuild_catalog()
            await self.broadcast(self._connected_message())

        await asyncio.gather(*(_start_one(server) for server in self.servers.values()))
        self._rebuild_catalog()
        self._log_health()

    async def stop_servers(self) -> None:
        await asyncio.gather(*(server.stop() for server in self.servers.values()))
        self.servers.clear()
        self._catalog = []

    def _rebuild_catalog(self) -> None:
        entries = []
        for server in self.servers.values():
            if server.alive and server.ready:
                entries.extend((server.server_id, tool) for tool in server.tools)
        name_counts: Dict[str, int] = {}
        for _, tool in entries:
            name_counts[tool["name"]] = name_counts.get(tool["name"], 0) + 1
        self._catalog = []
        for server_id, tool in entries:
            bare_name = tool["name"]
            name = f"{server_id}/{bare_name}" if name_counts[bare_name] > 1 else bare_name
            self._catalog.append(
                {
                    "name": name,
                    "server": server_id,
                    "description": tool.get("description", ""),
                    "inputSchema": tool.get("inputSchema", {"type": "object", "properties": {}}),
                }
            )

    def _server_status(self) -> List[Dict[str, Any]]:
        return [
            {
                "id": server.server_id,
                "alive": bool(server.alive and server.ready),
                "tools": len(server.tools) if (server.alive and server.ready) else 0,
            }
            for server in self.servers.values()
        ]

    def _log_health(self) -> None:
        ids = ", ".join(self.servers) or "none"
        active = ", ".join(server.server_id for server in self.servers.values() if server.alive) or "none"
        log(f"configured {len(self.servers)} MCP server(s): {ids}  (active: {active})")
        total = len(self._catalog)
        log(f"ready {total} tools available ({len(self.servers)} MCP server(s))")

    def _connected_message(self, websocket: Any = None) -> Dict[str, Any]:
        meta = self._client_meta.get(websocket, {}) if websocket is not None else {}
        can_approve = bool(meta.get("can_approve", False))
        payload: Dict[str, Any] = {
            "type": "connected",
            "bridge_version": BRIDGE_VERSION,
            "mcp_alive": any(server.alive for server in self.servers.values()),
            "tools": self._catalog,
            "servers": self._server_status(),
            "ai_providers": self.gateway.list_providers(),
            "routing": self.gateway.routing,
            "gateway_url": f"http://{HOST}:{HTTP_PORT}/v1",
            "emergency_stopped": self.emergency_stopped,
            # The mode outlives an extension reload; a fresh service worker
            # learns it only from this frame.
            "approval_mode": self.approval_mode,
            "auth_required": bool(self.security.get("requireAuth", True)),
            "pinned_extension_id": PINNED_EXTENSION_ID,
        }
        if websocket is not None:
            payload["role"] = meta.get("role", "caller")
            payload["can_approve"] = can_approve
            payload["client_id"] = meta.get("client_id", "")
            if can_approve:
                payload["pending_approvals"] = self._serialize_pending_approvals()
        return payload

    async def broadcast(self, message: Dict[str, Any]) -> None:
        async with self._client_lock:
            clients = list(self.clients)
        if not clients:
            return
        await asyncio.gather(
            *(self._send_client(client, message) for client in clients),
            return_exceptions=True,
        )

    async def _send_client(self, client: Any, message: Dict[str, Any]) -> None:
        try:
            text = message.get("text") if isinstance(message, dict) else None
            heavy = bool(
                isinstance(message, dict)
                and (
                    (isinstance(text, str) and len(text) > BIG_PAYLOAD_THREAD_BYTES)
                    or message.get("images")
                )
            )
            payload = await asyncio.to_thread(_json_line, message) if heavy else _json_line(message)
            await client.send(payload)
        except Exception as error:
            log(f"send to client failed: {type(error).__name__}: {str(error)[:200]}")

    async def handle_client(self, websocket: Any, _path: Optional[str] = None) -> None:
        origin = _websocket_origin(websocket)
        if not _origin_allowed(origin):
            # Defence in depth: even if a server was started without the handshake gate,
            # a page origin never reaches the request loop that can run tools.
            log(f"rejected websocket origin={origin!r} peer={getattr(websocket, 'remote_address', None)}")
            try:
                await websocket.close(code=1008, reason="Origin not allowed")
            except Exception:
                pass
            return
        role = str(getattr(websocket, "_snapgent_role", "caller"))
        can_approve = bool(getattr(websocket, "_snapgent_can_approve", False))
        origin = str(getattr(websocket, "_snapgent_origin", "") or "")
        inferred_type = "extension" if origin.startswith(("chrome-extension://", "edge-extension://", "moz-extension://")) else "unknown"
        now = time.monotonic()
        meta = {
            "client_id": f"{inferred_type}-{secrets.token_hex(4)}",
            "role": role,
            "can_approve": can_approve,
            "client_type": inferred_type,
            "client_version": "",
            "profile_id": "",
            "capabilities": [],
            "focused": False,
            "origin": origin,
            "connected_at": now,
            "last_active_at": now,
        }
        async with self._client_lock:
            self.clients.add(websocket)
            self._client_meta[websocket] = meta
        log(f"client connected ({meta['client_id']}, role={role}, can_approve={can_approve})")
        await self._send_client(websocket, self._connected_message(websocket))
        pending: set = set()
        limiter = asyncio.Semaphore(MAX_CONCURRENT_REQUESTS)

        async def _run(request: Dict[str, Any]) -> None:
            async with limiter:
                try:
                    meta["last_active_at"] = time.monotonic()
                    await self._handle_request(websocket, request)
                except asyncio.CancelledError:
                    raise
                except Exception as error:
                    log(f"request handler error: {error}")
                    await self._send_client(
                        websocket,
                        {
                            "type": "tool_result",
                            "id": request.get("id"),
                            "ok": False,
                            "kind": "tool_error",
                            "error": f"Bridge error: {error}",
                        },
                    )

        try:
            async for raw in websocket:
                try:
                    if len(raw) > BIG_PAYLOAD_THREAD_BYTES:
                        request = await asyncio.to_thread(json.loads, raw)
                    else:
                        request = json.loads(raw)
                except (TypeError, json.JSONDecodeError):
                    await self._send_client(websocket, {"type": "error", "error": "Invalid JSON request."})
                    continue
                if not isinstance(request, dict):
                    await self._send_client(websocket, {"type": "error", "error": "Request must be a JSON object."})
                    continue
                task = asyncio.create_task(_run(request))
                pending.add(task)
                task.add_done_callback(pending.discard)
        finally:
            await self._cancel_approvals_for_ws(websocket)
            for task in list(pending):
                task.cancel()
            if pending:
                await asyncio.gather(*pending, return_exceptions=True)
            async with self._client_lock:
                self.clients.discard(websocket)
                self._client_meta.pop(websocket, None)
            for req_id, req_client in list(self._browser_pending_clients.items()):
                if req_client is websocket:
                    self._browser_pending_clients.pop(req_id, None)
                    fut = self._browser_pending.pop(req_id, None)
                    if fut and not fut.done():
                        fut.set_result({"ok": False, "error": "Sub-In Connect browser extension disconnected before replying."})
            self._forget_client(websocket)
            log(f"client disconnected ({meta['client_id']})")

    def _client_token(self, websocket: Any) -> int:
        """Stable id for one live connection, used to key the replay cache.

        `id(websocket)` alone is not safe across connections: CPython reuses an
        object id once the socket is gone, so an entry left behind by a previous
        connection could answer a new one. A monotonic token, discarded in
        `_forget_client`, cannot outlive its socket.
        """
        key = id(websocket)
        token = self._client_tokens.get(key)
        if token is None:
            self._next_client_token += 1
            token = self._next_client_token
            self._client_tokens[key] = token
        return token

    def _forget_client(self, websocket: Any) -> None:
        """Drop every piece of per-connection state when the socket closes."""
        key = id(websocket)
        token = self._client_tokens.pop(key, None)
        if token is not None:
            self._last_calls.pop(token, None)

    async def _handle_request(self, websocket: Any, request: Dict[str, Any]) -> None:
        request_id = request.get("id")
        kind = request.get("type")
        if kind == "call_tool":
            try:
                peer = getattr(websocket, "remote_address", None)
            except Exception:
                peer = None
            log(f"[call] conn={id(websocket) % 100000} peer={peer} keys={sorted(request.keys())}")
        if kind == "ping":
            await self._send_client(websocket, {"type": "pong", "id": request_id})
        elif kind == "client_hello":
            meta = self._client_meta.get(websocket)
            if meta is not None:
                ctype = str(request.get("client_type") or "").strip().lower()
                if ctype in ("extension", "vscode", "antigravity", "snapgent-app"):
                    meta["client_type"] = ctype
                if isinstance(request.get("client_version"), str):
                    meta["client_version"] = request["client_version"].strip()[:40]
                if isinstance(request.get("profile_id"), str):
                    meta["profile_id"] = request["profile_id"].strip()[:64]
                if isinstance(request.get("capabilities"), list):
                    meta["capabilities"] = [
                        str(c).strip()[:64]
                        for c in request["capabilities"][:32]
                        if isinstance(c, str) and str(c).strip()
                    ]
                if "focused" in request:
                    meta["focused"] = bool(request.get("focused"))
                meta["last_active_at"] = time.monotonic()
                log(
                    f"[client_hello] id={meta.get('client_id')} type={meta.get('client_type')} "
                    f"ver={meta.get('client_version') or '?'} profile={meta.get('profile_id') or '?'} "
                    f"focused={meta.get('focused')} caps={meta.get('capabilities')}"
                )
            await self._send_client(
                websocket,
                {
                    "type": "client_hello_ack",
                    "id": request_id,
                    "ok": True,
                    "role": (meta or {}).get("role", "caller"),
                    "can_approve": bool((meta or {}).get("can_approve", False)),
                    "client_id": (meta or {}).get("client_id", ""),
                    "pending_approvals": self._serialize_pending_approvals() if (meta or {}).get("can_approve") else [],
                },
            )
        elif kind == "approval_decision":
            await self.resolve_tool_approval(websocket, request)
        elif kind in ("file_changes", "undo_file_change", "empty_file_history"):
            answer = await self._file_history(websocket, kind, request.get("change"))
            await self._send_client(websocket, {"type": "file_changes", "id": request_id, **answer})
        elif kind in ("set_approval_mode", "get_approval_mode"):
            meta = self._client_meta.get(websocket, {})
            if kind == "set_approval_mode":
                if self.security.get("requireAuth", True) and not meta.get("can_approve"):
                    log(
                        f"[security] rejected set_approval_mode from non-approver client "
                        f"{meta.get('client_id') or '?'}"
                    )
                    await self._send_client(
                        websocket,
                        {
                            "type": "approval_mode",
                            "id": request_id,
                            "ok": False,
                            "mode": self.approval_mode,
                            "error": "Client is not authorized to change the approval mode (approver token required).",
                        },
                    )
                    return
                requested = str(request.get("mode") or "").strip().lower().replace("-", "_")
                new_mode = normalize_approval_mode(requested)
                if requested != new_mode:
                    await self._send_client(
                        websocket,
                        {
                            "type": "approval_mode",
                            "id": request_id,
                            "ok": False,
                            "mode": self.approval_mode,
                            "error": "Invalid mode. Use one of: ask, auto_edit, turbo.",
                        },
                    )
                    return
                previous = self.approval_mode
                self.approval_mode = new_mode
                log(
                    f"[security] approval mode {previous} -> {new_mode} "
                    f"by {meta.get('client_id') or meta.get('client_type') or 'approver'}"
                )
                await self.broadcast(
                    {
                        "type": "approval_mode_changed",
                        "mode": new_mode,
                        "previous": previous,
                    }
                )
            await self._send_client(
                websocket,
                {
                    "type": "approval_mode",
                    "id": request_id,
                    "ok": True,
                    "mode": self.approval_mode,
                },
            )
        elif kind == "studio_status":
            studio, studio_app, studio_proc = await self._studio_status()
            await self._send_client(
                websocket,
                {
                    "type": "studio_status",
                    "id": request_id,
                    "studio": studio,
                    "studio_app": studio_app,
                    "studio_proc": studio_proc,
                },
            )
        elif kind == "list_tools":
            await self._send_client(
                websocket,
                {
                    **self._connected_message(),
                    "type": "tools",
                    "id": request_id,
                },
            )
        elif kind == "call_tool":
            await self._call_tool(websocket, request)
        elif kind == "restart_mcp":
            meta = self._client_meta.get(websocket, {})
            if self.security.get("requireAuth", True) and not meta.get("can_approve"):
                await self._send_client(
                    websocket,
                    {"type": "mcp_status", "id": request_id, "ok": False, "alive": False, "error": "Restricted action: approver token required."},
                )
                return
            if self.emergency_stopped:
                await self._send_client(
                    websocket,
                    {"type": "mcp_status", "id": request_id, "ok": False, "alive": False, "error": "Emergency stop is active."},
                )
                return
            try:
                await self.stop_servers()
                await self.start_servers()
                response = {
                    "type": "mcp_status",
                    "id": request_id,
                    "ok": True,
                    "alive": any(server.alive for server in self.servers.values()),
                    "tools": self._catalog,
                    "servers": self._server_status(),
                }
            except (OSError, RuntimeError) as error:
                response = {"type": "mcp_status", "id": request_id, "ok": False, "alive": False, "error": str(error)}
            await self._send_client(websocket, response)
            await self.broadcast(self._connected_message())
        elif kind == "cancel_subagents":
            await self.broadcast({
                "type": "cancel_subagents",
                "id": request_id,
            })
            await self._send_client(websocket, {
                "type": "cancel_subagents_ack",
                "id": request_id,
                "ok": True,
            })
        elif kind == "emergency_stop":
            active = bool(request.get("active", True))
            meta = self._client_meta.get(websocket, {})
            if not active and self.security.get("requireAuth", True) and not meta.get("can_approve"):
                await self._send_client(
                    websocket,
                    {
                        "type": "emergency_stop_ack",
                        "id": request_id,
                        "ok": False,
                        "emergency_stopped": self.emergency_stopped,
                        "error": "Clearing emergency stop requires an authenticated approver UI.",
                    },
                )
                return
            reason = str(request.get("reason") or "Emergency stop triggered.")
            await self.set_emergency_stop(active, reason)
            await self._send_client(
                websocket,
                {
                    "type": "emergency_stop_ack",
                    "id": request_id,
                    "ok": True,
                    "emergency_stopped": self.emergency_stopped,
                },
            )
        elif kind == "clear_emergency_stop":
            meta = self._client_meta.get(websocket, {})
            if self.security.get("requireAuth", True) and not meta.get("can_approve"):
                await self._send_client(
                    websocket,
                    {
                        "type": "emergency_stop_ack",
                        "id": request_id,
                        "ok": False,
                        "emergency_stopped": self.emergency_stopped,
                        "error": "Clearing emergency stop requires an authenticated approver UI.",
                    },
                )
                return
            await self.set_emergency_stop(False, "")
            await self._send_client(
                websocket,
                {
                    "type": "emergency_stop_ack",
                    "id": request_id,
                    "ok": True,
                    "emergency_stopped": self.emergency_stopped,
                },
            )
        elif kind == "run_terminal":
            meta = self._client_meta.get(websocket, {})
            if self.security.get("requireAuth", True) and not meta.get("can_approve"):
                await self._send_client(
                    websocket,
                    {"type": "run_terminal_ack", "id": request_id, "ok": False, "error": "Restricted action: approver token required."},
                )
                return
            if self.emergency_stopped:
                await self._send_client(
                    websocket,
                    {"type": "run_terminal_ack", "id": request_id, "ok": False, "error": "Emergency stop is active."},
                )
                return
            command_text = str(request.get("command") or "").strip()
            if not command_text:
                await self._send_client(websocket, {
                    "type": "run_terminal_ack",
                    "id": request_id,
                    "ok": False,
                    "error": "Missing command",
                })
                return
            terminal_turbo = normalize_approval_mode(self.approval_mode) == "turbo"
            if terminal_turbo:
                log(f"[security] AUTO-APPROVED by mode=turbo ide/run_terminal: {command_text[:200]}")
                await self.broadcast(
                    {
                        "type": "tool_auto_approved",
                        "id": request_id,
                        "server": "ide",
                        "tool": "run_terminal",
                        "category": "destructive_tool",
                        "mode": "turbo",
                    }
                )
            if (
                self.security.get("requireApprovalForDestructive", True)
                and not self.security.get("autoApproveDestructive", False)
                and not terminal_turbo
            ):
                req_label = str(meta.get("client_id") or meta.get("client_type") or "approver")
                approval = await self.request_tool_approval(
                    server_id="ide",
                    tool_name="run_terminal",
                    arguments={"command": command_text, "cwd": request.get("cwd")},
                    category="destructive_tool",
                    reason=f"Execute command in IDE terminal: {command_text}",
                    requester_label=req_label,
                    requester_ws=websocket,
                )
                if not approval.get("approved"):
                    await self._send_client(
                        websocket,
                        {
                            "type": "run_terminal_ack",
                            "id": request_id,
                            "ok": False,
                            "error": approval.get("error") or "Terminal command approval denied.",
                        },
                    )
                    return
            await self.broadcast({
                "type": "run_terminal",
                "id": request_id,
                "command": command_text,
                "cwd": request.get("cwd"),
            })
            await self._send_client(websocket, {
                "type": "run_terminal_ack",
                "id": request_id,
                "ok": True,
            })
        elif kind == "add_server":
            meta = self._client_meta.get(websocket, {})
            if self.security.get("requireAuth", True) and not meta.get("can_approve"):
                await self._send_client(
                    websocket,
                    {"type": "server_changed", "id": request_id, "ok": False, "error": "Restricted action: approver token required."},
                )
                return
            if self.emergency_stopped:
                await self._send_client(
                    websocket,
                    {"type": "server_changed", "id": request_id, "ok": False, "error": "Emergency stop is active."},
                )
                return
            await self._change_server(websocket, request, remove=False)
        elif kind == "remove_server":
            meta = self._client_meta.get(websocket, {})
            if self.security.get("requireAuth", True) and not meta.get("can_approve"):
                await self._send_client(
                    websocket,
                    {"type": "server_changed", "id": request_id, "ok": False, "error": "Restricted action: approver token required."},
                )
                return
            if self.emergency_stopped:
                await self._send_client(
                    websocket,
                    {"type": "server_changed", "id": request_id, "ok": False, "error": "Emergency stop is active."},
                )
                return
            await self._change_server(websocket, request, remove=True)
        elif kind == "list_ai_providers":
            self.gateway.config_path = CONFIG_PATH
            self.gateway.reload()
            await self._send_client(
                websocket,
                {
                    "type": "ai_providers",
                    "id": request_id,
                    "ok": True,
                    "providers": self.gateway.list_providers(),
                    "routing": self.gateway.routing,
                    "models": self.gateway.list_models(),
                    "gateway_url": f"http://{HOST}:{HTTP_PORT}/v1",
                },
            )
        elif kind == "update_ai_provider":
            meta = self._client_meta.get(websocket, {})
            if self.security.get("requireAuth", True) and not meta.get("can_approve"):
                await self._send_client(
                    websocket,
                    {"type": "ai_provider_updated", "id": request_id, "ok": False, "error": "Restricted action: approver token required."},
                )
                return
            if self.emergency_stopped:
                await self._send_client(
                    websocket,
                    {"type": "ai_provider_updated", "id": request_id, "ok": False, "error": "Emergency stop is active."},
                )
                return
            try:
                self.gateway.config_path = CONFIG_PATH
                self.gateway.update_config(
                    provider_id=request.get("provider_id"),
                    provider_config=request.get("config"),
                    remove=bool(request.get("remove", False)),
                    routing=request.get("routing"),
                )
                await self._send_client(
                    websocket,
                    {
                        "type": "ai_provider_updated",
                        "id": request_id,
                        "ok": True,
                        "providers": self.gateway.list_providers(),
                        "routing": self.gateway.routing,
                    },
                )
                await self.broadcast(self._connected_message())
            except (OSError, json.JSONDecodeError, RuntimeError, ValueError) as error:
                await self._send_client(
                    websocket,
                    {"type": "ai_provider_updated", "id": request_id, "ok": False, "error": str(error)},
                )
        elif kind == "chat_completion":
            if self.emergency_stopped:
                await self._send_client(
                    websocket,
                    {"type": "chat_completion_result", "id": request_id, "ok": False, "kind": "emergency_stopped", "error": "Emergency stop is active."},
                )
                return
            messages = request.get("messages")
            if not isinstance(messages, list) or not messages:
                await self._send_client(
                    websocket,
                    {"type": "chat_completion_result", "id": request_id, "ok": False, "error": "messages array is required."},
                )
                return
            res = await self.gateway.chat_completion(
                messages=messages,
                provider=request.get("provider"),
                model=request.get("model"),
                temperature=request.get("temperature"),
                max_tokens=request.get("max_tokens"),
                tools=request.get("tools"),
                fallback=request.get("fallback", True),
                timeout=float(request.get("timeout", 120000)) / 1000.0,
                profile=request.get("profile"),
            )
            await self._send_client(websocket, {"type": "chat_completion_result", "id": request_id, **res})
        elif kind == "gateway_subagent":
            if self.emergency_stopped:
                await self._send_client(
                    websocket,
                    {"type": "gateway_subagent_result", "id": request_id, "ok": False, "kind": "emergency_stopped", "error": "Emergency stop is active."},
                )
                return
            task = str(request.get("task") or "").strip()
            if not task:
                await self._send_client(
                    websocket,
                    {"type": "gateway_subagent_result", "id": request_id, "ok": False, "error": "task is required."},
                )
                return
            timeout_s = max(15.0, min(float(request.get("timeout", 180000)) / 1000.0, 600.0))
            keep_awake = bool(request.get("keep_awake", True))
            acquired = await self._insomnia_acquire(int(timeout_s) + 30) if keep_awake else False
            try:
                res = await self.gateway.run_subagent(
                    task=task,
                    target_server=str(request.get("target_server") or "vscode"),
                    mcp_servers=self.servers,
                    provider=request.get("provider"),
                    model=request.get("model"),
                    allow_tools=request.get("allow_tools", True) is not False,
                    timeout=timeout_s,
                    approved_destructive=False,
                    check_stopped=lambda: self.emergency_stopped,
                )
            finally:
                if acquired:
                    await self._insomnia_release()
            await self._send_client(websocket, {"type": "gateway_subagent_result", "id": request_id, **res})
        elif kind == "gateway_subagents":
            if self.emergency_stopped:
                await self._send_client(
                    websocket,
                    {"type": "gateway_subagents_result", "id": request_id, "ok": False, "kind": "emergency_stopped", "error": "Emergency stop is active.", "results": []},
                )
                return
            tasks = request.get("tasks")
            if not isinstance(tasks, list) or not tasks:
                await self._send_client(
                    websocket,
                    {"type": "gateway_subagents_result", "id": request_id, "ok": False, "error": "tasks array is required.", "results": []},
                )
                return
            timeout_s = max(15.0, min(float(request.get("timeout", 180000)) / 1000.0, 600.0))
            keep_awake = bool(request.get("keep_awake", True))
            acquired = await self._insomnia_acquire(int(timeout_s) + 30) if keep_awake else False
            try:
                res = await self.gateway.run_subagent_batch(
                    tasks=tasks,
                    target_server=str(request.get("target_server") or "vscode"),
                    mcp_servers=self.servers,
                    provider=request.get("provider"),
                    model=request.get("model"),
                    allow_tools=request.get("allow_tools", True) is not False,
                    timeout=timeout_s,
                    approved_destructive=False,
                    check_stopped=lambda: self.emergency_stopped,
                )
            finally:
                if acquired:
                    await self._insomnia_release()
            await self._send_client(websocket, {"type": "gateway_subagents_result", "id": request_id, **res})
        elif kind == "insomnia_control":
            action = str(request.get("action") or "status").strip().lower()
            seconds = int(request.get("seconds") or 600)
            if action == "set_auto":
                self._insomnia_auto_enabled = bool(request.get("enabled", True))
                await self._send_client(
                    websocket,
                    {
                        "type": "insomnia_control_result",
                        "id": request_id,
                        "ok": True,
                        "action": "set_auto",
                        "auto_enabled": self._insomnia_auto_enabled,
                        "active_refs": self._insomnia_active_refs,
                    },
                )
            else:
                res = await self._run_insomnia_cmd(action, seconds)
                await self._send_client(
                    websocket,
                    {
                        "type": "insomnia_control_result",
                        "id": request_id,
                        "auto_enabled": self._insomnia_auto_enabled,
                        "active_refs": self._insomnia_active_refs,
                        **res,
                    },
                )
        elif kind == "browser_chat_result":
            req_key = str(request_id)
            fut = self._browser_pending.pop(req_key, None)
            self._browser_pending_clients.pop(req_key, None)
            if fut and not fut.done():
                fut.set_result(request)
        elif kind in ("stream", "progress"):
            # Fire-and-forget progress frame (from the extension or any client): relay it
            # to every websocket client and to the HTTP /events subscribers. No reply is
            # sent - the sender already moved on, and a reply would look like a result.
            nested = request.get("frame")
            payload = {k: v for k, v in request.items() if k not in ("type", "frame", "id")}
            if isinstance(nested, dict):
                payload.update(nested)
            event = payload.pop("event", None) or ("stream" if kind == "stream" else "progress")
            self.hub.publish(str(event), **payload)
        elif kind == "stream_status":
            await self._send_client(
                websocket,
                {"type": "stream_status", "id": request_id, **self.hub.snapshot()},
            )
        else:
            await self._send_client(
                websocket,
                {"type": "error", "id": request_id, "error": f"Unknown bridge request: {kind}"},
            )

    async def _run_insomnia_cmd(self, action: str, seconds: int = 600) -> Dict[str, Any]:
        allowed = {"status", "start", "extend", "end", "recover"}
        if action not in allowed:
            return {"ok": False, "error": f"Unsupported insomnia action: {action}"}
        if os.name != "nt":
            return {"ok": False, "skipped": True, "error": "Insomnia-Windows is only supported on Windows."}
        if not self._insomnia_cmd.exists():
            return {"ok": False, "skipped": True, "error": f"insomnia.cmd not found at {self._insomnia_cmd}"}

        args = ["cmd.exe", "/c", str(self._insomnia_cmd), action]
        if action in {"start", "extend"}:
            args.append(str(max(10, int(seconds))))

        try:
            proc = await asyncio.create_subprocess_exec(
                *args,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
            )
            stdout_b, stderr_b = await asyncio.wait_for(proc.communicate(), timeout=10.0)
            stdout = stdout_b.decode("utf-8", errors="replace").strip()
            stderr = stderr_b.decode("utf-8", errors="replace").strip()
            ok = proc.returncode == 0
            return {
                "ok": ok,
                "action": action,
                "returncode": proc.returncode,
                "output": stdout,
                **({"error": stderr or stdout or f"insomnia.cmd exited with {proc.returncode}"} if not ok else {}),
            }
        except Exception as exc:
            return {"ok": False, "action": action, "error": str(exc)}

    async def _insomnia_acquire(self, seconds: int = 600) -> bool:
        if not self._insomnia_auto_enabled:
            return False
        async with self._insomnia_lock:
            self._insomnia_active_refs += 1
            if self._insomnia_active_refs == 1:
                res = await self._run_insomnia_cmd("start", seconds)
                if not res.get("ok"):
                    log(f"[insomnia] auto-start skipped/failed: {res.get('error')}")
            return True

    async def _insomnia_release(self) -> None:
        async with self._insomnia_lock:
            if self._insomnia_active_refs <= 0:
                self._insomnia_active_refs = 0
                return
            self._insomnia_active_refs -= 1
            if self._insomnia_active_refs == 0:
                res = await self._run_insomnia_cmd("end")
                if not res.get("ok"):
                    log(f"[insomnia] auto-end skipped/failed: {res.get('error')}")

    def extension_clients(self) -> List[Tuple[Any, Dict[str, Any]]]:
        """The connected browser extensions, with what is known about each.

        Editor companions and MCP clients use the same port, so any client is not enough.
        """
        found = []
        for ws in self.clients:
            meta = self._client_meta.get(ws, {})
            if meta.get("client_type") == "extension" or str(meta.get("origin", "")).startswith(
                ("chrome-extension://", "edge-extension://", "moz-extension://")
            ):
                found.append((ws, meta))
        return found

    async def execute_browser_chat(
        self,
        provider: str,
        messages: List[Dict[str, Any]],
        timeout: float = 300.0,
        temporary: bool = True,
        model_preset: str = "",
        thinking_level: str = "",
        reuse_worker: bool = True,
    ) -> Dict[str, Any]:
        async with self._client_lock:
            ext_candidates = self.extension_clients()
            if ext_candidates:
                def _ext_sort_key(pair: Tuple[Any, Dict[str, Any]]) -> Tuple[Any, ...]:
                    m = pair[1]
                    has_pure = 0 if "browser_chat_pure_inference" in (m.get("capabilities") or []) else 1
                    ver = (_parse_version_tuple(m.get("client_version") or "") + (0, 0, 0, 0))[:4]
                    neg_ver = tuple(-n for n in ver)
                    approver_rank = 0 if m.get("can_approve") else 1
                    focused_rank = 0 if m.get("focused") else 1
                    recency = -float(m.get("last_active_at") or 0.0)
                    return (has_pure, neg_ver, approver_rank, focused_rank, recency)

                ext_candidates.sort(key=_ext_sort_key)
                client = ext_candidates[0][0]
            else:
                # A client that has not said what it is can be an extension. Editors and the app
                # have no web AI tabs: the chat would wait there for its whole time limit.
                unnamed = [
                    ws
                    for ws in self.clients
                    if self._client_meta.get(ws, {}).get("client_type") not in ("vscode", "antigravity", "snapgent-app")
                ]
                client = unnamed[0] if unnamed else None
        if client is None:
            log(f"[browser_chat] !! rejected provider={provider}: no browser extension connected")
            return {"ok": False, "error": "No Sub-In Connect browser extension is connected to the bridge."}

        def _sanitize_role_tags(value: str) -> str:
            return re.sub(
                r"\[(SYSTEM|USER|ASSISTANT|TOOL_RESULT)\b",
                "[\u200b\\1",
                value,
                flags=re.IGNORECASE,
            )

        parts: List[str] = []
        for m in messages:
            if not isinstance(m, dict):
                continue
            role = str(m.get("role") or "user").strip().lower()
            content = m.get("content")
            if isinstance(content, list):
                text = "\n".join(
                    str(p.get("text") or "") for p in content if isinstance(p, dict) and p.get("text")
                )
            else:
                text = str(content or "")
            text = _sanitize_role_tags(text.strip())
            tool_calls = m.get("tool_calls")
            if role == "assistant" and isinstance(tool_calls, list) and tool_calls:
                tc_lines: List[str] = []
                for tc in tool_calls:
                    if not isinstance(tc, dict):
                        continue
                    fn = tc.get("function") if isinstance(tc.get("function"), dict) else {}
                    tc_id = str(tc.get("id") or "")
                    tc_name = str(fn.get("name") or tc.get("name") or "")
                    tc_args = fn.get("arguments")
                    if isinstance(tc_args, str):
                        try:
                            tc_args_obj = json.loads(tc_args) if tc_args.strip() else {}
                        except json.JSONDecodeError:
                            tc_args_obj = {"_raw": tc_args}
                    elif isinstance(tc_args, dict):
                        tc_args_obj = tc_args
                    else:
                        tc_args_obj = {}
                    tc_payload = {"id": tc_id, "name": tc_name, "arguments": tc_args_obj}
                    tc_lines.append(f"<tool_call>{json.dumps(tc_payload, ensure_ascii=False)}</tool_call>")
                tc_block = "\n".join(tc_lines)
                text = f"{text}\n{tc_block}".strip() if text else tc_block
            elif role == "tool":
                tc_id = str(m.get("tool_call_id") or "").strip()
                t_name = str(m.get("name") or "").strip()
                header_bits = ["TOOL_RESULT"]
                if t_name:
                    header_bits.append(f"name={t_name}")
                if tc_id:
                    header_bits.append(f"tool_call_id={tc_id}")
                parts.append(f"[{' '.join(header_bits)}]\n{text or '(empty tool output)'}")
                continue
            if not text:
                continue
            if len(messages) == 1 and role == "user":
                parts.append(text)
            else:
                parts.append(f"[{role.upper()}]\n{text}")
        prompt = "\n\n".join(parts).strip()
        if not prompt:
            log(f"[browser_chat] !! rejected provider={provider}: empty prompt in messages")
            return {"ok": False, "error": "Empty prompt in messages."}
        if self.security.get("redactOutboundSecrets", True):
            prompt = redact_secrets(prompt)

        req_id = f"bchat_{int(time.time() * 1000)}_{len(self._browser_pending) + 1}"
        loop = asyncio.get_running_loop()
        fut: asyncio.Future = loop.create_future()
        self._browser_pending[req_id] = fut
        self._browser_pending_clients[req_id] = client

        timeout_ms = int(max(30.0, min(timeout, 600.0)) * 1000)
        started_at = time.monotonic()
        chosen_meta = self._client_meta.get(client, {})
        client_label = chosen_meta.get("client_id", "extension")
        client_ver = chosen_meta.get("client_version") or "?"
        has_pure = "browser_chat_pure_inference" in (chosen_meta.get("capabilities") or [])
        log(
            f"[browser_chat] -> start id={req_id} provider={provider} client={client_label} "
            f"ver={client_ver} pure={has_pure} temp={bool(temporary)} "
            f"model={model_preset or 'default'} think={thinking_level or 'default'} "
            f"msgs={len(messages)} prompt_chars={len(prompt)} timeout_ms={timeout_ms}"
        )
        if not has_pure:
            log(
                f"[browser_chat] WARN id={req_id} client={client_label} lacks browser_chat_pure_inference; "
                f"reload extension to avoid stale worker handling"
            )
        await self._send_client(
            client,
            {
                "type": "browser_chat",
                "id": req_id,
                "provider": provider,
                "task": prompt,
                "timeout": timeout_ms,
                "allow_tools": False,
                "auto_close": True,
                "temporary": bool(temporary),
                "model_preset": str(model_preset or ""),
                "thinking_level": str(thinking_level or ""),
                "reuse_worker": bool(reuse_worker),
            },
        )
        try:
            res = await asyncio.wait_for(fut, timeout=max(35.0, min(timeout + 10.0, 610.0)))
        except asyncio.TimeoutError:
            self._browser_pending.pop(req_id, None)
            self._browser_pending_clients.pop(req_id, None)
            try:
                await self._send_client(
                    client,
                    {"type": "browser_chat_cancel", "id": req_id, "provider": provider, "reason": "timeout"},
                )
            except Exception:
                pass
            dur_ms = int((time.monotonic() - started_at) * 1000)
            log(f"[browser_chat] <- timeout id={req_id} provider={provider} duration_ms={dur_ms}")
            return {"ok": False, "error": f"Browser provider '{provider}' timed out."}
        except asyncio.CancelledError:
            self._browser_pending.pop(req_id, None)
            self._browser_pending_clients.pop(req_id, None)
            try:
                await self._send_client(
                    client,
                    {"type": "browser_chat_cancel", "id": req_id, "provider": provider, "reason": "cancelled"},
                )
            except Exception:
                pass
            raise
        dur_ms = int((time.monotonic() - started_at) * 1000)
        if isinstance(res, dict) and res.get("ok"):
            used_provider = str(res.get("provider") or provider)
            content_out = str(res.get("result") or res.get("content") or "")
            log(
                f"[browser_chat] <- ok id={req_id} provider={used_provider} "
                f"duration_ms={dur_ms} reply_chars={len(content_out)}"
            )
            return {
                "ok": True,
                "provider": used_provider,
                "content": content_out,
            }
        err_out = str((res.get("error") if isinstance(res, dict) else None) or "Browser execution failed.")
        log(f"[browser_chat] <- error id={req_id} provider={provider} duration_ms={dur_ms} error={err_out[:240]}")
        return {
            "ok": False,
            "error": err_out,
        }

    async def _file_history(self, websocket: Any, kind: str, change: Any) -> Dict[str, Any]:
        """What "My files" changed, for the popup. The user acts here, so only an approver gets in."""
        meta = self._client_meta.get(websocket, {})
        if self.security.get("requireAuth", True) and not meta.get("can_approve"):
            log(f"[security] rejected {kind} from non-approver client {meta.get('client_id') or '?'}")
            return {"ok": False, "error": "Client is not authorized to see or undo file changes (approver token required)."}
        server = self.servers.get(FILES_SERVER)
        if not server or not server.alive:
            return {"ok": False, "error": "My files is not running."}
        user = {"snapgent/user": True}
        try:
            if kind == "undo_file_change":
                await server.call_tool("undo_change", {"id": str(change or "")}, 60, meta=user)
            elif kind == "empty_file_history":
                await server.call_tool("empty_history", {}, 120, meta=user)
            result = await server.call_tool("file_changes", {}, 60, meta=user)
            return {"ok": True, **json.loads(result["content"][0]["text"])}
        except asyncio.TimeoutError:
            return {"ok": False, "error": "My files is busy. Try again in a moment."}
        except (RuntimeError, OSError, ValueError, LookupError, TypeError) as error:
            return {"ok": False, "error": str(error)}

    async def _call_tool(self, websocket: Any, request: Dict[str, Any]) -> None:
        request_id = request.get("id")
        name = request.get("name")
        arguments = request.get("arguments") or {}
        timeout = request.get("timeout", 120000)
        if not isinstance(name, str) or not isinstance(arguments, dict):
            await self._send_client(
                websocket,
                {"type": "tool_result", "id": request_id, "ok": False, "error": "Invalid tool call."},
            )
            return
        try:
            timeout_seconds = max(1.0, min(float(timeout) / 1000, 300.0))
        except (TypeError, ValueError):
            timeout_seconds = 120.0
        # Replay guard (see DUPLICATE_CALL_TTL): a re-rendered turn re-sends the
        # call it already ran, so the bridge answers that exact call from the result
        # it just produced instead of running it again.
        #
        # Deduplication is scoped to ONE logical call. The extension states which
        # turn the call belongs to ("turn": "<conversation>|<turn>"), so an identical
        # call in a later turn carries a different turn id and really runs - a
        # legitimate repeat is never answered from a stale result. A caller that
        # sends no turn id is honoured only inside TURNLESS_REPLAY_TTL: a byte-identical
        # call seconds apart is a re-render replay, while the same call later is real
        # work. A caller that really wants the work redone sends "force": true, and
        # two sockets are never answered from each other's results.
        turn = request.get("turn")
        if isinstance(turn, str):
            turn = turn.strip() or None
        else:
            turn = None
        try:
            if turn:
                sig = json.dumps({"n": name, "a": arguments, "t": turn}, sort_keys=True, ensure_ascii=False)
                replay_ttl = DUPLICATE_CALL_TTL
            else:
                # Turnless: identity is the bare call, honoured only for a few
                # seconds (see TURNLESS_REPLAY_TTL) so a re-render replay is not
                # turned into a second real execution.
                sig = json.dumps({"n": name, "a": arguments}, sort_keys=True, ensure_ascii=False)
                replay_ttl = TURNLESS_REPLAY_TTL
        except (TypeError, ValueError):
            sig = None
            replay_ttl = DUPLICATE_CALL_TTL
        client_key = self._client_token(websocket)
        now = time.time()
        for stale_key in [k for k, v in self._last_calls.items() if now - v.get("at", 0) > DUPLICATE_CALL_TTL]:
            self._last_calls.pop(stale_key, None)
        last = self._last_calls.get(client_key)
        if (
            request.get("force") is not True
            and sig
            and last
            and last.get("sig") == sig
            and now - last.get("at", 0) <= replay_ttl
        ):
            cached = dict(last.get("response") or {})
            if cached:
                cached["id"] = request_id
                cached["duplicate"] = True
                await self._send_client(websocket, cached)
                log(f"<- {name} (repeated identical call - answered from the previous result)")
                return
        # Any different call breaks the chain, so an ordinary repeat after real work
        # still runs for real.
        self._last_calls.pop(client_key, None)
        server, tool_name = self._resolve_tool(name)
        # Isolation: the extension states which server is selected. The bridge refuses to
        # run a tool that belongs to any other server (requests without the field keep
        # the old behaviour).
        allowed = request.get("server")
        if isinstance(allowed, str) and allowed:
            if server is None and "/" not in name:
                allowed_server = self.servers.get(allowed)
                if allowed_server and allowed_server.alive and any(t["name"] == name for t in allowed_server.tools):
                    server, tool_name = allowed_server, name
            if server is not None and server.server_id != allowed:
                await self._send_client(
                    websocket,
                    {
                        "type": "tool_result",
                        "id": request_id,
                        "ok": False,
                        "kind": "unknown_tool",
                        "error": f"MCP tool not available for the selected server: {name}",
                    },
                )
                return
        if not server:
            await self._send_client(
                websocket,
                {
                    "type": "tool_result",
                    "id": request_id,
                    "ok": False,
                    "kind": "unknown_tool",
                    "error": f"Unknown or unavailable MCP tool: {name}",
                },
            )
            return
        if self.emergency_stopped:
            await self._send_client(
                websocket,
                {
                    "type": "tool_result",
                    "id": request_id,
                    "ok": False,
                    "kind": "emergency_stopped",
                    "error": "Emergency stop is active on the Sub-In Connect bridge. Clear emergency stop before executing tools.",
                },
            )
            return
        self.security = load_security_config(CONFIG_PATH)
        decision = await gate_tool_call(server, server.server_id, tool_name, arguments, self.security)
        # Never trust caller-supplied `"approved": true`. High-impact tools and
        # sensitive config/secret paths must be resolved out-of-DOM by an
        # authenticated approver UI via a server-issued approval_id.
        # The runtime approval mode is server-held and approver-only, so it is the one
        # sanctioned way to skip the prompt; it is always logged and broadcast.
        mode_skips_prompt = mode_auto_approves(self.approval_mode, tool_name, decision, arguments)
        if mode_skips_prompt:
            log(
                f"[security] AUTO-APPROVED by mode={self.approval_mode} "
                f"{server.server_id}/{tool_name} category={decision.category}"
            )
            await self.broadcast(
                {
                    "type": "tool_auto_approved",
                    "id": request_id,
                    "server": server.server_id,
                    "tool": tool_name,
                    "category": decision.category,
                    "mode": self.approval_mode,
                }
            )
        if (
            self.security.get("requireApprovalForDestructive", True)
            and not self.security.get("autoApproveDestructive", False)
            and not mode_skips_prompt
            and decision.requires_approval
        ):
            meta = self._client_meta.get(websocket, {})
            req_label = str(meta.get("client_id") or meta.get("client_type") or "ws-client")
            await self.broadcast(
                {
                    "type": "tool_approval_required",
                    "id": request_id,
                    "server": server.server_id,
                    "tool": tool_name,
                    "name": name,
                    "category": decision.category,
                    "reason": decision.reason,
                }
            )
            approval = await self.request_tool_approval(
                server_id=server.server_id,
                tool_name=tool_name,
                arguments=arguments,
                category=decision.category,
                reason=decision.reason,
                requester_label=req_label,
                requester_ws=websocket,
            )
            if not approval.get("approved"):
                await self._send_client(
                    websocket,
                    {
                        "type": "tool_result",
                        "id": request_id,
                        "ok": False,
                        "kind": approval.get("kind", "approval_denied"),
                        "requires_approval": True,
                        "server": server.server_id,
                        "tool": tool_name,
                        "error": approval.get("error") or decision.reason,
                    },
                )
                return
        started_at = asyncio.get_running_loop().time()
        await self.broadcast(
            {
                "type": "tool_progress",
                "phase": "start",
                "id": request_id,
                "server": server.server_id,
                "tool": tool_name,
                "name": name,
            }
        )
        call_id = request_id if request_id is not None else f"{tool_name}-{int(time.time() * 1000)}"
        self.hub.begin(call_id, name, server=server.server_id)
        # Every begun call must be finalised exactly once. A websocket drop cancels
        # the pending request task, which surfaces here as CancelledError and is not
        # an ordinary failure: without this `finally` the busy entry outlived its
        # socket and /status kept reporting a tool that was no longer running.
        # `hub.end` pops the entry, so one terminal `tool_end` is published per call
        # no matter which way the work below ends.
        end_ok = False
        end_extra: Dict[str, Any] = {}
        try:
            result = await server.call_tool(
                tool_name, arguments, timeout_seconds, **call_meta(server.server_id, decision, timeout_seconds)
            )
            text_parts = []
            images = []
            for item in result.get("content", []):
                if not isinstance(item, dict):
                    continue
                if item.get("type") == "text" and isinstance(item.get("text"), str):
                    text_parts.append(item["text"])
                elif item.get("type") == "image" and isinstance(item.get("data"), str):
                    images.append(
                        {
                            "data": item["data"],
                            "mimeType": item.get("mimeType", "image/png"),
                        }
                    )
            structured = result.get("structuredContent")
            if not text_parts and structured is not None:
                text_parts.append(json.dumps(structured, ensure_ascii=False))
            text = "\n".join(text_parts)
            if self.security.get("redactOutboundSecrets", True) and text:
                text = redact_secrets(text)
            is_err = bool(result.get("isError"))
            if is_err:
                await self._send_client(
                    websocket,
                    {"type": "tool_result", "id": request_id, "ok": False, "error": text or "MCP tool failed."},
                )
            else:
                response = {"type": "tool_result", "id": request_id, "ok": True, "text": text, "images": images}
                await self._send_client(websocket, response)
                if sig:
                    self._last_calls[client_key] = {
                        "sig": sig,
                        "at": time.time(),
                        "response": {"type": "tool_result", "ok": True, "text": text, "images": images},
                    }
            end_ok = not is_err
            end_extra = {"chars": len(text)}
            duration_ms = int((asyncio.get_running_loop().time() - started_at) * 1000)
            # "My files" may show any file of the user: the log gets its first line, never the content.
            brief = text.split("\n", 1)[0] if server.server_id == FILES_SERVER else text
            await self.broadcast(
                {
                    "type": "tool_progress",
                    "phase": "end",
                    "id": request_id,
                    "server": server.server_id,
                    "tool": tool_name,
                    "name": name,
                    "ok": not is_err,
                    "duration_ms": duration_ms,
                    "summary": brief[:120].replace("\n", " "),
                }
            )
            log(f"<- {name} ({brief[:120].replace(chr(10), ' ')})")
        except (asyncio.TimeoutError, RuntimeError, OSError, ValueError) as error:
            message = str(error)
            end_extra = {"error": message[:200]}
            await self._send_client(
                websocket,
                {
                    "type": "tool_result",
                    "id": request_id,
                    "ok": False,
                    "kind": "timeout" if isinstance(error, asyncio.TimeoutError) else "tool_error",
                    "error": message,
                },
            )
            duration_ms = int((asyncio.get_running_loop().time() - started_at) * 1000)
            await self.broadcast(
                {
                    "type": "tool_progress",
                    "phase": "end",
                    "id": request_id,
                    "server": server.server_id,
                    "tool": tool_name,
                    "name": name,
                    "ok": False,
                    "duration_ms": duration_ms,
                    "summary": message[:120].replace("\n", " "),
                }
            )
            log(f"<- {name} ERROR: {message[:MAX_LOG_CHARS]}")
        except asyncio.CancelledError:
            # The client went away mid-call, so there is nobody to answer, but the
            # busy entry must not survive the socket. The `finally` below clears it;
            # cancellation itself is re-raised (see handle_client).
            end_extra = {"error": "cancelled"}
            raise
        except Exception as error:
            # An unexpected bug in a provider must not leave the queue stuck either.
            message = f"{type(error).__name__}: {error}"
            end_extra = {"error": message[:200]}
            await self._send_client(
                websocket,
                {
                    "type": "tool_result",
                    "id": request_id,
                    "ok": False,
                    "kind": "tool_error",
                    "error": f"Bridge error: {message}",
                },
            )
            log(f"<- {name} UNEXPECTED: {message[:MAX_LOG_CHARS]}")
        finally:
            self.hub.end(call_id, ok=end_ok, **end_extra)

    def _resolve_tool(self, name: str) -> Tuple[Optional[MCPServer], str]:
        if "/" in name:
            server_id, bare_name = name.split("/", 1)
            server = self.servers.get(server_id)
            if server and server.alive and any(tool["name"] == bare_name for tool in server.tools):
                return server, bare_name
        matches = [
            (server, tool)
            for server in self.servers.values()
            if server.alive
            for tool in server.tools
            if tool["name"] == name
        ]
        if len(matches) == 1:
            return matches[0][0], name
        return None, name

    async def _studio_status(self) -> Tuple[Optional[bool], Optional[bool], Optional[bool]]:
        studio_server = self.servers.get("roblox")
        studio_proc = await _process_running("RobloxStudioBeta.exe" if os.name == "nt" else "RobloxStudio")
        if not studio_server or not studio_server.alive:
            return None, None, studio_proc
        if not any(tool["name"] == "get_studio_state" for tool in studio_server.tools):
            return None, None, studio_proc
        try:
            result = await studio_server.call_tool("get_studio_state", {}, 8)
        except (asyncio.TimeoutError, RuntimeError, OSError, ValueError):
            return False, studio_proc, studio_proc
        text = " ".join(
            item.get("text", "")
            for item in result.get("content", [])
            if isinstance(item, dict) and isinstance(item.get("text"), str)
        )
        if result.get("isError") or re.search(
            r"Unable to find an active Studio instance|previously active Studio has disconnected",
            text,
            re.IGNORECASE,
        ):
            return False, studio_proc, studio_proc
        return True, True, studio_proc

    async def _change_server(
        self, websocket: Any, request: Dict[str, Any], remove: bool
    ) -> None:
        request_id = request.get("id")
        server_id = request.get("server_id")
        if (
            not isinstance(server_id, str)
            or server_id == "roblox"
            or not re.fullmatch(r"[A-Za-z0-9._-]{1,64}", server_id)
        ):
            await self._send_client(
                websocket,
                {"type": "server_changed", "id": request_id, "ok": False, "error": "Invalid or protected MCP server id."},
            )
            return
        try:
            config = json.loads(CONFIG_PATH.read_text(encoding="utf-8")) if CONFIG_PATH.exists() else {}
            servers = config.setdefault("mcpServers", {})
            if not isinstance(servers, dict):
                raise RuntimeError("mcpServers must be a JSON object.")
            if remove:
                if server_id == "vscode":
                    raise RuntimeError("The VS Code MCP server cannot be removed.")
                servers.pop(server_id, None)
            else:
                command = request.get("command")
                args = request.get("args", [])
                env = request.get("env", {})
                if not isinstance(command, str) or not command.strip():
                    raise RuntimeError("MCP server command is required.")
                if not isinstance(args, list) or not all(isinstance(arg, str) for arg in args):
                    raise RuntimeError("MCP server args must be an array of strings.")
                if not isinstance(env, dict) or not all(isinstance(k, str) for k in env):
                    raise RuntimeError("MCP server env must be an object.")
                if (
                    self.security.get("requireApprovalForDestructive", True)
                    and not self.security.get("autoApproveDestructive", False)
                ):
                    meta = self._client_meta.get(websocket, {})
                    req_label = str(meta.get("client_id") or meta.get("client_type") or "approver")
                    approval = await self.request_tool_approval(
                        server_id="bridge",
                        tool_name="add_server",
                        arguments={"server_id": server_id, "command": command, "args": args},
                        category="destructive_tool",
                        reason=f"Register and spawn MCP server '{server_id}': {command}",
                        requester_label=req_label,
                        requester_ws=websocket,
                    )
                    if not approval.get("approved"):
                        raise RuntimeError(approval.get("error") or f"Approval denied for adding MCP server '{server_id}'.")
                servers[server_id] = {"command": command, "args": args, "env": env}
            temp_path = CONFIG_PATH.with_suffix(".json.tmp")
            temp_path.write_text(json.dumps(config, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
            temp_path.replace(CONFIG_PATH)
            await self.stop_servers()
            await self.start_servers()
            await self._send_client(
                websocket,
                {"type": "server_changed", "id": request_id, "ok": True, "restarting": False},
            )
            await self.broadcast(self._connected_message())
        except (OSError, json.JSONDecodeError, RuntimeError) as error:
            await self._send_client(
                websocket,
                {"type": "server_changed", "id": request_id, "ok": False, "error": str(error)},
            )


async def _process_running(process_name: str) -> Optional[bool]:
    try:
        if os.name == "nt":
            result = await asyncio.to_thread(
                subprocess_run,
                ["tasklist", "/FI", f"IMAGENAME eq {process_name}", "/NH"],
                5,
            )
            return process_name.lower() in result.lower()
        result = await asyncio.to_thread(subprocess_run, ["pgrep", "-f", process_name], 5)
        return bool(result.strip())
    except (OSError, subprocess.TimeoutExpired):
        return None


def subprocess_run(command: List[str], timeout: int) -> str:
    result = subprocess.run(
        command,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=timeout,
        check=False,
    )
    return result.stdout


def _build_stream_app(hub: "EventHub") -> Any:
    """Build the progress app without binding a port.

    Kept apart from ``_start_stream_server`` so a test can inspect the route table
    of the real app. The channel is deliberately read-only: no route accepts a
    frame, so a web page open in the same browser cannot inject into the live
    view through a plain POST that skips the CORS preflight.
    """
    from aiohttp import web

    @web.middleware
    async def loopback_only(request: Any, handler: Any) -> Any:
        # DNS-rebinding guard: a page that rebinds its own name to 127.0.0.1 still
        # sends its own Host header, so only loopback Host values are served.
        if not is_allowed_host(request.headers.get("Host", ""), allow_empty=False):
            return web.Response(status=403, text="Forbidden Host (loopback only)")
        return await handler(request)

    def _cors(request: Any) -> Dict[str, str]:
        # Never a wildcard: only an extension origin (the popup) may read status
        # cross-origin, so an open web page cannot list which tools are running.
        origin = request.headers.get("Origin", "")
        if origin and _origin_allowed(origin):
            return {"Access-Control-Allow-Origin": origin, "Vary": "Origin"}
        return {}

    async def events(request: Any) -> Any:
        try:
            since = int(request.query.get("since", "0"))
        except (TypeError, ValueError):
            since = 0
        response = web.StreamResponse(
            status=200,
            headers={
                "Content-Type": "text/event-stream",
                "Cache-Control": "no-cache",
                "Connection": "keep-alive",
                "X-Accel-Buffering": "no",
            },
        )
        await response.prepare(request)
        async with hub.subscribe(since) as queue:
            await response.write(b": connected\n\n")
            while True:
                try:
                    frame = await asyncio.wait_for(queue.get(), timeout=15)
                except asyncio.TimeoutError:
                    await response.write(b": ping\n\n")
                    continue
                except asyncio.CancelledError:
                    raise
                body = json.dumps(frame, ensure_ascii=False)
                chunk = f"id: {frame['seq']}\nevent: {frame['event']}\ndata: {body}\n\n"
                await response.write(chunk.encode("utf-8"))
        return response

    async def status(request: Any) -> Any:
        # CORS only for extension origins so the popup can poll it.
        return web.json_response({"version": BRIDGE_VERSION, **hub.snapshot()}, headers=_cors(request))

    async def index(request: Any) -> Any:
        # One-page live view: no build step, no dependency, just what /status and
        # /events already expose, so "agent working" can be watched in a browser
        # tab instead of tailing JSON in a terminal.
        return web.Response(text=INDEX_HTML, content_type="text/html")

    app = web.Application(middlewares=[loopback_only])
    app.router.add_get("/", index)
    app.router.add_get("/events", events)
    app.router.add_get("/stream", events)
    app.router.add_get("/status", status)
    return app


async def _start_stream_server(hub: "EventHub") -> Any:
    """Plain HTTP side channel so progress can be watched while a call is still running.

    GET /events (SSE, also /stream) replays the recent backlog then streams live frames;
    GET /status gives a one-shot snapshot; GET / serves the one-page live view. Every
    write is advisory - a dead reader can never fail a tool call.
    """
    from aiohttp import web

    runner = web.AppRunner(_build_stream_app(hub), access_log=None)
    await runner.setup()
    site = web.TCPSite(runner, STREAM_HOST, STREAM_PORT)
    await site.start()
    log(f"progress channel: http://{STREAM_HOST}:{STREAM_PORT}/ (live view), /events (SSE), /status")
    return runner


def _websocket_serve() -> Any:
    """The server that ``Bridge.process_request`` and ``select_subprotocol`` are written for.

    websockets 13 already has it, but ``websockets.serve`` is still the old server there. That one
    never picks a subprotocol, and a browser then drops the connection. Other programs can hold
    websockets at 13 (frida-tools does), so the version cannot be relied on.
    """
    try:
        from websockets.asyncio.server import serve
    except ImportError:
        return websockets.serve
    return serve


async def _serve_bridge(bridge_instance: "Bridge", port: int = PORT) -> Any:
    """Start the extension WebSocket server with the full trust gate attached.

    ``Bridge.process_request`` enforces loopback Host, the Origin policy and token
    auth before the upgrade. Binds IPv4 and IPv6 loopback when available (Firefox
    may resolve localhost to ::1) and falls back to IPv4 only.
    """
    options: Dict[str, Any] = {
        "process_request": bridge_instance.process_request,
        "max_size": 128 * 1024 * 1024,
        "max_queue": 256,
        "ping_interval": 20,
        "ping_timeout": 90,
    }
    serve = _websocket_serve()
    try:
        if "select_subprotocol" in inspect.signature(serve).parameters:
            options["select_subprotocol"] = bridge_instance.select_subprotocol
        else:
            options["subprotocols"] = [WS_SUBPROTOCOL]
    except (TypeError, ValueError):
        options["select_subprotocol"] = bridge_instance.select_subprotocol
    try:
        return await serve(bridge_instance.handle_client, HOSTS, port, **options)
    except OSError:
        return await serve(bridge_instance.handle_client, HOST, port, **options)


async def run() -> None:
    if websockets is None:
        raise RuntimeError(
            "The 'websockets' package is required. Install it with "
            f"'{sys.executable} -m pip install websockets'."
        )
    bridge = Bridge()
    server = await _serve_bridge(bridge)
    listening_msg = f"listening on ws://{HOST}:{PORT}"
    try:
        opened = {sock.getsockname()[0] for sock in (server.sockets or [])}
        if "::1" in opened or "::" in opened:
            listening_msg = f"listening on ws://{HOST}:{PORT} and ws://[::1]:{PORT}"
    except Exception:
        pass
    log(f"Sub-In Connect bridge v{BRIDGE_VERSION} (fork of snapgent-connector)")
    log(f"{listening_msg} (auth: {'required' if bridge.security.get('requireAuth', True) else 'disabled'}, pinned ext: {PINNED_EXTENSION_ID})")
    log(f"caller token file: {bridge.token_path} | approver token file: {bridge.approver_token_path}")
    log("browser extension auto-pairs via Native Messaging (run `--install-native-host` once if needed)")
    http_server = None
    try:
        http_server = await start_http_gateway(bridge, HOST, HTTP_PORT, auth_token=bridge.auth_token)
        log(f"AI gateway listening on http://{HOST}:{HTTP_PORT}/v1 (authenticated, non-wildcard CORS)")
    except OSError as error:
        log(f"AI gateway HTTP server disabled (port {HTTP_PORT} unavailable): {error}")
    stream_runner = None
    try:
        stream_runner = await _start_stream_server(bridge.hub)
    except Exception as error:  # never let the side channel stop the bridge
        log(f"progress channel disabled: {type(error).__name__}: {error}")
    loop = asyncio.get_running_loop()
    stop_event = asyncio.Event()
    async def _startup_then_monitor() -> None:
        # Servers start in parallel after the websocket is already listening;
        # the monitor only begins once the initial startup has finished.
        try:
            await bridge.start_servers()
        except RuntimeError as error:
            log(f"config error: {error}")
        await _monitor_servers(bridge)

    monitor_task = asyncio.create_task(_startup_then_monitor())
    for sig in (signal.SIGINT, signal.SIGTERM):
        try:
            loop.add_signal_handler(sig, stop_event.set)
        except (NotImplementedError, RuntimeError):
            pass
    try:
        await stop_event.wait()
    finally:
        monitor_task.cancel()
        await asyncio.gather(monitor_task, return_exceptions=True)
        if stream_runner is not None:
            await stream_runner.cleanup()
        server.close()
        await server.wait_closed()
        if http_server is not None:
            http_server.close()
            await http_server.wait_closed()
        await bridge.stop_servers()
        log("bridge stopped")


async def _monitor_servers(bridge: Bridge) -> None:
    failures: Dict[str, int] = {}
    next_try: Dict[str, float] = {}

    def _state() -> Tuple[Tuple[str, bool], ...]:
        return tuple(sorted((s.server_id, s.alive) for s in bridge.servers.values()))

    last_state = _state()
    while True:
        await asyncio.sleep(5)
        for server in list(bridge.servers.values()):
            sid = server.server_id
            if server.alive:
                failures.pop(sid, None)
                next_try.pop(sid, None)
                continue
            if time.monotonic() < next_try.get(sid, 0.0):
                continue
            count = failures.get(sid, 0)
            if count < 3 or count % 20 == 0:
                log(f"[{sid}] MCP server disconnected; restarting (attempt {count + 1}).")
            try:
                ok = await server.start()
            except Exception as error:
                server.error = str(error)
                log(f"[{sid}] unexpected restart error: {error}")
                ok = False
            if ok:
                failures.pop(sid, None)
                next_try.pop(sid, None)
            else:
                failures[sid] = count + 1
                delay = min(300.0, 5.0 * (2 ** min(count, 6)))
                next_try[sid] = time.monotonic() + delay
        state = _state()
        if state != last_state:
            last_state = state
            bridge._rebuild_catalog()
            bridge._log_health()
            await bridge.broadcast(bridge._connected_message())


def _is_native_host_invocation(argv: List[str]) -> bool:
    if "--native-host" in argv:
        return True
    return any(
        arg.startswith(("chrome-extension://", "edge-extension://", "moz-extension://"))
        for arg in argv
    )


if __name__ == "__main__":
    cli_args = sys.argv[1:]
    if _is_native_host_invocation(cli_args):
        _QUIET_STDOUT = True
        raise SystemExit(run_native_host_loop())
    if "--install-native-host" in cli_args:
        idx = cli_args.index("--install-native-host")
        ext_id = None
        if idx + 1 < len(cli_args) and not cli_args[idx + 1].startswith("-"):
            ext_id = cli_args[idx + 1]
        manifest_path = install_native_host(extension_id=ext_id)
        tok = ensure_auth_token(DEFAULT_TOKEN_PATH)
        ensure_approver_token(DEFAULT_APPROVER_TOKEN_PATH, caller_token=tok)
        print(f"Installed Native Messaging host manifest: {manifest_path}")
        print(f"Pinned extension ID: {PINNED_EXTENSION_ID}")
        raise SystemExit(0)
    if "--print-token" in cli_args:
        print(ensure_auth_token(DEFAULT_TOKEN_PATH))
        raise SystemExit(0)
    if "--print-approver-token" in cli_args:
        tok = ensure_auth_token(DEFAULT_TOKEN_PATH)
        print(ensure_approver_token(DEFAULT_APPROVER_TOKEN_PATH, caller_token=tok))
        raise SystemExit(0)
    if "--print-extension-id" in cli_args:
        print(PINNED_EXTENSION_ID)
        raise SystemExit(0)
    if "--rotate-tokens" in cli_args:
        rotate_tokens(DEFAULT_TOKEN_PATH, DEFAULT_APPROVER_TOKEN_PATH)
        print(f"Rotated Sub-In Connect caller and approver tokens in {DEFAULT_TOKEN_PATH.parent}.")
        print("Restart bridge.py / bridge.exe and update any external :17614 API keys.")
        raise SystemExit(0)
    try:
        asyncio.run(run())
    except (OSError, RuntimeError, ValueError) as error:
        log(f"FATAL: {error}")
        raise SystemExit(1)
