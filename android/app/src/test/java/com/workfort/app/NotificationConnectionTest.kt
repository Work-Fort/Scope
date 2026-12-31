// SPDX-License-Identifier: Apache-2.0
package com.workfort.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

class NotificationConnectionTest {
    @Test
    fun `a covered fort needs no lasting service, and any other keeps it`() {
        assertEquals(ConnectionMode.OFF, ConnectionMode.of(pushed = true, open = false, directOnly = false))
        assertEquals(ConnectionMode.WHILE_OPEN, ConnectionMode.of(pushed = true, open = true, directOnly = false))
        for (open in listOf(true, false)) assertEquals(ConnectionMode.ALWAYS, ConnectionMode.of(pushed = false, open = open, directOnly = false))
    }

    @Test
    fun `a user who wants no pushes always keeps the connection`() {
        for (pushed in listOf(true, false)) for (open in listOf(true, false)) {
            assertEquals(ConnectionMode.ALWAYS, ConnectionMode.of(pushed, open, directOnly = true))
        }
    }

    /** What each build answers is in its own source: the unit tests run with one of them only. */
    @Test
    fun `a build without push never gives up its connection`() {
        val android = System.getProperty("workfort.android")!!
        val own = File(android, "src/selfhosted/java/com/workfort/app/StorePush.kt").readText()
        assertTrue("const val AVAILABLE = false" in own)
        assertTrue("fun covered(): Boolean = false" in own)
        assertTrue("const val AVAILABLE = true" in File(android, "src/play/java/com/workfort/app/StorePush.kt").readText())
    }

    @Test
    fun `the lasting notification is shown in one mode only`() {
        val service = File(System.getProperty("workfort.android")!!, "src/main/java/com/workfort/app/SharkfinNotificationService.kt").readText()
        assertEquals("one place starts the foreground", 1, Regex("ServiceCompat\\.startForeground\\(").findAll(service).count())
        assertTrue("canPost() = mode == ConnectionMode.ALWAYS &&" in service)
    }

    @Test
    fun `a request alerts once, also when the app was stopped in between`() {
        val told = SudoTold.after(emptySet(), "1\ndefault", listOf("a", "b"), complete = true)
        assertFalse(SudoTold.isNew(told, "1\ndefault", listOf("a", "b")))
        assertTrue(SudoTold.isNew(told, "1\ndefault", listOf("b", "c")))
        assertTrue("another fort's", SudoTold.isNew(told, "1\ntwo", listOf("a")))
        assertTrue("the phone was restarted, so its tray is empty", SudoTold.isNew(told, "2\ndefault", listOf("a")))
        assertFalse(SudoTold.isNew(told, "1\ndefault", emptyList()))

        val partly = SudoTold.after(told, "1\ndefault", listOf("a"), complete = false)
        assertFalse("b may only have been unreadable", SudoTold.isNew(partly, "1\ndefault", listOf("b")))
        val over = SudoTold.after(told, "1\ndefault", listOf("a"), complete = true)
        assertTrue("b was over, and is asked again", SudoTold.isNew(over, "1\ndefault", listOf("b")))
    }
}
