// SPDX-License-Identifier: Apache-2.0
package com.workfort.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertThrows
import java.io.File
import java.io.IOException

class HostTest {
    private val project = File(System.getProperty("workfort.android")!!)
    private val sources = File(project, "src/main/java").walk().filter { it.extension == "kt" }.associate { it.name to it.readText() }

    @Test
    fun `answers go both ways`() {
        assertEquals("x", HostAnswer.read(HostAnswer.of { "x" }))
        assertEquals(1, (HostAnswer.read(HostAnswer.of { JSONObject().put("a", 1) }) as JSONObject).getInt("a"))
        assertNull(HostAnswer.read(HostAnswer.of { }))
        assertNull(HostAnswer.read(HostAnswer.of { null }))
        val refused = assertThrows(IOException::class.java) { HostAnswer.read(HostAnswer.of { throw HostAnswer.Refused("No.") }) }
        assertEquals("No.", refused.message)
        val failed = String(HostAnswer.of { throw IllegalStateException("token abc") })
        assertFalse(failed, "abc" in failed)
    }

    @Test
    fun `the boot script has what the shell expects`() {
        val js = HostCommands.bootScript("to\"ken", JSONArray(listOf("android_state")), is24Hour = true)
        assertTrue(js, js.startsWith("if (window === window.top) { window.__WORKFORT_HOST__ = {"))
        val host = JSONObject(js.substringAfter("__WORKFORT_HOST__ = ").substringBeforeLast("; }"))
        assertEquals(1, host.getInt("version"))
        assertEquals("loopback", host.getString("transport"))
        assertEquals("android", host.getString("platform"))
        assertEquals("to\"ken", host.getString("token"))
        assertEquals("h23", host.getString("hourCycle"))
    }

    @Test
    fun `event details can't become code`() {
        val js = HostCommands.event("workfort:open-route", "/a'\");alert(1)//\u2028\n")
        assertFalse(js, '\u2028' in js || '\n' in js)
        assertTrue(js, "\\\");alert(1)" in js)
    }

    /** The commands that Go lets the page use are the ones that Kotlin answers. */
    @Test
    fun `Go and Kotlin have the same commands`() {
        val name = Regex("\"(android_[a-z_]+)\"")
        val go = File(System.getProperty("workfort.repo")!!, "go/scope/internal/native/mobile.go").readText()
            .substringAfter("var androidCommands").substringBefore("\n}")
        fun names(text: String) = name.findAll(text).map { it.groupValues[1] }.toSortedSet()
        assertEquals(names(go), names(sources.getValue("HostCommands.kt")))
    }

    @Test
    fun `the page gets no JavaScript interface`() {
        // Only the window for sudo requests has one, for its own page out of the APK.
        val adds = sources.filterValues { "addJavascriptInterface" in it || "addWebMessageListener" in it }.keys
        assertEquals(setOf("SudoApprovalActivity.kt"), adds)
    }

    @Test
    fun `only the shell's window and the boot receiver are open to other apps`() {
        val manifest = File(project, "src/main/AndroidManifest.xml").readText()
        val exported = Regex("<(activity|service|receiver|provider)\\b[^>]*>").findAll(manifest)
            .filter { "android:exported=\"true\"" in it.value }
            .map { Regex("android:name=\"([^\"]+)\"").find(it.value)!!.groupValues[1] }.toSet()
        assertEquals(setOf(".MainActivity", ".BootReceiver"), exported)
        for (unused in listOf("RECORD_AUDIO", "EXTERNAL_STORAGE", "REQUEST_INSTALL_PACKAGES", "DATA_SYNC", "LOCATION")) {
            assertFalse(unused, unused in manifest)
        }
    }

    /** Google Play hides the app from devices without what it requires, such as tablets and Chromebooks. */
    @Test
    fun `no device needs a camera for the app`() {
        val manifest = File(project, "src/main/AndroidManifest.xml").readText()
        assertTrue("android.permission.CAMERA" in manifest)
        for (feature in listOf("camera", "camera.autofocus", "camera.front")) {
            assertTrue(feature, "<uses-feature android:name=\"android.hardware.$feature\" android:required=\"false\" />" in manifest)
        }
    }
}
