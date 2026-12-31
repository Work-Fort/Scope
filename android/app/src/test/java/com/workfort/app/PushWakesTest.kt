// SPDX-License-Identifier: Apache-2.0
package com.workfort.app

import com.workfort.app.PushWakes.Wake
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.text.SimpleDateFormat
import java.util.Collections
import java.util.Date
import java.util.Locale
import java.util.TimeZone

private const val START = 1_800_000_000_000L

/** Requests as `METHOD /path`, with everything that was sent in [sent]. */
internal abstract class FakeService : Dispatcher() {
    val server = MockWebServer().also { it.dispatcher = this }
    val calls: MutableList<String> = Collections.synchronizedList(mutableListOf())
    val sent = StringBuffer()

    @Volatile var down = false
    val url get() = server.url("/").toString().trimEnd('/')

    override fun dispatch(request: RecordedRequest): MockResponse {
        val body = request.body.readUtf8()
        calls += "${request.method} ${request.requestUrl!!.encodedPath}"
        sent.append(request.requestLine).append('\n').append(request.headers).append(body).append('\n')
        if (down) return MockResponse().setResponseCode(503)
        return answer(request, request.getHeader("Authorization").orEmpty().removePrefix("Bearer "), if (body.isEmpty()) JSONObject() else JSONObject(body))
    }

    abstract fun answer(r: RecordedRequest, bearer: String, body: JSONObject): MockResponse

    protected fun status(code: Int) = MockResponse().setResponseCode(code)

    protected fun json(json: JSONObject, code: Int = 200) = status(code).setBody(json.toString())

    /** The calls since the last time. */
    fun take(): List<String> = synchronized(calls) { calls.toList().also { calls.clear() } }
}

/** The relay as `workfort/pushrelay/v1/relay.proto` describes it. */
internal class FakeRelay(private val clock: () -> Long) : FakeService() {
    class Grant(val id: String, val sender: String, val expiresAt: Long, var revoked: Boolean = false)

    private class Pending(val token: String, val challenge: String, val rotation: Boolean, val generation: Int)

    private val pending = HashMap<String, Pending>()
    val grants = LinkedHashMap<String, Grant>()
    var credential: String? = null
    var provider: String? = null
    var generation = 0
    private var next = 0

    /** What a revocation is answered with. Only a success revokes. */
    var revokeStatus = 204

    /** Pushes that wait for delivery: provider token and data. */
    val pushes: MutableList<Pair<String, Map<String, String>>> = Collections.synchronizedList(mutableListOf())

    private fun time(ms: Long) = SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss'Z'", Locale.ROOT).apply { timeZone = TimeZone.getTimeZone("UTC") }.format(Date(ms))

    @Synchronized
    override fun answer(r: RecordedRequest, bearer: String, body: JSONObject): MockResponse {
        val path = r.requestUrl!!.encodedPath
        val open = path.startsWith("/v1/enrollments")
        if (!open && (credential == null || bearer != credential)) return status(401)
        return when (path) {
            "/v1/enrollments", "/v1/token-rotations" -> {
                val n = ++next
                val token = body.getString("provider_token")
                pending["handle-$n"] = Pending(token, "challenge-$n", !open, generation)
                pushes += token to mapOf("v" to "1", "challenge" to "challenge-$n")
                json(JSONObject().put("pending_handle", "handle-$n").put("expires_at", time(clock() + 300_000)))
            }
            "/v1/enrollments/complete", "/v1/token-rotations/complete" -> {
                val handle = body.getString("pending_handle")
                val p = pending[handle]
                if (p == null || p.challenge != body.getString("challenge") || p.rotation == open || p.generation != generation) return status(409)
                pending.remove(handle)
                provider = p.token
                generation++
                val out = JSONObject().put("provider_generation", generation)
                if (open) {
                    credential = "device-credential-${++next}"
                    out.put("device_credential", credential).put("device_id", "dev_1")
                }
                json(out)
            }
            "/v1/registrations" -> {
                val g = Grant("reg_${++next}", body.getJSONObject("sender_public_key_jwk").getString("x"), clock() + body.getLong("ttl_seconds") * 1000)
                grants["wake-token-$next"] = g
                json(JSONObject().put("registration_id", g.id).put("generation", 1).put("wake_token", "wake-token-$next").put("expires_at", time(g.expiresAt)), 201)
            }
            "/v1/registrations/revoke" -> {
                if (revokeStatus in 200..299) grants.values.filter { it.id == body.getString("registration_id") }.forEach { it.revoked = true }
                status(revokeStatus)
            }
            else -> status(404)
        }
    }

    /** `POST /v1/wake` of a fort: only its own live grant works, and only the route is pushed. */
    @Synchronized
    fun wake(token: String, sender: String): Int {
        val grant = grants[token] ?: return 401
        if (grant.revoked || grant.expiresAt <= clock() || grant.sender != sender) return 401
        pushes += provider!! to mapOf("v" to "1", "route" to grant.id)
        return 202
    }
}

/** One fort's Sharkfin, or with [api] `/flow/v1` its Flow, as far as their `push_api.proto` goes. */
internal class FakeFort(private val name: String, private val relay: FakeRelay, private val api: String = "/sf/api/v1") : FakeService() {
    var senderKey = name.padEnd(43, 'A')
    var relayOrigin: String? = null
    val sessions = mutableSetOf<String>()

