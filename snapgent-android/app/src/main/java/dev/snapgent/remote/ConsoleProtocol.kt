// SPDX-License-Identifier: GPL-3.0-or-later
package dev.snapgent.remote

import org.json.JSONArray
import org.json.JSONObject
import java.net.URI
import java.net.URLDecoder
import java.net.URLEncoder
import java.util.Base64

/**
 * Sub-In Connect bridge console protocol (snapgent-console/v1).
 *
 * The phone is the remote console for the PC bridge that owns every Chrome
 * profile and browser extension. Wire frames are the same JSON text frames the
 * bridge already speaks to extensions, authenticated with the bridge token in
 * the WebSocket subprotocol (snapgent-auth.<token> or snapgent-auth-b64.<b64url>).
 * Deck/console actions require the approver token; the caller token only reads
 * state.
 */
object ConsoleProtocol {
    const val PROTOCOL = "snapgent-console/v1"
    const val WS_SUBPROTOCOL = "snapgent.v1"
    const val CLIENT_TYPE = "snapgent-console"
    const val CLIENT_VERSION = "1.0.0"

    private val SIMPLE_TOKEN = Regex("^[A-Za-z0-9._-]+$")

    fun jsonBytesUrl(text: String): String =
        Base64.getUrlEncoder().withoutPadding().encodeToString(text.toByteArray(Charsets.UTF_8))

    /** Subprotocol list for OkHttp's Sec-WebSocket-Protocol header, matching background.js. */
    fun subprotocols(token: String): List<String> {
        val tok = token.trim()
        if (tok.isEmpty()) return listOf(WS_SUBPROTOCOL)
        val tag = if (SIMPLE_TOKEN.matches(tok)) {
            "snapgent-auth.$tok"
        } else {
            "snapgent-auth-b64.${jsonBytesUrl(tok)}"
        }
        return listOf(WS_SUBPROTOCOL, tag)
    }

    fun subprotocolHeader(token: String): String = subprotocols(token).joinToString(", ")

    fun hello(): JSONObject = JSONObject()
        .put("type", "client_hello")
        .put("client_type", CLIENT_TYPE)
        .put("client_version", CLIENT_VERSION)
        .put("capabilities", JSONArray().put("console"))

    fun stateRequest(id: Int): JSONObject = JSONObject()
        .put("type", "console_state")
        .put("id", id)

    fun action(id: Int, action: String, extra: JSONObject = JSONObject()): JSONObject {
        val frame = JSONObject()
            .put("type", "console_action")
            .put("id", id)
            .put("action", action)
        val keys = extra.keys()
        while (keys.hasNext()) {
            val key = keys.next()
            frame.put(key, extra.get(key))
        }
        return frame
    }

    fun approveAction(id: Int, approvalId: String, argsHash: String, approved: Boolean): JSONObject =
        action(id, "approve", JSONObject()
            .put("approval_id", approvalId)
            .put("args_hash", argsHash)
            .put("approved", approved))

    fun moveAction(id: Int, taskId: String): JSONObject =
        action(id, "move", JSONObject().put("task_id", taskId))

    fun stopAction(id: Int, reason: String = "Stopped from Android console."): JSONObject =
        action(id, "stop", JSONObject().put("reason", reason))

    fun clearCooldownAction(id: Int, profileId: String = "", provider: String = ""): JSONObject =
        action(id, "clear_cooldown", JSONObject()
            .put("profile_id", profileId)
            .put("provider", provider))

    fun dispatchAction(
        id: Int,
        provider: String,
        prompt: String,
        profileId: String = "",
        target: String = "",
    ): JSONObject = action(id, "dispatch", JSONObject()
        .put("provider", provider.trim().lowercase())
        .put("prompt", prompt.trim())
        .put("profile_id", profileId.trim())
        .put("target", target.trim()))

    fun setAutoJbAction(id: Int, enabled: Boolean? = null, activePreset: String? = null): JSONObject {
        val extra = JSONObject()
        if (enabled != null) extra.put("enabled", enabled)
        if (activePreset != null) extra.put("activePreset", activePreset)
        return action(id, "set_auto_jb", extra)
    }

    fun sddApproveAction(id: Int, taskId: String, notes: String = ""): JSONObject =
        action(id, "sdd_approve", JSONObject()
            .put("task_id", taskId.trim())
            .put("notes", notes.trim()))

