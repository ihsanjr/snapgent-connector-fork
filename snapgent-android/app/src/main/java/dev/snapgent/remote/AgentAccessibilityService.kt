// SPDX-License-Identifier: GPL-3.0-or-later
package dev.snapgent.remote

import android.accessibilityservice.AccessibilityService
import android.accessibilityservice.GestureDescription
import android.app.Notification
import android.content.ClipData
import android.content.ClipboardManager
import android.graphics.Bitmap
import android.graphics.Path
import android.graphics.Rect
import android.os.Bundle
import android.view.Display
import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityNodeInfo
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference

/**
 * The phone-side "hands and eyes". The user turns it on in Settings > Accessibility;
 * Android shows its own warning there. It only acts on commands that arrive through an
 * authenticated, encrypted session while RemoteService is running and visible.
 */
class AgentAccessibilityService : AccessibilityService() {

    private val shotExecutor = Executors.newSingleThreadExecutor()
    private val notifications = ArrayDeque<JSONObject>()
    @Volatile private var lastActivity = ""
    @Volatile private var lastActivityPackage = ""

    override fun onServiceConnected() {
        instance = this
    }

    override fun onDestroy() {
        if (instance === this) instance = null
        shotExecutor.shutdownNow()
        super.onDestroy()
    }

    override fun onInterrupt() {}

    override fun onAccessibilityEvent(event: AccessibilityEvent?) {
        event ?: return
        when (event.eventType) {
            AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED -> {
                val cls = event.className?.toString().orEmpty()
                if (cls.isNotEmpty() && !cls.startsWith("android.widget.") && !cls.startsWith("android.view.")) {
                    lastActivity = cls
                    lastActivityPackage = event.packageName?.toString().orEmpty()
                }
            }
            AccessibilityEvent.TYPE_NOTIFICATION_STATE_CHANGED -> {
                val entry = JSONObject().put("package", event.packageName?.toString().orEmpty())
                    .put("time", System.currentTimeMillis())
                val n = event.parcelableData as? Notification
                if (n != null) {
                    entry.put("title", n.extras.getCharSequence(Notification.EXTRA_TITLE)?.toString().orEmpty())
                    entry.put("text", n.extras.getCharSequence(Notification.EXTRA_TEXT)?.toString().orEmpty().take(300))
                } else {
                    entry.put("text", event.text.joinToString(" ").take(300))
                }
                synchronized(notifications) {
                    notifications.addFirst(entry)
                    while (notifications.size > 50) notifications.removeLast()
                }
            }
        }
    }

    fun recentNotifications(): JSONArray = synchronized(notifications) { JSONArray(notifications.toList()) }

    fun currentApp(): JSONObject {
        val pkg = rootInActiveWindow?.packageName?.toString().orEmpty()
        // Only report the activity when it belongs to the foreground package; a stale
        // launcher class next to Chrome's package misleads the model (seen on a TECNO CM5).
        return JSONObject().put("package", pkg).put("activity", if (pkg == lastActivityPackage) lastActivity else "")
    }

