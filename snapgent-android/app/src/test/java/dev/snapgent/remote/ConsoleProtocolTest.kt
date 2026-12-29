package dev.snapgent.remote

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ConsoleProtocolTest {
    @Test
    fun subprotocolsMatchBridgeAuthFraming() {
        assertEquals(
            listOf("snapgent.v1", "snapgent-auth.abc123"),
            ConsoleProtocol.subprotocols("abc123"),
        )
        val complex = ConsoleProtocol.subprotocols("a b/c+d=")
        assertEquals("snapgent.v1", complex[0])
        assertTrue(complex[1].startsWith("snapgent-auth-b64."))
        assertEquals("snapgent.v1", ConsoleProtocol.subprotocols("")[0])
    }

    @Test
    fun helloAndStateRequestHaveExpectedShape() {
        val hello = ConsoleProtocol.hello()
        assertEquals("client_hello", hello.getString("type"))
        assertEquals("snapgent-console", hello.getString("client_type"))
        val state = ConsoleProtocol.stateRequest(7)
        assertEquals("console_state", state.getString("type"))
        assertEquals(7, state.getInt("id"))
    }

    @Test
    fun actionsCarryTaskAndApprovalFields() {
        val move = ConsoleProtocol.moveAction(1, "task_abc")
        assertEquals("console_action", move.getString("type"))
        assertEquals("move", move.getString("action"))
        assertEquals("task_abc", move.getString("task_id"))
        val approve = ConsoleProtocol.approveAction(2, "ap_1", "hash", true)
        assertEquals("approve", approve.getString("action"))
        assertEquals("ap_1", approve.getString("approval_id"))
        assertEquals("hash", approve.getString("args_hash"))
        assertTrue(approve.getBoolean("approved"))
        assertEquals("stop", ConsoleProtocol.stopAction(3, "x").getString("action"))
    }

    @Test
    fun snapshotParsesProfilesTasksAndApprovals() {
        val msg = JSONObject()
            .put("type", "console_state")
            .put("ok", true)
            .put("bridge_version", "3.12.0")
            .put("can_approve", true)
            .put("approval_mode", "ask")
            .put("emergency_stopped", false)
            .put("profiles", org.json.JSONArray()
                .put(JSONObject().put("profile_id", "prof-a").put("label", "Claude A").put("focused", true).put("can_approve", true).put("client_version", "3.12.0"))
                .put(JSONObject().put("profile_id", "prof-b").put("label", "Claude B")))
            .put("tasks", org.json.JSONArray()
                .put(JSONObject().put("task_id", "task_1").put("worker_id", "prof-b:claude").put("profile_id", "prof-b").put("provider", "claude").put("status", "running").put("hop", 1).put("goal", "fix bug")))
            .put("pending_approvals", org.json.JSONArray()
                .put(JSONObject().put("approval_id", "ap_1").put("server", "vscode").put("tool", "run").put("args_hash", "h").put("arguments_preview", "ls").put("remaining_seconds", 30)))
        val snap = ConsoleProtocol.parseSnapshot(msg)
        assertNotNull(snap)
        snap!!
        assertEquals("3.12.0", snap.bridgeVersion)
        assertEquals(2, snap.profiles.size)
        assertEquals("Claude A", snap.profiles[0].label)
        assertTrue(snap.profiles[0].focused)
        assertEquals(1, snap.tasks.size)
        assertEquals("prof-b:claude", snap.tasks[0].workerId)
        assertEquals(1, snap.tasks[0].hop)
        assertEquals(1, snap.approvals.size)
        assertEquals("ap_1", snap.approvals[0].approvalId)
        assertTrue(snap.canApprove)
    }

    @Test
    fun failedOrWrongStateReturnsNull() {
        assertNull(ConsoleProtocol.parseSnapshot(JSONObject().put("type", "console_state").put("ok", false)))
        assertNull(ConsoleProtocol.parseSnapshot(JSONObject().put("type", "tasks").put("ok", true)))
        val readOnly = ConsoleProtocol.parseSnapshot(JSONObject().put("type", "console_state").put("ok", true).put("can_approve", false))
        assertNotNull(readOnly)
        assertFalse(readOnly!!.canApprove)
        assertTrue(readOnly.approvals.isEmpty())
    }

    @Test
    fun bridgeUrlNormalization() {
        assertEquals("ws://192.168.1.2:8765", ConsoleClient.normalizeUrl("192.168.1.2:8765"))
        assertEquals("wss://host/ws", ConsoleClient.normalizeUrl("https://host/ws"))
        assertEquals("ws://host", ConsoleClient.normalizeUrl("http://host"))
        assertEquals("", ConsoleClient.normalizeUrl("   "))
    }

    @Test
    fun snapshotParsesCooldownsAndRoutingAndClearAction() {
        val msg = JSONObject()
            .put("type", "console_state")
            .put("ok", true)
            .put("routing", "same_provider_first")
            .put("cooldowns", org.json.JSONArray()
                .put(JSONObject()
                    .put("worker_id", "prof-a:claude")
                    .put("profile_id", "prof-a")
                    .put("provider", "claude")
                    .put("until", 9999999999999L)
                    .put("reason", "rate_limit")
                    .put("failures", 2)))
        val snap = ConsoleProtocol.parseSnapshot(msg)!!
        assertEquals("same_provider_first", snap.routing)
        assertEquals(1, snap.cooldowns.size)
        assertEquals("prof-a:claude", snap.cooldowns[0].workerId)
        assertEquals(2, snap.cooldowns[0].failures)
        val clear = ConsoleProtocol.clearCooldownAction(9, "prof-a", "claude")
        assertEquals("clear_cooldown", clear.getString("action"))
        assertEquals("prof-a", clear.getString("profile_id"))
        assertEquals("claude", clear.getString("provider"))
    }

    @Test
    fun parsePairingInputHandlesBridgeAndRemoteJsonAndDeepLinks() {
        val now = 1_000_000L
        val bridgeJson = JSONObject()
            .put("v", 1).put("kind", "bridge")
            .put("url", "ws://127.0.0.1:17613").put("token", "tok123")
            .put("mode", "readonly").put("exp", now + 60_000L).toString()
        val r1 = ConsoleProtocol.parsePairingInput(bridgeJson, now) as ConsoleProtocol.PairingResult.Ok
        val b1 = r1.payload as ConsoleProtocol.PairingPayload.Bridge
        assertEquals("ws://127.0.0.1:17613", b1.url)
        assertEquals("tok123", b1.token)
        assertEquals("readonly", b1.mode)

        val bridgeLink = "subin://bridge?url=wss%3A%2F%2Fexample.com%2Fws&token=abc&mode=approver&exp=${now + 1000L}"
        val r2 = ConsoleProtocol.parsePairingInput(bridgeLink, now) as ConsoleProtocol.PairingResult.Ok
        val b2 = r2.payload as ConsoleProtocol.PairingPayload.Bridge
        assertEquals("wss://example.com/ws", b2.url)
        assertEquals("abc", b2.token)

        val remoteLink = ConsoleProtocol.buildRemoteDeepLink("ws://127.0.0.1:21118/ws", "rk1", "123456789", "abcd2345", now + 5000L)
        val r3 = ConsoleProtocol.parsePairingInput(remoteLink, now) as ConsoleProtocol.PairingResult.Ok
        val rem = r3.payload as ConsoleProtocol.PairingPayload.Remote
        assertEquals("ws://127.0.0.1:21118/ws", rem.relay)
        assertEquals("rk1", rem.relayKey)
        assertEquals("123456789", rem.deviceId)
        assertEquals("abcd2345", rem.password)

        val expired = "subin://bridge?url=ws://127.0.0.1:17613&token=abc&exp=${now - 1}"
        assertTrue(ConsoleProtocol.parsePairingInput(expired, now) is ConsoleProtocol.PairingResult.Error)
        val badScheme = "subin://bridge?url=http://127.0.0.1:17613&token=abc"
        assertTrue(ConsoleProtocol.parsePairingInput(badScheme, now) is ConsoleProtocol.PairingResult.Error)
        assertTrue(ConsoleProtocol.parsePairingInput("not json", now) is ConsoleProtocol.PairingResult.Error)
    }

    @Test
    fun dispatchAndAutoJbActionsAndSnapshotParsing() {
        val dispatch = ConsoleProtocol.dispatchAction(11, "Gemini", "  Check logs  ", "prof-a", "files")
        assertEquals("dispatch", dispatch.getString("action"))
        assertEquals("gemini", dispatch.getString("provider"))
        assertEquals("Check logs", dispatch.getString("prompt"))
        assertEquals("prof-a", dispatch.getString("profile_id"))
        assertEquals("files", dispatch.getString("target"))

        val ajbAct = ConsoleProtocol.setAutoJbAction(12, enabled = false, activePreset = "Main")
        assertEquals("set_auto_jb", ajbAct.getString("action"))
        assertFalse(ajbAct.getBoolean("enabled"))
        assertEquals("Main", ajbAct.getString("activePreset"))

        val msg = JSONObject()
            .put("type", "console_state")
            .put("ok", true)
            .put("providers", org.json.JSONArray().put("claude").put("gemini"))
            .put("targets", org.json.JSONArray().put("files").put("vscode"))
            .put("auto_jb", JSONObject()
                .put("enabled", true)
                .put("activePreset", "Main")
                .put("content_chars", 420)
                .put("updated_at", 12345L)
                .put("presets", org.json.JSONArray()
                    .put(JSONObject().put("name", "Main").put("chars", 420)
                        .put("providers", org.json.JSONArray().put("gemini")))))
        val snap = ConsoleProtocol.parseSnapshot(msg)!!
        assertEquals(listOf("claude", "gemini"), snap.providers)
        assertEquals(listOf("files", "vscode"), snap.targets)
        assertNotNull(snap.autoJb)
        val ajb = snap.autoJb!!
        assertTrue(ajb.enabled)
        assertEquals("Main", ajb.activePreset)
        assertEquals(420, ajb.contentChars)
        assertEquals(1, ajb.presets.size)
        assertEquals(listOf("gemini"), ajb.presets[0].providers)
        assertEquals("Main", ConsoleProtocol.resolveAutoJbPresetName(ajb, "gemini"))
        assertEquals("", ConsoleProtocol.resolveAutoJbPresetName(ajb, "claude"))

        val withWildcard = ajb.copy(presets = ajb.presets + ConsoleProtocol.AutoJbPreset("Fallback", 100, emptyList()))
        assertEquals("Main", ConsoleProtocol.resolveAutoJbPresetName(withWildcard, "gemini"))
        assertEquals("Fallback", ConsoleProtocol.resolveAutoJbPresetName(withWildcard, "claude"))
        assertEquals("", ConsoleProtocol.resolveAutoJbPresetName(withWildcard.copy(enabled = false), "gemini"))
    }

    @Test
    fun sddApproveAndAutoDispatchActions() {
        val sdd = ConsoleProtocol.sddApproveAction(14, "  task_sdd_1  ", "  looks good  ")
        assertEquals("console_action", sdd.getString("type"))
        assertEquals(14, sdd.getInt("id"))
        assertEquals("sdd_approve", sdd.getString("action"))
        assertEquals("task_sdd_1", sdd.getString("task_id"))
        assertEquals("looks good", sdd.getString("notes"))

        val sddNoNotes = ConsoleProtocol.sddApproveAction(15, "task_sdd_2")
        assertEquals("sdd_approve", sddNoNotes.getString("action"))
        assertEquals("task_sdd_2", sddNoNotes.getString("task_id"))
        assertEquals("", sddNoNotes.getString("notes"))

        val autoDispatch = ConsoleProtocol.dispatchAction(16, "Claude", "/sdd Build auth", "", "auto")
        assertEquals("dispatch", autoDispatch.getString("action"))
        assertEquals("claude", autoDispatch.getString("provider"))
        assertEquals("/sdd Build auth", autoDispatch.getString("prompt"))
        assertEquals("", autoDispatch.getString("profile_id"))
        assertEquals("auto", autoDispatch.getString("target"))
    }

    @Test
    fun parseTasksHandlesSddResolvedTargetAndExplicitJsonNull() {
        val arr = org.json.JSONArray()
            .put(JSONObject()
                .put("task_id", "task_sdd")
                .put("worker_id", "prof-a:claude")
                .put("profile_id", "prof-a")
                .put("provider", "claude")
                .put("status", "running")
                .put("hop", 2)
                .put("goal", "/sdd build auth")
                .put("resolved_target", "vscode")
                .put("sdd", JSONObject()
                    .put("stage", "GATE_1_SPEC_REVIEW")
                    .put("specPath", "specs/auth/spec.md")))
            .put(JSONObject()
                .put("task_id", "task_nulls")
                .put("worker_id", "prof-b:gemini")
                .put("profile_id", "prof-b")
                .put("provider", "gemini")
                .put("status", "running")
                .put("hop", 0)
                .put("goal", "check files")
                .put("resolved_target", JSONObject.NULL)
                .put("sdd", JSONObject()
                    .put("stage", JSONObject.NULL)
                    .put("specPath", JSONObject.NULL)))
            .put(JSONObject()
                .put("task_id", "task_null_sdd")
                .put("status", "pending")
                .put("resolved_target", JSONObject.NULL)
                .put("sdd", JSONObject.NULL))

        val tasks = ConsoleProtocol.parseTasks(arr)
        assertEquals(3, tasks.size)

        assertEquals("vscode", tasks[0].resolvedTarget)
        assertEquals("GATE_1_SPEC_REVIEW", tasks[0].sddStage)
        assertEquals("specs/auth/spec.md", tasks[0].sddSpecPath)

        assertEquals("", tasks[1].resolvedTarget)
        assertEquals("", tasks[1].sddStage)
        assertEquals("", tasks[1].sddSpecPath)

        assertEquals("", tasks[2].resolvedTarget)
        assertEquals("", tasks[2].sddStage)
        assertEquals("", tasks[2].sddSpecPath)
    }
}
