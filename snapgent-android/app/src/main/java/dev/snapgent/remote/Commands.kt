// SPDX-License-Identifier: GPL-3.0-or-later
package dev.snapgent.remote

import android.content.Context
import android.content.Intent
import android.content.pm.ApplicationInfo
import android.content.pm.PackageManager
import android.net.Uri
import android.os.BatteryManager
import android.os.Build
import android.view.WindowManager
import org.json.JSONArray
import org.json.JSONObject

/** Executes one decrypted RPC call. Method names match REMOTE_ROUTES in android_mcp.py. */
class Commands(private val context: Context, private val prefs: Prefs, private val onPaired: (String) -> Unit) {

    private val packageRe = Regex("^[A-Za-z][A-Za-z0-9_]*(\\.[A-Za-z0-9_]+)+$")
    private val urlRe = Regex("^(https?|tel|mailto|geo|market|intent):", RegexOption.IGNORE_CASE)

    private fun agent(): AgentAccessibilityService = AgentAccessibilityService.instance
        ?: throw IllegalStateException(
            "Snapgent Remote's accessibility service is off on the phone. On the phone: open Snapgent Remote, " +
                "tap 'Open Accessibility settings' and turn on 'Snapgent Remote control'."
        )

    fun handle(method: String, p: JSONObject, controllerName: String): Any = when (method) {
        "ping" -> JSONObject().put("pong", true)
        "info" -> info()
        "screenshot" -> agent().screenshot(p.optInt("max_width", 1080), p.optInt("quality", 70))
        "ui_tree" -> agent().uiTree(p.optBoolean("only_interactive", true), p.optInt("max_nodes", 300))
        "find" -> agent().find(p.optString("text"), p.optString("resource_id"), p.optString("desc"), p.optBoolean("exact"))
        "current_app" -> agent().currentApp()
        "notifications" -> agent().recentNotifications()
        "tap" -> { val x = p.getInt("x"); val y = p.getInt("y"); agent().tap(x, y); "tapped ($x, $y)" }
        "tap_element" -> agent().tapElement(p.optString("text"), p.optString("resource_id"), p.optString("desc"),
            p.optInt("index", 0), p.optBoolean("exact"))
        "long_press" -> { agent().longPress(p.getInt("x"), p.getInt("y"), p.optInt("duration_ms", 800)); "long-pressed" }
        "swipe" -> {
            agent().swipe(p.getInt("x1"), p.getInt("y1"), p.getInt("x2"), p.getInt("y2"), p.optInt("duration_ms", 300))
            "swiped"
        }
        "scroll" -> { agent().scroll(p.optString("direction", "down")); "scrolled ${p.optString("direction", "down")}" }
        "type_text" -> agent().typeText(p.optString("text"), p.optBoolean("append"))
        "key" -> agent().key(p.optString("key"))
        "launch_app" -> launchApp(p.optString("package"))
        "open_url" -> openUrl(p.optString("url"))
        "list_packages" -> listPackages(p.optString("filter"), p.optBoolean("third_party_only", true))
        "pair" -> pair(p.optString("name").ifEmpty { controllerName })
        else -> throw IllegalArgumentException("unknown method '$method'")
    }

    private fun info(): JSONObject {
        val wm = context.getSystemService(WindowManager::class.java)
        val bounds = wm.maximumWindowMetrics.bounds
        val battery = context.getSystemService(BatteryManager::class.java)
        val version = try {
            context.packageManager.getPackageInfo(context.packageName, 0).versionName
        } catch (e: PackageManager.NameNotFoundException) { "" }
        return JSONObject()
            .put("manufacturer", Build.MANUFACTURER)
            .put("model", Build.MODEL)
            .put("android", Build.VERSION.RELEASE)
            .put("sdk", Build.VERSION.SDK_INT)
            .put("screen", "${bounds.width()}x${bounds.height()}")
            .put("density", context.resources.displayMetrics.densityDpi)
            .put("battery_level", battery?.getIntProperty(BatteryManager.BATTERY_PROPERTY_CAPACITY) ?: -1)
            .put("charging", battery?.isCharging ?: false)
            .put("control_enabled", AgentAccessibilityService.instance != null)
            .put("app_version", version)
            .put("transport", "snapgent-remote")
    }

    private fun launchApp(pkg: String): String {
        require(packageRe.matches(pkg)) { "Invalid package name: $pkg" }
        val intent = context.packageManager.getLaunchIntentForPackage(pkg)
            ?: throw IllegalStateException("$pkg has no launcher activity (is it installed?)")
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        context.startActivity(intent)
        return "launched $pkg"
    }

    private fun openUrl(url: String): String {
        require(urlRe.containsMatchIn(url)) { "Only http(s), tel, mailto, geo, market and intent URLs are allowed." }
        context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        return "opened $url"
    }

    private fun listPackages(filter: String, thirdPartyOnly: Boolean): JSONArray {
        val pm = context.packageManager
        val apps = pm.getInstalledApplications(0)
            .filter { !thirdPartyOnly || (it.flags and ApplicationInfo.FLAG_SYSTEM) == 0 }
            .filter { filter.isEmpty() || it.packageName.contains(filter, ignoreCase = true) ||
                pm.getApplicationLabel(it).toString().contains(filter, ignoreCase = true) }
            .sortedBy { it.packageName }
        return JSONArray(apps.map { JSONObject().put("package", it.packageName).put("label", pm.getApplicationLabel(it).toString()) })
    }

    private fun pair(name: String): JSONObject {
        val key = Protocol.randomBytes(32)
        val kid = prefs.addTrusted(key, name.ifEmpty { "controller" })
        onPaired(name)
        return JSONObject().put("kid", kid).put("key", Protocol.b64e(key))
    }
}
