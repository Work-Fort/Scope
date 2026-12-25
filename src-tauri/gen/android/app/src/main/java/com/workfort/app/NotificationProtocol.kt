package com.workfort.app

import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject
import java.net.URLEncoder

/** How urgent a notification is, from `workfort.common.v1.Notification.urgency`. */
enum class NotificationTier(val wireName: String) {
    CRITICAL("critical"),
    ACTIVE("active"),
    PASSIVE("passive"),
}

sealed class IncomingFrame {
    data object Ping : IncomingFrame()
    data object Pong : IncomingFrame()
    data class Message(
        val id: Long,
        val channel: String?,
        val channelType: String?,
        val from: String?,
        val fromType: String?,
        val title: String,
        val body: String?,
        val urgency: String,
        val route: String?,
        val sentAt: String?,
        /** Immutable channel UUID (`workfort.common.v1.Notification.channel_uuid`). */
        val channelUuid: String? = null,
        /** Per-channel sequence, from top-level `seq` (legacy) or `metadata.seq` (common.v1). */
        val seq: Long = 0L,
        /** Attachment count, from top-level `attachments` (legacy) or `metadata.attachments` (common.v1). */
        val attachmentCount: Int = 0,
        /** Valid explicit sound key (`workfort.common.v1.Notification.sound`), else `null`. */
        val sound: String? = null,
    ) : IncomingFrame()
    data class Dismiss(
        val channel: String,
        val upToId: Long,
        val channelUuid: String? = null,
    ) : IncomingFrame()
    /** A known or future frame type that is not a notification, such as `badge`. */
    data object Ignored : IncomingFrame()
    /** A frame that could not be read. [reason] is a fixed text, never frame content, so it can be logged. */
    data class Malformed(val reason: String) : IncomingFrame()
}

/**
 * Pure-Kotlin Sharkfin notification WebSocket URL, frame parser, and backoff helper.
 *
 * Frames come in two shapes, both accepted:
 * - legacy: numeric `id`/`up_to_id`, top-level `seq`/`attachments`;
 * - `workfort.common.v1.Notification` / `NotificationDismissed` (ProtoJSON): 64-bit
 *   `id`/`up_to_id` as JSON strings, `channel_uuid`, and `seq`/`attachments` inside
 *   the `metadata` object.
 */
object NotificationProtocol {
    const val DEFAULT_PING_INTERVAL_SEC = 60
    const val DEFAULT_PONG_TIMEOUT_SEC = 150
    const val DEFAULT_DELAY_SEC = 45

    /**
     * Generic client surface hint sent on `/notifications/subscribe` so services can apply
     * mobile-specific server-side filtering (desktop/server subscribers omit it).
     */
    const val DEFAULT_SURFACE = "mobile"

    fun buildSubscribeUrl(
        serverUrl: String,
        since: Long?,
        pingIntervalSec: Int = DEFAULT_PING_INTERVAL_SEC,
        pongTimeoutSec: Int = DEFAULT_PONG_TIMEOUT_SEC,
        delaySec: Int? = DEFAULT_DELAY_SEC,
        surface: String? = DEFAULT_SURFACE,
    ): String {
        val clean = serverUrl.trim().trimEnd('/')
        val wsBase = when {
            clean.startsWith("https://") -> "wss://" + clean.removePrefix("https://")
            clean.startsWith("http://") -> "ws://" + clean.removePrefix("http://")
            clean.startsWith("wss://") || clean.startsWith("ws://") -> clean
            else -> "wss://$clean"
        }
        return buildStreamUrl(
            endpointUrl = "$wsBase/notifications/subscribe",
            since = since,
            pingIntervalSec = pingIntervalSec,
            pongTimeoutSec = pongTimeoutSec,
            delaySec = delaySec,
            surface = surface,
        )
    }

    /**
     * Adds the subscribe query (keepalive, `full_body`, `delay`, replay `since`,
     * `surface`) to a notification WebSocket endpoint, e.g. a non-Sharkfin service's
     * advertised `notification_path` ([FortNotificationStreams.serviceEndpointUrl]).
     * [dismiss] asks Flow to also say when a notification has become pointless.
     */
    fun buildStreamUrl(
        endpointUrl: String,
        since: Long?,
        pingIntervalSec: Int = DEFAULT_PING_INTERVAL_SEC,
        pongTimeoutSec: Int = DEFAULT_PONG_TIMEOUT_SEC,
        delaySec: Int? = DEFAULT_DELAY_SEC,
        surface: String? = DEFAULT_SURFACE,
        dismiss: Boolean = false,
    ): String {
        val params = mutableListOf(
            "ping_interval=${pingIntervalSec}s",
            "pong_timeout=${pongTimeoutSec}s",
            "full_body=true",
        )
        if (delaySec != null && delaySec > 0) {
            params.add("delay=${delaySec}s")
        }
        if (since != null && since > 0L) {
            params.add("since=$since")
        }
        val cleanSurface = surface?.trim()
        if (!cleanSurface.isNullOrEmpty()) {
            params.add("surface=${URLEncoder.encode(cleanSurface, "UTF-8")}")
        }
        if (dismiss) params.add("dismiss=true")
        val sep = if (endpointUrl.contains('?')) "&" else "?"
        return "$endpointUrl$sep${params.joinToString("&")}"
    }

