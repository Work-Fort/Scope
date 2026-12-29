package com.workfort.app

import android.content.Context
import android.util.Log
import java.io.File

/**
 * Removes data left behind by the retired built-in on-device dictation
 * (downloaded Whisper models under `files/whisper` and its preferences).
 * Best effort and off the main thread: nothing fails if it is already gone.
 */
object LegacyDictationCleanup {
    private const val TAG = "WorkFortCleanup"
    private const val MODEL_DIR = "whisper"
    private const val PREFS_NAME = "workfort_whisper"

    fun run(context: Context) {
        val appContext = context.applicationContext
        Thread({
            try {
                val dir = File(appContext.filesDir, MODEL_DIR)
                if (dir.exists() && !dir.deleteRecursively()) {
                    Log.w(TAG, "Could not fully remove legacy Whisper model dir")
                }
                appContext.deleteSharedPreferences(PREFS_NAME)
            } catch (e: Exception) {
                Log.w(TAG, "Legacy dictation cleanup failed", e)
            }
        }, "legacy-dictation-cleanup").apply { isDaemon = true }.start()
    }
}
