// SPDX-License-Identifier: Apache-2.0
package com.workfort.app

import android.content.Context
import android.util.Log
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/**
 * Gives the notification service and [SudoApprovals] the user's tokens, straight from Go. The
 * shell's page never sees one.
 */
object HostAuth {
    private const val TAG = "HostAuth"
    private const val TOOK_WAIT_MS = 2_000L

    /**
     * The fort that the app shows is on plain HTTP, which the user agreed to at its sign-in.
     * False until Go says so.
     */
    @Volatile var plainHttp = false
        private set

    /** Of Go's `notification_accounts`. No fort is shown: false. */
    internal fun isMainOnPlainHttp(all: JSONArray): Boolean =
        (0 until all.length()).map { all.getJSONObject(it) }.any { it.getBoolean("main") && it.optBoolean("plain_http") }

    /** One at a time, so the newest tokens are the ones that stay. */
    private val worker = Executors.newSingleThreadExecutor()

    /** Asks Go for the current sign-in and passes on what changed. */
    fun sync(context: Context) = later(context, refused = false)

    /** A service refused the stored token: asks Go for another one. */
    fun refresh(context: Context) = later(context, refused = true)

    /** A service of [fort] just took [token]. In order with the changes of the fort, so that no other fort's service gets it. */
    fun took(context: Context, fort: String, token: String) {
        val app = context.applicationContext
        val stored = worker.submit {
            val store = SecureSessionStore(app)
            if (store.load()?.fortName == fort && store.loadOidcToken() != token) store.saveNotificationAuth(token, null)
        }
        try {
            stored.get(TOOK_WAIT_MS, TimeUnit.MILLISECONDS)
        } catch (e: Exception) {
            Log.i(TAG, "token not stored yet: ${e.javaClass.simpleName}")
        }
    }

    private fun later(context: Context, refused: Boolean) {
        val app = context.applicationContext
        worker.execute {
            try {
                val store = SecureSessionStore(app)
                // First, as it needs no network: a route has to go at once with its sign-in.
                syncAccounts(app, store, GoHost.request("notification_accounts") as JSONArray)
                val args = JSONObject()
                if (refused) args.put("refused", store.loadOidcToken().orEmpty())
                apply(app, store, GoHost.request("notification_auth", args) as JSONObject?)
                StorePush.accountsChanged()
            } catch (e: Exception) {
                // Offline, or Go didn't start. What is stored stays.
                Log.w(TAG, "no sign-in from Go: ${e.javaClass.simpleName}")
            }
        }
    }

    /** The other forts, too: a wake can come from each. Who isn't in [all] is signed out. */
    private fun syncAccounts(app: Context, store: SecureSessionStore, all: JSONArray) {
        plainHttp = isMainOnPlainHttp(all)
        store.sharkfinTicket() // takes over the cursor that an earlier version stored
        val before = store.accounts.signedIn().map { it.key }
        store.accounts.sync(
            (0 until all.length()).map { all.getJSONObject(it) }.map {
                FortAccounts.SignedIn(
                    FortAccountKey(it.getString("fort"), it.optString("account")),
                    it.getString("server_url"), it.getString("session_token"), it.getBoolean("main"),
                    it.optString("label"),
                )
            },
        )
        val now = store.accounts.signedIn().map { it.key }.toSet()
        before.filter { it !in now }.forEach { FetchedTray.clear(app, it) }
        for (fort in before.map { it.fort }.toSet() - now.map { it.fort }.toSet()) {
            SharkfinNotificationService.clearFort(fort)
            store.forgetFort(fort)
        }
        StorePush.accountsChanged()
    }

    private fun apply(app: Context, store: SecureSessionStore, auth: JSONObject?) {
        val saved = store.load()
        if (auth == null) {
            if (saved == null) return
            store.clearToken()
            SharkfinNotificationService.stop(app)
            SudoApprovals.authChanged(app)
            return
        }
        val server = auth.getString("server_url").trim().trimEnd('/')
        val session = auth.getString("session_token")
        val fort = auth.getString("fort")
        val account = auth.optString("account")
        val sessionChanged = saved == null || saved.serverUrl != server || saved.sessionToken != session || saved.fortName != fort ||
            saved.account != account
        if (sessionChanged) store.save(server, fort, session, account)

        val token = auth.getString("oidc_token")
        // Not known right now: keep the earlier ones.
        val services = auth.optJSONArray("services")?.let { FortNotificationStreams.parseServices(it.toString()) }
        val tokenChanged = store.loadOidcToken().orEmpty() != token
        if (tokenChanged) store.newFlowToken(token)
        if (tokenChanged || (services != null && services != store.loadNotificationServices())) {
            store.saveNotificationAuth(token, services?.let(FortNotificationStreams::servicesToJson))
        } else if (!sessionChanged && SharkfinNotificationService.isRunning) {
            return
        }
        if (sessionChanged || !SharkfinNotificationService.isRunning) {
            SharkfinNotificationService.start(app)
            MainActivity.askForNotifications()
        }
        SharkfinNotificationService.updateAuth(app)
        SudoApprovals.authChanged(app)
    }
}
