package com.workfort.app

/**
 * Pure-Kotlin bookkeeping of the critical notifications that are still in the tray,
 * and of when their reminder is due. Times are milliseconds of one monotonic clock,
 * passed in by the caller. Not thread safe: [SharkfinNotificationService] locks it.
 */
class CriticalRepeat<T>(intervalSeconds: Int) {
    /** One pending critical notification; [payload] is what a reminder posts again. */
    data class Entry<T>(
        val notifId: Int,
        val service: String,
        val channel: String?,
        val messageId: Long,
        val payload: T,
    )

    private val pending = ArrayList<Entry<T>>()
    private var intervalMs = intervalSeconds * 1000L
    private var dueAt: Long? = null

    val isEmpty: Boolean get() = pending.isEmpty()

    /** A critical notification was just posted (and alerted): the next reminder is one interval away. */
    fun add(entry: Entry<T>, now: Long) {
        pending.removeAll { it.notifId == entry.notifId }
        pending.add(entry)
        restart(now)
    }

    /** Applies a changed reminder interval (0 = off), counted from [now]. */
    fun setInterval(seconds: Int, now: Long) {
        val next = seconds * 1000L
        if (next == intervalMs) return
        intervalMs = next
        restart(now)
    }

    /** The newest pending notification if a reminder is due, which also schedules the next; else `null`. */
    fun poll(now: Long): Entry<T>? {
        val due = dueAt ?: return null
        if (now < due) return null
        restart(now)
        return pending.lastOrNull()
    }

    /** Milliseconds until the next reminder; `null` when none is due (nothing pending, or turned off). */
    fun delayMs(now: Long): Long? = dueAt?.let { (it - now).coerceAtLeast(0L) }

    /** The upstream message was read elsewhere: everything of [channel] up to [upToId] is done. */
    fun dismissChannel(service: String, channel: String, upToId: Long): List<Int> =
        remove { it.service == service && it.channel == channel && it.messageId in 1..upToId }

    /** One message was opened or dismissed, by its upstream id. */
    fun dismissMessage(service: String, messageId: Long): List<Int> =
        remove { messageId > 0L && it.service == service && it.messageId == messageId }

    /** One tray notification was tapped or swiped away. */
    fun dismissNotification(notifId: Int): List<Int> = remove { it.notifId == notifId }

    /** Everything of the services that [gone] names. */
    fun dismissServices(gone: (String) -> Boolean): List<Int> = remove { gone(it.service) }

    fun clear(): List<Int> = remove { true }

    private fun remove(match: (Entry<T>) -> Boolean): List<Int> {
        val gone = pending.filter(match)
        pending.removeAll(gone)
        if (pending.isEmpty()) dueAt = null
        return gone.map { it.notifId }
    }

    private fun restart(now: Long) {
        dueAt = if (pending.isEmpty() || intervalMs <= 0L) null else now + intervalMs
    }
}
