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
import android.graphics.Color
import android.media.AudioAttributes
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
import java.io.IOException
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

/**
 * For the notification streams. A redirect between HTTPS and plain HTTP is never followed: the
 * network security config allows both, and the user agreed to plain HTTP for one fort only.
 */
internal fun notificationStreamClient(): OkHttpClient = OkHttpClient.Builder()
    .connectTimeout(30, TimeUnit.SECONDS)
    .readTimeout(0, TimeUnit.MILLISECONDS)
    .writeTimeout(30, TimeUnit.SECONDS)
    .pingInterval(60, TimeUnit.SECONDS)
    .retryOnConnectionFailure(true)
    .followSslRedirects(false)
    .build()

/**
 * Foreground service that maintains a persistent Sharkfin `/notifications/subscribe`
 * WebSocket across Android Doze and high-latency/intermittent VPN+Starlink links,
 * plus one stream per other discovered fort service that advertises a
 * `notification_path` (Flow, ...). Those streams authenticate with the fort's OIDC
 * access token and resume from their own replay cursors; on an auth failure the
 * service asks Scope's shell for a refreshed token (`workfort:android-notification-auth`).
 * Notifications and dismissals also go to the shell's bell ([BellNative]).
 *
 * In Google Play builds it runs only while the app is open, and then as an ordinary service, once
 * pushes cover the fort ([NotificationConnection]).
 */
class SharkfinNotificationService : Service() {
    private data class PostedNotification(
        val notifId: Int,
        val fort: String,
        val service: String,
        val channel: String,
        val messageId: Long,
    )

    /** One notification WebSocket: Sharkfin's (session token) or another service's (OIDC token). */
    private inner class Stream(val fort: String, val service: String, var endpointUrl: String?) {
        val isSharkfin: Boolean get() = endpointUrl == null
        @Volatile var webSocket: WebSocket? = null
        /** Belongs to [webSocket]. */
        var cursorHold = ReplayCursorHold()
        /** What this connection was opened with: Sharkfin's, or Flow's once that can wake this phone. */
        var ticket: ReplayTicket? = null
        var reconnectAttempt = 0
        var lastRxElapsedMs = 0L
        var reconnectRunnable: Runnable? = null
        var connected = false
        /** The service rejected the OIDC token; waiting for the shell to hand a fresh one. */
        var awaitingAuth = false
        var closed = false
    }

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

    private val serviceStatus = ServiceStatus(object : ServiceStatus.Host {
        // Only a foreground service has the lasting notification.
        override fun canPost() = mode == ConnectionMode.ALWAYS && canPostNotifications()

        override fun post(status: String) {
            NotificationManagerCompat.from(this@SharkfinNotificationService)
                .notify(NOTIF_ID_SERVICE, buildServiceNotification(status))
        }
    })

    /** Guards [criticals], and posting and cancelling its notifications, so a reminder never revives a dismissed one. */
    private val criticalLock = Any()
    private lateinit var criticals: CriticalRepeat<Notification>
    private lateinit var criticalFlash: CriticalFlash
    private val criticalCheck = Runnable { remindCritical() }
    private val openHeartbeat = Runnable { handleDozeHeartbeat() }

    private val client: OkHttpClient by lazy { notificationStreamClient() }

    /** Main-thread only. Sharkfin's stream is keyed [FortNotificationStreams.SHARKFIN]. */
    private val streams = LinkedHashMap<String, Stream>()
    private var stoppedByAuthFailure = false
    private var lastStart = 0
    private var lastAuthRefreshRequestMs = 0L
    private var networkCallback: ConnectivityManager.NetworkCallback? = null

    override fun onCreate() {
        super.onCreate()
        sessionStore = SecureSessionStore(this)
        prefsStore = NotificationPreferencesStore(this)
        soundStore = NotificationSoundStore(this)
        mode = NotificationConnection.mode()
        connectivityManager = getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
        alarmManager = getSystemService(Context.ALARM_SERVICE) as AlarmManager

        criticals = CriticalRepeat(prefsStore.load().criticalRepeatSeconds)
        criticalFlash = CriticalFlash(this)

        createNotificationChannels(this)
        adoptCriticals()
        isRunning = true
        instance = this
        if (mode == ConnectionMode.ALWAYS) toForeground()

        registerNetworkObserver()
    }

