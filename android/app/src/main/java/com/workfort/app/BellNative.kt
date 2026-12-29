package com.workfort.app

import android.content.Context
import android.util.Log
import java.io.File

/**
 * Hands notification and dismiss frames to the shell's bell, implemented in Go
 * (`go/scope/cmd/scope-android`, `Java_com_workfort_app_BellNative_applyFrame`).
 */
object BellNative {
    private const val TAG = "BellNative"

    /** The same file as in [GoHost]. */
    private const val DB_NAME = "scope.db"

    @JvmStatic private external fun applyFrame(db: String, service: String, frame: String): Boolean

    @JvmStatic private external fun markRead(db: String, service: String, sourceId: Long): Boolean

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
     * Stores [frame] of [service]'s stream and updates the bell if the shell runs.
     * Blocks on the database: call it off the main thread. `false` if not stored.
     */
    fun apply(context: Context, service: String, frame: String): Boolean {
        if (!loaded) return false
        return try {
            applyFrame(File(context.dataDir, DB_NAME).path, service, frame)
        } catch (e: UnsatisfiedLinkError) {
            Log.w(TAG, "bell unavailable")
            false
        }
    }

    /**
     * Marks the notification of [service]'s message [sourceId] read, and updates the bell
     * if the shell runs. Blocks on the database: call it off the main thread.
     */
    fun markRead(context: Context, service: String, sourceId: Long): Boolean {
        if (!loaded) return false
        return try {
            markRead(File(context.dataDir, DB_NAME).path, service, sourceId)
        } catch (e: UnsatisfiedLinkError) {
            Log.w(TAG, "bell unavailable")
            false
        }
    }
}
