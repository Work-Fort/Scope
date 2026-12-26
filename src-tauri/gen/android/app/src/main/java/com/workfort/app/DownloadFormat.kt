package com.workfort.app

import java.util.Locale

/**
 * Texts and MIME types of download notifications (`MediaDownloadService`).
 * Plain Kotlin, no Android types, so JVM unit tests cover it.
 */
object DownloadFormat {
    const val APK_MIME = "application/vnd.android.package-archive"
    private const val GENERIC_MIME = "application/octet-stream"

    /** Android 10 (API 29): first version that writes the shared Downloads folder. */
    const val SHARED_DOWNLOADS_SDK = 29

    /** `142 MB`, `1.5 GB`, `812 KB`, `12 B` (decimal units, like Android's Files app). */
    fun humanBytes(bytes: Long): String = human(bytes, oneDecimalBelow = 10.0)

    /**
     * `18.4 MB/s`, `812 KB/s`, `12 B/s`; null when there is no speed to show.
     * One decimal more than sizes, so a changing speed is visible.
     */
    fun humanSpeed(bytesPerSec: Long?): String? =
        bytesPerSec?.takeIf { it > 0 }?.let { "${human(it, oneDecimalBelow = 99.95)}/s" }

    private fun human(bytes: Long, oneDecimalBelow: Double): String {
        if (bytes < 1000) return "${maxOf(bytes, 0)} B"
        val units = arrayOf("KB", "MB", "GB", "TB")
        var value = bytes / 1000.0
        var unit = 0
        while (value >= 999.5 && unit < units.lastIndex) {
            value /= 1000.0
            unit++
        }
        return if (value < oneDecimalBelow) {
            String.format(Locale.ROOT, "%.1f %s", value, units[unit])
        } else {
            String.format(Locale.ROOT, "%.0f %s", value, units[unit])
        }
    }

    /** Whole percent done, or null when the size is unknown. */
    fun percent(downloaded: Long, total: Long?): Int? {
        if (total == null || total <= 0) return null
        return (downloaded.coerceIn(0, total) * 100 / total).toInt()
    }

    /** `33% • 142 MB / 424 MB`, or `142 MB` when the size is unknown. */
    fun progressText(downloaded: Long, total: Long?): String {
        val pct = percent(downloaded, total) ?: return humanBytes(downloaded)
        return "$pct% • ${humanBytes(downloaded)} / ${humanBytes(total!!)}"
    }

    /** Where the file goes, while it downloads. */
    fun savingTo(sdk: Int): String =
        if (sdk >= SHARED_DOWNLOADS_SDK) "Saving to Downloads" else "Saving to app Downloads"

    /** Where the file went, once done. */
    fun savedTo(sdk: Int): String =
        if (sdk >= SHARED_DOWNLOADS_SDK) "Saved to Downloads" else "Saved to app Downloads"

    /**
     * Second line of the progress notification:
     * `33% • 142 MB / 424 MB • 18.4 MB/s • Saving to Downloads`.
     */
    fun progressBody(downloaded: Long, total: Long?, bytesPerSec: Long?, sdk: Int): String =
        if (downloaded <= 0 && total == null) {
            savingTo(sdk)
        } else {
            listOfNotNull(progressText(downloaded, total), humanSpeed(bytesPerSec), savingTo(sdk))
                .joinToString(" • ")
        }

    /** Title of a download whose name is not known yet. */
    fun titleOf(name: String?): String = name?.takeIf { it.isNotBlank() } ?: "Downloading file"

    /** Failure text: `Download failed: Link expired`. */
    fun failureBody(reason: String): String =
        if (reason.isBlank()) "Download failed" else "Download failed: $reason"

    /**
     * Whether tapping a finished download may open the file itself. Android's installer
     * silently refuses a package from an app that doesn't declare the install permission
     * (Google Play builds), so there the tap leads to the Downloads list instead.
     */
    fun opensDirectly(mimeType: String, declaresInstall: Boolean): Boolean =
        mimeType != APK_MIME || declaresInstall

    /**
     * MIME type of a saved file: the server's `Content-Type` when it is specific,
     * else the extension's ([extensionLookup], e.g. `MimeTypeMap`). `.apk` is
     * always the package archive type so the installer opens it.
     */
    fun resolveMime(name: String, serverType: String?, extensionLookup: (String) -> String?): String {
        val ext = name.substringAfterLast('.', "").lowercase(Locale.ROOT)
        if (ext == "apk") return APK_MIME
        val server = serverType
            ?.substringBefore(';')
            ?.trim()
            ?.lowercase(Locale.ROOT)
            ?.takeIf { it.contains('/') && it != GENERIC_MIME && it != "binary/octet-stream" }
        if (server != null) return server
        if (ext.isEmpty()) return GENERIC_MIME
        return extensionLookup(ext) ?: GENERIC_MIME
    }
}
