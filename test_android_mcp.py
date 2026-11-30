import base64
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import android_mcp
from snapgent_security import classify_tool_action

UI_XML = """<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>
<hierarchy rotation="0">
  <node index="0" text="" resource-id="" class="android.widget.FrameLayout" content-desc="" clickable="false" bounds="[0,0][1080,2340]">
    <node index="0" text="Settings" resource-id="com.android.settings:id/title" class="android.widget.TextView" content-desc="" clickable="false" bounds="[40,200][400,260]" />
    <node index="1" text="Wi-Fi" resource-id="com.android.settings:id/wifi" class="android.widget.LinearLayout" content-desc="" clickable="true" bounds="[0,300][1080,420]" />
    <node index="2" text="" resource-id="com.android.settings:id/search" class="android.widget.EditText" content-desc="Search settings" clickable="true" bounds="[100,100][980,180]" />
    <node index="3" text="" resource-id="" class="android.view.View" content-desc="" clickable="false" bounds="[0,0][0,0]" />
  </node>
</hierarchy>"""

PNG = b"\x89PNG\r\n\x1a\n" + b"0" * 32


class FakeAdb:
    """Records argv and answers like adb would, with no phone attached."""

    def __init__(self, devices="List of devices attached\nR58N123 device usb:1-1 product:a52 model:SM_A525F device:a52q transport_id:3\n"):
        self.calls = []
        self.devices = devices

    def __call__(self, argv, timeout):
        self.calls.append(list(argv))
        args = argv[1:]
        if args[:1] == ["-s"]:
            args = args[2:]
        if args == ["devices", "-l"]:
            return 0, self.devices.encode(), b""
        if args[:2] == ["exec-out", "screencap"]:
            return 0, PNG, b""
        if args[:1] == ["shell"]:
            cmd = args[1]
            if cmd.startswith("uiautomator dump"):
                return 0, ("UI hierchary dumped\n" + UI_XML).encode(), b""
            if cmd.startswith("dumpsys window"):
                return 0, b"mCurrentFocus=Window{1 u0 com.android.settings/.Settings}\n", b""
            if cmd.startswith("su -c"):
                return 1, b"", b"/system/bin/sh: su: not found\n"
            if cmd.startswith("monkey"):
                return 0, b"Events injected: 1\n", b""
            return 0, b"", b""
        return 0, b"", b""


