package com.workfort.app

import org.json.JSONArray
import org.json.JSONObject
import java.io.IOException
import java.util.concurrent.ConcurrentHashMap

/**
 * One user at one service of one fort. The same person at two forts is two of them. Sharkfin's is
 * the sign-in itself; another service with wakes of its own (Flow) has one beside it, which ends with it.
 */
data class FortAccountKey(val fort: String, val account: String, val service: String = FortNotificationStreams.SHARKFIN) {
    val isSignIn get() = service == FortNotificationStreams.SHARKFIN

    fun at(service: String) = copy(service = service)
}

/**
 * How far this phone has read a service's notifications for one account.
 *
 * [cursor] is `since` of the WebSocket and of `GET /api/v1/me/notifications`; -1 until the
 * fort said where to start. [held] were handled above it ([ReplayCursorHold]). [cutoffs] are
 * what was read elsewhere, by channel. All of them count within one [epoch] only: a fort
 * restored from a backup begins another, in which IDs may be used again.
 */
data class ReplayState(
    val epoch: Long = 0,
    val cursor: Long = -1,
    val held: Set<Long> = emptySet(),
    val cutoffs: Map<String, Long> = emptyMap(),
)

/** A grant with which one fort can wake this phone. [id] is the route in the wake; it is no secret. */
data class PushRoute(
    val id: String,
    val generation: Long,
    val expiresAt: Long,
    val senderKeyId: String,
    /** Hash of the session it was given to the fort with: Sharkfin sends nothing once that has ended. "" at others. */
    val session: String,
    /** The fort has it. */
    val confirmed: Boolean = false,
)

/** [sessionToken] is null once signed out; [replay] stays for the next sign-in. */
class FortAccount(
    val key: FortAccountKey,
    val serverUrl: String,
    val sessionToken: String?,
    /** The fort that the shell shows, whose streams [SharkfinNotificationService] keeps open. */
    val main: Boolean,
    /** Tells this sign-in from an earlier or later one of the same account. */
    val login: Long,
    val replay: ReplayState = ReplayState(),
    val routes: List<PushRoute> = emptyList(),
    /** What the user calls the fort; "" when it isn't known. */
    val label: String = "",
    /** Services that could wake this phone and that the fort doesn't have. Only with a sign-in. */
    val without: Set<String> = emptySet(),
) {
    fun copy(
        serverUrl: String = this.serverUrl,
        sessionToken: String? = this.sessionToken,
        main: Boolean = this.main,
        login: Long = this.login,
        replay: ReplayState = this.replay,
        routes: List<PushRoute> = this.routes,
        label: String = this.label,
        without: Set<String> = this.without,
    ) = FortAccount(key, serverUrl, sessionToken, main, login, replay, routes, label, without)

    // No generated toString: it would print the token.
    override fun toString() = "FortAccount"
}

/** This phone at the push relay. [credential] manages its registrations and never goes to a fort. */
class PushDevice(val credential: String, val id: String, val generation: Long, val tokenHash: String)

/** An enrollment or token rotation that this phone began and that waits for the relay's challenge. */
class PushProof(val rotation: Boolean, val handle: String, val tokenHash: String, val expiresAt: Long, val tries: Int = 0)

/** A grant that is no longer used, until the relay and the fort both know. */
class PushCleanup(
    val route: String,
    val serverUrl: String,
    val sessionToken: String?,
    val expiresAt: Long,
    val relayDone: Boolean = false,
    val fortDone: Boolean = false,
    /** Whose registration it is at the fort. */
    val service: String = FortNotificationStreams.SHARKFIN,
)

/** What a request or connection was started with. Its answer counts only while that is still so. */
class ReplayTicket(
    val key: FortAccountKey,
    val login: Long,
    val epoch: Long,
    val cursor: Long,
    val held: Set<Long>,
    val serverUrl: String,
    val sessionToken: String,
)

