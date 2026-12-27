package com.workfort.app

import java.security.MessageDigest

/** Header facts of a validated v1 notification sound. */
data class WavInfo(val sampleRate: Int, val dataLength: Int, val durationMs: Long)

/**
 * Pure-Kotlin rules of per-application notification sounds (v1), mirroring
 * `web/shell/src/lib/notification-sounds.ts` so JVM unit tests cover them:
 * sound keys, the RIFF/WAVE header check (16-bit PCM mono, <= 256 KiB, <= 3 s),
 * the urgency fallback and the versioned channel ids.
 */
object NotificationSoundRules {
    const val MAX_SOUNDS = 8
    const val MAX_WAV_BYTES = 256 * 1024
    const val MAX_DURATION_MS = 3000L
    const val CHANNEL_PREFIX = "wf_snd."

    /**
     * Shared "Critical alerts" channel, for apps without a critical sound. Android keeps the sound a
     * channel was created with, so give it a new id whenever `res/raw/critical_alert.wav` changes.
     */
    const val FALLBACK_CRITICAL_CHANNEL = "workfort_critical_v2"

    /** The earlier id, which still plays the old sound; deleted when the channels are set up. */
    const val OBSOLETE_CRITICAL_CHANNEL = "workfort_critical"

    const val MODE_APP = "app"
    const val MODE_SYSTEM = "system"
    const val MODE_MUTED = "muted"

    private val KEY_RE = Regex("^[a-z0-9_-]{1,32}$")

    fun isValidKey(key: String?): Boolean = key != null && KEY_RE.matches(key)

    fun normalizeMode(mode: String?): String = when (mode) {
        MODE_SYSTEM, MODE_MUTED -> mode
        else -> MODE_APP
    }

    /** Sound key a channel tier plays: `critical` -> `urgent` -> `default`, starting at the tier's own. */
    fun tierKey(tier: NotificationTier, keys: Set<String>): String? = when (tier) {
        NotificationTier.CRITICAL -> listOf("critical", "urgent", "default")
        NotificationTier.ACTIVE -> listOf("urgent", "default")
        NotificationTier.PASSIVE -> listOf("default")
    }.firstOrNull { it in keys }

    /**
     * Sound key a notification plays: the explicit `sound` when the app has it, else the
     * tier's [tierKey]; `null` for the system sound.
     */
    fun soundKey(explicit: String?, tier: NotificationTier, keys: Set<String>): String? =
        explicit?.takeIf { it in keys } ?: tierKey(tier, keys)

    /** Service name as a channel-id / directory fragment (never contains `.`). */
    fun channelService(service: String): String =
        service.lowercase().map { c -> if (c in 'a'..'z' || c in '0'..'9' || c == '-' || c == '_') c else '-' }
            .joinToString("").take(40).ifEmpty { "-" }

    fun servicePrefix(service: String): String = "$CHANNEL_PREFIX${channelService(service)}."

    /** Channel id of one app tier (`wf_snd.<service>.<critical|active|passive>.<version>`), versioned by content hash or `muted`. */
    fun channelId(service: String, tier: NotificationTier, version: String): String =
        "${servicePrefix(service)}${tier.wireName}.${version.take(16)}"

    /** The tier of an app channel; `null` for any other channel. */
    fun channelTier(channelId: String): NotificationTier? {
        if (!channelId.startsWith(CHANNEL_PREFIX)) return null
        val name = channelId.split('.').getOrNull(2)
        return NotificationTier.entries.firstOrNull { it.wireName == name }
    }

    fun sha256Hex(bytes: ByteArray): String =
        MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }

    private fun u16(b: ByteArray, o: Int): Int = (b[o].toInt() and 0xff) or ((b[o + 1].toInt() and 0xff) shl 8)

    private fun u32(b: ByteArray, o: Int): Long =
        (u16(b, o).toLong()) or (u16(b, o + 2).toLong() shl 16)

    private fun fourcc(b: ByteArray, o: Int): String = String(b, o, 4, Charsets.US_ASCII)

    /** Validates a RIFF/WAVE file against the v1 audio contract; `null` when it does not conform. */
    fun validateWav(bytes: ByteArray): WavInfo? {
        val size = bytes.size
        if (size < 44 || size > MAX_WAV_BYTES) return null
        if (fourcc(bytes, 0) != "RIFF" || fourcc(bytes, 8) != "WAVE") return null
        val riffEnd = u32(bytes, 4) + 8
        if (riffEnd < 12 || riffEnd > size) return null

        var sampleRate = 0
        var byteRate = 0L
        var offset = 12L
        while (offset + 8 <= riffEnd) {
            val o = offset.toInt()
            val id = fourcc(bytes, o)
            val chunkSize = u32(bytes, o + 4)
            val body = offset + 8
            if (body + chunkSize > riffEnd) return null
            val b = body.toInt()
            when (id) {
                "fmt " -> {
                    if (sampleRate != 0 || chunkSize < 16) return null
                    val format = u16(bytes, b)
                    val channels = u16(bytes, b + 2)
                    val rate = u32(bytes, b + 4)
                    val bRate = u32(bytes, b + 8)
                    val blockAlign = u16(bytes, b + 12)
                    val bits = u16(bytes, b + 14)
                    if (format != 1 || channels != 1 || bits != 16 || blockAlign != 2) return null
                    if (rate < 8000 || rate > 96_000 || bRate != rate * 2) return null
                    sampleRate = rate.toInt()
                    byteRate = bRate
                }
                "data" -> {
                    if (sampleRate == 0 || chunkSize == 0L || chunkSize % 2 != 0L) return null
                    if (chunkSize * 1000 > MAX_DURATION_MS * byteRate) return null
                    return WavInfo(sampleRate, chunkSize.toInt(), chunkSize * 1000 / byteRate)
                }
            }
            offset = body + chunkSize + (chunkSize % 2)
        }
        return null
    }
}