    // ── screen ──────────────────────────────────────────────────────────────
    fun screenshot(maxWidth: Int, quality: Int): JSONObject {
        val latch = CountDownLatch(1)
        val result = AtomicReference<Bitmap?>()
        val error = AtomicReference<String?>()
        takeScreenshot(Display.DEFAULT_DISPLAY, shotExecutor, object : TakeScreenshotCallback {
            override fun onSuccess(shot: ScreenshotResult) {
                try {
                    val hw = Bitmap.wrapHardwareBuffer(shot.hardwareBuffer, shot.colorSpace)
                    result.set(hw?.copy(Bitmap.Config.ARGB_8888, false))
                } finally {
                    shot.hardwareBuffer.close()
                    latch.countDown()
                }
            }

            override fun onFailure(errorCode: Int) {
                error.set(
                    when (errorCode) {
                        ERROR_TAKE_SCREENSHOT_INTERVAL_TIME_SHORT -> "screenshots are limited to about 3 per second; retry"
                        ERROR_TAKE_SCREENSHOT_SECURE_WINDOW -> "the app on screen blocks screenshots (secure window)"
                        else -> "screenshot failed (code $errorCode)"
                    }
                )
                latch.countDown()
            }
        })
        if (!latch.await(10, TimeUnit.SECONDS)) throw IllegalStateException("screenshot timed out")
        error.get()?.let { throw IllegalStateException(it) }
        val full = result.get() ?: throw IllegalStateException("screenshot returned no image")
        val w = full.width
        val h = full.height
        val target = maxWidth.coerceIn(240, 2160)
        val img = if (w > target) Bitmap.createScaledBitmap(full, target, (h.toLong() * target / w).toInt(), true) else full
        val out = ByteArrayOutputStream()
        img.compress(Bitmap.CompressFormat.JPEG, quality.coerceIn(30, 95), out)
        if (img !== full) img.recycle()
        full.recycle()
        // w/h are SCREEN pixels: tap coordinates always use them, whatever the image size.
        return JSONObject().put("mime", "image/jpeg").put("data", Protocol.b64e(out.toByteArray()))
            .put("w", w).put("h", h).put("img_w", img.width).put("img_h", img.height)
    }

    // ── UI tree ─────────────────────────────────────────────────────────────
    private class Found(val node: AccessibilityNodeInfo, val json: JSONObject)

    private fun collect(onlyInteractive: Boolean, maxNodes: Int): List<Found> {
        val out = ArrayList<Found>()
        val roots = ArrayList<AccessibilityNodeInfo>()
        rootInActiveWindow?.let { roots.add(it) }
        if (roots.isEmpty()) {
            windows.mapNotNullTo(roots) { it.root }
        }
        val rect = Rect()
        val stack = ArrayDeque<AccessibilityNodeInfo>()
        roots.forEach { stack.addLast(it) }
        while (stack.isNotEmpty() && out.size < maxNodes) {
            val n = stack.removeFirst()
            for (i in 0 until n.childCount) n.getChild(i)?.let { stack.addLast(it) }
            if (!n.isVisibleToUser) continue
            val text = n.text?.toString().orEmpty()
            val desc = n.contentDescription?.toString().orEmpty()
            val interactive = n.isClickable || n.isScrollable || n.isEditable || n.isCheckable || n.isLongClickable
            if (onlyInteractive && !(interactive || text.isNotEmpty() || desc.isNotEmpty())) continue
            n.getBoundsInScreen(rect)
            if (rect.width() <= 0 || rect.height() <= 0) continue
            val o = JSONObject()
                .put("i", out.size)
                .put("class", n.className?.toString().orEmpty().substringAfterLast('.'))
                .put("bounds", JSONArray(listOf(rect.left, rect.top, rect.right, rect.bottom)))
                .put("center", JSONArray(listOf(rect.centerX(), rect.centerY())))
            if (text.isNotEmpty()) o.put("text", text.take(200))
            if (desc.isNotEmpty()) o.put("desc", desc.take(200))
            n.viewIdResourceName?.let { o.put("id", it) }
            val flags = JSONArray()
            if (n.isClickable) flags.put("click")
            if (n.isScrollable) flags.put("scroll")
            if (n.isEditable) flags.put("edit")
            if (n.isCheckable) flags.put("check")
            if (n.isChecked) flags.put("checked")
            if (n.isFocused) flags.put("focused")
            if (!n.isEnabled) flags.put("disabled")
            if (flags.length() > 0) o.put("flags", flags)
            out.add(Found(n, o))
        }
        return out
    }

    fun uiTree(onlyInteractive: Boolean, maxNodes: Int): JSONObject {
        val nodes = collect(onlyInteractive, maxNodes.coerceIn(1, 1000))
        return JSONObject().put("package", rootInActiveWindow?.packageName?.toString().orEmpty())
            .put("count", nodes.size).put("nodes", JSONArray(nodes.map { it.json }))
    }

