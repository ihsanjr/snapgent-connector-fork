import asyncio
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import remote_protocol as rp
import snapgent_relay
import snapgent_remote

try:
    import websockets
except ImportError:  # pragma: no cover
    websockets = None


class ProtocolTests(unittest.TestCase):
    def test_handshake_agrees_on_keys_and_frames_roundtrip(self):
        ctl = rp.ControllerHandshake.with_password("123-456-789", "ABcd 2345")
        dev = rp.DeviceHandshake("123456789", "abcd2345")
        hs2 = dev.respond(ctl.hello())
        hs3, c_cipher = ctl.finish(hs2)
        d_cipher = dev.verify(hs3)
        frame = c_cipher.seal({"id": 1, "m": "tap", "p": {"x": 10, "y": 20}})
        self.assertEqual(d_cipher.open(frame)["p"], {"x": 10, "y": 20})
        back = d_cipher.seal({"id": 1, "ok": True, "r": "héllo ✓"})
        self.assertEqual(c_cipher.open(back)["r"], "héllo ✓")

    def test_wrong_password_is_detected_by_the_controller(self):
        ctl = rp.ControllerHandshake.with_password("123456789", "wrongpw2")
        dev = rp.DeviceHandshake("123456789", "abcd2345")
        with self.assertRaises(rp.ProtocolError):
            ctl.finish(dev.respond(ctl.hello()))

    def test_forged_controller_confirmation_is_rejected_by_the_device(self):
        ctl = rp.ControllerHandshake.with_password("123456789", "abcd2345")
        dev = rp.DeviceHandshake("123456789", "abcd2345")
        dev.respond(ctl.hello())
        with self.assertRaises(rp.ProtocolError):
            dev.verify({"t": "hs3", "mac": rp.b64e(b"\x00" * 32)})

    def test_replayed_tampered_and_foreign_frames_are_rejected(self):
        ctl = rp.ControllerHandshake.with_password("123456789", "abcd2345")
        dev = rp.DeviceHandshake("123456789", "abcd2345")
        hs3, c_cipher = ctl.finish(dev.respond(ctl.hello()))
        d_cipher = dev.verify(hs3)
        frame = c_cipher.seal({"id": 1})
        d_cipher.open(frame)
        with self.assertRaises(rp.ProtocolError):
            d_cipher.open(frame)  # replay
        tampered = bytearray(c_cipher.seal({"id": 2}))
        tampered[-1] ^= 1
        with self.assertRaises(rp.ProtocolError):
            d_cipher.open(bytes(tampered))
        # A frame sealed in the device direction cannot be fed back to the device.
        with self.assertRaises(rp.ProtocolError):
            d_cipher.open(d_cipher.seal({"id": 3}))

    def test_trusted_key_mode(self):
        key = bytes(range(32))
        ctl = rp.ControllerHandshake.with_key("123456789", key)
        dev = rp.DeviceHandshake("123456789", "irrelevant", trusted={rp.key_id_for(key): key})
        hs3, _ = ctl.finish(dev.respond(ctl.hello()))
        dev.verify(hs3)
        unknown = rp.DeviceHandshake("123456789", "irrelevant", trusted={})
        self.assertEqual(unknown.respond(ctl.hello())["t"], "hs_fail")

    def test_identities(self):
        self.assertRegex(rp.new_device_id(), r"^[1-9]\d{8}$")
        pw = rp.new_password()
        self.assertEqual(len(pw), 8)
        self.assertTrue(set(pw) <= set(rp.PASSWORD_ALPHABET))
        with self.assertRaises(rp.ProtocolError):
            rp.normalize_device_id("12345")

    def test_known_answer_vectors_shared_with_the_android_app(self):
        # The same numbers are asserted in snapgent-android ProtocolTest.kt.
        k_pw = rp.derive_password_key("abcd2345", "123456789")
        self.assertEqual(k_pw.hex(), KAT["k_pw"])
        th = rp.transcript_hash("123456789", "pw", "", b"\x04" + b"\x11" * 64, b"\x22" * 16, b"\x04" + b"\x33" * 64, b"\x44" * 16)
        self.assertEqual(th.hex(), KAT["th"])
        k_confirm, k_c2d, k_d2c = rp.derive_session_keys(b"\x55" * 32, k_pw, th)
        self.assertEqual((k_confirm + k_c2d + k_d2c).hex(), KAT["okm"])
        self.assertEqual(rp.confirm_mac(k_confirm, b"D", th).hex(), KAT["mac_d"])
        cipher = rp.FrameCipher(k_c2d, k_d2c, rp.DIR_C2D, rp.DIR_D2C)
        self.assertEqual(cipher.seal({"id": 1, "m": "ping", "p": {}}).hex(), KAT["frame1"])
        self.assertEqual(rp.key_id_for(bytes(range(32))), KAT["kid"])


