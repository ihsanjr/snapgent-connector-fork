#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-or-later
"""Snapgent Remote relay: pairs a phone and a controller and forwards their frames.

Run it where both sides can reach it (a VPS, a port-forwarded PC, or behind a
tunnel such as cloudflared / Tailscale Funnel)::

    python snapgent_relay.py --host 0.0.0.0 --port 21118 --key <shared-relay-key>

The relay only routes. Every frame after the handshake is end-to-end encrypted
between the phone and the controller (see remote_protocol.py), so the relay never
holds a key. ``--key`` (or ``SNAPGENT_RELAY_KEY``) stops strangers from using your
relay; it is not what protects the phone - the device password / pairing key is.

Wire messages (JSON text):
    device     -> relay  {"t":"register","v":1,"id":"123456789","token":"<hex>","key":"<relay key>"}
    controller -> relay  {"t":"connect","v":1,"id":"123456789","key":"<relay key>"}
    relay      -> both   {"t":"registered"} / {"t":"connected"} / {"t":"peer","state":"joined|left"}
                         {"t":"error","why":"..."}
Afterwards the relay forwards binary frames and the handshake messages hs1/hs2/hs3/hs_ok/hs_fail.
"""

from __future__ import annotations

import argparse
import asyncio
import hmac
import json
import os
import re
import sys
import time
from dataclasses import dataclass, field
from typing import Any, Dict, Optional

from aiohttp import WSMsgType, web

RELAY_VERSION = "1.0.0"
MAX_FRAME_BYTES = 16 * 1024 * 1024
HELLO_TIMEOUT_S = 10.0
TOKEN_HOLD_S = 600.0
FORWARD_TYPES = {"hs1", "hs2", "hs3", "hs_ok", "hs_fail"}
ID_RE = re.compile(r"^[1-9]\d{8}$")
TOKEN_RE = re.compile(r"^[0-9a-f]{32,128}$")


def log(message: str) -> None:
    print(f"[relay {time.strftime('%H:%M:%S')}] {message}", flush=True)


@dataclass
class Slot:
    token: str
    device: Optional[web.WebSocketResponse] = None
    controller: Optional[web.WebSocketResponse] = None
    released_at: float = 0.0
    stats: Dict[str, int] = field(default_factory=lambda: {"frames": 0, "bytes": 0})


