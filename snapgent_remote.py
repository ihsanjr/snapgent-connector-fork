#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-or-later
"""Sub-In Remote controller: reach a phone running the Sub-In Remote app over the internet.

Commands::

    python snapgent_remote.py pair --relay wss://relay.example.com/ws --id 123456789 [--relay-key K]
        Ask for the password shown on the phone (typed here, never in an AI chat), run the
        encrypted handshake and store a 256-bit pairing key in ~/.snapgent/remote-devices.json.
    python snapgent_remote.py devices            list paired phones
    python snapgent_remote.py forget 123456789   remove a pairing
    python snapgent_remote.py view 123456789     open a local live view (screen + touch) in the browser
    python snapgent_remote.py info 123456789     print device info (connectivity check)

``android_mcp.py`` uses :class:`RemoteLink` from this module when the AI calls
``remote_connect``. :class:`RemoteDevice` is the Python reference of the phone side; the
tests use it as a fake phone.
"""

from __future__ import annotations

import argparse
import asyncio
import base64
import getpass
import itertools
import json
import os
import secrets
import socket
import sys
import threading
import time
import webbrowser
from pathlib import Path
from typing import Any, Awaitable, Callable, Dict, Optional

import remote_protocol as rp

try:
    import websockets
except ImportError:  # pragma: no cover - reported at connect time
    websockets = None  # type: ignore[assignment]

DEFAULT_TIMEOUT = 30.0
VIEW_PORT = int(os.environ.get("SNAPGENT_REMOTE_VIEW_PORT", "17616"))


class RemoteError(RuntimeError):
    """A remote call failed; the message is meant for the user or the AI."""


def _require_ws() -> None:
    if websockets is None:
        raise RemoteError("The 'websockets' package is required: python -m pip install websockets")


async def _recv_json(ws: Any, timeout: float) -> Dict[str, Any]:
    while True:
        raw = await asyncio.wait_for(ws.recv(), timeout)
        if isinstance(raw, (bytes, bytearray)):
            continue
        try:
            data = json.loads(raw)
        except json.JSONDecodeError:
            continue
        if isinstance(data, dict) and data.get("t") not in ("pong", "peer"):
            return data