    sealed class PairingPayload {
        data class Bridge(val url: String, val token: String, val mode: String, val expMs: Long) : PairingPayload()
        data class Remote(val relay: String, val relayKey: String, val deviceId: String, val password: String, val expMs: Long) : PairingPayload()
    }

    sealed class PairingResult {
        data class Ok(val payload: PairingPayload) : PairingResult()
        data class Error(val reason: String) : PairingResult()
    }

    private fun parseQuery(query: String?): Map<String, String> {
        if (query.isNullOrBlank()) return emptyMap()
        val out = LinkedHashMap<String, String>()
        for (pair in query.split("&")) {
            val idx = pair.indexOf('=')
            val k = if (idx >= 0) pair.substring(0, idx) else pair
            val v = if (idx >= 0) pair.substring(idx + 1) else ""
            if (k.isNotEmpty()) {
                out[URLDecoder.decode(k, "UTF-8")] = URLDecoder.decode(v, "UTF-8")
            }
        }
        return out
    }

    private fun enc(s: String): String = URLEncoder.encode(s, "UTF-8")

    fun buildRemoteDeepLink(relay: String, relayKey: String, deviceId: String, password: String, expMs: Long): String {
        val parts = mutableListOf(
            "relay=${enc(relay)}",
            "rk=${enc(relayKey)}",
            "id=${enc(deviceId)}",
            "pw=${enc(password)}",
        )
        if (expMs > 0L) parts.add("exp=$expMs")
        return "subin://remote?" + parts.joinToString("&")
    }

    private fun isWsUrl(url: String): Boolean = url.startsWith("ws://") || url.startsWith("wss://")

    /**
     * Parses a pairing code from either a JSON payload or a subin://bridge / subin://remote URI.
     * Pure JVM (no android.net.Uri) so unit tests run cleanly without Robolectric.
     */
    fun parsePairingInput(raw: String, nowMs: Long = System.currentTimeMillis()): PairingResult {
        val text = raw.trim()
        if (text.isEmpty()) return PairingResult.Error("Pairing code is empty.")
        if (text.startsWith("subin://", ignoreCase = true)) {
            val uri = try { URI(text) } catch (e: Exception) {
                return PairingResult.Error("Invalid pairing link.")
            }
            val host = (uri.host ?: "").lowercase()
            val q = parseQuery(uri.rawQuery)
            val exp = q["exp"]?.toLongOrNull() ?: 0L
            if (exp > 0L && exp < nowMs) return PairingResult.Error("Pairing code expired.")
            return when (host) {
                "bridge" -> {
                    val url = (q["url"] ?: "").trim()
                    val token = (q["token"] ?: "").trim()
                    if (!isWsUrl(url)) return PairingResult.Error("Bridge URL must start with ws:// or wss://.")
                    if (token.isEmpty()) return PairingResult.Error("Bridge token is missing.")
                    PairingResult.Ok(PairingPayload.Bridge(url, token, (q["mode"] ?: "approver").trim(), exp))
                }
                "remote" -> {
                    val relay = (q["relay"] ?: "").trim()
                    val id = (q["id"] ?: "").trim()
                    val pw = (q["pw"] ?: "").trim()
                    if (!isWsUrl(relay)) return PairingResult.Error("Relay URL must start with ws:// or wss://.")
                    if (id.isEmpty() || pw.isEmpty()) return PairingResult.Error("Device ID or password is missing.")
                    PairingResult.Ok(PairingPayload.Remote(relay, (q["rk"] ?: "").trim(), id, pw, exp))
                }
                else -> PairingResult.Error("Unsupported pairing link host: $host")
            }
        }
        val obj = try { JSONObject(text) } catch (e: Exception) {
            return PairingResult.Error("Not a valid Sub-In pairing JSON or subin:// link.")
        }
        if (obj.optInt("v", 0) != 1) return PairingResult.Error("Unsupported pairing version.")
        val exp = obj.optLong("exp", 0L)
        if (exp > 0L && exp < nowMs) return PairingResult.Error("Pairing code expired.")
        val kind = obj.optString("kind", "")
        if (kind == "bridge" || (kind.isEmpty() && obj.has("url") && obj.has("token"))) {
            val url = obj.optString("url").trim()
            val token = obj.optString("token").trim()
            if (!isWsUrl(url)) return PairingResult.Error("Bridge URL must start with ws:// or wss://.")
            if (token.isEmpty()) return PairingResult.Error("Bridge token is missing.")
            return PairingResult.Ok(PairingPayload.Bridge(url, token, obj.optString("mode", "approver"), exp))
        }
        if (obj.has("relay") && obj.has("id") && obj.has("pw")) {
            val relay = obj.optString("relay").trim()
            val id = obj.optString("id").trim()
            val pw = obj.optString("pw").trim()
            if (!isWsUrl(relay)) return PairingResult.Error("Relay URL must start with ws:// or wss://.")
            if (id.isEmpty() || pw.isEmpty()) return PairingResult.Error("Device ID or password is missing.")
            return PairingResult.Ok(PairingPayload.Remote(relay, obj.optString("rk", "").trim(), id, pw, exp))
        }
        return PairingResult.Error("Unrecognized pairing payload.")
    }