KAT = {
    "k_pw": "ad9530d633327c36da71ab82782ceb340700232b4c7355505c297647b0c572d2",
    "th": "9f8763482a50b0302add5535c7ea5a5eacd80501ce4f01a011c204a5aae9c13b",
    "okm": (
        "7c2453cfd60c9fc0984a33d3703ca247112a7161bc837f8ee4dc50e740742dbb"
        "7ab838c338d17f7644d66a165135bdceb18af66b94f6e25aef89384829dd50a7"
        "d7e8da4623ef39b66a52f1baf8e719db6dd0e6de7324d0bfd23c5c2f3a394f05"
    ),
    "mac_d": "279e508015299fd86b83d62d50c638def192b9032197bec3bd2d0065221c3fcd",
    "frame1": "010000000000000001eb0cf66675f27bd8d883e818172cc92c8d78339f2c0948a30b48ab54ed6b8923521adf378e3f98cb6380",
    "kid": "630dcd2966c43366",
}


async def fake_phone_handler(method, params):
    if method == "info":
        return {"manufacturer": "Fake", "model": "Pixel Test", "android": "15"}
    if method == "tap":
        return f"tapped {params['x']},{params['y']}"
    if method == "boom":
        raise RuntimeError("accessibility service is off")
    return {"echo": method, "params": params}


@unittest.skipIf(websockets is None, "websockets not installed")
class RelayEndToEndTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        from aiohttp import web

        self.runner = web.AppRunner(snapgent_relay.build_app(relay_key="relay-secret"))
        await self.runner.setup()
        site = web.TCPSite(self.runner, "127.0.0.1", 0)
        await site.start()
        port = site._server.sockets[0].getsockname()[1]
        self.url = f"ws://127.0.0.1:{port}/ws"
        self.phone = snapgent_remote.RemoteDevice(self.url, fake_phone_handler, password="abcd2345",
                                                  relay_key="relay-secret")
        ready = asyncio.Event()
        self.phone_task = asyncio.ensure_future(self.phone.run(ready))
        await asyncio.wait_for(ready.wait(), 5)

    async def asyncTearDown(self):
        self.phone_task.cancel()
        await asyncio.gather(self.phone_task, return_exceptions=True)
        await self.runner.cleanup()

    async def test_password_session_rpc_pairing_and_key_reconnect(self):
        ctl = snapgent_remote.RemoteController()
        info = await ctl.connect(self.url, self.phone.device_id, password="ABCD2345", relay_key="relay-secret")
        self.assertEqual(info["model"], "Pixel Test")
        self.assertEqual(await ctl.call("tap", {"x": 5, "y": 6}), "tapped 5,6")
        with self.assertRaises(snapgent_remote.RemoteError) as caught:
            await ctl.call("boom")
        self.assertIn("accessibility service is off", str(caught.exception))
        key = await ctl.pair("test")
        await ctl.close()
        await asyncio.sleep(0.1)

        again = snapgent_remote.RemoteController()
        info2 = await again.connect(self.url, self.phone.device_id, key=key, relay_key="relay-secret")
        self.assertEqual(info2["android"], "15")
        await again.close()

    async def test_wrong_password_fails_cleanly(self):
        ctl = snapgent_remote.RemoteController()
        with self.assertRaises(snapgent_remote.RemoteError) as caught:
            await ctl.connect(self.url, self.phone.device_id, password="zzzz2222", relay_key="relay-secret")
        self.assertIn("wrong password", str(caught.exception))

    async def test_relay_key_is_enforced(self):
        ctl = snapgent_remote.RemoteController()
        with self.assertRaises(snapgent_remote.RemoteError) as caught:
            await ctl.connect(self.url, self.phone.device_id, password="abcd2345", relay_key="nope")
        self.assertIn("relay key", str(caught.exception))

    async def test_offline_device_and_busy_device(self):
        ctl = snapgent_remote.RemoteController()
        with self.assertRaises(snapgent_remote.RemoteError) as caught:
            await ctl.connect(self.url, "987654321", password="abcd2345", relay_key="relay-secret")
        self.assertIn("offline", str(caught.exception))
        first = snapgent_remote.RemoteController()
        await first.connect(self.url, self.phone.device_id, password="abcd2345", relay_key="relay-secret")
        second = snapgent_remote.RemoteController()
        with self.assertRaises(snapgent_remote.RemoteError) as caught:
            await second.connect(self.url, self.phone.device_id, password="abcd2345", relay_key="relay-secret")
        self.assertIn("busy", str(caught.exception))
        await first.close()

    async def test_another_phone_cannot_take_over_a_live_id(self):
        async with websockets.connect(self.url) as ws:
            await ws.send(json.dumps({"t": "register", "v": 1, "id": self.phone.device_id,
                                      "token": "ab" * 16, "key": "relay-secret"}))
            reply = json.loads(await ws.recv())
        self.assertEqual(reply["why"], "id in use")

    async def test_relay_only_forwards_ciphertext(self):
        ctl = snapgent_remote.RemoteController()
        await ctl.connect(self.url, self.phone.device_id, password="abcd2345", relay_key="relay-secret")
        frame = ctl.cipher.seal({"id": 99, "m": "type_text", "p": {"text": "my secret note"}})
        self.assertNotIn(b"my secret note", frame)
        self.assertNotIn(b"type_text", frame)
        await ctl.close()


