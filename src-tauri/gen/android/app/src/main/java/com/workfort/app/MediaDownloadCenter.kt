package com.workfort.app

import android.Manifest
import android.app.DownloadManager
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.util.Log
import android.widget.Toast
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import java.util.concurrent.Executors

/**
 * Notifications of the downloads Rust runs (`media_download.rs`): a silent
 * progress notification with Cancel while the file streams, then a separate
 * completion notification that opens (or installs) the file, or a failure with
 * Retry ([DownloadNotificationIds] keeps the two apart).
 *
 * Rust reports through `MainActivity.download*`; the buttons go back through
 * [DownloadActionReceiver] and [MediaDownloadNative]. While any download runs,
 * [MediaDownloadService] keeps the process in the foreground with the oldest
 * download's notification. All notification work runs on the main thread, in
 * the order Rust reported it.
 */
object MediaDownloadCenter {
    private const val TAG = "MediaDownloadCenter"

    /** Progress: low importance, so updates never sound or vibrate. */
    const val CHANNEL_PROGRESS = "downloads_progress"

    /** Completion and failure. */
    const val CHANNEL_STATUS = "downloads_status"

    /** A copy to Downloads that takes longer than this shows "Saving to Downloads". */
    private const val SAVING_NOTICE_DELAY_MS = 250L

    private val tracker = DownloadTracker()
    private val main = Handler(Looper.getMainLooper())

    /** Copies to Downloads, one at a time, off the main thread. */
    private val publisher = Executors.newSingleThreadExecutor()

    /** Main thread only. */
    private var service: MediaDownloadService? = null

    // --- Reports from Rust (any thread) ---

    fun started(context: Context, id: String) = onMain(context) { ctx ->
        tracker.start(id)
        // Rust counts from 1 in each process: an outcome of an earlier one may still show.
        NotificationManagerCompat.from(ctx).cancel(DownloadNotificationIds.status(id))
        ensureChannels(ctx)
        if (!canNotify(ctx)) toast(ctx, "Downloading…")
        startService(ctx)
        postRunning(ctx, id)
    }

    fun named(context: Context, id: String, name: String) = onMain(context) { ctx ->
        tracker.named(id, name) ?: return@onMain
        postRunning(ctx, id)
    }

    fun progress(context: Context, id: String, downloaded: Long, total: Long?, bytesPerSec: Long?) =
        onMain(context) { ctx ->
            tracker.progress(id, downloaded, total, bytesPerSec) ?: return@onMain
            postRunning(ctx, id)
        }

    fun finished(context: Context, id: String, path: String, contentType: String) = onMain(context) { ctx ->
        tracker.publishing(id) ?: return@onMain
        // Most copies take a fraction of a second: only a slow one gets its own update.
        val savingNotice = Runnable { postRunning(ctx, id) }
        main.postDelayed(savingNotice, SAVING_NOTICE_DELAY_MS)
        publisher.execute {
            val result = try {
                Result.success(MediaDownloads.publish(ctx, path, contentType.ifBlank { null }))
            } catch (e: Throwable) {
                // Errors too: the entry must not stay in PUBLISHING, nor the worker die.
                MediaDownloads.logFailure(e)
                Result.failure(e)
            }
            onMain(ctx) published@{ c ->
                main.removeCallbacks(savingNotice)
                result.fold(
                    onSuccess = { published ->
                        tracker.done(id, published.name) ?: return@published
                        end(c, id) { postDone(c, id, published) }
                    },
                    onFailure = {
                        val name = tracker.get(id)?.name
                        tracker.failed(id, name, "Could not save to Downloads", false) ?: return@published
                        end(c, id) { postFailed(c, id) }
                    },
                )
            }
        }
    }

    fun failed(context: Context, id: String, name: String, reason: String, retryable: Boolean) =
        onMain(context) { ctx ->
            if (tracker.get(id) == null) tracker.start(id)
            tracker.failed(id, name, reason, retryable) ?: return@onMain
            end(ctx, id) { postFailed(ctx, id) }
        }

    fun cancelled(context: Context, id: String) = onMain(context) { ctx ->
        tracker.cancelled(id)
        end(ctx, id) {}
    }

    // --- Buttons (DownloadActionReceiver) ---

    fun cancelRequested(context: Context, id: String) {
        // Too late: the file is complete and on its way to Downloads. The button
        // stays visible until the copy ends or SAVING_NOTICE_DELAY_MS passes.
        if (tracker.get(id)?.status == DownloadTracker.Status.PUBLISHING) return
        if (!MediaDownloadNative.requestCancel(id)) {
            // Rust no longer runs it (process restarted): drop the stale notification.
            cancelled(context, id)
        }
    }

