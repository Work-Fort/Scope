package com.workfort.app

/**
 * Notification ids and PendingIntent request codes of downloads, by Rust's id.
 *
 * Progress and outcome (done or failed) never share a notification: Android may
 * drop an update that follows the previous one too quickly, or apply it before the
 * foreground service let go of the id, and the progress would stay forever.
 *
 * Plain Kotlin, so JVM unit tests cover it. Sharkfin uses 1001, 1002 and 10,000+.
 */
object DownloadNotificationIds {
    private const val PROGRESS_BASE = 2_000_000
    private const val STATUS_BASE = 3_000_000
    private const val SPAN = 1_000_000L

    /** For the service when it starts after its last download ended; no download has it. */
    const val SERVICE_PLACEHOLDER = 4_000_000

    /** Request code of the intent that opens the app. */
    const val OPEN_APP_REQUEST = 4_000_000

    /** The running transfer, on `CHANNEL_PROGRESS`. */
    fun progress(id: String): Int = PROGRESS_BASE + offset(id)

    /** The completion or failure, on `CHANNEL_STATUS`. */
    fun status(id: String): Int = STATUS_BASE + offset(id)

    /** Cancel sits on the progress notification. */
    fun cancelRequest(id: String): Int = progress(id)

    /** Retry sits on the failure notification. */
    fun retryRequest(id: String): Int = status(id)

    /** Tapping the completion notification opens the file. */
    fun openRequest(id: String): Int = status(id)

    private fun offset(id: String): Int = Math.floorMod(id.toLongOrNull() ?: 0L, SPAN).toInt()
}