/** One page of `workfort.sharkfin.v1.GetNotificationsResponse`. */
class NotificationPage(
    val notifications: List<Item<IncomingFrame.Message>>,
    val dismissals: List<Item<IncomingFrame.Dismiss>>,
    val nextCursor: Long,
    val hasMore: Boolean,
    val resyncRequired: Boolean,
) {
    /** [raw] is the frame as the WebSocket would have sent it, for [BellNative]. */
    class Item<T>(val frame: T, val raw: String)

    companion object {
        /** Throws `JSONException` when [text] is no JSON object. An entry that can't be read is left out. */
        fun parse(text: String): NotificationPage {
            val json = JSONObject(text)
            fun entries(name: String): List<JSONObject> {
                val list = json.optJSONArray(name) ?: return emptyList()
                return (0 until list.length()).mapNotNull { list.optJSONObject(it) }
            }
            return NotificationPage(
                notifications = entries("notifications").mapNotNull { entry ->
                    val raw = entry.toString()
                    (NotificationProtocol.parseIncomingFrame(raw) as? IncomingFrame.Message)
                        ?.takeIf { it.id > 0L }?.let { Item(it, raw) }
                },
                dismissals = entries("dismissals").mapNotNull { entry ->
                    val raw = entry.put("type", "dismiss").toString()
                    (NotificationProtocol.parseIncomingFrame(raw) as? IncomingFrame.Dismiss)?.let { Item(it, raw) }
                },
                // ProtoJSON leaves out 0: a fort without messages.
                nextCursor = NotificationProtocol.parseId(json, "next_cursor"),
                hasMore = json.optBoolean("has_more"),
                resyncRequired = json.optBoolean("resync_required"),
            )
        }
    }
}

/**
 * Every fort and account that this phone is signed in to, with its replay state and push
 * routes. The one place where the WebSocket and the fetch after a wake move a cursor, so that
 * neither shows what the other has shown, and none passes a notification that isn't handled.
 *
 * No Android here, so JVM tests cover it. All of it is stored as one text ([Vault]): a change
 * is either there after a crash, or it isn't.
 */
class FortAccounts(private val vault: Vault) {
    interface Vault {
        /** `null` when nothing is stored. Throws when it can't be read now, as before the first unlock. */
        @Throws(IOException::class)
        fun read(): String?

        /** Returns once [text] is stored for good. */
        @Throws(IOException::class)
        fun write(text: String)
    }

    /** A sign-in as the Go core has it. Without a [label] the known one stays. */
    class SignedIn(
        val key: FortAccountKey,
        val serverUrl: String,
        val sessionToken: String,
        val main: Boolean,
        val label: String? = null,
    ) {
        override fun toString() = "SignedIn"
    }

    enum class Handling { NEW, DUPLICATE, DISMISSED, STALE }

    enum class PageResult {
        /** Handled, and the cursor is at `next_cursor`. */
        APPLIED,

        /** Something couldn't be handled. The cursor is before it. */
        PARTIAL,

        /** The answer is for a sign-in or an epoch that is over. Nothing of it counts. */
        DROPPED,
    }

    private data class State(
        val accounts: Map<FortAccountKey, FortAccount> = emptyMap(),
        val logins: Long = 0,
        val device: PushDevice? = null,
        val proof: PushProof? = null,
        val cleanup: List<PushCleanup> = emptyList(),
    )

    private var loaded: State? = null
    private val handling = ConcurrentHashMap<FortAccountKey, Any>()

    @Synchronized
    private fun state(): State = loaded ?: (vault.read()?.let(::decode) ?: State()).also { loaded = it }

    @Synchronized
    private fun update(change: (State) -> State): State {
        val old = state()
        val new = change(old)
        if (new !== old) {
            vault.write(encode(new))
            loaded = new
        }
        return new
    }

    /** Changes the account while [login] is still its sign-in; `false` when it isn't. */
    private fun updateAccount(key: FortAccountKey, login: Long, change: (FortAccount) -> FortAccount): Boolean {
        var found = false
        update { s ->
            val account = s.accounts[key]?.takeIf { it.login == login && it.sessionToken != null } ?: return@update s
            found = true
            val new = change(account)
            if (new === account) s else s.copy(accounts = s.accounts + (key to new))
        }
        return found
    }

