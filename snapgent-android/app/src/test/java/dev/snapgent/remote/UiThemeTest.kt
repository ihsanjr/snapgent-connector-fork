package dev.snapgent.remote

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class UiThemeTest {
    @Test
    fun byIdResolvesKnownThemesAndDefaultsToForest() {
        assertEquals("forest", SubInThemes.byId("forest").id)
        assertEquals("oled", SubInThemes.byId("OLED").id)
        assertEquals("cream", SubInThemes.byId(" cream ").id)
        assertEquals("forest", SubInThemes.byId("unknown").id)
        assertEquals("forest", SubInThemes.byId("").id)
        assertEquals("forest", SubInThemes.byId(null).id)
    }

    @Test
    fun nextIdCyclesForestOledCreamForest() {
        assertEquals("oled", SubInThemes.nextId("forest"))
        assertEquals("cream", SubInThemes.nextId("oled"))
        assertEquals("forest", SubInThemes.nextId("cream"))
        assertEquals("oled", SubInThemes.nextId("invalid"))
    }

    @Test
    fun lightFlagMatchesPaletteTone() {
        assertFalse(SubInThemes.FOREST.isLight)
        assertFalse(SubInThemes.OLED.isLight)
        assertTrue(SubInThemes.CREAM.isLight)
    }
}
