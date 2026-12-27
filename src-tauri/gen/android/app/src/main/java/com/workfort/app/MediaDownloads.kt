package com.workfort.app

import android.content.ContentValues
import android.content.Context
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.provider.MediaStore
import android.util.Log
import android.webkit.MimeTypeMap
import androidx.annotation.RequiresApi
import androidx.core.content.FileProvider
import java.io.File
import java.io.IOException

/**
 * Moves files that Rust saved from the media proxy (`media_download.rs`) from
 * the app's cache to the Downloads folder.
 */
object MediaDownloads {
    /** A file in Downloads: shown name, shareable `content://` address, MIME type. */
    data class Published(val name: String, val uri: Uri, val mimeType: String)

    private const val TAG = "MediaDownloads"

    /** Where Rust stages files; must match `ANDROID_STAGING_DIR`. */
    private const val STAGING_DIR = "media-downloads"

    /** 64 KiB: large files (APKs of hundreds of MB) copy with fewer syscalls. */
    private const val COPY_BUFFER_SIZE = 64 * 1024

    /**
     * Publishes [path]; [serverType] is the server's `Content-Type` (may be
     * empty). Deletes the staged file either way.
     */
    @Throws(IOException::class)
    fun publish(context: Context, path: String, serverType: String?): Published {
        val staging = File(context.cacheDir, STAGING_DIR).canonicalFile
        val file = File(path).canonicalFile
        // Only files Rust staged; never other app data.
        if (file.parentFile != staging || !file.isFile) {
            throw IOException("not a staged download")
        }
        try {
            val mime = mimeType(file.name, serverType)
            return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                publishToMediaStore(context, file, mime)
            } else {
                publishToAppDownloads(context, file, mime)
            }
        } finally {
            file.delete()
        }
    }

    private fun mimeType(name: String, serverType: String?): String =
        DownloadFormat.resolveMime(name, serverType) { ext ->
            MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext)
        }


    /** Android 10+: the shared Downloads folder, no permission needed. */
    @RequiresApi(Build.VERSION_CODES.Q)
    private fun publishToMediaStore(context: Context, file: File, mime: String): Published {
        val resolver = context.contentResolver
        val values = ContentValues().apply {
            put(MediaStore.Downloads.DISPLAY_NAME, file.name)
            put(MediaStore.Downloads.MIME_TYPE, mime)
            put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS)
            put(MediaStore.Downloads.IS_PENDING, 1)
        }
        val uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
            ?: throw IOException("MediaStore refused the file")
        try {
            val out = resolver.openOutputStream(uri) ?: throw IOException("no output stream")
            out.use { output -> file.inputStream().use { it.copyTo(output, COPY_BUFFER_SIZE) } }
            values.clear()
            values.put(MediaStore.Downloads.IS_PENDING, 0)
            resolver.update(uri, values, null, null)
        } catch (e: Throwable) {
            resolver.delete(uri, null, null)
            throw IOException("could not write the file", e)
        }
        // MediaStore may have renamed it ("a (1).apk") to avoid a clash.
        // The file is already there, so a failed look-up only costs the exact name.
        val shown = runCatching {
            resolver.query(uri, arrayOf(MediaStore.Downloads.DISPLAY_NAME), null, null, null)
                ?.use { c -> if (c.moveToFirst()) c.getString(0) else null }
        }.getOrNull() ?: file.name
        return Published(shown, uri, mime)
    }

    /**
     * Android 7–9: writing the shared Downloads folder needs a storage
     * permission, so the file goes to the app's own Downloads folder.
     */
    private fun publishToAppDownloads(context: Context, file: File, mime: String): Published {
        val dir = context.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS)
            ?: throw IOException("no Downloads folder")
        dir.mkdirs()
        val target = uniqueFile(dir, file.name)
        file.copyTo(target)
        // `file_paths.xml`: external-files-path "downloads".
        val uri = FileProvider.getUriForFile(context, "${context.packageName}.fileprovider", target)
        return Published(target.name, uri, mime)
    }

    private fun uniqueFile(dir: File, name: String): File {
        val stem = name.substringBeforeLast('.', name)
        val ext = if (name.contains('.') && !name.startsWith('.')) ".${name.substringAfterLast('.')}" else ""
        var candidate = File(dir, name)
        var n = 1
        while (candidate.exists() && n < 1000) {
            candidate = File(dir, "$stem ($n)$ext")
            n++
        }
        return candidate
    }

    fun logFailure(e: Throwable) {
        // The message names no address; the path stays out of the log.
        Log.w(TAG, "download failed: ${e.javaClass.simpleName}")
    }
}