    private fun matches(text: String, resourceId: String, desc: String, exact: Boolean): List<Found> {
        require(text.isNotEmpty() || resourceId.isNotEmpty() || desc.isNotEmpty()) { "Give at least one of text, resource_id or desc." }
        fun hit(value: String, needle: String) = needle.isEmpty() ||
            (if (exact) value == needle else value.contains(needle, ignoreCase = true))
        return collect(false, 1000).filter { f ->
            val j = f.json
            val rid = j.optString("id")
            hit(j.optString("text"), text) && hit(j.optString("desc"), desc) &&
                (resourceId.isEmpty() || rid == resourceId || rid.endsWith(":id/$resourceId") || (!exact && rid.contains(resourceId)))
        }.sortedBy { if (it.node.isClickable) 0 else 1 }
    }

    fun find(text: String, resourceId: String, desc: String, exact: Boolean): JSONObject {
        val found = matches(text, resourceId, desc, exact)
        return JSONObject().put("count", found.size).put("matches", JSONArray(found.take(20).map { it.json }))
    }

    fun tapElement(text: String, resourceId: String, desc: String, index: Int, exact: Boolean): String {
        val found = matches(text, resourceId, desc, exact)
        if (found.isEmpty()) throw IllegalStateException("No element matched. Call get_ui_tree to see what is on screen.")
        val f = found[index.coerceIn(0, found.size - 1)]
        val label = f.json.optString("text").ifEmpty { f.json.optString("desc").ifEmpty { f.json.optString("id") } }
        var target: AccessibilityNodeInfo? = f.node
        while (target != null && !target.isClickable) target = target.parent
        if (target != null && target.performAction(AccessibilityNodeInfo.ACTION_CLICK)) {
            return "clicked '$label' [${found.size} match(es)]"
        }
        val c = f.json.getJSONArray("center")
        tap(c.getInt(0), c.getInt(1))
        return "tapped '$label' at (${c.getInt(0)}, ${c.getInt(1)}) [${found.size} match(es)]"
    }

    // ── input ───────────────────────────────────────────────────────────────
    private fun gesture(path: Path, durationMs: Long) {
        val done = CountDownLatch(1)
        val ok = AtomicBoolean(false)
        val g = GestureDescription.Builder().addStroke(GestureDescription.StrokeDescription(path, 0, durationMs)).build()
        val accepted = dispatchGesture(g, object : GestureResultCallback() {
            override fun onCompleted(gestureDescription: GestureDescription?) { ok.set(true); done.countDown() }
            override fun onCancelled(gestureDescription: GestureDescription?) { done.countDown() }
        }, null)
        if (!accepted) throw IllegalStateException("gesture rejected by the system")
        done.await(durationMs + 3000, TimeUnit.MILLISECONDS)
        if (!ok.get()) throw IllegalStateException("gesture was cancelled (another touch interrupted it?)")
    }

    fun tap(x: Int, y: Int) = gesture(Path().apply { moveTo(x.toFloat(), y.toFloat()) }, 50)

    fun longPress(x: Int, y: Int, ms: Int) =
        gesture(Path().apply { moveTo(x.toFloat(), y.toFloat()) }, ms.coerceIn(100, 10_000).toLong())

    fun swipe(x1: Int, y1: Int, x2: Int, y2: Int, ms: Int) =
        gesture(Path().apply { moveTo(x1.toFloat(), y1.toFloat()); lineTo(x2.toFloat(), y2.toFloat()) }, ms.coerceIn(50, 10_000).toLong())

