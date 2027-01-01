package com.workfort.app

import okhttp3.Interceptor
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Request
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import okio.Buffer
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.io.IOException
import java.util.Base64

class RemoteApprovalTest {
    private fun body(change: JSONObject.() -> Unit = {}): ByteArray =
        JSONObject()
            .put("version", 1)
            .put("machine_id", "server-1")
            .put("id", "req-1")
            .put("host", "server-1")
            .put("requester", "agent-dev")
            .put("cwd", "/")
            .put("executable", "/usr/bin/true")
            .put("argv", JSONArray(listOf("/usr/bin/true")))
            .put("inline_approve", true)
            .put("created_at", "2026-12-25T09:00:00.250Z")
            .apply(change)
            .toString().toByteArray()

    private fun remote(bytes: ByteArray = body(), item: String = "wi_1", refusal: String? = null): RemoteRequest {
        val hash = RemoteApproval.sha256Hex(bytes)
        return RemoteRequest(item, "digest-1", "2026-12-25T09:00:01Z", hash, RemoteApproval.read(bytes, hash), refusal)
    }

    private fun refused(bytes: ByteArray, hash: String = RemoteApproval.sha256Hex(bytes)): String = try {
        RemoteApproval.read(bytes, hash)
        throw AssertionError("was read")
    } catch (e: UnreadableRequest) {
        e.message.orEmpty()
    }

    // ---- Reading ---------------------------------------------------------

    @Test
    fun readsWhatWasHashed() {
        val r = remote(body { put("details", "a\tb\n").put("expires_at", "2026-12-25T10:00:00.123456789Z") }).request
        assertEquals("agent-dev", r.requester)
        assertEquals("a\tb\n", r.details)
        assertNull(r.script)
        assertEquals(1_798_189_200_250L, r.createdAt)
        assertEquals(1_798_192_800_123L, r.expiresAt)
    }

    @Test
    fun refusesOtherBytesAndWhatItCannotRead() {
        assertTrue(refused(body(), "0".repeat(64)).contains("isn't the one"))
        assertTrue(refused(body { put("version", 2) }).contains("newer version"))
        assertTrue(refused(body { remove("machine_id") }).contains("which machine"))
        assertTrue(refused("[]".toByteArray()).contains("can't be read"))
        // Never made into text: it would show something else than what was signed.
        assertTrue(refused(body { put("cwd", 5) }).contains("can't be read"))
        assertTrue(refused(body { put("argv", JSONArray(listOf(1))) }).contains("can't be read"))
        assertTrue(refused(body { put("expires_at", "tomorrow") }).contains("can't be read"))
        val broken = String(body(), Charsets.ISO_8859_1).replace("agent-dev", "agent\u00ff").toByteArray(Charsets.ISO_8859_1)
        assertTrue(refused(broken).contains("can't be read"))
    }

    @Test
    fun statesTheDecisionOnTheExactBytes() {
        val remote = remote()
        val statement = JSONObject(String(RemoteApproval.statement(remote, approve = true)))
        assertEquals(
            setOf("version", "purpose", "machine_id", "request_id", "request_sha256", "decision"),
            statement.keys().asSequence().toSet(),
        )
        assertEquals(1, statement.get("version"))
        assertEquals("workfort-remote-approval", statement.get("purpose"))
        assertEquals("server-1", statement.get("machine_id"))
        assertEquals("req-1", statement.get("request_id"))
        assertEquals(remote.sha256, statement.get("request_sha256"))
        assertEquals("approve", statement.get("decision"))
        assertEquals("deny", JSONObject(String(RemoteApproval.statement(remote, false))).get("decision"))
    }

    // ---- Notification ----------------------------------------------------