    // ---- Sign-ins --------------------------------------------------------------------------

    fun signedIn(): List<FortAccount> = state().accounts.values.filter { it.sessionToken != null }

    fun get(key: FortAccountKey): FortAccount? = state().accounts[key]?.takeIf { it.sessionToken != null }

    /** What the user calls [fort], or "" when that isn't known. */
    fun label(fort: String): String = signedIn().firstOrNull { it.key.fort == fort }?.label.orEmpty()

    /**
     * [all] are the only accounts signed in now. The routes of every other one, at each service,
     * are gone when this returns, whether or not anyone can be reached; [cleanups] has the rest.
     */
    fun sync(all: List<SignedIn>) {
        update { old ->
            var s = old
            for (gone in old.accounts.values.filter { a -> a.key.isSignIn && a.sessionToken != null && all.none { it.key == a.key } }) {
                s = signOut(s, gone.key)
            }
            all.fold(s) { state, one -> signIn(state, one, null) }
        }
    }

    /** [earlier] is taken over by an account that is new here. */
    fun signIn(one: SignedIn, earlier: ReplayState? = null) {
        update { signIn(it, one, earlier) }
    }

    fun signOut(key: FortAccountKey) {
        update { signOut(it, key) }
    }

    /** The main fort's sign-in is gone, whoever's it was. */
    fun signOutMain() {
        update { s -> s.accounts.values.filter { it.main }.fold(s) { state, a -> signOut(state, a.key) } }
    }

    /**
     * [owner]'s fort has [service] at [url], which takes [token]. [earlier] is taken over when it is
     * new here. `false` when that sign-in is over: then nothing is stored.
     */
    fun signInService(owner: FortAccount, service: String, url: String, token: String, earlier: ReplayState? = null): Boolean {
        var found = false
        update { s ->
            val now = s.accounts[owner.key]?.takeIf { it.login == owner.login && it.sessionToken != null } ?: return@update s
            found = true
            val known = if (service in now.without) s.copy(accounts = s.accounts + (now.key to now.copy(without = now.without - service))) else s
            signIn(known, SignedIn(now.key.at(service), url, token, now.main, now.label), earlier)
        }
        return found
    }

    /**
     * [owner]'s fort doesn't list [service]. One that was there before stays, as it may only be down:
     * a service that is really gone wakes nobody.
     */
    fun withoutService(owner: FortAccount, service: String) {
        if (get(owner.key.at(service)) != null) return
        updateAccount(owner.key, owner.login) { if (service in it.without) it else it.copy(without = it.without + service) }
    }

    /** The app got a new token for [key], if that is signed in. */
    fun newToken(key: FortAccountKey, token: String) {
        val login = get(key)?.login ?: return
        updateAccount(key, login) { if (it.sessionToken == token) it else it.copy(sessionToken = token) }
    }

    /** The fort refused the session token, and [token] is the one that counts now. */
    fun renewed(ticket: ReplayTicket, token: String): Boolean =
        updateAccount(ticket.key, ticket.login) { it.copy(sessionToken = token) }