    /** The contract's rule for a value this version does not know: treat it as `active`. */
    fun tier(frame: IncomingFrame.Message): NotificationTier =
        when (frame.urgency.trim().lowercase()) {
            "critical" -> NotificationTier.CRITICAL
            "", "passive", "low" -> NotificationTier.PASSIVE
            else -> NotificationTier.ACTIVE
        }

    fun isUrgent(frame: IncomingFrame.Message): Boolean = tier(frame) != NotificationTier.PASSIVE

    fun parseIncomingFrame(rawText: String): IncomingFrame {
        return try {
            val obj = try {
                JSONObject(rawText)
            } catch (_: JSONException) {
                // The exception message quotes the frame, so it must not reach the log.
                return IncomingFrame.Malformed("not a JSON object")
            }
            val type = optStringOrNull(obj, "type")
            when (type) {
                "ping" -> return IncomingFrame.Ping
                "pong" -> return IncomingFrame.Pong
                "dismiss" -> {
                    val channel = optStringOrNull(obj, "channel")?.trim().orEmpty()
                    val upToId = parseId(obj, "up_to_id")
                    return when {
                        channel.isEmpty() -> IncomingFrame.Malformed("dismiss frame without channel")
                        upToId <= 0L -> IncomingFrame.Malformed("dismiss frame without a valid up_to_id")
                        else -> IncomingFrame.Dismiss(
                            channel = channel,
                            upToId = upToId,
                            channelUuid = optStringOrNull(obj, "channel_uuid"),
                        )
                    }
                }
                "badge" -> return IncomingFrame.Ignored
            }
            // ProtoJSON omits an empty title. Notifications carry no `type`, so an untitled
            // frame of an unknown type is some other frame, not a notification.
            val title = optStringOrNull(obj, "title")
                ?: if (type != null) {
                    return IncomingFrame.Ignored
                } else {
                    optStringOrNull(obj, "channel")?.let { "#$it" }
                        ?: optStringOrNull(obj, "from")
                        ?: return IncomingFrame.Malformed("notification without title, channel or from")
                }
            val metadata = if (obj.isNull("metadata")) null else obj.optJSONObject("metadata")

            IncomingFrame.Message(
                id = parseId(obj, "id"),
                channel = optStringOrNull(obj, "channel"),
                channelType = optStringOrNull(obj, "channel_type"),
                from = optStringOrNull(obj, "from"),
                fromType = optStringOrNull(obj, "from_type"),
                title = title,
                body = optStringOrNull(obj, "body"),
                urgency = optStringOrNull(obj, "urgency") ?: "passive",
                route = optStringOrNull(obj, "route"),
                sentAt = optStringOrNull(obj, "sent_at"),
                channelUuid = optStringOrNull(obj, "channel_uuid"),
                seq = parseId(obj, "seq").takeIf { it > 0L }
                    ?: metadata?.let { parseId(it, "seq") }
                    ?: 0L,
                attachmentCount = attachmentCount(obj)
                    ?: metadata?.let { attachmentCount(it) }
                    ?: 0,
                sound = optStringOrNull(obj, "sound")?.trim()?.takeIf { NotificationSoundRules.isValidKey(it) },
            )
        } catch (e: Exception) {
            IncomingFrame.Malformed(e.javaClass.simpleName)
        }
    }

    /**
     * Optional string field: missing, explicit JSON `null` and `""` all map to `null`.
     * AOSP `org.json` returns `"null"` from `optString` for a JSON `null`, so check it first.
     */
    internal fun optStringOrNull(obj: JSONObject, key: String): String? =
        if (obj.isNull(key)) null else obj.optString(key, "").ifEmpty { null }

