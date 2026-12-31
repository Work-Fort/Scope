package com.workfort.app

import android.content.Context
import android.content.SharedPreferences
import org.json.JSONObject
import java.util.Calendar
import java.util.Locale

data class NotificationPrefs(
    val muted: Boolean = false,
    val quietHoursEnabled: Boolean = false,
    val quietStart: String = NotificationSchedule.DEFAULT_START,
    val quietEnd: String = NotificationSchedule.DEFAULT_END,
    /** Critical notifications still alert while [muted]. */
    val criticalWhileMuted: Boolean = false,
    /** Seconds between reminders of an unread critical notification; 0 = off. */
    val criticalRepeatSeconds: Int = NotificationSchedule.DEFAULT_CRITICAL_REPEAT_SECONDS,
    /** Blink the rear camera flash for critical notifications. */
    val criticalFlash: Boolean = false,
    /** Only the app's own connection to the fort: no wakes through Google or the push relay. */
    val directNotifications: Boolean = false,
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
    const val DEFAULT_CRITICAL_REPEAT_SECONDS = 90
    const val CRITICAL_REPEAT_STEP_SECONDS = 30
    const val MAX_CRITICAL_REPEAT_SECONDS = 3600

    /** Clamps to 0..3600 and rounds to the nearest 30 seconds. */
    fun normalizeCriticalRepeat(seconds: Int): Int {
        val step = CRITICAL_REPEAT_STEP_SECONDS
        return (seconds.coerceIn(0, MAX_CRITICAL_REPEAT_SECONDS) + step / 2) / step * step
    }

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

    /**
     * Like [suppressionReason] for one notification: a critical one ignores quiet hours,
     * and also the mute when the user allowed that.
     */
    fun suppressionReason(prefs: NotificationPrefs, nowMinutes: Int, critical: Boolean): String? = when {
        !critical -> suppressionReason(prefs, nowMinutes)
        prefs.muted && !prefs.criticalWhileMuted -> "muted"
        else -> null
    }

    fun shouldSuppress(prefs: NotificationPrefs, nowMinutes: Int): Boolean =
        suppressionReason(prefs, nowMinutes) != null
}

class NotificationPreferencesStore internal constructor(private val prefs: SharedPreferences) {
    constructor(context: Context) :
        this(context.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE))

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
            criticalWhileMuted = prefs.getBoolean(KEY_CRITICAL_WHILE_MUTED, false),
            criticalRepeatSeconds = NotificationSchedule.normalizeCriticalRepeat(
                prefs.getInt(KEY_CRITICAL_REPEAT, NotificationSchedule.DEFAULT_CRITICAL_REPEAT_SECONDS),
            ),
            criticalFlash = prefs.getBoolean(KEY_CRITICAL_FLASH, false),
            directNotifications = prefs.getBoolean(KEY_DIRECT, false),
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
            criticalWhileMuted = next.criticalWhileMuted,
            criticalRepeatSeconds = NotificationSchedule.normalizeCriticalRepeat(next.criticalRepeatSeconds),
            criticalFlash = next.criticalFlash,
            directNotifications = next.directNotifications,
        )
        prefs.edit()
            .putBoolean(KEY_MUTED, normalized.muted)
            .putBoolean(KEY_QUIET_ENABLED, normalized.quietHoursEnabled)
            .putString(KEY_QUIET_START, normalized.quietStart)
            .putString(KEY_QUIET_END, normalized.quietEnd)
            .putBoolean(KEY_CRITICAL_WHILE_MUTED, normalized.criticalWhileMuted)
            .putInt(KEY_CRITICAL_REPEAT, normalized.criticalRepeatSeconds)
            .putBoolean(KEY_CRITICAL_FLASH, normalized.criticalFlash)
            .putBoolean(KEY_DIRECT, normalized.directNotifications)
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
            criticalWhileMuted = obj.optBoolean("criticalWhileMuted", current.criticalWhileMuted),
            criticalRepeatSeconds = obj.optInt("criticalRepeatSeconds", current.criticalRepeatSeconds),
            criticalFlash = obj.optBoolean("criticalFlash", current.criticalFlash),
            directNotifications = obj.optBoolean("directNotifications", current.directNotifications),
        )
        return save(next)
    }

    fun currentMinutesOfDay(): Int {
        val cal = Calendar.getInstance()
        return cal.get(Calendar.HOUR_OF_DAY) * 60 + cal.get(Calendar.MINUTE)
    }

    fun suppressionReasonNow(critical: Boolean = false): String? =
        NotificationSchedule.suppressionReason(load(), currentMinutesOfDay(), critical)

    fun isSuppressedNow(): Boolean = suppressionReasonNow() != null

    fun toJson(): String {
        val current = load()
        val reason = NotificationSchedule.suppressionReason(current, currentMinutesOfDay())
        return JSONObject().apply {
            put("muted", current.muted)
            put("quietHoursEnabled", current.quietHoursEnabled)
            put("quietStart", current.quietStart)
            put("quietEnd", current.quietEnd)
            put("criticalWhileMuted", current.criticalWhileMuted)
            put("criticalRepeatSeconds", current.criticalRepeatSeconds)
            put("criticalFlash", current.criticalFlash)
            put("directNotifications", current.directNotifications)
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
        private const val KEY_CRITICAL_WHILE_MUTED = "critical_while_muted"
        private const val KEY_CRITICAL_REPEAT = "critical_repeat_seconds"
        private const val KEY_CRITICAL_FLASH = "critical_flash"
        private const val KEY_DIRECT = "direct_notifications"
    }
}
