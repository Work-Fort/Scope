package com.workfort.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class DownloadNotificationIdsTest {
    // Rust counts from 1; the others are the edges of the id range and bad input.
    private val ids = listOf("0", "1", "2", "42", "999999", "1000000", "1000001", "-1", "${Long.MAX_VALUE}", "x")

    @Test
    fun progressAndStatusNeverShareANotification() {
        val progress = ids.map { DownloadNotificationIds.progress(it) }.toSet()
        val status = ids.map { DownloadNotificationIds.status(it) }.toSet()
        assertTrue(progress.intersect(status).isEmpty())
        assertFalse(DownloadNotificationIds.SERVICE_PLACEHOLDER in progress + status)
    }

    @Test
    fun idsStayInTheirRanges() {
        for (id in ids) {
            assertTrue(id, DownloadNotificationIds.progress(id) in 2_000_000..2_999_999)
            assertTrue(id, DownloadNotificationIds.status(id) in 3_000_000..3_999_999)
        }
    }

    @Test
    fun downloadsHaveTheirOwnNotifications() {
        val running = (1..500).map { it.toString() }
        assertEquals(500, running.map { DownloadNotificationIds.progress(it) }.toSet().size)
        assertEquals(500, running.map { DownloadNotificationIds.status(it) }.toSet().size)
    }

    @Test
    fun buttonsHaveTheirOwnRequestCodes() {
        // Cancel and Retry differ in action too, but extras must never mix between downloads.
        val codes = (1..500).map { it.toString() }.flatMap {
            listOf(DownloadNotificationIds.cancelRequest(it), DownloadNotificationIds.retryRequest(it))
        }
        assertEquals(codes.size, codes.toSet().size)
        for (id in ids) {
            assertNotEquals(DownloadNotificationIds.OPEN_APP_REQUEST, DownloadNotificationIds.openRequest(id))
        }
    }
}