    /** Wake tokens by registration, with the session each belongs to. */
    val registrations = LinkedHashMap<String, Pair<String, String>>()
    val messages = mutableListOf<Pair<Long, Boolean>>()
    var scan = 50
    var restored = false
    var dismissals = listOf<Pair<String, Long>>()

    /** Whether it tells which registrations it has; earlier versions of the stand-in don't. */
    var lists = false

    @Synchronized
    override fun answer(r: RecordedRequest, bearer: String, body: JSONObject): MockResponse {
        if (bearer !in sessions) return status(401)
        val url = r.requestUrl!!
        val path = url.encodedPath
        return when {
            path == "$api/push/sender-info" -> json(
                JSONObject().put("sender_public_key_jwk", JSONObject().put("kty", "OKP").put("crv", "Ed25519").put("x", senderKey))
                    .put("sender_key_id", "kid-$senderKey").put("relay_origin", relayOrigin),
            )
            path == "$api/me/push-registrations" && r.method == "POST" -> {
                val g = body.getJSONObject("relay")
                registrations[g.getString("registration_id")] = g.getString("wake_token") to bearer
                json(JSONObject().put("registration_id", g.getString("registration_id")), 201)
            }
            path == "$api/me/push-registrations" && lists ->
                json(JSONObject().put("registrations", JSONArray(registrations.keys.map { JSONObject().put("registration_id", it) })))
            path.startsWith("$api/me/push-registrations/") && r.method == "DELETE" -> {
                registrations.remove(url.pathSegments.last())
                status(204)
            }
            path == "$api/me/notifications" -> {
                assertEquals("mobile", url.queryParameter("surface"))
                notifications(url.queryParameter("since")?.toLong())
            }
            else -> status(404)
        }
    }

    private fun notifications(since: Long?): MockResponse {
        val latest = messages.maxOfOrNull { it.first } ?: 0
        val out = JSONObject()
        val from = when {
            since == null -> latest
            restored && since > latest -> 0L.also { out.put("resync_required", true) }
            else -> since
        }
        val looked = messages.filter { it.first > from }.take(scan)
        val next = looked.lastOrNull()?.first ?: from
        out.put(
            "notifications",
            JSONArray(
                looked.filter { it.second }.map {
                    JSONObject().put("id", it.first.toString()).put("channel", "ops").put("title", "$name ${it.first}").put("urgency", "active")
                },
            ),
        )
        if (restored) out.put("dismissals", JSONArray(listOf(JSONObject().put("type", "dismiss").put("channel", "ops").put("up_to_id", "1"))))
        if (dismissals.isNotEmpty()) {
            out.put("dismissals", JSONArray(dismissals.map { JSONObject().put("type", "dismiss").put("channel", it.first).put("up_to_id", it.second.toString()) }))
        }
        if (next != 0L) out.put("next_cursor", next.toString())
        return json(out.put("has_more", next < latest))
    }

    /** A new message, and a wake for each registration whose session still counts. */
    @Synchronized
    fun post(id: Long, visible: Boolean = true): List<Int> {
        messages += id to visible
        return registrations.values.filter { it.second in sessions }.map { relay.wake(it.first, senderKey) }
    }
}

class PushWakesTest {
    private var now = START
    private val relay = FakeRelay { now }
    private val one = FakeFort("one", relay)
    private val two = FakeFort("two", relay)
    private val disk = Disk()
    private var accounts = FortAccounts(disk)
    private var providerToken: String? = "provider-token-1"
    private val renewals = mutableListOf<String>()
    private var direct = false
    private var renew: (FortAccount) -> String? = { null }
    private val flowOne = FakeFort("flow-one", relay, "/flow/v1")
    private val flowTwo = FakeFort("flow-two", relay, "/flow/v1")
    /** Where Flow is, by fort. Without an entry it isn't known. */
    private val flows = HashMap<String, PushWakes.Access>()
    private val refreshed: MutableList<String> = Collections.synchronizedList(mutableListOf())
    private var upToDate = true
    private val shown: MutableList<String> = Collections.synchronizedList(mutableListOf())
    private val dismissed = mutableListOf<String>()
    private val log = StringBuffer()
    private val first = FortAccountKey("default", "mia")
    private val second = FortAccountKey("two", "mia")
    private var phone = phone()

    init {
        one.relayOrigin = relay.url
        two.relayOrigin = relay.url
        flowOne.relayOrigin = relay.url
        flowTwo.relayOrigin = relay.url
    }

    @After
    fun stop() = listOf(relay, one, two, flowOne, flowTwo).forEach { it.server.shutdown() }

    private fun phone(): PushWakes {
        val http = pushHttpClient()
        val host = object : PushWakes.Host {
            override fun directOnly() = direct

            override fun providerToken() = this@PushWakesTest.providerToken

            override fun renewSession(account: FortAccount, refused: String): String? {
                renewals += listOfNotNull(account.key.fort, account.key.service.takeIf { it != "sharkfin" }, refused).joinToString(" ")
                return renew(account)
            }

            override fun show(account: FortAccount, item: NotificationPage.Item<IncomingFrame.Message>): Boolean =
                shown.add("${account.key.fort}: ${item.frame.title}")

            override fun dismiss(account: FortAccount, item: NotificationPage.Item<IncomingFrame.Dismiss>) {
                dismissed += "${account.key.fort}: ${item.frame.channel} ${item.frame.upToId}"
            }

            override fun access(account: FortAccount, service: String) = if (service == "flow") flows[account.key.fort] else null

            override fun refresh(account: FortAccount): Boolean {
                if (account.key.service == "flow") refreshed += account.key.fort
                return upToDate
            }

            override fun log(text: String) {
                log.append(text).append('\n')
            }
        }
        return PushWakes(accounts, PushRelayClient(http, relay.server.url("/")), PushFortClient(http, relay.url), host, "Pixel 9") { now }
    }