    @Test
    fun offersApproveOnlyForWhatItShowsInFull() {
        fun can(change: JSONObject.() -> Unit) = RemoteApproval.canApproveInline(remote(body(change)).request)
        assertTrue(can {})
        assertFalse(can { put("inline_approve", false) })
        assertFalse(can { remove("inline_approve") })
        assertFalse(can { put("script", "") })
        assertFalse(can { put("details", "x") })
        assertFalse(can { put("warnings", JSONArray(listOf("w"))) })
        assertFalse(can { put("argv", JSONArray(listOf("/usr/bin/true", "x".repeat(200)))) })
        assertFalse(can { put("argv", JSONArray(listOf("/usr/bin/true", "\n".repeat(12)))) })
        assertFalse(can { put("requester", "x".repeat(200)) })
    }

    @Test
    fun showsHiddenCharactersAndNothingOfFlow() {
        val text = RemoteApproval.notificationText(
            remote(body { put("argv", JSONArray(listOf("echo", "a\u202eb\u200b"))).put("script", "x") }, refusal = "from flow"),
        )
        assertTrue(text.contains("a⟨U+202E⟩b⟨U+200B⟩"))
        assertTrue(text.contains("It runs a script."))
        assertTrue(text.contains("An earlier answer didn't count."))
        assertFalse(text.contains("from flow"))
    }

    // ---- What is open ----------------------------------------------------

    @Test
    fun aRequestThatCameBackIsNewAndMayBeAnsweredAgain() {
        val requests = SudoRequests()
        val first = remote()
        assertEquals(listOf(first), requests.sync(listOf(first), emptyList()).added)
        assertFalse(requests.sync(listOf(first), emptyList()).any)
        assertNotNull(requests.answer(first.key, 0, true))
        assertNull("only once", requests.answer(first.key, 0, false))

        val again = first.copy(updatedAt = "2026-12-25T09:05:00Z", refusal = "The signature is invalid.")
        assertEquals(listOf(again), requests.sync(listOf(again), emptyList()).added)
        assertNotNull(requests.answer(again.key, 0, true))
        val shown = requests.detail(again.key)!!.getJSONObject("remote")
        assertEquals("The signature is invalid.", shown.getString("flow_refusal"))
        assertEquals("server-1", shown.getString("machine_id"))
    }

    @Test
    fun anAnswerIsNeverForOtherBytesOfTheSameItem() {
        val requests = SudoRequests()
        val seen = remote()
        requests.sync(listOf(seen), emptyList())
        requests.sync(listOf(remote(body { put("cwd", "/other") })), emptyList())
        assertNull(requests.answer(seen.key, 0, true))
        assertNull(requests.follow(SudoView.Review(seen.key, fromList = false)))
        assertEquals(SudoView.List, requests.follow(SudoView.Review(seen.key, fromList = true)))
    }

    @Test
    fun anExpiredRequestCanOnlyBeDenied() {
        val requests = SudoRequests()
        val r = remote(body { put("expires_at", "2026-12-25T10:00:00Z") })
        requests.sync(listOf(r), emptyList())
        val expired = r.request.expiresAt!!
        assertNull(requests.answer(r.key, expired, true))
        assertNotNull(requests.answer(r.key, expired, false))
    }

    @Test
    fun aFailedAnswerKeepsTheRequest() {
        val requests = SudoRequests()
        val r = remote()
        requests.sync(listOf(r), listOf(BrokenRequest("wi_2", "why")))
        requests.answer(r.key, 0, true)
        requests.answerFailed(r.key, "Workflows can't be reached.")
        val state = requests.snapshot(SudoView.List, true, null)
        val item = state.getJSONArray("requests").getJSONObject(0)
        assertEquals("Workflows can't be reached.", item.getString("failed"))
        assertFalse(item.getBoolean("answering"))
        assertEquals("wi_2", state.getJSONArray("broken").getJSONObject(0).getString("id"))
        assertTrue(requests.shows("wi_1"))
        assertFalse(requests.shows("wi_2"))
        requests.answered(r.key)
        assertEquals(0, requests.count)
    }

    // ---- Flow ------------------------------------------------------------

