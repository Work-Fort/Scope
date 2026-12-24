package com.workfort.app

import android.app.NotificationChannel
import android.app.NotificationManager
import android.content.Context
import android.content.Intent
import android.graphics.Color
import android.media.AudioAttributes
import android.net.Uri
import android.os.Build
import android.util.Base64
import android.util.Log
import androidx.annotation.RequiresApi
import androidx.core.content.FileProvider
import org.json.JSONArray
import org.json.JSONObject
import java.io.File

/**
 * Per-application notification sounds on Android: validated `.wav` files under
 * `files/notification-sounds/` exposed through the app's `FileProvider` (with a
 * read grant to `com.android.systemui`), and one `NotificationChannel` per app
 * and tier (critical / active / passive) whose id is versioned by the sound's content
 * hash. Rotating a sound creates a new channel and deletes the superseded one,
 * so the OS settings never collect stale entries.
 *
 * The WebView fetches and validates the sounds (`web/shell/src/lib/android-sounds.ts`)
 * and hands them over through `WorkFortJsBridge`; files are re-validated here.
 */
class NotificationSoundStore(context: Context) {
    private val ctx = context.applicationContext
    private val prefs = ctx.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
    private val root = File(ctx.filesDir, DIR_NAME)

    private fun load(service: String): JSONObject? =
        prefs.getString(service, null)?.let { runCatching { JSONObject(it) }.getOrNull() }

    /** Stamp of the sound set last stored for `service` (`""` when none). */
    fun source(service: String): String = load(service)?.optString("source", "") ?: ""

    /**
     * Stores `service`'s sounds and mode from the WebView:
     * `{"source": "...", "label": "...", "mode": "app|system|muted", "sounds": {"key": "<base64 wav>"}}`.
     * Invalid keys or files are skipped (the system sound is used instead).
     */
    @Synchronized
    fun apply(service: String, json: String): Boolean {
        val obj = runCatching { JSONObject(json) }.getOrNull() ?: return false
        val soundsIn = obj.optJSONObject("sounds") ?: JSONObject()
        if (soundsIn.length() > NotificationSoundRules.MAX_SOUNDS) return false
        val dir = File(root, NotificationSoundRules.channelService(service)).apply { mkdirs() }
        val files = JSONObject()
        for (key in soundsIn.keys()) {
            if (!NotificationSoundRules.isValidKey(key)) continue
            val bytes = runCatching { Base64.decode(soundsIn.optString(key, ""), Base64.DEFAULT) }.getOrNull()
                ?: continue
            if (NotificationSoundRules.validateWav(bytes) == null) {
                Log.w(TAG, "Rejected notification sound $service/$key: not 16-bit PCM mono <= 3 s")
                continue
            }
            val hash = NotificationSoundRules.sha256Hex(bytes)
            val file = File(dir, "$hash.wav")
            if (!file.exists()) file.writeBytes(bytes)
            files.put(key, hash)
        }
        val state = JSONObject().apply {
            put("source", obj.optString("source", ""))
            put("label", obj.optString("label", service).ifBlank { service })
            put("mode", NotificationSoundRules.normalizeMode(obj.optString("mode")))
            put("files", files)
        }
        prefs.edit().putString(service, state.toString()).apply()
        reconcile(service, state)
        return true
    }

    /** Changes only the mode of `service` (Settings). */
    @Synchronized
    fun setMode(service: String, mode: String) {
        val state = load(service) ?: JSONObject().apply {
            put("source", "")
            put("label", service)
            put("files", JSONObject())
        }
        state.put("mode", NotificationSoundRules.normalizeMode(mode))
        prefs.edit().putString(service, state.toString()).apply()
        reconcile(service, state)
    }

    /** Forgets every service not in `names` (channels and files included). */
    @Synchronized
    fun retain(names: JSONArray) {
        val keep = (0 until names.length()).map { names.optString(it) }.toSet()
        for (service in prefs.all.keys.toList()) {
            if (service in keep) continue
            prefs.edit().remove(service).apply()
            deleteChannels(service, emptySet())
            File(root, NotificationSoundRules.channelService(service)).deleteRecursively()
        }
    }

