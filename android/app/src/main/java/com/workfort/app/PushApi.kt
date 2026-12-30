// SPDX-License-Identifier: Apache-2.0
package com.workfort.app

import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONException
import org.json.JSONObject
import java.io.IOException
import java.util.GregorianCalendar
import java.util.TimeZone
import java.util.concurrent.TimeUnit

/** An answer without success. It says nothing of the request or the body, which hold secrets. */
class PushRefused(val status: Int, val retryAfterMs: Long? = null) : IOException("HTTP $status")

private val JSON = "application/json".toMediaType()
private const val MAX_ANSWER = 4L shl 20

/** For the relay and the forts. A redirect would take a credential to an address nobody chose. */
fun pushHttpClient(): OkHttpClient = OkHttpClient.Builder()
    .connectTimeout(6, TimeUnit.SECONDS)
    .callTimeout(9, TimeUnit.SECONDS)
    .followRedirects(false)
    .followSslRedirects(false)
    .build()

private fun OkHttpClient.ask(request: Request): JSONObject = newCall(request).execute().use { r ->
    if (!r.isSuccessful) throw PushRefused(r.code, r.header("Retry-After")?.trim()?.toLongOrNull()?.let { it.coerceIn(0, 86_400) * 1000 })
    val source = r.body?.source() ?: return JSONObject()
    if (source.request(MAX_ANSWER + 1)) throw IOException("the answer is too large")
    val text = source.readUtf8()
    try {
        if (text.isBlank()) JSONObject() else JSONObject(text)
    } catch (_: JSONException) {
        throw IOException("unreadable answer") // the exception's text quotes it
    }
}

private fun body(json: JSONObject): RequestBody = json.toString().toRequestBody(JSON)

private fun JSONObject.need(name: String): String =
    NotificationProtocol.optStringOrNull(this, name) ?: throw IOException("the answer has no $name")

private val INSTANT = Regex("""(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d):(\d\d)(?:\.\d+)?Z""")

/** A ProtoJSON timestamp in milliseconds. `java.time` needs a newer Android. */
internal fun parseInstant(text: String): Long {
    val parts = INSTANT.matchEntire(text)?.groupValues?.drop(1)?.map { it.toInt() } ?: throw IOException("unreadable time")
    return GregorianCalendar(TimeZone.getTimeZone("UTC")).apply {
        clear()
        set(parts[0], parts[1] - 1, parts[2], parts[3], parts[4], parts[5])
    }.timeInMillis
}

/**
 * `workfort.pushrelay.v1`, the device's half. Only this class sees the provider token and the
 * device credential, and it only talks to [origin].
 */
class PushRelayClient internal constructor(private val http: OkHttpClient, private val origin: HttpUrl) {
    constructor(http: OkHttpClient) : this(http, ORIGIN.toHttpUrl())

    class Pending(val handle: String, val expiresAt: Long)

    class Device(val credential: String, val id: String, val generation: Long)

    /** [expires] is [expiresAt] as the relay wrote it. */
    class Grant(val id: String, val generation: Long, val wakeToken: String, val expires: String, val expiresAt: Long)

    private fun post(path: String, json: JSONObject, credential: String? = null): JSONObject {
        val request = Request.Builder().url(origin.newBuilder().encodedPath(path).build()).post(body(json))
        if (credential != null) request.header("Authorization", "Bearer $credential")
        return http.ask(request.build())
    }

    private fun pending(answer: JSONObject) = Pending(answer.need("pending_handle"), parseInstant(answer.need("expires_at")))

    private fun proof(handle: String, challenge: String) = JSONObject().put("pending_handle", handle).put("challenge", challenge)

    fun beginEnrollment(providerToken: String): Pending =
        pending(post("/v1/enrollments", JSONObject().put("provider", "PUSH_PROVIDER_FCM").put("provider_token", providerToken)))

    fun completeEnrollment(handle: String, challenge: String): Device {
        val answer = post("/v1/enrollments/complete", proof(handle, challenge))
        return Device(answer.need("device_credential"), answer.need("device_id"), NotificationProtocol.parseId(answer, "provider_generation"))
    }

    fun beginRotation(credential: String, providerToken: String): Pending =
        pending(post("/v1/token-rotations", JSONObject().put("provider_token", providerToken), credential))

    /** Returns the new provider generation. */
    fun completeRotation(credential: String, handle: String, challenge: String): Long =
        NotificationProtocol.parseId(post("/v1/token-rotations/complete", proof(handle, challenge), credential), "provider_generation")

