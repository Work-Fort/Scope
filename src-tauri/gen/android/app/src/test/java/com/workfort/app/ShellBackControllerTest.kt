package com.workfort.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ShellBackControllerTest {
    private class RecordingHost : ShellBackController.Host {
        val events = mutableListOf<String>()
        override fun setBackHandlerEnabled(enabled: Boolean) { events += "back:$enabled" }
        override fun dispatchBackToPage() { events += "dispatch" }
    }

    private val host = RecordingHost()
    private val controller = ShellBackController(host)

    @Test
    fun startsDisabledAndIgnoresBack() {
        assertFalse(controller.isIntercepting)
        assertFalse(controller.onBackPressed())
        assertTrue(host.events.isEmpty())
    }

    @Test
    fun enablingTogglesTheCallbackOnce() {
        controller.setInterceptEnabled(true)
        controller.setInterceptEnabled(true)
        assertTrue(controller.isIntercepting)
        controller.setInterceptEnabled(false)
        controller.setInterceptEnabled(false)
        assertFalse(controller.isIntercepting)
        assertEquals(listOf("back:true", "back:false"), host.events)
    }

    @Test
    fun backWhileInterceptingGoesToThePage() {
        controller.setInterceptEnabled(true)
        host.events.clear()
        assertTrue(controller.onBackPressed())
        // The page reports the new state itself; the controller does not guess.
        assertTrue(controller.isIntercepting)
        assertEquals(listOf("dispatch"), host.events)
    }

    @Test
    fun backAfterPageClosedEverythingIsNotHandled() {
        controller.setInterceptEnabled(true)
        controller.setInterceptEnabled(false)
        host.events.clear()
        assertFalse(controller.onBackPressed())
        assertTrue(host.events.isEmpty())
    }

    @Test
    fun destroyDisablesAndIgnoresLaterCalls() {
        controller.setInterceptEnabled(true)
        host.events.clear()
        controller.destroy()
        controller.destroy()
        controller.setInterceptEnabled(true)
        assertFalse(controller.onBackPressed())
        assertFalse(controller.isIntercepting)
        assertEquals(listOf("back:false"), host.events)
    }

    @Test
    fun eventNameMatchesTheShell() {
        assertEquals("workfort:android-back", ShellBackController.BACK_EVENT)
    }
}
