package com.workfort.app

import android.Manifest
import android.app.AlarmManager
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.net.ConnectivityManager
import android.net.Network
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import android.os.SystemClock
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

/**
 * Foreground service that maintains a persistent Sharkfin `/notifications/subscribe`
 * WebSocket across Android Doze and high-latency/intermittent VPN+Starlink links.
 */
class SharkfinNotificationService : Service() {
    private data class PostedNotification(
        val notifId: Int,
        val channel: String,
        val messageId: Long,
    )

    private lateinit var sessionStore: SecureSessionStore
    private lateinit var prefsStore: NotificationPreferencesStore
    private lateinit var soundStore: NotificationSoundStore
    private val lastAlertAt = HashMap<String, Long>()
    private lateinit var connectivityManager: ConnectivityManager
    private lateinit var alarmManager: AlarmManager
    private val mainHandler = Handler(Looper.getMainLooper())
    private val notificationIdGen = AtomicInteger(2000)
    private val postedLock = Any()
    private val postedNotifications = ArrayDeque<PostedNotification>()

    private val client: OkHttpClient by lazy {
        OkHttpClient.Builder()
            .connectTimeout(30, TimeUnit.SECONDS)
            .readTimeout(0, TimeUnit.MILLISECONDS)
            .writeTimeout(30, TimeUnit.SECONDS)
            .pingInterval(60, TimeUnit.SECONDS)
            .retryOnConnectionFailure(true)
            .build()
    }

    private var webSocket: WebSocket? = null
    private var reconnectAttempt = 0
    private var lastRxElapsedMs = 0L
    private var stoppedByAuthFailure = false
    private var reconnectRunnable: Runnable? = null
    private var networkCallback: ConnectivityManager.NetworkCallback? = null

    override fun onCreate() {
        super.onCreate()
        sessionStore = SecureSessionStore(this)
        prefsStore = NotificationPreferencesStore(this)
        soundStore = NotificationSoundStore(this)
        connectivityManager = getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
        alarmManager = getSystemService(Context.ALARM_SERVICE) as AlarmManager

        createNotificationChannels()
        isRunning = true

        val fgType = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            ServiceInfo.FOREGROUND_SERVICE_TYPE_REMOTE_MESSAGING
        } else {
            0
        }
        ServiceCompat.startForeground(
            this,
            NOTIF_ID_SERVICE,
            buildServiceNotification("Connecting to notifications…"),
            fgType,
        )

