// SPDX-License-Identifier: Apache-2.0
package com.workfort.app

import android.annotation.SuppressLint
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.net.ConnectivityManager
import android.net.Network
import android.os.Build
import android.os.SystemClock
import android.os.UserManager
import android.util.Log
import com.google.android.gms.tasks.Tasks
import com.google.firebase.FirebaseApp
import com.google.firebase.FirebaseOptions
import com.google.firebase.messaging.FirebaseMessaging
import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage
import org.json.JSONObject
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

/** Connects [PushWakes] to Firebase Cloud Messaging and to Android. In builds for Google Play only. */
@SuppressLint("StaticFieldLeak") // the application's context
object StorePush : PushWakes.Host {
    const val AVAILABLE = true
    private const val TAG = "StorePush"
    private const val TOKEN_WAIT_S = 10L
    private const val RESUME_MIN_MS = 60_000L

    /** Part of the time that Android gives a push. */
    private const val SUDO_WAIT_MS = 8_000L

    private lateinit var app: Context
    @Volatile private var on = false
    private val worker = Executors.newSingleThreadExecutor()
    private val queued = AtomicBoolean()
    private val fetchToo = AtomicBoolean()
    private var resumedAt = 0L

    private val wakes by lazy {
        val http = pushHttpClient()
        PushWakes(SecureSessionStore(app).accounts, PushRelayClient(http), PushFortClient(http), this, Build.MODEL.orEmpty().take(60).ifBlank { "Android" })
    }

    fun start(app: Context) {
        this.app = app.applicationContext
        if (listOf(BuildConfig.FIREBASE_APP_ID, BuildConfig.FIREBASE_API_KEY, BuildConfig.FIREBASE_PROJECT_ID, BuildConfig.FIREBASE_SENDER_ID).any { it.isEmpty() }) {
            Log.i(TAG, "built without a Firebase app: no push")
            return
        }
        FirebaseApp.initializeApp(
            this.app,
            FirebaseOptions.Builder()
                .setApplicationId(BuildConfig.FIREBASE_APP_ID)
                .setApiKey(BuildConfig.FIREBASE_API_KEY)
                .setProjectId(BuildConfig.FIREBASE_PROJECT_ID)
                .setGcmSenderId(BuildConfig.FIREBASE_SENDER_ID)
                .build(),
        )
        on = true
        watchUnlock()
        watchNetwork()
        later(fetch = true)
    }

    fun accountsChanged() = later(fetch = false)

    /** The user turned pushes off or on: the grants end, or come back. */
    fun directChanged() = later(fetch = false)

    fun resumed() {
        val now = SystemClock.elapsedRealtime()
        if (resumedAt != 0L && now - resumedAt < RESUME_MIN_MS) return
        resumedAt = now
        later(fetch = true)
    }

    /** The app is no longer open. */
    fun left() = later(fetch = true)

    /** What the forts can wake this phone for. Empty when this build has no push, or nothing is readable yet. */
    fun coverage(): List<PushWakes.Coverage> = if (on) wakes.coverage() else emptyList()

    /** Whether pushes cover chat and sudo requests of the fort that is open, so that no connection has to stay. */
    fun covered(): Boolean = coverage().any { it.account.main && it.chat && it.approvals }

    /** Whether the relay or a fort doesn't know yet that this phone wants no more pushes from it. */
    fun disconnecting(): Boolean = on && wakes.disconnecting()

    /** The user doesn't want to wait for the next resume or network. */
    fun retry() = later(fetch = false)

    private fun later(fetch: Boolean) {
        if (!on) return
        if (fetch) fetchToo.set(true)
        if (!queued.compareAndSet(false, true)) return
        worker.execute {
            queued.set(false)
            if (!unlocked()) return@execute
            try {
                wakes.reconcile(fetchToo.getAndSet(false))
            } catch (e: RuntimeException) {
                Log.w(TAG, "push not up to date: ${e.javaClass.simpleName}")
            }
            // The stream of Flow and the fetches share a cursor from the first grant on.
            SharkfinNotificationService.adoptFlow(app)
            NotificationConnection.update(app)
            MainActivity.stateChanged()
        }
    }

    private fun unlocked() = app.getSystemService(UserManager::class.java).isUserUnlocked

    private fun watchUnlock() {
        if (unlocked()) return
        app.registerReceiver(
            object : BroadcastReceiver() {
                override fun onReceive(context: Context, intent: Intent?) {
                    app.unregisterReceiver(this)
                    later(fetch = true)
                }
            },
            IntentFilter(Intent.ACTION_USER_UNLOCKED),
        )
    }

    private fun watchNetwork() {
        app.getSystemService(ConnectivityManager::class.java).registerDefaultNetworkCallback(
            object : ConnectivityManager.NetworkCallback() {
                private var lost = false

                override fun onLost(network: Network) {
                    lost = true
                }

                override fun onAvailable(network: Network) {
                    if (lost) later(fetch = true)
                    lost = false
                }
            },
        )
    }