    fun retryRequested(context: Context, id: String) {
        val ctx = context.applicationContext
        NotificationManagerCompat.from(ctx).cancel(DownloadNotificationIds.status(id))
        if (!MediaDownloadNative.requestRetry(id)) {
            toast(ctx, "This download can no longer be retried; open the link again")
        }
    }

    // --- Foreground service ---

    /** The service started: put the oldest download's notification in front. */
    fun attach(svc: MediaDownloadService) {
        check(Looper.myLooper() == Looper.getMainLooper())
        service = svc
        ensureChannels(svc)
        val lead = tracker.lead()
        if (lead == null) {
            svc.startInForeground(
                DownloadNotificationIds.SERVICE_PLACEHOLDER,
                buildRunning(svc, DownloadTracker.Entry(id = "0")),
            )
            svc.finish(removeNotification = true)
            service = null
        } else {
            svc.startInForeground(DownloadNotificationIds.progress(lead.id), buildRunning(svc, lead))
        }
    }

    fun detach(svc: MediaDownloadService) {
        if (service === svc) service = null
    }

    /** Android 15+ ended the service's time: stop every transfer cleanly. */
    fun timedOut(svc: MediaDownloadService) {
        Log.w(TAG, "data sync time limit reached; cancelling downloads")
        MediaDownloadNative.requestCancelAll()
        // Rust reports each as cancelled; the service must stop now regardless.
        svc.finish(removeNotification = true)
        if (service === svc) service = null
    }

    // --- Internals (main thread) ---

    private fun onMain(context: Context, block: (Context) -> Unit) {
        val ctx = context.applicationContext ?: context
        if (Looper.myLooper() == Looper.getMainLooper()) block(ctx) else main.post { block(ctx) }
    }

    /**
     * A download ended: re-point or stop the service, take its progress notification
     * away, then post its outcome (nothing for a cancelled one).
     */
    private fun end(ctx: Context, id: String, post: () -> Unit) {
        val svc = service
        val lead = tracker.lead()
        when {
            svc == null -> {}
            lead == null -> {
                svc.finish(removeNotification = true)
                service = null
            }
            else -> svc.startInForeground(DownloadNotificationIds.progress(lead.id), buildRunning(ctx, lead))
        }
        // Also when the service showed another download's progress, or never started.
        NotificationManagerCompat.from(ctx).cancel(DownloadNotificationIds.progress(id))
        post()
        tracker.remove(id)
    }

    private fun startService(ctx: Context) {
        if (service != null) return
        try {
            ContextCompat.startForegroundService(ctx, Intent(ctx, MediaDownloadService::class.java))
        } catch (e: Exception) {
            // Started from the background (e.g. Android 12+ limits): the
            // download still runs, just without the foreground guarantee.
            Log.w(TAG, "could not start download service: ${e.javaClass.simpleName}")
        }
    }

    private fun canNotify(ctx: Context): Boolean =
        NotificationManagerCompat.from(ctx).areNotificationsEnabled()

    private fun notify(ctx: Context, notificationId: Int, n: android.app.Notification) {
        if (!canNotify(ctx)) return
        try {
            NotificationManagerCompat.from(ctx).notify(notificationId, n)
        } catch (e: SecurityException) {
            Log.w(TAG, "notification refused")
        }
    }

    private fun postRunning(ctx: Context, id: String) {
        val e = tracker.get(id) ?: return
        if (e.isRunning) notify(ctx, DownloadNotificationIds.progress(id), buildRunning(ctx, e))
    }

    private fun postDone(ctx: Context, id: String, published: MediaDownloads.Published) {
        val sdk = Build.VERSION.SDK_INT
        if (!canNotify(ctx)) {
            toast(ctx, "${DownloadFormat.savedTo(sdk)}: ${published.name}")
            return
        }
        val n = NotificationCompat.Builder(ctx, CHANNEL_STATUS)
            .setSmallIcon(android.R.drawable.stat_sys_download_done)
            .setContentTitle(published.name)
            .setContentText(DownloadFormat.savedTo(sdk))
            .setCategory(NotificationCompat.CATEGORY_STATUS)
            .setAutoCancel(true)
            .setContentIntent(openIntent(ctx, id, published))
            .build()
        notify(ctx, DownloadNotificationIds.status(id), n)
    }

