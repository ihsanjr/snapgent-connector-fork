// SPDX-License-Identifier: GPL-3.0-or-later
package dev.snapgent.remote

import android.content.Context
import org.json.JSONObject

/** App settings and secrets, in app-private storage (backups are disabled in the manifest). */
class Prefs(context: Context) {
    private val sp = context.getSharedPreferences("snapgent_remote", Context.MODE_PRIVATE)

    val deviceId: String
        get() = sp.getString(KEY_ID, null) ?: Protocol.newDeviceId().also { sp.edit().putString(KEY_ID, it).apply() }

    /** Proves to the relay that this phone owns its ID (not a secret for the phone itself). */
    val relayToken: String
        get() = sp.getString(KEY_TOKEN, null)
            ?: Protocol.hex(Protocol.randomBytes(16)).also { sp.edit().putString(KEY_TOKEN, it).apply() }

    var password: String
        get() = sp.getString(KEY_PASSWORD, null) ?: rotatePassword()
        set(value) = sp.edit().putString(KEY_PASSWORD, value).apply()

    fun rotatePassword(): String = Protocol.newPassword().also { sp.edit().putString(KEY_PASSWORD, it).apply() }

    var relayUrl: String
        get() = sp.getString(KEY_RELAY, "") ?: ""
        set(value) = sp.edit().putString(KEY_RELAY, value.trim()).apply()

    var relayKey: String
        get() = sp.getString(KEY_RELAY_KEY, "") ?: ""
        set(value) = sp.edit().putString(KEY_RELAY_KEY, value.trim()).apply()

    data class Trusted(val kid: String, val key: ByteArray, val name: String, val createdAt: Long)

    fun trusted(): List<Trusted> {
        val raw = sp.getString(KEY_TRUSTED, "{}") ?: "{}"
        val obj = try { JSONObject(raw) } catch (e: Exception) { JSONObject() }
        return obj.keys().asSequence().mapNotNull { kid ->
            val e = obj.optJSONObject(kid) ?: return@mapNotNull null
            try {
                Trusted(kid, Protocol.b64d(e.getString("key")), e.optString("name"), e.optLong("created"))
            } catch (ex: Exception) {
                null
            }
        }.toList()
    }

    fun trustedKeys(): Map<String, ByteArray> = trusted().associate { it.kid to it.key }

    @Synchronized
    fun addTrusted(key: ByteArray, name: String): String {
        val obj = try { JSONObject(sp.getString(KEY_TRUSTED, "{}") ?: "{}") } catch (e: Exception) { JSONObject() }
        val kid = Protocol.keyIdFor(key)
        obj.put(kid, JSONObject().put("key", Protocol.b64e(key)).put("name", name.take(64))
            .put("created", System.currentTimeMillis()))
        sp.edit().putString(KEY_TRUSTED, obj.toString()).apply()
        return kid
    }

    @Synchronized
    fun removeTrusted(kid: String) {
        val obj = try { JSONObject(sp.getString(KEY_TRUSTED, "{}") ?: "{}") } catch (e: Exception) { JSONObject() }
        obj.remove(kid)
        sp.edit().putString(KEY_TRUSTED, obj.toString()).apply()
    }

    companion object {
        private const val KEY_ID = "device_id"
        private const val KEY_TOKEN = "relay_token"
        private const val KEY_PASSWORD = "password"
        private const val KEY_RELAY = "relay_url"
        private const val KEY_RELAY_KEY = "relay_key"
        private const val KEY_TRUSTED = "trusted"
    }
}
