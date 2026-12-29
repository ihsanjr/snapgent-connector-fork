// SPDX-License-Identifier: GPL-3.0-or-later
package dev.snapgent.remote

import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONObject
import java.util.concurrent.TimeUnit

/**
 * Remote console link from the phone to the PC Sub-In Connect bridge.
 *
 * The bridge owns every Chrome profile and browser worker; this client reads
 * `console_state` and sends `console_action` (Move / Stop / Approve) over the
 * same authenticated WebSocket the extensions use. All callbacks arrive on the
 * OkHttp reader thread; callers marshal to the UI thread themselves.
 */
class ConsoleClient(private val listener: Listener) {
    interface Listener {
        fun onConsoleState(snapshot: ConsoleProtocol.Snapshot)
        fun onActionResult(action: String, ok: Boolean, detail: String)
        fun onConnection(connected: Boolean, detail: String)
    }

    private val http = OkHttpClient.Builder()
        .pingInterval(20, TimeUnit.SECONDS)
        .readTimeout(0, TimeUnit.MILLISECONDS)
        .build()

    private var socket: WebSocket? = null
    private var seq = 0

    @Volatile var isConnected: Boolean = false
        private set

    @Volatile var connecting: Boolean = false
        private set

    @Synchronized
    fun connect(url: String, token: String) {
        disconnect()
        val target = normalizeUrl(url)
        if (target.isEmpty()) {
            listener.onConnection(false, "Bridge address is empty.")
            return
        }
        val request = Request.Builder()
            .url(target)
            .header("Sec-WebSocket-Protocol", ConsoleProtocol.subprotocolHeader(token))
            .build()
        connecting = true
        listener.onConnection(false, "Connecting to $target ...")
        socket = http.newWebSocket(request, object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
                socket = webSocket
                connecting = false
                isConnected = true
                listener.onConnection(true, "Connected to bridge $target")
                send(webSocket, ConsoleProtocol.hello())
                nextId()
                send(webSocket, ConsoleProtocol.stateRequest(nextId()))
            }

            override fun onMessage(webSocket: WebSocket, text: String) {
                onText(webSocket, text)
            }

            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                if (socket === webSocket) {
                    socket = null
                    connecting = false
                    isConnected = false
                }
                listener.onConnection(false, "Bridge closed: ${reason.ifEmpty { "code $code" }}")
            }

            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                if (socket === webSocket) {
                    socket = null
                    connecting = false
                    isConnected = false
                }
                listener.onConnection(false, "Bridge unreachable: ${t.message ?: t.javaClass.simpleName}")
            }
        })
    }

    @Synchronized
    fun disconnect() {
        connecting = false
        isConnected = false
        socket?.close(1000, "bye")
        socket = null
    }

    @Synchronized
    fun refresh() {
        val ws = socket ?: return
        send(ws, ConsoleProtocol.stateRequest(nextId()))
    }

    @Synchronized
    fun approve(approvalId: String, argsHash: String, approved: Boolean) {
        sendAction(ConsoleProtocol.approveAction(nextId(), approvalId, argsHash, approved))
    }

    @Synchronized
    fun moveTask(taskId: String) {
        sendAction(ConsoleProtocol.moveAction(nextId(), taskId))
    }

    @Synchronized
    fun stopAll(reason: String = "Stopped from Android console.") {
        sendAction(ConsoleProtocol.stopAction(nextId(), reason))
    }

    @Synchronized
    fun emergencyStop() {
        sendAction(ConsoleProtocol.action(nextId(), "emergency_stop", JSONObject()))
    }

    @Synchronized
    fun clearEmergencyStop() {
        sendAction(ConsoleProtocol.action(nextId(), "clear_emergency_stop", JSONObject()))
    }

    @Synchronized
    fun clearCooldown(profileId: String = "", provider: String = "") {
        sendAction(ConsoleProtocol.clearCooldownAction(nextId(), profileId, provider))
    }

    @Synchronized
    fun dispatchTask(provider: String, prompt: String, profileId: String = "", target: String = "") {
        sendAction(ConsoleProtocol.dispatchAction(nextId(), provider, prompt, profileId, target))
    }

    @Synchronized
    fun setAutoJb(enabled: Boolean? = null, activePreset: String? = null) {
        sendAction(ConsoleProtocol.setAutoJbAction(nextId(), enabled, activePreset))
    }

    @Synchronized
    fun sddApprove(taskId: String, notes: String = "") {
        sendAction(ConsoleProtocol.sddApproveAction(nextId(), taskId, notes))
    }

    @Synchronized
    private fun sendAction(frame: JSONObject) {
        val ws = socket
        if (ws == null) {
            listener.onActionResult(frame.optString("action"), false, "Not connected to bridge.")
            return
        }
        send(ws, frame)
    }

    private fun nextId(): Int = synchronized(this) { ++seq }

    private fun send(ws: WebSocket, frame: JSONObject) {
        ws.send(frame.toString())
    }

    private fun onText(ws: WebSocket, text: String) {
        val msg = try { JSONObject(text) } catch (e: Exception) { return }
        when (msg.optString("type")) {
            "console_state" -> {
                val snap = ConsoleProtocol.parseSnapshot(msg)
                if (snap != null) listener.onConsoleState(snap)
            }
            "console_action_result" -> {
                val action = msg.optString("action")
                val ok = msg.optBoolean("ok", false)
                val detail = when {
                    !ok -> msg.optString("error", "Action failed.")
                    action == "stop" -> "Stopped ${msg.optInt("stopped_tasks", 0)} task(s)."
                    action == "move" -> "Task moved to ${msg.optString("to", "next worker")}."
                    action == "approve" -> if (msg.optBoolean("approved", false)) "Approved." else "Denied."
                    action == "emergency_stop" -> "Emergency stop is ON."
                    action == "clear_emergency_stop" -> "Emergency stop cleared."
                    action == "clear_cooldown" -> "Cooldown cleared."
                    action == "dispatch" -> "Sent to ${msg.optString("provider", "AI")} (${msg.optString("profile_id", "?")})."
                    action == "set_auto_jb" -> "Auto-JB synced."
                    action == "sdd_approve" -> "SDD gate approved."
                    else -> "Done."
                }
                listener.onActionResult(action, ok, detail)
            }
            "profiles", "task_updated", "approval_requested", "approval_resolved", "cancel_subagents", "auto_jb_updated" -> {
                // Any state change triggers one fresh snapshot so the screen never drifts.
                val wsOpen = socket
                if (wsOpen != null) send(wsOpen, ConsoleProtocol.stateRequest(nextId()))
            }
        }
    }

    companion object {
        fun normalizeUrl(raw: String): String {
            val trimmed = raw.trim()
            if (trimmed.isEmpty()) return ""
            val withScheme = when {
                trimmed.startsWith("ws://") || trimmed.startsWith("wss://") -> trimmed
                trimmed.startsWith("http://") -> "ws://" + trimmed.removePrefix("http://")
                trimmed.startsWith("https://") -> "wss://" + trimmed.removePrefix("https://")
                else -> "ws://$trimmed"
            }
            return withScheme
        }
    }
}
