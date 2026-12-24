package com.workfort.app

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

data class SavedMobileSession(
    val serverUrl: String,
    val fortName: String,
    val sessionToken: String,
    val lastNotificationId: Long,
)

/**
 * Persists the Sharkfin session token and replay cursor (plus the fort's OIDC
 * access token, notification services and their cursors) with tokens encrypted by an
 * AndroidKeyStore AES-256-GCM key so the foreground service can start on boot.
 */
class SecureSessionStore(context: Context) {
    private val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

    fun save(serverUrl: String, fortName: String, sessionToken: String) {
        val cleanUrl = serverUrl.trim().trimEnd('/')
        val existing = load()
        val cursor = if (existing != null && existing.serverUrl == cleanUrl) {
            existing.lastNotificationId
        } else {
            0L
        }

        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(Cipher.ENCRYPT_MODE, getOrCreateKey())
        val encrypted = cipher.doFinal(sessionToken.toByteArray(Charsets.UTF_8))

        val editor = prefs.edit()
        if (existing == null || existing.serverUrl != cleanUrl) {
            // Another fort: its services' replay cursors do not apply.
            prefs.all.keys.filter {
                it.startsWith(KEY_SERVICE_CURSOR_PREFIX) || it.startsWith(KEY_HELD_CRITICALS_PREFIX)
            }.forEach { editor.remove(it) }
        }
        editor
            .putString(KEY_SERVER_URL, cleanUrl)
            .putString(KEY_FORT_NAME, fortName)
            .putString(KEY_TOKEN_ENC, Base64.encodeToString(encrypted, Base64.NO_WRAP))
            .putString(KEY_TOKEN_IV, Base64.encodeToString(cipher.iv, Base64.NO_WRAP))
            .putLong(KEY_LAST_ID, cursor)
            .apply()
    }