    private fun signIn(s: State, one: SignedIn, earlier: ReplayState?): State {
        val server = one.serverUrl.trim().trimEnd('/')
        val known = s.accounts[one.key]
        val label = one.label ?: known?.label.orEmpty()
        if (known != null && known.serverUrl == server && known.sessionToken == one.sessionToken && known.main == one.main && known.label == label) return s
        var out = s
        // There is one main fort, and one user at a fort.
        for (other in s.accounts.values) {
            if (other.key == one.key || other.key.service != one.key.service || other.sessionToken == null) continue
            if (other.key.fort == one.key.fort) {
                out = signOut(out, other.key)
            } else if (one.main && other.main) {
                out = out.copy(accounts = out.accounts + (other.key to other.copy(main = false)))
            }
        }
        val account = when {
            known == null -> {
                // Stored before accounts had an ID: the same sign-in.
                val unnamed = s.accounts[one.key.copy(account = "")]?.takeIf { it.serverUrl == server }?.replay
                FortAccount(one.key, server, one.sessionToken, one.main, out.logins + 1, earlier ?: unnamed ?: ReplayState())
            }
            known.serverUrl != server -> {
                // Another server: its IDs have nothing to do with the earlier ones.
                out = signOut(out, one.key)
                FortAccount(one.key, server, one.sessionToken, one.main, out.logins + 1, ReplayState(epoch = known.replay.epoch + 1))
            }
            known.sessionToken == null -> known.copy(sessionToken = one.sessionToken, main = one.main, login = out.logins + 1)
            else -> known.copy(sessionToken = one.sessionToken, main = one.main)
        }
        val accounts = LinkedHashMap(out.accounts)
        accounts[one.key] = account.copy(label = label)
        if (one.key.isSignIn) {
            // The fort's other services are of the same sign-in.
            for (a in out.accounts.values) {
                val same = a.key.fort == one.key.fort && a.key.account == one.key.account && !a.key.isSignIn && a.sessionToken != null
                if (same) accounts[a.key] = a.copy(main = one.main, label = label)
                else if (one.main && a.main && a.key != one.key) accounts[a.key] = a.copy(main = false)
            }
        }
        return out.copy(accounts = accounts, logins = maxOf(out.logins, account.login))
    }

    private fun signOut(s: State, key: FortAccountKey): State {
        if (key.isSignIn) {
            // With all services of the fort, in the same step.
            val others = s.accounts.values.filter { !it.key.isSignIn && it.sessionToken != null && it.key.at(key.service) == key }
            if (others.isNotEmpty()) return signOut(others.fold(s) { state, a -> signOut(state, a.key) }, key)
        }
        val account = s.accounts[key]?.takeIf { it.sessionToken != null } ?: return s
        val parked = account.copy(sessionToken = null, main = false, routes = emptyList())
        val accounts = LinkedHashMap(s.accounts).apply {
            remove(key)
            put(key, parked)
            // Only the last ones to sign out, so that the text stays small.
            values.filter { it.sessionToken == null && it.key.service == key.service }.dropLast(MAX_SIGNED_OUT).forEach { remove(it.key) }
        }
        return s.copy(accounts = accounts, cleanup = s.cleanup + account.routes.map { cleanupOf(account, it) })
    }

    // ---- Replay ----------------------------------------------------------------------------

    fun ticket(key: FortAccountKey): ReplayTicket? = get(key)?.let {
        ReplayTicket(key, it.login, it.replay.epoch, it.replay.cursor, it.replay.held, it.serverUrl, it.sessionToken!!)
    }

    private fun current(t: ReplayTicket): FortAccount? =
        get(t.key)?.takeIf { it.login == t.login && it.replay.epoch == t.epoch }

    private fun updateReplay(t: ReplayTicket, change: (ReplayState) -> ReplayState): Boolean {
        var counted = false
        updateAccount(t.key, t.login) { account ->
            if (account.replay.epoch != t.epoch) return@updateAccount account
            counted = true
            val new = change(account.replay)
            if (new == account.replay) account else account.copy(replay = new)
        }
        return counted
    }

    /**
     * A notification from the WebSocket opened with [t]. [handle] makes it durable, and runs
     * before the cursor moves. A [critical] one overtook earlier ones and holds the cursor.
     */
    fun fromStream(t: ReplayTicket, frame: IncomingFrame.Message, critical: Boolean, handle: () -> Unit): Handling =
        synchronized(lock(t.key)) {
            val replay = current(t)?.replay ?: return Handling.STALE
            val id = frame.id
            if (id > 0L && (id <= replay.cursor || id in replay.held)) return Handling.DUPLICATE
            val dismissed = isDismissed(replay.cutoffs, frame)
            if (!dismissed) handle()
            if (id > 0L) {
                updateReplay(t) {
                    if (critical) it.copy(held = it.held + id) else it.movedTo(id)
                }
            }
            if (dismissed) Handling.DISMISSED else Handling.NEW
        }