# ── controller ──────────────────────────────────────────────────────────────
class RemoteController:
    """One encrypted session to one phone (asyncio)."""

    def __init__(self) -> None:
        self.ws: Any = None
        self.cipher: Optional[rp.FrameCipher] = None
        self.device_id = ""
        self.relay = ""
        self.device_name = ""
        self._ids = itertools.count(1)
        self._pending: Dict[int, asyncio.Future] = {}
        self._reader: Optional[asyncio.Task] = None
        self.closed_reason = ""

    @property
    def connected(self) -> bool:
        return self.ws is not None and self.cipher is not None and not self.closed_reason

    async def connect(self, relay: str, device_id: str, *, password: str = "", key: bytes = b"",
                      relay_key: str = "", name: str = "") -> Dict[str, Any]:
        _require_ws()
        did = rp.normalize_device_id(device_id)
        if not password and not key:
            raise RemoteError("Give the phone's password (first time) or pair it first.")
        name = name or f"snapgent@{socket.gethostname()}"
        hs = (rp.ControllerHandshake.with_key(did, key, name) if key
              else rp.ControllerHandshake.with_password(did, password, name))
        try:
            self.ws = await websockets.connect(relay, max_size=rp.MAX_FRAME_BYTES, open_timeout=15,
                                               ping_interval=20, ping_timeout=40)
        except Exception as error:
            raise RemoteError(f"Cannot reach relay {relay}: {error}") from error
        try:
            await self.ws.send(json.dumps({"t": "connect", "v": rp.PROTOCOL_VERSION, "id": did, "key": relay_key}))
            reply = await _recv_json(self.ws, 15)
            if reply.get("t") != "connected":
                raise RemoteError(f"Relay: {reply.get('why') or reply}")
            await self.ws.send(json.dumps(hs.hello()))
            # Key derivation on the phone (PBKDF2) can take a second or two.
            hs2 = await _recv_json(self.ws, 30)
            try:
                hs3, cipher = hs.finish(hs2)
            except rp.ProtocolError as error:
                raise RemoteError(f"Handshake failed: {error}") from error
            await self.ws.send(json.dumps(hs3))
            done = await _recv_json(self.ws, 15)
            if done.get("t") != "hs_ok":
                raise RemoteError(f"Phone refused: {done.get('why') or done}")
        except asyncio.TimeoutError as error:
            await self._close_ws()
            raise RemoteError("Timed out waiting for the phone.") from error
        except Exception:
            await self._close_ws()
            raise
        self.cipher = cipher
        self.device_id = did
        self.relay = relay
        self.closed_reason = ""
        self._reader = asyncio.ensure_future(self._read_loop())
        info = await self.call("info", {}, timeout=15)
        self.device_name = str(info.get("model") or "")
        return info

    async def _read_loop(self) -> None:
        try:
            async for raw in self.ws:
                if isinstance(raw, str):
                    try:
                        data = json.loads(raw)
                    except json.JSONDecodeError:
                        continue
                    if isinstance(data, dict) and data.get("t") == "peer" and data.get("state") == "left":
                        self.closed_reason = "phone disconnected"
                        break
                    continue
                try:
                    msg = self.cipher.open(bytes(raw))  # type: ignore[union-attr]
                except rp.ProtocolError as error:
                    self.closed_reason = f"protocol error: {error}"
                    break
                fut = self._pending.pop(int(msg.get("id", -1)), None)
                if fut is not None and not fut.done():
                    fut.set_result(msg)
        except Exception as error:  # connection closed
            if not self.closed_reason:
                self.closed_reason = f"connection closed ({type(error).__name__})"
        finally:
            if not self.closed_reason:
                self.closed_reason = "connection closed"
            for fut in self._pending.values():
                if not fut.done():
                    fut.set_exception(RemoteError(f"Remote session ended: {self.closed_reason}"))
            self._pending.clear()

    async def call(self, method: str, params: Optional[Dict[str, Any]] = None, timeout: float = DEFAULT_TIMEOUT) -> Any:
        if not self.connected:
            raise RemoteError(f"Not connected to a phone{': ' + self.closed_reason if self.closed_reason else ''}.")
        rid = next(self._ids)
        fut = asyncio.get_running_loop().create_future()
        self._pending[rid] = fut
        await self.ws.send(self.cipher.seal({"id": rid, "m": method, "p": params or {}}))  # type: ignore[union-attr]
        try:
            msg = await asyncio.wait_for(fut, timeout)
        except asyncio.TimeoutError as error:
            self._pending.pop(rid, None)
            raise RemoteError(f"Phone did not answer '{method}' within {int(timeout)}s.") from error
        if not msg.get("ok"):
            raise RemoteError(str(msg.get("e") or f"'{method}' failed on the phone"))
        return msg.get("r")

    async def pair(self, name: str = "") -> bytes:
        result = await self.call("pair", {"name": name or f"snapgent@{socket.gethostname()}"}, timeout=20)
        key = rp.b64d(str((result or {}).get("key", "")))
        if len(key) != 32:
            raise RemoteError("Phone returned an invalid pairing key.")
        return key

    async def _close_ws(self) -> None:
        if self.ws is not None:
            try:
                await self.ws.close()
            except Exception:
                pass

    async def close(self) -> None:
        self.closed_reason = self.closed_reason or "closed by controller"
        await self._close_ws()
        if self._reader is not None:
            self._reader.cancel()