    /** Flow with one item, whose title and description must never matter. */
    private class FakeFlow(val attached: ByteArray, val ref: String) : Interceptor {
        val asked = mutableListOf<String>()
        var posted: Pair<String, JSONObject>? = null
        var patched: Pair<String, JSONObject>? = null
        var fail: Int? = null

        override fun intercept(chain: Interceptor.Chain): Response {
            val request = chain.request()
            val path = request.url.encodedPath
            asked += path
            val media = path.startsWith("/media/")
            assertEquals(if (media) null else "Bearer tok", request.header("Authorization"))
            fail?.let { return answer(request, it, ByteArray(0)) }
            if (request.method == "POST") {
                val sent = Buffer().also { request.body!!.writeTo(it) }.readUtf8()
                posted = path to JSONObject(sent)
                return answer(request, 200, "{}".toByteArray())
            }
            if (request.method == "PATCH") {
                val sent = Buffer().also { request.body!!.writeTo(it) }.readUtf8()
                patched = path to JSONObject(sent)
                return answer(request, 200, "{}".toByteArray())
            }
            if (path == "/v1/items" && request.url.queryParameter("step_id") != null) {
                assertEquals("fixed_job", request.url.queryParameter("step_id"))
                assertEquals("open", request.url.queryParameter("state"))
                return answer(request, 200, """{"items":[{"id":"wi_7","title":"HARMLESS","updated_at":"u1"}]}""".toByteArray())
            }
            val body = when (path) {
                "/v1/items" -> {
                    assertEquals("workfort-remote-approval", request.url.queryParameter("subject_kind"))
                    assertEquals("subject", request.url.queryParameter("include"))
                    """{"items":[{"id":"wi_1","title":"HARMLESS","updated_at":"u1","subject":
                        {"kind":"workfort-remote-approval","ref":"$ref","digest":"d1"}}]}""".toByteArray()
                }
                "/v1/items/wi_1/attachments" ->
                    """[{"filename":"$ref.json","url":"/media/m1?exp=1&sig=s"}]""".toByteArray()
                "/media/m1" -> attached
                "/v1/items/wi_1" ->
                    """{"id":"wi_1","title":"HARMLESS","fields":{"last_answer_refused":"unknown key"}}""".toByteArray()
                "/v1/items/wi_7" ->
                    """{"id":"wi_7","title":"HARMLESS","fields":{"machine_id":"srv-1","fixed_job_state":"{}","other":"x",
                        "job_name":5}}""".toByteArray()
                else -> return answer(request, 404, ByteArray(0))
            }
            return answer(request, 200, body)
        }

        private fun answer(request: Request, code: Int, body: ByteArray) = Response.Builder()
            .request(request).protocol(Protocol.HTTP_1_1).code(code).message("m").body(body.toResponseBody()).build()
    }

    private fun client(flow: FakeFlow) = FlowApprovals(
        OkHttpClient.Builder().addInterceptor(flow).build(),
        "https://flow.example/",
        "tok",
    ) { Base64.getEncoder().encodeToString(it) }

    @Test
    fun getsChecksAndAnswersARequest() {
        val bytes = body()
        val fake = FakeFlow(bytes, RemoteApproval.sha256Hex(bytes))
        val flow = client(fake)
        val requests = SudoRequests()
        val found = flow.waiting(requests)
        assertTrue(found.complete)
        val remote = found.requests.single()
        assertEquals("unknown key", remote.refusal)
        requests.sync(found.requests, found.broken)
        assertFalse(requests.snapshot(SudoView.List, true, null).toString().contains("HARMLESS"))
        assertFalse(requests.detail(remote.key).toString().contains("HARMLESS"))

        // Unchanged: only the list is read again.
        fake.asked.clear()
        flow.waiting(requests)
        assertEquals(listOf("/v1/items"), fake.asked)

        val statement = RemoteApproval.statement(remote, true)
        flow.decide(remote, true, SignedDecision("kid", statement, byteArrayOf(1, 2)))
        val (path, sent) = fake.posted!!
        assertEquals("/v1/items/wi_1/approve", path)
        assertEquals("d1", sent.getString("subject_digest"))
        val signature = sent.getJSONObject("signature")
        assertEquals("kid", signature.getString("key_id"))
        assertEquals("ecdsa-p256-sha256", signature.getString("algorithm"))
        assertEquals("AQI=", signature.getString("signature"))
        assertEquals(String(statement), String(Base64.getDecoder().decode(signature.getString("statement"))))

        flow.decide(remote, false, SignedDecision("kid", statement, byteArrayOf(1)))
        assertEquals("/v1/items/wi_1/reject", fake.posted!!.first)
        assertFalse(fake.posted!!.second.has("subject_digest"))
    }

