package com.workfort.app

import android.content.Intent

/** Rules for `workfort://` intents delivered to [MainActivity]. */
object IncomingIntents {
    /**
     * True for an intent re-delivered from Recents (the original launch intent,
     * e.g. an old notification route after a crash) rather than a fresh launch.
     */
    fun isReplayed(flags: Int): Boolean =
        (flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) != 0
}
