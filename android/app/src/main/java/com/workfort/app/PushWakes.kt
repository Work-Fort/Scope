// SPDX-License-Identifier: Apache-2.0
package com.workfort.app

import java.io.IOException
import java.security.MessageDigest
import java.util.concurrent.ConcurrentHashMap

/**
 * Wake-only push: enrolls this phone at the relay, gives Sharkfin and Flow of each fort a grant of
 * their own, and reads the notifications from the one that a wake is for. A push has no content, so nothing in it is
 * ever shown, and a route that isn't stored here leads to no request at all.
 *
 * Without Android and Firebase, so JVM tests cover it. The Google Play build connects it
 * (`src/play`); other builds don't use it. Everything here waits for the network.
 */
class PushWakes(
    private val accounts: FortAccounts,
    private val relay: PushRelayClient,
    private val forts: PushFortClient,
    private val host: Host,
    private val deviceLabel: String,
    private val clock: () -> Long = System::currentTimeMillis,
) {
    /** Where a service of a fort is, and what it takes. Without a [url] the fort has none. */
    class Access(val url: String?, val token: String = "", val earlier: ReplayState? = null) {
        override fun toString() = "Access"
    }

    /** What this phone hears of one fort while the app is closed. */
    class Coverage(val account: FortAccount, val chat: Boolean, val approvals: Boolean)

    interface Host {
        /** The user wants no wakes, only the app's own connection: nothing is enrolled, and all grants end. */
        fun directOnly(): Boolean

        /** The provider's token for this installation, or `null` when there is none now. */
        fun providerToken(): String?

        /** The session token that replaces [refused], or `null` when the user has to sign in again. */
        fun renewSession(account: FortAccount, refused: String): String?

        /** Makes a notification durable and shows it. `false`: not now, so it has to come again. */
        fun show(account: FortAccount, item: NotificationPage.Item<IncomingFrame.Message>): Boolean

        fun dismiss(account: FortAccount, item: NotificationPage.Item<IncomingFrame.Dismiss>)

        /** Where [service] of [account]'s fort is, or `null` when that isn't known now. */
        fun access(account: FortAccount, service: String): Access?

        /**
         * [account]'s service answered, and its notifications are handled next. Brings up to date all
         * that waits there, as one wake can stand for several. `false`: not everything.
         */
        fun refresh(account: FortAccount): Boolean

        /** [text] never has a token, a route, an address or a message. */
        fun log(text: String)
    }

    enum class Wake {
        /** Not a wake or a challenge that this version knows, or for nobody here. No request was made. */
        DROPPED,

        /** The state can't be read before the first unlock. [reconcile] catches up. */
        DEFERRED,
        FETCHED,

        /** Tried, but not finished. [reconcile] goes on. */
        INCOMPLETE,
        PROVED,
    }

    /** Accounts whose last fetch didn't finish. */
    private val unfinished: MutableSet<FortAccountKey> = ConcurrentHashMap.newKeySet()

    @Volatile private var fetchAll = false
    private val fetching = ConcurrentHashMap<FortAccountKey, Any>()

    /** Accounts whose session was refused in the last fetch: a wake leads to nothing there. */
    private val refused: MutableSet<FortAccountKey> = ConcurrentHashMap.newKeySet()

    /** When to ask for a fort's service again, by sign-in. */
    private val askAt = ConcurrentHashMap<Pair<FortAccountKey, Long>, Long>()

    /** Guards the calls that change registrations: enrollment, grants and their cleanup. */
    private val managing = Any()
    private val checkedAt = HashMap<FortAccountKey, Long>()
    private val retryAt = HashMap<FortAccountKey, Long>()
    private var relayRetryAt = 0L

    // ---- What the provider delivers ----------------------------------------------------------

    /** The data of a push: a `WakeEnvelope` or a `ChallengeEnvelope`, and nothing else. */
    fun onPush(data: Map<String, String>): Wake {
        if (data["v"] != "1" || host.directOnly()) return Wake.DROPPED
        val route = data["route"]
        val challenge = data["challenge"]
        return try {
            when {
                route != null && challenge == null -> onWake(route)
                challenge != null && route == null -> onChallenge(challenge)
                else -> Wake.DROPPED
            }
        } catch (_: LockedException) {
            fetchAll = true
            Wake.DEFERRED
        }
    }

    private fun onWake(route: String): Wake {
        val account = readable { accounts.byRoute(route, clock()) } ?: return Wake.DROPPED
        return if (fetch(account.key)) Wake.FETCHED else Wake.INCOMPLETE
    }

    /** Only the challenge for a handle that this phone asked for, and is still waiting on. */
    private fun onChallenge(challenge: String): Wake {
        val proved = synchronized(managing) {
            val proof = readable { accounts.proof() } ?: return Wake.DROPPED
            if (proof.expiresAt <= clock() || proof.tries >= MAX_TRIES) {
                accounts.setProof(null)
                return Wake.DROPPED
            }
            // Counted first, so that a crash can't make it endless. A wrong one leaves the handle
            // valid: somebody else who knows the token can have a challenge sent here, too.
            accounts.setProof(PushProof(proof.rotation, proof.handle, proof.tokenHash, proof.expiresAt, proof.tries + 1))
            prove(proof, challenge)
        }
        if (proved) reconcile()
        return if (proved) Wake.PROVED else Wake.INCOMPLETE
    }

    private fun prove(proof: PushProof, challenge: String): Boolean {
        try {
            if (proof.rotation) {
                val device = accounts.device() ?: return false
                val generation = relay.completeRotation(device.credential, proof.handle, challenge)
                accounts.enrolled(PushDevice(device.credential, device.id, generation, proof.tokenHash))
            } else {
                val device = relay.completeEnrollment(proof.handle, challenge)
                accounts.enrolled(PushDevice(device.credential, device.id, device.generation, proof.tokenHash))
            }
            return true
        } catch (e: PushRefused) {
            if (proof.rotation && e.status == 401) accounts.forgetDevice()
            host.log("challenge refused: ${e.message}")
        } catch (e: IOException) {
            host.log("challenge not answered: ${e.javaClass.simpleName}")
        }
        return false
    }

    // ---- Fetching ----------------------------------------------------------------------------

    /** Reads what is new for one account, from its own fort only. `false`: not everything. */
    fun fetch(key: FortAccountKey): Boolean = synchronized(fetching.getOrPut(key) { Any() }) {
        val done = try {
            fetchPages(key).also { refused.remove(key) }
        } catch (e: PushRefused) {
            host.log("notifications refused: ${e.message}")
            if (e.status == 401 || e.status == 403) refused.add(key)
            // Signed out there: only a new sign-in helps. Flow's token runs out all the time, so there it may come right.
            e.status == 401 && key.isSignIn
        } catch (e: IOException) {
            host.log("notifications not fetched: ${e.javaClass.simpleName}")
            false
        }
        if (done) unfinished.remove(key) else unfinished.add(key)
        done
    }

    private fun fetchPages(key: FortAccountKey): Boolean {
        val until = clock() + FETCH_LIMIT_MS
        val session = Session(key)
        var fresh: Boolean? = null
        repeat(MAX_PAGES) {
            val (ticket, page) = session.ask { ticket -> ticket to forts.notifications(ticket, PAGE) } ?: return true
            // After the first page, so that it knows of all that this page is about.
            val upToDate = fresh ?: host.refresh(accounts.get(key)?.takeIf { it.login == ticket.login } ?: return true).also { fresh = it }
            when (accounts.fromPage(ticket, page, host::dismiss, host::show)) {
                // The answer was too late for its sign-in or epoch. What counts now may still be unread.
                FortAccounts.PageResult.DROPPED -> return readable { accounts.get(key) } == null
                FortAccounts.PageResult.PARTIAL -> return false
                FortAccounts.PageResult.APPLIED -> Unit
            }
            val moved = page.resyncRequired || page.nextCursor > ticket.cursor
            if (!page.hasMore || !moved) return upToDate
            if (clock() >= until) return false
        }
        return false
    }

    /** Requests with an account's session, which is renewed at most once. */
    private inner class Session(private val key: FortAccountKey) {
        private var renewed = false

        /** `null` when the account is signed out. */
        fun <T> ask(request: (ReplayTicket) -> T): T? {
            val ticket = readable { accounts.ticket(key) } ?: return null
            try {
                return request(ticket)
            } catch (e: PushRefused) {
                if (e.status != 401 || renewed) throw e
                renewed = true
                val account = accounts.get(key)?.takeIf { it.login == ticket.login } ?: return null
                val token = host.renewSession(account, ticket.sessionToken) ?: throw e
                if (!accounts.renewed(ticket, token)) return null
            }
            return request(accounts.ticket(key)?.takeIf { it.login == ticket.login } ?: return null)
        }
    }

    // ---- Enrollment, grants and cleanup --------------------------------------------------------

    /**
     * Brings everything up to date: after a start, a sign-in or sign-out, a new provider token,
     * the first unlock, when the network is back, or when the user turned pushes off or on.
     * [fetch] also reads what push may have missed.
     */
    fun reconcile(fetch: Boolean = false) {
        if (fetch) fetchAll = true
        try {
            if (!host.directOnly()) findServices()
            synchronized(managing) {
                if (host.directOnly()) optOut()
                val tried = cleanUp(emptySet())
                if (!host.directOnly()) enroll()
                cleanUp(tried) // the grants that were just replaced
            }
            // The main fort has its stream, but that may be down as well.
            val all = fetchAll
            fetchAll = false
            for (account in accounts.signedIn()) {
                if (account.key in unfinished || (all && account.routes.isNotEmpty())) fetch(account.key)
            }
        } catch (_: LockedException) {
            fetchAll = true
        } catch (e: IOException) {
            host.log("push not up to date: ${e.javaClass.simpleName}")
        }
    }

    /** Whether a relay or fort still has to be told of a grant that isn't used any more. [reconcile] tries again. */
    fun disconnecting(): Boolean = try {
        accounts.cleanups().any { it.expiresAt > clock() }
    } catch (_: IOException) {
        false // before the first unlock
    }

    /** The forts that this phone is signed in to, and what of them can wake it. Empty before the first unlock. */
    fun coverage(): List<Coverage> = try {
        accounts.signedIn().filter { it.key.isSignIn }.map { a ->
            Coverage(a, covered(a.key), FLOW in a.without || covered(a.key.at(FLOW)))
        }
    } catch (_: IOException) {
        emptyList()
    }

    /** Only with a grant that the fort has, at a relay that knows this phone's current token. */
    private fun covered(key: FortAccountKey): Boolean {
        val account = accounts.get(key) ?: return false
        return !host.directOnly() && accounts.device() != null && accounts.proof() == null && key !in refused &&
            account.routes.any { it.confirmed && it.expiresAt > clock() }
    }

    /** Finds Flow of each fort. It has its own key, grants and cursor, and needs no Sharkfin to wake this phone. */
    private fun findServices() {
        for (owner in readable { accounts.signedIn() }.filter { it.key.isSignIn }) {
            val key = owner.key.at(FLOW)
            val asked = key to owner.login
            if (clock() < (askAt[asked] ?: 0L)) continue
            val access = host.access(owner, FLOW)
            val url = access?.url
            askAt[asked] = clock() + when {
                access == null -> SOON_MS
                url == null -> RETRY_MS
                else -> CHECK_MS
            }
            when {
                access == null -> Unit
                url == null -> accounts.withoutService(owner, FLOW)
                else -> accounts.signInService(owner, FLOW, url, access.token, access.earlier)
            }
        }
    }

    /**
     * Ends all grants and a proof that is under way. The relay's credential stays, as revoking the
     * grants takes it, also later.
     */
    private fun optOut() {
        if (accounts.proof() != null) accounts.setProof(null)
        for (account in accounts.signedIn()) if (account.routes.isNotEmpty()) accounts.dropRoutes(account)
    }

    /** Tells the relay and the forts of grants that aren't used any more. Each on its own. */
    private fun cleanUp(except: Set<String>): Set<String> {
        val all = readable { accounts.cleanups() }.filter { it.route !in except }
        for (old in all) {
            val device = accounts.device()
            val relayDone = old.relayDone || device == null || attempt { relay.revokeRegistration(device.credential, old.route) }
            val token = old.sessionToken
            val fortDone = old.fortDone || token == null || attempt { unregister(old, token) }
            accounts.cleaned(old.route, relayDone, fortDone, clock())
        }
        return all.map { it.route }.toSet()
    }

    /**
     * With the token that the grant had. Flow's runs out all the time while its registration stays,
     * so there the one of a user who is still signed in is tried as well.
     */
    private fun unregister(old: PushCleanup, token: String) {
        try {
            forts.unregister(old.serverUrl, token, old.route, old.service)
        } catch (e: PushRefused) {
            if (e.status != 401) throw e
            val now = accounts.signedIn().firstOrNull { !it.key.isSignIn && it.key.service == old.service && it.serverUrl == old.serverUrl } ?: throw e
            Session(now.key).ask { forts.unregister(it.serverUrl, it.sessionToken, old.route, old.service) }
        }
    }

    /** `true` also when the other side doesn't know the session or grant any more: nothing is left to end. */
    private fun attempt(call: () -> Unit): Boolean = try {
        call()
        true
    } catch (e: PushRefused) {
        e.status == 401 || e.status == 404 || e.status == 410
    } catch (_: IOException) {
        false
    }

    private fun enroll() {
        // A grant whose fort never confirmed it: the app ended in between.
        for (a in accounts.signedIn()) a.routes.filter { !it.confirmed }.forEach { accounts.dropRoute(a, it.id) }

        val senders = accounts.signedIn().mapNotNull { account -> sender(account)?.let { account.key to it } }
        val wanted = accounts.signedIn().any { it.routes.isNotEmpty() } || senders.isNotEmpty()
        if (!wanted || clock() < relayRetryAt) return
        val token = host.providerToken() ?: return
        try {
            if (!proveToken(token)) return
        } catch (e: PushRefused) {
            relayFailed(e)
            return
        }
        for ((key, sender) in senders) {
            // The user may turn pushes off meanwhile.
            if (clock() < relayRetryAt || host.directOnly()) return
            val wait = register(key, sender)
            if (wait > 0) {
                retryAt[key] = clock() + wait
                checkedAt.remove(key)
            }
        }
    }

    /** Asks the relay for a challenge when it doesn't know [token] yet. `true` once this phone is enrolled. */
    private fun proveToken(token: String): Boolean {
        val device = accounts.device()
        val hash = sha256(token)
        if (device?.tokenHash == hash) {
            if (accounts.proof() != null) accounts.setProof(null) // for a token that came and went
            return true
        }
        val proof = accounts.proof()
        val waiting = proof != null && proof.tokenHash == hash && proof.rotation == (device != null) &&
            proof.expiresAt > clock() && proof.tries < MAX_TRIES
        if (!waiting) {
            val pending = if (device == null) relay.beginEnrollment(token) else relay.beginRotation(device.credential, token)
            accounts.setProof(PushProof(device != null, pending.handle, hash, pending.expiresAt))
        }
        // The grants stay as they are during a rotation, and new ones work as well.
        return device != null
    }

    private fun relayFailed(e: PushRefused) {
        host.log("relay refused: ${e.message}")
        if (e.status == 401 && accounts.device() != null) accounts.forgetDevice()
        relayRetryAt = clock() + (e.retryAfterMs ?: RETRY_MS)
    }

    /** The fort's key if [account] needs a new grant for it, else `null`. */
    private fun sender(account: FortAccount): PushSender? {
        val now = clock()
        val route = account.routes.firstOrNull { it.confirmed }
        var stale = route == null || route.expiresAt - now < RENEW_BEFORE_MS || route.session != session(account)
        if (now < (retryAt[account.key] ?: 0L)) return null
        if (!stale && now - (checkedAt[account.key] ?: 0L) < CHECK_MS) return null
        val sender = try {
            Session(account.key).ask {
                if (!stale && route != null && !registered(it, route.id)) stale = true
                forts.sender(it.serverUrl, it.sessionToken, it.key.service)
            }
        } catch (e: IOException) {
            host.log("fort not asked for its key: ${e.message?.takeIf { _ -> e is PushRefused } ?: e.javaClass.simpleName}")
            return null
        }
        if (sender == null) {
            // It doesn't use the relay, or no longer.
            if (route != null) accounts.dropRoute(account, route.id)
            retryAt[account.key] = now + CHECK_MS
            return null
        }
        checkedAt[account.key] = now
        return sender.takeIf { stale || it.keyId != route?.senderKeyId }
    }

    /** `true` also when a fort can't tell. */
    private fun registered(t: ReplayTicket, route: String): Boolean = try {
        forts.registered(t.serverUrl, t.sessionToken, route, t.key.service)
    } catch (e: PushRefused) {
        if (e.status == 401) throw e
        true
    }

    /** Sharkfin's registrations end with their session. Flow's are the user's, whose token changes all the time. */
    private fun session(account: FortAccount): String = if (account.key.isSignIn) sha256(account.sessionToken!!) else ""

    /**
     * Relay first, then the fort, and only then the earlier grant goes. Returns how long to
     * wait before the next try, or 0 when there is nothing left to do.
     */
    private fun register(key: FortAccountKey, sender: PushSender): Long {
        val device = accounts.device() ?: return SOON_MS
        // A wake says "something new after your cursor", so there has to be one first.
        val start = accounts.get(key) ?: return 0
        if (start.replay.cursor < 0) fetch(key)
        val account = accounts.get(key) ?: return 0
        if (account.replay.cursor < 0) return SOON_MS
        val grant = try {
            relay.createRegistration(device.credential, sender, TTL_SECONDS)
        } catch (e: PushRefused) {
            relayFailed(e)
            return RETRY_MS
        } catch (e: IOException) {
            host.log("no grant: ${e.javaClass.simpleName}")
            return SOON_MS
        }
        val route = PushRoute(grant.id, grant.generation, grant.expiresAt, sender.keyId, session(account))
        if (!accounts.addRoute(account, route)) return 0 // signed out; it is up for cleanup
        try {
            forts.register(account.serverUrl, account.sessionToken!!, grant, deviceLabel, key.service)
        } catch (e: IOException) {
            // It may have arrived all the same, so the cleanup asks the fort as well.
            host.log("fort didn't take the grant: ${(e as? PushRefused)?.message ?: e.javaClass.simpleName}")
            accounts.dropRoute(account, grant.id)
            return if (e is PushRefused) RETRY_MS else SOON_MS
        }
        accounts.confirmRoute(account, grant.id)
        return 0
    }

    private class LockedException : IOException()

    /** [FortAccounts] throws when the phone can't decrypt its state yet. */
    private fun <T> readable(read: () -> T): T = try {
        read()
    } catch (_: IOException) {
        throw LockedException()
    }

    companion object {
        private const val FLOW = SudoApprovals.FLOW
        private const val PAGE = 50
        private const val MAX_PAGES = 5

        /** Android gives a push about 20 seconds; one request more may follow this. */
        private const val FETCH_LIMIT_MS = 9_000L
        private const val MAX_TRIES = 5
        private const val DAY_MS = 86_400_000L
        internal const val TTL_SECONDS = 30 * 86_400L
        internal const val RENEW_BEFORE_MS = 7 * DAY_MS
        internal const val CHECK_MS = DAY_MS / 2

        /** After a refusal, and after something that a better connection solves. */
        internal const val RETRY_MS = 5 * 60_000L
        internal const val SOON_MS = 30_000L

        internal fun sha256(text: String): String =
            MessageDigest.getInstance("SHA-256").digest(text.toByteArray()).joinToString("") { "%02x".format(it) }
    }
}