    private fun restart() {
        accounts = FortAccounts(disk)
        phone = phone()
    }

    /** Delivers what the relay pushed to this phone's current token. */
    private fun deliver(): List<Wake> {
        val out = mutableListOf<Wake>()
        while (relay.pushes.isNotEmpty()) {
            val (token, data) = relay.pushes.removeAt(0)
            if (token == providerToken) out += phone.onPush(data)
        }
        return out
    }

    private fun signedIn(vararg forts: Pair<FortAccountKey, FakeFort>) {
        accounts.sync(
            forts.map { (key, fort) ->
                val token = "session-${key.fort}"
                fort.sessions += token
                FortAccounts.SignedIn(key, fort.url + "/sf", token, main = key == first)
            },
        )
        phone.reconcile()
    }

    private fun bothEnrolled() {
        one.messages += 10L to true
        two.messages += 7000L to true
        signedIn(first to one, second to two)
        assertEquals(listOf(Wake.PROVED), deliver())
        assertEquals(1, one.registrations.size)
        assertEquals(1, two.registrations.size)
        listOf(relay, one, two).forEach { it.take() }
    }

    private fun route(key: FortAccountKey) = accounts.get(key)!!.routes.single().id

    private fun wake(route: String) = phone.onPush(mapOf("v" to "1", "route" to route))

    /** Both forts with Flow, all four enrolled. */
    private fun allEnrolled() {
        for ((fort, flow) in listOf("default" to flowOne, "two" to flowTwo)) {
            flow.sessions += "oidc-$fort"
            flow.messages += 100L to true
            flows[fort] = PushWakes.Access(flow.url + "/flow", "oidc-$fort")
        }
        bothEnrolled()
        all.forEach { it.take() }
        refreshed.clear()
    }

    private val all get() = listOf(relay, one, two, flowOne, flowTwo)
    private val flowFirst = first.at("flow")
    private val flowSecond = second.at("flow")

    private fun covers() = phone.coverage().associate { it.account.key.fort to (it.chat to it.approvals) }

    // ---- Flow ------------------------------------------------------------------------------

    @Test
    fun `one device has a grant for each fort and service, and each wake reaches its own`() {
        allEnrolled()
        val keys = listOf(first, flowFirst, second, flowSecond)
        assertEquals(4, keys.map(::route).toSet().size)
        assertEquals("one enrollment", "device-credential-2", relay.credential)
        assertEquals("each bound to its own sender key", 4, relay.grants.values.map { it.sender }.toSet().size)
        for ((key, service) in keys.zip(listOf(one, flowOne, two, flowTwo))) {
            shown.clear()
            assertEquals(listOf(202), service.post(7_500))
            assertEquals(listOf(Wake.FETCHED), deliver())
            assertEquals("${key.fort} ${key.service}", 1, service.take().size)
            assertEquals("nobody else is asked", emptyList<String>(), all.filter { it !== relay && it !== service }.flatMap { it.take() })
            assertEquals(1, shown.size)
        }
        assertEquals("only Flow's wakes look at sudo requests, each at its fort", listOf("default", "two"), refreshed)
        for (flow in listOf(flowOne, flowTwo)) assertFalse("session-" in flow.sent)
        for (sharkfin in listOf(one, two)) assertFalse("oidc-" in sharkfin.sent)
        assertFalse("oidc-two" in flowOne.sent || "oidc-default" in flowTwo.sent)
    }

    @Test
    fun `Flow wakes a phone whose Sharkfin is down`() {
        allEnrolled()
        one.down = true
        two.down = true
        flowOne.post(101)
        assertEquals(listOf(Wake.FETCHED), deliver())
        assertEquals(listOf("default: flow-one 101"), shown)
        assertEquals(emptyList<String>(), one.calls + two.calls)
    }

    @Test
    fun `after the app was stopped, one Flow wake reads all that waits and takes away what is over`() {
        allEnrolled()
        restart()
        for (id in 101L..103L) flowOne.messages += id to true
        flowOne.dismissals = listOf("wi_old" to 90L)
        assertEquals(Wake.FETCHED, wake(route(flowFirst)))
        assertEquals((101..103).map { "default: flow-one $it" }, shown)
        assertEquals(listOf("default: wi_old 90"), dismissed)
        assertEquals(listOf("default"), refreshed)

        // Nothing new, but something was decided elsewhere: it still looks at what is pending.
        assertEquals(Wake.FETCHED, wake(route(flowFirst)))
        assertEquals(listOf("default", "default"), refreshed)
        assertEquals(3, shown.size)
    }

    @Test
    fun `sudo requests that couldn't be read are read later`() {
        allEnrolled()
        upToDate = false
        flowOne.post(101)
        assertEquals(listOf(Wake.INCOMPLETE), deliver())
        upToDate = true
        refreshed.clear()
        phone.reconcile()
        assertEquals(listOf("default"), refreshed)
        assertEquals("shown once", listOf("default: flow-one 101"), shown)
    }