    /** Everything up to [id] has arrived over the WebSocket opened with [t]. */
    fun advance(t: ReplayTicket, id: Long): Boolean = synchronized(lock(t.key)) { updateReplay(t) { it.movedTo(id) } }

    /** Something was read elsewhere. `false` when [t] is over: then it says nothing. */
    fun dismissed(t: ReplayTicket, frame: IncomingFrame.Dismiss): Boolean = synchronized(lock(t.key)) {
        updateReplay(t) { it.copy(cutoffs = cut(it.cutoffs, listOf(frame))) }
    }

    /**
     * The answer to a fetch with [t]. [handle] makes one notification durable and shows it;
     * `false` stops there. [dismiss] takes away what was read elsewhere.
     */
    fun fromPage(
        t: ReplayTicket,
        page: NotificationPage,
        dismiss: (FortAccount, NotificationPage.Item<IncomingFrame.Dismiss>) -> Unit,
        handle: (FortAccount, NotificationPage.Item<IncomingFrame.Message>) -> Boolean,
    ): PageResult = synchronized(lock(t.key)) {
        val start = current(t)?.replay ?: return PageResult.DROPPED
        // A late reset must not undo what came after it.
        if (page.resyncRequired && start.cursor != t.cursor) return PageResult.DROPPED
        val base = if (page.resyncRequired) ReplayState(epoch = start.epoch + 1) else start
        val cutoffs = cut(base.cutoffs, page.dismissals.map { it.frame })

        for (item in page.dismissals) dismiss(current(t) ?: return PageResult.DROPPED, item)
        var last = base.cursor
        for (item in page.notifications) {
            val id = item.frame.id
            if (id <= base.cursor || id in base.held) continue
            // Again for each one: the user may have signed out meanwhile.
            val account = current(t) ?: return PageResult.DROPPED
            if (!isDismissed(cutoffs, item.frame) && !handle(account, item)) {
                // A reset is stored with its whole page or not at all.
                if (page.resyncRequired) return PageResult.PARTIAL
                return if (updateReplay(t) { it.copy(cutoffs = cutoffs).movedTo(last) }) PageResult.PARTIAL else PageResult.DROPPED
            }
            last = maxOf(last, id)
        }
        val stored = updateReplay(t) { now ->
            if (page.resyncRequired) base.copy(cursor = page.nextCursor, cutoffs = cutoffs)
            else now.copy(cutoffs = cutoffs).movedTo(page.nextCursor)
        }
        if (stored) PageResult.APPLIED else PageResult.DROPPED
    }

    private fun lock(key: FortAccountKey): Any = handling.getOrPut(key) { Any() }

    private fun ReplayState.movedTo(id: Long): ReplayState {
        val to = maxOf(cursor, id)
        return copy(cursor = to, held = held.filterTo(LinkedHashSet()) { it > to })
    }

    // ---- Push ------------------------------------------------------------------------------

    /** Whom a wake is for, or `null`: unknown, revoked, signed out or expired. */
    fun byRoute(route: String, now: Long): FortAccount? =
        signedIn().firstOrNull { a -> a.routes.any { it.id == route && it.expiresAt > now } }

    /** `false` when the account signed out meanwhile; the grant is then up for [cleanups]. */
    fun addRoute(account: FortAccount, route: PushRoute): Boolean {
        if (updateAccount(account.key, account.login) { it.copy(routes = it.routes + route) }) return true
        update { it.copy(cleanup = it.cleanup + cleanupOf(account, route)) }
        return false
    }

    /** The fort has [route]: it replaces all others of the account. */
    fun confirmRoute(account: FortAccount, route: String): Boolean = keepRoutes(account) { if (it.id == route) it.copy(confirmed = true) else null }

    fun dropRoute(account: FortAccount, route: String): Boolean = keepRoutes(account) { it.takeIf { it.id != route } }

    /** The user wants no more wakes for [account]. Its grants are up for [cleanups]. */
    fun dropRoutes(account: FortAccount): Boolean = keepRoutes(account) { null }