    /**
     * A 64-bit ID sent either as a JSON integer (legacy) or a numeric JSON string
     * (ProtoJSON int64/uint64). Missing, `null`, fractional or invalid values give `0L`.
     * Avoids `JSONObject.optLong`, which coerces through `Double` and behaves differently
     * on AOSP vs the JVM reference implementation.
     */
    internal fun parseId(obj: JSONObject, key: String): Long {
        if (obj.isNull(key)) return 0L
        return when (val v = obj.opt(key)) {
            is Long -> v
            is Int -> v.toLong()
            is Short -> v.toLong()
            is Byte -> v.toLong()
            is String -> v.trim().toLongOrNull() ?: 0L
            is Number -> {
                // ProtoJSON Struct values are doubles; accept only exact integers.
                val d = v.toDouble()
                if (d.isFinite() && d == Math.floor(d) && kotlin.math.abs(d) < 9.007199254740992E15) {
                    d.toLong()
                } else {
                    v.toString().trim().toLongOrNull() ?: 0L
                }
            }
            else -> 0L
        }
    }

    /** `attachments` as an array (its length) or a count; `null` when absent. */
    private fun attachmentCount(obj: JSONObject): Int? {
        if (obj.isNull("attachments")) return null
        return when (val v = obj.opt("attachments")) {
            is JSONArray -> v.length()
            is Number, is String -> parseId(obj, "attachments").coerceIn(0L, Int.MAX_VALUE.toLong()).toInt()
            else -> null
        }
    }

    fun buildDeepLinkRoute(msg: IncomingFrame.Message): String {
        val raw = msg.route?.trim()?.takeIf { it.isNotEmpty() }
        val normalized = if (raw != null && !raw.startsWith('/')) "/$raw" else raw
        val channel = msg.channel?.trim()?.takeIf { it.isNotEmpty() }

        if (normalized == null) {
            return if (channel != null) {
                buildChatDeepLink(channel = channel, existingQuery = null, messageId = msg.id)
            } else {
                "/chat"
            }
        }

        if (normalized == "/chat" || normalized.startsWith("/chat?")) {
            val query = normalized.substringAfter('?', "")
            return buildChatDeepLink(channel = channel, existingQuery = query.ifEmpty { null }, messageId = msg.id)
        }

        // Sharkfin permalinks: `/c/<channel>[/<seq>]`, also under `/chat`.
        PERMALINK_PATH.matchEntire(normalized.substringBefore('?'))?.let { link ->
            val (linkChannel, seq) = link.destructured
            val query = normalized.substringAfter('?', "")
            val params = buildList {
                if (query.isNotEmpty()) add(query)
                if (!hasParam(query, "channel")) add("channel=$linkChannel")
                if (seq.isNotEmpty() && !hasParam(query, "seq")) add("seq=$seq")
            }
            return buildChatDeepLink(channel = null, existingQuery = params.joinToString("&"), messageId = msg.id)
        }

        if (normalized.startsWith("/chat/")) {
            val pathPart = normalized.substringBefore('?')
            val slug = pathPart.removePrefix("/chat/").trim('/')
            val query = normalized.substringAfter('?', "").ifEmpty { null }
            val resolvedChannel = slug.ifEmpty { channel }
            return buildChatDeepLink(channel = resolvedChannel, existingQuery = query, messageId = msg.id)
        }

        return normalized
    }

    /** Channel and seq segments stay percent-encoded, so they can go into a query as is. */
    private val PERMALINK_PATH = Regex("^(?:/chat)?/c/([^/?#]+)(?:/([^/?#]+))?/?$")

    private fun hasParam(query: String, name: String): Boolean =
        query.split('&').any { it.substringBefore('=') == name }

    private fun buildChatDeepLink(
        channel: String?,
        existingQuery: String?,
        messageId: Long,
    ): String {
        val params = mutableListOf<String>()
        if (!existingQuery.isNullOrBlank()) {
            params.add(existingQuery)
        }
        val queryStr = existingQuery ?: ""
        if (channel != null && !hasParam(queryStr, "channel")) {
            params.add("channel=${urlEncode(channel)}")
        }
        // A `seq` (or an explicit message id) already addresses the message.
        val addressed = listOf("seq", "message_id", "messageId").any { hasParam(queryStr, it) }
        if (messageId > 0L && !addressed) {
            params.add("message_id=$messageId")
        }
        return if (params.isEmpty()) "/chat" else "/chat?${params.joinToString("&")}"
    }

    private fun urlEncode(value: String): String = URLEncoder.encode(value, "UTF-8")

    fun computeBackoffMs(attempt: Int, baseMs: Long = 2_000L, maxMs: Long = 60_000L): Long {
        val clampedAttempt = attempt.coerceIn(0, 10)
        val multiplier = 1L shl clampedAttempt
        val raw = baseMs * multiplier
        return minOf(raw, maxMs)
    }
}