class _ViewLink:
    def __init__(self):
        self.calls = []

    def call(self, method, params=None, timeout=30):
        self.calls.append((method, params))
        if method == "screenshot":
            import base64
            return {"mime": "image/jpeg", "data": base64.b64encode(b"\xff\xd8img").decode(), "w": 1080, "h": 2400}
        return "ok"


class LiveViewTests(unittest.IsolatedAsyncioTestCase):
    async def test_view_requires_secret_and_loopback_and_relays_input(self):
        from aiohttp.test_utils import TestClient, TestServer

        link = _ViewLink()
        client = TestClient(TestServer(snapgent_remote.build_view_app(link, "s3cret")))
        await client.start_server()
        try:
            self.assertEqual((await client.get("/wrong/")).status, 403)
            self.assertEqual((await client.get("/s3cret/", headers={"Host": "evil.example"})).status, 403)
            page = await client.get("/s3cret/", headers={"Host": "127.0.0.1"})
            self.assertEqual(page.status, 200)
            frame = await client.get("/s3cret/frame", headers={"Host": "127.0.0.1"})
            self.assertEqual(frame.headers["X-W"], "1080")
            self.assertEqual(await frame.read(), b"\xff\xd8img")
            # A cross-site form post (text/plain) must not reach the phone.
            blocked = await client.post("/s3cret/input", data="kind=tap", headers={"Host": "127.0.0.1"})
            self.assertEqual(blocked.status, 415)
            ok = await client.post("/s3cret/input", json={"kind": "tap", "x": 5, "y": 9}, headers={"Host": "127.0.0.1"})
            self.assertEqual(ok.status, 200)
            self.assertIn(("tap", {"x": 5, "y": 9}), link.calls)
        finally:
            await client.close()


class TrustedStoreTests(unittest.TestCase):
    def test_remember_and_forget(self):
        with tempfile.TemporaryDirectory() as tmp:
            store = Path(tmp) / "devices.json"
            with patch.dict("os.environ", {"SNAPGENT_REMOTE_STORE": str(store)}):
                rp.remember_device("123456789", b"\x01" * 32, "wss://r/ws", "rk", "Pixel")
                entry = rp.load_trusted()["123456789"]
                self.assertEqual(entry["kid"], rp.key_id_for(b"\x01" * 32))
                self.assertTrue(rp.forget_device("123 456 789"))
                self.assertEqual(rp.load_trusted(), {})