    @Test
    fun `a wake whose token couldn't be renewed is read again later`() {
        allEnrolled()
        flowOne.sessions.clear()
        flowOne.messages += 101L to true
        assertEquals(Wake.INCOMPLETE, wake(route(flowFirst)))
        assertFalse(covers().getValue("default").second)
        renew = { "oidc-default-2".also { t -> flowOne.sessions += t } }
        phone.reconcile()
        assertEquals(listOf("default: flow-one 101"), shown)
        assertTrue(covers().getValue("default").second)
    }

    @Test
    fun `Flow's stream and a fetch show each once, also when a wake was lost`() {
        allEnrolled()
        flowOne.post(101)
        relay.pushes.clear() // lost
        phone.reconcile(fetch = true) // the app is opened
        assertEquals(listOf("default: flow-one 101"), shown)
        val stream = accounts.ticket(flowFirst)!!
        assertEquals(101L, stream.cursor)
        fun arrives(id: Long) = accounts.fromStream(stream, IncomingFrame.Message(id, "wi_1", null, null, null, "t", null, "active", null, null), false) { shown += "stream $id" }
        assertEquals(FortAccounts.Handling.DUPLICATE, arrives(101))
        flowOne.post(102)
        assertEquals(FortAccounts.Handling.NEW, arrives(102))
        assertEquals(listOf(Wake.FETCHED), deliver())
        assertEquals(listOf("default: flow-one 101", "stream 102"), shown)
        assertEquals("Sharkfin's cursor is another one", 10L, accounts.ticket(first)!!.cursor)
    }

    @Test
    fun `signing out drops the routes of both services at once`() {
        allEnrolled()
        val gone = listOf(route(second), route(flowSecond))
        accounts.sync(listOf(FortAccounts.SignedIn(first, one.url + "/sf", "session-default", true)))
        assertEquals("before any request", listOf(null, null), gone.map { accounts.byRoute(it, now) })
        assertEquals(List(2) { Wake.DROPPED }, gone.map(::wake))
        assertEquals(emptyList<String>(), all.flatMap { it.calls })
        phone.reconcile()
        assertTrue(relay.grants.values.filter { it.id in gone }.all { it.revoked })
        assertEquals(listOf("DELETE /flow/v1/me/push-registrations/${gone[1]}"), flowTwo.take())
        assertEquals(0, two.registrations.size + flowTwo.registrations.size)
        assertEquals(emptyList<PushCleanup>(), accounts.cleanups())
        restart()
        assertEquals("the other fort goes on", mapOf("default" to (true to true)), covers())
        assertFalse("oidc-two" in disk.text!!)
    }

    @Test
    fun `Flow's grant survives a new token and is replaced when it ends, its key changes or Flow lost it`() {
        allEnrolled()
        flowOne.lists = true
        val r = route(flowFirst)
        flowOne.sessions.clear()
        renew = { "oidc-default-2".also { t -> flowOne.sessions += t } }
        flowOne.registrations.replaceAll { _, v -> v.first to "oidc-default-2" }
        flowOne.messages += 101L to true
        assertEquals(Wake.FETCHED, wake(r))
        assertEquals(listOf("default flow oidc-default"), renewals)
        flows["default"] = PushWakes.Access(flowOne.url + "/flow", "oidc-default-2")
        phone.reconcile()
        assertEquals("the same user", r, route(flowFirst))

        fun replaced(what: String, change: () -> Unit) {
            val old = route(flowFirst)
            change()
            phone.reconcile()
            assertNotEquals(what, old, route(flowFirst))
            assertEquals(what, setOf(route(flowFirst)), flowOne.registrations.keys)
            assertEquals(what, Wake.DROPPED, wake(old))
        }
        replaced("almost over") { now += (PushWakes.TTL_SECONDS * 1000 - PushWakes.RENEW_BEFORE_MS) + 1 }
        replaced("new key") {
            flowOne.senderKey = "new".padEnd(43, 'B')
            now += PushWakes.CHECK_MS + 1
        }
        replaced("Flow dropped it") {
            flowOne.registrations.clear()
            now += PushWakes.CHECK_MS + 1
        }
    }

    // ---- Coverage --------------------------------------------------------------------------

    @Test
    fun `only what can really wake this phone counts as covered`() {
        flowOne.sessions += "oidc-default"
        signedIn(first to one, second to two)
        assertEquals("nothing is proved yet", mapOf("default" to (false to false), "two" to (false to false)), covers())
        deliver()
        assertEquals("Flow isn't known yet", mapOf("default" to (true to false), "two" to (true to false)), covers())

        flows["default"] = PushWakes.Access(flowOne.url + "/flow", "oidc-default")
        flows["two"] = PushWakes.Access(null)
        now += PushWakes.RETRY_MS + 1
        phone.reconcile()
        val both = mapOf("default" to (true to true), "two" to (true to true))
        assertEquals("the second has no Flow", both, covers())
        restart()
        assertEquals("also right after a start", both, covers())

        providerToken = "provider-token-2"
        phone.reconcile()
        assertFalse("pushes still go to the old token", covers().getValue("default").first)
        deliver()
        assertEquals(both, covers())

        flowOne.sessions.clear()
        wake(route(flowFirst))
        assertEquals("Flow refuses this user", true to false, covers().getValue("default"))
        flowOne.sessions += "oidc-default"
        wake(route(flowFirst))
        assertEquals(both, covers())
        now += PushWakes.TTL_SECONDS * 1000 + 1
        assertEquals("expired", false to false, covers().getValue("default"))
        disk.locked = true
        restart()
        assertEquals(emptyMap<String, Any>(), covers())
    }

