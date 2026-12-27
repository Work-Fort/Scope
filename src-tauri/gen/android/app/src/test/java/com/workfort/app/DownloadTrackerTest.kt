package com.workfort.app

import com.workfort.app.DownloadTracker.Status
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class DownloadTrackerTest {
    @Test
    fun runsThroughToDone() {
        val t = DownloadTracker()
        t.start("1")
        assertTrue(t.hasRunning())
        t.named("1", "a.apk")
        t.progress("1", 50, 100)
        assertEquals(50L, t.get("1")!!.downloaded)
        // A later report without a size keeps the known one.
        t.progress("1", 60, null)
        assertEquals(100L, t.get("1")!!.total)
        assertEquals(Status.PUBLISHING, t.publishing("1")!!.status)
        assertTrue("copying to Downloads still holds the service", t.hasRunning())
        assertEquals(Status.DONE, t.done("1", "a (1).apk")!!.status)
        assertEquals("a (1).apk", t.get("1")!!.name)
        assertFalse(t.hasRunning())
    }

    @Test
    fun theSpeedFollowsEachReport() {
        val t = DownloadTracker()
        assertNull(t.start("1").bytesPerSec)
        assertNull("not measured yet", t.progress("1", 10, 100)!!.bytesPerSec)
        assertEquals(5L, t.progress("1", 20, 100, 5)!!.bytesPerSec)
        assertEquals(7L, t.progress("1", 30, null, 7)!!.bytesPerSec)
        // Reconnecting: the old speed goes, size and bytes stay.
        val e = t.progress("1", 30, null, null)!!
        assertNull(e.bytesPerSec)
        assertEquals(30L, e.downloaded)
        assertEquals(100L, e.total)
    }

    @Test
    fun cancelEndsADownloadOnce() {
        val t = DownloadTracker()
        t.start("1")
        t.progress("1", 10, 100)
        assertEquals(Status.CANCELLED, t.cancelled("1")!!.status)
        assertFalse(t.hasRunning())
        // Late reports neither revive it nor change its outcome.
        t.progress("1", 90, 100)
        assertEquals(10L, t.get("1")!!.downloaded)
        assertNull(t.failed("1", null, "Network error", true))
        assertNull(t.done("1", "x"))
        assertEquals(Status.CANCELLED, t.get("1")!!.status)
    }

    @Test
    fun failureKeepsTheNameAndRetryability() {
        val t = DownloadTracker()
        t.start("7")
        t.named("7", "big.zip")
        val e = t.failed("7", "", "Network error", true)!!
        assertEquals(Status.FAILED, e.status)
        assertEquals("big.zip", e.name)
        assertEquals("Network error", e.reason)
        assertTrue(e.retryable)
        t.remove("7")
        assertNull(t.get("7"))
        // Retry starts a new id in Rust; a fresh entry runs.
        t.start("8")
        assertEquals(Status.ACTIVE, t.get("8")!!.status)
    }

    @Test
    fun theOldestRunningDownloadLeadsTheService() {
        val t = DownloadTracker()
        t.start("3")
        t.start("4")
        t.start("5")
        assertEquals("3", t.lead()!!.id)
        t.cancelled("3")
        assertEquals("4", t.lead()!!.id)
        t.publishing("4")
        assertEquals("4", t.lead()!!.id)
        t.failed("4", null, "x", false)
        assertEquals(listOf("5"), t.running().map { it.id })
        t.done("5", "f")
        assertNull(t.lead())
    }

    @Test
    fun aFailedCopyEndsThePublishingDownload() {
        val t = DownloadTracker()
        t.start("1")
        t.named("1", "a.apk")
        t.publishing("1")
        val e = t.failed("1", null, "Could not save to Downloads", false)!!
        assertEquals(Status.FAILED, e.status)
        assertEquals("a.apk", e.name)
        assertFalse(e.retryable)
        assertFalse("the service can stop", t.hasRunning())
        assertNull("the outcome is final", t.done("1", "a.apk"))
    }

    @Test
    fun publishingIgnoresLateProgressAndNeverReturnsToATransfer() {
        val t = DownloadTracker()
        t.start("1")
        t.progress("1", 100, 100)
        t.publishing("1")
        assertEquals(Status.PUBLISHING, t.progress("1", 50, 100, 5)!!.status)
        assertEquals(100L, t.get("1")!!.downloaded)
        t.done("1", "a.apk")
        // A repeated report neither revives it nor makes it run again.
        assertEquals(Status.DONE, t.publishing("1")!!.status)
        assertFalse(t.get("1")!!.isRunning)
    }

    @Test
    fun aPublishingDownloadLeadsUntilItEndsThenTheNextOneDoes() {
        val t = DownloadTracker()
        t.start("1")
        t.start("2")
        t.publishing("1")
        assertEquals("1", t.lead()!!.id)
        t.done("1", "a.apk")
        t.remove("1")
        assertEquals("2", t.lead()!!.id)
    }

    @Test
    fun unknownIdsAreIgnored() {
        val t = DownloadTracker()
        assertNull(t.named("9", "a"))
        assertNull(t.progress("9", 1, 2))
        assertNull(t.cancelled("9"))
        assertFalse(t.hasRunning())
    }
}
