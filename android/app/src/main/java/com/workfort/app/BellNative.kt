package com.workfort.app

import android.util.Log

/**
 * Hands notification and dismiss frames to the shell's bell, implemented in Go
 * (`go/scope/cmd/scope-android`, `Java_com_workfort_app_BellNative_applyFrame`).
 */
object BellNative {
    private const val TAG = "BellNative"

    @JvmStatic private external fun applyFrame(fort: String, service: String, frame: String): Boolean

    @JvmStatic private external fun markRead(fort: String, service: String, sourceId: Long): Boolean

    /** The service also runs without the activity, which otherwise loads the library. */
    private val loaded: Boolean by lazy {
        try {
            System.loadLibrary("workfort_lib")
            true
        } catch (e: UnsatisfiedLinkError) {
            Log.w(TAG, "native library unavailable")
            false
        }
    }

    /**
     * Stores [frame] of [service]'s stream at [fort] and updates the bell if the shell shows
     * that fort. "" is the one that the shell shows.
     * Blocks on the database: call it off the main thread. `false` if not stored.
     */
    fun apply(fort: String, service: String, frame: String): Boolean {
        if (!loaded) return false
        return try {
            applyFrame(fort, service, frame)
        } catch (e: UnsatisfiedLinkError) {
            Log.w(TAG, "bell unavailable")
            false
        }
    }

    /**
     * Marks the notification of [service]'s message [sourceId] at [fort] read, and updates the
     * bell if the shell shows that fort. Blocks on the database: call it off the main thread.
     */
    fun read(fort: String, service: String, sourceId: Long): Boolean {
        if (!loaded) return false
        return try {
            markRead(fort, service, sourceId)
        } catch (e: UnsatisfiedLinkError) {
            Log.w(TAG, "bell unavailable")
            false
        }
    }
}