    fun load(): SavedMobileSession? {
        val serverUrl = prefs.getString(KEY_SERVER_URL, null) ?: return null
        val fortName = prefs.getString(KEY_FORT_NAME, "default") ?: "default"
        val encB64 = prefs.getString(KEY_TOKEN_ENC, null) ?: return null
        val ivB64 = prefs.getString(KEY_TOKEN_IV, null) ?: return null
        val lastId = prefs.getLong(KEY_LAST_ID, 0L)

        return try {
            val key = getOrCreateKey()
            val iv = Base64.decode(ivB64, Base64.NO_WRAP)
            val encrypted = Base64.decode(encB64, Base64.NO_WRAP)
            val cipher = Cipher.getInstance(TRANSFORMATION)
            cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(128, iv))
            val token = String(cipher.doFinal(encrypted), Charsets.UTF_8)
            if (token.isEmpty()) null else SavedMobileSession(serverUrl, fortName, token, lastId)
        } catch (_: Exception) {
            null
        }
    }

    fun getLastNotificationId(): Long = prefs.getLong(KEY_LAST_ID, 0L)

    fun updateLastNotificationId(id: Long): Long {
        if (id <= 0L) return getLastNotificationId()
        synchronized(this) {
            val current = prefs.getLong(KEY_LAST_ID, 0L)
            if (id > current) {
                prefs.edit().putLong(KEY_LAST_ID, id).apply()
                return id
            }
            return current
        }
    }

    fun clearToken() {
        prefs.edit()
            .remove(KEY_TOKEN_ENC)
            .remove(KEY_TOKEN_IV)
            .remove(KEY_OIDC_ENC)
            .remove(KEY_OIDC_IV)
            .apply()
    }

    /**
     * Stores the fort's OIDC access token (encrypted) used by the non-Sharkfin
     * notification streams, and the services advertising a `notification_path`
     * (JSON, see [FortNotificationStreams.parseServices]). A blank token is dropped.
     * The refresh token stays with Scope's Rust store, which refreshes on request.
     */
    fun saveNotificationAuth(oidcToken: String?, servicesJson: String?) {
        val editor = prefs.edit()
        val token = oidcToken?.trim().orEmpty()
        if (token.isEmpty()) {
            editor.remove(KEY_OIDC_ENC).remove(KEY_OIDC_IV)
        } else {
            val cipher = Cipher.getInstance(TRANSFORMATION)
            cipher.init(Cipher.ENCRYPT_MODE, getOrCreateKey())
            val encrypted = cipher.doFinal(token.toByteArray(Charsets.UTF_8))
            editor
                .putString(KEY_OIDC_ENC, Base64.encodeToString(encrypted, Base64.NO_WRAP))
                .putString(KEY_OIDC_IV, Base64.encodeToString(cipher.iv, Base64.NO_WRAP))
        }
        if (servicesJson != null) {
            editor.putString(KEY_SERVICES, servicesJson)
        }
        editor.apply()
    }

    fun loadOidcToken(): String? {
        val encB64 = prefs.getString(KEY_OIDC_ENC, null) ?: return null
        val ivB64 = prefs.getString(KEY_OIDC_IV, null) ?: return null
        return try {
            val cipher = Cipher.getInstance(TRANSFORMATION)
            cipher.init(
                Cipher.DECRYPT_MODE,
                getOrCreateKey(),
                GCMParameterSpec(128, Base64.decode(ivB64, Base64.NO_WRAP)),
            )
            String(cipher.doFinal(Base64.decode(encB64, Base64.NO_WRAP)), Charsets.UTF_8).ifEmpty { null }
        } catch (_: Exception) {
            null
        }
    }

    fun loadNotificationServices(): List<NotificationServiceEndpoint> =
        FortNotificationStreams.parseServices(prefs.getString(KEY_SERVICES, null))

    /** Replay cursor of a non-Sharkfin service's notification stream. */
    fun getServiceCursor(service: String): Long = prefs.getLong(KEY_SERVICE_CURSOR_PREFIX + service, 0L)

    fun updateServiceCursor(service: String, id: Long): Long {
        if (id <= 0L) return getServiceCursor(service)
        synchronized(this) {
            val key = KEY_SERVICE_CURSOR_PREFIX + service
            val current = prefs.getLong(key, 0L)
            if (id > current) {
                prefs.edit().putLong(key, id).apply()
                return id
            }
            return current
        }
    }

    /** Critical notifications of [service] already handled, but above its cursor ([ReplayCursorHold]). */
    fun getHeldCriticals(service: String): Set<Long> =
        prefs.getStringSet(KEY_HELD_CRITICALS_PREFIX + service, null).orEmpty().mapNotNull { it.toLongOrNull() }.toSet()

    fun saveHeldCriticals(service: String, ids: Set<Long>) {
        val key = KEY_HELD_CRITICALS_PREFIX + service
        if (ids.isEmpty()) {
            if (prefs.contains(key)) prefs.edit().remove(key).apply()
        } else {
            prefs.edit().putStringSet(key, ids.map { it.toString() }.toSet()).apply()
        }
    }

    private fun getOrCreateKey(): SecretKey {
        val keyStore = KeyStore.getInstance(ANDROID_KEYSTORE).apply { load(null) }
        val existing = keyStore.getKey(KEY_ALIAS, null) as? SecretKey
        if (existing != null) return existing

        val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, ANDROID_KEYSTORE)
        val spec = KeyGenParameterSpec.Builder(
            KEY_ALIAS,
            KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT,
        )
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setKeySize(256)
            .build()
        generator.init(spec)
        return generator.generateKey()
    }

    companion object {
        private const val ANDROID_KEYSTORE = "AndroidKeyStore"
        private const val TRANSFORMATION = "AES/GCM/NoPadding"
        private const val KEY_ALIAS = "workfort_session_key"
        private const val PREFS_NAME = "workfort_mobile_session"
        private const val KEY_SERVER_URL = "server_url"
        private const val KEY_FORT_NAME = "fort_name"
        private const val KEY_TOKEN_ENC = "token_enc"
        private const val KEY_TOKEN_IV = "token_iv"
        private const val KEY_LAST_ID = "last_notification_id"
        private const val KEY_OIDC_ENC = "oidc_token_enc"
        private const val KEY_OIDC_IV = "oidc_token_iv"
        private const val KEY_SERVICES = "notification_services"
        private const val KEY_SERVICE_CURSOR_PREFIX = "service_cursor."
        private const val KEY_HELD_CRITICALS_PREFIX = "held_criticals."
    }
}
