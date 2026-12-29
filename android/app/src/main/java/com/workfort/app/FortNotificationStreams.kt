package com.workfort.app

import org.json.JSONArray
import org.json.JSONObject

/** A discovered fort service that advertises a `notification_path` on `/ui/health`. */
data class NotificationServiceEndpoint(
    val name: String,
    val baseUrl: String,
    val notificationPath: String,
)

/** What [FortNotificationStreams.reconcile] wants the service to change. */
data class StreamReconcilePlan(
    /** Services whose stream must be closed (gone, or their URL changed). */
    val stop: Set<String>,
    /** Services (with their subscribe URL) that need a new stream. */
    val start: Map<String, String>,
)

/**
 * Pure-Kotlin rules of the non-Sharkfin notification streams, mirroring
 * `go/scope/internal/notify` (`service_subscribe_url`,
 * `other_notification_streams`, `reconcile_streams`) so JVM unit tests cover them.
 *
 * Sharkfin keeps its own stream (session token, `SecureSessionStore` cursor); every
 * other service that advertises a `notification_path` gets one stream authenticated
 * with the fort's OIDC access token and resuming from its own replay cursor.
 */
object FortNotificationStreams {
    const val SHARKFIN = "sharkfin"

    /** The key of the fort that the app has from the start. */
    const val DEFAULT_FORT = "default"

    private val OWN_FORT = Regex("^/?forts/[^/?#]+")
    private val SERVICE_NAME_RE = Regex("^[A-Za-z0-9_-]{1,64}$")

    /**
     * Parses the `services` array the shell hands over
     * (`[{"name","base_url","notification_path"}]`); malformed entries are dropped.
     */
    fun parseServices(raw: String?): List<NotificationServiceEndpoint> {
        if (raw.isNullOrBlank()) return emptyList()
        val array = try {
            JSONArray(raw)
        } catch (_: Exception) {
            return emptyList()
        }
        val out = mutableListOf<NotificationServiceEndpoint>()
        for (i in 0 until array.length()) {
            val obj = array.optJSONObject(i) ?: continue
            val name = NotificationProtocol.optStringOrNull(obj, "name")?.trim() ?: continue
            val base = NotificationProtocol.optStringOrNull(obj, "base_url")?.trim() ?: continue
            val path = NotificationProtocol.optStringOrNull(obj, "notification_path")?.trim() ?: continue
            if (!SERVICE_NAME_RE.matches(name)) continue
            out.add(NotificationServiceEndpoint(name, base, path))
        }
        return out
    }

    fun servicesToJson(services: List<NotificationServiceEndpoint>): String {
        val array = JSONArray()
        for (s in services) {
            array.put(
                JSONObject().apply {
                    put("name", s.name)
                    put("base_url", s.baseUrl)
                    put("notification_path", s.notificationPath)
                },
            )
        }
        return array.toString()
    }

    /**
     * WebSocket endpoint of a non-Sharkfin service: its `http(s)` base URL as `ws(s)`
     * plus the advertised absolute `notification_path`. `null` for any other scheme,
     * or a path that is relative or protocol-relative (`//host`).
     */
    fun serviceEndpointUrl(baseUrl: String, notificationPath: String): String? {
        val path = notificationPath.trim()
        if (!path.startsWith('/') || path.startsWith("//") || path.any { it.isWhitespace() }) return null
        val clean = baseUrl.trim().trimEnd('/')
        val wsBase = when {
            clean.startsWith("https://") -> "wss://" + clean.removePrefix("https://")
            clean.startsWith("http://") -> "ws://" + clean.removePrefix("http://")
            else -> return null
        }
        if (wsBase.substringAfter("://").isEmpty()) return null
        return wsBase + path
    }

    /**
     * Streams to keep open besides Sharkfin's, by service name, with their endpoint
     * URL. Sharkfin (by name, or served from the session's Sharkfin URL) is left out
     * because it already has its own session-token stream.
     */
    fun wantedStreams(
        services: List<NotificationServiceEndpoint>,
        sharkfinUrl: String?,
    ): Map<String, String> {
        val sharkfin = sharkfinUrl?.trim()?.trimEnd('/')
        val out = LinkedHashMap<String, String>()
        for (s in services) {
            if (s.name.equals(SHARKFIN, ignoreCase = true)) continue
            if (sharkfin != null && s.baseUrl.trim().trimEnd('/') == sharkfin) continue
            if (out.containsKey(s.name)) continue
            val url = serviceEndpointUrl(s.baseUrl, s.notificationPath) ?: continue
            out[s.name] = url
        }
        return out
    }

    /**
     * Compares the running streams (`service -> endpoint URL`) with the wanted ones:
     * a stream whose service is gone or whose URL changed is stopped, and every wanted
     * service without a matching stream is started. At most one stream per service.
     */
    fun reconcile(running: Map<String, String>, wanted: Map<String, String>): StreamReconcilePlan {
        val stop = running.filter { (name, url) -> wanted[name] != url }.keys
        val start = wanted.filter { (name, url) -> running[name] != url }
        return StreamReconcilePlan(stop = stop.toSet(), start = start)
    }

    /**
     * Route a notification tap opens. Sharkfin keeps its chat deep-link rules;
     * other services use the notification's own absolute `route`
     * (e.g. `/flow/work-items/wi_1`) and fall back to the service's root.
     */
    fun routeFor(service: String, msg: IncomingFrame.Message): String {
        if (service.equals(SHARKFIN, ignoreCase = true)) {
            return NotificationProtocol.buildDeepLinkRoute(msg)
        }
        val fallback = "/" + NotificationSoundRules.channelService(service)
        val raw = msg.route?.trim()?.takeIf { it.isNotEmpty() } ?: return fallback
        if (raw.any { it.isWhitespace() || it.isISOControl() } || raw.contains('\\')) return fallback
        if (raw.contains("://") || raw.startsWith("//")) return fallback
        return if (raw.startsWith('/')) raw else "/$raw"
    }

    /**
     * [route] as one of [fort], for a link into the shell. A service knows its fort by a name
     * of its own, or by none, so what the route says about it never counts.
     */
    fun inFort(fort: String, route: String): String {
        val rest = route.replace(OWN_FORT, "")
        return "/forts/$fort" + if (rest.isEmpty() || rest[0] in "/?#") rest else "/$rest"
    }

    /** Names a service of one fort, so that equal services of two forts are never mixed up. */
    fun source(fort: String, service: String) = "$fort\n$service"

    /**
     * Android notification id of a delivery. Sharkfin keeps its historic range
     * (`10_000 + id % 1_000_000`); other services get a disjoint range keyed by
     * service name so equal message ids of two services never replace each other.
     * So does each [fort] but [DEFAULT_FORT], the only one that earlier versions had.
     * `null` when the frame has no id (the caller then picks a fresh one).
     */
    fun notificationId(service: String, messageId: Long, fort: String = DEFAULT_FORT): Int? {
        if (messageId <= 0L) return null
        if (fort != DEFAULT_FORT) {
            val mixed = source(fort, service.lowercase()).hashCode().toLong() * 1_000_003L + messageId
            return Math.floorMod(mixed, 1_000_000_000L).toInt() + 3_000_000
        }
        if (service.equals(SHARKFIN, ignoreCase = true)) {
            return (messageId % 1_000_000L).toInt() + 10_000
        }
        val mixed = service.lowercase().hashCode().toLong() * 1_000_003L + messageId
        return Math.floorMod(mixed, 1_000_000L).toInt() + 2_000_000
    }
}
