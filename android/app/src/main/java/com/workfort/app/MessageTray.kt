package com.workfort.app

import android.app.Notification
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.os.SystemClock
import android.service.notification.StatusBarNotification
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat

/**
 * Posts and cancels the message notifications, and keeps their summary as [NotificationTraySummary]
 * says. Android carries out both a moment after the call, so the summary follows once the tray has
 * been left alone for [SETTLE_MS]; only then is what Android reports complete.
 */
object MessageTray {
    private const val TAG = "MessageTray"
    private const val NOTIF_ID_GROUP_SUMMARY = 1004

    /** Above the 200 ms for which Android holds back a notification that was posted. */
    private const val SETTLE_MS = 1_000L

    /** Android drops updates that come too fast, so a step may need another try. */
    private const val MAX_STEPS = 5

    private val handler = Handler(Looper.getMainLooper())

    /** Held for every post, cancel and step, so that no step acts on a tray that just changed. */
    private val lock = Any()
    private var dueAt = 0L
    private var step: Runnable? = null
    private var wakeLock: PowerManager.WakeLock? = null

    /** Puts a message of [tier] in the group, unless it is critical. */
    fun group(context: Context, builder: NotificationCompat.Builder, tier: NotificationTier) {
        val group = NotificationTraySummary.groupFor(tier) ?: return
        builder.setGroup(group)
            .setGroupAlertBehavior(NotificationCompat.GROUP_ALERT_CHILDREN)
            .setDeleteIntent(
                PendingIntent.getBroadcast(
                    context,
                    NOTIF_ID_GROUP_SUMMARY,
                    Intent(context, MessageSwipeReceiver::class.java),
                    PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
                ),
            )
    }

    fun post(context: Context, tag: String?, id: Int, notification: Notification) = synchronized(lock) {
        NotificationManagerCompat.from(context).notify(tag, id, notification)
        sync(context)
    }

    /** Each one by its tag and ID. */
    fun cancel(context: Context, gone: List<Pair<String?, Int>>) {
        if (gone.isEmpty()) return
        synchronized(lock) {
            val nm = NotificationManagerCompat.from(context)
            for ((tag, id) in gone) nm.cancel(tag, id)
            sync(context)
        }
    }

    /** The tray changed, or may have: brings the summary up to date. */
    fun sync(context: Context) = synchronized(lock) { schedule(context.applicationContext, 1) }

    /** Call with [lock] held. */
    private fun schedule(context: Context, number: Int) {
        step?.let { handler.removeCallbacks(it) }
        val next = Runnable { take(context, number) }
        step = next
        dueAt = SystemClock.uptimeMillis() + SETTLE_MS
        handler.postAtTime(next, dueAt)
        // A phone that was only woken for this message would sleep before the step.
        val awake = wakeLock ?: context.getSystemService(PowerManager::class.java)
            .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "workfort:message_tray")
            .apply { setReferenceCounted(false) }
            .also { wakeLock = it }
        awake.acquire(SETTLE_MS * 2)
    }

    private fun take(context: Context, number: Int) = synchronized(lock) {
        // Something changed while this waited for the lock: the later step sees it.
        if (SystemClock.uptimeMillis() < dueAt) return@synchronized
        step = null
        val active = try {
            context.getSystemService(NotificationManager::class.java).activeNotifications
        } catch (e: RuntimeException) {
            Log.w(TAG, "Could not read the active notifications: ${e.javaClass.simpleName}")
            return@synchronized
        }
        val messages = active.filter { NotificationTraySummary.counts(it.notification.group, it.isSummary()) }
        val shown = active.firstOrNull { it.id == NOTIF_ID_GROUP_SUMMARY && it.isSummary() }
        val plan = NotificationTraySummary.plan(messages.map(::message), shown?.let(::summary))
        if (plan.done || !SharkfinNotificationService.canPostNotifications(context)) return@synchronized

        val nm = NotificationManagerCompat.from(context)
        for (n in messages) {
            when (n.key) {
                in plan.join -> nm.notify(n.tag, n.id, moved(context, n.notification, NotificationTraySummary.GROUP))
                in plan.part -> nm.notify(n.tag, n.id, moved(context, n.notification, NotificationTraySummary.APART))
            }
        }
        plan.show?.let { nm.notify(NOTIF_ID_GROUP_SUMMARY, build(context, it, channelFor(context, messages))) }
        if (plan.cancelSummary) nm.cancel(NOTIF_ID_GROUP_SUMMARY)
        if (number < MAX_STEPS) schedule(context, number + 1)
    }

    private fun StatusBarNotification.isSummary() = notification.flags and Notification.FLAG_GROUP_SUMMARY != 0

    private fun message(n: StatusBarNotification): TrayMessage {
        val extras = n.notification.extras
        return TrayMessage(
            key = n.key,
            title = extras.getCharSequence(Notification.EXTRA_TITLE)?.toString().orEmpty(),
            body = extras.getCharSequence(Notification.EXTRA_TEXT)?.toString(),
            at = n.notification.`when`,
            together = n.notification.group == NotificationTraySummary.GROUP,
        )
    }

    private fun summary(n: StatusBarNotification) = TraySummary(
        count = n.notification.number,
        lines = n.notification.extras.getCharSequenceArray(Notification.EXTRA_TEXT_LINES).orEmpty().map { it.toString() },
    )

    /** The same notification in another group. It doesn't alert again. */
    private fun moved(context: Context, notification: Notification, group: String): Notification {
        val builder = Notification.Builder.recoverBuilder(context, notification).setGroup(group).setOnlyAlertOnce(true)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) builder.setGroupAlertBehavior(Notification.GROUP_ALERT_SUMMARY)
        return builder.build()
    }

    /**
     * The most important channel of the messages: the summary stands where that one would, and is
     * never in a channel that the user turned off.
     */
    private fun channelFor(context: Context, messages: List<StatusBarNotification>): String {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return SharkfinNotificationService.CHANNEL_PASSIVE
        val nm = context.getSystemService(NotificationManager::class.java)
        return messages.mapNotNull { it.notification.channelId }.distinct()
            .maxByOrNull { nm.getNotificationChannel(it)?.importance ?: NotificationManager.IMPORTANCE_NONE }
            ?: SharkfinNotificationService.CHANNEL_PASSIVE
    }

    private fun build(context: Context, summary: TraySummary, channel: String): Notification {
        val open = Intent(context, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
        }
        val style = NotificationCompat.InboxStyle().setSummaryText(summary.text)
        summary.lines.forEach { style.addLine(it) }
        return NotificationCompat.Builder(context, channel)
            .setSmallIcon(R.drawable.ic_stat_workfort)
            .setContentTitle(NotificationTraySummary.TITLE)
            .setContentText(summary.text)
            .setStyle(style)
            .setNumber(summary.count)
            .setGroup(NotificationTraySummary.GROUP)
            .setGroupSummary(true)
            .setGroupAlertBehavior(NotificationCompat.GROUP_ALERT_CHILDREN)
            .setSilent(true)
            .setAutoCancel(true)
            .setContentIntent(
                PendingIntent.getActivity(
                    context,
                    NOTIF_ID_GROUP_SUMMARY,
                    open,
                    PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
                ),
            )
            .build()
    }
}

/** The user swiped a message notification away. */
class MessageSwipeReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent?) = MessageTray.sync(context)
}
