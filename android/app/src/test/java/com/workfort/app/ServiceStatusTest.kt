// SPDX-License-Identifier: Apache-2.0
package com.workfort.app

import org.junit.Assert.assertEquals
import org.junit.Test

class ServiceStatusTest {
    private var granted = false
    private var running = true
    private var refreshes = 0
    private val posted = mutableListOf<String>()

    private val status = ServiceStatus(object : ServiceStatus.Host {
        override fun canPost() = granted
        override fun post(status: String) {
            posted += status
        }
    })
    private val refresh = ServiceStatusRefresh(object : ServiceStatusRefresh.Host {
        override fun isServiceRunning() = running
        override fun canPost() = granted
        override fun refreshStatus() {
            refreshes++
        }
    })

    @Test
    fun `a connection made behind the permission dialog shows once allowed`() {
        status.update("Connecting…")
        status.update("Connected")
        assertEquals(emptyList<String>(), posted)
        granted = true
        status.refresh(connected = "Connected (Muted)")
        assertEquals(listOf("Connected (Muted)"), posted)
    }

    @Test
    fun `without a connection the latest status shows once allowed`() {
        for (text in listOf("Connecting…", "Reconnecting…", "Waiting for network…", "Session expired. Tap to sign in.")) {
            granted = false
            posted.clear()
            status.update(text)
            assertEquals(emptyList<String>(), posted)
            granted = true
            status.refresh(connected = null)
            assertEquals(listOf(text), posted)
        }
    }

    @Test
    fun `a refresh before any update keeps the first status`() {
        granted = true
        status.refresh(connected = null)
        assertEquals(listOf(ServiceStatus.STARTING), posted)
    }

    @Test
    fun `a refresh while denied posts nothing`() {
        status.refresh(connected = "Connected")
        assertEquals(emptyList<String>(), posted)
    }

    @Test
    fun `allowing notifications refreshes the running service`() {
        granted = true
        refresh.onPermissionResult(MainActivity.REQ_POST_NOTIFICATIONS)
        assertEquals(1, refreshes)
    }

    @Test
    fun `other results, a refusal and a stopped service refresh nothing`() {
        refresh.onPermissionResult(MainActivity.REQ_POST_NOTIFICATIONS)
        granted = true
        refresh.onPermissionResult(MainActivity.REQ_POST_NOTIFICATIONS + 1)
        running = false
        refresh.onPermissionResult(MainActivity.REQ_POST_NOTIFICATIONS)
        refresh.onResume()
        assertEquals(0, refreshes)
    }

    @Test
    fun `coming back from Android's settings refreshes once allowed`() {
        refresh.onResume()
        assertEquals(0, refreshes)
        granted = true
        refresh.onResume()
        assertEquals(1, refreshes)
    }
}