class Relay:
    def __init__(self, relay_key: str = "", max_devices: int = 1000) -> None:
        self.relay_key = relay_key
        self.max_devices = max_devices
        self.slots: Dict[str, Slot] = {}
        self.lock = asyncio.Lock()

    def _key_ok(self, presented: Any) -> bool:
        if not self.relay_key:
            return True
        return isinstance(presented, str) and hmac.compare_digest(presented, self.relay_key)

    def _prune(self) -> None:
        now = time.monotonic()
        for did in [d for d, s in self.slots.items()
                    if s.device is None and s.controller is None and now - s.released_at > TOKEN_HOLD_S]:
            self.slots.pop(did, None)

    @staticmethod
    async def _send(ws: Optional[web.WebSocketResponse], payload: Dict[str, Any]) -> None:
        if ws is None or ws.closed:
            return
        try:
            await ws.send_str(json.dumps(payload))
        except (ConnectionResetError, RuntimeError):
            pass

    async def handle(self, request: web.Request) -> web.WebSocketResponse:
        ws = web.WebSocketResponse(heartbeat=20.0, max_msg_size=MAX_FRAME_BYTES)
        await ws.prepare(request)
        try:
            first = await ws.receive(timeout=HELLO_TIMEOUT_S)
        except asyncio.TimeoutError:
            await ws.close(code=4000, message=b"hello timeout")
            return ws
        if first.type != WSMsgType.TEXT:
            await ws.close(code=4000, message=b"expected hello")
            return ws
        try:
            hello = json.loads(first.data)
        except json.JSONDecodeError:
            hello = {}
        if not isinstance(hello, dict) or not self._key_ok(hello.get("key")):
            await self._send(ws, {"t": "error", "why": "relay key rejected"})
            await ws.close(code=4001)
            return ws
        did = str(hello.get("id", ""))
        if not ID_RE.match(did):
            await self._send(ws, {"t": "error", "why": "bad device id"})
            await ws.close(code=4000)
            return ws
        kind = hello.get("t")
        if kind == "register":
            await self._serve_device(ws, did, str(hello.get("token", "")))
        elif kind == "connect":
            await self._serve_controller(ws, did)
        else:
            await self._send(ws, {"t": "error", "why": "unknown hello"})
            await ws.close(code=4000)
        return ws

    async def _serve_device(self, ws: web.WebSocketResponse, did: str, token: str) -> None:
        if not TOKEN_RE.match(token):
            await self._send(ws, {"t": "error", "why": "bad device token"})
            await ws.close(code=4000)
            return
        async with self.lock:
            self._prune()
            slot = self.slots.get(did)
            if slot is not None and not hmac.compare_digest(slot.token, token):
                # Another phone owns this ID (live, or recently): refuse rather than hijack.
                await self._send(ws, {"t": "error", "why": "id in use"})
                await ws.close(code=4003)
                return
            if slot is None:
                if len(self.slots) >= self.max_devices:
                    await self._send(ws, {"t": "error", "why": "relay full"})
                    await ws.close(code=4004)
                    return
                slot = self.slots[did] = Slot(token=token)
            old = slot.device
            slot.device = ws
        if old is not None and not old.closed:
            await old.close(code=4005, message=b"replaced")
        await self._send(ws, {"t": "registered", "relay": RELAY_VERSION})
        if slot.controller is not None:
            await self._send(ws, {"t": "peer", "state": "joined"})
        log(f"device {did[:3]}****** online")
        try:
            await self._pump(ws, slot, from_device=True)
        finally:
            async with self.lock:
                if slot.device is ws:
                    slot.device = None
                    slot.released_at = time.monotonic()
                ctl = slot.controller
            await self._send(ctl, {"t": "peer", "state": "left"})
            log(f"device {did[:3]}****** offline")

    async def _serve_controller(self, ws: web.WebSocketResponse, did: str) -> None:
        async with self.lock:
            slot = self.slots.get(did)
            if slot is None or slot.device is None or slot.device.closed:
                await self._send(ws, {"t": "error", "why": "device offline"})
                await ws.close(code=4002)
                return
            if slot.controller is not None and not slot.controller.closed:
                await self._send(ws, {"t": "error", "why": "device busy"})
                await ws.close(code=4006)
                return
            slot.controller = ws
            device = slot.device
        await self._send(ws, {"t": "connected", "relay": RELAY_VERSION})
        await self._send(device, {"t": "peer", "state": "joined"})
        try:
            await self._pump(ws, slot, from_device=False)
        finally:
            async with self.lock:
                if slot.controller is ws:
                    slot.controller = None
                    slot.released_at = time.monotonic()
                dev = slot.device
            await self._send(dev, {"t": "peer", "state": "left"})

    async def _pump(self, ws: web.WebSocketResponse, slot: Slot, from_device: bool) -> None:
        async for msg in ws:
            peer = slot.controller if from_device else slot.device
            if msg.type == WSMsgType.BINARY:
                if peer is not None and not peer.closed:
                    slot.stats["frames"] += 1
                    slot.stats["bytes"] += len(msg.data)
                    await peer.send_bytes(msg.data)
            elif msg.type == WSMsgType.TEXT:
                try:
                    data = json.loads(msg.data)
                except json.JSONDecodeError:
                    continue
                if isinstance(data, dict) and data.get("t") in FORWARD_TYPES and peer is not None and not peer.closed:
                    await peer.send_str(msg.data)
                elif isinstance(data, dict) and data.get("t") == "ping":
                    await self._send(ws, {"t": "pong"})
            elif msg.type in (WSMsgType.ERROR, WSMsgType.CLOSE):
                break

    async def health(self, _request: web.Request) -> web.Response:
        online = sum(1 for s in self.slots.values() if s.device is not None and not s.device.closed)
        busy = sum(1 for s in self.slots.values() if s.controller is not None and not s.controller.closed)
        return web.json_response({"ok": True, "version": RELAY_VERSION, "devices": online, "sessions": busy})


RELAY_APP_KEY = web.AppKey("relay", Relay)


def build_app(relay_key: str = "", max_devices: int = 1000) -> web.Application:
    relay = Relay(relay_key=relay_key, max_devices=max_devices)
    app = web.Application()
    app[RELAY_APP_KEY] = relay
    app.router.add_get("/ws", relay.handle)
    app.router.add_get("/health", relay.health)
    return app


def main(argv: Optional[list] = None) -> int:
    parser = argparse.ArgumentParser(description="Snapgent Remote relay")
    parser.add_argument("--host", default=os.environ.get("SNAPGENT_RELAY_HOST", "0.0.0.0"))
    parser.add_argument("--port", type=int, default=int(os.environ.get("SNAPGENT_RELAY_PORT", "21118")))
    parser.add_argument("--key", default=os.environ.get("SNAPGENT_RELAY_KEY", ""),
                        help="shared relay key; clients must present it (recommended on a public host)")
    parser.add_argument("--max-devices", type=int, default=1000)
    args = parser.parse_args(argv)
    if not args.key and args.host not in ("127.0.0.1", "localhost", "::1"):
        log("WARNING: no --key set; anyone who finds this relay can use it to route traffic. "
            "Phones stay protected by their own password, but set a key on public hosts.")
    log(f"snapgent relay v{RELAY_VERSION} on ws://{args.host}:{args.port}/ws")
    web.run_app(build_app(args.key, args.max_devices), host=args.host, port=args.port, print=None)
    return 0


if __name__ == "__main__":
    sys.exit(main())
