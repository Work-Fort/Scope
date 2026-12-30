package com.workfort.app

import android.Manifest
import android.app.KeyguardManager
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.os.SystemClock
import android.provider.Settings
import android.security.keystore.UserNotAuthenticatedException
import android.util.Base64
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import okhttp3.OkHttpClient
import org.json.JSONObject
import java.security.GeneralSecurityException
import java.security.ProviderException
import java.util.concurrent.CopyOnWriteArraySet
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/**
 * Agents' `sudo` requests that wait in Flow: keeps [SudoRequests] in step with it, shows
 * them in the tray, and signs and sends the answers. Everything that talks to Flow runs
 * on one thread, so a look at Flow and an answer never overlap.
 */
object SudoApprovals {
    /** Flow's name in the list of the fort's services. */
    const val FLOW = "flow"

    private const val TAG = "SudoApprovals"
    private const val CHANNEL = "workfort_sudo"
    private const val NOTIFICATION = 1003
    private const val RETRY_MS = 10_000L
    private const val MAX_RETRIES = 3
    /** How often to look without a hint from the notifications. */
    private const val STALE_MS = 10 * 60_000L
    private const val TOKEN_WAIT_MS = 15_000L
    private const val REFRESH_MIN_MS = 30_000L
    private const val WAKE_MS = 60_000L

    /** A receiver has 10 seconds in all, and a push not many more. */
    private const val ANSWER_TOKEN_WAIT_MS = 5_000L

    private const val PREFS = "workfort_sudo"
    private const val KEY_TOLD = "told"

    private val requests = SudoRequests()
    private val jobs = FixedJobs()
    private val worker = Executors.newSingleThreadScheduledExecutor()
    private val main = Handler(Looper.getMainLooper())
    private val listeners = CopyOnWriteArraySet<() -> Unit>()
    private val authLock = Object()

    @Volatile private var lastCompleteMs = 0L
    @Volatile private var retries = 0
    @Volatile private var lastRefreshMs = 0L

    /** Whose [requests] and [jobs] these are; "" before the first look. Written by [worker]. */
    @Volatile private var fort = ""
    @Volatile private var fortLabel = ""

    /** Whether the last look at Flow succeeded. */
    @Volatile var connected = false
        private set

    private val client: OkHttpClient by lazy {
        OkHttpClient.Builder()
            .callTimeout(30, TimeUnit.SECONDS)
            // The token is for Flow alone.
            .followRedirects(false)
            .build()
    }

    fun shows(item: String?): Boolean = requests.shows(item)

    fun summary(): String = requests.summary().toString()

    fun snapshot(view: SudoView, device: JSONObject?): JSONObject =
        requests.snapshot(view, connected, device)
            .put("jobs", if (view == SudoView.Jobs) jobs.toJson() else JSONObject.NULL)
            .apply { if (fortLabel.isNotEmpty()) put("fort", fortLabel) }

    fun detail(key: String): JSONObject? = requests.detail(key)

    /** Where the window goes from [view]; stays until Flow was asked at least once. */
    fun follow(view: SudoView): SudoView? = if (connected) requests.follow(view) else view

    /** [changed] is called on the main thread. */
    fun addListener(changed: () -> Unit) = listeners.add(changed)

    fun removeListener(changed: () -> Unit) = listeners.remove(changed)

    private fun changed() {
        main.post {
            listeners.forEach { it() }
            MainActivity.sudoApprovalsChanged()
        }
    }

    // ---- Following Flow --------------------------------------------------

    /** Looks at Flow, then runs [then] on the main thread, whether or not that worked. */
    fun sync(context: Context, then: (() -> Unit)? = null) {
        val app = context.applicationContext
        run(app) {
            retries = 0
            look(app)
            then?.let { main.post(it) }
        }
    }