    @Test
    fun `a fort whose Flow or Sharkfin doesn't use our relay isn't covered`() {
        flowOne.relayOrigin = null
        flowOne.sessions += "oidc-default"
        flows["default"] = PushWakes.Access(flowOne.url + "/flow", "oidc-default")
        two.relayOrigin = "https://push.example.com"
        flows["two"] = PushWakes.Access(null)
        signedIn(first to one, second to two)
        deliver()
        assertEquals(mapOf("default" to (true to false), "two" to (false to true)), covers())
    }

    @Test
    fun `a Flow that is only down keeps its grant`() {
        allEnrolled()
        val r = route(flowFirst)
        flows["default"] = PushWakes.Access(null)
        now += PushWakes.CHECK_MS + 1
        phone.reconcile()
        assertEquals(r, route(flowFirst))
        assertEquals(true to true, covers().getValue("default"))
    }

    // ---- The two-fort proof ----------------------------------------------------------------

    @Test
    fun `two forts on one phone, and one is revoked`() {
        bothEnrolled()
        val (routeOne, routeTwo) = route(first) to route(second)
        assertNotEquals(routeOne, routeTwo)
        assertNotEquals("each grant is bound to its own fort", relay.grants.values.first().sender, relay.grants.values.last().sender)

        // Each wake leads to its own fort only.
        assertEquals(listOf(202), one.post(11))
        assertEquals(listOf(Wake.FETCHED), deliver())
        assertEquals(listOf("GET /sf/api/v1/me/notifications"), one.take())
        assertEquals(emptyList<String>(), two.take())
        assertEquals(listOf(202), two.post(7001))
        assertEquals(listOf(Wake.FETCHED), deliver())
        assertEquals(emptyList<String>(), one.take())
        assertEquals(listOf("GET /sf/api/v1/me/notifications"), two.take())
        assertEquals(listOf("default: one 11", "two: two 7001"), shown)

        // Sign out of the second.
        val grant = two.registrations.getValue(routeTwo).first
        relay.take()
        accounts.sync(listOf(FortAccounts.SignedIn(first, one.url + "/sf", "session-default", true)))
        assertNull("the route is gone before any request", accounts.byRoute(routeTwo, now))
        assertEquals(emptyList<String>(), relay.calls + two.calls)
        phone.reconcile()
        assertEquals(listOf("POST /v1/registrations/revoke"), relay.take())
        assertEquals(listOf("DELETE /sf/api/v1/me/push-registrations/$routeTwo"), two.take())
        assertEquals(emptyList<PushCleanup>(), accounts.cleanups())

        // No wake reaches the phone from it: it has no registration, and its old grant is void.
        assertEquals(emptyList<Int>(), two.post(7002))
        assertEquals(401, relay.wake(grant, two.senderKey))
        assertEquals(0, relay.pushes.size)
        // Nor could the other fort use that grant.
        assertEquals(401, relay.wake(grant, one.senderKey))
        // One that was already on its way is dropped without a request to anyone.
        listOf(relay, one, two).forEach { it.take() }
        assertEquals(Wake.DROPPED, wake(routeTwo))
        assertEquals(emptyList<String>(), relay.calls + one.calls + two.calls)

        // The first goes on as before, also after a restart.
        restart()
        assertEquals(listOf(202), one.post(12))
        assertEquals(listOf(Wake.FETCHED), deliver())
        assertEquals(listOf("default: one 11", "two: two 7001", "default: one 12"), shown)
        assertEquals(emptyList<String>(), two.take())
        assertEquals(routeOne, route(first))
    }

    @Test
    fun `no secret goes where it doesn't belong`() {
        bothEnrolled()
        one.post(11)
        deliver()
        providerToken = "provider-token-2"
        phone.reconcile()
        deliver()
        for (fort in listOf(one, two)) {
            for (secret in listOf("provider-token", "device-credential", "handle-", "challenge-")) assertFalse(secret, secret in fort.sent)
        }
        assertFalse("session-two" in one.sent || "session-default" in two.sent)
        assertFalse("session-" in relay.sent)
        for (address in listOf(one.url, two.url, "default", "mia")) assertFalse(address, address in relay.sent)
        for (secret in listOf("provider-token", "device-credential", "wake-token", "session-", "reg_", "challenge-", one.url)) assertFalse(secret, secret in log)
        assertFalse("the provider token isn't stored", "provider-token" in disk.text!!)
        assertFalse("nor a wake token", "wake-token" in disk.text!!)
    }

    // ---- Enrollment ------------------------------------------------------------------------

    @Test
    fun `only the challenge that this phone waits for leads to a request`() {
        val challenge = { c: String -> phone.onPush(mapOf("v" to "1", "challenge" to c)) }
        assertEquals("nobody asked", Wake.DROPPED, challenge("challenge-x"))
        assertEquals(emptyList<String>(), relay.take())

        signedIn(first to one)
        assertEquals(listOf("POST /v1/enrollments"), relay.take())
        // Somebody else began an enrollment with this phone's token. It isn't this phone's handle.
        assertEquals(Wake.INCOMPLETE, challenge("challenge-of-another-handle"))
        assertNull(accounts.device())
        assertEquals(listOf(Wake.PROVED), deliver())
        assertNotNull(accounts.device())
        relay.take()
        assertEquals("used up", Wake.DROPPED, challenge("challenge-1"))
        assertEquals(emptyList<String>(), relay.take())
    }