class QrScanTests(unittest.TestCase):
    def test_scan_parses_valid_qr_and_invokes_pair(self):
        import argparse
        payload = json.dumps({"v": 1, "relay": "wss://relay.example/ws", "rk": "secret", "id": "123456789", "pw": "abcd2345"})
        args = argparse.Namespace(image="qr.png", name="desk")
        with patch.object(snapgent_remote, "_read_qr", return_value=payload), \
                patch.object(snapgent_remote, "_cmd_pair", return_value=0) as mock_pair:
            self.assertEqual(snapgent_remote._cmd_scan(args), 0)
        pair_args = mock_pair.call_args[0][0]
        self.assertEqual(pair_args.relay, "wss://relay.example/ws")
        self.assertEqual(pair_args.id, "123456789")
        self.assertEqual(pair_args.password, "abcd2345")
        self.assertEqual(pair_args.relay_key, "secret")
        self.assertEqual(pair_args.name, "desk")

    def test_scan_rejects_invalid_payloads_and_missing_cv2(self):
        import argparse
        args = argparse.Namespace(image="qr.png", name="")
        for bad in ("", "not json", "[]", json.dumps({"v": 2, "relay": "wss://r/ws", "id": "123456789", "pw": "ab"}),
                    json.dumps({"v": 1, "relay": "http://r/ws", "id": "123456789", "pw": "ab"}),
                    json.dumps({"v": 1, "relay": "wss://r/ws", "id": "123456789"})):
            with patch.object(snapgent_remote, "_read_qr", return_value=bad):
                self.assertEqual(snapgent_remote._cmd_scan(args), 1)
        with patch.object(snapgent_remote, "_read_qr", side_effect=ImportError("no cv2")):
            self.assertEqual(snapgent_remote._cmd_scan(args), 1)

    def test_scan_rejects_expired_qr_and_accepts_fresh_exp(self):
        import argparse
        import time
        args = argparse.Namespace(image="qr.png", name="")
        expired = json.dumps({
            "v": 1, "relay": "wss://r/ws", "id": "123456789", "pw": "abcd2345",
            "exp": int(time.time() * 1000) - 5000,
        })
        with patch.object(snapgent_remote, "_read_qr", return_value=expired), \
                patch.object(snapgent_remote, "_cmd_pair") as mock_pair:
            self.assertEqual(snapgent_remote._cmd_scan(args), 1)
            mock_pair.assert_not_called()
        fresh = json.dumps({
            "v": 1, "relay": "wss://r/ws", "id": "123456789", "pw": "abcd2345",
            "exp": int(time.time() * 1000) + 60000,
        })
        with patch.object(snapgent_remote, "_read_qr", return_value=fresh), \
                patch.object(snapgent_remote, "_cmd_pair", return_value=0) as mock_pair:
            self.assertEqual(snapgent_remote._cmd_scan(args), 0)
            mock_pair.assert_called_once()

    def test_bridge_pair_payload_and_deep_link(self):
        from urllib.parse import parse_qs, urlparse
        payload = snapgent_remote.build_bridge_pair_payload(
            "ws://127.0.0.1:17613", "tok_abc", readonly=True, ttl_seconds=90, now_ms=1_000_000
        )
        self.assertEqual(payload["v"], 1)
        self.assertEqual(payload["kind"], "bridge")
        self.assertEqual(payload["mode"], "readonly")
        self.assertEqual(payload["exp"], 1_090_000)
        link = snapgent_remote.build_bridge_deep_link(payload)
        parsed = urlparse(link)
        self.assertEqual(parsed.scheme, "subin")
        self.assertEqual(parsed.netloc, "bridge")
        qs = parse_qs(parsed.query)
        self.assertEqual(qs["url"], ["ws://127.0.0.1:17613"])
        self.assertEqual(qs["token"], ["tok_abc"])
        self.assertEqual(qs["mode"], ["readonly"])
        self.assertEqual(qs["exp"], ["1090000"])
        with self.assertRaises(ValueError):
            snapgent_remote.build_bridge_pair_payload("http://bad", "tok")


if __name__ == "__main__":
    unittest.main()