    /** [sync] for a push: Android may stop the app as soon as this returns. `false`: not all of it was read in [waitMs]. */
    fun syncNow(context: Context, waitMs: Long): Boolean {
        val app = context.applicationContext
        val done = CountDownLatch(1)
        run(app) {
            try {
                retries = 0
                look(app)
            } finally {
                done.countDown()
            }
        }
        return done.await(waitMs, TimeUnit.MILLISECONDS) && lastCompleteMs != 0L
    }

    /** For the regular heartbeat: catches what no notification told. */
    fun syncIfStale(context: Context) {
        if (lastCompleteMs == 0L || SystemClock.elapsedRealtime() - lastCompleteMs > STALE_MS) sync(context)
    }

    /** Signed in, signed out, or got a new token. */
    fun authChanged(context: Context) {
        synchronized(authLock) { authLock.notifyAll() }
        sync(context)
    }

    private fun run(app: Context, delayMs: Long = 0, work: () -> Unit) {
        worker.schedule({
            val lock = (app.getSystemService(Context.POWER_SERVICE) as PowerManager)
                .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "workfort:sudo_approvals")
            lock.acquire(WAKE_MS)
            try {
                work()
            } catch (e: Exception) {
                Log.w(TAG, "Failed: ${e.javaClass.simpleName}")
            } finally {
                if (lock.isHeld) lock.release()
            }
        }, delayMs, TimeUnit.MILLISECONDS)
    }

    /** The Flow of [of], while the app shows that fort: never another one's, and never with another one's token. */
    private fun flow(app: Context, of: String): FlowApprovals? {
        val store = SecureSessionStore(app)
        if (store.mainFort() != of) throw OtherFort()
        if (store.load() == null) return null
        val service = store.loadNotificationServices().firstOrNull { it.name == FLOW }?.baseUrl
            // It didn't answer when the services were read. It can have woken this phone since.
            ?: store.flowTicket()?.takeIf { it.key.fort == of }?.serverUrl
        val token = store.loadOidcToken()
        // Again: the user may have changed forts between these.
        if (store.mainFort() != of) throw OtherFort()
        if (service == null) return null
        if (token == null) throw FlowStatus(401)
        return FlowApprovals(client, service, token, of) { Base64.encodeToString(it, Base64.NO_WRAP) }
    }

    /** The fort that the app shows now. What another one asked is no longer offered here. On [worker] only. */
    private fun atFort(app: Context): String {
        val store = SecureSessionStore(app)
        val now = store.mainFort()
        fortLabel = store.fortLabel(now)
        if (now != fort) {
            val moved = fort.isNotEmpty()
            requests.clear()
            jobs.clear()
            fort = now
            if (moved) {
                connected = false
                lastCompleteMs = 0L
                retries = 0
                lastRefreshMs = 0L
                post(app, alert = false)
                changed()
            }
        }
        return now
    }

    private fun look(app: Context) {
        val of = atFort(app)
        val before = connected
        var complete = false
        val change = try {
            val flow = flow(app, of)
            if (flow == null) {
                complete = true
                connected = false
                jobs.clear()
                requests.clear()
            } else {
                val waiting = flow.waiting(requests)
                complete = waiting.complete
                connected = true
                requests.sync(waiting.requests, waiting.broken)
            }
        } catch (e: Exception) {
            Log.i(TAG, "No requests from Flow: ${(e as? FlowStatus)?.message ?: e.javaClass.simpleName}")
            connected = false
            if ((e as? FlowStatus)?.status == 401) refreshToken()
            null
        }
        if (change != null) {
            val prefs = app.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
            val told = prefs.getStringSet(KEY_TOLD, null).orEmpty()
            // A restart of the phone empties the tray.
            val tray = "${Settings.Global.getInt(app.contentResolver, Settings.Global.BOOT_COUNT, 0)}\n$of"
            // Android stops the app between two pushes: what it alerted for before is not new after that.
            val alert = if (StorePush.AVAILABLE) SudoTold.isNew(told, tray, change.added.map { it.key }) else change.added.isNotEmpty()
            // Without any left, the tray may still have one from before the app was stopped.
            if (change.any || (complete && requests.count == 0)) post(app, alert)
            val now = SudoTold.after(told, tray, requests.all().map { it.key }, complete)
            if (StorePush.AVAILABLE && now != told) prefs.edit().putStringSet(KEY_TOLD, now).apply()
        } else if (complete) {
            post(app, alert = false) // signed out, or no Flow
        }
        if (change?.any == true || before != connected) changed()
        if (complete) {
            lastCompleteMs = SystemClock.elapsedRealtime()
        } else {
            lastCompleteMs = 0L
            if (retries < MAX_RETRIES) {
                retries += 1
                run(app, RETRY_MS) { look(app) }
            }
        }
    }

    /** The new token starts another look. Not too often, in case Flow refuses the new one as well. */
    private fun refreshToken() {
        val now = SystemClock.elapsedRealtime()
        if (lastRefreshMs != 0L && now - lastRefreshMs < REFRESH_MIN_MS) return
        lastRefreshMs = now
        MainActivity.requestNotificationAuthRefresh(FLOW)
    }

    // ---- Answering -------------------------------------------------------

    /**
     * Signs the user's decision on exactly the request named by [key] and passes it to
     * Flow. [done] runs in the end, in any case.
     */
    fun answer(context: Context, key: String, approve: Boolean, done: () -> Unit = {}) {
        val app = context.applicationContext
        if (lastCompleteMs == 0L && requests.get(key) == null) {
            // From the tray, and the app was stopped since. The key has the hash of the request, so
            // what is read again and signed is what the user saw.
            run(app) {
                try {
                    val old = SecureSessionStore(app).loadOidcToken()
                    look(app)
                    if (!connected && newToken(app, old, ANSWER_TOKEN_WAIT_MS)) look(app)
                } finally {
                    answerOpen(app, key, approve, done)
                }
            }
            return
        }
        answerOpen(app, key, approve, done)
    }

    private fun answerOpen(app: Context, key: String, approve: Boolean, done: () -> Unit) {
        val remote = requests.answer(key, System.currentTimeMillis(), approve)
        if (remote == null) {
            done()
            return
        }
        changed()
        run(app) {
            try {
                val signed = SudoDeviceKey.sign(app, RemoteApproval.statement(remote, approve))
                decide(app, remote, approve, signed)
                requests.answered(key)
            } catch (e: Exception) {
                Log.w(TAG, "No answer to ${remote.item}: ${(e as? FlowStatus)?.message ?: e.javaClass.simpleName}")
                requests.answerFailed(key, explain(e))
            }
            post(app, alert = requests.get(key) != null)
            changed()
            done()
            look(app)
        }
    }

    private fun decide(app: Context, remote: RemoteRequest, approve: Boolean, signed: SignedDecision) =
        withFlow(app, remote.fort) { it.decide(remote, approve, signed) }

    /** Calls Flow, and once more with a new token if the old one has run out. */
    private fun withFlow(app: Context, of: String, call: (FlowApprovals) -> Unit) {
        val old = SecureSessionStore(app).loadOidcToken()
        try {
            call(flow(app, of) ?: throw FlowStatus(401))
        } catch (e: FlowStatus) {
            if (e.status != 401 || !newToken(app, old)) throw e
            call(flow(app, of) ?: throw e)
        }
    }

    // ---- Fixed jobs of other machines ------------------------------------

    /** Reads the jobs again; the window hears of it like of any change. */
    fun loadJobs(context: Context) {
        val app = context.applicationContext
        run(app) {
            readJobs(app)
            changed()
        }
    }

    private fun readJobs(app: Context) {
        try {
            withFlow(app, atFort(app)) { it.readJobs(jobs) }
        } catch (e: Exception) {
            Log.i(TAG, "No fixed jobs from Flow: ${(e as? FlowStatus)?.message ?: e.javaClass.simpleName}")
            jobs.notFound(FixedJobs.explain(e))
        }
    }

    /** Signs that [job] is switched off and leaves that in Flow for its machine. */
    fun switchOff(context: Context, job: JobOff) {
        val app = context.applicationContext
        val of = fort // before the job is looked up: a change of forts clears the jobs first
        if (!jobs.has(job.item) || !jobs.start(job.item)) return
        changed()
        run(app) {
            var why: String? = null
            try {
                val signed = SudoDeviceKey.sign(app, FixedJobs.statement(job))
                withFlow(app, of) { it.switchOff(job.item, signed) }
                // Before the button comes back, so that the page knows that the machine has yet to answer.
                readJobs(app)
            } catch (e: Exception) {
                Log.w(TAG, "${job.item} isn't switched off: ${(e as? FlowStatus)?.message ?: e.javaClass.simpleName}")
                why = elsewhere(e) ?: signing(e) ?: FixedJobs.explain(e)
            } finally {
                jobs.end(job.item, why)
                changed()
            }
        }
    }

    /** Asks the shell for another token than [old], and waits a moment for it. */
    private fun newToken(app: Context, old: String?, waitMs: Long = TOKEN_WAIT_MS): Boolean {
        val until = SystemClock.elapsedRealtime() + waitMs
        synchronized(authLock) {
            if (!MainActivity.requestNotificationAuthRefresh(FLOW)) return false
            while (true) {
                val token = SecureSessionStore(app).loadOidcToken()
                if (token != null && token != old) return true
                val left = until - SystemClock.elapsedRealtime()
                if (left <= 0) return false
                authLock.wait(left)
            }
        }
    }

    private fun explain(e: Exception): String = elsewhere(e) ?: signing(e) ?: FlowApprovals.explain(e)

    private fun elsewhere(e: Exception): String? =
        if (e is OtherFort) "This belongs to another fort. Open that fort, then try again." else null

    /** Why the phone's key didn't sign, if that is what went wrong. */
    private fun signing(e: Exception): String? = when (e) {
        // Locked before the answer was signed. Or, on Android 12 to 14, unlocked with a face
        // or the like, which doesn't count for the key: hence not just "unlock your phone".
        is UserNotAuthenticatedException -> "Unlock your phone with its PIN, pattern or password, then try again."
        is GeneralSecurityException, is ProviderException -> "This phone couldn't sign it."
        else -> null
    }

    // ---- Tray ------------------------------------------------------------

    /** One notification for all requests. Without [alert] it only follows, and stays away if swiped away. */
    private fun post(app: Context, alert: Boolean) {
        val manager = NotificationManagerCompat.from(app)
        val open = requests.all()
        if (open.isEmpty()) {
            manager.cancel(NOTIFICATION)
            return
        }
        val allowed = Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU ||
            ContextCompat.checkSelfPermission(app, Manifest.permission.POST_NOTIFICATIONS) ==
            PackageManager.PERMISSION_GRANTED
        if (!allowed) return
        val system = app.getSystemService(NotificationManager::class.java)
        if (!alert && system.activeNotifications.none { it.id == NOTIFICATION }) return
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            system.createNotificationChannel(
                NotificationChannel(CHANNEL, "Sudo requests", NotificationManager.IMPORTANCE_HIGH).apply {
                    description = "Agents that want to run a command as root"
                },
            )
        }
        val waiting = if (open.size == 1) "1 sudo request is waiting" else "${open.size} sudo requests are waiting"
        val builder = NotificationCompat.Builder(app, CHANNEL)
            .setSmallIcon(R.drawable.ic_stat_workfort)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setCategory(NotificationCompat.CATEGORY_STATUS)
            .setAutoCancel(false)
            .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
            // What the lock screen shows when it hides private content.
            .setPublicVersion(
                NotificationCompat.Builder(app, CHANNEL)
                    .setSmallIcon(R.drawable.ic_stat_workfort)
                    .setContentTitle(waiting)
                    .build(),
            )
            // Muted or quiet hours: it is there, without a sound.
            .setSilent(!alert || NotificationPreferencesStore(app).suppressionReasonNow() != null)
        if (fortLabel.isNotEmpty()) builder.setSubText(fortLabel)
        val remote = open.singleOrNull()
        if (remote == null) {
            val list = open(app, SudoView.List)
            builder.setContentTitle(waiting)
                .setContentText("Agents want to run commands as root.")
                .setContentIntent(list)
                .addAction(0, "Show", list)
        } else {
            val text = RemoteApproval.notificationText(remote)
            val review = open(app, SudoView.Review(remote.key, fromList = false))
            builder.setContentTitle(RemoteApproval.notificationTitle(remote.request))
                .setContentText(text)
                .setStyle(NotificationCompat.BigTextStyle().bigText(text))
                .setContentIntent(review)
                .addAction(0, "Review", review)
            if (RemoteApproval.canApproveInline(remote.request)) {
                builder.addAction(answerAction(app, remote.key, approve = true))
            }
            builder.addAction(answerAction(app, remote.key, approve = false))
        }
        try {
            manager.notify(NOTIFICATION, builder.build())
        } catch (_: SecurityException) {
            // The permission went away just now.
        }
    }

    private const val FLAGS = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE

    private fun open(app: Context, view: SudoView): PendingIntent =
        PendingIntent.getActivity(app, 0, SudoApprovalActivity.intent(app, view), FLAGS)

    private fun answerAction(app: Context, key: String, approve: Boolean): NotificationCompat.Action {
        val intent = PendingIntent.getBroadcast(app, 0, SudoAnswerReceiver.intent(app, key, approve), FLAGS)
        return NotificationCompat.Action.Builder(0, if (approve) "Approve" else "Deny", intent)
            // Not from the lock screen without unlocking.
            .setAuthenticationRequired(true)
            .build()
    }
}

