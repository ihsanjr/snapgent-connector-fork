// SPDX-License-Identifier: GPL-3.0-or-later
package dev.snapgent.remote

import android.content.Context
import android.content.res.ColorStateList
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.graphics.drawable.RippleDrawable
import android.text.InputType
import android.text.TextUtils
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import android.view.ViewGroup.LayoutParams.WRAP_CONTENT
import android.widget.Button
import android.widget.EditText
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView

/**
 * Semantic color tokens matching snapgent-extension/popup.html so the phone
 * cockpit and the browser popup share the exact Sub-In visual identity.
 * Uses pure hex Int literals so SubInThemes runs in plain JVM unit tests.
 */
data class ThemePalette(
    val id: String,
    val isLight: Boolean,
    val bg: Int,
    val surface: Int,
    val surface2: Int,
    val surface3: Int,
    val line: Int,
    val control: Int,
    val text: Int,
    val text2: Int,
    val muted: Int,
    val accent: Int,
    val accentInk: Int,
    val ok: Int,
    val warn: Int,
    val warnInk: Int,
    val bad: Int,
    val okSoft: Int,
    val warnSoft: Int,
    val badSoft: Int,
)

object SubInThemes {
    val FOREST = ThemePalette(
        id = "forest",
        isLight = false,
        bg = 0xFF07120E.toInt(),
        surface = 0xFF0D1B16.toInt(),
        surface2 = 0xFF132620.toInt(),
        surface3 = 0xFF1B3229.toInt(),
        line = 0xFF213A31.toInt(),
        control = 0xFF5D7D70.toInt(),
        text = 0xFFE4F1EB.toInt(),
        text2 = 0xFFA9BFB6.toInt(),
        muted = 0xFF8AA197.toInt(),
        accent = 0xFF34D399.toInt(),
        accentInk = 0xFF04130D.toInt(),
        ok = 0xFF3DDC97.toInt(),
        warn = 0xFFF5B454.toInt(),
        warnInk = 0xFF1D1300.toInt(),
        bad = 0xFFFF7A7A.toInt(),
        okSoft = 0x223DDC97,
        warnSoft = 0x22F5B454,
        badSoft = 0x24FF7A7A,
    )

    val OLED = ThemePalette(
        id = "oled",
        isLight = false,
        bg = 0xFF000000.toInt(),
        surface = 0xFF0A120F.toInt(),
        surface2 = 0xFF111F1A.toInt(),
        surface3 = 0xFF182C25.toInt(),
        line = 0xFF1E352C.toInt(),
        control = 0xFF5D7D70.toInt(),
        text = 0xFFECFDF5.toInt(),
        text2 = 0xFFAAC4B9.toInt(),
        muted = 0xFF84A094.toInt(),
        accent = 0xFF34D399.toInt(),
        accentInk = 0xFF02120B.toInt(),
        ok = 0xFF3DDC97.toInt(),
        warn = 0xFFFBBF24.toInt(),
        warnInk = 0xFF1F1400.toInt(),
        bad = 0xFFFB7185.toInt(),
        okSoft = 0x263DDC97,
        warnSoft = 0x26FBBF24,
        badSoft = 0x28FB7185,
    )

    val CREAM = ThemePalette(
        id = "cream",
        isLight = true,
        bg = 0xFFF7F3EA.toInt(),
        surface = 0xFFFFFFFF.toInt(),
        surface2 = 0xFFF3EEE2.toInt(),
        surface3 = 0xFFE9E2D1.toInt(),
        line = 0xFFE3DCCB.toInt(),
        control = 0xFF8A8170.toInt(),
        text = 0xFF16302A.toInt(),
        text2 = 0xFF3B5A50.toInt(),
        muted = 0xFF566D63.toInt(),
        accent = 0xFF047857.toInt(),
        accentInk = 0xFFFFFFFF.toInt(),
        ok = 0xFF047857.toInt(),
        warn = 0xFF8F5200.toInt(),
        warnInk = 0xFFFFFFFF.toInt(),
        bad = 0xFFB42318.toInt(),
        okSoft = 0x1A047857,
        warnSoft = 0x1A8F5200,
        badSoft = 0x16B42318,
    )

    val ALL = listOf(FOREST, OLED, CREAM)

    fun byId(id: String?): ThemePalette = when (id?.trim()?.lowercase()) {
        "oled" -> OLED
        "cream" -> CREAM
        else -> FOREST
    }

    fun nextId(id: String?): String = when (byId(id).id) {
        "forest" -> "oled"
        "oled" -> "cream"
        else -> "forest"
    }
}

/** Styled pure-Android-View builder helpers bound to the active [ThemePalette]. */
class UiKit(private val context: Context, val palette: ThemePalette) {

    fun dp(v: Int): Int = TypedValue.applyDimension(
        TypedValue.COMPLEX_UNIT_DIP,
        v.toFloat(),
        context.resources.displayMetrics,
    ).toInt()

