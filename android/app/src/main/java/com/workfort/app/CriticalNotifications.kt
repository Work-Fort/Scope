package com.workfort.app

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.Bundle
import kotlin.concurrent.thread

/** Which delivery a critical tray notification is; carried by its intents and its own extras. */
data class CriticalRef(
    val notifId: Int,
    val service: String,
    val messageId: Long,
    val channel: String?,
    /** Whose it is; "" in one that an earlier version posted: then the main fort's. */
    val fort: String,
) {
    fun toBundle(): Bundle = Bundle().apply {
        putInt(EXTRA_NOTIF_ID, notifId)
        putString(EXTRA_SERVICE, service)
        putLong(EXTRA_MESSAGE_ID, messageId)
        putString(EXTRA_CHANNEL, channel)
        putString(EXTRA_FORT, fort)
    }

    companion object {
        private const val EXTRA_NOTIF_ID = "workfort.critical.notif_id"
        private const val EXTRA_SERVICE = "workfort.critical.service"
        private const val EXTRA_MESSAGE_ID = "workfort.critical.message_id"
        private const val EXTRA_CHANNEL = "workfort.critical.channel"
        private const val EXTRA_FORT = "workfort.critical.fort"

        /** `null` when [extras] are not those of a critical notification. */
        fun from(extras: Bundle?): CriticalRef? {
            val service = extras?.getString(EXTRA_SERVICE) ?: return null
            return CriticalRef(
                notifId = extras.getInt(EXTRA_NOTIF_ID),
                service = service,
                messageId = extras.getLong(EXTRA_MESSAGE_ID),
                channel = extras.getString(EXTRA_CHANNEL),
                fort = extras.getString(EXTRA_FORT).orEmpty(),
            )
        }
    }
}

/** The user swiped a critical notification away: stop its reminders and mark it read in the bell. */
class CriticalDismissReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent?) {
        val ref = CriticalRef.from(intent?.extras) ?: return
        val result = goAsync()
        handled(ref) { result.finish() }
    }

    companion object {
        /** The user tapped or swiped [ref] away. The store is written off the main thread. */
        fun handled(ref: CriticalRef, done: () -> Unit = {}) {
            SharkfinNotificationService.criticalHandled(ref.notifId)
            thread(name = "critical-read") {
                try {
                    if (ref.messageId > 0L) BellNative.read(ref.fort, ref.service, ref.messageId)
                } finally {
                    done()
                }
            }
        }
    }
}
