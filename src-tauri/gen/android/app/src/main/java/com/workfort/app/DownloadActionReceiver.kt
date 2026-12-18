package com.workfort.app

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

/** Cancel and Retry buttons of download notifications ([MediaDownloadCenter]). */
class DownloadActionReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val id = intent.getStringExtra(EXTRA_ID) ?: return
        when (intent.action) {
            ACTION_CANCEL -> MediaDownloadCenter.cancelRequested(context, id)
            ACTION_RETRY -> MediaDownloadCenter.retryRequested(context, id)
        }
    }

    companion object {
        const val ACTION_CANCEL = "com.workfort.app.action.DOWNLOAD_CANCEL"
        const val ACTION_RETRY = "com.workfort.app.action.DOWNLOAD_RETRY"
        const val EXTRA_ID = "download_id"
    }
}