    private fun postFailed(ctx: Context, id: String) {
        val e = tracker.get(id) ?: return
        val body = DownloadFormat.failureBody(e.reason)
        if (!canNotify(ctx)) {
            toast(ctx, e.name?.let { "$body ($it)" } ?: body)
            return
        }
        val b = NotificationCompat.Builder(ctx, CHANNEL_STATUS)
            .setSmallIcon(android.R.drawable.stat_notify_error)
            .setContentTitle(DownloadFormat.titleOf(e.name))
            .setContentText(body)
            .setCategory(NotificationCompat.CATEGORY_ERROR)
            .setAutoCancel(true)
            .setContentIntent(appIntent(ctx))
        if (e.retryable) {
            b.addAction(0, "Retry", actionIntent(ctx, DownloadActionReceiver.ACTION_RETRY, id))
        }
        notify(ctx, DownloadNotificationIds.status(id), b.build())
    }

    private fun buildRunning(ctx: Context, e: DownloadTracker.Entry): android.app.Notification {
        val sdk = Build.VERSION.SDK_INT
        val b = NotificationCompat.Builder(ctx, CHANNEL_PROGRESS)
            .setSmallIcon(android.R.drawable.stat_sys_download)
            .setContentTitle(DownloadFormat.titleOf(e.name))
            .setCategory(NotificationCompat.CATEGORY_PROGRESS)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setSilent(true)
            .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
            .setContentIntent(appIntent(ctx))
        if (e.status == DownloadTracker.Status.PUBLISHING) {
            b.setContentText(DownloadFormat.savingTo(sdk)).setProgress(0, 0, true)
        } else {
            val pct = DownloadFormat.percent(e.downloaded, e.total)
            b.setContentText(DownloadFormat.progressBody(e.downloaded, e.total, e.bytesPerSec, sdk))
                .setProgress(100, pct ?: 0, pct == null)
                .addAction(0, "Cancel", actionIntent(ctx, DownloadActionReceiver.ACTION_CANCEL, e.id))
        }
        return b.build()
    }

    /** Opens (or installs) the saved file; else the Downloads list; else the app. */
    private fun openIntent(ctx: Context, id: String, published: MediaDownloads.Published): PendingIntent {
        val pm = ctx.packageManager
        val view = Intent(Intent.ACTION_VIEW)
            .setDataAndType(published.uri, published.mimeType)
            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
        val downloads = Intent(DownloadManager.ACTION_VIEW_DOWNLOADS)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        val opensDirectly = DownloadFormat.opensDirectly(
            published.mimeType,
            DeclaredPermissions.has(ctx, Manifest.permission.REQUEST_INSTALL_PACKAGES),
        )
        val target = when {
            opensDirectly && view.resolveActivity(pm) != null -> view
            downloads.resolveActivity(pm) != null -> downloads
            else -> return appIntent(ctx)
        }
        return PendingIntent.getActivity(
            ctx,
            DownloadNotificationIds.openRequest(id),
            target,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
    }

    private fun appIntent(ctx: Context): PendingIntent {
        val launch = ctx.packageManager.getLaunchIntentForPackage(ctx.packageName)
            ?: Intent(ctx, MainActivity::class.java)
        launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
        return PendingIntent.getActivity(
            ctx,
            DownloadNotificationIds.OPEN_APP_REQUEST,
            launch,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
    }

    private fun actionIntent(ctx: Context, action: String, id: String): PendingIntent {
        val intent = Intent(ctx, DownloadActionReceiver::class.java)
            .setAction(action)
            .putExtra(DownloadActionReceiver.EXTRA_ID, id)
        // Distinct request codes per download and action, so extras never mix.
        val code = if (action == DownloadActionReceiver.ACTION_RETRY) {
            DownloadNotificationIds.retryRequest(id)
        } else {
            DownloadNotificationIds.cancelRequest(id)
        }
        return PendingIntent.getBroadcast(
            ctx,
            code,
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
    }

    private fun ensureChannels(ctx: Context) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
        val nm = ctx.getSystemService(NotificationManager::class.java) ?: return
        nm.createNotificationChannel(
            NotificationChannel(CHANNEL_PROGRESS, "Download progress", NotificationManager.IMPORTANCE_LOW).apply {
                description = "Files being downloaded"
                setSound(null, null)
                enableVibration(false)
                setShowBadge(false)
            },
        )
        nm.createNotificationChannel(
            NotificationChannel(CHANNEL_STATUS, "Downloads", NotificationManager.IMPORTANCE_DEFAULT).apply {
                description = "Finished and failed downloads"
            },
        )
    }

    private fun toast(ctx: Context, text: String) {
        main.post {
            try {
                Toast.makeText(ctx, text, Toast.LENGTH_SHORT).show()
            } catch (e: RuntimeException) {
                Log.w(TAG, "toast failed")
            }
        }
    }}
