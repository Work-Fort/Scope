package com.workfort.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ReplayCursorHoldTest {
    @Test
    fun releasesACriticalOnlyWhenAPingSentAfterTheDelayIsAnswered() {
        val hold = ReplayCursorHold(holdMs = 50_000L)
        assertTrue(hold.hold(10L, now = 0L))
        hold.pingSent(now = 40_000L)
        hold.pingSent(now = 60_000L)
        // Answers the first ping, which was sent inside the delay.
        assertNull(hold.pongReceived())
        assertEquals(10L, hold.pongReceived())
        hold.release(10L)
        assertTrue(hold.ids.isEmpty())
    }

    @Test
    fun ignoresUnsolicitedPongs() {
        val hold = ReplayCursorHold(holdMs = 50_000L)
        hold.pongReceived()
        hold.hold(10L, now = 0L)
        hold.pingSent(now = 40_000L)
        hold.pingSent(now = 60_000L)
        assertNull(hold.pongReceived())
        assertEquals(10L, hold.pongReceived())
    }

    @Test
    fun aCursorMoveReleasesOnlyWhatItCovers() {
        val hold = ReplayCursorHold()
        hold.hold(10L, now = 0L)
        hold.hold(12L, now = 0L)
        hold.release(8L)
        assertEquals(setOf(10L, 12L), hold.ids)
        hold.release(11L)
        assertEquals(setOf(12L), hold.ids)
    }

    @Test
    fun aReplayAfterAReconnectIsKnownAndWaitsAgain() {
        val hold = ReplayCursorHold(handled = setOf(10L), holdMs = 50_000L)
        // Not replayed yet, so what it overtook may still be missing.
        hold.pingSent(now = 100_000L)
        assertNull(hold.pongReceived())

        assertFalse(hold.hold(10L, now = 100_000L))
        hold.pingSent(now = 149_000L)
        assertNull(hold.pongReceived())
        hold.pingSent(now = 150_000L)
        assertEquals(10L, hold.pongReceived())
    }
}
