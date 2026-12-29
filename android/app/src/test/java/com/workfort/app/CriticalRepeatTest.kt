package com.workfort.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class CriticalRepeatTest {
    private fun entry(notifId: Int, messageId: Long, service: String = "sharkfin", channel: String? = "ops") =
        CriticalRepeat.Entry(notifId, service, channel, messageId, "payload $notifId")

    @Test
    fun remindsEveryIntervalUntilDismissed() {
        val r = CriticalRepeat<String>(90)
        assertNull(r.delayMs(0))
        r.add(entry(1, 10), now = 1_000)
        assertEquals(90_000L, r.delayMs(1_000))
        assertNull(r.poll(90_999))
        assertEquals("payload 1", r.poll(91_000)?.payload)
        // The second timer of the same reminder finds nothing due.
        assertNull(r.poll(91_001))
        assertEquals(1, r.poll(181_000)?.notifId)
        assertEquals(listOf(1), r.dismissNotification(1))
        assertTrue(r.isEmpty)
        assertNull(r.delayMs(181_000))
        assertNull(r.poll(999_000))
    }

    @Test
    fun aNewArrivalRestartsTheIntervalAndIsRemindedFirst() {
        val r = CriticalRepeat<String>(30)
        r.add(entry(1, 10), now = 0)
        r.add(entry(2, 11), now = 20_000)
        assertNull(r.poll(30_000))
        assertEquals(2, r.poll(50_000)?.notifId)
        r.dismissNotification(2)
        assertEquals(1, r.poll(80_000)?.notifId)
    }

    @Test
    fun aLateTimerRemindsOnceAndCountsFromThen() {
        val r = CriticalRepeat<String>(30)
        r.add(entry(1, 10), now = 0)
        assertEquals(0L, r.delayMs(500_000))
        assertEquals(1, r.poll(500_000)?.notifId)
        assertEquals(30_000L, r.delayMs(500_000))
    }

    @Test
    fun zeroTurnsRemindersOffAndAChangeAppliesAtOnce() {
        val r = CriticalRepeat<String>(0)
        r.add(entry(1, 10), now = 0)
        assertNull(r.delayMs(0))
        r.setInterval(60, now = 5_000)
        assertEquals(60_000L, r.delayMs(5_000))
        // Saving other settings does not push the reminder back.
        r.setInterval(60, now = 35_000)
        assertEquals(30_000L, r.delayMs(35_000))
        r.setInterval(0, now = 36_000)
        assertNull(r.poll(999_000))
        assertFalse(r.isEmpty)
    }

    @Test
    fun aDismissFrameClearsOnlyItsChannelUpToTheMessage() {
        val r = CriticalRepeat<String>(30)
        r.add(entry(1, 10), 0)
        r.add(entry(2, 12), 0)
        r.add(entry(3, 9, channel = "general"), 0)
        r.add(entry(4, 9, service = "flow"), 0)
        r.add(entry(5, 0), 0)
        assertEquals(listOf(1), r.dismissChannel("sharkfin", "ops", 11))
        assertEquals(listOf(4), r.dismissMessage("flow", 9))
        assertEquals(emptyList<Int>(), r.dismissMessage("sharkfin", 0))
        assertEquals(listOf(2, 3, 5), r.clear())
        assertNull(r.delayMs(0))
    }

    @Test
    fun postingTheSameNotificationAgainDoesNotTrackItTwice() {
        val r = CriticalRepeat<String>(30)
        r.add(entry(1, 10), 0)
        r.add(entry(1, 10), 0)
        assertEquals(listOf(1), r.clear())
    }

    @Test
    fun dismissServicesTakesOneFortsOnly() {
        val repeat = CriticalRepeat<String>(60)
        fun entry(id: Int, fort: String) = CriticalRepeat.Entry(id, FortNotificationStreams.source(fort, "flow"), "c", 7L, "n$id")
        repeat.add(entry(1, "default"), 0L)
        repeat.add(entry(2, "team"), 0L)
        repeat.add(entry(3, "team-2"), 0L)
        assertEquals(listOf(2), repeat.dismissServices { it.startsWith(FortNotificationStreams.source("team", "")) })
        assertEquals(listOf(1), repeat.dismissChannel(FortNotificationStreams.source("default", "flow"), "c", 9L))
    }
}