    fun rounded(
        fill: Int,
        radiusDp: Float = 12f,
        strokeColor: Int = 0,
        strokeDp: Float = 1f,
    ): GradientDrawable = GradientDrawable().apply {
        setColor(fill)
        cornerRadius = radiusDp * context.resources.displayMetrics.density
        if (strokeColor != 0) {
            setStroke((strokeDp * context.resources.displayMetrics.density).toInt().coerceAtLeast(1), strokeColor)
        }
    }

    fun ripple(
        fill: Int,
        radiusDp: Float = 12f,
        strokeColor: Int = 0,
        strokeDp: Float = 1f,
        rippleColor: Int = if (palette.isLight) 0x22000000 else 0x33FFFFFF,
    ): RippleDrawable {
        val content = rounded(fill, radiusDp, strokeColor, strokeDp)
        val mask = rounded(Color.WHITE, radiusDp)
        return RippleDrawable(ColorStateList.valueOf(rippleColor), content, mask)
    }

    fun label(
        s: String,
        size: Float = 13f,
        color: Int = palette.muted,
        bold: Boolean = false,
        mono: Boolean = false,
    ): TextView = TextView(context).apply {
        text = s
        textSize = size
        setTextColor(color)
        includeFontPadding = true
        typeface = when {
            mono && bold -> Typeface.create(Typeface.MONOSPACE, Typeface.BOLD)
            mono -> Typeface.MONOSPACE
            bold -> Typeface.DEFAULT_BOLD
            else -> Typeface.DEFAULT
        }
    }

    fun sectionTitle(s: String, topMarginDp: Int = 0): TextView =
        label(s, 15f, palette.text, bold = true).apply {
            if (topMarginDp > 0) setPadding(0, dp(topMarginDp), 0, 0)
        }

    fun fieldLabel(s: String, topMarginDp: Int = 8): TextView =
        label(s, 12f, palette.text2, bold = true).apply {
            setPadding(0, dp(topMarginDp), 0, dp(4))
        }

    fun divider(verticalMarginDp: Int = 10): View = View(context).apply {
        setBackgroundColor(palette.line)
        layoutParams = LinearLayout.LayoutParams(MATCH_PARENT, dp(1)).apply {
            topMargin = dp(verticalMarginDp)
            bottomMargin = dp(verticalMarginDp)
        }
    }

    fun dot(color: Int, sizeDp: Int = 8): View = View(context).apply {
        background = GradientDrawable().apply {
            shape = GradientDrawable.OVAL
            setColor(color)
        }
        layoutParams = LinearLayout.LayoutParams(dp(sizeDp), dp(sizeDp))
    }

    fun pill(
        text: String,
        fgColor: Int,
        bgColor: Int,
        strokeColor: Int = 0,
    ): TextView = TextView(context).apply {
        this.text = text
        textSize = 11f
        typeface = Typeface.DEFAULT_BOLD
        setTextColor(fgColor)
        setPadding(dp(9), dp(4), dp(9), dp(4))
        background = rounded(bgColor, 999f, strokeColor, 1f)
        maxLines = 1
        ellipsize = TextUtils.TruncateAt.END
    }

    fun card(vararg children: View, topMarginDp: Int = 12): LinearLayout =
        calloutCard(palette.surface, palette.line, *children, topMarginDp = topMarginDp)

    fun calloutCard(
        fillColor: Int,
        strokeColor: Int,
        vararg children: View,
        topMarginDp: Int = 12,
    ): LinearLayout = LinearLayout(context).apply {
        orientation = LinearLayout.VERTICAL
        setPadding(dp(16), dp(14), dp(16), dp(14))
        background = rounded(fillColor, 16f, strokeColor, 1f)
        children.forEach { addView(it) }
        layoutParams = LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply {
            topMargin = dp(topMarginDp)
        }
    }

    private fun baseButton(
        s: String,
        fgColor: Int,
        bgColor: Int,
        strokeColor: Int,
        heightDp: Int,
        topMarginDp: Int,
        textSizeSp: Float,
        onClick: () -> Unit,
    ): Button = Button(context).apply {
        text = s
        isAllCaps = false
        textSize = textSizeSp
        typeface = Typeface.DEFAULT_BOLD
        stateListAnimator = null
        elevation = 0f
        minHeight = dp(heightDp)
        minWidth = dp(48)
        setPadding(dp(14), dp(6), dp(14), dp(6))
        setTextColor(fgColor)
        background = ripple(bgColor, 11f, strokeColor, 1f)
        setOnClickListener { onClick() }
        layoutParams = LinearLayout.LayoutParams(MATCH_PARENT, dp(heightDp)).apply {
            topMargin = dp(topMarginDp)
        }
    }

    fun primaryButton(s: String, heightDp: Int = 48, topMarginDp: Int = 10, onClick: () -> Unit): Button =
        baseButton(s, palette.accentInk, palette.accent, 0, heightDp, topMarginDp, 14f, onClick)

