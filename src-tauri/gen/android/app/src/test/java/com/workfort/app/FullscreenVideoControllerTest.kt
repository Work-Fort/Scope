package com.workfort.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class FullscreenVideoControllerTest {
    private class RecordingHost : FullscreenVideoController.Host<String> {
        val events = mutableListOf<String>()
        override fun mount(view: String) { events += "mount:$view" }
        override fun unmount(view: String) { events += "unmount:$view" }
        override fun enterImmersive() { events += "immersive" }
        override fun exitImmersive() { events += "bars" }
        override fun setBackHandlerEnabled(enabled: Boolean) { events += "back:$enabled" }
    }

    private val host = RecordingHost()
    private val controller = FullscreenVideoController(host)

    @Test
    fun enterMountsHidesBarsAndEnablesBack() {
        var hidden = 0
        assertTrue(controller.show("video") { hidden++ })
        assertTrue(controller.isShowing)
        assertEquals(listOf("mount:video", "immersive", "back:true"), host.events)
        assertEquals(0, hidden)
    }

    @Test
    fun duplicateEnterCancelsNewRequestAndKeepsCurrent() {
        var firstHidden = 0
        var secondHidden = 0
        controller.show("first") { firstHidden++ }
        host.events.clear()

        assertFalse(controller.show("second") { secondHidden++ })
        assertEquals(1, secondHidden)
        assertEquals(0, firstHidden)
        assertTrue(host.events.isEmpty())

        controller.hide()
        assertEquals(1, firstHidden)
        assertEquals(1, secondHidden)
        assertEquals(listOf("back:false", "unmount:first", "bars"), host.events)
    }

    @Test
    fun backExitRestoresAndNotifiesWebViewOnce() {
        var hidden = 0
        controller.show("video") { hidden++ }
        host.events.clear()

        assertTrue(controller.hide())
        assertFalse(controller.isShowing)
        assertEquals(1, hidden)
        assertEquals(listOf("back:false", "unmount:video", "bars"), host.events)
    }

    @Test
    fun hideIsIdempotentAndReentrantSafe() {
        var hidden = 0
        // WebView may call onHideCustomView again from onCustomViewHidden.
        controller.show("video") {
            hidden++
            assertFalse(controller.hide())
        }
        assertTrue(controller.hide())
        assertFalse(controller.hide())
        assertEquals(1, hidden)
        assertEquals(1, host.events.count { it == "unmount:video" })
    }

    @Test
    fun hideWithoutShowDoesNothing() {
        assertFalse(controller.hide())
        assertTrue(host.events.isEmpty())
    }

    @Test
    fun destroyCleansUpShownView() {
        var hidden = 0
        controller.show("video") { hidden++ }
        controller.destroy()
        controller.destroy()
        assertFalse(controller.isShowing)
        assertEquals(1, hidden)
        assertEquals(1, host.events.count { it == "unmount:video" })
        assertEquals("back:false", host.events.first { it.startsWith("back:") && it != "back:true" })
    }

    @Test
    fun canReenterAfterExit() {
        controller.show("a") {}
        controller.hide()
        var hidden = 0
        assertTrue(controller.show("b") { hidden++ })
        controller.hide()
        assertEquals(1, hidden)
    }
}