/** Which requests the user was alerted for, kept while the app is stopped. No Android here, so JVM tests cover it. */
object SudoTold {
    private fun id(tray: String, key: String) = "$tray\n$key"

    /** [tray] names a fort, and the start of the phone since when the tray has kept what was in it. */
    fun isNew(told: Set<String>, tray: String, added: List<String>): Boolean = added.any { id(tray, it) !in told }

    /** [open] are the ones that wait now. Unless that is [complete], the earlier ones may wait, too. */
    fun after(told: Set<String>, tray: String, open: List<String>, complete: Boolean): Set<String> {
        val now = open.map { id(tray, it) }.toSet()
        return if (complete) now else told + now
    }
}

/** Approve and Deny in the tray. Not exported: only this app's own notification reaches it. */
class SudoAnswerReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val key = intent.getStringExtra(EXTRA_KEY) ?: return
        val approve = when (intent.action) {
            ACTION_APPROVE -> true
            ACTION_DENY -> false
            else -> return
        }
        // Before Android 12 the lock screen doesn't ask by itself.
        if (context.getSystemService(KeyguardManager::class.java).isDeviceLocked) return
        val pending = goAsync()
        SudoApprovals.answer(context, key, approve) { pending.finish() }
    }

    companion object {
        private const val ACTION_APPROVE = "com.workfort.app.action.SUDO_APPROVE"
        private const val ACTION_DENY = "com.workfort.app.action.SUDO_DENY"
        private const val EXTRA_KEY = "key"

        fun intent(context: Context, key: String, approve: Boolean): Intent =
            Intent(context, SudoAnswerReceiver::class.java)
                .setAction(if (approve) ACTION_APPROVE else ACTION_DENY)
                // Extras don't tell pending intents apart; this does.
                .setData(Uri.fromParts("workfort-sudo", key, null))
                .putExtra(EXTRA_KEY, key)
    }
}
