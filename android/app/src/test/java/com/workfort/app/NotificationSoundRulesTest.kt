package com.workfort.app

import com.workfort.app.NotificationTier.ACTIVE
import com.workfort.app.NotificationTier.CRITICAL
import com.workfort.app.NotificationTier.PASSIVE
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.nio.ByteBuffer
import java.nio.ByteOrder

class NotificationSoundRulesTest {
    private fun wav(
        sampleRate: Int = 8000,
        channels: Int = 1,
        bits: Int = 16,
        format: Int = 1,
        dataBytes: Int = 1600,
        extraChunk: Boolean = false,
    ): ByteArray {
        val blockAlign = channels * bits / 8
        val extra = if (extraChunk) 8 + 3 + 1 else 0
        val total = 44 + extra + dataBytes
        val b = ByteBuffer.allocate(total).order(ByteOrder.LITTLE_ENDIAN)
        b.put("RIFF".toByteArray()).putInt(total - 8).put("WAVE".toByteArray())
        b.put("fmt ".toByteArray()).putInt(16)
            .putShort(format.toShort()).putShort(channels.toShort())
            .putInt(sampleRate).putInt(sampleRate * blockAlign)
            .putShort(blockAlign.toShort()).putShort(bits.toShort())
        if (extraChunk) {
            // Odd-sized chunk with its pad byte.
            b.put("LIST".toByteArray()).putInt(3).put(byteArrayOf(1, 2, 3, 0))
        }
        b.put("data".toByteArray()).putInt(dataBytes)
        return b.array()
    }

    @Test
    fun acceptsSixteenBitPcmMono() {
        val info = NotificationSoundRules.validateWav(wav())
        assertNotNull(info)
        assertEquals(8000, info!!.sampleRate)
        assertEquals(100L, info.durationMs)
        assertNotNull(NotificationSoundRules.validateWav(wav(extraChunk = true)))
        // Exactly 3 s is allowed.
        assertNotNull(NotificationSoundRules.validateWav(wav(sampleRate = 8000, dataBytes = 48_000)))
    }

    @Test
    fun rejectsOtherFormats() {
        assertNull(NotificationSoundRules.validateWav(wav(channels = 2)))
        assertNull(NotificationSoundRules.validateWav(wav(bits = 8)))
        assertNull(NotificationSoundRules.validateWav(wav(format = 3)))
        assertNull(NotificationSoundRules.validateWav(wav(sampleRate = 4000)))
        // Longer than 3 s.
        assertNull(NotificationSoundRules.validateWav(wav(sampleRate = 8000, dataBytes = 48_002)))
        // Larger than 256 KiB.
        assertNull(NotificationSoundRules.validateWav(wav(sampleRate = 96_000, dataBytes = 262_144)))
        assertNull(NotificationSoundRules.validateWav(ByteArray(10)))
        val notRiff = wav().also { it[0] = 'X'.code.toByte() }
        assertNull(NotificationSoundRules.validateWav(notRiff))
        // Data chunk claiming more bytes than the file has.
        val truncated = wav().copyOf(100)
        assertNull(NotificationSoundRules.validateWav(truncated))
    }

    @Test
    fun keysAndModes() {
        assertTrue(NotificationSoundRules.isValidKey("urgent"))
        assertTrue(NotificationSoundRules.isValidKey("a_b-1"))
        assertFalse(NotificationSoundRules.isValidKey("Urgent"))
        assertFalse(NotificationSoundRules.isValidKey(""))
        assertFalse(NotificationSoundRules.isValidKey("a".repeat(33)))
        assertFalse(NotificationSoundRules.isValidKey(null))
        assertEquals("muted", NotificationSoundRules.normalizeMode("muted"))
        assertEquals("system", NotificationSoundRules.normalizeMode("system"))
        assertEquals("app", NotificationSoundRules.normalizeMode("loud"))
        assertEquals("app", NotificationSoundRules.normalizeMode(null))
    }