    fun scroll(direction: String) {
        val m = resources.displayMetrics
        val cx = m.widthPixels / 2
        val cy = m.heightPixels / 2
        val dy = (m.heightPixels * 0.3).toInt()
        val dx = (m.widthPixels * 0.3).toInt()
        when (direction) {
            "down" -> swipe(cx, cy + dy, cx, cy - dy, 350)
            "up" -> swipe(cx, cy - dy, cx, cy + dy, 350)
            "left" -> swipe(cx - dx, cy, cx + dx, cy, 350)
            "right" -> swipe(cx + dx, cy, cx - dx, cy, 350)
            else -> throw IllegalArgumentException("direction must be up, down, left or right")
        }
    }

    private fun inputField(): AccessibilityNodeInfo? =
        rootInActiveWindow?.findFocus(AccessibilityNodeInfo.FOCUS_INPUT)
            ?: collect(false, 1000).firstOrNull { it.node.isEditable && it.node.isFocused }?.node
            ?: collect(false, 1000).firstOrNull { it.node.isEditable }?.node

    /**
     * Unicode-safe: sets the text of the focused field (no IME, no ASCII limit).
     * A field that was tapped a moment ago may still be swapping views (Chrome's omnibox
     * does), so the node is re-resolved and retried; as a last resort the text goes in
     * through the clipboard and ACTION_PASTE.
     */
    fun typeText(text: String, append: Boolean): String {
        var field: AccessibilityNodeInfo? = null
        repeat(3) { attempt ->
            val f = inputField()
            if (f != null) {
                field = f
                f.refresh()
                val current = if (f.isShowingHintText) "" else f.text?.toString().orEmpty()
                val args = Bundle().apply {
                    putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, if (append) current + text else text)
                }
                if (f.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, args)) return "typed ${text.length} chars"
            }
            if (attempt < 2) Thread.sleep(350)
        }
        val f = field ?: throw IllegalStateException("no text field is focused; tap one first")
        val clipboard = getSystemService(ClipboardManager::class.java)
        clipboard.setPrimaryClip(ClipData.newPlainText("snapgent", text))
        if (!append) {
            val len = f.text?.length ?: 0
            f.performAction(AccessibilityNodeInfo.ACTION_SET_SELECTION, Bundle().apply {
                putInt(AccessibilityNodeInfo.ACTION_ARGUMENT_SELECTION_START_INT, 0)
                putInt(AccessibilityNodeInfo.ACTION_ARGUMENT_SELECTION_END_INT, len)
            })
        }
        if (f.performAction(AccessibilityNodeInfo.ACTION_PASTE)) {
            return "typed ${text.length} chars (via clipboard paste; the clipboard now holds this text)"
        }
        throw IllegalStateException("the focused field does not accept text")
    }

    fun key(name: String): String {
        val action = when (name.lowercase()) {
            "back" -> GLOBAL_ACTION_BACK
            "home" -> GLOBAL_ACTION_HOME
            "recents", "app_switch" -> GLOBAL_ACTION_RECENTS
            "notifications" -> GLOBAL_ACTION_NOTIFICATIONS
            "quick_settings" -> GLOBAL_ACTION_QUICK_SETTINGS
            "power", "power_dialog" -> GLOBAL_ACTION_POWER_DIALOG
            "lock", "sleep" -> GLOBAL_ACTION_LOCK_SCREEN
            "screenshot" -> GLOBAL_ACTION_TAKE_SCREENSHOT
            "enter" -> {
                val f = rootInActiveWindow?.findFocus(AccessibilityNodeInfo.FOCUS_INPUT)
                    ?: throw IllegalStateException("no focused field for enter")
                if (!f.performAction(AccessibilityNodeInfo.AccessibilityAction.ACTION_IME_ENTER.id)) {
                    throw IllegalStateException("the field ignored enter")
                }
                return "pressed enter"
            }
            else -> throw IllegalArgumentException(
                "Unknown key '$name'. Over Snapgent Remote: back, home, recents, notifications, quick_settings, power, lock, screenshot, enter."
            )
        }
        if (!performGlobalAction(action)) throw IllegalStateException("system refused '$name'")
        return "pressed $name"
    }

    companion object {
        @Volatile
        var instance: AgentAccessibilityService? = null
            private set
    }
}
