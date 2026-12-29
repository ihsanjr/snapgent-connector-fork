// SPDX-License-Identifier: GPL-3.0-or-later
package dev.snapgent.remote

import android.Manifest
import android.app.Activity
import android.app.AlertDialog
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.graphics.Color
import android.graphics.Typeface
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.provider.Settings
import android.text.TextUtils
import android.view.Gravity
import android.view.View
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import android.view.ViewGroup.LayoutParams.WRAP_CONTENT
import android.view.WindowInsets
import android.view.WindowInsetsController
import android.widget.Button
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import android.widget.Toast
import android.window.OnBackInvokedCallback
import android.window.OnBackInvokedDispatcher
import com.google.zxing.BarcodeFormat
import com.google.zxing.qrcode.QRCodeWriter
import org.json.JSONObject

/**
 * Sub-In Remote cockpit: sticky status top bar, slide-out sidebar drawer,
 * 4 thumb-friendly bottom navigation tabs (Console, Activity, Phone, Settings),
 * and live 3-theme switching (Forest Ink, OLED Black, Warm Cream).
 */
class MainActivity : Activity(), RemoteService.Observer {

    private enum class Tab(val id: String) {
        CONSOLE("console"),
        ACTIVITY("activity"),
        PHONE("phone"),
        SETTINGS("settings");

        companion object {
            fun fromId(raw: String?, defaultTab: Tab): Tab =
                entries.firstOrNull { it.id == raw?.trim()?.lowercase() } ?: defaultTab
        }
    }

    private lateinit var prefs: Prefs
    private lateinit var palette: ThemePalette
    private lateinit var ui: UiKit

    // Persistent logical state preserved across theme rebuilds.
    private var activeTab: Tab = Tab.PHONE
    private var console: ConsoleClient? = null
    private var lastSnapshot: ConsoleProtocol.Snapshot? = null
    private var consoleConnected: Boolean = false
    private var consoleDetail: String = "Not connected to a PC bridge."
    private var lastRelayState: RelayClient.State = RelayClient.State.OFFLINE
    private var lastRelayDetail: String = "Stopped"
    private var passwordRevealed: Boolean = false
    private var emergencyArmed: Boolean = false
    private var emergencyDisarmTask: Runnable? = null
    private var drawerOpen: Boolean = false
    private var backCallback: Any? = null

    private var consoleProviderIds: List<String> = DEFAULT_PROVIDERS
    private var consoleProfileIds: List<String> = listOf("")
    private var consoleTargetIds: List<String> = listOf("auto")
    private var selectedProviderId: String = "claude"
    private var selectedProfileId: String = ""
    private var selectedTargetId: String = "auto"
    private var draftPromptText: String = ""
    private val sddApprovingStageByTask = mutableMapOf<String, String>()

    private val uiHandler = Handler(Looper.getMainLooper())
    private var qrTick: Runnable? = null
    private var qrDialog: AlertDialog? = null

    // View references rebuilt on create / theme switch.
    private lateinit var topTitleView: TextView
    private lateinit var bridgeDotView: View
    private lateinit var relayDotView: View
    private lateinit var urgentBanner: LinearLayout
    private lateinit var pageViews: Map<Tab, View>
    private lateinit var navIconViews: Map<Tab, ImageView>
    private lateinit var navLabelViews: Map<Tab, TextView>
    private lateinit var navPillViews: Map<Tab, View>
    private lateinit var navBadgeViews: Map<Tab, TextView>
    private lateinit var drawerScrim: View
    private lateinit var drawerPanel: LinearLayout
    private lateinit var drawerBridgeSummary: TextView
    private lateinit var drawerRelaySummary: TextView
    private lateinit var drawerNavRows: Map<Tab, LinearLayout>

    // Console tab views
    private lateinit var consoleEmptyCard: LinearLayout
    private lateinit var consoleWorkBox: LinearLayout
    private lateinit var approvalsCard: LinearLayout
    private lateinit var approvalsHeader: TextView
    private lateinit var approvalsListBox: LinearLayout
    private lateinit var providerValueView: TextView
    private lateinit var profileValueView: TextView
    private lateinit var targetValueView: TextView
    private lateinit var dispatchPromptInput: EditText
    private lateinit var autoJbStatusView: TextView
    private lateinit var autoJbToggleButton: Button
    private lateinit var sendTaskButton: Button
    private lateinit var safetyCard: LinearLayout
    private lateinit var emergencyButton: Button
    private lateinit var clearEmergencyButton: Button
    private lateinit var stopTasksButton: Button

    // Activity tab views
    private lateinit var activityStatusView: TextView
    private lateinit var routingPillView: TextView
    private lateinit var consoleProfilesBox: LinearLayout
    private lateinit var consoleCooldownsBox: LinearLayout
    private lateinit var consoleTasksBox: LinearLayout

    // Phone tab views
    private lateinit var statusDotView: View
    private lateinit var statusView: TextView
    private lateinit var startButton: Button
    private lateinit var endButton: Button
    private lateinit var readinessBox: LinearLayout
    private lateinit var idView: TextView
    private lateinit var passwordView: TextView
    private lateinit var revealPasswordButton: Button
    private lateinit var trustedBox: LinearLayout

