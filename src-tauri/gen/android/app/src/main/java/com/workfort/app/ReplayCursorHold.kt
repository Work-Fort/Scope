package com.workfort.app

/**
 * Pure-Kotlin bookkeeping of the critical notifications that must not move the replay
 * cursor (`?since=`) yet. One per connection.
 *
 * Critical notifications skip the subscribe `delay`, so they overtake earlier ones the
 * service still holds back. Moving the cursor to a critical one at once would drop those:
 * they arrive with a lower id, or are not replayed after a reconnect. So it waits until
 * they must have arrived: until a ping sent after the delay is answered, since frames
 * arrive in order. A later non-critical notification proves the same.
 *
 * [handled] are the critical ones an earlier connection left above the cursor. They are
 * replayed, and must not alert again.
 *
 * Times are milliseconds of one monotonic clock, passed in by the caller. Pings are sent
 * on the main thread and frames read on the socket's, hence the locking.
 */
class ReplayCursorHold(
    handled: Set<Long> = emptySet(),
    private val holdMs: Long = (NotificationProtocol.DEFAULT_DELAY_SEC + SLACK_SEC) * 1000L,
) {
    /** [releaseAt] is `null` until this connection delivers it; [ping] is the first one sent after that time. */
    private class Held(var releaseAt: Long? = null, var ping: Long? = null)

    private val held = LinkedHashMap<Long, Held>().apply { handled.forEach { put(it, Held()) } }
    private var pings = 0L
    private var pongs = 0L

    @get:Synchronized
    val ids: Set<Long> get() = held.keys.toSet()

    /** A critical notification arrived. `false` if it was handled before. */
    @Synchronized
    fun hold(id: Long, now: Long): Boolean {
        val known = held[id]
        val entry = known ?: Held().also { held[id] = it }
        if (entry.releaseAt == null) entry.releaseAt = now + holdMs
        return known == null
    }

    /** Call before sending the ping, so its answer can't come first. */
    @Synchronized
    fun pingSent(now: Long) {
        pings++
        for (entry in held.values) {
            val releaseAt = entry.releaseAt ?: continue
            if (entry.ping == null && releaseAt <= now) entry.ping = pings
        }
    }

    /** The id the cursor may move to now, if any. */
    @Synchronized
    fun pongReceived(): Long? {
        // One that answers no ping of ours proves nothing.
        pongs = minOf(pongs + 1, pings)
        return held.filterValues { entry -> entry.ping?.let { it <= pongs } ?: false }.keys.maxOrNull()
    }

    /** The cursor moved to [cursor], which now covers everything up to it. */
    @Synchronized
    fun release(cursor: Long) {
        held.keys.removeAll { it <= cursor }
    }

    companion object {
        /** Time on top of the subscribe delay for the service to send what is due. */
        private const val SLACK_SEC = 5
    }
}
