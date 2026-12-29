package com.workfort.app

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

/**
 * Restarts the Sharkfin foreground notification service after device reboot or app update
 * when a saved mobile session exists.
 */
class BootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent?) {
        val action = intent?.action ?: return
        if (action == Intent.ACTION_BOOT_COMPLETED || action == Intent.ACTION_MY_PACKAGE_REPLACED) {
            if (SecureSessionStore(context).load() != null) {
                SharkfinNotificationService.start(context)
            }
        }
    }
}