class RemoteLink:
    """Blocking wrapper around :class:`RemoteController` with its own event-loop thread."""

    def __init__(self) -> None:
        self._loop = asyncio.new_event_loop()
        self._thread = threading.Thread(target=self._loop.run_forever, name="snapgent-remote", daemon=True)
        self._thread.start()
        self.ctl = RemoteController()

    def _run(self, coro: Awaitable[Any], timeout: float) -> Any:
        return asyncio.run_coroutine_threadsafe(coro, self._loop).result(timeout + 5)

    def connect(self, relay: str, device_id: str, **kwargs: Any) -> Dict[str, Any]:
        return self._run(self.ctl.connect(relay, device_id, **kwargs), 60)

    def connect_trusted(self, device_id: str, relay: str = "", relay_key: str = "") -> Dict[str, Any]:
        did = rp.normalize_device_id(device_id)
        entry = rp.load_trusted().get(did)
        if not entry:
            raise RemoteError(
                f"Phone {did} is not paired. Run `python snapgent_remote.py pair --id {did} --relay <url>` "
                "on this computer (the password stays out of the AI chat)."
            )
        return self.connect(relay or entry.get("relay", ""), did, key=rp.b64d(entry["key"]),
                            relay_key=relay_key or entry.get("relay_key", ""))

    def call(self, method: str, params: Optional[Dict[str, Any]] = None, timeout: float = DEFAULT_TIMEOUT) -> Any:
        return self._run(self.ctl.call(method, params, timeout), timeout)

    def pair(self, name: str = "") -> bytes:
        return self._run(self.ctl.pair(name), 30)

    @property
    def connected(self) -> bool:
        return self.ctl.connected

    def status(self) -> Dict[str, Any]:
        return {
            "connected": self.ctl.connected,
            "device_id": self.ctl.device_id,
            "model": self.ctl.device_name,
            "relay": self.ctl.relay,
            "ended": self.ctl.closed_reason,
        }

    def close(self) -> None:
        try:
            self._run(self.ctl.close(), 10)
        except Exception:
            pass


# ── device side (reference / fake phone) ───────────────────────────────────
Handler = Callable[[str, Dict[str, Any]], Awaitable[Any]]


class RemoteDevice:
    """Python implementation of the phone's side of the protocol."""

    def __init__(self, relay: str, handler: Handler, *, device_id: str = "", password: str = "",
                 relay_key: str = "", trusted: Optional[Dict[str, bytes]] = None) -> None:
        self.relay = relay
        self.handler = handler
        self.device_id = device_id or rp.new_device_id()
        self.password = password or rp.new_password()
        self.relay_key = relay_key
        self.trusted: Dict[str, bytes] = dict(trusted or {})
        self.token = secrets.token_hex(16)
        self.failures = 0
        self.ws: Any = None

    async def run(self, ready: Optional[asyncio.Event] = None) -> None:
        _require_ws()
        async with websockets.connect(self.relay, max_size=rp.MAX_FRAME_BYTES) as ws:
            self.ws = ws
            await ws.send(json.dumps({"t": "register", "v": rp.PROTOCOL_VERSION, "id": self.device_id,
                                      "token": self.token, "key": self.relay_key}))
            reply = await _recv_json(ws, 10)
            if reply.get("t") != "registered":
                raise RemoteError(f"Relay refused registration: {reply.get('why')}")
            if ready is not None:
                ready.set()
            hs: Optional[rp.DeviceHandshake] = None
            cipher: Optional[rp.FrameCipher] = None
            async for raw in ws:
                if isinstance(raw, str):
                    data = json.loads(raw)
                    t = data.get("t")
                    if t == "peer" and data.get("state") == "left":
                        hs, cipher = None, None
                    elif t == "hs1":
                        hs = rp.DeviceHandshake(self.device_id, self.password, self.trusted)
                        await ws.send(json.dumps(hs.respond(data)))
                    elif t == "hs3" and hs is not None:
                        try:
                            cipher = hs.verify(data)
                            self.failures = 0
                            await ws.send(json.dumps({"t": "hs_ok"}))
                        except rp.ProtocolError as error:
                            self.failures += 1
                            cipher = None
                            await ws.send(json.dumps({"t": "hs_fail", "why": str(error)}))
                    continue
                if cipher is None:
                    continue
                try:
                    msg = cipher.open(bytes(raw))
                except rp.ProtocolError:
                    continue
                rid, method, params = msg.get("id"), str(msg.get("m", "")), msg.get("p") or {}
                try:
                    if method == "pair":
                        key = secrets.token_bytes(32)
                        self.trusted[rp.key_id_for(key)] = key
                        result: Any = {"kid": rp.key_id_for(key), "key": rp.b64e(key)}
                    else:
                        result = await self.handler(method, params)
                    reply_msg = {"id": rid, "ok": True, "r": result}
                except Exception as error:
                    reply_msg = {"id": rid, "ok": False, "e": str(error)}
                await ws.send(cipher.seal(reply_msg))