    private fun keepRoutes(account: FortAccount, keep: (PushRoute) -> PushRoute?): Boolean {
        var found = false
        update { s ->
            val now = s.accounts[account.key]?.takeIf { it.login == account.login && it.sessionToken != null } ?: return@update s
            found = true
            val kept = now.routes.mapNotNull(keep)
            val gone = now.routes.filter { r -> kept.none { it.id == r.id } }
            s.copy(accounts = s.accounts + (now.key to now.copy(routes = kept)), cleanup = s.cleanup + gone.map { cleanupOf(now, it) })
        }
        return found
    }

    private fun cleanupOf(a: FortAccount, r: PushRoute) = PushCleanup(r.id, a.serverUrl, a.sessionToken, r.expiresAt, service = a.key.service)

    fun cleanups(): List<PushCleanup> = state().cleanup

    /** Both sides know, or the grant has expired: then the token kept for this goes too. */
    fun cleaned(route: String, relay: Boolean, fort: Boolean, now: Long) {
        update { s ->
            s.copy(cleanup = s.cleanup.mapNotNull {
                if (it.route != route) return@mapNotNull it
                val next = PushCleanup(it.route, it.serverUrl, it.sessionToken, it.expiresAt, it.relayDone || relay, it.fortDone || fort, it.service)
                next.takeUnless { (next.relayDone && next.fortDone) || next.expiresAt <= now }
            })
        }
    }

    fun device(): PushDevice? = state().device

    fun proof(): PushProof? = state().proof

    fun setProof(proof: PushProof?) {
        update { it.copy(proof = proof) }
    }

    /** The relay confirmed [proof]; it can't be used again. */
    fun enrolled(device: PushDevice) {
        update { it.copy(device = device, proof = null) }
    }

    /** The relay doesn't know this phone any more, so none of its grants work. */
    fun forgetDevice() {
        update { s ->
            val gone = s.accounts.values.flatMap { a -> a.routes.map { cleanupOf(a, it) } }
            s.copy(
                accounts = s.accounts.mapValues { (_, a) -> if (a.routes.isEmpty()) a else a.copy(routes = emptyList()) },
                device = null,
                proof = null,
                cleanup = (s.cleanup + gone).map { PushCleanup(it.route, it.serverUrl, it.sessionToken, it.expiresAt, true, it.fortDone, it.service) },
            )
        }
    }

