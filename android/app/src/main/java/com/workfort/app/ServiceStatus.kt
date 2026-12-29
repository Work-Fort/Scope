// SPDX-License-Identifier: Apache-2.0
package com.workfort.app

/**
 * The status line of the notification service's lasting notification.
 *
 * Android 13 and later show nothing new until the user allows notifications, but then show the
 * notification that the service started with. So the latest status is kept also while it can't be
 * shown, and [refresh] shows it afterwards.
 *
 * Kept free of Android types so it can be unit-tested on the JVM; the [Host] posts the notification.
 */
class ServiceStatus(private val host: Host) {
    interface Host {
        fun canPost(): Boolean

        fun post(status: String)
    }

    /** The latest status, shown or not. */
    @Volatile var latest: String = STARTING
        private set

    fun update(status: String) {
        latest = status
        if (host.canPost()) host.post(status)
    }

    /** Shows the status again; [connected] is the text for now while connected, else null. */
    fun refresh(connected: String?) = update(connected ?: latest)

    companion object {
        const val STARTING = "Connecting to notifications…"
    }
}

/**
 * Asks the running service to show its status again once notifications may be posted: after the
 * permission dialog, and when the user comes back, perhaps from Android's settings.
 */
class ServiceStatusRefresh(private val host: Host) {
    interface Host {
        fun isServiceRunning(): Boolean

        fun canPost(): Boolean

        fun refreshStatus()
    }

    fun onPermissionResult(requestCode: Int) {
        if (requestCode == MainActivity.REQ_POST_NOTIFICATIONS) refresh()
    }

    fun onResume() = refresh()

    private fun refresh() {
        if (host.isServiceRunning() && host.canPost()) host.refreshStatus()
    }
}