    /**
     * The channel to post `service`'s notification on; `null` means the shared default channels.
     * A channel's sound is fixed once created, so an explicit [sound] other than the tier's own
     * gets its own channel, created the first time it is used.
     */
    @Synchronized
    fun channelFor(service: String, tier: NotificationTier, sound: String? = null): String? {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return null
        val state = load(service) ?: return null
        val nm = ctx.getSystemService(NotificationManager::class.java) ?: return null
        val files = state.optJSONObject("files") ?: JSONObject()
        val keys = files.keys().asSequence().toSet()
        val tierKey = NotificationSoundRules.tierKey(tier, keys)
        val key = NotificationSoundRules.soundKey(sound, tier, keys)
        val hash = key?.let { files.optString(it) }
        if (
            state.optString("mode", NotificationSoundRules.MODE_APP) == NotificationSoundRules.MODE_APP &&
            hash != null && hash != tierKey?.let { files.optString(it) }
        ) {
            val id = NotificationSoundRules.channelId(service, tier, hash)
            val label = state.optString("label", service)
            if (ensureChannel(nm, service, id, "$label: $key (${tier.wireName})", hash)) return id
            // The sound file is missing: use the tier's channel.
        }
        val wanted = desiredChannels(service, state)
        val id = wanted.keys.firstOrNull { NotificationSoundRules.channelTier(it) == tier } ?: return null
        if (nm.getNotificationChannel(id) == null) {
            reconcile(service, state)
        } else {
            // URI grants are transient (revoked on reboot) while channels persist:
            // re-grant SystemUI read access to the channel's sound file.
            wanted[id]?.let { fileUri(service, it) }
        }
        return id
    }

    /** Whether any sound/mode state is stored for `service`. */
    fun hasService(service: String): Boolean = load(service) != null

    /** Sound file of `service`'s explicit [sound], else its tier, for pre-O notifications; `null` for the system sound. */
    fun legacySoundUri(service: String, tier: NotificationTier, sound: String? = null): Uri? {
        val state = load(service) ?: return null
        if (state.optString("mode") != NotificationSoundRules.MODE_APP) return null
        val files = state.optJSONObject("files") ?: return null
        val key = NotificationSoundRules.soundKey(sound, tier, files.keys().asSequence().toSet()) ?: return null
        return fileUri(service, files.optString(key))
    }

    fun isMuted(service: String): Boolean = load(service)?.optString("mode") == NotificationSoundRules.MODE_MUTED

    private fun fileUri(service: String, hash: String): Uri? {
        if (hash.isEmpty()) return null
        val file = File(File(root, NotificationSoundRules.channelService(service)), "$hash.wav")
        if (!file.exists()) return null
        return runCatching {
            val uri = FileProvider.getUriForFile(ctx, "${ctx.packageName}.fileprovider", file)
            ctx.grantUriPermission(SYSTEM_UI, uri, Intent.FLAG_GRANT_READ_URI_PERMISSION)
            uri
        }.getOrNull()
    }

    /** Channel id -> sound file hash (`null` for a silent channel) the current state wants. */
    private fun desiredChannels(service: String, state: JSONObject): Map<String, String?> {
        val mode = state.optString("mode", NotificationSoundRules.MODE_APP)
        val files = state.optJSONObject("files") ?: JSONObject()
        val keys = files.keys().asSequence().toSet()
        val out = linkedMapOf<String, String?>()
        for (tier in NotificationTier.entries) {
            when (mode) {
                NotificationSoundRules.MODE_MUTED ->
                    out[NotificationSoundRules.channelId(service, tier, "muted")] = null
                NotificationSoundRules.MODE_APP -> {
                    val key = NotificationSoundRules.tierKey(tier, keys) ?: continue
                    val hash = files.optString(key)
                    out[NotificationSoundRules.channelId(service, tier, hash)] = hash
                }
            }
        }
        return out
    }

