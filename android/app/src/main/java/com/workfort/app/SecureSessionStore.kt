package com.workfort.app

import android.content.Context
import android.content.SharedPreferences
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import android.util.Log
import java.io.IOException
import java.security.GeneralSecurityException
import java.security.KeyStore
import java.security.ProviderException
import javax.crypto.AEADBadTagException
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

data class SavedMobileSession(
    val serverUrl: String,
    val fortName: String,
    val sessionToken: String,
    /** The user's ID at Sharkfin, or "" when it isn't known. */
    val account: String,
) {
    val key get() = FortAccountKey(fortName, account)

    // The generated one would print the token.
    override fun toString() = "SavedMobileSession"
}

/**
 * Persists the main fort's Sharkfin session token (plus its OIDC access token,
 * notification services and their cursors) with tokens encrypted by an
 * AndroidKeyStore AES-256-GCM key so the foreground service can start on boot.
 *
 * [accounts] has every fort and account, with Sharkfin's replay cursors. It is encrypted
 * as a whole with the same key.
 */
class SecureSessionStore(context: Context) {
    private val prefs = context.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

    val accounts: FortAccounts = accounts(prefs)

    init {
        if (!prefs.contains(KEY_BY_FORT)) splitByFort()
    }

    /** Earlier versions knew one fort: what they stored is that one's. In one step, or not at all. */
    private fun splitByFort() = synchronized(Companion) {
        if (prefs.contains(KEY_BY_FORT)) return@synchronized
        val fort = mainFort()
        val all = prefs.all
        val editor = prefs.edit().putBoolean(KEY_BY_FORT, true)
        for ((from, to) in ServiceReplayKeys.moves(fort, all.keys)) {
            when (all[from]) {
                is Long -> editor.putLong(to, prefs.getLong(from, 0L))
                is Set<*> -> editor.putStringSet(to, prefs.getStringSet(from, null))
            }
            editor.remove(from)
        }
        prefs.getString(KEY_SERVICES, null)?.let { editor.putString(servicesKey(fort), it).remove(KEY_SERVICES) }
        prefs.getString(KEY_SERVER_URL, null)?.let { editor.putString(KEY_REPLAY_SERVER_PREFIX + fort, it) }
        editor.apply()
    }

    /** The fort that the shell shows, as far as this phone's services know, signed in or not. */
    fun mainFort(): String = prefs.getString(KEY_FORT_NAME, null) ?: FortNotificationStreams.DEFAULT_FORT

    /** What the user calls [fort], or "" when that isn't known now. */
    fun fortLabel(fort: String): String = try {
        accounts.label(fort)
    } catch (_: IOException) {
        ""
    }

    /** Nothing of [fort] stays, and nothing of another fort goes. */
    fun forgetFort(fort: String) {
        val editor = prefs.edit().remove(servicesKey(fort)).remove(KEY_REPLAY_SERVER_PREFIX + fort)
        ServiceReplayKeys.of(fort, prefs.all.keys).forEach { editor.remove(it) }
        editor.apply()
    }

    private fun servicesKey(fort: String) = "$KEY_SERVICES.$fort"

    fun save(serverUrl: String, fortName: String, sessionToken: String, account: String = "") {
        val cleanUrl = serverUrl.trim().trimEnd('/')
        val existing = load()
        val earlier = if (existing != null && existing.serverUrl == cleanUrl && existing.fortName == fortName) earlierReplay() else null

        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(Cipher.ENCRYPT_MODE, getOrCreateKey())
        val encrypted = cipher.doFinal(sessionToken.toByteArray(Charsets.UTF_8))

        val editor = prefs.edit()
        val replayServer = prefs.getString(KEY_REPLAY_SERVER_PREFIX + fortName, null)
        if (replayServer != null && replayServer != cleanUrl) {
            // Another server under the same name: its services' replay cursors do not apply.
            ServiceReplayKeys.of(fortName, prefs.all.keys).forEach { editor.remove(it) }
            editor.remove(servicesKey(fortName))
        }
        if (mainFort() != fortName || prefs.getString(KEY_SERVER_URL, null) != cleanUrl) {
            // In the same step: no service of this fort may ever get the other one's token.
            editor.remove(KEY_OIDC_ENC).remove(KEY_OIDC_IV)
        }
        editor
            .putString(KEY_SERVER_URL, cleanUrl)
            .putString(KEY_FORT_NAME, fortName)
            .putString(KEY_REPLAY_SERVER_PREFIX + fortName, cleanUrl)
            .putString(KEY_TOKEN_ENC, Base64.encodeToString(encrypted, Base64.NO_WRAP))
            .putString(KEY_TOKEN_IV, Base64.encodeToString(cipher.iv, Base64.NO_WRAP))
            .putString(KEY_ACCOUNT, account)
            .apply()
        try {
            signInMain(SavedMobileSession(cleanUrl, fortName, sessionToken, account), earlier)
        } catch (e: IOException) {
            // [sharkfinTicket] does it later.
            Log.w(TAG, "accounts not stored: ${e.message}")
        }
    }

