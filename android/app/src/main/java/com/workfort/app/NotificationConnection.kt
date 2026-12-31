// SPDX-License-Identifier: Apache-2.0
package com.workfort.app

import android.app.Activity
import android.app.Application
import android.content.Context
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.util.Log

/** How [SharkfinNotificationService] may run now. */
enum class ConnectionMode {
    /** All the time, as a foreground service with its lasting notification. */
    ALWAYS,

    /** While the app is open, without that notification. */
    WHILE_OPEN,

    /** Not at all: pushes wake the app. */
    OFF;

    companion object {
        /**
         * [pushed]: wakes cover chat and sudo requests of the fort whose streams the service has.
         * [directOnly]: the user wants no pushes, so the connection has to stay.
         */
        fun of(pushed: Boolean, open: Boolean, directOnly: Boolean): ConnectionMode = when {
            directOnly || !pushed -> ALWAYS
            open -> WHILE_OPEN
            else -> OFF
        }
    }
}

/**
 * Chooses the [ConnectionMode] and changes to it when the app is opened or left, and when a grant
 * for pushes comes or goes, or the user turns pushes off or on. Builds without push always have [ConnectionMode.ALWAYS].
 */
object NotificationConnection {
    private const val TAG = "NotificationConnection"

    /** The user may only be in another window for a moment, such as the browser's for a sign-in. */
    private const val LEAVE_MS = 5_000L

    private val main = Handler(Looper.getMainLooper())
    private var started = 0

    /** Whether one of the app's windows is visible, or was a moment ago. */
    @Volatile private var open = false

    fun mode(): ConnectionMode = ConnectionMode.of(StorePush.covered(), open, directOnly())

    private fun directOnly(): Boolean =
        WorkFortApp.instance?.let { NotificationPreferencesStore(it).load().directNotifications } ?: false

    fun watch(app: Application) {
        if (!StorePush.AVAILABLE) return
        val leave = Runnable {
            open = false
            update(app)
            // What the streams didn't get to hand over.
            StorePush.left()
        }
        app.registerActivityLifecycleCallbacks(
            object : Application.ActivityLifecycleCallbacks {
                override fun onActivityStarted(activity: Activity) {
                    main.removeCallbacks(leave)
                    if (started++ > 0 || open) return
                    open = true
                    update(app)
                }

                override fun onActivityStopped(activity: Activity) {
                    if (--started == 0) main.postDelayed(leave, LEAVE_MS)
                }

                override fun onActivityCreated(activity: Activity, state: Bundle?) {}
                override fun onActivityResumed(activity: Activity) {}
                override fun onActivityPaused(activity: Activity) {}
                override fun onActivitySaveInstanceState(activity: Activity, state: Bundle) {}
                override fun onActivityDestroyed(activity: Activity) {}
            },
        )
    }

    /** Starts, changes or stops the service if it doesn't run as it should. From any thread. */
    fun update(context: Context) {
        if (!StorePush.AVAILABLE) return
        val app = context.applicationContext
        main.post {
            val mode = mode()
            if (mode == ConnectionMode.OFF) {
                if (SharkfinNotificationService.isRunning) Log.i(TAG, "pushes take over")
                SharkfinNotificationService.end()
            } else if (SharkfinNotificationService.mode != mode && SecureSessionStore(app).load() != null) {
                SharkfinNotificationService.change(app)
            }
        }
    }
}