    /** On Firebase's own thread, which keeps the phone awake until this returns. */
    internal fun pushed(data: Map<String, String>) {
        if (!on) return
        // What came before the first unlock is fetched after it: see [watchUnlock].
        if (!unlocked()) return
        val result = wakes.onPush(data)
        Log.i(TAG, "push: $result")
        // The fetch may have found a session that needs a new grant.
        if (result == PushWakes.Wake.FETCHED || result == PushWakes.Wake.INCOMPLETE) later(fetch = false)
    }

    internal fun missed() = later(fetch = true)

    internal fun tokenChanged() = later(fetch = false)

    // ---- PushWakes.Host ------------------------------------------------------------------------

    override fun directOnly(): Boolean = NotificationPreferencesStore(app).load().directNotifications

    override fun providerToken(): String? = try {
        Tasks.await(FirebaseMessaging.getInstance().token, TOKEN_WAIT_S, TimeUnit.SECONDS)?.takeIf { it.isNotEmpty() }
    } catch (e: Exception) {
        Log.w(TAG, "no Firebase token: ${e.javaClass.simpleName}")
        null
    }

    override fun renewSession(account: FortAccount, refused: String): String? = try {
        if (account.key.isSignIn) renewSharkfin(account, refused) else auth(account, refused)?.optString("oidc_token")?.ifEmpty { null }
    } catch (e: Exception) {
        Log.w(TAG, "session not renewed: ${e.javaClass.simpleName}")
        null
    }

    private fun renewSharkfin(account: FortAccount, refused: String): String? {
        val token = GoHost.request("renew_session", JSONObject().put("fort", account.key.fort).put("refused", refused)) as? String
        if (account.main) HostAuth.sync(app)
        return token?.takeIf { it.isNotEmpty() }
    }

    /** The user's token for the services of [account]'s fort, and where those are. `null` when signed out there. */
    private fun auth(account: FortAccount, refused: String): JSONObject? {
        val answer = GoHost.request("notification_auth", JSONObject().put("fort", account.key.fort).put("refused", refused)) as? JSONObject
        return answer?.takeIf { it.getString("fort") == account.key.fort && it.optString("account") == account.key.account }
    }

    override fun access(account: FortAccount, service: String): PushWakes.Access? = try {
        val auth = auth(account, refused = "")
        val token = auth?.optString("oidc_token").orEmpty()
        val services = auth?.optJSONArray("services")?.let { FortNotificationStreams.parseServices(it.toString()) }
        val url = services?.firstOrNull { it.name == service }?.baseUrl
        val listed = auth?.optJSONArray("listed")
        val down = url == null && listed != null && (0 until listed.length()).any { listed.optString(it) == service }
        if (token.isEmpty() || services == null || down) {
            null
        } else {
            val store = SecureSessionStore(app)
            val cursor = store.getServiceCursor(account.key.fort, service)
            // Where its stream was, before this version or this grant.
            val earlier = if (cursor > 0L) ReplayState(cursor = cursor, held = store.getHeldCriticals(account.key.fort, service)) else null
            PushWakes.Access(url, token, earlier)
        }
    } catch (e: Exception) {
        Log.w(TAG, "no $service: ${e.javaClass.simpleName}")
        null
    }

    /** Reads all sudo requests that wait at the open fort. Another fort's are answered there, so they stay plain notifications. */
    override fun refresh(account: FortAccount): Boolean {
        if (account.key.service != SudoApprovals.FLOW || !account.main) return true
        account.sessionToken?.let { HostAuth.took(app, account.key.fort, it) }
        return SudoApprovals.syncNow(app, SUDO_WAIT_MS)
    }

    override fun show(account: FortAccount, item: NotificationPage.Item<IncomingFrame.Message>): Boolean {
        // Also of a fort that isn't open: its bell has it when the user changes to that fort.
        if (!BellNative.apply(account.key.fort, account.key.service, item.raw)) return false
        // A sudo request has its own notification, with its answers.
        if (account.main && account.key.service == SudoApprovals.FLOW && SudoApprovals.shows(item.frame.channel)) return true
        FetchedTray.show(app, account, item.frame)
        return true
    }

    override fun dismiss(account: FortAccount, item: NotificationPage.Item<IncomingFrame.Dismiss>) {
        BellNative.apply(account.key.fort, account.key.service, item.raw)
        SharkfinNotificationService.dismissFetched(account.key.fort, account.key.service, item.frame)
        FetchedTray.dismiss(app, account.key, item.frame)
    }

    override fun log(text: String) {
        Log.i(TAG, text)
    }
}

/** Firebase's half. A push only says which grant it is for; whatever else it has is ignored. */
class WakeService : FirebaseMessagingService() {
    override fun onMessageReceived(message: RemoteMessage) = StorePush.pushed(message.data)

    /** Google dropped some that waited too long. */
    override fun onDeletedMessages() = StorePush.missed()

    override fun onNewToken(token: String) = StorePush.tokenChanged()
}