    private fun signInMain(s: SavedMobileSession, earlier: ReplayState?) {
        accounts.signIn(FortAccounts.SignedIn(s.key, s.serverUrl, s.sessionToken, main = true), earlier)
        if (prefs.contains(KEY_LAST_ID)) {
            prefs.edit().remove(KEY_LAST_ID).remove(ServiceReplayKeys.EARLIER_SHARKFIN_HELD).apply()
        }
    }

    /** Sharkfin's cursor as versions before [FortAccounts] stored it. */
    private fun earlierReplay(): ReplayState? {
        val cursor = prefs.getLong(KEY_LAST_ID, 0L)
        if (cursor <= 0L) return null
        return ReplayState(cursor = cursor, held = idsIn(ServiceReplayKeys.EARLIER_SHARKFIN_HELD))
    }

    /** What a connection to the main fort's Sharkfin starts with, or `null` when signed out or not readable now. */
    fun sharkfinTicket(): ReplayTicket? {
        val session = load() ?: return null
        return try {
            accounts.ticket(session.key) ?: run {
                signInMain(session, earlierReplay())
                accounts.ticket(session.key)
            }
        } catch (e: IOException) {
            Log.w(TAG, "accounts not readable: ${e.message}")
            null
        }
    }

    /** The same for its Flow, once that can wake this phone. Else `null`: then [getServiceCursor] has its cursor. */
    fun flowTicket(): ReplayTicket? {
        val session = load() ?: return null
        return try {
            accounts.ticket(session.key.at(SudoApprovals.FLOW))
        } catch (_: IOException) {
            null
        }
    }

    /** [token] is the main fort's now. */
    fun newFlowToken(token: String) {
        val session = load() ?: return
        if (token.isEmpty()) return
        try {
            accounts.newToken(session.key.at(SudoApprovals.FLOW), token)
        } catch (e: IOException) {
            Log.w(TAG, "accounts not stored: ${e.message}")
        }
    }

