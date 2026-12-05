import unittest

import snapgent_security as sec


def gate(server, tool, args=None):
    return sec.classify_tool_action(server, tool, args or {})


class ApprovalModeTests(unittest.TestCase):
    def test_normalize_defaults_to_ask(self):
        self.assertEqual(sec.normalize_approval_mode(None), "ask")
        self.assertEqual(sec.normalize_approval_mode("bogus"), "ask")
        self.assertEqual(sec.normalize_approval_mode("Auto-Edit"), "auto_edit")
        self.assertEqual(sec.normalize_approval_mode("TURBO"), "turbo")

    def test_ask_never_auto_approves(self):
        for tool, args in (
            ("run_command", {"command": "ls"}),
            ("write_binary_file", {"path": "a.png"}),
            ("write_file", {"path": ".env"}),
        ):
            d = gate("vscode", tool, args)
            self.assertTrue(d.requires_approval)
            self.assertFalse(sec.mode_auto_approves("ask", tool, d, args))

    def test_safe_calls_never_flagged(self):
        args = {"path": "src/app.py"}
        d = gate("vscode", "write_file", args)
        self.assertFalse(d.requires_approval)
        for mode in sec.APPROVAL_MODES:
            self.assertFalse(sec.mode_auto_approves(mode, "write_file", d, args))

    def test_auto_edit_approves_binary_write_to_normal_path(self):
        args = {"path": "assets/a.png", "content_base64": "AA=="}
        d = gate("vscode", "write_binary_file", args)
        self.assertTrue(d.requires_approval)
        self.assertTrue(sec.mode_auto_approves("auto_edit", "write_binary_file", d, args))

    def test_auto_edit_still_asks_for_non_edit_tools(self):
        for tool, args in (
            ("run_command", {"command": "ls"}),
            ("delete_file", {"path": "a.txt"}),
            ("git_commit", {"message": "x"}),
            ("run_tests", {}),
        ):
            d = gate("vscode", tool, args)
            self.assertTrue(d.requires_approval, tool)
            self.assertFalse(sec.mode_auto_approves("auto_edit", tool, d, args), tool)

    def test_auto_edit_never_skips_sensitive_paths(self):
        cases = (
            ("write_file", {"path": ".github/workflows/ci.yml"}),
            ("edit_file", {"path": ".git/hooks/pre-commit"}),
            ("read_file", {"path": ".env"}),
            # Destructive-category tool aimed at a sensitive path must still ask.
            ("write_binary_file", {"path": ".env", "content_base64": "AA=="}),
            ("write_binary_file", {"path": ".ssh/id_rsa", "content_base64": "AA=="}),
            ("write_binary_file", {"path": ".git/hooks/pre-commit", "content_base64": "AA=="}),
        )
        for tool, args in cases:
            d = gate("vscode", tool, args)
            self.assertTrue(d.requires_approval, (tool, args))
            self.assertFalse(sec.mode_auto_approves("auto_edit", tool, d, args), (tool, args))

    def test_turbo_approves_everything_gated_including_sensitive(self):
        for tool, args in (
            ("run_command", {"command": "ls"}),
            ("delete_file", {"path": "a.txt"}),
            ("write_file", {"path": ".github/workflows/ci.yml"}),
            ("read_file", {"path": ".env"}),
            ("write_binary_file", {"path": ".env", "content_base64": "AA=="}),
        ):
            d = gate("vscode", tool, args)
            self.assertTrue(d.requires_approval, (tool, args))
            self.assertTrue(sec.mode_auto_approves("turbo", tool, d, args), (tool, args))

    def test_unknown_mode_behaves_like_ask(self):
        d = gate("vscode", "run_command", {"command": "ls"})
        self.assertFalse(sec.mode_auto_approves("nonsense", "run_command", d))


class ConnectedFrameCarriesModeTests(unittest.TestCase):
    """The bridge keeps its mode across extension reloads (report 2026-12-02).

    The "connected" frame is the only thing a freshly started service worker
    hears, so it must carry the live mode. Without it the popup shows Ask while
    Turbo is still approving everything.
    """

    def test_connected_frame_reports_the_live_mode(self):
        import tempfile
        from pathlib import Path

        import bridge

        with tempfile.TemporaryDirectory() as tmp:
            manager = bridge.Bridge(
                auth_token="caller-test-token",
                token_path=Path(tmp) / "auth-token",
                approver_token="approver-test-token",
            )
            self.assertEqual(manager._connected_message()["approval_mode"], "ask")
            manager.approval_mode = "turbo"
            self.assertEqual(manager._connected_message()["approval_mode"], "turbo")


if __name__ == "__main__":
    unittest.main()