    fun secondaryButton(s: String, heightDp: Int = 46, topMarginDp: Int = 8, onClick: () -> Unit): Button =
        baseButton(s, palette.text, palette.surface2, palette.line, heightDp, topMarginDp, 13.5f, onClick)

    fun dangerButton(s: String, armed: Boolean = false, heightDp: Int = 46, topMarginDp: Int = 8, onClick: () -> Unit): Button =
        baseButton(
            s,
            if (armed) Color.WHITE else palette.bad,
            if (armed) palette.bad else palette.badSoft,
            palette.bad,
            heightDp,
            topMarginDp,
            13.5f,
            onClick,
        )

    fun compactButton(
        s: String,
        fgColor: Int = palette.text,
        bgColor: Int = palette.surface2,
        strokeColor: Int = palette.line,
        onClick: () -> Unit,
    ): Button = Button(context).apply {
        text = s
        isAllCaps = false
        textSize = 12.5f
        typeface = Typeface.DEFAULT_BOLD
        stateListAnimator = null
        elevation = 0f
        minHeight = dp(40)
        minimumHeight = dp(40)
        minWidth = dp(56)
        minimumWidth = dp(56)
        setPadding(dp(12), dp(4), dp(12), dp(4))
        setTextColor(fgColor)
        background = ripple(bgColor, 10f, strokeColor, 1f)
        setOnClickListener { onClick() }
        layoutParams = LinearLayout.LayoutParams(WRAP_CONTENT, dp(40))
    }

    fun iconButton(resId: Int, contentDesc: String, tint: Int = palette.text, onClick: () -> Unit): ImageView =
        ImageView(context).apply {
            setImageResource(resId)
            setColorFilter(tint)
            contentDescription = contentDesc
            scaleType = ImageView.ScaleType.CENTER_INSIDE
            setPadding(dp(12), dp(12), dp(12), dp(12))
            background = ripple(Color.TRANSPARENT, 999f)
            isClickable = true
            isFocusable = true
            setOnClickListener { onClick() }
            layoutParams = LinearLayout.LayoutParams(dp(48), dp(48))
        }

    fun input(
        hint: String,
        value: String,
        secret: Boolean = false,
        multiline: Boolean = false,
    ): EditText = EditText(context).apply {
        this.hint = hint
        setText(value)
        setTextColor(palette.text)
        setHintTextColor(palette.muted)
        textSize = 14f
        setPadding(dp(12), dp(10), dp(12), dp(10))
        minHeight = dp(48)
        background = rounded(palette.surface2, 11f, palette.control, 1f)
        if (multiline) {
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_MULTI_LINE or InputType.TYPE_TEXT_FLAG_CAP_SENTENCES
            minLines = 3
            maxLines = 6
            gravity = Gravity.TOP or Gravity.START
            isSingleLine = false
        } else {
            inputType = if (secret) InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD
            else InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_URI
            isSingleLine = true
        }
        layoutParams = LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply { topMargin = dp(2) }
    }

    /** 48dp modal picker trigger replacing raw Spinners with inconsistent dropdown contrast. */
    fun selectorRow(valueView: TextView, onClick: () -> Unit): LinearLayout = LinearLayout(context).apply {
        orientation = LinearLayout.HORIZONTAL
        gravity = Gravity.CENTER_VERTICAL
        setPadding(dp(12), dp(8), dp(12), dp(8))
        minimumHeight = dp(48)
        background = ripple(palette.surface2, 11f, palette.control, 1f)
        isClickable = true
        isFocusable = true
        setOnClickListener { onClick() }
        valueView.apply {
            textSize = 14f
            setTextColor(palette.text)
            maxLines = 1
            ellipsize = TextUtils.TruncateAt.END
            layoutParams = LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f)
        }
        addView(valueView)
        addView(label("▾", 14f, palette.muted, bold = true).apply {
            setPadding(dp(8), 0, 0, 0)
        })
        layoutParams = LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply { topMargin = dp(2) }
    }

    fun buttonRow(vararg items: Pair<View, Float>, topMarginDp: Int = 8): LinearLayout = LinearLayout(context).apply {
        orientation = LinearLayout.HORIZONTAL
        gravity = Gravity.CENTER_VERTICAL
        layoutParams = LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply { topMargin = dp(topMarginDp) }
        items.forEachIndexed { idx, (view, weight) ->
            val lp = LinearLayout.LayoutParams(0, view.layoutParams?.height ?: dp(46), weight)
            if (idx > 0) lp.leftMargin = dp(4)
            if (idx < items.lastIndex) lp.rightMargin = dp(4)
            view.layoutParams = lp
            addView(view)
        }
    }

    fun tintIcon(view: ImageView, color: Int) {
        view.setColorFilter(color)
    }
}
