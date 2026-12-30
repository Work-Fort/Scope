// SPDX-License-Identifier: Apache-2.0
package com.workfort.app

import android.app.Application

class WorkFortApp : Application() {
    override fun onCreate() {
        super.onCreate()
        instance = this
        // For the notification service too, which runs without the activity after a restart.
        GoHost.launch(this)
        NotificationConnection.watch(this)
        StorePush.start(this)
    }

    companion object {
        /** Null in unit tests only. */
        @Volatile var instance: WorkFortApp? = null
            private set
    }
}