    @Test
    fun `a challenge that is late or tried too often is dropped`() {
        signedIn(first to one)
        now += 300_001
        relay.take()
        assertEquals(listOf(Wake.DROPPED), deliver())
        assertEquals(emptyList<String>(), relay.take())
        phone.reconcile() // begins again
        assertEquals(listOf("POST /v1/enrollments"), relay.take())
        val guesses = (1..8).map { phone.onPush(mapOf("v" to "1", "challenge" to "guess-$it")) }
        assertEquals(List(5) { Wake.INCOMPLETE } + List(3) { Wake.DROPPED }, guesses)
        assertEquals(5, relay.take().size)
    }

    @Test
    fun `pushes that aren't exactly a wake or a challenge are dropped`() {
        bothEnrolled()
        val r = route(first)
        for (data in listOf(
            emptyMap(), mapOf("route" to r), mapOf("v" to "2", "route" to r), mapOf("v" to "1"), mapOf("v" to "1", "title" to "Hi"),
            mapOf("v" to "1", "route" to r, "challenge" to "c"), mapOf("v" to "1", "route" to "$r "), mapOf("v" to "1", "route" to ""),
            mapOf("v" to "1", "route" to one.url),
        )) {
            assertEquals(data.toString(), Wake.DROPPED, phone.onPush(data))
        }
        assertEquals(emptyList<String>(), relay.calls + one.calls + two.calls)
        assertEquals(emptyList<String>(), shown)
    }

    @Test
    fun `a new provider token is proved again, with the forts offline`() {
        bothEnrolled()
        val routes = route(first) to route(second)
        val credential = accounts.device()!!.credential
        one.down = true
        two.down = true
        providerToken = "provider-token-2"
        phone.reconcile()
        assertEquals("until it is proved", "provider-token-1", relay.provider)
        assertEquals(listOf(Wake.PROVED), deliver())
        assertEquals("provider-token-2", relay.provider)
        assertEquals(2L, accounts.device()!!.generation)
        assertEquals(credential, accounts.device()!!.credential)
        assertEquals(listOf("POST /v1/token-rotations", "POST /v1/token-rotations/complete"), relay.take())
        assertEquals(emptyList<String>(), one.calls + two.calls)
        assertEquals(routes, route(first) to route(second))
        one.down = false
        one.post(11)
        assertEquals(listOf(Wake.FETCHED), deliver())
    }

    @Test
    fun `a token that changes again before the proof needs its own`() {
        bothEnrolled()
        providerToken = "provider-token-2"
        phone.reconcile()
        val old = relay.pushes.removeAt(0).second
        providerToken = "provider-token-3"
        phone.reconcile()
        assertEquals("the handle is another one now", Wake.INCOMPLETE, phone.onPush(old))
        assertEquals("provider-token-1", relay.provider)
        assertEquals(listOf(Wake.PROVED), deliver())
        assertEquals("provider-token-3", relay.provider)
    }

    @Test
    fun `a phone that the relay forgot enrolls again`() {
        bothEnrolled()
        relay.credential = null
        providerToken = "provider-token-2"
        phone.reconcile()
        assertNull(accounts.device())
        assertTrue(accounts.signedIn().all { it.routes.isEmpty() })
        now += PushWakes.RETRY_MS + 1
        phone.reconcile()
        deliver()
        now += PushWakes.RETRY_MS + 1
        phone.reconcile()
        assertEquals(1, one.registrations.size)
        one.post(11)
        assertEquals(listOf(Wake.FETCHED), deliver())
    }

    // ---- Registration ----------------------------------------------------------------------

    @Test
    fun `a fort without our relay gets nothing, and no token is asked for`() {
        for (origin in listOf(null, "https://push.example.com", relay.url + ".example.com")) {
            one.relayOrigin = origin
            restart()
            signedIn(first to one)
            assertEquals(emptyList<String>(), relay.take())
            assertEquals(0, one.registrations.size)
        }
    }

    @Test
    fun `a grant is replaced before it ends, and when the fort's key or the session changes`() {
        bothEnrolled()
        fun replaced(what: String, change: () -> Unit) {
            val old = route(first)
            change()
            phone.reconcile()
            assertNotEquals(what, old, route(first))
            assertEquals(what, setOf(route(first)), one.registrations.keys)
            assertTrue(what, relay.grants.values.single { it.id == old }.revoked)
            one.post(one.messages.last().first + 1)
            assertEquals(what, listOf(Wake.FETCHED), deliver())
        }
        replaced("almost over") { now += (PushWakes.TTL_SECONDS * 1000 - PushWakes.RENEW_BEFORE_MS) + 1 }
        replaced("new key") {
            one.senderKey = "new".padEnd(43, 'B')
            now += PushWakes.CHECK_MS + 1
        }
        replaced("new session") {
            one.sessions += "session-default-2"
            accounts.renewed(accounts.ticket(first)!!, "session-default-2")
        }
    }

    @Test
    fun `a grant that the fort didn't take is taken back`() {
        signedIn(first to one)
        val challenge = relay.pushes.removeAt(0).second
        // Down after the fetch that finds the first cursor.
        one.messages += 5L to true
        phone.fetch(first)
        one.down = true
        phone.onPush(challenge)
        // It couldn't even say its key, so there is no grant at all.
        assertEquals(0, relay.grants.size)
        one.down = false
        now += PushWakes.RETRY_MS + 1
        phone.reconcile()
        assertEquals(1, one.registrations.size)
        assertEquals(listOf(5L), listOf(accounts.ticket(first)!!.cursor))
    }