    // Settings tab views
    private lateinit var bridgeUrlInput: EditText
    private lateinit var bridgeTokenInput: EditText
    private lateinit var consoleSettingsStatusView: TextView
    private lateinit var relayInput: EditText
    private lateinit var relayKeyInput: EditText

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        prefs = Prefs(this)
        palette = SubInThemes.byId(prefs.themeMode)
        ui = UiKit(this, palette)
        val defaultTab = if (prefs.bridgeUrl.isNotBlank()) Tab.CONSOLE else Tab.PHONE
        activeTab = Tab.fromId(prefs.lastTab, defaultTab)
        lastRelayState = RemoteService.state
        lastRelayDetail = RemoteService.detail
        rebuildUi()
        if (Build.VERSION.SDK_INT >= 33 &&
            checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        ) {
            requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), 1)
        }
        handlePairingIntent(intent)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        handlePairingIntent(intent)
    }

    override fun onResume() {
        super.onResume()
        RemoteService.observe(this)
        refreshAll()
        if (prefs.bridgeUrl.isNotBlank() && console?.isConnected != true && console?.connecting != true) {
            val client = console ?: ConsoleClient(consoleListener()).also { console = it }
            client.connect(prefs.bridgeUrl, prefs.bridgeToken)
        }
    }

    override fun onPause() {
        RemoteService.unobserve(this)
        super.onPause()
    }

    override fun onDestroy() {
        unregisterBackCallback()
        disarmEmergency()
        stopQrTimer()
        qrDialog?.dismiss()
        qrDialog = null
        console?.disconnect()
        console = null
        super.onDestroy()
    }

    @Suppress("DEPRECATION")
    override fun onBackPressed() {
        if (drawerOpen) {
            closeDrawer()
            return
        }
        super.onBackPressed()
    }

    private fun registerBackCallback() {
        if (Build.VERSION.SDK_INT >= 33 && backCallback == null) {
            val cb = OnBackInvokedCallback { closeDrawer() }
            onBackInvokedDispatcher.registerOnBackInvokedCallback(
                OnBackInvokedDispatcher.PRIORITY_DEFAULT,
                cb,
            )
            backCallback = cb
        }
    }

    private fun unregisterBackCallback() {
        if (Build.VERSION.SDK_INT >= 33 && backCallback != null) {
            try {
                onBackInvokedDispatcher.unregisterOnBackInvokedCallback(backCallback as OnBackInvokedCallback)
            } catch (_: Exception) {
            }
            backCallback = null
        }
    }

    private fun dialogTheme(): Int =
        if (palette.isLight) android.R.style.Theme_DeviceDefault_Light_Dialog_Alert
        else android.R.style.Theme_DeviceDefault_Dialog_Alert

    @Suppress("DEPRECATION")
    private fun applySystemBars() {
        window.statusBarColor = palette.surface
        window.navigationBarColor = palette.surface
        val ic = window.decorView.windowInsetsController ?: return
        val flags = WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS or
            WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS
        ic.setSystemBarsAppearance(if (palette.isLight) flags else 0, flags)
    }

    private fun applyTheme(themeId: String) {
        val next = SubInThemes.byId(themeId)
        if (next.id == palette.id) return
        if (::dispatchPromptInput.isInitialized) {
            draftPromptText = dispatchPromptInput.text.toString()
        }
        if (::bridgeUrlInput.isInitialized) prefs.bridgeUrl = bridgeUrlInput.text.toString()
        if (::bridgeTokenInput.isInitialized) prefs.bridgeToken = bridgeTokenInput.text.toString()
        if (::relayInput.isInitialized) prefs.relayUrl = relayInput.text.toString()
        if (::relayKeyInput.isInitialized) prefs.relayKey = relayKeyInput.text.toString()
        prefs.themeMode = next.id
        palette = next
        ui = UiKit(this, palette)
        drawerOpen = false
        unregisterBackCallback()
        rebuildUi()
        refreshAll()
    }

    private fun tabLabel(tab: Tab): String = when (tab) {
        Tab.CONSOLE -> getString(R.string.nav_console)
        Tab.ACTIVITY -> getString(R.string.nav_activity)
        Tab.PHONE -> getString(R.string.nav_phone)
        Tab.SETTINGS -> getString(R.string.nav_settings)
    }

    private fun tabIcon(tab: Tab): Int = when (tab) {
        Tab.CONSOLE -> R.drawable.ic_nav_console
        Tab.ACTIVITY -> R.drawable.ic_nav_tasks
        Tab.PHONE -> R.drawable.ic_nav_phone
        Tab.SETTINGS -> R.drawable.ic_nav_settings
    }

    private fun themeLabel(id: String): String = when (SubInThemes.byId(id).id) {
        "oled" -> getString(R.string.theme_oled)
        "cream" -> getString(R.string.theme_cream)
        else -> getString(R.string.theme_forest)
    }

    // ── Root Shell (Top Bar + Urgent Strip + 4 Pages + Bottom Nav + Drawer) ─
    private fun rebuildUi() {
        val rootFrame = FrameLayout(this).apply {
            setBackgroundColor(palette.bg)
        }

        val shell = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            layoutParams = FrameLayout.LayoutParams(MATCH_PARENT, MATCH_PARENT)
        }

        val topBar = buildTopBar()
        shell.addView(topBar)
        urgentBanner = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(ui.dp(14), ui.dp(8), ui.dp(14), ui.dp(8))
            visibility = View.GONE
            layoutParams = LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT)
        }
        shell.addView(urgentBanner)

        val pagesFrame = FrameLayout(this).apply {
            layoutParams = LinearLayout.LayoutParams(MATCH_PARENT, 0, 1f)
        }
        val pConsole = wrapScroll(buildConsolePage())
        val pActivity = wrapScroll(buildActivityPage())
        val pPhone = wrapScroll(buildPhonePage())
        val pSettings = wrapScroll(buildSettingsPage())
        pageViews = mapOf(
            Tab.CONSOLE to pConsole,
            Tab.ACTIVITY to pActivity,
            Tab.PHONE to pPhone,
            Tab.SETTINGS to pSettings,
        )
        pageViews.values.forEach { pagesFrame.addView(it) }
        shell.addView(pagesFrame)

        val bottomNav = buildBottomNav()
        shell.addView(bottomNav)
        rootFrame.addView(shell)

        // Slide-out left sidebar drawer overlay
        drawerScrim = View(this).apply {
            setBackgroundColor(0x99000000.toInt())
            alpha = 0f
            visibility = View.GONE
            isClickable = true
            setOnClickListener { closeDrawer() }
            layoutParams = FrameLayout.LayoutParams(MATCH_PARENT, MATCH_PARENT)
        }
        rootFrame.addView(drawerScrim)

        drawerPanel = buildDrawer()
        drawerPanel.visibility = View.GONE
        drawerPanel.translationX = -ui.dp(DRAWER_WIDTH_DP).toFloat()
        rootFrame.addView(drawerPanel)

        setContentView(rootFrame)
        applySystemBars()
        // targetSdk 36 enforces edge-to-edge: pad top bar, bottom nav, and drawer for system bars.
        rootFrame.setOnApplyWindowInsetsListener { _, insets ->
            val sys = insets.getInsets(WindowInsets.Type.systemBars() or WindowInsets.Type.displayCutout())
            topBar.setPadding(0, sys.top, 0, 0)
            bottomNav.setPadding(0, 0, 0, sys.bottom)
            drawerPanel.setPadding(
                ui.dp(16),
                ui.dp(16) + sys.top,
                ui.dp(16),
                ui.dp(16) + sys.bottom,
            )
            insets
        }
        rootFrame.requestApplyInsets()
        selectTab(activeTab)
    }

    private fun wrapScroll(content: View): ScrollView = ScrollView(this).apply {
        setBackgroundColor(palette.bg)
        isVerticalScrollBarEnabled = false
        clipToPadding = false
        addView(content)
        layoutParams = FrameLayout.LayoutParams(MATCH_PARENT, MATCH_PARENT)
    }

    private fun pageContainer(): LinearLayout = LinearLayout(this).apply {
        orientation = LinearLayout.VERTICAL
        setPadding(ui.dp(16), ui.dp(8), ui.dp(16), ui.dp(24))
        layoutParams = LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT)
    }

    private fun buildTopBar(): LinearLayout {
        topTitleView = ui.label(tabLabel(activeTab), 17f, palette.text, bold = true).apply {
            maxLines = 1
            ellipsize = TextUtils.TruncateAt.END
            layoutParams = LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f).apply {
                leftMargin = ui.dp(4)
                rightMargin = ui.dp(8)
            }
        }
        bridgeDotView = ui.dot(palette.muted, 8)
        relayDotView = ui.dot(palette.muted, 8)

        fun statusChip(labelText: String, dotView: View, onClick: () -> Unit): LinearLayout =
            LinearLayout(this@MainActivity).apply {
                orientation = LinearLayout.HORIZONTAL
                gravity = Gravity.CENTER_VERTICAL
                setPadding(ui.dp(9), ui.dp(6), ui.dp(9), ui.dp(6))
                background = ui.ripple(palette.surface2, 999f, palette.line, 1f)
                isClickable = true
                isFocusable = true
                setOnClickListener { onClick() }
                addView(dotView)
                addView(ui.label(labelText, 11f, palette.text2, bold = true).apply {
                    setPadding(ui.dp(6), 0, 0, 0)
                })
                layoutParams = LinearLayout.LayoutParams(WRAP_CONTENT, WRAP_CONTENT).apply {
                    rightMargin = ui.dp(6)
                }
            }

        return LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setBackgroundColor(palette.surface)
            setPadding(ui.dp(4), ui.dp(4), ui.dp(4), ui.dp(4))
            layoutParams = LinearLayout.LayoutParams(MATCH_PARENT, ui.dp(56))
            addView(ui.iconButton(R.drawable.ic_menu, "Open menu") { openDrawer() })
            addView(topTitleView)
            addView(statusChip("PC", bridgeDotView) { selectTab(Tab.SETTINGS) })
            addView(statusChip("HP", relayDotView) { selectTab(Tab.PHONE) })
            addView(ui.iconButton(R.drawable.ic_theme, "Switch theme") {
                applyTheme(SubInThemes.nextId(palette.id))
            })
        }.let { bar ->
            LinearLayout(this).apply {
                orientation = LinearLayout.VERTICAL
                setBackgroundColor(palette.surface)
                addView(bar)
                addView(View(this@MainActivity).apply {
                    setBackgroundColor(palette.line)
                    layoutParams = LinearLayout.LayoutParams(MATCH_PARENT, ui.dp(1))
                })
            }
        }
    }

    private fun buildBottomNav(): LinearLayout {
        val icons = LinkedHashMap<Tab, ImageView>()
        val labels = LinkedHashMap<Tab, TextView>()
        val pills = LinkedHashMap<Tab, View>()
        val badges = LinkedHashMap<Tab, TextView>()

        val row = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setBackgroundColor(palette.surface)
            setPadding(ui.dp(6), ui.dp(6), ui.dp(6), ui.dp(8))
            layoutParams = LinearLayout.LayoutParams(MATCH_PARENT, ui.dp(66))
        }

        for (tab in Tab.entries) {
            val iconHolder = FrameLayout(this).apply {
                layoutParams = LinearLayout.LayoutParams(ui.dp(52), ui.dp(30))
            }
            val pillBg = View(this).apply {
                background = ui.rounded(palette.okSoft, 999f)
                visibility = View.INVISIBLE
                layoutParams = FrameLayout.LayoutParams(MATCH_PARENT, MATCH_PARENT)
            }
            val icon = ImageView(this).apply {
                setImageResource(tabIcon(tab))
                scaleType = ImageView.ScaleType.CENTER_INSIDE
                layoutParams = FrameLayout.LayoutParams(ui.dp(22), ui.dp(22), Gravity.CENTER)
            }
            val badge = TextView(this).apply {
                textSize = 9.5f
                typeface = Typeface.DEFAULT_BOLD
                setTextColor(palette.warnInk)
                gravity = Gravity.CENTER
                minWidth = ui.dp(16)
                setPadding(ui.dp(4), ui.dp(1), ui.dp(4), ui.dp(1))
                background = ui.rounded(palette.warn, 999f)
                visibility = View.GONE
                layoutParams = FrameLayout.LayoutParams(WRAP_CONTENT, ui.dp(16), Gravity.TOP or Gravity.END).apply {
                    topMargin = ui.dp(1)
                    rightMargin = ui.dp(4)
                }
            }
            iconHolder.addView(pillBg)
            iconHolder.addView(icon)
            iconHolder.addView(badge)

            val txt = ui.label(tabLabel(tab), 11f, palette.muted, bold = true).apply {
                gravity = Gravity.CENTER
                maxLines = 1
                ellipsize = TextUtils.TruncateAt.END
                setPadding(0, ui.dp(3), 0, 0)
            }

            val item = LinearLayout(this).apply {
                orientation = LinearLayout.VERTICAL
                gravity = Gravity.CENTER
                background = ui.ripple(Color.TRANSPARENT, 12f)
                isClickable = true
                isFocusable = true
                setOnClickListener { selectTab(tab) }
                addView(iconHolder)
                addView(txt)
                layoutParams = LinearLayout.LayoutParams(0, MATCH_PARENT, 1f)
            }
            row.addView(item)
            icons[tab] = icon
            labels[tab] = txt
            pills[tab] = pillBg
            badges[tab] = badge
        }

        navIconViews = icons
        navLabelViews = labels
        navPillViews = pills
        navBadgeViews = badges

        return LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(palette.surface)
            addView(View(this@MainActivity).apply {
                setBackgroundColor(palette.line)
                layoutParams = LinearLayout.LayoutParams(MATCH_PARENT, ui.dp(1))
            })
            addView(row)
        }
    }

    private fun buildDrawer(): LinearLayout {
        val rows = LinkedHashMap<Tab, LinearLayout>()
        drawerBridgeSummary = ui.label("", 12f, palette.text2)
        drawerRelaySummary = ui.label("", 12f, palette.text2)

        val panel = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(palette.surface)
            setPadding(ui.dp(16), ui.dp(22), ui.dp(16), ui.dp(20))
            isClickable = true
            elevation = ui.dp(16).toFloat()
            layoutParams = FrameLayout.LayoutParams(ui.dp(DRAWER_WIDTH_DP), MATCH_PARENT, Gravity.START)

            // Brand header
            addView(LinearLayout(this@MainActivity).apply {
                orientation = LinearLayout.HORIZONTAL
                gravity = Gravity.CENTER_VERTICAL
                addView(ImageView(this@MainActivity).apply {
                    setImageResource(R.drawable.ic_launcher_foreground)
                    background = ui.rounded(0xFF07120E.toInt(), 12f, palette.line, 1f)
                    layoutParams = LinearLayout.LayoutParams(ui.dp(42), ui.dp(42))
                })
                addView(LinearLayout(this@MainActivity).apply {
                    orientation = LinearLayout.VERTICAL
                    setPadding(ui.dp(12), 0, 0, 0)
                    addView(ui.label(getString(R.string.app_name), 16f, palette.text, bold = true))
                    addView(ui.label("ID ${RemoteService.formatId(prefs.deviceId)}", 12f, palette.accent, mono = true))
                })
            })
            addView(ui.divider(14))

            // Live status summary
            addView(drawerBridgeSummary)
            addView(drawerRelaySummary.apply { setPadding(0, ui.dp(4), 0, 0) })
            addView(ui.divider(14))

            // Nav links
            addView(ui.fieldLabel("Navigation", 0))
            for (tab in Tab.entries) {
                val navRow = LinearLayout(this@MainActivity).apply {
                    orientation = LinearLayout.HORIZONTAL
                    gravity = Gravity.CENTER_VERTICAL
                    setPadding(ui.dp(12), ui.dp(11), ui.dp(12), ui.dp(11))
                    isClickable = true
                    isFocusable = true
                    setOnClickListener {
                        closeDrawer()
                        selectTab(tab)
                    }
                    addView(ImageView(this@MainActivity).apply {
                        setImageResource(tabIcon(tab))
                        setColorFilter(if (tab == activeTab) palette.accent else palette.text2)
                        layoutParams = LinearLayout.LayoutParams(ui.dp(20), ui.dp(20))
                    })
                    addView(ui.label(tabLabel(tab), 14f, palette.text, bold = tab == activeTab).apply {
                        setPadding(ui.dp(12), 0, 0, 0)
                    })
                    layoutParams = LinearLayout.LayoutParams(MATCH_PARENT, ui.dp(46)).apply {
                        topMargin = ui.dp(2)
                    }
                }
                rows[tab] = navRow
                addView(navRow)
            }
            drawerNavRows = rows

            addView(ui.divider(14))
            addView(ui.fieldLabel("Quick actions", 0))
            addView(ui.secondaryButton(getString(R.string.paste_pairing), heightDp = 44, topMarginDp = 4) {
                closeDrawer()
                showPastePairingDialog()
            })
            addView(ui.secondaryButton("One-time phone QR", heightDp = 44, topMarginDp = 6) {
                closeDrawer()
                showPairQr()
            })
            addView(ui.secondaryButton(getString(R.string.reconnect), heightDp = 44, topMarginDp = 6) {
                closeDrawer()
                if (prefs.bridgeUrl.isBlank()) {
                    selectTab(Tab.SETTINGS)
                } else {
                    val client = console ?: ConsoleClient(consoleListener()).also { console = it }
                    client.connect(prefs.bridgeUrl, prefs.bridgeToken)
                    selectTab(Tab.CONSOLE)
                }
            })

            addView(View(this@MainActivity).apply {
                layoutParams = LinearLayout.LayoutParams(MATCH_PARENT, 0, 1f)
            })
            addView(ui.fieldLabel(getString(R.string.appearance), 4))
            addView(buildThemeSelector())
        }
        return panel
    }

    private fun buildThemeSelector(): LinearLayout = LinearLayout(this).apply {
        orientation = LinearLayout.HORIZONTAL
        setPadding(ui.dp(3), ui.dp(3), ui.dp(3), ui.dp(3))
        background = ui.rounded(palette.surface2, 12f, palette.line, 1f)
        layoutParams = LinearLayout.LayoutParams(MATCH_PARENT, ui.dp(44)).apply { topMargin = ui.dp(2) }
        for (t in SubInThemes.ALL) {
            val active = t.id == palette.id
            val shortName = when (t.id) {
                "oled" -> "OLED"
                "cream" -> "Cream"
                else -> "Forest"
            }
            addView(TextView(this@MainActivity).apply {
                text = shortName
                textSize = 12f
                typeface = if (active) Typeface.DEFAULT_BOLD else Typeface.DEFAULT
                gravity = Gravity.CENTER
                setTextColor(if (active) palette.accentInk else palette.text2)
                background = ui.ripple(if (active) palette.accent else Color.TRANSPARENT, 9f)
                isClickable = true
                isFocusable = true
                setOnClickListener { applyTheme(t.id) }
                layoutParams = LinearLayout.LayoutParams(0, MATCH_PARENT, 1f)
            })
        }
    }

    private fun openDrawer() {
        if (drawerOpen) return
        drawerOpen = true
        updateDrawerHighlights()
        drawerScrim.visibility = View.VISIBLE
        drawerPanel.visibility = View.VISIBLE
        drawerScrim.animate().alpha(1f).setDuration(180).start()
        drawerPanel.animate().translationX(0f).setDuration(180).start()
        registerBackCallback()
    }

    private fun closeDrawer() {
        if (!drawerOpen) return
        drawerOpen = false
        unregisterBackCallback()
        drawerScrim.animate().alpha(0f).setDuration(160).withEndAction {
            if (!drawerOpen) drawerScrim.visibility = View.GONE
        }.start()
        drawerPanel.animate().translationX(-ui.dp(DRAWER_WIDTH_DP).toFloat()).setDuration(160).withEndAction {
            if (!drawerOpen) drawerPanel.visibility = View.GONE
        }.start()
    }

    private fun updateDrawerHighlights() {
        if (!::drawerNavRows.isInitialized) return
        for ((tab, row) in drawerNavRows) {
            val selected = tab == activeTab
            row.background = ui.ripple(
                if (selected) palette.okSoft else Color.TRANSPARENT,
                10f,
                if (selected) palette.accent else 0,
                1f,
            )
            val icon = row.getChildAt(0) as? ImageView
            val text = row.getChildAt(1) as? TextView
            icon?.setColorFilter(if (selected) palette.accent else palette.text2)
            text?.setTextColor(if (selected) palette.accent else palette.text)
            text?.typeface = if (selected) Typeface.DEFAULT_BOLD else Typeface.DEFAULT
        }
        drawerBridgeSummary.text = "PC Bridge: " + when {
            lastSnapshot?.emergencyStopped == true -> "EMERGENCY STOP"
            consoleConnected -> "Connected (${lastSnapshot?.profiles?.size ?: 0} profiles)"
            else -> "Offline"
        }
        drawerBridgeSummary.setTextColor(
            when {
                lastSnapshot?.emergencyStopped == true -> palette.bad
                consoleConnected -> palette.ok
                else -> palette.muted
            },
        )
        drawerRelaySummary.text = "Phone Relay: $lastRelayDetail"
        drawerRelaySummary.setTextColor(relayStateColor(lastRelayState))
    }

    private fun selectTab(tab: Tab) {
        activeTab = tab
        prefs.lastTab = tab.id
        topTitleView.text = tabLabel(tab)
        for ((t, view) in pageViews) {
            view.visibility = if (t == tab) View.VISIBLE else View.GONE
        }
        for (t in Tab.entries) {
            val selected = t == tab
            navPillViews[t]?.visibility = if (selected) View.VISIBLE else View.INVISIBLE
            navIconViews[t]?.setColorFilter(if (selected) palette.accent else palette.muted)
            navLabelViews[t]?.setTextColor(if (selected) palette.accent else palette.muted)
        }
        updateUrgentBanner()
        updateDrawerHighlights()
    }

    // ── Tab 0: Console ──────────────────────────────────────────────────────
    private fun buildConsolePage(): LinearLayout {
        val page = pageContainer()

        consoleEmptyCard = ui.calloutCard(
            palette.surface,
            palette.line,
            ui.sectionTitle("Pair with your PC bridge"),
            ui.label(
                "Import a pairing link from 'python snapgent_remote.py bridge-pair --push-adb' or paste it below to control your AIs from this phone.",
                13f,
                palette.text2,
            ).apply { setPadding(0, ui.dp(6), 0, 0) },
            ui.primaryButton(getString(R.string.paste_pairing)) { showPastePairingDialog() },
            ui.secondaryButton("Open bridge settings") { selectTab(Tab.SETTINGS) },
            topMarginDp = 8,
        )
        page.addView(consoleEmptyCard)

        consoleWorkBox = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            layoutParams = LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT)
        }

        // Priority Approvals container (prominent amber when pending, calm row when empty)
        approvalsHeader = ui.sectionTitle(getString(R.string.pending_approvals))
        approvalsListBox = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
        approvalsCard = ui.card(approvalsHeader, approvalsListBox, topMarginDp = 8)
        consoleWorkBox.addView(approvalsCard)

        // Send Task to AI card with custom 48dp modal pickers (replaces broken system Spinners)
        providerValueView = ui.label(selectedProviderId, 14f, palette.text)
        profileValueView = ui.label("Auto (focused profile)", 14f, palette.text)
        targetValueView = ui.label("Auto (smart)", 14f, palette.text)
        dispatchPromptInput = ui.input("Task prompt to send to the selected AI", draftPromptText, multiline = true)
        autoJbStatusView = ui.label("Auto-JB: waiting for bridge snapshot.", 12f, palette.muted).apply {
            setPadding(0, ui.dp(8), 0, 0)
        }
        autoJbToggleButton = ui.compactButton("Auto-JB: ON") {
            val cur = lastSnapshot?.autoJb?.enabled ?: true
            console?.setAutoJb(enabled = !cur)
        }
        sendTaskButton = ui.primaryButton(getString(R.string.send_task), topMarginDp = 10) { sendTaskFromPhone() }

        consoleWorkBox.addView(
            ui.card(
                ui.sectionTitle(getString(R.string.send_task)),
                ui.fieldLabel("AI provider", 10),
                ui.selectorRow(providerValueView) { showProviderPicker() },
                ui.fieldLabel("Chrome profile"),
                ui.selectorRow(profileValueView) { showProfilePicker() },
                ui.fieldLabel("MCP target"),
                ui.selectorRow(targetValueView) { showTargetPicker() },
                ui.fieldLabel("Prompt"),
                dispatchPromptInput,
                ui.compactButton("Spec-first (/sdd)") {
                    val trimmed = dispatchPromptInput.text.toString().trimStart()
                    val next = if (SDD_PREFIX_REGEX.containsMatchIn(trimmed)) {
                        trimmed.replaceFirst(SDD_PREFIX_REGEX, "")
                    } else {
                        "/sdd $trimmed"
                    }
                    dispatchPromptInput.setText(next)
                    dispatchPromptInput.setSelection(dispatchPromptInput.text.length)
                },
                LinearLayout(this).apply {
                    orientation = LinearLayout.HORIZONTAL
                    gravity = Gravity.CENTER_VERTICAL
                    layoutParams = LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply { topMargin = ui.dp(8) }
                    addView(autoJbStatusView.apply {
                        setPadding(0, 0, ui.dp(8), 0)
                        layoutParams = LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f)
                    })
                    addView(autoJbToggleButton)
                },
                sendTaskButton,
                topMarginDp = 12,
            ),
        )

        // Contextual Safety Controls card (2-tap armed emergency stop prevents accidental taps)
        stopTasksButton = ui.secondaryButton("Stop tasks", heightDp = 46, topMarginDp = 0) {
            console?.stopAll()
        }
        emergencyButton = ui.dangerButton("Emergency stop", armed = false, heightDp = 46, topMarginDp = 0) {
            onEmergencyStopTapped()
        }
        clearEmergencyButton = ui.primaryButton("Clear emergency stop", heightDp = 46, topMarginDp = 8) {
            disarmEmergency()
            console?.clearEmergencyStop()
        }.apply { visibility = View.GONE }

        safetyCard = ui.card(
            ui.sectionTitle(getString(R.string.safety_controls)),
            ui.buttonRow(stopTasksButton to 1f, emergencyButton to 1f, topMarginDp = 10),
            clearEmergencyButton,
            topMarginDp = 12,
        )
        consoleWorkBox.addView(safetyCard)

        page.addView(consoleWorkBox)
        return page
    }

    // ── Tab 1: Activity ─────────────────────────────────────────────────────
    private fun buildActivityPage(): LinearLayout {
        val page = pageContainer()

        activityStatusView = ui.label(consoleDetail, 12.5f, palette.muted).apply {
            layoutParams = LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f)
        }
        routingPillView = ui.pill("routing: --", palette.text2, palette.surface2, palette.line)

        page.addView(
            ui.card(
                LinearLayout(this).apply {
                    orientation = LinearLayout.HORIZONTAL
                    gravity = Gravity.CENTER_VERTICAL
                    addView(activityStatusView)
                    addView(ui.compactButton("Refresh") { console?.refresh() })
                },
                LinearLayout(this).apply {
                    orientation = LinearLayout.HORIZONTAL
                    layoutParams = LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply { topMargin = ui.dp(8) }
                    addView(routingPillView)
                },
                topMarginDp = 8,
            ),
        )

        consoleProfilesBox = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
        page.addView(ui.card(ui.sectionTitle("Chrome profiles"), consoleProfilesBox, topMarginDp = 12))

        consoleTasksBox = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
        page.addView(ui.card(ui.sectionTitle("Task chain"), consoleTasksBox, topMarginDp = 12))

        consoleCooldownsBox = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
        page.addView(ui.card(ui.sectionTitle("Worker cooldowns"), consoleCooldownsBox, topMarginDp = 12))

        return page
    }

    // ── Tab 2: Phone ────────────────────────────────────────────────────────
    private fun buildPhonePage(): LinearLayout {
        val page = pageContainer()

        statusDotView = ui.dot(palette.muted, 10)
        statusView = ui.label(lastRelayDetail, 14f, palette.text, bold = true).apply {
            setPadding(ui.dp(10), 0, 0, 0)
            layoutParams = LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f)
        }
        startButton = ui.primaryButton(getString(R.string.start), topMarginDp = 12) {
            if (RemoteService.running) {
                RemoteService.stop(this)
            } else {
                saveRelay()
                if (prefs.relayUrl.isBlank()) {
                    Toast.makeText(this, R.string.need_relay, Toast.LENGTH_LONG).show()
                    selectTab(Tab.SETTINGS)
                } else {
                    RemoteService.start(this)
                }
            }
            statusView.postDelayed({ refreshPhone() }, 400)
        }
        endButton = ui.dangerButton(getString(R.string.end_session), topMarginDp = 8) {
            RemoteService.endSession(this)
        }.apply { visibility = View.GONE }

        page.addView(
            ui.card(
                ui.fieldLabel(getString(R.string.status), 0),
                LinearLayout(this).apply {
                    orientation = LinearLayout.HORIZONTAL
                    gravity = Gravity.CENTER_VERTICAL
                    layoutParams = LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply { topMargin = ui.dp(4) }
                    addView(statusDotView)
                    addView(statusView)
                },
                startButton,
                endButton,
                topMarginDp = 8,
            ),
        )

        readinessBox = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            layoutParams = LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT)
        }
        page.addView(readinessBox)

        idView = ui.label(RemoteService.formatId(prefs.deviceId), 30f, palette.text, bold = true, mono = true).apply {
            setTextIsSelectable(true)
        }
        passwordView = ui.label(maskedPassword(), 22f, palette.accent, bold = true, mono = true).apply {
            setTextIsSelectable(true)
            layoutParams = LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f)
        }
        revealPasswordButton = ui.compactButton(if (passwordRevealed) getString(R.string.hide) else getString(R.string.show)) {
            passwordRevealed = !passwordRevealed
            updatePasswordDisplay()
        }

        page.addView(
            ui.card(
                ui.fieldLabel(getString(R.string.your_id), 0),
                idView,
                ui.fieldLabel(getString(R.string.password), 10),
                LinearLayout(this).apply {
                    orientation = LinearLayout.HORIZONTAL
                    gravity = Gravity.CENTER_VERTICAL
                    addView(passwordView)
                    addView(revealPasswordButton)
                },
                ui.primaryButton("Show one-time pairing QR", topMarginDp = 12) { showPairQr() },
                ui.buttonRow(
                    ui.secondaryButton("Copy ID", heightDp = 44, topMarginDp = 0) {
                        copyText("Sub-In ID", prefs.deviceId)
                    } to 1f,
                    ui.secondaryButton("Copy pw", heightDp = 44, topMarginDp = 0) {
                        copyText("Sub-In password", prefs.password)
                    } to 1f,
                    ui.secondaryButton("New pw", heightDp = 44, topMarginDp = 0) {
                        prefs.rotatePassword()
                        updatePasswordDisplay()
                        Toast.makeText(this, "Password rotated", Toast.LENGTH_SHORT).show()
                    } to 1f,
                    topMarginDp = 8,
                ),
                topMarginDp = 12,
            ),
        )

        trustedBox = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
        page.addView(ui.card(ui.sectionTitle(getString(R.string.paired)), trustedBox, topMarginDp = 12))

        return page
    }

    // ── Tab 3: Settings ─────────────────────────────────────────────────────
    private fun buildSettingsPage(): LinearLayout {
        val page = pageContainer()

        page.addView(
            ui.card(
                ui.sectionTitle(getString(R.string.appearance)),
                ui.label("Current: ${themeLabel(palette.id)}", 12.5f, palette.muted).apply {
                    setPadding(0, ui.dp(2), 0, ui.dp(6))
                },
                buildThemeSelector(),
                topMarginDp = 8,
            ),
        )

        bridgeUrlInput = ui.input("ws://127.0.0.1:17613", prefs.bridgeUrl, secret = false)
        bridgeTokenInput = ui.input("Bridge approver token", prefs.bridgeToken, secret = true)
        consoleSettingsStatusView = ui.label(consoleDetail, 12.5f, if (consoleConnected) palette.ok else palette.muted).apply {
            setPadding(0, ui.dp(6), 0, 0)
        }
        page.addView(
            ui.card(
                ui.sectionTitle(getString(R.string.bridge_connection)),
                ui.fieldLabel("Bridge WebSocket URL", 8),
                bridgeUrlInput,
                ui.fieldLabel("Access token"),
                bridgeTokenInput,
                consoleSettingsStatusView,
                ui.primaryButton("Connect to bridge", topMarginDp = 10) { connectConsole() },
                ui.buttonRow(
                    ui.secondaryButton("Paste code", heightDp = 44, topMarginDp = 0) {
                        showPastePairingDialog()
                    } to 1f,
                    ui.secondaryButton("Disconnect", heightDp = 44, topMarginDp = 0) {
                        console?.disconnect()
                    } to 1f,
                    topMarginDp = 8,
                ),
                topMarginDp = 12,
            ),
        )

        relayInput = ui.input("wss://relay.example.com/ws", prefs.relayUrl, secret = false)
        relayKeyInput = ui.input(getString(R.string.relay_key_hint), prefs.relayKey, secret = true)
        page.addView(
            ui.card(
                ui.sectionTitle(getString(R.string.relay)),
                ui.fieldLabel("Relay URL", 8),
                relayInput,
                ui.fieldLabel("Relay key"),
                relayKeyInput,
                ui.primaryButton(getString(R.string.save), topMarginDp = 10) {
                    saveRelay()
                    Toast.makeText(this@MainActivity, R.string.saved, Toast.LENGTH_SHORT).show()
                },
                topMarginDp = 12,
            ),
        )

        page.addView(
            ui.calloutCard(
                palette.warnSoft,
                palette.warn,
                ui.label(getString(R.string.warning), 12f, palette.warn),
                topMarginDp = 12,
            ),
        )

        return page
    }

    // ── Console listener & rendering ────────────────────────────────────────
    private fun consoleListener() = object : ConsoleClient.Listener {
        override fun onConsoleState(snapshot: ConsoleProtocol.Snapshot) {
            runOnUiThread {
                lastSnapshot = snapshot
                consoleConnected = true
                renderConsole(snapshot)
                updateTopBarDots()
                updateUrgentBanner()
                updateBadges()
                updateDrawerHighlights()
            }
        }

        override fun onActionResult(action: String, ok: Boolean, detail: String) {
            runOnUiThread {
                consoleDetail = (if (ok) "" else "Failed: ") + detail
                Toast.makeText(this@MainActivity, consoleDetail, Toast.LENGTH_SHORT).show()
                if (::activityStatusView.isInitialized) {
                    activityStatusView.text = consoleDetail
                    activityStatusView.setTextColor(if (ok) palette.ok else palette.warn)
                }
                if (::consoleSettingsStatusView.isInitialized) {
                    consoleSettingsStatusView.text = consoleDetail
                    consoleSettingsStatusView.setTextColor(if (ok) palette.ok else palette.warn)
                }
                console?.refresh()
            }
        }

        override fun onConnection(connected: Boolean, detail: String) {
            runOnUiThread {
                consoleConnected = connected
                consoleDetail = detail
                if (::activityStatusView.isInitialized) {
                    activityStatusView.text = detail
                    activityStatusView.setTextColor(if (connected) palette.ok else palette.muted)
                }
                if (::consoleSettingsStatusView.isInitialized) {
                    consoleSettingsStatusView.text = detail
                    consoleSettingsStatusView.setTextColor(if (connected) palette.ok else palette.muted)
                }
                updateTopBarDots()
                updateDrawerHighlights()
            }
        }
    }

    private fun refreshAll() {
        refreshPhone()
        updateTopBarDots()
        val hasBridge = prefs.bridgeUrl.isNotBlank() || consoleConnected || lastSnapshot != null
        consoleEmptyCard.visibility = if (hasBridge) View.GONE else View.VISIBLE
        consoleWorkBox.visibility = if (hasBridge) View.VISIBLE else View.GONE
        val snap = lastSnapshot
        if (snap != null) {
            renderConsole(snap)
        } else {
            renderEmptyApprovals()
            updateSelectorLabels()
            renderAutoJb(null)
            activityStatusView.text = consoleDetail
            activityStatusView.setTextColor(if (consoleConnected) palette.ok else palette.muted)
        }
        updateUrgentBanner()
        updateBadges()
        updateDrawerHighlights()
    }

    private fun renderEmptyApprovals() {
        approvalsCard.background = ui.rounded(palette.surface, 16f, palette.line, 1f)
        approvalsHeader.text = getString(R.string.pending_approvals)
        approvalsHeader.setTextColor(palette.text)
        approvalsListBox.removeAllViews()
        approvalsListBox.addView(
            ui.label(
                if (consoleConnected) "All clear · nothing waiting for approval."
                else "Connect to the PC bridge to review approvals.",
                13f,
                palette.muted,
            ).apply { setPadding(0, ui.dp(4), 0, 0) },
        )
    }

    private fun renderConsole(snapshot: ConsoleProtocol.Snapshot) {
        val hasBridge = prefs.bridgeUrl.isNotBlank() || consoleConnected
        consoleEmptyCard.visibility = if (hasBridge) View.GONE else View.VISIBLE
        consoleWorkBox.visibility = if (hasBridge) View.VISIBLE else View.GONE

        // Approvals callout at top of Console tab
        approvalsListBox.removeAllViews()
        if (!snapshot.canApprove) {
            approvalsCard.background = ui.rounded(palette.surface, 16f, palette.line, 1f)
            approvalsHeader.text = getString(R.string.pending_approvals)
            approvalsHeader.setTextColor(palette.text)
            approvalsListBox.addView(
                ui.label("Read-only token: approving actions needs the approver token.", 13f, palette.muted)
                    .apply { setPadding(0, ui.dp(4), 0, 0) },
            )
        } else if (snapshot.approvals.isEmpty()) {
            approvalsCard.background = ui.rounded(palette.surface, 16f, palette.line, 1f)
            approvalsHeader.text = getString(R.string.pending_approvals)
            approvalsHeader.setTextColor(palette.text)
            approvalsListBox.addView(
                ui.label("All clear · no pending approvals.", 13f, palette.ok)
                    .apply { setPadding(0, ui.dp(4), 0, 0) },
            )
        } else {
            approvalsCard.background = ui.rounded(palette.warnSoft, 16f, palette.warn, 1.5f)
            approvalsHeader.text = "${getString(R.string.pending_approvals)} (${snapshot.approvals.size})"
            approvalsHeader.setTextColor(palette.warn)
            snapshot.approvals.forEachIndexed { idx, a ->
                if (idx > 0) approvalsListBox.addView(ui.divider(10))
                approvalsListBox.addView(
                    LinearLayout(this).apply {
                        orientation = LinearLayout.HORIZONTAL
                        gravity = Gravity.CENTER_VERTICAL
                        layoutParams = LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply { topMargin = ui.dp(6) }
                        addView(ui.label("${a.tool} · ${a.server}", 14f, palette.text, bold = true).apply {
                            layoutParams = LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f)
                        })
                        addView(ui.pill("${a.remainingSeconds}s", palette.warnInk, palette.warn))
                    },
                )
                if (a.argumentsPreview.isNotBlank()) {
                    approvalsListBox.addView(
                        ui.label(a.argumentsPreview, 12f, palette.text2, mono = true).apply {
                            setPadding(ui.dp(10), ui.dp(8), ui.dp(10), ui.dp(8))
                            background = ui.rounded(palette.surface, 10f, palette.line, 1f)
                            layoutParams = LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply { topMargin = ui.dp(6) }
                        },
                    )
                }
                approvalsListBox.addView(
                    ui.buttonRow(
                        ui.primaryButton("Approve", heightDp = 46, topMarginDp = 0) {
                            console?.approve(a.approvalId, a.argsHash, true)
                        } to 1f,
                        ui.dangerButton("Deny", heightDp = 46, topMarginDp = 0) {
                            console?.approve(a.approvalId, a.argsHash, false)
                        } to 1f,
                        topMarginDp = 8,
                    ),
                )
            }
        }

        // Sync picker options
        if (snapshot.providers.isNotEmpty()) consoleProviderIds = snapshot.providers
        if (selectedProviderId !in consoleProviderIds) selectedProviderId = consoleProviderIds.firstOrNull() ?: "claude"
        consoleProfileIds = listOf("") + snapshot.profiles.map { it.profileId }
        if (selectedProfileId !in consoleProfileIds) selectedProfileId = ""
        consoleTargetIds = listOf("auto") + snapshot.targets
        if (selectedTargetId !in consoleTargetIds) selectedTargetId = "auto"
        updateSelectorLabels()
        renderAutoJb(snapshot)

        sendTaskButton.isEnabled = snapshot.canApprove
        sendTaskButton.alpha = if (snapshot.canApprove) 1f else 0.5f

        // Safety card contextual state
        if (snapshot.emergencyStopped) {
            safetyCard.background = ui.rounded(palette.badSoft, 16f, palette.bad, 1.5f)
            emergencyButton.visibility = View.GONE
            clearEmergencyButton.visibility = View.VISIBLE
            clearEmergencyButton.isEnabled = snapshot.canApprove
        } else {
            safetyCard.background = ui.rounded(palette.surface, 16f, palette.line, 1f)
            emergencyButton.visibility = View.VISIBLE
            clearEmergencyButton.visibility = View.GONE
            emergencyButton.isEnabled = snapshot.canApprove
            stopTasksButton.isEnabled = snapshot.canApprove
        }

        // Activity tab
        activityStatusView.text = "Bridge ${snapshot.bridgeVersion} · ${snapshot.profiles.size} profile(s) · ${snapshot.tasks.size} task(s)"
        activityStatusView.setTextColor(if (snapshot.emergencyStopped) palette.bad else palette.ok)
        routingPillView.text = "routing: ${snapshot.routing.ifBlank { "default" }}"

        consoleProfilesBox.removeAllViews()
        if (snapshot.profiles.isEmpty()) {
            consoleProfilesBox.addView(
                ui.label("No Chrome profile connected to the bridge yet.", 13f, palette.muted)
                    .apply { setPadding(0, ui.dp(6), 0, 0) },
            )
        } else {
            snapshot.profiles.forEachIndexed { idx, p ->
                if (idx > 0) consoleProfilesBox.addView(ui.divider(8))
                val row = LinearLayout(this).apply {
                    orientation = LinearLayout.HORIZONTAL
                    gravity = Gravity.CENTER_VERTICAL
                    layoutParams = LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply { topMargin = ui.dp(if (idx == 0) 6 else 0) }
                }
                row.addView(
                    LinearLayout(this).apply {
                        orientation = LinearLayout.VERTICAL
                        layoutParams = LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f)
                        addView(ui.label(p.label.ifBlank { p.profileId }, 14f, palette.text, bold = true))
                        addView(ui.label(p.profileId, 11.5f, palette.muted, mono = true))
                    },
                )
                if (p.focused) {
                    row.addView(ui.pill("FOCUSED", palette.ok, palette.okSoft, palette.ok).apply {
                        layoutParams = LinearLayout.LayoutParams(WRAP_CONTENT, WRAP_CONTENT).apply { leftMargin = ui.dp(6) }
                    })
                }
                if (p.canApprove) {
                    row.addView(ui.pill("APPROVER", palette.accent, palette.surface2, palette.line).apply {
                        layoutParams = LinearLayout.LayoutParams(WRAP_CONTENT, WRAP_CONTENT).apply { leftMargin = ui.dp(6) }
                    })
                }
                consoleProfilesBox.addView(row)
            }
        }

        consoleTasksBox.removeAllViews()
        val liveTaskStages = snapshot.tasks.associate { it.taskId to it.sddStage }
        sddApprovingStageByTask.entries.removeAll { (taskId, stage) ->
            liveTaskStages[taskId] != stage
        }
        if (snapshot.tasks.isEmpty()) {
            consoleTasksBox.addView(
                ui.label("No handoff tasks yet.", 13f, palette.muted)
                    .apply { setPadding(0, ui.dp(6), 0, 0) },
            )
        } else {
            snapshot.tasks.forEachIndexed { idx, t ->
                if (idx > 0) consoleTasksBox.addView(ui.divider(8))
                val statusColors = when (t.status) {
                    "running", "dispatching", "pending" -> palette.ok to palette.okSoft
                    "done" -> palette.text2 to palette.surface2
                    "stopped", "failed" -> palette.bad to palette.badSoft
                    else -> palette.warn to palette.warnSoft
                }
                val row = LinearLayout(this).apply {
                    orientation = LinearLayout.HORIZONTAL
                    gravity = Gravity.CENTER_VERTICAL
                    layoutParams = LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply { topMargin = ui.dp(if (idx == 0) 6 else 0) }
                }
                row.addView(
                    LinearLayout(this).apply {
                        orientation = LinearLayout.VERTICAL
                        layoutParams = LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f).apply { rightMargin = ui.dp(8) }
                        addView(ui.label("${t.provider.ifBlank { "?" }} @ ${t.profileId.ifBlank { "?" }}", 13.5f, palette.text, bold = true))
                        val meta = LinearLayout(this@MainActivity).apply {
                            orientation = LinearLayout.HORIZONTAL
                            gravity = Gravity.CENTER_VERTICAL
                            layoutParams = LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply { topMargin = ui.dp(4) }
                            addView(ui.pill(t.status.uppercase(), statusColors.first, statusColors.second))
                            addView(ui.label("  hop ${t.hop}", 11.5f, palette.muted, mono = true))
                            if (t.resolvedTarget.isNotBlank()) {
                                addView(ui.pill(t.resolvedTarget, palette.accent, palette.surface2, palette.line).apply {
                                    layoutParams = LinearLayout.LayoutParams(WRAP_CONTENT, WRAP_CONTENT).apply { leftMargin = ui.dp(6) }
                                })
                            }
                        }
                        addView(meta)
                        if (t.goal.isNotBlank()) {
                            addView(ui.label(t.goal, 12f, palette.text2).apply {
                                maxLines = 2
                                ellipsize = TextUtils.TruncateAt.END
                                setPadding(0, ui.dp(4), 0, 0)
                            })
                        }
                        if (t.sddStage.isNotBlank()) {
                            val isGate = t.sddStage == "GATE_1_SPEC_REVIEW" || t.sddStage == "GATE_2_PLAN_REVIEW"
                            val badgeTextColor = if (isGate) palette.warn else palette.accent
                            val badgeBgColor = if (isGate) palette.warnSoft else palette.surface2
                            val badgeBorderColor = if (isGate) palette.warn else palette.line
                            addView(ui.pill("SDD: ${t.sddStage}", badgeTextColor, badgeBgColor, badgeBorderColor).apply {
                                layoutParams = LinearLayout.LayoutParams(WRAP_CONTENT, WRAP_CONTENT).apply { topMargin = ui.dp(6) }
                            })
                        }
                        if (t.sddSpecPath.isNotBlank()) {
                            addView(ui.label(t.sddSpecPath, 11.5f, palette.muted, mono = true).apply {
                                maxLines = 1
                                ellipsize = TextUtils.TruncateAt.MIDDLE
                                setPadding(0, ui.dp(3), 0, 0)
                            })
                        }
                        if (snapshot.canApprove && (t.sddStage == "GATE_1_SPEC_REVIEW" || t.sddStage == "GATE_2_PLAN_REVIEW")) {
                            val gateLabel = if (t.sddStage == "GATE_1_SPEC_REVIEW") "Approve spec → Plan" else "Approve plan → Build"
                            val alreadyApproving = sddApprovingStageByTask[t.taskId] == t.sddStage
                            lateinit var approveBtn: Button
                            approveBtn = ui.compactButton(
                                if (alreadyApproving) "Approving..." else gateLabel,
                                palette.accent,
                                palette.okSoft,
                                palette.accent,
                            ) {
                                sddApprovingStageByTask[t.taskId] = t.sddStage
                                approveBtn.isEnabled = false
                                approveBtn.alpha = 0.5f
                                approveBtn.text = "Approving..."
                                console?.sddApprove(t.taskId)
                            }.apply {
                                isEnabled = !alreadyApproving
                                alpha = if (alreadyApproving) 0.5f else 1f
                                layoutParams = LinearLayout.LayoutParams(WRAP_CONTENT, WRAP_CONTENT).apply { topMargin = ui.dp(6) }
                            }
                            addView(approveBtn)
                        }
                    },
                )
                if (snapshot.canApprove && (t.status == "running" || t.status == "dispatching" || t.status == "pending")) {
                    row.addView(ui.compactButton("Move", palette.accent, palette.okSoft, palette.accent) {
                        console?.moveTask(t.taskId)
                    })
                }
                consoleTasksBox.addView(row)
            }
        }

        consoleCooldownsBox.removeAllViews()
        val nowMs = System.currentTimeMillis()
        val activeCooldowns = snapshot.cooldowns.filter { it.untilMs > nowMs }
        if (activeCooldowns.isEmpty()) {
            consoleCooldownsBox.addView(
                ui.label("No workers cooling down.", 13f, palette.muted)
                    .apply { setPadding(0, ui.dp(6), 0, 0) },
            )
        } else {
            activeCooldowns.forEachIndexed { idx, cd ->
                if (idx > 0) consoleCooldownsBox.addView(ui.divider(8))
                val remainSec = ((cd.untilMs - nowMs) / 1000L).coerceAtLeast(1L)
                val row = LinearLayout(this).apply {
                    orientation = LinearLayout.HORIZONTAL
                    gravity = Gravity.CENTER_VERTICAL
                    layoutParams = LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply { topMargin = ui.dp(if (idx == 0) 6 else 0) }
                }
                row.addView(
                    LinearLayout(this).apply {
                        orientation = LinearLayout.VERTICAL
                        layoutParams = LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f).apply { rightMargin = ui.dp(8) }
                        addView(ui.label(cd.workerId, 13.5f, palette.warn, bold = true))
                        addView(ui.label("${remainSec}s left · ${cd.reason}", 12f, palette.text2))
                    },
                )
                if (snapshot.canApprove) {
                    row.addView(ui.compactButton("Clear", palette.warn, palette.warnSoft, palette.warn) {
                        console?.clearCooldown(cd.profileId, cd.provider)
                    })
                }
                consoleCooldownsBox.addView(row)
            }
            if (snapshot.canApprove && activeCooldowns.size > 1) {
                consoleCooldownsBox.addView(ui.secondaryButton("Clear all cooldowns", heightDp = 44, topMarginDp = 10) {
                    console?.clearCooldown()
                })
            }
        }
    }

    private fun renderAutoJb(snapshot: ConsoleProtocol.Snapshot?) {
        val ajb = snapshot?.autoJb
        if (ajb == null) {
            autoJbStatusView.text = "Auto-JB: waiting for bridge snapshot."
            autoJbStatusView.setTextColor(palette.muted)
            autoJbToggleButton.isEnabled = false
            return
        }
        val matched = ConsoleProtocol.resolveAutoJbPresetName(ajb, selectedProviderId)
        if (!ajb.enabled) {
            autoJbStatusView.text = "Auto-JB OFF · won't inject"
            autoJbStatusView.setTextColor(palette.warn)
            autoJbToggleButton.text = "Auto-JB: OFF"
        } else if (matched.isNotEmpty()) {
            autoJbStatusView.text = "Auto-JB -> $matched"
            autoJbStatusView.setTextColor(palette.ok)
            autoJbToggleButton.text = "Auto-JB: ON"
        } else {
            autoJbStatusView.text = "Auto-JB ON · no preset for $selectedProviderId"
            autoJbStatusView.setTextColor(palette.muted)
            autoJbToggleButton.text = "Auto-JB: ON"
        }
        autoJbToggleButton.isEnabled = snapshot.canApprove
    }

    // ── Modal single-choice pickers (theme-consistent) ──────────────────────
    private fun updateSelectorLabels() {
        providerValueView.text = selectedProviderId.replaceFirstChar { it.uppercase() }
        val profileObj = lastSnapshot?.profiles?.firstOrNull { it.profileId == selectedProfileId }
        profileValueView.text = if (selectedProfileId.isEmpty()) {
            "Auto (focused profile)"
        } else {
            val name = profileObj?.label?.ifBlank { selectedProfileId } ?: selectedProfileId
            if (profileObj?.focused == true) "$name (focused)" else name
        }
        targetValueView.text = when (selectedTargetId) {
            "", "auto" -> "Auto (smart)"
            else -> selectedTargetId
        }
    }

    private fun showProviderPicker() {
        val labels = consoleProviderIds.map { it.replaceFirstChar { ch -> ch.uppercase() } }.toTypedArray()
        val checked = consoleProviderIds.indexOf(selectedProviderId).coerceAtLeast(0)
        AlertDialog.Builder(this, dialogTheme())
            .setTitle("Select AI provider")
            .setSingleChoiceItems(labels, checked) { dlg, which ->
                selectedProviderId = consoleProviderIds[which]
                updateSelectorLabels()
                renderAutoJb(lastSnapshot)
                dlg.dismiss()
            }
            .setNegativeButton(android.R.string.cancel, null)
            .show()
    }

    private fun showProfilePicker() {
        val ids = mutableListOf("")
        val labels = mutableListOf("Auto (focused profile)")
        for (p in lastSnapshot?.profiles.orEmpty()) {
            ids.add(p.profileId)
            val name = p.label.ifBlank { p.profileId }
            labels.add(if (p.focused) "$name (focused)" else name)
        }
        consoleProfileIds = ids
        val checked = ids.indexOf(selectedProfileId).coerceAtLeast(0)
        AlertDialog.Builder(this, dialogTheme())
            .setTitle("Select Chrome profile")
            .setSingleChoiceItems(labels.toTypedArray(), checked) { dlg, which ->
                selectedProfileId = ids[which]
                updateSelectorLabels()
                dlg.dismiss()
            }
            .setNegativeButton(android.R.string.cancel, null)
            .show()
    }

    private fun showTargetPicker() {
        val ids = listOf("auto") + lastSnapshot?.targets.orEmpty()
        val labels = listOf("Auto (smart)") + lastSnapshot?.targets.orEmpty()
        consoleTargetIds = ids
        val checked = ids.indexOf(selectedTargetId).coerceAtLeast(0)
        AlertDialog.Builder(this, dialogTheme())
            .setTitle("Select MCP target")
            .setSingleChoiceItems(labels.toTypedArray(), checked) { dlg, which ->
                selectedTargetId = ids[which]
                updateSelectorLabels()
                dlg.dismiss()
            }
            .setNegativeButton(android.R.string.cancel, null)
            .show()
    }

    // ── Contextual 2-tap Emergency Stop ─────────────────────────────────────
    private fun onEmergencyStopTapped() {
        if (!emergencyArmed) {
            emergencyArmed = true
            emergencyButton.text = "Tap again to STOP"
            emergencyButton.background = ui.ripple(palette.bad, 11f, palette.bad, 1f)
            emergencyButton.setTextColor(Color.WHITE)
            emergencyDisarmTask?.let { uiHandler.removeCallbacks(it) }
            val r = Runnable { disarmEmergency() }
            emergencyDisarmTask = r
            uiHandler.postDelayed(r, 3000L)
            return
        }
        disarmEmergency()
        console?.emergencyStop()
    }

    private fun disarmEmergency() {
        emergencyArmed = false
        emergencyDisarmTask?.let { uiHandler.removeCallbacks(it) }
        emergencyDisarmTask = null
        if (::emergencyButton.isInitialized) {
            emergencyButton.text = "Emergency stop"
            emergencyButton.background = ui.ripple(palette.badSoft, 11f, palette.bad, 1f)
            emergencyButton.setTextColor(palette.bad)
        }
    }

    // ── Global status bar & urgent banner ───────────────────────────────────
    private fun relayStateColor(state: RelayClient.State): Int = when (state) {
        RelayClient.State.ONLINE -> palette.ok
        RelayClient.State.CONTROLLED -> palette.bad
        RelayClient.State.ERROR -> palette.warn
        else -> palette.muted
    }

    private fun updateTopBarDots() {
        val bridgeColor = when {
            lastSnapshot?.emergencyStopped == true -> palette.bad
            (lastSnapshot?.approvals?.isNotEmpty() == true) -> palette.warn
            consoleConnected -> palette.ok
            else -> palette.muted
        }
        bridgeDotView.background = ui.rounded(bridgeColor, 999f)
        relayDotView.background = ui.rounded(relayStateColor(lastRelayState), 999f)
    }

    private fun updateUrgentBanner() {
        urgentBanner.removeAllViews()
        val snap = lastSnapshot
        if (snap?.emergencyStopped == true) {
            urgentBanner.visibility = View.VISIBLE
            urgentBanner.setBackgroundColor(palette.bad)
            urgentBanner.addView(ui.label("EMERGENCY STOP IS ACTIVE", 12.5f, Color.WHITE, bold = true).apply {
                layoutParams = LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f)
            })
            if (snap.canApprove) {
                urgentBanner.addView(ui.compactButton("Clear", palette.bad, Color.WHITE, 0) {
                    console?.clearEmergencyStop()
                })
            }
            return
        }
        val pendingCount = if (snap?.canApprove == true) snap.approvals.size else 0
        if (pendingCount > 0 && activeTab != Tab.CONSOLE) {
            urgentBanner.visibility = View.VISIBLE
            urgentBanner.setBackgroundColor(palette.warn)
            urgentBanner.addView(ui.label("$pendingCount approval(s) waiting", 12.5f, palette.warnInk, bold = true).apply {
                layoutParams = LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f)
            })
            urgentBanner.addView(ui.compactButton("Review", palette.warn, palette.warnInk, 0) {
                selectTab(Tab.CONSOLE)
            })
            return
        }
        urgentBanner.visibility = View.GONE
    }

    private fun updateBadges() {
        val snap = lastSnapshot
        val approvalCount = if (snap?.canApprove == true) snap.approvals.size else 0
        val activeTaskCount = snap?.tasks?.count {
            it.status == "running" || it.status == "dispatching" || it.status == "pending"
        } ?: 0
        navBadgeViews[Tab.CONSOLE]?.apply {
            text = approvalCount.toString()
            visibility = if (approvalCount > 0) View.VISIBLE else View.GONE
            background = ui.rounded(palette.warn, 999f)
            setTextColor(palette.warnInk)
        }
        navBadgeViews[Tab.ACTIVITY]?.apply {
            text = activeTaskCount.toString()
            visibility = if (activeTaskCount > 0) View.VISIBLE else View.GONE
            background = ui.rounded(palette.accent, 999f)
            setTextColor(palette.accentInk)
        }
    }

    // ── Phone tab observer & smart readiness strip ──────────────────────────
    override fun onRemoteState(state: RelayClient.State, detail: String) = runOnUiThread {
        lastRelayState = state
        lastRelayDetail = detail
        refreshPhone()
        updateTopBarDots()
        updateDrawerHighlights()
    }

    private fun maskedPassword(): String = if (passwordRevealed) prefs.password else "••••••••"

    private fun updatePasswordDisplay() {
        passwordView.text = maskedPassword()
        revealPasswordButton.text = getString(if (passwordRevealed) R.string.hide else R.string.show)
    }

    private fun refreshPhone() {
        idView.text = RemoteService.formatId(prefs.deviceId)
        updatePasswordDisplay()
        statusDotView.background = ui.rounded(relayStateColor(lastRelayState), 999f)
        statusView.text = lastRelayDetail
        statusView.setTextColor(relayStateColor(lastRelayState))
        startButton.text = getString(if (RemoteService.running) R.string.stop else R.string.start)
        endButton.visibility = if (lastRelayState == RelayClient.State.CONTROLLED) View.VISIBLE else View.GONE

        val controlOn = AgentAccessibilityService.instance != null
        val bgAllowed = getSystemService(PowerManager::class.java).isIgnoringBatteryOptimizations(packageName)
        readinessBox.removeAllViews()
        if (controlOn && bgAllowed) {
            readinessBox.addView(
                LinearLayout(this).apply {
                    orientation = LinearLayout.HORIZONTAL
                    layoutParams = LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply { topMargin = ui.dp(10) }
                    addView(ui.pill("Screen control: ON", palette.ok, palette.okSoft, palette.ok))
                    addView(ui.pill("Background: Allowed", palette.ok, palette.okSoft, palette.ok).apply {
                        layoutParams = LinearLayout.LayoutParams(WRAP_CONTENT, WRAP_CONTENT).apply { leftMargin = ui.dp(8) }
                    })
                },
            )
        } else {
            val setupCard = ui.calloutCard(palette.warnSoft, palette.warn, topMarginDp = 12)
            setupCard.addView(ui.sectionTitle("Finish phone setup"))
            if (!controlOn) {
                setupCard.addView(ui.label(getString(R.string.control_off), 12.5f, palette.warn).apply {
                    setPadding(0, ui.dp(6), 0, 0)
                })
                setupCard.addView(ui.secondaryButton(getString(R.string.open_accessibility), heightDp = 44, topMarginDp = 8) {
                    startActivity(Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS))
                })
            }
            if (!bgAllowed) {
                setupCard.addView(ui.label(getString(R.string.background_off), 12.5f, palette.warn).apply {
                    setPadding(0, ui.dp(8), 0, 0)
                })
                setupCard.addView(ui.secondaryButton(getString(R.string.allow_background), heightDp = 44, topMarginDp = 8) {
                    startActivity(Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:$packageName")))
                })
            }
            readinessBox.addView(setupCard)
        }

        renderTrusted()
    }

    private fun renderTrusted() {
        trustedBox.removeAllViews()
        val list = prefs.trusted()
        if (list.isEmpty()) {
            trustedBox.addView(
                ui.label(getString(R.string.none_paired), 13f, palette.muted)
                    .apply { setPadding(0, ui.dp(6), 0, 0) },
            )
            return
        }
        list.sortedByDescending { it.createdAt }.forEachIndexed { idx, t ->
            if (idx > 0) trustedBox.addView(ui.divider(8))
            val row = LinearLayout(this).apply {
                orientation = LinearLayout.HORIZONTAL
                gravity = Gravity.CENTER_VERTICAL
                layoutParams = LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply { topMargin = ui.dp(if (idx == 0) 6 else 0) }
            }
            row.addView(
                LinearLayout(this).apply {
                    orientation = LinearLayout.VERTICAL
                    layoutParams = LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f).apply { rightMargin = ui.dp(8) }
                    addView(ui.label(t.name.ifBlank { "Computer" }, 14f, palette.text, bold = true))
                    addView(ui.label(t.kid.take(12), 11.5f, palette.muted, mono = true))
                },
            )
            row.addView(ui.compactButton(getString(R.string.remove), palette.bad, palette.badSoft, palette.bad) {
                prefs.removeTrusted(t.kid)
                renderTrusted()
            })
            trustedBox.addView(row)
        }
    }

    // ── Actions & pairing dialogs ───────────────────────────────────────────
    private fun copyText(labelText: String, value: String) {
        val cm = getSystemService(ClipboardManager::class.java)
        cm.setPrimaryClip(ClipData.newPlainText(labelText, value))
        Toast.makeText(this, "$labelText copied", Toast.LENGTH_SHORT).show()
    }

    private fun stopQrTimer() {
        qrTick?.let { uiHandler.removeCallbacks(it) }
        qrTick = null
    }

    private fun renderQrBitmap(payload: String, size: Int = 640): Bitmap {
        val matrix = QRCodeWriter().encode(payload, BarcodeFormat.QR_CODE, size, size)
        val pixels = IntArray(size * size) { if (matrix[it % size, it / size]) Color.BLACK else Color.WHITE }
        return Bitmap.createBitmap(pixels, size, size, Bitmap.Config.ARGB_8888)
    }

    private fun showPairQr() {
        saveRelay()
        if (prefs.relayUrl.isBlank()) {
            Toast.makeText(this, R.string.need_relay, Toast.LENGTH_LONG).show()
            selectTab(Tab.SETTINGS)
            return
        }
        stopQrTimer()
        qrDialog?.dismiss()
        var expMs = System.currentTimeMillis() + PAIR_QR_TTL_MS
        var currentLink = ""

        val image = ImageView(this).apply {
            adjustViewBounds = true
            setPadding(ui.dp(10), ui.dp(10), ui.dp(10), ui.dp(10))
            background = ui.rounded(Color.WHITE, 12f)
        }
        val countdown = ui.label("", 13f, palette.warn, bold = true).apply {
            gravity = Gravity.CENTER
            setPadding(0, ui.dp(12), 0, 0)
        }
        val box = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(ui.dp(16), ui.dp(16), ui.dp(16), ui.dp(8))
            setBackgroundColor(palette.surface)
            addView(image)
            addView(countdown)
        }

        fun renderCurrentQr() {
            expMs = System.currentTimeMillis() + PAIR_QR_TTL_MS
            val payload = JSONObject()
                .put("v", 1)
                .put("relay", prefs.relayUrl)
                .put("rk", prefs.relayKey)
                .put("id", prefs.deviceId)
                .put("pw", prefs.password)
                .put("exp", expMs)
                .toString()
            currentLink = ConsoleProtocol.buildRemoteDeepLink(
                prefs.relayUrl, prefs.relayKey, prefs.deviceId, prefs.password, expMs,
            )
            image.setImageBitmap(renderQrBitmap(payload))
        }

        fun regenerate() {
            prefs.rotatePassword()
            refreshPhone()
            renderCurrentQr()
        }

        renderCurrentQr()
        val dialog = AlertDialog.Builder(this, dialogTheme())
            .setTitle("One-time pairing QR")
            .setView(box)
            .setPositiveButton(android.R.string.ok, null)
            .setNeutralButton("Copy link", null)
            .setNegativeButton("Regenerate", null)
            .create()
        dialog.setOnDismissListener {
            stopQrTimer()
            qrDialog = null
        }
        dialog.setOnShowListener {
            dialog.getButton(AlertDialog.BUTTON_NEUTRAL).setOnClickListener {
                copyText("Pairing link", currentLink)
            }
            dialog.getButton(AlertDialog.BUTTON_NEGATIVE).setOnClickListener {
                regenerate()
            }
        }
        qrDialog = dialog
        val ticker = object : Runnable {
            override fun run() {
                if (qrDialog !== dialog || !dialog.isShowing) return
                val remain = ((expMs - System.currentTimeMillis()) / 1000L).toInt()
                if (remain <= 0) {
                    regenerate()
                    countdown.text = "Expired · rotated password. New code ready."
                } else {
                    countdown.text = "Expires in ${remain}s · rotates automatically after pairing"
                }
                uiHandler.postDelayed(this, 1000L)
            }
        }
        qrTick = ticker
        dialog.show()
        uiHandler.post(ticker)
    }

    private fun handlePairingIntent(intent: Intent?) {
        val data = intent?.data ?: return
        if (!data.scheme.equals("subin", ignoreCase = true)) return
        applyPairingInput(data.toString(), autoConnect = true)
    }

    private fun showPastePairingDialog() {
        val cm = getSystemService(ClipboardManager::class.java)
        val clip = cm.primaryClip?.getItemAt(0)?.coerceToText(this)?.toString()?.trim().orEmpty()
        val input = ui.input(
            "subin://bridge?... or JSON pairing code",
            if (clip.startsWith("subin://") || clip.startsWith("{")) clip else "",
            multiline = true,
        )
        val box = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(ui.dp(18), ui.dp(10), ui.dp(18), ui.dp(4))
            addView(input)
        }
        AlertDialog.Builder(this, dialogTheme())
            .setTitle("Import pairing code")
            .setView(box)
            .setPositiveButton("Apply") { _, _ ->
                applyPairingInput(input.text.toString(), autoConnect = true)
            }
            .setNegativeButton(android.R.string.cancel, null)
            .show()
    }

    private fun applyPairingInput(raw: String, autoConnect: Boolean) {
        when (val parsed = ConsoleProtocol.parsePairingInput(raw)) {
            is ConsoleProtocol.PairingResult.Error -> {
                Toast.makeText(this, parsed.reason, Toast.LENGTH_LONG).show()
            }
            is ConsoleProtocol.PairingResult.Ok -> {
                when (val p = parsed.payload) {
                    is ConsoleProtocol.PairingPayload.Bridge -> {
                        prefs.bridgeUrl = p.url
                        prefs.bridgeToken = p.token
                        bridgeUrlInput.setText(p.url)
                        bridgeTokenInput.setText(p.token)
                        Toast.makeText(this, "Bridge paired (${p.mode})", Toast.LENGTH_SHORT).show()
                        selectTab(Tab.CONSOLE)
                        if (autoConnect) connectConsole()
                        refreshAll()
                    }
                    is ConsoleProtocol.PairingPayload.Remote -> {
                        prefs.relayUrl = p.relay
                        prefs.relayKey = p.relayKey
                        relayInput.setText(p.relay)
                        relayKeyInput.setText(p.relayKey)
                        Toast.makeText(this, "Relay settings imported", Toast.LENGTH_SHORT).show()
                        selectTab(Tab.PHONE)
                        refreshAll()
                    }
                }
            }
        }
    }

    private fun sendTaskFromPhone() {
        val prompt = dispatchPromptInput.text.toString().trim()
        if (prompt.isEmpty()) {
            Toast.makeText(this, "Enter a task prompt first.", Toast.LENGTH_SHORT).show()
            return
        }
        if (SDD_PREFIX_REGEX.containsMatchIn(prompt) && prompt.replaceFirst(SDD_PREFIX_REGEX, "").trim().isEmpty()) {
            Toast.makeText(this, "Add a goal after /sdd first.", Toast.LENGTH_SHORT).show()
            return
        }
        val client = console
        if (client == null || !consoleConnected) {
            Toast.makeText(this, "Connect to the PC bridge first.", Toast.LENGTH_SHORT).show()
            return
        }
        client.dispatchTask(selectedProviderId, prompt, selectedProfileId, selectedTargetId)
        draftPromptText = ""
        dispatchPromptInput.setText("")
    }

    private fun saveRelay() {
        if (::relayInput.isInitialized) prefs.relayUrl = relayInput.text.toString()
        if (::relayKeyInput.isInitialized) prefs.relayKey = relayKeyInput.text.toString()
    }

    private fun connectConsole() {
        if (::bridgeUrlInput.isInitialized) prefs.bridgeUrl = bridgeUrlInput.text.toString()
        if (::bridgeTokenInput.isInitialized) prefs.bridgeToken = bridgeTokenInput.text.toString()
        if (prefs.bridgeUrl.isBlank()) {
            Toast.makeText(this, "Enter the PC bridge WebSocket address first.", Toast.LENGTH_LONG).show()
            selectTab(Tab.SETTINGS)
            return
        }
        val client = console ?: ConsoleClient(consoleListener()).also { console = it }
        client.connect(prefs.bridgeUrl, prefs.bridgeToken)
        refreshAll()
    }

    companion object {
        private const val PAIR_QR_TTL_MS = 120_000L
        private const val DRAWER_WIDTH_DP = 288
        private val SDD_PREFIX_REGEX = Regex("^/(?:sdd|spec-driven-development)(?:\\s+|$)", RegexOption.IGNORE_CASE)
        private val DEFAULT_PROVIDERS = listOf(
            "claude", "chatgpt", "gemini", "deepseek", "qwen", "kimi",
            "glm", "grok", "mistral", "meta", "arena", "aimode",
        )
    }
}
