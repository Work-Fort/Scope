package com.workfort.app

import android.app.Notification
import android.app.Service
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import androidx.core.app.ServiceCompat

/**
 * `dataSync` foreground service that keeps the process alive while files
 * download (hundreds of MB can take minutes). It shows the oldest running
 * download's progress notification and stops when the last one ends; all of
 * its state lives in [MediaDownloadCenter].
 */
class MediaDownloadService : Service() {
    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        // Every startForegroundService() must be answered with startForeground().
        MediaDownloadCenter.attach(this)
        // A killed download is not resumed by a restarted service.
        return START_NOT_STICKY
    }

    fun startInForeground(id: Int, notification: Notification) {
        val type = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC
        } else {
            0
        }
        ServiceCompat.startForeground(this, id, notification, type)
    }

    /** Leaves the foreground and stops; keeps the notification unless [removeNotification]. */
    fun finish(removeNotification: Boolean) {
        val how = if (removeNotification) {
            ServiceCompat.STOP_FOREGROUND_REMOVE
        } else {
            ServiceCompat.STOP_FOREGROUND_DETACH
        }
        ServiceCompat.stopForeground(this, how)
        stopSelf()
    }

    /** Android 15+: the `dataSync` time limit ran out. Must stop within seconds. */
    override fun onTimeout(startId: Int, fgsType: Int) {
        MediaDownloadCenter.timedOut(this)
    }

    override fun onDestroy() {
        MediaDownloadCenter.detach(this)
        super.onDestroy()
    }
}
