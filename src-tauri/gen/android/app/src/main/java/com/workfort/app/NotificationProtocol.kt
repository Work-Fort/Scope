package com.workfort.app

import org.json.JSONObject
import java.net.URLEncoder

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
    ) : IncomingFrame()
    data class Dismiss(
        val channel: String,
        val upToId: Long,
    ) : IncomingFrame()
    data object Ignored : IncomingFrame()
}

/**
 * Pure-Kotlin Sharkfin notification WebSocket URL, frame parser, and backoff helper.
 */
object NotificationProtocol {
    const val DEFAULT_PING_INTERVAL_SEC = 60
    const val DEFAULT_PONG_TIMEOUT_SEC = 150
    const val DEFAULT_DELAY_SEC = 45

    fun buildSubscribeUrl(
        serverUrl: String,
        since: Long?,
        pingIntervalSec: Int = DEFAULT_PING_INTERVAL_SEC,
        pongTimeoutSec: Int = DEFAULT_PONG_TIMEOUT_SEC,
        delaySec: Int? = DEFAULT_DELAY_SEC,
    ): String {
        val clean = serverUrl.trim().trimEnd('/')
        val wsBase = when {
            clean.startsWith("https://") -> "wss://" + clean.removePrefix("https://")
            clean.startsWith("http://") -> "ws://" + clean.removePrefix("http://")
            clean.startsWith("wss://") || clean.startsWith("ws://") -> clean
            else -> "wss://$clean"
        }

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
        return "$wsBase/notifications/subscribe?${params.joinToString("&")}"
    }

    fun isUrgent(frame: IncomingFrame.Message): Boolean {
        return when (frame.urgency.trim().lowercase()) {
            "active", "high", "urgent", "critical" -> true
            else -> false
        }
    }

    fun parseIncomingFrame(rawText: String): IncomingFrame {
        return try {
            val obj = JSONObject(rawText)
            when (obj.optString("type", "")) {
                "ping" -> return IncomingFrame.Ping
                "pong" -> return IncomingFrame.Pong
                "dismiss" -> {
                    val channel = obj.optString("channel", "").trim()
                    val upToId = obj.optLong("up_to_id", 0L)
                    return if (channel.isNotEmpty() && upToId > 0L) {
                        IncomingFrame.Dismiss(channel = channel, upToId = upToId)
                    } else {
                        IncomingFrame.Ignored
                    }
                }
            }
            val title = obj.optString("title", "")
            if (title.isEmpty()) {
                return IncomingFrame.Ignored
            }
            val body = obj.optString("body", "").ifEmpty { null }
            val route = obj.optString("route", "").ifEmpty { null }
            val channel = obj.optString("channel", "").ifEmpty { null }
            val channelType = obj.optString("channel_type", "").ifEmpty { null }
            val from = obj.optString("from", "").ifEmpty { null }
            val fromType = obj.optString("from_type", "").ifEmpty { null }
            val sentAt = obj.optString("sent_at", "").ifEmpty { null }
            val urgency = obj.optString("urgency", "passive").ifEmpty { "passive" }
            val id = obj.optLong("id", 0L)

            IncomingFrame.Message(
                id = id,
                channel = channel,
                channelType = channelType,
                from = from,
                fromType = fromType,
                title = title,
                body = body,
                urgency = urgency,
                route = route,
                sentAt = sentAt,
            )
        } catch (_: Exception) {
            IncomingFrame.Ignored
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

        if (normalized.startsWith("/chat/")) {
            val pathPart = normalized.substringBefore('?')
            val slug = pathPart.removePrefix("/chat/").trim('/')
            val query = normalized.substringAfter('?', "").ifEmpty { null }
            val resolvedChannel = slug.ifEmpty { channel }
            return buildChatDeepLink(channel = resolvedChannel, existingQuery = query, messageId = msg.id)
        }

        return normalized
    }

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
        if (channel != null && !queryStr.contains("channel=")) {
            params.add("channel=${urlEncode(channel)}")
        }
        if (messageId > 0L && !queryStr.contains("message_id=")) {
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