    fun load(): SavedMobileSession? {
        val serverUrl = prefs.getString(KEY_SERVER_URL, null) ?: return null
        val fortName = prefs.getString(KEY_FORT_NAME, "default") ?: "default"
        val encB64 = prefs.getString(KEY_TOKEN_ENC, null) ?: return null
        val ivB64 = prefs.getString(KEY_TOKEN_IV, null) ?: return null
        val account = prefs.getString(KEY_ACCOUNT, null).orEmpty()

        return try {
            val key = getOrCreateKey()
            val iv = Base64.decode(ivB64, Base64.NO_WRAP)
            val encrypted = Base64.decode(encB64, Base64.NO_WRAP)
            val cipher = Cipher.getInstance(TRANSFORMATION)
            cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(128, iv))
            val token = String(cipher.doFinal(encrypted), Charsets.UTF_8)
            if (token.isEmpty()) null else SavedMobileSession(serverUrl, fortName, token, account)
        } catch (_: Exception) {
            null
        }
    }

    fun getLastNotificationId(): Long = (sharkfinTicket()?.cursor ?: 0L).coerceAtLeast(0L)

    fun clearToken() {
        val editor = prefs.edit()
        ServiceReplayKeys.of(mainFort(), prefs.all.keys).forEach { editor.remove(it) }
        editor
            .remove(KEY_TOKEN_ENC)
            .remove(KEY_TOKEN_IV)
            .remove(KEY_OIDC_ENC)
            .remove(KEY_OIDC_IV)
            .apply()
        try {
            accounts.signOutMain()
        } catch (e: IOException) {
            Log.w(TAG, "accounts not stored: ${e.message}")
        }
    }

    /**
     * Stores the fort's OIDC access token (encrypted) used by the non-Sharkfin
     * notification streams, and the services advertising a `notification_path`
     * (JSON, see [FortNotificationStreams.parseServices]). A blank token is dropped.
     * The refresh token stays with Scope's Go store, which refreshes on request.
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
            editor.putString(servicesKey(mainFort()), servicesJson)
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
        FortNotificationStreams.parseServices(prefs.getString(servicesKey(mainFort()), null))

    /** Replay cursor of the notification stream of a non-Sharkfin service of [fort]. */
    fun getServiceCursor(fort: String, service: String): Long = prefs.getLong(ServiceReplayKeys.cursor(fort, service), 0L)

    fun updateServiceCursor(fort: String, service: String, id: Long): Long {
        if (id <= 0L) return getServiceCursor(fort, service)
        synchronized(this) {
            val key = ServiceReplayKeys.cursor(fort, service)
            val current = prefs.getLong(key, 0L)
            if (id > current) {
                prefs.edit().putLong(key, id).apply()
                return id
            }
            return current
        }
    }

    /** Critical notifications of [service] already handled, but above its cursor ([ReplayCursorHold]). */
    fun getHeldCriticals(fort: String, service: String): Set<Long> = idsIn(ServiceReplayKeys.held(fort, service))

    private fun idsIn(key: String): Set<Long> =
        prefs.getStringSet(key, null).orEmpty().mapNotNull { it.toLongOrNull() }.toSet()

    fun saveHeldCriticals(fort: String, service: String, ids: Set<Long>) {
        val key = ServiceReplayKeys.held(fort, service)
        if (ids.isEmpty()) {
            if (prefs.contains(key)) prefs.edit().remove(key).apply()
        } else {
            prefs.edit().putStringSet(key, ids.map { it.toString() }.toSet()).apply()
        }
    }

    /** [FortAccounts] in the preferences, encrypted. */
    private class KeystoreVault(private val prefs: SharedPreferences) : FortAccounts.Vault {
        override fun read(): String? {
            val stored = prefs.getString(KEY_ACCOUNTS_ENC, null) ?: return null
            val iv = prefs.getString(KEY_ACCOUNTS_IV, null) ?: return null
            try {
                val cipher = Cipher.getInstance(TRANSFORMATION)
                cipher.init(Cipher.DECRYPT_MODE, getOrCreateKey(), GCMParameterSpec(128, Base64.decode(iv, Base64.NO_WRAP)))
                return String(cipher.doFinal(Base64.decode(stored, Base64.NO_WRAP)), Charsets.UTF_8)
            } catch (_: AEADBadTagException) {
                // Written with a key that is gone: the user signs in again, as with the tokens above.
                Log.w(TAG, "accounts were encrypted with another key")
                return null
            } catch (e: GeneralSecurityException) {
                throw IOException("the key can't be used now: ${e.javaClass.simpleName}")
            } catch (e: ProviderException) {
                throw IOException("the key can't be used now: ${e.javaClass.simpleName}")
            }
        }

        override fun write(text: String) {
            val done = try {
                val cipher = Cipher.getInstance(TRANSFORMATION)
                cipher.init(Cipher.ENCRYPT_MODE, getOrCreateKey())
                val encrypted = cipher.doFinal(text.toByteArray(Charsets.UTF_8))
                prefs.edit()
                    .putString(KEY_ACCOUNTS_ENC, Base64.encodeToString(encrypted, Base64.NO_WRAP))
                    .putString(KEY_ACCOUNTS_IV, Base64.encodeToString(cipher.iv, Base64.NO_WRAP))
                    .commit()
            } catch (e: GeneralSecurityException) {
                throw IOException("the key can't be used now: ${e.javaClass.simpleName}")
            } catch (e: ProviderException) {
                throw IOException("the key can't be used now: ${e.javaClass.simpleName}")
            }
            if (!done) throw IOException("no space to store the accounts")
        }
    }

    companion object {
        private const val TAG = "SecureSessionStore"

        @Volatile private var shared: FortAccounts? = null

        /** One per process: it is what keeps the WebSocket and the fetches in order. */
        private fun accounts(prefs: SharedPreferences): FortAccounts =
            shared ?: synchronized(this) { shared ?: FortAccounts(KeystoreVault(prefs)).also { shared = it } }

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

        private const val ANDROID_KEYSTORE = "AndroidKeyStore"
        private const val TRANSFORMATION = "AES/GCM/NoPadding"
        private const val KEY_ALIAS = "workfort_session_key"
        private const val PREFS_NAME = "workfort_mobile_session"
        private const val KEY_SERVER_URL = "server_url"
        private const val KEY_FORT_NAME = "fort_name"
        private const val KEY_TOKEN_ENC = "token_enc"
        private const val KEY_TOKEN_IV = "token_iv"
        private const val KEY_ACCOUNT = "account"
        private const val KEY_ACCOUNTS_ENC = "accounts_enc"
        private const val KEY_ACCOUNTS_IV = "accounts_iv"

        /** Only read, from before [FortAccounts]. */
        private const val KEY_LAST_ID = "last_notification_id"
        private const val KEY_OIDC_ENC = "oidc_token_enc"
        private const val KEY_OIDC_IV = "oidc_token_iv"
        private const val KEY_SERVICES = "notification_services"

        /** With the fort: the Sharkfin URL that its [ServiceReplayKeys] are for. */
        private const val KEY_REPLAY_SERVER_PREFIX = "replay_server."

        /** [splitByFort] is done. */
        private const val KEY_BY_FORT = "by_fort"
    }
}