    companion object {
        private const val MAX_SIGNED_OUT = 10
        private const val MAX_CUTOFFS = 500

        private fun channelKeys(uuid: String?, name: String?): List<String> =
            listOfNotNull(uuid?.takeIf { it.isNotEmpty() }?.let { "id:$it" }, name?.takeIf { it.isNotEmpty() }?.let { "name:$it" })

        private fun isDismissed(cutoffs: Map<String, Long>, frame: IncomingFrame.Message): Boolean {
            if (frame.id <= 0L) return false
            // A name can move to another channel, so it counts only without the ID.
            val key = channelKeys(frame.channelUuid, frame.channel).firstOrNull { it in cutoffs } ?: return false
            return frame.id <= cutoffs.getValue(key)
        }

        private fun cut(cutoffs: Map<String, Long>, frames: List<IncomingFrame.Dismiss>): Map<String, Long> {
            if (frames.isEmpty()) return cutoffs
            val out = LinkedHashMap(cutoffs)
            for (f in frames) {
                val key = channelKeys(f.channelUuid, f.channel).first()
                out[key] = maxOf(out[key] ?: 0L, f.upToId)
            }
            if (out.size <= MAX_CUTOFFS) return out
            return out.entries.sortedByDescending { it.value }.take(MAX_CUTOFFS).associate { it.key to it.value }
        }

        private fun encode(s: State): String {
            val accounts = JSONArray()
            for (a in s.accounts.values) {
                val routes = JSONArray()
                for (r in a.routes) {
                    routes.put(
                        JSONObject().put("id", r.id).put("generation", r.generation).put("expires_at", r.expiresAt)
                            .put("sender_key_id", r.senderKeyId).put("session", r.session).put("confirmed", r.confirmed),
                    )
                }
                val cutoffs = JSONObject()
                a.replay.cutoffs.forEach { (channel, id) -> cutoffs.put(channel, id) }
                accounts.put(
                    JSONObject().put("fort", a.key.fort).put("account", a.key.account).put("server_url", a.serverUrl)
                        .put("session_token", a.sessionToken).put("main", a.main).put("login", a.login)
                        .put("epoch", a.replay.epoch).put("cursor", a.replay.cursor)
                        .put("held", JSONArray(a.replay.held.toList())).put("cutoffs", cutoffs).put("routes", routes)
                        .put("label", a.label).put("service", a.key.service).put("without", JSONArray(a.without.toList())),
                )
            }
            val cleanup = JSONArray()
            for (c in s.cleanup) {
                cleanup.put(
                    JSONObject().put("route", c.route).put("server_url", c.serverUrl).put("session_token", c.sessionToken)
                        .put("expires_at", c.expiresAt).put("relay_done", c.relayDone).put("fort_done", c.fortDone)
                        .put("service", c.service),
                )
            }
            val out = JSONObject().put("v", 1).put("logins", s.logins).put("accounts", accounts).put("cleanup", cleanup)
            s.device?.let {
                out.put("device", JSONObject().put("credential", it.credential).put("id", it.id).put("generation", it.generation).put("token_hash", it.tokenHash))
            }
            s.proof?.let {
                out.put(
                    "proof",
                    JSONObject().put("rotation", it.rotation).put("handle", it.handle).put("token_hash", it.tokenHash)
                        .put("expires_at", it.expiresAt).put("tries", it.tries),
                )
            }
            return out.toString()
        }

        private fun JSONArray.objects(): List<JSONObject> = (0 until length()).map { getJSONObject(it) }

        private fun JSONObject.text(name: String): String? = if (isNull(name)) null else getString(name)

        /** Earlier versions knew Sharkfin only. */
        private fun JSONObject.service() = optString("service", FortNotificationStreams.SHARKFIN)

        private fun decode(text: String): State {
            val json = JSONObject(text)
            val accounts = LinkedHashMap<FortAccountKey, FortAccount>()
            for (a in json.getJSONArray("accounts").objects()) {
                val key = FortAccountKey(a.getString("fort"), a.getString("account"), a.service())
                val without = a.optJSONArray("without") ?: JSONArray()
                val held = a.getJSONArray("held")
                val cutoffs = a.getJSONObject("cutoffs")
                accounts[key] = FortAccount(
                    key, a.getString("server_url"), a.text("session_token"), a.getBoolean("main"), a.getLong("login"),
                    ReplayState(
                        a.getLong("epoch"), a.getLong("cursor"),
                        (0 until held.length()).mapTo(LinkedHashSet()) { held.getLong(it) },
                        cutoffs.keys().asSequence().associateWith { cutoffs.getLong(it) },
                    ),
                    a.getJSONArray("routes").objects().map {
                        PushRoute(it.getString("id"), it.getLong("generation"), it.getLong("expires_at"), it.getString("sender_key_id"), it.getString("session"), it.getBoolean("confirmed"))
                    },
                    a.optString("label"),
                    (0 until without.length()).mapTo(LinkedHashSet()) { without.getString(it) },
                )
            }
            return State(
                accounts,
                json.getLong("logins"),
                json.optJSONObject("device")?.let { PushDevice(it.getString("credential"), it.getString("id"), it.getLong("generation"), it.getString("token_hash")) },
                json.optJSONObject("proof")?.let {
                    PushProof(it.getBoolean("rotation"), it.getString("handle"), it.getString("token_hash"), it.getLong("expires_at"), it.getInt("tries"))
                },
                json.getJSONArray("cleanup").objects().map {
                    PushCleanup(it.getString("route"), it.getString("server_url"), it.text("session_token"), it.getLong("expires_at"), it.getBoolean("relay_done"), it.getBoolean("fort_done"), it.service())
                },
            )
        }
    }
}
