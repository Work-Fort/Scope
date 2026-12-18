package com.workfort.app

import android.util.Log

/**
 * Cancel and Retry of downloads, implemented in Rust (`media_download.rs`,
 * `Java_com_workfort_app_MediaDownloadNative_*`). The library is loaded by
 * the Tauri activity; calls before that (or in JVM tests) report false.
 */
object MediaDownloadNative {
    private const val TAG = "MediaDownloadNative"

    @JvmStatic private external fun cancel(id: String): Boolean
    @JvmStatic private external fun retry(id: String): Boolean
    @JvmStatic private external fun cancelAll(): Int

    /** Asks Rust to stop download [id]; false if it is not running. */
    fun requestCancel(id: String): Boolean = safely { cancel(id) } ?: false

    /** Asks Rust to start failed download [id] again; false if it is forgotten. */
    fun requestRetry(id: String): Boolean = safely { retry(id) } ?: false

    /** Stops every running download (Android timed the service out). */
    fun requestCancelAll(): Int = safely { cancelAll() } ?: 0

    private fun <T> safely(call: () -> T): T? = try {
        call()
    } catch (e: UnsatisfiedLinkError) {
        Log.w(TAG, "native downloads unavailable")
        null
    }
}