# ── local live view (RustDesk-style screen + touch, for humans) ────────────
VIEW_HTML = """<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Sub-In Remote</title>
<style>
:root{color-scheme:dark}body{margin:0;background:#0d0f12;color:#e6e6ea;font:13px/1.4 system-ui,sans-serif;
display:flex;flex-direction:column;align-items:center;gap:10px;padding:12px}
#bar{display:flex;gap:6px;flex-wrap:wrap;justify-content:center}button,input{background:#1e2128;color:#e6e6ea;
border:1px solid #2d313a;border-radius:8px;padding:7px 11px;font:inherit}button:hover{background:#272b33}
#screen{max-height:82vh;max-width:96vw;border-radius:14px;border:1px solid #2d313a;cursor:crosshair;touch-action:none}
#st{color:#8a8f9a}</style></head><body>
<div id="bar"><button data-k="back">Back</button><button data-k="home">Home</button><button data-k="recents">Recents</button>
<button data-k="notifications">Notifications</button><input id="txt" placeholder="Type text, Enter to send" size="28">
<span id="st">connecting...</span></div>
<img id="screen" alt="phone screen" draggable="false">
<script>
const base=location.pathname.replace(/\\/$/,''),img=document.getElementById('screen'),st=document.getElementById('st');
let w=0,h=0,down=null,busy=false;
async function frame(){if(busy)return;busy=true;try{const r=await fetch(base+'/frame',{cache:'no-store'});
if(!r.ok)throw new Error(await r.text());w=+r.headers.get('X-W');h=+r.headers.get('X-H');
const u=URL.createObjectURL(await r.blob());const old=img.src;img.src=u;if(old)URL.revokeObjectURL(old);st.textContent='live';}
catch(e){st.textContent=String(e.message||e).slice(0,80);}busy=false;}
function pt(e){const b=img.getBoundingClientRect();return[Math.round((e.clientX-b.left)*w/b.width),Math.round((e.clientY-b.top)*h/b.height)];}
async function send(o){await fetch(base+'/input',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(o)});setTimeout(frame,250);}
img.addEventListener('pointerdown',e=>{down={p:pt(e),t:Date.now()};});
img.addEventListener('pointerup',e=>{if(!down)return;const p=pt(e),d=Math.hypot(p[0]-down.p[0],p[1]-down.p[1]),ms=Date.now()-down.t;
if(d<12)send(ms>600?{kind:'long_press',x:p[0],y:p[1]}:{kind:'tap',x:p[0],y:p[1]});
else send({kind:'swipe',x1:down.p[0],y1:down.p[1],x2:p[0],y2:p[1],duration_ms:Math.min(Math.max(ms,120),1500)});down=null;});
document.querySelectorAll('[data-k]').forEach(b=>b.onclick=()=>send({kind:'key',key:b.dataset.k}));
document.getElementById('txt').addEventListener('keydown',e=>{if(e.key==='Enter'&&e.target.value){send({kind:'text',text:e.target.value});e.target.value='';}});
frame();setInterval(frame,700);
</script></body></html>"""