    @Test
    fun tierFallback() {
        assertEquals("urgent", NotificationSoundRules.tierKey(ACTIVE, setOf("urgent", "default")))
        assertEquals("default", NotificationSoundRules.tierKey(ACTIVE, setOf("default")))
        assertEquals("default", NotificationSoundRules.tierKey(PASSIVE, setOf("urgent", "default")))
        assertNull(NotificationSoundRules.tierKey(PASSIVE, setOf("urgent")))
        assertNull(NotificationSoundRules.tierKey(ACTIVE, setOf("mention")))
    }

    @Test
    fun criticalFallsBackThroughUrgentAndDefault() {
        assertEquals("critical", NotificationSoundRules.tierKey(CRITICAL, setOf("critical", "urgent", "default")))
        assertEquals("urgent", NotificationSoundRules.tierKey(CRITICAL, setOf("urgent", "default")))
        assertEquals("default", NotificationSoundRules.tierKey(CRITICAL, setOf("default")))
        assertNull(NotificationSoundRules.tierKey(CRITICAL, setOf("mention")))
        assertEquals("deploy", NotificationSoundRules.soundKey("deploy", CRITICAL, setOf("critical", "deploy")))
        // The critical sound stays out of the other tiers.
        assertNull(NotificationSoundRules.tierKey(ACTIVE, setOf("critical")))
    }

    @Test
    fun bundledCriticalSoundIsAValidShortSound() {
        val info = NotificationSoundRules.validateWav(java.io.File("src/main/res/raw/critical_alert.wav").readBytes())
        assertNotNull(info)
        assertTrue(info!!.durationMs in 500L..1500L)
    }

    @Test
    fun fallbackCriticalChannelReplacesTheObsoleteOne() {
        assertEquals("workfort_critical_v2", NotificationSoundRules.FALLBACK_CRITICAL_CHANNEL)
        assertEquals("workfort_critical", NotificationSoundRules.OBSOLETE_CRITICAL_CHANNEL)
    }

    @Test
    fun explicitSoundWinsThenFallsBackToTier() {
        val keys = setOf("urgent", "default", "deploy")
        assertEquals("deploy", NotificationSoundRules.soundKey("deploy", ACTIVE, keys))
        assertEquals("urgent", NotificationSoundRules.soundKey("urgent", PASSIVE, keys))
        // Not declared by the app, or not sent: urgency, then default, then the system sound.
        assertEquals("urgent", NotificationSoundRules.soundKey("nope", ACTIVE, keys))
        assertEquals("default", NotificationSoundRules.soundKey(null, PASSIVE, keys))
        assertEquals("default", NotificationSoundRules.soundKey("nope", ACTIVE, setOf("default")))
        assertNull(NotificationSoundRules.soundKey("nope", PASSIVE, setOf("urgent")))
    }

    @Test
    fun channelIdsAreVersionedAndScopedPerApp() {
        val id = NotificationSoundRules.channelId("sharkfin", ACTIVE, "0123456789abcdef0123")
        assertEquals("wf_snd.sharkfin.active.0123456789abcdef", id)
        assertTrue(id.startsWith(NotificationSoundRules.servicePrefix("sharkfin")))
        assertEquals(ACTIVE, NotificationSoundRules.channelTier(id))
        val critical = NotificationSoundRules.channelId("sharkfin", CRITICAL, "0123456789abcdef0123")
        assertEquals("wf_snd.sharkfin.critical.0123456789abcdef", critical)
        assertEquals(CRITICAL, NotificationSoundRules.channelTier(critical))
        assertNull(NotificationSoundRules.channelTier(NotificationSoundRules.FALLBACK_CRITICAL_CHANNEL))
        // One app's prefix never matches another app's channels.
        val other = NotificationSoundRules.channelId("sharkfin.x", PASSIVE, "muted")
        assertEquals("wf_snd.sharkfin-x.passive.muted", other)
        assertFalse(other.startsWith(NotificationSoundRules.servicePrefix("sharkfin")))
        assertEquals("wf_snd.-.active.v", NotificationSoundRules.channelId("", ACTIVE, "v"))
    }

    @Test
    fun sha256IsHex() {
        assertEquals(
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
            NotificationSoundRules.sha256Hex(ByteArray(0)),
        )
    }
}