        registerNetworkObserver()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_STOP -> {
                stopForegroundServiceCleanly()
                return START_NOT_STICKY
            }
            ACTION_HEARTBEAT -> {
                handleDozeHeartbeat()
                return START_STICKY
            }
            ACTION_REFRESH_STATUS -> {
                if (isConnected) {
                    updateServiceNotification(connectedStatusText())
                }
                return START_STICKY
            }
            else -> {
                stoppedByAuthFailure = false
                lastError = null
                connectIfNeeded(forceReconnect = true)
                scheduleNextHeartbeat()
                return START_STICKY
            }
        }
    }

    override fun onDestroy() {
        isRunning = false
        isConnected = false
        cancelHeartbeat()
        unregisterNetworkObserver()
        cancelReconnect()
        webSocket?.close(1000, "service stopped")
        webSocket = null
        super.onDestroy()
    }

    override fun onTaskRemoved(rootIntent: Intent?) {
        super.onTaskRemoved(rootIntent)
        if (!stoppedByAuthFailure && sessionStore.load() != null) {
            scheduleNextHeartbeat()
        }
    }

    override fun onBind(intent: Intent?): IBinder? = null

    private fun stopForegroundServiceCleanly() {
        cancelHeartbeat()
        cancelReconnect()
        webSocket?.close(1000, "signed out")
        webSocket = null
        isConnected = false
        isRunning = false
        ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
        stopSelf()
    }

    private fun connectIfNeeded(forceReconnect: Boolean = false) {
        if (stoppedByAuthFailure) return
        val session = sessionStore.load() ?: run {
            stopForegroundServiceCleanly()
            return
        }

        if (webSocket != null && !forceReconnect) return

        cancelReconnect()
        val previous = webSocket
        webSocket = null
        isConnected = false
        previous?.cancel()

        val lastId = session.lastNotificationId
        val wsUrl = NotificationProtocol.buildSubscribeUrl(
            serverUrl = session.serverUrl,
            since = if (lastId > 0L) lastId else null,
        )

        val requestBuilder = Request.Builder()
            .url(wsUrl)
            .header("Authorization", "Bearer ${session.sessionToken}")
        if (lastId > 0L) {
            requestBuilder.header("Last-Event-ID", lastId.toString())
        }

        lastRxElapsedMs = SystemClock.elapsedRealtime()
        updateServiceNotification("Connecting…")

        webSocket = client.newWebSocket(requestBuilder.build(), object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
                if (this@SharkfinNotificationService.webSocket !== webSocket) return
                cancelReconnect()
                reconnectAttempt = 0
                lastRxElapsedMs = SystemClock.elapsedRealtime()
                isConnected = true
                lastError = null
                Log.i(TAG, "Notification WebSocket connected")
                updateServiceNotification(connectedStatusText())
            }

            override fun onMessage(webSocket: WebSocket, text: String) {
                if (this@SharkfinNotificationService.webSocket !== webSocket) return
                lastRxElapsedMs = SystemClock.elapsedRealtime()
                when (val frame = NotificationProtocol.parseIncomingFrame(text)) {
                    IncomingFrame.Ping -> {
                        webSocket.send("""{"type":"pong"}""")
                    }
                    IncomingFrame.Pong -> {}
                    IncomingFrame.Ignored -> {
                        Log.d(TAG, "Ignored non-notification frame")
                    }
                    is IncomingFrame.Dismiss -> {
                        cancelNotificationsForChannel(frame.channel, frame.upToId)
                    }
                    is IncomingFrame.Message -> {
                        val prevId = sessionStore.getLastNotificationId()
                        if (frame.id > 0L && frame.id <= prevId) {
                            Log.d(TAG, "Skipping duplicate notification id=${frame.id} <= $prevId")
                            return
                        }
                        if (frame.id > 0L) {
                            sessionStore.updateLastNotificationId(frame.id)
                        }
                        val suppressionReason = prefsStore.suppressionReasonNow()
                        if (suppressionReason != null) {
                            Log.i(TAG, "Suppressed notification id=${frame.id} channel=${frame.channel ?: "-"} reason=$suppressionReason")
                            return
                        }
                        Log.i(TAG, "Notification received id=${frame.id} channel=${frame.channel ?: "-"} urgency=${frame.urgency}")
                        postIncomingNotification(frame)
                    }
                }
            }

            override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                if (this@SharkfinNotificationService.webSocket !== webSocket) return
                webSocket.close(1000, null)
            }

            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                if (this@SharkfinNotificationService.webSocket !== webSocket) return
                this@SharkfinNotificationService.webSocket = null
                isConnected = false
                scheduleReconnect("Disconnected ($code)")
            }

            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                if (this@SharkfinNotificationService.webSocket !== webSocket) return
                this@SharkfinNotificationService.webSocket = null
                isConnected = false
                val code = response?.code
                if (code == 401) {
                    stoppedByAuthFailure = true
                    lastError = "Session expired (401)"
                    sessionStore.clearToken()
                    updateServiceNotification("Session expired. Tap to sign in.")
                    postSessionExpiredNotification()
                    return
                }
                val msg = t.message ?: "HTTP ${code ?: "error"}"
                lastError = msg
                Log.w(TAG, "WebSocket failure: $msg")
                scheduleReconnect("Reconnecting…")
            }
        })
    }

    private fun scheduleReconnect(statusText: String) {
        if (stoppedByAuthFailure) return
        isConnected = false
        updateServiceNotification(statusText)
        cancelReconnect()
        val delayMs = NotificationProtocol.computeBackoffMs(reconnectAttempt)
        reconnectAttempt = (reconnectAttempt + 1).coerceAtMost(10)
        val task = Runnable {
            connectIfNeeded(forceReconnect = true)
        }
        reconnectRunnable = task
        mainHandler.postDelayed(task, delayMs)
    }

    private fun cancelReconnect() {
        reconnectRunnable?.let { mainHandler.removeCallbacks(it) }
        reconnectRunnable = null
    }

    private fun handleDozeHeartbeat() {
        if (stoppedByAuthFailure) return
        val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
        val wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "workfort:ws_heartbeat")
        wakeLock.acquire(5_000L)
        try {
            val ws = webSocket
            val elapsedSinceRx = SystemClock.elapsedRealtime() - lastRxElapsedMs
            if (ws == null || elapsedSinceRx > PONG_TIMEOUT_MS) {
                connectIfNeeded(forceReconnect = true)
            } else {
                if (isConnected) {
                    updateServiceNotification(connectedStatusText())
                }
                ws.send("""{"type":"ping"}""")
            }
        } finally {
            scheduleNextHeartbeat()
            if (wakeLock.isHeld) {
                wakeLock.release()
            }
        }
    }

    private fun scheduleNextHeartbeat() {
        val triggerAt = SystemClock.elapsedRealtime() + HEARTBEAT_INTERVAL_MS
        val pi = heartbeatPendingIntent()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            alarmManager.setAndAllowWhileIdle(AlarmManager.ELAPSED_REALTIME_WAKEUP, triggerAt, pi)
        } else {
            alarmManager.set(AlarmManager.ELAPSED_REALTIME_WAKEUP, triggerAt, pi)
        }
    }

    private fun cancelHeartbeat() {
        alarmManager.cancel(heartbeatPendingIntent())
    }

    private fun heartbeatPendingIntent(): PendingIntent {
        val intent = Intent(this, SharkfinNotificationService::class.java).apply {
            action = ACTION_HEARTBEAT
        }
        val flags = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            PendingIntent.getForegroundService(this, 100, intent, flags)
        } else {
            PendingIntent.getService(this, 100, intent, flags)
        }
    }

    private fun registerNetworkObserver() {
        val cb = object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) {
                mainHandler.post {
                    if (webSocket == null && !stoppedByAuthFailure) {
                        reconnectAttempt = 0
                        connectIfNeeded(forceReconnect = false)
                    }
                }
            }

            override fun onLost(network: Network) {
                mainHandler.post {
                    isConnected = false
                    updateServiceNotification("Waiting for network…")
                }
            }
        }
        networkCallback = cb
        connectivityManager.registerDefaultNetworkCallback(cb)
    }

    private fun unregisterNetworkObserver() {
        networkCallback?.let {
            try {
                connectivityManager.unregisterNetworkCallback(it)
            } catch (_: Exception) {}
        }
        networkCallback = null
    }

    private fun createNotificationChannels() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
        val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager

        nm.createNotificationChannel(
            NotificationChannel(
                CHANNEL_SERVICE,
                "Background connection",
                NotificationManager.IMPORTANCE_MIN,
            ).apply {
                description = "Keeps WorkFort notifications connected in the background"
                setShowBadge(false)
            },
        )

        nm.createNotificationChannel(
            NotificationChannel(
                CHANNEL_URGENT,
                "Direct messages & mentions",
                NotificationManager.IMPORTANCE_HIGH,
            ).apply {
                description = "Urgent messages and alerts"
            },
        )

        nm.createNotificationChannel(
            NotificationChannel(
                CHANNEL_PASSIVE,
                "Channel messages",
                NotificationManager.IMPORTANCE_DEFAULT,
            ).apply {
                description = "Channel activity and updates"
            },
        )
    }

    private fun buildServiceNotification(status: String): Notification {
        val launchIntent = Intent(this, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
        }
        val pi = PendingIntent.getActivity(
            this,
            1,
            launchIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        return NotificationCompat.Builder(this, CHANNEL_SERVICE)
            .setSmallIcon(R.drawable.ic_stat_workfort)
            .setContentTitle("WorkFort")
            .setContentText(status)
            .setOngoing(true)
            .setSilent(true)
            .setContentIntent(pi)
            .build()
    }

    private fun connectedStatusText(): String =
        when (prefsStore.suppressionReasonNow()) {
            "muted" -> "Connected (Muted)"
            "quiet_hours" -> "Connected (Quiet hours)"
            else -> "Connected"
        }

    private fun updateServiceNotification(status: String) {
        if (!canPostNotifications()) return
        NotificationManagerCompat.from(this).notify(NOTIF_ID_SERVICE, buildServiceNotification(status))
    }

    private fun postIncomingNotification(msg: IncomingFrame.Message) {
        if (!canPostNotifications()) return
        val isActive = NotificationProtocol.isUrgent(msg)
        val service = SERVICE_NAMES.firstOrNull { soundStore.hasService(it) } ?: SERVICE_NAMES.first()
        val channelId = soundStore.channelFor(service, isActive)
            ?: if (isActive) CHANNEL_URGENT else CHANNEL_PASSIVE
        val route = NotificationProtocol.buildDeepLinkRoute(msg)
        val notifId = if (msg.id > 0L) (msg.id % 1_000_000L).toInt() + 10_000 else notificationIdGen.incrementAndGet()
        val openIntent = Intent(this, MainActivity::class.java).apply {
            action = Intent.ACTION_VIEW
            data = Uri.parse("workfort://open?route=${Uri.encode(route)}")
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
        }
        val pi = PendingIntent.getActivity(
            this,
            notifId,
            openIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )

        val builder = NotificationCompat.Builder(this, channelId)
            .setSmallIcon(R.drawable.ic_stat_workfort)
            .setContentTitle(msg.title)
            .setAutoCancel(true)
            .setContentIntent(pi)
            .setWhen(System.currentTimeMillis())
            .setShowWhen(true)
            .setPriority(if (isActive) NotificationCompat.PRIORITY_HIGH else NotificationCompat.PRIORITY_DEFAULT)
            .setCategory(NotificationCompat.CATEGORY_MESSAGE)

        // Per-app cooldown: a burst from one app alerts once.
        val now = SystemClock.elapsedRealtime()
        val last = lastAlertAt[service]
        if (last != null && now - last < SOUND_COOLDOWN_MS) {
            builder.setSilent(true)
        } else {
            lastAlertAt[service] = now
        }
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
            when {
                soundStore.isMuted(service) -> builder.setSilent(true)
                else -> soundStore.legacySoundUri(service, isActive)?.let { builder.setSound(it) }
            }
        }

        if (!msg.body.isNullOrEmpty()) {
            builder.setContentText(msg.body)
            builder.setStyle(NotificationCompat.BigTextStyle().bigText(msg.body))
        }

        if (!msg.channel.isNullOrEmpty() && msg.id > 0L) {
            recordPostedNotification(notifId, msg.channel, msg.id)
        }
        NotificationManagerCompat.from(this).notify(notifId, builder.build())
    }

    private fun recordPostedNotification(notifId: Int, channel: String, messageId: Long) {
        synchronized(postedLock) {
            postedNotifications.removeAll { it.notifId == notifId }
            postedNotifications.addLast(PostedNotification(notifId, channel, messageId))
            while (postedNotifications.size > MAX_TRACKED_NOTIFICATIONS) {
                postedNotifications.removeFirst()
            }
        }
    }

    private fun cancelNotificationsForChannel(channel: String, upToId: Long) {
        val toCancel = mutableListOf<Int>()
        synchronized(postedLock) {
            val iter = postedNotifications.iterator()
            while (iter.hasNext()) {
                val entry = iter.next()
                if (entry.channel == channel && entry.messageId <= upToId) {
                    toCancel.add(entry.notifId)
                    iter.remove()
                }
            }
        }
        if (toCancel.isEmpty()) return
        val nm = NotificationManagerCompat.from(this)
        for (id in toCancel) {
            nm.cancel(id)
        }
        Log.i(TAG, "Dismissed ${toCancel.size} notification(s) for channel=$channel up_to_id=$upToId")
    }

    private fun postSessionExpiredNotification() {
        if (!canPostNotifications()) return
        val launchIntent = Intent(this, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
        }
        val pi = PendingIntent.getActivity(
            this,
            2,
            launchIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val notif = NotificationCompat.Builder(this, CHANNEL_URGENT)
            .setSmallIcon(R.drawable.ic_stat_workfort)
            .setContentTitle("WorkFort sign-in required")
            .setContentText("Your session expired. Tap to sign in again.")
            .setAutoCancel(true)
            .setContentIntent(pi)
            .build()
        NotificationManagerCompat.from(this).notify(NOTIF_ID_EXPIRED, notif)
    }

    private fun canPostNotifications(): Boolean {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return true
        return ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) ==
            PackageManager.PERMISSION_GRANTED
    }

    companion object {
        private const val TAG = "SharkfinNotifService"
        private const val CHANNEL_SERVICE = "workfort_service"
        private const val CHANNEL_URGENT = "workfort_urgent"
        private const val CHANNEL_PASSIVE = "workfort_passive"
        private const val NOTIF_ID_SERVICE = 1001
        private const val NOTIF_ID_EXPIRED = 1002
        private const val HEARTBEAT_INTERVAL_MS = 55_000L
        private const val PONG_TIMEOUT_MS = 150_000L
        private const val MAX_TRACKED_NOTIFICATIONS = 200
        private const val SOUND_COOLDOWN_MS = 1_500L
        /** Catalog names this socket's app may be listed under (per-app sound channels). */
        private val SERVICE_NAMES = listOf("sharkfin", "chat")

        const val ACTION_START = "com.workfort.app.action.START_NOTIFICATIONS"
        const val ACTION_STOP = "com.workfort.app.action.STOP_NOTIFICATIONS"
        const val ACTION_HEARTBEAT = "com.workfort.app.action.HEARTBEAT"
        const val ACTION_REFRESH_STATUS = "com.workfort.app.action.REFRESH_STATUS"

        @Volatile var isRunning: Boolean = false
            private set
        @Volatile var isConnected: Boolean = false
            private set
        @Volatile var lastError: String? = null
            private set

        fun start(context: Context) {
            val intent = Intent(context, SharkfinNotificationService::class.java).apply {
                action = ACTION_START
            }
            ContextCompat.startForegroundService(context, intent)
        }

        fun stop(context: Context) {
            val intent = Intent(context, SharkfinNotificationService::class.java).apply {
                action = ACTION_STOP
            }
            context.startService(intent)
        }

        fun refreshStatus(context: Context) {
            if (!isRunning) return
            val intent = Intent(context, SharkfinNotificationService::class.java).apply {
                action = ACTION_REFRESH_STATUS
            }
            context.startService(intent)
        }
    }
}