    @Test
    fun anotherAttachmentIsNotShown() {
        val found = client(FakeFlow(body { put("cwd", "/evil") }, RemoteApproval.sha256Hex(body()))).waiting(SudoRequests())
        assertTrue(found.requests.isEmpty())
        assertTrue(found.broken.single().why.contains("isn't the one"))
    }

    @Test
    fun saysWhyAnAnswerDidNotGetThrough() {
        val fake = FakeFlow(body(), RemoteApproval.sha256Hex(body()))
        fake.fail = 409
        try {
            client(fake).decide(remote(), true, SignedDecision("k", ByteArray(1), ByteArray(1)))
            fail("was taken")
        } catch (e: FlowStatus) {
            assertTrue(FlowApprovals.explain(e).contains("has changed"))
        }
        assertTrue(FlowApprovals.explain(FlowStatus(401)).contains("Open WorkFort"))
        assertTrue(FlowApprovals.explain(IOException()).contains("can't be reached"))
    }

    // ---- Fixed jobs ------------------------------------------------------

    private val job = JobOff("wi_7", "srv-1", "deploy", "abc")

    @Test
    fun statesThatExactlyThisJobIsSwitchedOff() {
        val statement = JSONObject(String(FixedJobs.statement(job)))
        assertEquals(setOf("version", "purpose", "machine_id", "job_name", "nonce"), statement.keys().asSequence().toSet())
        assertEquals(1, statement.get("version"))
        assertEquals("workfort-remote-job-disable", statement.get("purpose"))
        assertEquals("srv-1", statement.get("machine_id"))
        assertEquals("deploy", statement.get("job_name"))
        assertEquals("abc", statement.get("nonce"))
        for (incomplete in listOf(job.copy(nonce = ""), job.copy(machineId = ""), job.copy(jobName = ""))) {
            try {
                FixedJobs.statement(incomplete)
                fail("was stated")
            } catch (_: IllegalArgumentException) {
            }
        }
    }

    @Test
    fun readsJobsAndLeavesTheSignedOffInTheItem() {
        val fake = FakeFlow(body(), "")
        val flow = client(fake)
        val jobs = FixedJobs()
        flow.readJobs(jobs)
        val state = jobs.toJson()
        assertTrue(state.getBoolean("loaded"))
        assertTrue(state.isNull("failed"))
        val item = state.getJSONArray("items").getJSONObject(0)
        assertEquals("wi_7", item.getString("item"))
        assertEquals(setOf("machine_id", "fixed_job_state"), item.getJSONObject("fields").keys().asSequence().toSet())
        assertFalse(state.toString().contains("HARMLESS"))

        // Unchanged: only the list is read again.
        fake.asked.clear()
        flow.readJobs(jobs)
        assertEquals(listOf("/v1/items"), fake.asked)

        val statement = FixedJobs.statement(job)
        flow.switchOff(job.item, SignedDecision("kid", statement, byteArrayOf(1, 2)))
        val (path, sent) = fake.patched!!
        assertEquals("/v1/items/wi_7", path)
        val fields = sent.getJSONObject("fields_patch")
        assertEquals(setOf("fixed_job_off"), fields.keys().asSequence().toSet())
        val signature = JSONObject(fields.getString("fixed_job_off"))
        assertEquals("kid", signature.getString("key_id"))
        assertEquals("ecdsa-p256-sha256", signature.getString("algorithm"))
        assertEquals("AQI=", signature.getString("signature"))
        assertEquals(String(statement), String(Base64.getDecoder().decode(signature.getString("statement"))))
    }