    data class Profile(
        val profileId: String,
        val label: String,
        val focused: Boolean,
        val canApprove: Boolean,
        val clientVersion: String,
    )

    data class Task(
        val taskId: String,
        val workerId: String,
        val profileId: String,
        val provider: String,
        val status: String,
        val hop: Int,
        val goal: String,
        val resolvedTarget: String = "",
        val sddStage: String = "",
        val sddSpecPath: String = "",
    )

    data class Approval(
        val approvalId: String,
        val server: String,
        val tool: String,
        val reason: String,
        val argsHash: String,
        val argumentsPreview: String,
        val requester: String,
        val remainingSeconds: Int,
    )

    data class Cooldown(
        val workerId: String,
        val profileId: String,
        val provider: String,
        val untilMs: Long,
        val reason: String,
        val failures: Int,
    )

    data class AutoJbPreset(
        val name: String,
        val chars: Int,
        val providers: List<String>,
    )

    data class AutoJbSummary(
        val enabled: Boolean,
        val activePreset: String,
        val contentChars: Int,
        val updatedAt: Long,
        val presets: List<AutoJbPreset>,
    )

    data class Snapshot(
        val bridgeVersion: String,
        val profiles: List<Profile>,
        val tasks: List<Task>,
        val approvals: List<Approval>,
        val cooldowns: List<Cooldown>,
        val routing: String,
        val providers: List<String>,
        val targets: List<String>,
        val autoJb: AutoJbSummary?,
        val canApprove: Boolean,
        val approvalMode: String,
        val emergencyStopped: Boolean,
    )

    fun parseProfiles(array: JSONArray?): List<Profile> {
        if (array == null) return emptyList()
        val out = ArrayList<Profile>()
        for (i in 0 until array.length()) {
            val o = array.optJSONObject(i) ?: continue
            val id = o.optString("profile_id").trim()
            if (id.isEmpty()) continue
            out.add(Profile(
                profileId = id,
                label = o.optString("label"),
                focused = o.optBoolean("focused", false),
                canApprove = o.optBoolean("can_approve", false),
                clientVersion = o.optString("client_version"),
            ))
        }
        return out
    }

    private fun optStringNonNull(obj: JSONObject?, key: String): String =
        if (obj == null || obj.isNull(key)) "" else obj.optString(key, "")

    fun parseTasks(array: JSONArray?): List<Task> {
        if (array == null) return emptyList()
        val out = ArrayList<Task>()
        for (i in 0 until array.length()) {
            val o = array.optJSONObject(i) ?: continue
            val id = o.optString("task_id").trim()
            if (id.isEmpty()) continue
            val sddObj = o.optJSONObject("sdd")
            out.add(Task(
                taskId = id,
                workerId = o.optString("worker_id"),
                profileId = o.optString("profile_id"),
                provider = o.optString("provider"),
                status = o.optString("status"),
                hop = o.optInt("hop", 0),
                goal = o.optString("goal"),
                resolvedTarget = optStringNonNull(o, "resolved_target"),
                sddStage = optStringNonNull(sddObj, "stage"),
                sddSpecPath = optStringNonNull(sddObj, "specPath"),
            ))
        }
        return out
    }