    // ---- Wakes -----------------------------------------------------------------------------

    @Test
    fun `the wake that comes first already has a cursor to start from`() {
        bothEnrolled()
        assertEquals(10L, accounts.ticket(first)!!.cursor)
        one.post(11)
        deliver()
        assertEquals(listOf("default: one 11"), shown)
    }

    @Test
    fun `pages that are all filtered still lead to what comes after them`() {
        bothEnrolled()
        one.scan = 10
        for (id in 11L..40L) one.messages += id to false
        one.post(41)
        assertEquals(listOf(Wake.FETCHED), deliver())
        assertEquals(listOf("default: one 41"), shown)
        assertEquals(41L, accounts.ticket(first)!!.cursor)
        assertEquals(4, one.take().size)
    }

    @Test
    fun `a wake reads a few pages at most, and the rest later`() {
        bothEnrolled()
        one.scan = 1
        for (id in 11L..17L) one.messages += id to true
        assertEquals(Wake.INCOMPLETE, wake(route(first)))
        assertEquals(5, shown.size)
        phone.reconcile()
        assertEquals((11..17).map { "default: one $it" }, shown)
    }

    @Test
    fun `a fort restored from a backup is read from where it can go on`() {
        bothEnrolled()
        accounts.dismissed(accounts.ticket(first)!!, IncomingFrame.Dismiss("ops", 9, null))
        one.messages.clear()
        one.restored = true
        one.messages += listOf(1L to true, 2L to true)
        assertEquals(Wake.FETCHED, wake(route(first)))
        assertEquals("1 was read elsewhere, 2 is another message than before", listOf("default: one 2"), shown)
        assertEquals(listOf("default: ops 1"), dismissed)
        assertEquals(ReplayState(1, 2, emptySet(), mapOf("name:ops" to 1L)), accounts.get(first)!!.replay)
        assertEquals("the other fort's stays", 7000L, accounts.ticket(second)!!.cursor)
    }

    @Test
    fun `a refused session is renewed once`() {
        bothEnrolled()
        val r = route(first)
        one.messages += 11L to true
        one.sessions.clear()
        assertEquals("needs a new sign-in", Wake.FETCHED, wake(r))
        assertEquals(1, one.take().size)
        assertEquals(emptyList<String>(), shown)

        renew = { "still-refused" }
        wake(r)
        assertEquals(2, one.take().size)

        renew = { "session-fresh".also { one.sessions += it } }
        wake(r)
        assertEquals(2, one.take().size)
        assertEquals(listOf("default: one 11"), shown)
        assertEquals(listOf("default session-default", "default session-default", "default still-refused"), renewals)
        // Sharkfin's registration ended with the old session.
        phone.reconcile()
        assertNotEquals(r, route(first))
    }

    @Test
    fun `what a wake couldn't read is read when the network is back`() {
        bothEnrolled()
        one.post(11)
        one.down = true
        assertEquals(listOf(Wake.INCOMPLETE), deliver())
        assertEquals(10L, accounts.ticket(first)!!.cursor)
        one.down = false
        phone.reconcile()
        assertEquals(listOf("default: one 11"), shown)
    }

    @Test
    fun `before the first unlock a wake waits`() {
        bothEnrolled()
        val r = route(first)
        one.messages += 11L to true
        disk.locked = true
        restart()
        assertEquals(Wake.DEFERRED, wake(r))
        phone.reconcile()
        assertEquals(emptyList<String>(), one.calls + relay.calls)
        disk.locked = false
        phone.reconcile()
        assertEquals(listOf("default: one 11"), shown)
    }

    // ---- Direct notifications ----------------------------------------------------------------

    @Test
    fun `a user who wants no pushes ends every grant, and nothing is enrolled again`() {
        allEnrolled()
        val routes = listOf(first, second, flowFirst, flowSecond).map(::route)
        direct = true
        assertEquals("at once, before anybody was told", false to false, covers().getValue("default"))
        phone.reconcile()
        assertTrue(relay.grants.values.all { it.revoked })
        for (fort in listOf(one, two, flowOne, flowTwo)) assertEquals(0, fort.registrations.size)
        assertEquals(emptyList<PushCleanup>(), accounts.cleanups())
        assertFalse(phone.disconnecting())
        assertEquals("still signed in", 4, accounts.signedIn().size)

        all.forEach { it.take() }
        for (r in routes) assertEquals(Wake.DROPPED, wake(r))
        providerToken = "provider-token-2"
        now += PushWakes.CHECK_MS + 1
        phone.reconcile(fetch = true)
        restart()
        phone.reconcile(fetch = true)
        for (service in all) assertEquals(emptyList<String>(), service.take())
        assertEquals(emptyList<Any>(), relay.pushes)
    }

    @Test
    fun `a wake that is still under way is ignored before the grants have ended`() {
        bothEnrolled()
        one.post(11)
        direct = true
        assertEquals(listOf(Wake.DROPPED), deliver())
        assertEquals(emptyList<String>(), one.take())
        assertEquals(emptyList<String>(), shown)
    }