def build_view_app(link: RemoteLink, secret: str) -> Any:
    from aiohttp import web

    def guard(request: Any) -> None:
        host = request.headers.get("Host", "").rsplit(":", 1)[0].strip("[]")
        if host not in ("127.0.0.1", "localhost", "::1") or request.match_info.get("secret") != secret:
            raise web.HTTPForbidden()

    async def page(request: Any) -> Any:
        guard(request)
        return web.Response(text=VIEW_HTML, content_type="text/html")

    async def frame(request: Any) -> Any:
        guard(request)
        try:
            shot = await asyncio.get_running_loop().run_in_executor(
                None, lambda: link.call("screenshot", {"max_width": 720, "quality": 60}, 20))
        except Exception as error:
            return web.Response(status=502, text=str(error))
        return web.Response(body=base64.b64decode(shot["data"]), content_type=shot.get("mime", "image/jpeg"),
                            headers={"X-W": str(shot.get("w", 0)), "X-H": str(shot.get("h", 0)), "Cache-Control": "no-store"})

    async def inp(request: Any) -> Any:
        guard(request)
        if request.content_type != "application/json":
            raise web.HTTPUnsupportedMediaType()
        body = await request.json()
        kind = body.get("kind")
        mapping = {
            "tap": ("tap", {"x": body.get("x"), "y": body.get("y")}),
            "long_press": ("long_press", {"x": body.get("x"), "y": body.get("y"), "duration_ms": 800}),
            "swipe": ("swipe", {k: body.get(k) for k in ("x1", "y1", "x2", "y2", "duration_ms")}),
            "key": ("key", {"key": body.get("key")}),
            "text": ("type_text", {"text": body.get("text", ""), "append": True}),
        }
        if kind not in mapping:
            raise web.HTTPBadRequest()
        method, params = mapping[kind]
        try:
            await asyncio.get_running_loop().run_in_executor(None, lambda: link.call(method, params, 15))
        except Exception as error:
            return web.json_response({"ok": False, "error": str(error)}, status=502)
        return web.json_response({"ok": True})

    app = web.Application()
    app.router.add_get("/{secret}/", page)
    app.router.add_get("/{secret}/frame", frame)
    app.router.add_post("/{secret}/input", inp)
    return app


# ── CLI ─────────────────────────────────────────────────────────────────────
def _cmd_pair(args: argparse.Namespace) -> int:
    password = args.password or getpass.getpass("Password shown on the phone: ")
    link = RemoteLink()
    try:
        info = link.connect(args.relay, args.id, password=password, relay_key=args.relay_key)
        key = link.pair(args.name)
        path = rp.remember_device(args.id, key, args.relay, args.relay_key, str(info.get("model", "")))
    except (RemoteError, rp.ProtocolError) as error:
        print(f"ERROR: {error}")
        return 1
    finally:
        link.close()
    print(f"Paired with {info.get('manufacturer', '')} {info.get('model', '')} (Android {info.get('android', '?')}).")
    print(f"Pairing key saved to {path}. The AI can now use remote_connect with device_id {rp.normalize_device_id(args.id)}.")
    return 0


def _cmd_devices(_args: argparse.Namespace) -> int:
    entries = rp.load_trusted()
    if not entries:
        print("No paired phones.")
        return 0
    for did, entry in entries.items():
        print(f"{did}  {entry.get('name', ''):<24} {entry.get('relay', '')}")
    return 0


def _cmd_forget(args: argparse.Namespace) -> int:
    print("Removed." if rp.forget_device(args.id) else "Not paired.")
    return 0


def _cmd_info(args: argparse.Namespace) -> int:
    link = RemoteLink()
    try:
        print(json.dumps(link.connect_trusted(args.id, args.relay or "", args.relay_key or ""), indent=2))
    except (RemoteError, rp.ProtocolError) as error:
        print(f"ERROR: {error}")
        return 1
    finally:
        link.close()
    return 0


def _cmd_view(args: argparse.Namespace) -> int:
    from aiohttp import web

    link = RemoteLink()
    try:
        info = link.connect_trusted(args.id, args.relay or "", args.relay_key or "")
    except (RemoteError, rp.ProtocolError) as error:
        print(f"ERROR: {error}")
        return 1
    secret = secrets.token_urlsafe(18)
    url = f"http://127.0.0.1:{args.port}/{secret}/"
    print(f"Connected to {info.get('model', 'phone')}. Live view: {url}  (Ctrl+C to stop)")
    if not args.no_browser:
        webbrowser.open(url)
    try:
        web.run_app(build_view_app(link, secret), host="127.0.0.1", port=args.port, print=None)
    finally:
        link.close()
    return 0


