package com.workfort.app

import android.content.Context
import org.json.JSONObject
import java.util.Calendar
import java.util.Locale

data class NotificationPrefs(
    val muted: Boolean = false,
    val quietHoursEnabled: Boolean = false,
    val quietStart: String = NotificationSchedule.DEFAULT_START,
    val quietEnd: String = NotificationSchedule.DEFAULT_END,
)

/**
 * Pure-Kotlin quiet-hours evaluation and HH:MM parsing so JVM unit tests can verify
 * overnight ranges and edge cases directly.
 */
object NotificationSchedule {
    const val DEFAULT_START = "22:00"
    const val DEFAULT_END = "07:00"
    const val DEFAULT_START_MINUTES = 22 * 60
    const val DEFAULT_END_MINUTES = 7 * 60

    fun parseTimeMinutes(raw: String?, fallbackMinutes: Int): Int {
        if (raw.isNullOrBlank()) return fallbackMinutes
        val parts = raw.trim().split(':')
        if (parts.size != 2) return fallbackMinutes
        val hour = parts[0].toIntOrNull() ?: return fallbackMinutes
        val minute = parts[1].toIntOrNull() ?: return fallbackMinutes
        if (hour !in 0..23 || minute !in 0..59) return fallbackMinutes
        return hour * 60 + minute
    }

    fun formatTimeMinutes(totalMinutes: Int): String {
        val clamped = totalMinutes.coerceIn(0, 23 * 60 + 59)
        val hour = clamped / 60
        val minute = clamped % 60
        return String.format(Locale.US, "%02d:%02d", hour, minute)
    }

    fun normalizeTime(raw: String?, fallback: String): String {
        val fallbackMinutes = parseTimeMinutes(fallback, DEFAULT_START_MINUTES)
        val parsed = parseTimeMinutes(raw, fallbackMinutes)
        return formatTimeMinutes(parsed)
    }

    fun isWithinQuietHours(nowMinutes: Int, startMinutes: Int, endMinutes: Int): Boolean {
        if (startMinutes == endMinutes) return false
        return if (startMinutes < endMinutes) {
            nowMinutes in startMinutes until endMinutes
        } else {
            nowMinutes >= startMinutes || nowMinutes < endMinutes
        }
    }

    fun suppressionReason(prefs: NotificationPrefs, nowMinutes: Int): String? {
        if (prefs.muted) return "muted"
        if (!prefs.quietHoursEnabled) return null
        val start = parseTimeMinutes(prefs.quietStart, DEFAULT_START_MINUTES)
        val end = parseTimeMinutes(prefs.quietEnd, DEFAULT_END_MINUTES)
        return if (isWithinQuietHours(nowMinutes, start, end)) "quiet_hours" else null
    }

    fun shouldSuppress(prefs: NotificationPrefs, nowMinutes: Int): Boolean =
        suppressionReason(prefs, nowMinutes) != null
}

class NotificationPreferencesStore(context: Context) {
    private val prefs = context.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

    fun load(): NotificationPrefs {
        val muted = prefs.getBoolean(KEY_MUTED, false)
        val quietEnabled = prefs.getBoolean(KEY_QUIET_ENABLED, false)
        val quietStart = NotificationSchedule.normalizeTime(
            prefs.getString(KEY_QUIET_START, NotificationSchedule.DEFAULT_START),
            NotificationSchedule.DEFAULT_START,
        )
        val quietEnd = NotificationSchedule.normalizeTime(
            prefs.getString(KEY_QUIET_END, NotificationSchedule.DEFAULT_END),
            NotificationSchedule.DEFAULT_END,
        )
        return NotificationPrefs(
            muted = muted,
            quietHoursEnabled = quietEnabled,
            quietStart = quietStart,
            quietEnd = quietEnd,
        )
    }

    fun save(next: NotificationPrefs): NotificationPrefs {
        val normalized = NotificationPrefs(
            muted = next.muted,
            quietHoursEnabled = next.quietHoursEnabled,
            quietStart = NotificationSchedule.normalizeTime(
                next.quietStart,
                NotificationSchedule.DEFAULT_START,
            ),
            quietEnd = NotificationSchedule.normalizeTime(
                next.quietEnd,
                NotificationSchedule.DEFAULT_END,
            ),
        )
        prefs.edit()
            .putBoolean(KEY_MUTED, normalized.muted)
            .putBoolean(KEY_QUIET_ENABLED, normalized.quietHoursEnabled)
            .putString(KEY_QUIET_START, normalized.quietStart)
            .putString(KEY_QUIET_END, normalized.quietEnd)
            .apply()
        return normalized
    }

    fun updateFromJson(rawJson: String): NotificationPrefs {
        val current = load()
        val obj = try {
            JSONObject(rawJson)
        } catch (_: Exception) {
            return current
        }
        val next = NotificationPrefs(
            muted = if (obj.has("muted")) obj.optBoolean("muted", current.muted) else current.muted,
            quietHoursEnabled = if (obj.has("quietHoursEnabled")) {
                obj.optBoolean("quietHoursEnabled", current.quietHoursEnabled)
            } else {
                current.quietHoursEnabled
            },
            quietStart = if (obj.has("quietStart")) {
                obj.optString("quietStart", current.quietStart)
            } else {
                current.quietStart
            },
            quietEnd = if (obj.has("quietEnd")) {
                obj.optString("quietEnd", current.quietEnd)
            } else {
                current.quietEnd
            },
        )
        return save(next)
    }

    fun currentMinutesOfDay(): Int {
        val cal = Calendar.getInstance()
        return cal.get(Calendar.HOUR_OF_DAY) * 60 + cal.get(Calendar.MINUTE)
    }

    fun suppressionReasonNow(): String? =
        NotificationSchedule.suppressionReason(load(), currentMinutesOfDay())

    fun isSuppressedNow(): Boolean = suppressionReasonNow() != null

    fun toJson(): String {
        val current = load()
        val reason = NotificationSchedule.suppressionReason(current, currentMinutesOfDay())
        return JSONObject().apply {
            put("muted", current.muted)
            put("quietHoursEnabled", current.quietHoursEnabled)
            put("quietStart", current.quietStart)
            put("quietEnd", current.quietEnd)
            put("suppressedNow", reason != null)
            put("suppressionReason", reason ?: JSONObject.NULL)
        }.toString()
    }

    companion object {
        private const val PREFS_NAME = "workfort_notification_prefs"
        private const val KEY_MUTED = "muted"
        private const val KEY_QUIET_ENABLED = "quiet_hours_enabled"
        private const val KEY_QUIET_START = "quiet_start"
        private const val KEY_QUIET_END = "quiet_end"
    }
}