    fun parseApprovals(array: JSONArray?): List<Approval> {
        if (array == null) return emptyList()
        val out = ArrayList<Approval>()
        for (i in 0 until array.length()) {
            val o = array.optJSONObject(i) ?: continue
            val id = o.optString("approval_id").trim()
            if (id.isEmpty()) continue
            out.add(Approval(
                approvalId = id,
                server = o.optString("server"),
                tool = o.optString("tool"),
                reason = o.optString("reason"),
                argsHash = o.optString("args_hash"),
                argumentsPreview = o.optString("arguments_preview"),
                requester = o.optString("requester"),
                remainingSeconds = o.optInt("remaining_seconds", 0),
            ))
        }
        return out
    }

    fun parseCooldowns(array: JSONArray?): List<Cooldown> {
        if (array == null) return emptyList()
        val out = ArrayList<Cooldown>()
        for (i in 0 until array.length()) {
            val o = array.optJSONObject(i) ?: continue
            val profileId = o.optString("profile_id").trim()
            val provider = o.optString("provider").trim()
            val wid = o.optString("worker_id").trim().ifEmpty { "$profileId:$provider" }
            if (wid.isEmpty() || provider.isEmpty()) continue
            out.add(Cooldown(
                workerId = wid,
                profileId = profileId,
                provider = provider,
                untilMs = o.optLong("until", 0L),
                reason = o.optString("reason"),
                failures = o.optInt("failures", 0),
            ))
        }
        return out
    }

    fun parseStringList(array: JSONArray?): List<String> {
        if (array == null) return emptyList()
        val out = ArrayList<String>()
        for (i in 0 until array.length()) {
            val s = array.optString(i).trim()
            if (s.isNotEmpty() && !out.contains(s)) out.add(s)
        }
        return out
    }

    fun parseAutoJb(obj: JSONObject?): AutoJbSummary? {
        if (obj == null) return null
        val presets = ArrayList<AutoJbPreset>()
        val arr = obj.optJSONArray("presets")
        if (arr != null) {
            for (i in 0 until arr.length()) {
                val p = arr.optJSONObject(i) ?: continue
                val name = p.optString("name").trim()
                if (name.isEmpty()) continue
                presets.add(AutoJbPreset(
                    name = name,
                    chars = p.optInt("chars", 0),
                    providers = parseStringList(p.optJSONArray("providers")),
                ))
            }
        }
        return AutoJbSummary(
            enabled = obj.optBoolean("enabled", true),
            activePreset = obj.optString("activePreset"),
            contentChars = obj.optInt("content_chars", 0),
            updatedAt = obj.optLong("updated_at", 0L),
            presets = presets,
        )
    }

    /**
     * Mirrors core/config.js resolveAutoJbContent: picks the preset name that will
     * automatically apply when dispatching a task to [providerId].
     */
    fun resolveAutoJbPresetName(summary: AutoJbSummary?, providerId: String): String {
        if (summary == null || !summary.enabled) return ""
        val pid = providerId.trim().lowercase()
        val presets = summary.presets
        val active = presets.firstOrNull { it.name == summary.activePreset }
        if (pid.isNotEmpty()) {
            if (active != null && active.providers.contains(pid)) return active.name
            val exact = presets.firstOrNull { it.providers.contains(pid) }
            if (exact != null) return exact.name
        }
        if (active != null && active.providers.isEmpty()) return active.name
        val wildcard = presets.firstOrNull { it.providers.isEmpty() }
        if (wildcard != null) return wildcard.name
        return if (summary.activePreset.isEmpty() && summary.contentChars > 0) "Custom" else ""
    }

    fun parseSnapshot(msg: JSONObject): Snapshot? {
        if (msg.optString("type") != "console_state" || !msg.optBoolean("ok", false)) return null
        return Snapshot(
            bridgeVersion = msg.optString("bridge_version"),
            profiles = parseProfiles(msg.optJSONArray("profiles")),
            tasks = parseTasks(msg.optJSONArray("tasks")),
            approvals = parseApprovals(msg.optJSONArray("pending_approvals")),
            cooldowns = parseCooldowns(msg.optJSONArray("cooldowns")),
            routing = msg.optString("routing"),
            providers = parseStringList(msg.optJSONArray("providers")),
            targets = parseStringList(msg.optJSONArray("targets")),
            autoJb = parseAutoJb(msg.optJSONObject("auto_jb")),
            canApprove = msg.optBoolean("can_approve", false),
            approvalMode = msg.optString("approval_mode"),
            emergencyStopped = msg.optBoolean("emergency_stopped", false),
        )
    }
}
