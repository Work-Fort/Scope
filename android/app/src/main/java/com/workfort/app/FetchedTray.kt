package com.workfort.app

import android.Manifest
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat

/**
 * Notifications that were fetched after a wake. Those of the main fort go through
 * [SharkfinNotificationService] while it runs. Any other is posted here, under a tag of its
 * fort and account: equal message IDs of two forts never replace or dismiss each other.
 */
object FetchedTray {
    private const val EXTRA_MESSAGE_ID = "workfort.fetched.message_id"
    private const val EXTRA_CHANNEL = "workfort.fetched.channel"
    private const val EXTRA_CHANNEL_UUID = "workfort.fetched.channel_uuid"

    /** Only on what [SharkfinNotificationService] posted, which has no tag. */
    private const val EXTRA_SOURCE = "workfort.fetched.source"

    private fun tag(key: FortAccountKey) = "fetched:${key.fort}\n${key.account}" + if (key.isSignIn) "" else "\n${key.service}"

    /** Goes with a notification of [SharkfinNotificationService], so that [dismiss] finds it when that no longer runs. */
    fun mark(fort: String, service: String, msg: IncomingFrame.Message) = extras(msg).apply {
        putString(EXTRA_SOURCE, FortNotificationStreams.source(fort, service))
    }

    private fun extras(msg: IncomingFrame.Message) = Bundle().apply {
        putLong(EXTRA_MESSAGE_ID, msg.id)
        putString(EXTRA_CHANNEL, msg.channel)
        putString(EXTRA_CHANNEL_UUID, msg.channelUuid)
    }

    fun show(context: Context, account: FortAccount, msg: IncomingFrame.Message) {
        if (account.main && SharkfinNotificationService.showFetched(account.key.fort, account.key.service, msg)) return
        val tier = NotificationProtocol.tier(msg)
        val critical = tier == NotificationTier.CRITICAL
        if (NotificationPreferencesStore(context).suppressionReasonNow(critical) != null) return
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        ) {
            return
        }
        SharkfinNotificationService.createNotificationChannels(context)

        val open = Intent(context, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
            action = Intent.ACTION_VIEW
            // The shell changes to that fort first.
            val route = FortNotificationStreams.inFort(account.key.fort, FortNotificationStreams.routeFor(account.key.service, msg))
            data = Uri.parse("workfort://open?route=${Uri.encode(route)}")
        }
        val id = FortNotificationStreams.notificationId(account.key.service, msg.id) ?: return
        val tag = tag(account.key)
        val builder = NotificationCompat.Builder(
            context,
            when (tier) {
                NotificationTier.CRITICAL -> SharkfinNotificationService.CHANNEL_CRITICAL
                NotificationTier.ACTIVE -> SharkfinNotificationService.CHANNEL_URGENT
                NotificationTier.PASSIVE -> SharkfinNotificationService.CHANNEL_PASSIVE
            },
        )
            .setSmallIcon(R.drawable.ic_stat_workfort)
            .setContentTitle(msg.title)
            .setAutoCancel(true)
            .setContentIntent(
                PendingIntent.getActivity(context, "$tag\n$id".hashCode(), open, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE),
            )
            .setPriority(
                when (tier) {
                    NotificationTier.CRITICAL -> NotificationCompat.PRIORITY_MAX
                    NotificationTier.ACTIVE -> NotificationCompat.PRIORITY_HIGH
                    NotificationTier.PASSIVE -> NotificationCompat.PRIORITY_DEFAULT
                },
            )
            .setCategory(NotificationCompat.CATEGORY_MESSAGE)
            .addExtras(extras(msg))
        builder.setSubText(account.label.ifBlank { account.key.fort })
        if (!msg.body.isNullOrEmpty()) {
            builder.setContentText(msg.body).setStyle(NotificationCompat.BigTextStyle().bigText(msg.body))
        }
        NotificationManagerCompat.from(context).notify(tag, id, builder.build())
    }

    /** Takes away what was read elsewhere, at this fort and account only. */
    fun dismiss(context: Context, key: FortAccountKey, frame: IncomingFrame.Dismiss) = cancel(context, key) { extras ->
        val uuid = extras.getString(EXTRA_CHANNEL_UUID)
        val same = if (uuid != null && frame.channelUuid != null) uuid == frame.channelUuid else extras.getString(EXTRA_CHANNEL) == frame.channel
        same && extras.getLong(EXTRA_MESSAGE_ID) <= frame.upToId
    }

    /** Nothing of an account stays in the tray after its sign-out. */
    fun clear(context: Context, key: FortAccountKey) = cancel(context, key) { true }

    private fun cancel(context: Context, key: FortAccountKey, which: (Bundle) -> Boolean) {
        val tag = tag(key)
        val shown = try {
            context.getSystemService(NotificationManager::class.java).activeNotifications
        } catch (_: RuntimeException) {
            return
        }
        val source = FortNotificationStreams.source(key.fort, key.service)
        for (n in shown) {
            val extras = n.notification.extras
            val own = if (n.tag == null) extras.getString(EXTRA_SOURCE) == source else n.tag == tag
            if (own && which(extras)) NotificationManagerCompat.from(context).cancel(n.tag, n.id)
        }
    }
}
