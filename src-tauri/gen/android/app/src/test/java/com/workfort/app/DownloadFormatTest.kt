package com.workfort.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class DownloadFormatTest {
    private val ext = mapOf("png" to "image/png", "pdf" to "application/pdf", "apk" to "wrong/type")
    private fun mime(name: String, server: String?) = DownloadFormat.resolveMime(name, server) { ext[it] }

    @Test
    fun formatsBytesInDecimalUnits() {
        assertEquals("0 B", DownloadFormat.humanBytes(0))
        assertEquals("999 B", DownloadFormat.humanBytes(999))
        assertEquals("1.0 KB", DownloadFormat.humanBytes(1000))
        assertEquals("812 KB", DownloadFormat.humanBytes(812_000))
        assertEquals("142 MB", DownloadFormat.humanBytes(142_000_000))
        assertEquals("424 MB", DownloadFormat.humanBytes(424_300_000))
        assertEquals("1.0 MB", DownloadFormat.humanBytes(999_999))
        assertEquals("1.5 GB", DownloadFormat.humanBytes(1_500_000_000))
    }

    @Test
    fun percentIsBoundedAndNullWhenUnknown() {
        assertEquals(33, DownloadFormat.percent(142, 424))
        assertEquals(0, DownloadFormat.percent(0, 10))
        assertEquals(100, DownloadFormat.percent(20, 10))
        assertNull(DownloadFormat.percent(5, null))
        assertNull(DownloadFormat.percent(5, 0))
    }

    @Test
    fun progressTextShowsPercentAndSizes() {
        assertEquals("33% • 142 MB / 424 MB", DownloadFormat.progressText(142_000_000, 424_000_000))
        assertEquals("142 MB", DownloadFormat.progressText(142_000_000, null))
    }

    @Test
    fun notificationsNameTheDestination() {
        assertEquals("Saving to Downloads", DownloadFormat.savingTo(29))
        assertEquals("Saving to app Downloads", DownloadFormat.savingTo(28))
        assertEquals("Saved to Downloads", DownloadFormat.savedTo(34))
        assertEquals("Saved to app Downloads", DownloadFormat.savedTo(24))
        assertEquals(
            "33% • 142 MB / 424 MB • Saving to Downloads",
            DownloadFormat.progressBody(142_000_000, 424_000_000, 35),
        )
        assertEquals("Saving to app Downloads", DownloadFormat.progressBody(0, null, 26))
        assertEquals("Downloading file", DownloadFormat.titleOf(null))
        assertEquals("Downloading file", DownloadFormat.titleOf(" "))
        assertEquals("a.apk", DownloadFormat.titleOf("a.apk"))
        assertEquals("Download failed: Link expired", DownloadFormat.failureBody("Link expired"))
        assertEquals("Download failed", DownloadFormat.failureBody(""))
    }

    @Test
    fun apkIsAlwaysAPackageArchive() {
        assertEquals(DownloadFormat.APK_MIME, mime("WorkFort.apk", "application/octet-stream"))
        assertEquals(DownloadFormat.APK_MIME, mime("WorkFort.APK", null))
        assertEquals(DownloadFormat.APK_MIME, mime("WorkFort.apk", "application/zip"))
    }

    @Test
    fun specificServerTypeWinsOverTheExtension() {
        assertEquals("image/webp", mime("a.png", "image/webp"))
        assertEquals("text/plain", mime("notes", "Text/Plain; charset=utf-8"))
    }

    @Test
    fun genericServerTypeFallsBackToTheExtension() {
        assertEquals("image/png", mime("a.png", "application/octet-stream"))
        assertEquals("application/pdf", mime("a.PDF", ""))
        assertEquals("application/pdf", mime("a.pdf", null))
        assertEquals("application/octet-stream", mime("a.unknown", null))
        assertEquals("application/octet-stream", mime("noext", "application/octet-stream"))
        assertEquals("application/octet-stream", mime("noext", "garbage"))
    }
}