class AndroidMcpTests(unittest.TestCase):
    def setUp(self):
        self.fake = FakeAdb()
        self.ctl = android_mcp.AndroidController(runner=self.fake, adb_path="adb")
        self.server = android_mcp.AndroidMCPServer(self.ctl)

    def test_parse_devices_handles_usb_wifi_and_unauthorised(self):
        devices = android_mcp.parse_devices(
            "List of devices attached\n"
            "R58N123 device usb:1-1 model:SM_A525F\n"
            "192.168.1.23:5555 device model:Pixel_7\n"
            "ABC unauthorized usb:1-2\n"
        )
        self.assertEqual([d["state"] for d in devices], ["device", "device", "unauthorized"])
        self.assertEqual(devices[0]["model"], "SM_A525F")
        self.assertEqual(devices[1]["transport"], "wifi")

    def test_single_device_is_selected_automatically(self):
        with patch.dict("os.environ", {"ANDROID_SERIAL": ""}):
            self.assertEqual(self.ctl.resolve_serial(), "R58N123")

    def test_no_device_gives_an_actionable_error(self):
        ctl = android_mcp.AndroidController(runner=FakeAdb(devices="List of devices attached\n"), adb_path="adb")
        with patch.dict("os.environ", {"ANDROID_SERIAL": ""}):
            with self.assertRaises(android_mcp.AdbError) as caught:
                ctl.resolve_serial()
        self.assertIn("USB debugging", str(caught.exception))

    def test_several_devices_require_a_serial(self):
        ctl = android_mcp.AndroidController(
            runner=FakeAdb(devices="List of devices attached\nA device\nB device\n"), adb_path="adb"
        )
        with patch.dict("os.environ", {"ANDROID_SERIAL": ""}):
            with self.assertRaises(android_mcp.AdbError):
                ctl.resolve_serial()

    def test_ui_tree_keeps_interactive_nodes_with_centres(self):
        nodes = android_mcp.parse_ui_tree(UI_XML)
        wifi = [n for n in nodes if n.get("text") == "Wi-Fi"][0]
        self.assertEqual(wifi["center"], [540, 360])
        self.assertIn("click", wifi["flags"])
        self.assertFalse(any(n["bounds"] == [0, 0, 0, 0] for n in nodes))
        search = [n for n in nodes if n.get("desc") == "Search settings"][0]
        self.assertIn("edit", search["flags"])

    def test_tap_element_taps_the_matched_centre(self):
        with patch.dict("os.environ", {"ANDROID_SERIAL": ""}):
            msg = self.server.call("tap_element", {"text": "wi-fi"})
        self.assertIn("Wi-Fi", msg["content"][0]["text"])
        self.assertIn(["adb", "-s", "R58N123", "shell", "input tap 540 360"], self.fake.calls)

    def test_screen_capture_returns_an_mcp_image(self):
        with patch.dict("os.environ", {"ANDROID_SERIAL": ""}):
            result = self.server.call("screen_capture", {})
        image = result["content"][0]
        self.assertEqual(image["type"], "image")
        self.assertEqual(base64.b64decode(image["data"]), PNG)

    def test_type_text_escapes_shell_characters(self):
        self.assertEqual(android_mcp.escape_input_text("hi there & $HOME"), "hi%sthere%s\\&%s\\$HOME")
        with self.assertRaises(android_mcp.AdbError):
            android_mcp.escape_input_text("halo dunia ✓")
        with self.assertRaises(android_mcp.AdbError):
            android_mcp.escape_input_text("two\nlines")

    def test_root_shell_reports_missing_root_clearly(self):
        with patch.dict("os.environ", {"ANDROID_SERIAL": ""}):
            result = self.server.handle({
                "jsonrpc": "2.0", "id": 1, "method": "tools/call",
                "params": {"name": "shell", "arguments": {"command": "id", "as_root": True}},
            })
        self.assertTrue(result["result"]["isError"])
        self.assertIn("Root is not available", result["result"]["content"][0]["text"])

    def test_invalid_package_and_url_are_rejected(self):
        with patch.dict("os.environ", {"ANDROID_SERIAL": ""}):
            with self.assertRaises(android_mcp.AdbError):
                self.ctl.launch_app("com.evil; reboot")
            with self.assertRaises(android_mcp.AdbError):
                self.ctl.open_url("file:///sdcard/secret")

    def test_local_files_stay_inside_the_exchange_folder(self):
        with tempfile.TemporaryDirectory() as tmp:
            with patch.dict("os.environ", {"ZS_ANDROID_DIR": tmp, "ANDROID_SERIAL": ""}):
                inside = self.ctl._local_path("photo.jpg")
                self.assertEqual(inside.parent, Path(tmp).resolve())
                with self.assertRaises(android_mcp.AdbError):
                    self.ctl._local_path(str(Path(tmp).parent / "outside.txt"))
                with self.assertRaises(android_mcp.AdbError):
                    self.ctl._local_path("../escape.txt")

    def test_pairing_inputs_are_validated(self):
        with self.assertRaises(android_mcp.AdbError):
            self.ctl.pair_device("192.168.1.5:37123", "12ab56")
        with self.assertRaises(android_mcp.AdbError):
            self.ctl.connect_wifi("192.168.1.5; rm -rf /")

    def test_mcp_initialize_and_tools_list(self):
        init = self.server.handle({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}})
        self.assertEqual(init["result"]["serverInfo"]["name"], "android-mcp")
        listed = self.server.handle({"jsonrpc": "2.0", "id": 2, "method": "tools/list"})
        names = {t["name"] for t in listed["result"]["tools"]}
        self.assertTrue({"screen_capture", "tap_element", "get_ui_tree", "shell", "pair_device"} <= names)
        self.assertIsNone(self.server.handle({"jsonrpc": "2.0", "method": "notifications/initialized"}))

    def test_bridge_gates_phone_changing_tools_only(self):
        for tool in ("tap", "type_text", "shell", "install_apk", "push_file", "pair_device", "launch_app"):
            self.assertTrue(classify_tool_action("android", tool, {}).requires_approval, tool)
        for tool in ("list_devices", "get_device_info", "get_ui_tree", "find_element", "screen_capture", "read_logcat"):
            self.assertFalse(classify_tool_action("android", tool, {}).requires_approval, tool)