    private fun reconcile(service: String, state: JSONObject) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
            pruneFiles(service, state)
            return
        }
        val nm = ctx.getSystemService(NotificationManager::class.java) ?: return
        val label = state.optString("label", service)
        val wanted = desiredChannels(service, state)
        for ((id, hash) in wanted) {
            val name = when (NotificationSoundRules.channelTier(id)) {
                NotificationTier.CRITICAL -> "$label: critical alerts"
                NotificationTier.ACTIVE -> "$label: direct messages & alerts"
                else -> "$label: activity"
            }
            ensureChannel(nm, service, id, name, hash)
        }
        deleteChannels(service, wanted.keys + explicitChannels(service, state))
        pruneFiles(service, state)
    }

    /** Ids an explicit `sound` may have created that are still current; kept, but not created up front. */
    private fun explicitChannels(service: String, state: JSONObject): Set<String> {
        if (state.optString("mode", NotificationSoundRules.MODE_APP) != NotificationSoundRules.MODE_APP) return emptySet()
        val files = state.optJSONObject("files") ?: return emptySet()
        return files.keys().asSequence().flatMap { key ->
            NotificationTier.entries.asSequence().map { NotificationSoundRules.channelId(service, it, files.optString(key)) }
        }.toSet()
    }

    /** Creates channel `id` unless it exists (`null` hash: silent); `false` when its sound file is missing. */
    private fun ensureChannel(nm: NotificationManager, service: String, id: String, name: String, hash: String?): Boolean {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return false
        // Also re-grants SystemUI read access: URI grants are revoked on reboot, channels persist.
        val uri = hash?.let { fileUri(service, it) ?: return false }
        if (nm.getNotificationChannel(id) != null) return true
        val tier = NotificationSoundRules.channelTier(id)
        val channel = NotificationChannel(
            id,
            name,
            if (tier == NotificationTier.CRITICAL || tier == NotificationTier.ACTIVE) {
                NotificationManager.IMPORTANCE_HIGH
            } else {
                NotificationManager.IMPORTANCE_DEFAULT
            },
        )
        if (tier == NotificationTier.CRITICAL) styleCritical(channel, vibrate = uri != null)
        if (uri == null) {
            channel.setSound(null, null)
        } else {
            channel.setSound(
                uri,
                AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_NOTIFICATION)
                    .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                    .build(),
            )
        }
        nm.createNotificationChannel(channel)
        return true
    }

    private fun deleteChannels(service: String, keep: Set<String>) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
        val nm = ctx.getSystemService(NotificationManager::class.java) ?: return
        val prefix = NotificationSoundRules.servicePrefix(service)
        for (channel in nm.notificationChannels) {
            if (channel.id.startsWith(prefix) && channel.id !in keep) {
                nm.deleteNotificationChannel(channel.id)
            }
        }
    }

    private fun pruneFiles(service: String, state: JSONObject) {
        val files = state.optJSONObject("files") ?: JSONObject()
        val keep = files.keys().asSequence().map { "${files.optString(it)}.wav" }.toSet()
        File(root, NotificationSoundRules.channelService(service)).listFiles()?.forEach { f ->
            if (f.name !in keep) f.delete()
        }
    }

    companion object {
        private const val TAG = "NotificationSounds"
        private const val PREFS_NAME = "workfort_notification_sounds"
        private const val DIR_NAME = "notification-sounds"
        private const val SYSTEM_UI = "com.android.systemui"
        val CRITICAL_VIBRATION = longArrayOf(0, 600, 200, 600, 200, 900)

        /** What sets every critical channel apart: the notification LED (on phones with one) and vibration. */
        @RequiresApi(Build.VERSION_CODES.O)
        fun styleCritical(channel: NotificationChannel, vibrate: Boolean = true) {
            channel.description = "Stay until dismissed. To let them through Do Not Disturb, allow it here."
            channel.enableLights(true)
            channel.lightColor = Color.RED
            if (vibrate) {
                channel.enableVibration(true)
                channel.vibrationPattern = CRITICAL_VIBRATION
            }
        }
    }
}