def _read_qr(image: str) -> str:
    import cv2

    detector = cv2.QRCodeDetector()
    if image:
        frame = cv2.imread(image)
        return detector.detectAndDecode(frame)[0] if frame is not None else ""
    camera = cv2.VideoCapture(0)
    try:
        for _ in range(300):  # about 30 seconds
            ok, frame = camera.read()
            if ok:
                text = detector.detectAndDecode(frame)[0]
                if text:
                    return text
            cv2.waitKey(100)
        return ""
    finally:
        camera.release()


def _cmd_scan(args: argparse.Namespace) -> int:
    try:
        raw = _read_qr(args.image)
    except ImportError:
        print("ERROR: opencv-python is required to scan QR codes (pip install opencv-python).")
        return 1
    try:
        data = json.loads(raw)
        if not isinstance(data, dict) or data["v"] != 1 or not str(data["relay"]).startswith(("ws://", "wss://")):
            raise ValueError
        exp = int(data.get("exp") or 0)
        if exp > 0 and exp < int(time.time() * 1000):
            print("ERROR: pairing QR expired; tap Show pairing QR again on the phone.")
            return 1
        pair_args = argparse.Namespace(relay=data["relay"], id=data["id"], password=data["pw"],
                                       relay_key=data.get("rk", ""), name=args.name)
    except (ValueError, KeyError, TypeError):
        print("ERROR: no valid Sub-In pairing QR found.")
        return 1
    print(f"Pairing through relay {pair_args.relay}")
    return _cmd_pair(pair_args)


def _load_bridge_token(readonly: bool) -> str:
    filename = "auth-token" if readonly else "approver-token"
    path = Path.home() / ".snapgent" / filename
    if not path.exists():
        raise RemoteError(f"Token file not found: {path}. Start bridge.py once first.")
    token = path.read_text(encoding="utf-8").strip()
    if not token:
        raise RemoteError(f"Token file is empty: {path}.")
    return token


def build_bridge_pair_payload(url: str, token: str, *, readonly: bool = False, ttl_seconds: int = 120,
                              now_ms: Optional[int] = None) -> Dict[str, Any]:
    if not str(url).startswith(("ws://", "wss://")):
        raise ValueError("Bridge URL must start with ws:// or wss://")
    if not str(token).strip():
        raise ValueError("Bridge token is empty")
    now = int(now_ms if now_ms is not None else time.time() * 1000)
    payload: Dict[str, Any] = {
        "v": 1,
        "kind": "bridge",
        "url": str(url).strip(),
        "token": str(token).strip(),
        "mode": "readonly" if readonly else "approver",
    }
    if ttl_seconds > 0:
        payload["exp"] = now + int(ttl_seconds) * 1000
    return payload


def build_bridge_deep_link(payload: Dict[str, Any]) -> str:
    from urllib.parse import urlencode

    params = {
        "url": payload["url"],
        "token": payload["token"],
        "mode": payload.get("mode", "approver"),
    }
    if payload.get("exp"):
        params["exp"] = str(payload["exp"])
    return "subin://bridge?" + urlencode(params)