    fun createRegistration(credential: String, sender: PushSender, ttlSeconds: Long): Grant {
        val key = JSONObject().put("kty", "OKP").put("crv", "Ed25519").put("x", sender.publicX)
        val answer = post("/v1/registrations", JSONObject().put("sender_public_key_jwk", key).put("ttl_seconds", ttlSeconds), credential)
        val expires = answer.need("expires_at")
        return Grant(
            answer.need("registration_id"), NotificationProtocol.parseId(answer, "generation"), answer.need("wake_token"),
            expires, parseInstant(expires),
        )
    }

    fun revokeRegistration(credential: String, id: String) {
        post("/v1/registrations/revoke", JSONObject().put("registration_id", id), credential)
    }

    companion object {
        /** Fixed. Neither the user nor a fort can name another. */
        const val ORIGIN = "https://push.wfpn.net"
    }
}

/** The key with which a fort signs its wakes. */
class PushSender(val publicX: String, val keyId: String)

/** The `push_api.proto` of `workfort.sharkfin.v1` and `workfort.flow.v1`, with the user's session at one fort. */
class PushFortClient(private val http: OkHttpClient, private val relayOrigin: String = PushRelayClient.ORIGIN) {
    /** The two differ only in where they are. */
    private fun api(service: String) = if (service == FortNotificationStreams.SHARKFIN) "api/v1" else "v1"

    private fun request(server: String, token: String, path: String, query: HttpUrl.Builder.() -> Unit = {}): Request.Builder {
        val base = server.toHttpUrlOrNull() ?: throw IOException("the fort has no usable address")
        val url = base.newBuilder().addPathSegments(path).apply(query).build()
        return Request.Builder().url(url).header("Authorization", "Bearer $token")
    }

    /** `null` when the fort sends no wakes through our relay, or its key can't be used. */
    fun sender(server: String, token: String, service: String = FortNotificationStreams.SHARKFIN): PushSender? {
        val info = try {
            http.ask(request(server, token, "${api(service)}/push/sender-info").build())
        } catch (e: PushRefused) {
            if (e.status == 404) return null // an earlier version
            throw e
        }
        if (NotificationProtocol.optStringOrNull(info, "relay_origin")?.trimEnd('/') != relayOrigin) return null
        val key = info.optJSONObject("sender_public_key_jwk") ?: return null
        val x = key.optString("x")
        if (key.optString("kty") != "OKP" || key.optString("crv") != "Ed25519" || key.has("d") || !KEY.matches(x)) return null
        return PushSender(x, NotificationProtocol.optStringOrNull(info, "sender_key_id") ?: x)
    }

    fun register(server: String, token: String, grant: PushRelayClient.Grant, label: String, service: String = FortNotificationStreams.SHARKFIN) {
        val relay = JSONObject().put("registration_id", grant.id).put("generation", grant.generation)
            .put("wake_token", grant.wakeToken).put("expires_at", grant.expires).put("device_label", label)
        http.ask(request(server, token, "${api(service)}/me/push-registrations").post(body(JSONObject().put("relay", relay))).build())
    }

    /** Whether the fort still has the registration [id]: it drops one that the relay refused for good. */
    fun registered(server: String, token: String, id: String, service: String): Boolean {
        val list = http.ask(request(server, token, "${api(service)}/me/push-registrations").build()).optJSONArray("registrations")
            ?: return false // ProtoJSON leaves out an empty list
        return (0 until list.length()).any { list.optJSONObject(it)?.optString("registration_id") == id }
    }

    fun unregister(server: String, token: String, id: String, service: String = FortNotificationStreams.SHARKFIN) {
        http.ask(request(server, token, "${api(service)}/me/push-registrations") { addPathSegment(id) }.delete().build())
    }

    /** Without a cursor the fort only says where to start. */
    fun notifications(ticket: ReplayTicket, limit: Int): NotificationPage {
        val request = request(ticket.serverUrl, ticket.sessionToken, "${api(ticket.key.service)}/me/notifications") {
            addQueryParameter("surface", NotificationProtocol.DEFAULT_SURFACE)
            if (ticket.cursor >= 0) addQueryParameter("since", ticket.cursor.toString())
            addQueryParameter("limit", limit.toString())
            addQueryParameter("full_body", "true") // as the stream asks for
        }
        return NotificationPage.parse(http.ask(request.header("Cache-Control", "no-store").build()).toString())
    }

    private companion object {
        /** 32 bytes in base64url without padding. */
        val KEY = Regex("[A-Za-z0-9_-]{43}")
    }
}