    private fun toForeground() {
        val fgType = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            ServiceInfo.FOREGROUND_SERVICE_TYPE_REMOTE_MESSAGING
        } else {
            0
        }
        ServiceCompat.startForeground(
            this,
            NOTIF_ID_SERVICE,
            buildServiceNotification(serviceStatus.latest),
            fgType,
        )
    }

    /** Runs as [NotificationConnection] says from now on. `false`: not at all. */
    private fun takeMode(intent: Intent?): Boolean {
        val next = NotificationConnection.mode()
        if (next == ConnectionMode.ALWAYS) {
            if (mode != next) {
                mode = next
                toForeground()
                mainHandler.removeCallbacks(openHeartbeat)
                scheduleNextHeartbeat()
                synchronized(criticalLock) { scheduleCriticalCheck() }
            }
            return true
        }
        // Android ends the app when a start for the foreground doesn't get there, also if that is over at once.
        val promised = intent?.getBooleanExtra(EXTRA_FOREGROUND, false) == true ||
            intent?.action == ACTION_HEARTBEAT || intent?.action == ACTION_CRITICAL_REPEAT
        if (promised) toForeground()
        if (promised || mode == ConnectionMode.ALWAYS) ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
        if (mode != next) {
            mode = next
            alarmManager.cancel(heartbeatPendingIntent())
            alarmManager.cancel(servicePendingIntent(ACTION_CRITICAL_REPEAT, 101))
            if (next == ConnectionMode.WHILE_OPEN) scheduleNextHeartbeat()
        }
        return next != ConnectionMode.OFF
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        lastStart = startId
        if (intent?.action == ACTION_STOP) {
            // First: without its sign-in the fort isn't covered any more, and that must not start the foreground.
            stopForegroundServiceCleanly()
            return START_NOT_STICKY
        }
        if (!takeMode(intent)) {
            stopSelf(startId)
            return START_NOT_STICKY
        }
        val result = handleCommand(intent)
        // Android must not start it again by itself after the app was left.
        return if (mode == ConnectionMode.ALWAYS) result else START_NOT_STICKY
    }

    private fun handleCommand(intent: Intent?): Int {
        // Only the mode changed: the streams stay as they are.
        if (intent?.action == ACTION_MODE && streams.isNotEmpty()) return START_STICKY
        when (intent?.action) {
            ACTION_HEARTBEAT -> {
                handleDozeHeartbeat()
                return START_STICKY
            }
            ACTION_CRITICAL_REPEAT -> {
                remindCritical()
                // Restarted by the alarm: connect the streams as well.
                if (streams.isEmpty()) handleDozeHeartbeat()
                return START_STICKY
            }
            ACTION_REFRESH_STATUS -> {
                synchronized(criticalLock) {
                    criticals.setInterval(prefsStore.load().criticalRepeatSeconds, SystemClock.elapsedRealtime())
                    scheduleCriticalCheck()
                }
                serviceStatus.refresh(if (isConnected) connectedStatusText() else null)
                return START_STICKY
            }
            ACTION_UPDATE_AUTH -> {
                if (stoppedByAuthFailure) return START_STICKY
                leaveOtherForts()
                reconcileServiceStreams()
                // A fresh OIDC token: retry the streams that were rejected right away.
                for (stream in streams.values.toList()) {
                    val adopted = stream.service == SudoApprovals.FLOW && stream.ticket == null && sessionStore.flowTicket() != null
                    if (!stream.isSharkfin && (stream.awaitingAuth || stream.webSocket == null || adopted)) {
                        stream.awaitingAuth = false
                        stream.reconnectAttempt = 0
                        connectIfNeeded(stream, forceReconnect = true)
                    }
                }
                return START_STICKY
            }
            else -> {
                stoppedByAuthFailure = false
                lastError = null
                leaveOtherForts()
                val sharkfin = streams.getOrPut(FortNotificationStreams.SHARKFIN) {
                    Stream(sessionStore.mainFort(), FortNotificationStreams.SHARKFIN, null)
                }
                connectIfNeeded(sharkfin, forceReconnect = true)
                reconcileServiceStreams()
                for (stream in streams.values.toList()) {
                    if (!stream.isSharkfin && stream.webSocket == null) {
                        stream.awaitingAuth = false
                        stream.reconnectAttempt = 0
                        connectIfNeeded(stream, forceReconnect = true)
                    }
                }
                scheduleNextHeartbeat()
                return START_STICKY
            }
        }
    }

    override fun onDestroy() {
        isRunning = false
        isConnected = false
        mode = ConnectionMode.OFF
        mainHandler.removeCallbacks(openHeartbeat)
        if (instance === this) instance = null
        cancelHeartbeat()
        // The tray keeps the notifications; a restarted service adopts them.
        synchronized(criticalLock) {
            criticals.clear()
            scheduleCriticalCheck()
        }
        criticalFlash.stop()
        unregisterNetworkObserver()
        closeAllStreams("service stopped")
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
        cancelCriticals { it.clear() }
        closeAllStreams("signed out")
        isConnected = false
        isRunning = false
        ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
        stopSelf()
    }

    private fun closeStream(stream: Stream, reason: String) {
        stream.closed = true
        cancelReconnect(stream)
        stream.webSocket?.close(1000, reason)
        stream.webSocket = null
        stream.connected = false
    }

    private fun closeAllStreams(reason: String) {
        for (stream in streams.values) closeStream(stream, reason)
        streams.clear()
        publishStreamStatus()
    }

    /** The shell shows another fort now. What the earlier one still sends is never the new one's. */
    private fun leaveOtherForts() {
        val fort = sessionStore.mainFort()
        if (streams.values.all { it.fort == fort }) return
        isConnected = false
        closeAllStreams("another fort")
    }

    /**
     * Opens, keeps or closes the non-Sharkfin streams so there is exactly one per
     * discovered service advertising a `notification_path` (see [FortNotificationStreams]).
     */
    private fun reconcileServiceStreams() {
        if (stoppedByAuthFailure) return
        val session = sessionStore.load() ?: return
        // Those of an earlier fort are closed first ([leaveOtherForts]).
        if (streams.values.any { it.fort != session.fortName }) return
        val wanted = FortNotificationStreams.wantedStreams(
            sessionStore.loadNotificationServices(),
            session.serverUrl,
        )
        val running = streams.values
            .filter { !it.isSharkfin }
            .associate { it.service to it.endpointUrl.orEmpty() }
        val plan = FortNotificationStreams.reconcile(running, wanted)
        for (name in plan.stop) {
            streams.remove(name)?.let { closeStream(it, "service removed") }
        }
        for ((name, url) in plan.start) {
            val stream = Stream(session.fortName, name, url)
            streams[name] = stream
            connectIfNeeded(stream, forceReconnect = true)
        }
        if (plan.stop.isNotEmpty() || plan.start.isNotEmpty()) {
            Log.i(TAG, "Notification streams: ${streams.keys.joinToString()}")
        }
        publishStreamStatus()
    }

    private fun connectIfNeeded(stream: Stream, forceReconnect: Boolean = false) {
        if (stoppedByAuthFailure || stream.closed) return
        if (sessionStore.load() == null) {
            stopForegroundServiceCleanly()
            return
        }
        if (sessionStore.mainFort() != stream.fort) {
            // The service is told to start with the new fort right after its sign-in is stored.
            leaveOtherForts()
            return
        }

        if (stream.webSocket != null && !forceReconnect) return

        cancelReconnect(stream)
        val previous = stream.webSocket
        stream.webSocket = null
        stream.connected = false
        if (stream.isSharkfin) isConnected = false
        previous?.cancel()

        val bearer: String
        val lastId: Long
        val wsUrl: String
        if (stream.isSharkfin) {
            val ticket = sessionStore.sharkfinTicket()
            stream.ticket = ticket
            if (ticket == null || ticket.key.fort != stream.fort) {
                stream.ticket = null
                scheduleReconnect(stream, statusText = "Reconnecting…")
                return
            }
            bearer = ticket.sessionToken
            lastId = ticket.cursor
            wsUrl = NotificationProtocol.buildSubscribeUrl(
                serverUrl = ticket.serverUrl,
                since = if (lastId > 0L) lastId else null,
            )
        } else {
            val token = sessionStore.loadOidcToken()
            if (sessionStore.mainFort() != stream.fort) return leaveOtherForts() // it may be the other one's token
            if (token == null) {
                stream.awaitingAuth = true
                requestAuthRefresh(stream.service)
                scheduleReconnect(stream, delayOverrideMs = AUTH_RETRY_MS)
                return
            }
            bearer = token
            val isFlow = stream.service == SudoApprovals.FLOW
            // With a grant for pushes, the fetch after a wake moves the same cursor.
            val flowTicket = if (isFlow) sessionStore.flowTicket()?.takeIf { it.key.fort == stream.fort } else null
            stream.ticket = flowTicket
            lastId = flowTicket?.cursor ?: sessionStore.getServiceCursor(stream.fort, stream.service)
            wsUrl = NotificationProtocol.buildStreamUrl(
                endpointUrl = stream.endpointUrl.orEmpty(),
                since = if (lastId > 0L) lastId else null,
                // An agent waits for the answer to its sudo request.
                delaySec = if (isFlow) null else NotificationProtocol.DEFAULT_DELAY_SEC,
                dismiss = isFlow,
            )
        }

        val requestBuilder = try {
            Request.Builder()
                .url(wsUrl)
                .header("Authorization", "Bearer $bearer")
        } catch (e: IllegalArgumentException) {
            Log.w(TAG, "Invalid notification URL for ${stream.service}: ${e.message}")
            return
        }
        if (lastId > 0L) {
            requestBuilder.header("Last-Event-ID", lastId.toString())
        }

        stream.lastRxElapsedMs = SystemClock.elapsedRealtime()
        if (stream.isSharkfin) updateServiceNotification("Connecting…")

        val ticket = stream.ticket
        val cursorHold = ReplayCursorHold(ticket?.held ?: sessionStore.getHeldCriticals(stream.fort, stream.service))
        stream.cursorHold = cursorHold
        // A frame wasn't handled, so no later one may move the cursor past it.
        var broken = false
        stream.webSocket = client.newWebSocket(requestBuilder.build(), object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
                mainHandler.post {
                    if (stream.webSocket !== webSocket) return@post
                    cancelReconnect(stream)
                    stream.reconnectAttempt = 0
                    stream.lastRxElapsedMs = SystemClock.elapsedRealtime()
                    stream.connected = true
                    stream.awaitingAuth = false
                    if (stream.isSharkfin) {
                        isConnected = true
                        lastError = null
                        updateServiceNotification(connectedStatusText())
                    }
                    Log.i(TAG, "Notification WebSocket connected (${stream.service})")
                    // Whatever happened to sudo requests while there was no connection.
                    if (stream.service == SudoApprovals.FLOW) SudoApprovals.sync(this@SharkfinNotificationService)
                    publishStreamStatus()
                }
            }

            override fun onMessage(webSocket: WebSocket, text: String) {
                if (broken || stream.webSocket !== webSocket) return
                stream.lastRxElapsedMs = SystemClock.elapsedRealtime()
                when (val frame = NotificationProtocol.parseIncomingFrame(text)) {
                    IncomingFrame.Ping -> {
                        webSocket.send("""{"type":"pong"}""")
                    }
                    IncomingFrame.Pong -> {
                        cursorHold.pongReceived()?.let { advanceCursor(stream, cursorHold, it) }
                    }
                    IncomingFrame.Ignored -> {
                        Log.d(TAG, "Ignored non-notification frame (${stream.service})")
                    }
                    is IncomingFrame.Malformed -> {
                        Log.w(TAG, "Dropped unreadable frame (${stream.service}): ${frame.reason}")
                    }
                    is IncomingFrame.Dismiss -> {
                        if (ticket != null && !sessionStore.accounts.dismissed(ticket, frame)) {
                            replaceStale(stream, webSocket)
                            return
                        }
                        BellNative.apply(stream.fort, stream.service, text)
                        cancelNotificationsForChannel(stream.fort, stream.service, frame.channel, frame.upToId)
                        // Shown while this service didn't run.
                        if (ticket != null) FetchedTray.dismiss(this@SharkfinNotificationService, ticket.key, frame)
                        if (stream.service == SudoApprovals.FLOW) {
                            // Again after the look at Flow: one that waited for an earlier look may be posted by then.
                            SudoApprovals.sync(this@SharkfinNotificationService) {
                                cancelNotificationsForChannel(stream.fort, stream.service, frame.channel, frame.upToId)
                            }
                        }
                    }
                    is IncomingFrame.Message ->
                        if (ticket != null) {
                            if (!handleWithTicket(stream, webSocket, ticket, cursorHold, frame, text)) {
                                broken = true
                                webSocket.cancel() // connects again after a while, and replays it
                            }
                        } else {
                            handleMessage(stream, cursorHold, frame, text)
                        }
                }
            }

            override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                if (stream.webSocket !== webSocket) return
                webSocket.close(1000, null)
            }

            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                mainHandler.post {
                    if (stream.webSocket !== webSocket) return@post
                    stream.webSocket = null
                    stream.connected = false
                    if (stream.isSharkfin) isConnected = false
                    publishStreamStatus()
                    scheduleReconnect(stream, statusText = "Disconnected ($code)")
                }
            }

            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                val code = response?.code
                mainHandler.post {
                    if (stream.webSocket !== webSocket) return@post
                    stream.webSocket = null
                    stream.connected = false
                    if (stream.isSharkfin) isConnected = false
                    publishStreamStatus()
                    // Not the sign-in that is stored now.
                    if (sessionStore.mainFort() != stream.fort) return@post leaveOtherForts()
                    if (stream.isSharkfin && code == 401) {
                        handleSharkfinSessionExpired()
                        return@post
                    }
                    if (!stream.isSharkfin && (code == 401 || code == 403)) {
                        // The OIDC access token expired or was rejected: ask the shell for a
                        // refreshed one, and retry slowly in case no shell is running.
                        Log.w(TAG, "Notification stream ${stream.service} rejected the OIDC token ($code)")
                        stream.awaitingAuth = true
                        requestAuthRefresh(stream.service)
                        scheduleReconnect(stream, delayOverrideMs = AUTH_RETRY_MS)
                        return@post
                    }
                    val msg = t.message ?: "HTTP ${code ?: "error"}"
                    if (stream.isSharkfin) lastError = msg
                    Log.w(TAG, "WebSocket failure (${stream.service}): $msg")
                    scheduleReconnect(stream, statusText = "Reconnecting…")
                }
            }
        })
    }

    /** The fetch after a wake ([FortAccounts.fromPage]) moves the same cursor. `false` when it couldn't be stored. */
    private fun handleWithTicket(
        stream: Stream,
        webSocket: WebSocket,
        ticket: ReplayTicket,
        cursorHold: ReplayCursorHold,
        frame: IncomingFrame.Message,
        text: String,
    ): Boolean {
        val critical = NotificationProtocol.tier(frame) == NotificationTier.CRITICAL
        val handled = try {
            sessionStore.accounts.fromStream(ticket, frame, critical) {
                // Before the cursor moves, so a kill in between replays the message instead of
                // losing it; and before suppression, which only silences the tray.
                BellNative.apply(stream.fort, stream.service, text)
                postOrSync(stream, frame, critical)
            }
        } catch (e: IOException) {
            Log.w(TAG, "Cursor not stored: ${e.message}")
            return false
        }
        when (handled) {
            FortAccounts.Handling.STALE -> replaceStale(stream, webSocket)
            FortAccounts.Handling.DUPLICATE, FortAccounts.Handling.DISMISSED ->
                Log.d(TAG, "Skipping ${stream.service} id=${frame.id}: $handled")
            FortAccounts.Handling.NEW -> Unit
        }
        if (handled == FortAccounts.Handling.STALE || frame.id <= 0L) return true
        // Also a replayed one: this connection has to see it before the cursor can pass it.
        if (critical) cursorHold.hold(frame.id, SystemClock.elapsedRealtime()) else cursorHold.release(frame.id)
        return true
    }

    /** The sign-in or the replay epoch of this connection is over: what it sends no longer counts. */
    private fun replaceStale(stream: Stream, webSocket: WebSocket) {
        mainHandler.post {
            if (stream.webSocket !== webSocket) return@post
            Log.i(TAG, "Notification stream ${stream.service} starts again")
            connectIfNeeded(stream, forceReconnect = true)
        }
    }

    private fun handleMessage(
        stream: Stream,
        cursorHold: ReplayCursorHold,
        frame: IncomingFrame.Message,
        text: String,
    ) {
        val critical = NotificationProtocol.tier(frame) == NotificationTier.CRITICAL
        if (frame.id > 0L) {
            val prevId = sessionStore.getServiceCursor(stream.fort, stream.service)
            if (frame.id <= prevId) {
                Log.d(TAG, "Skipping duplicate notification ${stream.service} id=${frame.id} <= $prevId")
                return
            }
            if (frame.id in cursorHold.ids) {
                // Replayed because it had not moved the cursor yet.
                cursorHold.hold(frame.id, SystemClock.elapsedRealtime())
                Log.d(TAG, "Skipping replayed critical notification ${stream.service} id=${frame.id}")
                return
            }
        }
        // Before the cursor moves, so a kill in between replays the message instead of
        // losing it; and before suppression, which only silences the tray.
        BellNative.apply(stream.fort, stream.service, text)
        if (frame.id > 0L) {
            if (critical) {
                cursorHold.hold(frame.id, SystemClock.elapsedRealtime())
                sessionStore.saveHeldCriticals(stream.fort, stream.service, cursorHold.ids)
            } else {
                advanceCursor(stream, cursorHold, frame.id)
            }
        }
        postOrSync(stream, frame, critical)
    }

    private fun postOrSync(stream: Stream, frame: IncomingFrame.Message, critical: Boolean) {
        if (stream.service == SudoApprovals.FLOW) {
            // A sudo request is read, checked and shown by itself, not as Flow's notification.
            SudoApprovals.sync(this) {
                if (!SudoApprovals.shows(frame.channel)) postUnlessSuppressed(stream.fort, stream.service, frame, critical)
            }
        } else {
            postUnlessSuppressed(stream.fort, stream.service, frame, critical)
        }
    }

    private fun postUnlessSuppressed(fort: String, service: String, frame: IncomingFrame.Message, critical: Boolean) {
        val suppressionReason = prefsStore.suppressionReasonNow(critical)
        if (suppressionReason != null) {
            Log.i(TAG, "Suppressed notification $service id=${frame.id} channel=${frame.channel ?: "-"} reason=$suppressionReason")
            return
        }
        Log.i(TAG, "Notification received $service id=${frame.id} channel=${frame.channel ?: "-"} urgency=${frame.urgency}")
        postIncomingNotification(fort, service, frame)
    }

    private fun advanceCursor(stream: Stream, cursorHold: ReplayCursorHold, id: Long) {
        val ticket = stream.ticket
        if (ticket != null) {
            try {
                if (sessionStore.accounts.advance(ticket, id)) cursorHold.release(id)
            } catch (e: IOException) {
                Log.w(TAG, "Cursor not stored: ${e.message}")
            }
            return
        }
        sessionStore.updateServiceCursor(stream.fort, stream.service, id)
        cursorHold.release(id)
        sessionStore.saveHeldCriticals(stream.fort, stream.service, cursorHold.ids)
    }

    private fun handleSharkfinSessionExpired() {
        stoppedByAuthFailure = true
        lastError = "Session expired (401)"
        sessionStore.clearToken()
        for (stream in streams.values) {
            cancelReconnect(stream)
            stream.webSocket?.cancel()
            stream.webSocket = null
            stream.connected = false
        }
        publishStreamStatus()
        updateServiceNotification("Session expired. Tap to sign in.")
        postSessionExpiredNotification()
    }

    /** Asks the shell (when its WebView is alive) for a refreshed OIDC token, at most every 30 s. */
    private fun requestAuthRefresh(service: String) {
        val now = SystemClock.elapsedRealtime()
        if (lastAuthRefreshRequestMs != 0L && now - lastAuthRefreshRequestMs < AUTH_REFRESH_MIN_INTERVAL_MS) return
        lastAuthRefreshRequestMs = now
        val delivered = MainActivity.requestNotificationAuthRefresh(service)
        Log.i(TAG, "Requested OIDC token refresh for $service (shell ${if (delivered) "notified" else "not running"})")
    }

    private fun scheduleReconnect(stream: Stream, statusText: String? = null, delayOverrideMs: Long? = null) {
        if (stoppedByAuthFailure || stream.closed) return
        stream.connected = false
        if (stream.isSharkfin) {
            isConnected = false
            statusText?.let { updateServiceNotification(it) }
        }
        cancelReconnect(stream)
        val delayMs = delayOverrideMs ?: NotificationProtocol.computeBackoffMs(stream.reconnectAttempt)
        stream.reconnectAttempt = (stream.reconnectAttempt + 1).coerceAtMost(10)
        val task = Runnable {
            stream.reconnectRunnable = null
            connectIfNeeded(stream, forceReconnect = true)
        }
        stream.reconnectRunnable = task
        mainHandler.postDelayed(task, delayMs)
    }

    private fun cancelReconnect(stream: Stream) {
        stream.reconnectRunnable?.let { mainHandler.removeCallbacks(it) }
        stream.reconnectRunnable = null
    }

    private fun handleDozeHeartbeat() {
        if (stoppedByAuthFailure) return
        val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
        val wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "workfort:ws_heartbeat")
        wakeLock.acquire(5_000L)
        try {
            if (streams.isEmpty()) {
                streams[FortNotificationStreams.SHARKFIN] = Stream(sessionStore.mainFort(), FortNotificationStreams.SHARKFIN, null)
                reconcileServiceStreams()
            }
            for (stream in streams.values.toList()) {
                // A rejected stream retries on its own (slow) timer or a fresh token.
                if (stream.awaitingAuth) continue
                val ws = stream.webSocket
                val elapsedSinceRx = SystemClock.elapsedRealtime() - stream.lastRxElapsedMs
                if (ws == null || elapsedSinceRx > PONG_TIMEOUT_MS) {
                    connectIfNeeded(stream, forceReconnect = true)
                } else {
                    stream.cursorHold.pingSent(SystemClock.elapsedRealtime())
                    ws.send("""{"type":"ping"}""")
                }
            }
            if (isConnected) {
                updateServiceNotification(connectedStatusText())
            }
            SudoApprovals.syncIfStale(this)
        } finally {
            scheduleNextHeartbeat()
            if (wakeLock.isHeld) {
                wakeLock.release()
            }
        }
    }

    private fun publishStreamStatus() {
        streamStatus = streams.values
            .filter { !it.isSharkfin }
            .associate { it.service to it.connected }
    }

    private fun scheduleNextHeartbeat() {
        if (mode != ConnectionMode.ALWAYS) {
            mainHandler.removeCallbacks(openHeartbeat)
            if (mode == ConnectionMode.WHILE_OPEN) mainHandler.postDelayed(openHeartbeat, HEARTBEAT_INTERVAL_MS)
            return
        }
        val triggerAt = SystemClock.elapsedRealtime() + HEARTBEAT_INTERVAL_MS
        val pi = heartbeatPendingIntent()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            alarmManager.setAndAllowWhileIdle(AlarmManager.ELAPSED_REALTIME_WAKEUP, triggerAt, pi)
        } else {
            alarmManager.set(AlarmManager.ELAPSED_REALTIME_WAKEUP, triggerAt, pi)
        }
    }

    private fun cancelHeartbeat() {
        mainHandler.removeCallbacks(openHeartbeat)
        alarmManager.cancel(heartbeatPendingIntent())
    }

    private fun heartbeatPendingIntent(): PendingIntent = servicePendingIntent(ACTION_HEARTBEAT, 100)

    private fun servicePendingIntent(serviceAction: String, requestCode: Int): PendingIntent {
        val intent = Intent(this, SharkfinNotificationService::class.java).apply {
            action = serviceAction
        }
        val flags = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            PendingIntent.getForegroundService(this, requestCode, intent, flags)
        } else {
            PendingIntent.getService(this, requestCode, intent, flags)
        }
    }

    /** Tracks the critical notifications a previous instance of this service left in the tray. */
    private fun adoptCriticals() {
        val active = try {
            getSystemService(NotificationManager::class.java).activeNotifications
        } catch (e: RuntimeException) {
            Log.w(TAG, "Could not read the active notifications: ${e.javaClass.simpleName}")
            return
        }
        synchronized(criticalLock) {
            for (posted in active.sortedBy { it.postTime }) {
                val ref = CriticalRef.from(posted.notification.extras) ?: continue
                trackCritical(ref.copy(notifId = posted.id, fort = ref.fort.ifEmpty { sessionStore.mainFort() }), posted.notification)
            }
        }
    }

    /** Call with [criticalLock] held. */
    private fun trackCritical(ref: CriticalRef, notification: Notification) {
        criticals.add(
            CriticalRepeat.Entry(ref.notifId, FortNotificationStreams.source(ref.fort, ref.service), ref.channel, ref.messageId, notification),
            SystemClock.elapsedRealtime(),
        )
        scheduleCriticalCheck()
    }

    /** Stops the reminders of what [select] removes, and takes those notifications out of the tray. */
    private fun cancelCriticals(select: (CriticalRepeat<Notification>) -> List<Int>): Int =
        synchronized(criticalLock) {
            val gone = select(criticals)
            val nm = NotificationManagerCompat.from(this)
            gone.forEach { nm.cancel(it) }
            if (gone.isNotEmpty()) scheduleCriticalCheck()
            gone.size
        }

    /**
     * Alerts again for the newest unread critical notification if that is due. The handler
     * and the alarm (for when the phone sleeps) both call this; only the first one alerts.
     */
    private fun remindCritical() {
        var alerted = false
        synchronized(criticalLock) {
            val due = criticals.poll(SystemClock.elapsedRealtime())
            if (due != null && canPostNotifications() && prefsStore.suppressionReasonNow(critical = true) == null) {
                holdAwakeForAlert()
                // Same id: it alerts again in place instead of adding another notification.
                NotificationManagerCompat.from(this).notify(due.notifId, due.payload)
                alerted = true
            }
            scheduleCriticalCheck()
        }
        if (alerted) flashForCritical()
    }

    private fun flashForCritical() {
        if (prefsStore.load().criticalFlash) criticalFlash.pulse()
    }

    /** Keeps the CPU up long enough to alert and blink the flash; released by its timeout. */
    private fun holdAwakeForAlert() {
        val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
        pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "workfort:critical_alert").acquire(3_000L)
    }

    /** Sets, moves or cancels both reminder timers. Call with [criticalLock] held. */
    private fun scheduleCriticalCheck() {
        mainHandler.removeCallbacks(criticalCheck)
        val pi = servicePendingIntent(ACTION_CRITICAL_REPEAT, 101)
        val delayMs = criticals.delayMs(SystemClock.elapsedRealtime())
        if (delayMs == null) {
            alarmManager.cancel(pi)
            return
        }
        mainHandler.postDelayed(criticalCheck, delayMs)
        if (mode != ConnectionMode.ALWAYS) return // the phone is in use
        val triggerAt = SystemClock.elapsedRealtime() + delayMs
        try {
            // Allowed without a permission while the app is exempt from battery optimization.
            alarmManager.setExactAndAllowWhileIdle(AlarmManager.ELAPSED_REALTIME_WAKEUP, triggerAt, pi)
        } catch (_: SecurityException) {
            alarmManager.setAndAllowWhileIdle(AlarmManager.ELAPSED_REALTIME_WAKEUP, triggerAt, pi)
        }
    }

    private fun registerNetworkObserver() {
        val cb = object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) {
                mainHandler.post {
                    if (stoppedByAuthFailure) return@post
                    for (stream in streams.values.toList()) {
                        if (stream.webSocket == null && !stream.awaitingAuth) {
                            stream.reconnectAttempt = 0
                            connectIfNeeded(stream, forceReconnect = false)
                        }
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

    private fun updateServiceNotification(status: String) = serviceStatus.update(status)

    private fun postIncomingNotification(fort: String, streamService: String, msg: IncomingFrame.Message) {
        if (!canPostNotifications()) return
        val tier = NotificationProtocol.tier(msg)
        val critical = tier == NotificationTier.CRITICAL
        // Per-app sound channels: Sharkfin may be listed under either catalog name.
        val service = if (streamService == FortNotificationStreams.SHARKFIN) {
            SERVICE_NAMES.firstOrNull { soundStore.hasService(it) } ?: SERVICE_NAMES.first()
        } else {
            streamService
        }
        val channelId = soundStore.channelFor(service, tier, msg.sound)
            ?: when (tier) {
                NotificationTier.CRITICAL -> CHANNEL_CRITICAL
                NotificationTier.ACTIVE -> CHANNEL_URGENT
                NotificationTier.PASSIVE -> CHANNEL_PASSIVE
            }
        val route = FortNotificationStreams.inFort(fort, FortNotificationStreams.routeFor(streamService, msg))
        val notifId = FortNotificationStreams.notificationId(streamService, msg.id, fort)
            ?: notificationIdGen.incrementAndGet()
        val ref = if (critical) CriticalRef(notifId, streamService, msg.id, msg.channel, fort) else null
        val openIntent = Intent(this, MainActivity::class.java).apply {
            action = Intent.ACTION_VIEW
            data = Uri.parse("workfort://open?route=${Uri.encode(route)}")
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
            ref?.let { putExtras(it.toBundle()) }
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
            .addExtras(FetchedTray.mark(fort, streamService, msg))
            .setWhen(System.currentTimeMillis())
            .setShowWhen(true)
            .setPriority(
                when (tier) {
                    NotificationTier.CRITICAL -> NotificationCompat.PRIORITY_MAX
                    NotificationTier.ACTIVE -> NotificationCompat.PRIORITY_HIGH
                    NotificationTier.PASSIVE -> NotificationCompat.PRIORITY_DEFAULT
                },
            )
            .setCategory(NotificationCompat.CATEGORY_MESSAGE)

        sessionStore.fortLabel(fort).ifEmpty { null }?.let { builder.setSubText(it) }

        // Per-app cooldown: a burst from one app alerts once. Critical ones always alert.
        val now = SystemClock.elapsedRealtime()
        val last = lastAlertAt[service]
        if (!critical && last != null && now - last < SOUND_COOLDOWN_MS) {
            builder.setSilent(true)
        } else {
            lastAlertAt[service] = now
        }
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
            when {
                soundStore.isMuted(service) -> builder.setSilent(true)
                else -> (
                    soundStore.legacySoundUri(service, tier, msg.sound)
                        ?: if (critical) criticalSoundUri(this) else null
                    )?.let { builder.setSound(it) }
            }
            if (critical) {
                builder.setLights(Color.RED, 500, 500)
                if (!soundStore.isMuted(service)) builder.setVibrate(NotificationSoundStore.CRITICAL_VIBRATION)
            }
        }

        if (!msg.body.isNullOrEmpty()) {
            builder.setContentText(msg.body)
            builder.setStyle(NotificationCompat.BigTextStyle().bigText(msg.body))
        }

        if (ref != null) {
            val dismissIntent = Intent(this, CriticalDismissReceiver::class.java).putExtras(ref.toBundle())
            builder.addExtras(ref.toBundle())
            builder.setDeleteIntent(
                PendingIntent.getBroadcast(
                    this,
                    notifId,
                    dismissIntent,
                    PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
                ),
            )
            holdAwakeForAlert()
            synchronized(criticalLock) {
                val notification = builder.build()
                NotificationManagerCompat.from(this).notify(notifId, notification)
                trackCritical(ref, notification)
            }
            flashForCritical()
            return
        }

        if (!msg.channel.isNullOrEmpty() && msg.id > 0L) {
            recordPostedNotification(notifId, fort, streamService, msg.channel, msg.id)
        }
        NotificationManagerCompat.from(this).notify(notifId, builder.build())
    }

    private fun recordPostedNotification(notifId: Int, fort: String, service: String, channel: String, messageId: Long) {
        synchronized(postedLock) {
            postedNotifications.removeAll { it.notifId == notifId }
            postedNotifications.addLast(PostedNotification(notifId, fort, service, channel, messageId))
            while (postedNotifications.size > MAX_TRACKED_NOTIFICATIONS) {
                postedNotifications.removeFirst()
            }
        }
    }

    private fun cancelNotificationsForChannel(fort: String, service: String, channel: String, upToId: Long) {
        val criticalCount = cancelCriticals { it.dismissChannel(FortNotificationStreams.source(fort, service), channel, upToId) }
        if (criticalCount > 0) {
            Log.i(TAG, "Dismissed $criticalCount critical notification(s) for $service channel=$channel up_to_id=$upToId")
        }
        val toCancel = mutableListOf<Int>()
        synchronized(postedLock) {
            val iter = postedNotifications.iterator()
            while (iter.hasNext()) {
                val entry = iter.next()
                if (entry.fort == fort && entry.service == service && entry.channel == channel && entry.messageId <= upToId) {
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
        Log.i(TAG, "Dismissed ${toCancel.size} notification(s) for $service channel=$channel up_to_id=$upToId")
    }

    /** Nothing of a fort stays in the tray after its sign-out. */
    private fun takeAway(fort: String) {
        cancelCriticals { it.dismissServices { source -> source.startsWith(FortNotificationStreams.source(fort, "")) } }
        val gone = synchronized(postedLock) {
            postedNotifications.filter { it.fort == fort }.also { postedNotifications.removeAll(it) }
        }
        val nm = NotificationManagerCompat.from(this)
        gone.forEach { nm.cancel(it.notifId) }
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

    private fun canPostNotifications(): Boolean = canPostNotifications(this)

    companion object {
        private const val TAG = "SharkfinNotifService"
        private const val CHANNEL_SERVICE = "workfort_service"
        const val CHANNEL_CRITICAL = NotificationSoundRules.FALLBACK_CRITICAL_CHANNEL
        const val CHANNEL_URGENT = "workfort_urgent"
        const val CHANNEL_PASSIVE = "workfort_passive"
        private const val NOTIF_ID_SERVICE = 1001
        private const val NOTIF_ID_EXPIRED = 1002
        private const val HEARTBEAT_INTERVAL_MS = 55_000L
        private const val PONG_TIMEOUT_MS = 150_000L
        private const val MAX_TRACKED_NOTIFICATIONS = 200
        private const val SOUND_COOLDOWN_MS = 1_500L
        /** Retry delay of a stream whose OIDC token was rejected (until a fresh token arrives). */
        private const val AUTH_RETRY_MS = 5 * 60_000L
        private const val AUTH_REFRESH_MIN_INTERVAL_MS = 30_000L
        /** Catalog names this socket's app may be listed under (per-app sound channels). */
        private val SERVICE_NAMES = listOf("sharkfin", "chat")

        const val ACTION_START = "com.workfort.app.action.START_NOTIFICATIONS"
        const val ACTION_STOP = "com.workfort.app.action.STOP_NOTIFICATIONS"
        const val ACTION_HEARTBEAT = "com.workfort.app.action.HEARTBEAT"
        private const val ACTION_MODE = "com.workfort.app.action.CONNECTION_MODE"

        /** The intent came through `startForegroundService`. */
        private const val EXTRA_FOREGROUND = "foreground"
        const val ACTION_REFRESH_STATUS = "com.workfort.app.action.REFRESH_STATUS"
        const val ACTION_UPDATE_AUTH = "com.workfort.app.action.UPDATE_NOTIFICATION_AUTH"

        /** Reminder alarm of the unread critical notifications. */
        const val ACTION_CRITICAL_REPEAT = "com.workfort.app.action.CRITICAL_REPEAT"

        /** The running service; set between `onCreate` and `onDestroy`. */
        @Volatile private var instance: SharkfinNotificationService? = null

        fun createNotificationChannels(context: Context) {
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
            val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager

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

            nm.deleteNotificationChannel(NotificationSoundRules.OBSOLETE_CRITICAL_CHANNEL)
            nm.createNotificationChannel(
                NotificationChannel(
                    CHANNEL_CRITICAL,
                    "Critical alerts",
                    NotificationManager.IMPORTANCE_HIGH,
                ).apply {
                    NotificationSoundStore.styleCritical(this)
                    setSound(
                        criticalSoundUri(context),
                        AudioAttributes.Builder()
                            .setUsage(AudioAttributes.USAGE_NOTIFICATION)
                            .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                            .build(),
                    )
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

        private fun criticalSoundUri(context: Context): Uri = Uri.parse("android.resource://${context.packageName}/${R.raw.critical_alert}")

        /**
         * Shows a notification that was fetched from the main fort after a wake, like one from
         * the stream. `false` when the service doesn't run.
         */
        fun showFetched(fort: String, from: String, frame: IncomingFrame.Message): Boolean {
            val service = instance ?: return false
            service.postUnlessSuppressed(
                fort,
                from,
                frame,
                critical = NotificationProtocol.tier(frame) == NotificationTier.CRITICAL,
            )
            return true
        }

        /** What [fort] said was read elsewhere, also learnt after a wake. */
        fun dismissFetched(fort: String, from: String, frame: IncomingFrame.Dismiss) {
            instance?.cancelNotificationsForChannel(fort, from, frame.channel, frame.upToId)
        }

        /** The user signed out of [fort] or removed it. */
        fun clearFort(fort: String) {
            instance?.takeAway(fort)
        }

        /** The user tapped or swiped away the critical notification [notifId]. */
        fun criticalHandled(notifId: Int) {
            instance?.cancelCriticals { it.dismissNotification(notifId) }
        }

        /** The critical notification of [service]'s message [messageId] was read in the shell. */
        fun dismissCritical(context: Context, service: String, messageId: Long) {
            val fort = SecureSessionStore(context).mainFort()
            val dismissed = instance?.cancelCriticals { it.dismissMessage(FortNotificationStreams.source(fort, service), messageId) } ?: 0
            if (dismissed == 0) {
                // Not tracked (the service is not running): it may still be in the tray.
                FortNotificationStreams.notificationId(service, messageId, fort)
                    ?.let { NotificationManagerCompat.from(context).cancel(it) }
            }
        }

        @Volatile var isRunning: Boolean = false
            private set
        @Volatile var isConnected: Boolean = false
            private set
        @Volatile var lastError: String? = null
            private set
        /** Non-Sharkfin notification streams by service name, and whether each is connected. */
        @Volatile var streamStatus: Map<String, Boolean> = emptyMap()
            private set

        /** [ConnectionMode.OFF] while it doesn't run. */
        @Volatile var mode: ConnectionMode = ConnectionMode.OFF
            private set

        /** Connects, if [NotificationConnection] has it run now. */
        fun start(context: Context) = startFor(context, ACTION_START)

        /** Runs from now on as [NotificationConnection] says, and keeps the connections it has. */
        fun change(context: Context) = startFor(context, ACTION_MODE)

        private fun startFor(context: Context, what: String) {
            val intent = Intent(context, SharkfinNotificationService::class.java).setAction(what)
            try {
                when (NotificationConnection.mode()) {
                    ConnectionMode.ALWAYS -> ContextCompat.startForegroundService(context, intent.putExtra(EXTRA_FOREGROUND, true))
                    ConnectionMode.WHILE_OPEN -> context.startService(intent)
                    ConnectionMode.OFF -> Unit
                }
            } catch (e: IllegalStateException) {
                // Android doesn't allow it in the background. It starts when the app is opened.
                Log.w(TAG, "not started: ${e.javaClass.simpleName}")
            }
        }

        fun stop(context: Context) {
            // Nothing of it is left where pushes had taken over, and Android refuses to start it there.
            if (StorePush.AVAILABLE && !isRunning) return
            tell(context, ACTION_STOP)
        }

        /**
         * Pushes take over: the tray keeps its notifications. On the main thread. A start that is on
         * its way isn't stopped, as Android ends the app for that; it sees by itself that it isn't needed.
         */
        fun end() {
            instance?.let { if (it.lastStart != 0) it.stopSelf(it.lastStart) }
        }

        /** Flow has just become able to wake this phone, and its stream still has a cursor of its own. */
        fun adoptFlow(context: Context) {
            val service = instance ?: return
            service.mainHandler.post {
                val flow = service.streams[SudoApprovals.FLOW] ?: return@post
                if (flow.ticket == null && service.sessionStore.flowTicket() != null) updateAuth(context)
            }
        }

        private fun tell(context: Context, what: String) {
            try {
                context.startService(Intent(context, SharkfinNotificationService::class.java).setAction(what))
            } catch (e: IllegalStateException) {
                Log.w(TAG, "not told: ${e.javaClass.simpleName}") // it was just stopped
            }
        }

        /** The OIDC token or the notification services changed: reconcile and retry rejected streams. */
        fun updateAuth(context: Context) {
            if (isRunning) tell(context, ACTION_UPDATE_AUTH)
        }

        fun canPostNotifications(context: Context): Boolean {
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return true
            return ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) ==
                PackageManager.PERMISSION_GRANTED
        }

        /** Preferences or the notification permission changed: shows the current status again. */
        fun refreshStatus(context: Context) {
            if (isRunning) tell(context, ACTION_REFRESH_STATUS)
        }
    }
}
