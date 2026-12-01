// SPDX-License-Identifier: GPL-3.0-or-later
package dev.snapgent.remote

import android.Manifest
import android.app.Activity
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.os.Build
import android.net.Uri
import android.os.Bundle
import android.os.PowerManager
import android.provider.Settings
import android.text.InputType
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import android.view.ViewGroup.LayoutParams.WRAP_CONTENT
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import android.widget.Toast

/** One screen: ID + password to share, relay settings, Start/Stop, control switch, paired computers. */
class MainActivity : Activity(), RemoteService.Observer {

    private lateinit var prefs: Prefs
    private lateinit var idView: TextView
    private lateinit var passwordView: TextView
    private lateinit var statusView: TextView
    private lateinit var controlView: TextView
    private lateinit var backgroundView: TextView
    private lateinit var startButton: Button
    private lateinit var endButton: Button
    private lateinit var relayInput: EditText
    private lateinit var relayKeyInput: EditText
    private lateinit var trustedBox: LinearLayout

    private val bg = Color.parseColor("#0B1020")
    private val surface = Color.parseColor("#131B30")
    private val fg = Color.parseColor("#E8EEF9")
    private val muted = Color.parseColor("#94A3BF")
    private val accent = Color.parseColor("#34D399")
    private val ok = Color.parseColor("#34D399")
    // Coral while a computer is in control, so the state is impossible to miss.
    private val live = Color.parseColor("#FB7185")
    private val warn = Color.parseColor("#FFB454")

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        prefs = Prefs(this)
        window.statusBarColor = bg
        setContentView(buildUi())
        if (Build.VERSION.SDK_INT >= 33 &&
            checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), 1)
        }
    }

    override fun onResume() {
        super.onResume()
        RemoteService.observe(this)
        refresh()
    }

    override fun onPause() {
        RemoteService.unobserve(this)
        super.onPause()
    }

    override fun onRemoteState(state: RelayClient.State, detail: String) = runOnUiThread {
        statusView.text = detail
        statusView.setTextColor(when (state) {
            RelayClient.State.ONLINE -> ok
            RelayClient.State.CONTROLLED -> live
            RelayClient.State.ERROR -> warn
            else -> muted
        })
        startButton.text = getString(if (RemoteService.running) R.string.stop else R.string.start)
        endButton.visibility = if (state == RelayClient.State.CONTROLLED) View.VISIBLE else View.GONE
        passwordView.text = prefs.password
        renderTrusted()
    }

    private fun refresh() {
        idView.text = RemoteService.formatId(prefs.deviceId)
        passwordView.text = prefs.password
        val enabled = AgentAccessibilityService.instance != null
        controlView.text = getString(if (enabled) R.string.control_on else R.string.control_off)
        controlView.setTextColor(if (enabled) ok else warn)
        startButton.text = getString(if (RemoteService.running) R.string.stop else R.string.start)
        val unrestricted = getSystemService(PowerManager::class.java).isIgnoringBatteryOptimizations(packageName)
        backgroundView.text = getString(if (unrestricted) R.string.background_on else R.string.background_off)
        backgroundView.setTextColor(if (unrestricted) ok else warn)
        renderTrusted()
    }

    // ── layout ──────────────────────────────────────────────────────────────
    private fun dp(v: Int) = TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, v.toFloat(), resources.displayMetrics).toInt()

    private fun label(s: String, size: Float = 13f, color: Int = muted, bold: Boolean = false) = TextView(this).apply {
        text = s
        textSize = size
        setTextColor(color)
        if (bold) typeface = Typeface.DEFAULT_BOLD
    }

    private fun card(vararg children: View) = LinearLayout(this).apply {
        orientation = LinearLayout.VERTICAL
        setPadding(dp(16), dp(14), dp(16), dp(14))
        background = GradientDrawable().apply { setColor(surface); cornerRadius = dp(14).toFloat() }
        children.forEach { addView(it) }
        layoutParams = LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply { topMargin = dp(12) }
    }

    private fun button(s: String, primary: Boolean = false, onClick: () -> Unit) = Button(this).apply {
        text = s
        isAllCaps = false
        setTextColor(if (primary) Color.BLACK else fg)
        background = GradientDrawable().apply {
            setColor(if (primary) accent else Color.parseColor("#1E2A45"))
            cornerRadius = dp(10).toFloat()
        }
        setOnClickListener { onClick() }
        layoutParams = LinearLayout.LayoutParams(MATCH_PARENT, dp(48)).apply { topMargin = dp(8) }
    }

    private fun input(hint: String, value: String, secret: Boolean) = EditText(this).apply {
        this.hint = hint
        setText(value)
        setTextColor(fg)
        setHintTextColor(muted)
        textSize = 14f
        inputType = if (secret) InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD
        else InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_URI
        isSingleLine = true
    }

    private fun buildUi(): View {
        idView = label("", 34f, fg, bold = true).apply { setTextIsSelectable(true); typeface = Typeface.MONOSPACE }
        passwordView = label("", 26f, accent, bold = true).apply { setTextIsSelectable(true); typeface = Typeface.MONOSPACE }
        statusView = label(RemoteService.detail, 14f)
        controlView = label("", 13f)
        backgroundView = label("", 13f)
        relayInput = input("wss://relay.example.com/ws", prefs.relayUrl, secret = false)
        relayKeyInput = input(getString(R.string.relay_key_hint), prefs.relayKey, secret = true)
        trustedBox = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }

        startButton = button(getString(R.string.start), primary = true) {
            if (RemoteService.running) {
                RemoteService.stop(this)
            } else {
                saveRelay()
                if (prefs.relayUrl.isBlank()) {
                    Toast.makeText(this, R.string.need_relay, Toast.LENGTH_LONG).show()
                } else {
                    RemoteService.start(this)
                }
            }
            statusView.postDelayed({ refresh() }, 400)
        }
        endButton = button(getString(R.string.end_session)) { RemoteService.endSession(this) }.apply { visibility = View.GONE }

        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(18), dp(22), dp(18), dp(28))
            addView(label(getString(R.string.app_name), 22f, fg, bold = true))
            addView(label(getString(R.string.tagline), 13f))
            addView(card(
                label(getString(R.string.your_id)), idView,
                label(getString(R.string.password)).apply { setPadding(0, dp(10), 0, 0) }, passwordView,
                button(getString(R.string.new_password)) { prefs.rotatePassword(); refresh() },
            ))
            addView(card(label(getString(R.string.status)), statusView, startButton, endButton))
            addView(card(
                label(getString(R.string.control)), controlView,
                button(getString(R.string.open_accessibility)) {
                    startActivity(Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS))
                },
            ))
            addView(card(
                label(getString(R.string.background)), backgroundView,
                button(getString(R.string.allow_background)) {
                    // Without this, Doze cuts the relay connection once the screen is off, so a
                    // phone left on a desk drops offline (seen on a TECNO CM5 overnight).
                    startActivity(Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:$packageName")))
                },
            ))
            addView(card(
                label(getString(R.string.relay)), relayInput, relayKeyInput,
                button(getString(R.string.save)) { saveRelay(); Toast.makeText(this@MainActivity, R.string.saved, Toast.LENGTH_SHORT).show() },
            ))
            addView(card(label(getString(R.string.paired)), trustedBox))
            addView(label(getString(R.string.warning), 12f, warn).apply { setPadding(0, dp(14), 0, 0) })
        }
        return ScrollView(this).apply {
            setBackgroundColor(bg)
            addView(root)
        }
    }

    private fun saveRelay() {
        prefs.relayUrl = relayInput.text.toString()
        prefs.relayKey = relayKeyInput.text.toString()
    }

    private fun renderTrusted() {
        trustedBox.removeAllViews()
        val list = prefs.trusted()
        if (list.isEmpty()) {
            trustedBox.addView(label(getString(R.string.none_paired), 13f))
            return
        }
        for (t in list.sortedByDescending { it.createdAt }) {
            val row = LinearLayout(this).apply {
                orientation = LinearLayout.HORIZONTAL
                gravity = Gravity.CENTER_VERTICAL
                setPadding(0, dp(6), 0, dp(6))
            }
            row.addView(label("${t.name}  ·  ${t.kid.take(8)}", 14f, fg).apply {
                layoutParams = LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f)
            })
            row.addView(Button(this).apply {
                text = getString(R.string.remove)
                isAllCaps = false
                setOnClickListener { prefs.removeTrusted(t.kid); renderTrusted() }
            })
            trustedBox.addView(row)
        }
    }
}
