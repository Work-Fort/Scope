package com.workfort.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class NotificationScheduleTest {
    @Test
    fun overnightQuietHoursMatchesWrapAroundBoundaries() {
        val prefs = NotificationPrefs(
            muted = false,
            quietHoursEnabled = true,
            quietStart = "22:00",
            quietEnd = "07:00",
        )
        assertFalse(NotificationSchedule.shouldSuppress(prefs, 21 * 60 + 59))
        assertTrue(NotificationSchedule.shouldSuppress(prefs, 22 * 60))
        assertTrue(NotificationSchedule.shouldSuppress(prefs, 0 * 60 + 30))
        assertTrue(NotificationSchedule.shouldSuppress(prefs, 6 * 60 + 59))
        assertFalse(NotificationSchedule.shouldSuppress(prefs, 7 * 60))
        assertEquals("quiet_hours", NotificationSchedule.suppressionReason(prefs, 23 * 60))
    }

    @Test
    fun sameDayQuietHoursMatchesWindow() {
        val prefs = NotificationPrefs(
            muted = false,
            quietHoursEnabled = true,
            quietStart = "13:00",
            quietEnd = "17:00",
        )
        assertFalse(NotificationSchedule.shouldSuppress(prefs, 12 * 60 + 59))
        assertTrue(NotificationSchedule.shouldSuppress(prefs, 13 * 60))
        assertTrue(NotificationSchedule.shouldSuppress(prefs, 15 * 60 + 30))
        assertFalse(NotificationSchedule.shouldSuppress(prefs, 17 * 60))
    }

    @Test
    fun equalStartAndEndDisablesQuietWindow() {
        val prefs = NotificationPrefs(
            muted = false,
            quietHoursEnabled = true,
            quietStart = "09:00",
            quietEnd = "09:00",
        )
        assertFalse(NotificationSchedule.shouldSuppress(prefs, 9 * 60))
        assertNull(NotificationSchedule.suppressionReason(prefs, 9 * 60))
    }

    @Test
    fun mutedOverridesQuietHours() {
        val prefs = NotificationPrefs(
            muted = true,
            quietHoursEnabled = false,
            quietStart = "22:00",
            quietEnd = "07:00",
        )
        assertEquals("muted", NotificationSchedule.suppressionReason(prefs, 12 * 60))
        val both = prefs.copy(quietHoursEnabled = true)
        assertEquals("muted", NotificationSchedule.suppressionReason(both, 23 * 60))
    }

    @Test
    fun malformedTimeStringsFallBackSafely() {
        assertEquals(NotificationSchedule.DEFAULT_START, NotificationSchedule.normalizeTime("99:99", NotificationSchedule.DEFAULT_START))
        assertEquals(NotificationSchedule.DEFAULT_END, NotificationSchedule.normalizeTime("abc", NotificationSchedule.DEFAULT_END))
        assertEquals("08:05", NotificationSchedule.normalizeTime("8:5", NotificationSchedule.DEFAULT_END))
    }
}
