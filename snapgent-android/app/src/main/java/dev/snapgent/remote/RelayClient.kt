// SPDX-License-Identifier: GPL-3.0-or-later
package dev.snapgent.remote

import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import okio.ByteString.Companion.toByteString
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.TimeUnit

/**
 * Keeps this phone registered with the relay and runs one encrypted session at a time.
 * All protocol work happens on a single worker thread, so the handshake and the frame
 * counters never race.
 */
class RelayClient(
    private val prefs: Prefs,
    private val commands: Commands,
    private val listener: Listener,
) {
    enum class State { OFFLINE, CONNECTING, ONLINE, CONTROLLED, ERROR }

    interface Listener {
        fun onState(state: State, detail: String)
        fun onPasswordRotated() {}
    }

    private val http = OkHttpClient.Builder()
        .pingInterval(20, TimeUnit.SECONDS)
        .readTimeout(0, TimeUnit.MILLISECONDS)
        .build()
    private val worker: ScheduledExecutorService = Executors.newSingleThreadScheduledExecutor()

    @Volatile private var running = false
    private var socket: WebSocket? = null
    private var backoffMs = INITIAL_BACKOFF_MS
    private var handshake: DeviceHandshake? = null
    private var cipher: FrameCipher? = null
    private var controllerName = ""
    private var failures = 0
    private var blockedUntil = 0L

    fun start() = worker.execute {
        if (running) return@execute
        running = true
        connect()
    }

    fun stop() {
        running = false
        worker.execute {
            resetSession()
            socket?.close(1000, "stopped")
            socket = null
            listener.onState(State.OFFLINE, "Stopped")
        }
        worker.shutdown()
    }

    /** Drop the current controller but stay online for the next one. */
    fun endSession() = worker.execute {
        if (cipher == null && handshake == null) return@execute
        resetSession()
        socket?.close(4100, "session ended on the phone")
    }

    private fun connect() {
        if (!running) return
        val url = prefs.relayUrl
        if (url.isBlank()) {
            listener.onState(State.ERROR, "Set the relay address first")
            running = false
            return
        }
        listener.onState(State.CONNECTING, "Connecting to relay")
        val request = try {
            Request.Builder().url(url).build()
        } catch (e: IllegalArgumentException) {
            listener.onState(State.ERROR, "Bad relay address: $url")
            running = false
            return
        }
        socket = http.newWebSocket(request, object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
                val hello = JSONObject()
                    .put("t", "register").put("v", Protocol.VERSION)
                    .put("id", prefs.deviceId).put("token", prefs.relayToken).put("key", prefs.relayKey)
                webSocket.send(hello.toString())
            }

            override fun onMessage(webSocket: WebSocket, text: String) {
                worker.execute { onText(webSocket, text) }
            }

            override fun onMessage(webSocket: WebSocket, bytes: ByteString) {
                val raw = bytes.toByteArray()
                worker.execute { onFrame(webSocket, raw) }
            }

            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) = dropped(webSocket, reason)

            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) =
                dropped(webSocket, t.message ?: t.javaClass.simpleName)
        })
    }

    private fun dropped(ws: WebSocket, why: String) = worker.execute {
        if (ws !== socket) return@execute
        socket = null
        resetSession()
        if (!running) return@execute
        listener.onState(State.OFFLINE, "Relay unreachable ($why). Retrying in ${backoffMs / 1000}s")
        worker.schedule({ connect() }, backoffMs, TimeUnit.MILLISECONDS)
        backoffMs = (backoffMs * 2).coerceAtMost(MAX_BACKOFF_MS)
    }

    private fun resetSession() {
        handshake = null
        cipher = null
        controllerName = ""
    }

    private fun sendJson(ws: WebSocket, obj: JSONObject) {
        ws.send(obj.toString())
    }

    private fun onText(ws: WebSocket, text: String) {
        val msg = try { JSONObject(text) } catch (e: Exception) { return }
        when (msg.optString("t")) {
            "registered" -> {
                backoffMs = INITIAL_BACKOFF_MS
                listener.onState(State.ONLINE, "Online. Waiting for a controller")
            }
            "error" -> {
                val why = msg.optString("why")
                listener.onState(State.ERROR, "Relay: $why")
                if (why == "relay key rejected" || why == "id in use") running = false
            }
            "peer" -> if (msg.optString("state") == "left") {
                resetSession()
                listener.onState(State.ONLINE, "Controller left. Waiting")
            }
            "hs1" -> onHello(ws, msg)
            "hs3" -> onConfirm(ws, msg)
        }
    }

    private fun onHello(ws: WebSocket, msg: JSONObject) {
        resetSession()
        if (System.currentTimeMillis() < blockedUntil) {
            sendJson(ws, JSONObject().put("t", "hs_fail").put("why", "too many wrong passwords; wait a minute"))
            return
        }
        val hs = DeviceHandshake(prefs.deviceId, prefs.password, prefs.trustedKeys())
        try {
            val r = hs.respond(msg.optInt("v"), msg.optString("mode"), msg.optString("kid"),
                msg.optString("pub"), msg.optString("n"))
            handshake = hs
            controllerName = msg.optString("name").take(64).ifEmpty { "controller" }
            sendJson(ws, JSONObject().put("t", "hs2").put("pub", r.pub).put("n", r.nonce).put("mac", r.mac))
        } catch (e: Exception) {
            sendJson(ws, JSONObject().put("t", "hs_fail").put("why", e.message ?: "handshake failed"))
        }
    }

    private fun onConfirm(ws: WebSocket, msg: JSONObject) {
        val hs = handshake ?: return
        try {
            cipher = hs.verify(msg.optString("mac"))
            failures = 0
            sendJson(ws, JSONObject().put("t", "hs_ok"))
            listener.onState(State.CONTROLLED, "Controlled by $controllerName")
        } catch (e: ProtocolException) {
            handshake = null
            failures += 1
            sendJson(ws, JSONObject().put("t", "hs_fail").put("why", e.message ?: "handshake failed"))
            if (failures >= MAX_FAILURES) {
                failures = 0
                blockedUntil = System.currentTimeMillis() + BLOCK_MS
                prefs.rotatePassword()
                listener.onPasswordRotated()
            }
        }
    }

    private fun onFrame(ws: WebSocket, raw: ByteArray) {
        val c = cipher ?: return
        val req = try {
            JSONObject(String(c.open(raw), Charsets.UTF_8))
        } catch (e: Exception) {
            // A frame that fails authentication ends the session: the channel is not trustworthy.
            resetSession()
            ws.close(4101, "bad frame")
            return
        }
        val reply = JSONObject().put("id", req.opt("id"))
        try {
            val result = commands.handle(req.optString("m"), req.optJSONObject("p") ?: JSONObject(), controllerName)
            reply.put("ok", true).put("r", when (result) {
                is JSONObject, is JSONArray, is String, is Number, is Boolean -> result
                else -> result.toString()
            })
        } catch (e: Exception) {
            reply.put("ok", false).put("e", e.message ?: e.javaClass.simpleName)
        }
        ws.send(c.seal(reply.toString().toByteArray(Charsets.UTF_8)).toByteString())
    }

    companion object {
        private const val INITIAL_BACKOFF_MS = 2_000L
        private const val MAX_BACKOFF_MS = 60_000L
        private const val MAX_FAILURES = 5
        private const val BLOCK_MS = 60_000L
    }
}