def _cmd_bridge_pair(args: argparse.Namespace) -> int:
    import shutil
    import subprocess

    try:
        token = _load_bridge_token(args.readonly)
        url = args.url or f"ws://{args.host}:{args.port}"
        payload = build_bridge_pair_payload(url, token, readonly=args.readonly, ttl_seconds=args.ttl)
    except (RemoteError, ValueError) as error:
        print(f"ERROR: {error}")
        return 1
    link = build_bridge_deep_link(payload)
    code_json = json.dumps(payload)
    print(f"Mode: {payload['mode']}  URL: {payload['url']}  TTL: {args.ttl}s")
    if args.push_adb:
        adb = shutil.which("adb")
        if not adb:
            print("ERROR: adb not found on PATH.")
            return 1
        cmd = [adb]
        if args.serial:
            cmd += ["-s", args.serial]
        cmd += ["shell", "am", "start", "-a", "android.intent.action.VIEW", "-d", link]
        proc = subprocess.run(cmd, capture_output=True, text=True)
        if proc.returncode != 0:
            print(f"ERROR: adb failed: {(proc.stderr or proc.stdout).strip()}")
            return 1
        print("Sent pairing link straight to the phone via adb.")
        return 0
    if args.out:
        try:
            import qrcode
        except ImportError:
            print("ERROR: install 'qrcode' to write a PNG QR file (pip install qrcode).")
            return 1
        qrcode.make(code_json).save(args.out)
        print(f"Saved pairing QR to {args.out} (delete it after pairing).")
    else:
        try:
            import qrcode

            qr = qrcode.QRCode(border=1)
            qr.add_data(code_json)
            qr.print_ascii(invert=True)
        except ImportError:
            print("(Tip: install 'qrcode' for terminal ASCII QR rendering.)")
    print("\nDeep link (paste in app or open via adb):")
    print(link)
    print("\nJSON pairing code (Paste pairing code in app):")
    print(code_json)
    return 0


def main(argv: Optional[list] = None) -> int:
    parser = argparse.ArgumentParser(description="Sub-In Remote controller")
    sub = parser.add_subparsers(dest="cmd", required=True)
    p = sub.add_parser("pair", help="pair with a phone using the password it shows")
    p.add_argument("--relay", required=True, help="relay URL, e.g. wss://relay.example.com/ws")
    p.add_argument("--id", required=True, help="9-digit device ID shown in the app")
    p.add_argument("--relay-key", default=os.environ.get("SNAPGENT_RELAY_KEY", ""))
    p.add_argument("--password", default="", help=argparse.SUPPRESS)
    p.add_argument("--name", default="")
    p.set_defaults(fn=_cmd_pair)
    p = sub.add_parser("devices", help="list paired phones")
    p.set_defaults(fn=_cmd_devices)
    p = sub.add_parser("forget", help="remove a pairing")
    p.add_argument("id")
    p.set_defaults(fn=_cmd_forget)
    for name, fn in (("info", _cmd_info), ("view", _cmd_view)):
        p = sub.add_parser(name)
        p.add_argument("id")
        p.add_argument("--relay", default="")
        p.add_argument("--relay-key", default="")
        if name == "view":
            p.add_argument("--port", type=int, default=VIEW_PORT)
            p.add_argument("--no-browser", action="store_true")
        p.set_defaults(fn=fn)
    p = sub.add_parser("scan", help="pair by reading the phone's QR code")
    p.add_argument("--image", default="", help="screenshot file; uses the webcam when left out")
    p.add_argument("--name", default="")
    p.set_defaults(fn=_cmd_scan)
    p = sub.add_parser("bridge-pair", help="generate a PC -> phone bridge console pairing link/code")
    p.add_argument("--url", default="", help="explicit bridge WebSocket URL (overrides --host/--port)")
    p.add_argument("--host", default="127.0.0.1")
    p.add_argument("--port", type=int, default=17613)
    p.add_argument("--readonly", action="store_true", help="use caller auth-token instead of approver-token")
    p.add_argument("--ttl", type=int, default=120, help="seconds before the pairing code expires (0 = no expiry)")
    p.add_argument("--out", default="", help="optional QR PNG output path (requires qrcode)")
    p.add_argument("--push-adb", action="store_true", help="open the pairing deep link on a USB-connected phone")
    p.add_argument("--serial", default="", help="optional adb device serial for --push-adb")
    p.set_defaults(fn=_cmd_bridge_pair)
    args = parser.parse_args(argv)
    return int(args.fn(args))


if __name__ == "__main__":
    sys.exit(main())