    @Test
    fun `an opt-out without the relay stays pending until the relay knows`() {
        bothEnrolled()
        relay.revokeStatus = 503
        direct = true
        phone.reconcile()
        assertTrue(phone.disconnecting())
        assertEquals("the forts know already", 0, one.registrations.size + two.registrations.size)
        restart()
        assertTrue(phone.disconnecting())
        relay.revokeStatus = 204
        phone.reconcile()
        assertFalse(phone.disconnecting())
        assertTrue(relay.grants.values.all { it.revoked })
    }

    @Test
    fun `an opt-out tells a Flow whose token has run out`() {
        allEnrolled()
        flowOne.sessions.clear()
        renew = { "oidc-default-2".also { t -> flowOne.sessions += t } }
        direct = true
        phone.reconcile()
        assertEquals(listOf("default flow oidc-default"), renewals)
        assertEquals(0, flowOne.registrations.size)
        assertFalse(phone.disconnecting())
    }

    @Test
    fun `a challenge that comes after the opt-out isn't answered`() {
        one.messages += 10L to true
        signedIn(first to one)
        relay.take()
        direct = true
        assertEquals(listOf(Wake.DROPPED), deliver())
        phone.reconcile()
        assertNull(accounts.proof())
        assertNull(accounts.device())
        assertEquals(emptyList<String>(), relay.take())
    }

    @Test
    fun `turning pushes on again gives every fort and service a new grant`() {
        allEnrolled()
        val before = listOf(first, second, flowFirst, flowSecond).map(::route)
        direct = true
        phone.reconcile()
        direct = false
        phone.reconcile()
        deliver()
        val after = listOf(first, second, flowFirst, flowSecond).map(::route)
        assertEquals(emptySet<String>(), before.toSet() intersect after.toSet())
        assertEquals(mapOf("default" to (true to true), "two" to (true to true)), covers())
        shown.clear()
        one.post(11)
        assertEquals(listOf(Wake.FETCHED), deliver())
        assertEquals(listOf("default: one 11"), shown)
    }

    // ---- Sign-out --------------------------------------------------------------------------

    @Test
    fun `an offline sign-out is finished later, each side on its own`() {
        bothEnrolled()
        val r = route(second)
        relay.down = true
        two.down = true
        accounts.signOut(second)
        assertEquals(Wake.DROPPED, wake(r))
        phone.reconcile()
        assertEquals(1, accounts.cleanups().size)
        assertEquals(1, two.registrations.size)

        relay.down = false
        restart()
        phone.reconcile()
        assertTrue(relay.grants.values.single { it.id == r }.revoked)
        assertTrue(accounts.cleanups().single().let { it.relayDone && !it.fortDone })
        relay.take()

        two.down = false
        phone.reconcile()
        assertEquals(0, two.registrations.size)
        assertEquals(emptyList<String>(), relay.take())
        assertEquals(emptyList<PushCleanup>(), accounts.cleanups())
        assertFalse("the token kept for this is gone", "session-two" in disk.text!!)
        assertEquals(1, one.registrations.size)
    }

    @Test
    fun `a relay that answers 503 to a revocation is asked again until it succeeds`() {
        bothEnrolled()
        val r = route(second)
        val revoke = "POST /v1/registrations/revoke"
        assertFalse(phone.disconnecting())
        relay.revokeStatus = 503
        accounts.signOut(second)
        assertTrue(phone.disconnecting())
        repeat(2) {
            phone.reconcile()
            assertEquals("once each time", listOf(revoke), relay.take().filter { it == revoke })
            assertTrue(accounts.cleanups().single().let { it.route == r && !it.relayDone && it.fortDone })
            assertTrue(phone.disconnecting())
        }
        assertFalse(relay.grants.values.single { it.id == r }.revoked)
        assertNotNull("still enrolled, or it couldn't revoke", accounts.device())

        restart()
        assertTrue("also after the app ended", phone.disconnecting())
        relay.revokeStatus = 200
        phone.reconcile()
        assertEquals(listOf(revoke), relay.take().filter { it == revoke })
        assertTrue(relay.grants.values.single { it.id == r }.revoked)
        assertEquals(emptyList<PushCleanup>(), accounts.cleanups())
        assertFalse(phone.disconnecting())
        phone.reconcile()
        assertEquals("done", emptyList<String>(), relay.take())
        assertEquals("the other fort keeps its grant", 1, one.registrations.size)
    }

    @Test
    fun `nothing is pending that can't be read or has expired`() {
        bothEnrolled()
        relay.revokeStatus = 503
        accounts.signOut(second)
        disk.locked = true
        restart()
        assertFalse(phone.disconnecting())
        disk.locked = false
        assertTrue(phone.disconnecting())
        now += PushWakes.TTL_SECONDS * 1000 + 1
        assertFalse(phone.disconnecting())
    }

    @Test
    fun `the cleanup ends with the grant, and with a session that the fort ended itself`() {
        bothEnrolled()
        two.sessions.clear()
        accounts.signOut(second)
        phone.reconcile()
        assertEquals("401: nothing is left there", emptyList<PushCleanup>(), accounts.cleanups())

        one.down = true
        relay.down = true
        accounts.signOut(first)
        phone.reconcile()
        assertEquals(1, accounts.cleanups().size)
        now += PushWakes.TTL_SECONDS * 1000 + 1
        phone.reconcile()
        assertEquals(emptyList<PushCleanup>(), accounts.cleanups())
        assertFalse("session-" in disk.text!!)
    }
}