    @Test
    fun anOffIsSentOnceAndSaysWhyItWasNot() {
        val jobs = FixedJobs()
        assertTrue(jobs.start("wi_7"))
        assertFalse(jobs.start("wi_7"))
        assertEquals("wi_7", jobs.toJson().getJSONArray("sending").getString(0))
        jobs.end("wi_7", FixedJobs.explain(FlowStatus(403)))
        val state = jobs.toJson()
        assertEquals(0, state.getJSONArray("sending").length())
        assertTrue(state.getJSONObject("not_sent").getString("wi_7").contains("may not"))
        assertTrue(jobs.start("wi_7"))
        assertFalse(jobs.toJson().getJSONObject("not_sent").has("wi_7"))
        jobs.notFound("Workflows can't be reached.")
        assertFalse(jobs.toJson().getBoolean("loaded"))
        assertEquals("jobs", SudoView.Jobs.toJson().getString("kind"))
    }

    // ---- The window ------------------------------------------------------

    @Test
    fun theWindowLoadsOnlyItsOwnFiles() {
        val host = SudoPage.HOST
        assertEquals("sudo-approval.html", SudoPage.assetPath("https", host, "/sudo-approval.html"))
        assertEquals("assets/a-B_1.js", SudoPage.assetPath("https", host, "/assets/a-B_1.js"))
        for (path in listOf("/../secret", "/assets/../x", "/assets/a/b.js", "/", "", "/.x", "//x", null)) {
            assertNull(path, SudoPage.assetPath("https", host, path))
        }
        assertNull(SudoPage.assetPath("http", host, "/sudo-approval.html"))
        assertNull(SudoPage.assetPath("https", "$host:444", "/sudo-approval.html"))
        assertNull(SudoPage.assetPath("https", "evil.example", "/sudo-approval.html"))
        assertEquals("text/javascript", SudoPage.mimeType("assets/a.b.js"))
    }

    @Test
    fun theWindowsPolicyAllowsOnlyItsOwnScriptsAndWorkers() {
        val policy = SudoPage.POLICY.split("; ")
        for (rule in listOf("default-src 'none'", "script-src 'self'", "worker-src 'self'")) assertTrue(rule, rule in policy)
        for (source in listOf("blob:", "https:", "unsafe-eval")) assertFalse(source, SudoPage.POLICY.contains(source))
    }

    @Test
    fun theStreamAsksForDismissalsWithoutDelay() {
        val url = NotificationProtocol.buildStreamUrl("wss://f/v1/notifications/subscribe", null, delaySec = null, dismiss = true)
        assertTrue(url.contains("dismiss=true"))
        assertFalse(url.contains("delay="))
        assertFalse(NotificationProtocol.buildStreamUrl("wss://f/x", null).contains("dismiss"))
    }

    @Test
    fun aRequestStaysWithTheFortItCameFrom() {
        val bytes = body()
        val fake = FakeFlow(bytes, RemoteApproval.sha256Hex(bytes))
        fun of(fort: String) = FlowApprovals(OkHttpClient.Builder().addInterceptor(fake).build(), "https://flow.example/", "tok", fort) {
            Base64.getEncoder().encodeToString(it)
        }
        val requests = SudoRequests()
        val home = of("default").waiting(requests).requests.single()
        assertEquals("default", home.fort)
        requests.sync(listOf(home), emptyList())
        assertEquals("default", requests.answer(home.key, 0, approve = false)!!.fort)
        // The same item at another fort is another request, and read again.
        val team = of("team").waiting(requests).requests.single()
        assertEquals("team", team.fort)
        assertEquals(listOf(team), requests.sync(listOf(team), emptyList()).added)
        assertEquals("team", requests.get(team.key)!!.fort)
    }
}
