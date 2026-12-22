package com.workfort.app

/**
 * State of the downloads Rust reports (`media_download.rs`), by Rust's id.
 * Not thread-safe: `MediaDownloadCenter` serialises calls. Plain Kotlin, so
 * JVM unit tests cover the transitions.
 */
class DownloadTracker {
    enum class Status { ACTIVE, PUBLISHING, DONE, FAILED, CANCELLED }

    data class Entry(
        val id: String,
        val name: String? = null,
        val downloaded: Long = 0,
        val total: Long? = null,
        /** Smoothed speed; null while not measured, reconnecting or stalled. */
        val bytesPerSec: Long? = null,
        val status: Status = Status.ACTIVE,
        val reason: String = "",
        val retryable: Boolean = false,
        /** When the download started, to pick the oldest as the service's notification. */
        val order: Long = 0,
    ) {
        /** Still holds the foreground service (transfer or copy to Downloads). */
        val isRunning: Boolean get() = status == Status.ACTIVE || status == Status.PUBLISHING
    }

    private val entries = LinkedHashMap<String, Entry>()
    private var counter = 0L

    fun get(id: String): Entry? = entries[id]

    /** A new download. Starting a known id again (Rust never does) resets it. */
    fun start(id: String): Entry = put(Entry(id = id, order = counter++))

    fun named(id: String, name: String): Entry? = update(id) { it.copy(name = name) }

    /** Ignored once the download ended (a late update must not revive it). */
    fun progress(id: String, downloaded: Long, total: Long?, bytesPerSec: Long? = null): Entry? = update(id) {
        if (it.status != Status.ACTIVE) {
            it
        } else {
            // Unlike the size, a missing speed is news: the old one no longer holds.
            it.copy(downloaded = downloaded, total = total ?: it.total, bytesPerSec = bytesPerSec)
        }
    }

    /** The transfer ended; the file is being copied to Downloads. */
    fun publishing(id: String): Entry? = update(id) {
        if (it.status != Status.ACTIVE) it else it.copy(status = Status.PUBLISHING)
    }

    fun done(id: String, name: String): Entry? = end(id) {
        it.copy(status = Status.DONE, name = name)
    }

    fun failed(id: String, name: String?, reason: String, retryable: Boolean): Entry? = end(id) {
        it.copy(
            status = Status.FAILED,
            name = name?.takeIf { n -> n.isNotBlank() } ?: it.name,
            reason = reason,
            retryable = retryable,
        )
    }

    fun cancelled(id: String): Entry? = end(id) { it.copy(status = Status.CANCELLED) }

    /** Forgets an ended download (its notification was replaced or dismissed). */
    fun remove(id: String) {
        entries.remove(id)
    }

    fun running(): List<Entry> = entries.values.filter { it.isRunning }.sortedBy { it.order }

    /** The download whose notification keeps the service in the foreground. */
    fun lead(): Entry? = running().firstOrNull()

    fun hasRunning(): Boolean = entries.values.any { it.isRunning }

    private fun put(e: Entry): Entry {
        entries[e.id] = e
        return e
    }

    private fun update(id: String, change: (Entry) -> Entry): Entry? {
        val e = entries[id] ?: return null
        return put(change(e))
    }

    /** Ends a running download; an ended one keeps its first outcome. */
    private fun end(id: String, change: (Entry) -> Entry): Entry? {
        val e = entries[id] ?: return null
        if (!e.isRunning) return null
        return put(change(e))
    }
}
