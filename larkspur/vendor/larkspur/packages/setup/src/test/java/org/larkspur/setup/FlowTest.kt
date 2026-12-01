package org.larkspur.setup

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.larkspur.hwsec.DeviceClass

class FlowTest {
    @Test fun askShowsTheStylePicker() {
        val s = Flow.steps(FlowInput("ask", ownerCheckNeeded = false, recoveryCodeToShow = false))
        assertEquals(listOf(Step.WELCOME, Step.STYLE, Step.NETWORK, Step.LOCK, Step.VAULT, Step.DONE), s)
    }

    @Test fun fixedStyleSkipsThePicker() {
        assertFalse(Step.STYLE in Flow.steps(FlowInput("minimal", false, false)))
        assertFalse(Step.STYLE in Flow.steps(FlowInput("MAXIMAL", false, false)))
        assertEquals(Look.MAXIMAL, Flow.initialStyle("maximal"))
        assertEquals(Look.NEUTRAL, Flow.initialStyle("ask"))
    }

    @Test fun ownerCheckComesFirstAndCannotBeBackedInto() {
        val s = Flow.steps(FlowInput("ask", ownerCheckNeeded = true, recoveryCodeToShow = false))
        assertEquals(Step.VERIFY_OWNER, s.first())
        assertNull(Flow.previous(s, Step.WELCOME))
        assertNull(Flow.previous(s, Step.VERIFY_OWNER))
    }

    @Test fun recoveryCodeCannotBeRevisitedOrSkippedBack() {
        val s = Flow.steps(FlowInput("ask", false, recoveryCodeToShow = true))
        assertEquals(Step.RECOVERY, Flow.next(s, Step.VAULT))
        assertEquals(Step.LOCK, Flow.previous(s, Step.VAULT))
        assertNull(Flow.previous(s, Step.DONE))
    }

    @Test fun maximalOnWeakHardwareKeepsLookDropsMotion() {
        val p = StylePlanner.plan(Style.MAXIMAL, DeviceClass.GO, dark = false, accentMinimal = 0, accentMaximal = 0xFFE0533D.toInt())
        assertEquals(WallpaperKind.BOLD_FLAT, p.wallpaper)
        assertEquals(0.7f, p.animationScale, 0.001f)
        assertTrue(p.themeJson.contains("\"VIBRANT\""))
        assertTrue(p.themeJson.contains("\"E0533D\""))
    }

    @Test fun minimalIsCalmAndCrisp() {
        val p = StylePlanner.plan(Style.MINIMAL, DeviceClass.STANDARD, dark = true, accentMinimal = 0xFF4F6D7A.toInt(), accentMaximal = 0)
        assertEquals(WallpaperKind.CALM, p.wallpaper)
        assertEquals(0.8f, p.animationScale, 0.001f)
        assertEquals("4_by_4", p.launcherGrid)
        assertEquals(StylePlanner.OVERLAY_MINIMAL, p.overlayPackage)
        assertTrue(p.themeJson.contains("\"NEUTRAL\""))
    }

    @Test fun parsesConfigColours() {
        assertEquals(0xFF4F6D7A.toInt(), StylePlanner.parseColor("#4F6D7A", 0))
        assertEquals(7, StylePlanner.parseColor("#12", 7))
        assertEquals(7, StylePlanner.parseColor("#GGGGGG", 7))
        assertEquals(7, StylePlanner.parseColor(null, 7))
    }
}