class FakeLink:
    """Stands in for snapgent_remote.RemoteLink (an internet session to the app)."""

    def __init__(self):
        self.calls = []
        self.connected = False
        self.closed = False

    def connect_trusted(self, device_id, relay="", relay_key=""):
        self.connected = True
        return {"model": "Pixel Remote", "device_id": device_id}

    def connect(self, relay, device_id, password="", relay_key=""):
        self.connected = True
        return {"model": "Pixel Remote", "relay": relay}

    def call(self, method, params=None, timeout=30):
        self.calls.append((method, params))
        if method == "screenshot":
            return {"mime": "image/jpeg", "data": base64.b64encode(b"\xff\xd8jpeg").decode(), "w": 720, "h": 1600}
        return {"ok": method}

    def status(self):
        return {"connected": self.connected, "device_id": "123456789"}

    def close(self):
        self.closed = True
        self.connected = False


class RemoteRoutingTests(unittest.TestCase):
    def setUp(self):
        self.fake = FakeAdb()
        self.link = FakeLink()
        self.server = android_mcp.AndroidMCPServer(
            android_mcp.AndroidController(runner=self.fake, adb_path="adb"), link_factory=lambda: self.link
        )
        self.server.call("remote_connect", {"device_id": "123456789"})

    def test_tools_go_to_the_remote_phone_once_connected(self):
        self.server.call("tap", {"x": 10, "y": 20})
        self.server.call("type_text", {"text": "halo dunia ✓"})
        self.server.call("press_key", {"key": "back"})
        self.assertEqual(self.link.calls[0], ("tap", {"x": 10, "y": 20}))
        self.assertEqual(self.link.calls[1][1]["text"], "halo dunia ✓")
        self.assertEqual(self.link.calls[2], ("key", {"key": "back"}))
        self.assertFalse(any("input" in " ".join(c) for c in self.fake.calls))

    def test_phone_side_errors_become_tool_errors_not_crashes(self):
        def boom(method, params=None, timeout=30):
            raise RuntimeError("Snapgent Remote's accessibility service is off on the phone.")
        self.link.call = boom
        for tool in ("screen_capture", "tap"):
            reply = self.server.handle({"jsonrpc": "2.0", "id": 7, "method": "tools/call",
                                        "params": {"name": tool, "arguments": {"x": 1, "y": 2}}})
            self.assertTrue(reply["result"]["isError"], tool)
            self.assertIn("accessibility service is off", reply["result"]["content"][0]["text"])

    def test_remote_screenshot_is_an_mcp_image(self):
        result = self.server.call("screen_capture", {})
        self.assertEqual(result["content"][0]["mimeType"], "image/jpeg")

    def test_adb_only_tools_are_refused_over_remote(self):
        with self.assertRaises(android_mcp.AdbError) as caught:
            self.server.call("shell", {"command": "id"})
        self.assertIn("needs adb", str(caught.exception))

    def test_explicit_serial_still_uses_adb(self):
        self.server.call("tap", {"x": 1, "y": 2, "serial": "R58N123"})
        self.assertIn(["adb", "-s", "R58N123", "shell", "input tap 1 2"], self.fake.calls)
        self.assertEqual(self.link.calls, [])

    def test_password_requires_a_relay(self):
        with self.assertRaises(android_mcp.AdbError):
            self.server.call("remote_connect", {"device_id": "123456789", "password": "abcd2345"})

    def test_disconnect_and_status(self):
        status = json.loads(self.server.call("get_remote_status", {})["content"][0]["text"])
        self.assertTrue(status["connected"])
        self.server.call("remote_disconnect", {})
        self.assertTrue(self.link.closed)
        self.assertIsNone(self.server.remote)

    def test_remote_tools_are_listed_and_gated(self):
        names = {t["name"] for t in android_mcp.TOOLS}
        self.assertTrue({"remote_connect", "remote_disconnect", "get_remote_status"} <= names)
        self.assertTrue(classify_tool_action("android", "remote_connect", {}).requires_approval)
        self.assertFalse(classify_tool_action("android", "get_remote_status", {}).requires_approval)


if __name__ == "__main__":
    unittest.main()
