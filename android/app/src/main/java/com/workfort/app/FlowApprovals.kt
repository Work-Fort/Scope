package com.workfort.app

import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject
import org.json.JSONTokener
import java.io.IOException

/** Flow answered, but not with success. */
class FlowStatus(val status: Int) : IOException("Workflows answered $status")

/** The app shows another fort than the one that this is for. */
class OtherFort : IOException("another fort is open")

/** A signature over a decision, as Flow passes it on (`workfort.flow.v1.ApprovalSignature`). */
class SignedDecision(
    val keyId: String,
    val statement: ByteArray,
    val signature: ByteArray,
)

/**
 * The calls to Flow that reading and answering requests of other machines takes.
 * Blocks: call it off the main thread. [base64] is Android's, passed in for tests.
 */
class FlowApprovals(
    private val client: OkHttpClient,
    baseUrl: String,
    private val token: String,
    /** Whose Flow this is. */
    private val fort: String = "",
    private val base64: (ByteArray) -> String,
) {
    private val base = baseUrl.trim().trimEnd('/')

    /** What waits at a gate, and whether all of it could be read. */
    data class Waiting(
        val requests: List<RemoteRequest>,
        val broken: List<BrokenRequest>,
        val complete: Boolean,
    )

    /** Reads what the user may still answer, oldest first. [known] saves reading the same again. */
    @Throws(IOException::class)
    fun waiting(known: SudoRequests): Waiting {
        val requests = mutableListOf<RemoteRequest>()
        val broken = mutableListOf<BrokenRequest>()
        var complete = true
        for (row in rows().asReversed()) {
            val item = row.optString("id")
            val subject = row.optJSONObject("subject") ?: JSONObject()
            val updatedAt = row.optString("updated_at")
            val same = known.unchanged(item, subject.optString("digest"), updatedAt, fort)
            if (same != null) {
                requests += same
                continue
            }
            try {
                requests += load(item, subject, updatedAt)
            } catch (e: UnreadableRequest) {
                broken += BrokenRequest(item, e.message.orEmpty())
            } catch (e: FlowStatus) {
                // 404: gone since it was listed.
                if (e.status == 401) throw e
                if (e.status != 404) complete = false
            } catch (_: IOException) {
                complete = false
            }
        }
        return Waiting(requests, broken, complete)
    }

    private fun rows(
        filter: String = "action_kind=approval&subject_kind=${RemoteApproval.SUBJECT_KIND}&include=subject",
    ): List<JSONObject> {
        val rows = LinkedHashMap<String, JSONObject>()
        for (page in 0 until MAX_PAGES) {
            val query = "$filter&sort=created_desc&limit=$PAGE&offset=${page * PAGE}"
            val found = json { JSONObject(text(get("/v1/items?$query"))).optJSONArray("items") } ?: JSONArray()
            for (i in 0 until found.length()) {
                val row = json { found.getJSONObject(i) }
                rows.getOrPut(row.optString("id")) { row }
            }
            if (found.length() < PAGE) break
        }
        return rows.values.toList()
    }

    private fun load(item: String, subject: JSONObject, updatedAt: String): RemoteRequest {
        val hash = subject.optString("ref")
        if (subject.optString("kind") != RemoteApproval.SUBJECT_KIND || !RemoteApproval.isHash(hash) || !ID.matches(item)) {
            throw UnreadableRequest("its gate doesn't name a request")
        }
        // The name only says which one to try; the hash decides.
        val file = attachments(item).firstOrNull { it.optString("filename") == "$hash.json" }
            ?: throw UnreadableRequest("the request isn't attached")
        val url = file.optString("url")
        // Signed: it needs no token, and gets none.
        if (!url.startsWith("/media/")) throw IOException("Workflows gave no address for the request")
        val bytes = get(url, signedIn = false)
        val request = RemoteApproval.read(bytes, hash)
        val fields = json { JSONObject(text(get("/v1/items/$item"))) }
        return RemoteRequest(item, subject.optString("digest"), updatedAt, hash, request, RemoteApproval.refusal(fields), fort)
    }

    /** A bare array, or in its wrapper. */
    private fun attachments(item: String): List<JSONObject> = json {
        val list = when (val value = JSONTokener(text(get("/v1/items/$item/attachments"))).nextValue()) {
            is JSONArray -> value
            is JSONObject -> value.optJSONArray("attachments") ?: JSONArray()
            else -> JSONArray()
        }
        (0 until list.length()).map { list.getJSONObject(it) }
    }

    /** Reads the fixed jobs of all machines into [jobs]. */
    @Throws(IOException::class)
    fun readJobs(jobs: FixedJobs) {
        val found = mutableListOf<FixedJobItem>()
        var complete = true
        for (row in rows("step_id=${FixedJobs.STEP}&state=open")) {
            val item = row.optString("id")
            if (!ID.matches(item)) continue
            val updatedAt = row.optString("updated_at")
            val same = jobs.unchanged(item, updatedAt)
            if (same != null) {
                found += same
                continue
            }
            try {
                val fields = json { JSONObject(text(get("/v1/items/$item"))) }.optJSONObject("fields") ?: JSONObject()
                val texts = FixedJobs.FIELDS.mapNotNull { name -> (fields.opt(name) as? String)?.let { name to it } }
                found += FixedJobItem(item, updatedAt, texts.toMap())
            } catch (e: FlowStatus) {
                // 404: gone since it was listed.
                if (e.status == 401) throw e
                if (e.status != 404) complete = false
            } catch (_: IOException) {
                complete = false
            } catch (_: UnreadableRequest) {
                complete = false
            }
        }
        jobs.found(found, complete)
    }

    /** Leaves a signed [FixedJobs.statement] in the job's item, for its machine. */
    @Throws(IOException::class)
    fun switchOff(item: String, signed: SignedDecision) {
        if (!ID.matches(item)) throw FlowStatus(404)
        val fields = JSONObject().put(FixedJobs.OFF_FIELD, signature(signed).toString())
        val body = JSONObject().put("fields_patch", fields).toString().toRequestBody(JSON)
        send(request("/v1/items/$item", signedIn = true).patch(body).build())
    }

    private fun signature(signed: SignedDecision): JSONObject =
        JSONObject()
            .put("key_id", signed.keyId)
            .put("algorithm", RemoteApproval.ALGORITHM)
            .put("statement", base64(signed.statement))
            .put("signature", base64(signed.signature))

    /** Passes a signed decision on. */
    @Throws(IOException::class)
    fun decide(remote: RemoteRequest, approve: Boolean, signed: SignedDecision) {
        val body = JSONObject().put("signature", signature(signed))
        if (approve) body.put("subject_digest", remote.digest)
        val path = "/v1/items/${remote.item}/${if (approve) "approve" else "reject"}"
        send(request(path, signedIn = true).post(body.toString().toRequestBody(JSON)).build())
    }

    private fun request(path: String, signedIn: Boolean): Request.Builder {
        val builder = try {
            Request.Builder().url(base + path)
        } catch (_: IllegalArgumentException) {
            throw IOException("Workflows has no usable address")
        }
        return if (signedIn) builder.header("Authorization", "Bearer $token") else builder
    }

    private fun get(path: String, signedIn: Boolean = true): ByteArray = send(request(path, signedIn).build())

    private fun send(request: Request): ByteArray =
        client.newCall(request).execute().use { response ->
            if (!response.isSuccessful) throw FlowStatus(response.code)
            val source = response.body?.source() ?: return ByteArray(0)
            // One byte more than allowed tells a larger answer from one that just fits.
            if (source.request(MAX_ANSWER + 1)) throw UnreadableRequest("the request is too large")
            source.readByteArray()
        }

    private fun text(bytes: ByteArray) = String(bytes, Charsets.UTF_8)

    private fun <T> json(read: () -> T): T = try {
        read()
    } catch (_: JSONException) {
        // The exception quotes the answer, so it must not reach the log.
        throw IOException("unreadable answer of Workflows")
    }

    companion object {
        private const val PAGE = 200
        private const val MAX_PAGES = 5
        /** As on the desktop, where a request must fit a message to the root service. */
        private const val MAX_ANSWER = (12L * 1024 * 1024 - 1024) / 4 * 3
        private val ID = Regex("^[A-Za-z0-9_-]+$")
        private val JSON = "application/json".toMediaType()

        /** What to tell the user about an answer that didn't get through. */
        fun explain(e: Exception): String = when ((e as? FlowStatus)?.status) {
            null -> "Workflows can't be reached. If the request stays in the list, answer it again."
            401 -> "Your sign-in has run out. Open WorkFort, then answer again."
            403 -> "You may not answer this request in Workflows."
            404, 409, 422 -> "Workflows didn't take the answer: the request has changed or isn't open any more."
            else -> "Workflows didn't take the answer (error ${e.status})."
        }
    }
}
