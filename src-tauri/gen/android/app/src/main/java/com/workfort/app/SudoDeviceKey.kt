package com.workfort.app

import android.content.Context
import android.content.pm.PackageManager
import android.os.Build
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyInfo
import android.security.keystore.KeyProperties
import android.util.Base64
import org.json.JSONObject
import java.security.KeyFactory
import java.security.KeyPairGenerator
import java.security.KeyStore
import java.security.PrivateKey
import java.security.ProviderException
import java.security.PublicKey
import java.security.Signature
import java.security.spec.ECGenParameterSpec

/**
 * The key with which this phone signs answers to `sudo` requests. It is made in the
 * Android Keystore on first use and can't leave it; machines trust its public half
 * once an administrator has added it there (docs/sudo-approver.md).
 */
object SudoDeviceKey {
    private const val KEYSTORE = "AndroidKeyStore"
    private const val ALIAS = "workfort_sudo_approval_key"

    private class Pair(val private: PrivateKey, val public: PublicKey)

    @Synchronized
    private fun load(context: Context): Pair {
        val store = KeyStore.getInstance(KEYSTORE).apply { load(null) }
        if (!store.containsAlias(ALIAS)) generate(context)
        // An existing key that can't be read is an error, never a reason for a new one:
        // machines trust the old one.
        val private = store.getKey(ALIAS, null) as? PrivateKey ?: throw ProviderException("no key")
        return Pair(private, store.getCertificate(ALIAS).publicKey)
    }

    private fun generate(context: Context) {
        val strongBox = Build.VERSION.SDK_INT >= Build.VERSION_CODES.P &&
            context.packageManager.hasSystemFeature(PackageManager.FEATURE_STRONGBOX_KEYSTORE)
        if (strongBox) {
            try {
                return generate(strongBox = true)
            } catch (_: ProviderException) {
                // Its separate chip refused: the secure part of the processor it is.
            }
        }
        generate(strongBox = false)
    }

    private fun generate(strongBox: Boolean) {
        val spec = KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_SIGN)
            .setAlgorithmParameterSpec(ECGenParameterSpec("secp256r1"))
            .setDigests(KeyProperties.DIGEST_SHA256)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            // The Keystore itself refuses to sign while the phone is locked.
            spec.setUnlockedDeviceRequired(true)
            if (strongBox) spec.setIsStrongBoxBacked(true)
        }
        KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_EC, KEYSTORE).apply {
            initialize(spec.build())
            generateKeyPair()
        }
    }

    /** Throws `UserNotAuthenticatedException` while the phone is locked. */
    fun sign(context: Context, statement: ByteArray): SignedDecision {
        val key = load(context)
        val signature = Signature.getInstance("SHA256withECDSA").run {
            initSign(key.private)
            update(statement)
            sign()
        }
        return SignedDecision(RemoteApproval.sha256Hex(key.public.encoded), statement, signature)
    }

    /** `SudoDevice` in `web/shell/src/sudo/api.ts`. */
    fun describe(context: Context): JSONObject {
        val key = load(context)
        val spki = key.public.encoded
        return JSONObject()
            .put("key_id", RemoteApproval.sha256Hex(spki))
            .put("algorithm", RemoteApproval.ALGORITHM)
            .put("public_key", Base64.encodeToString(spki, Base64.NO_WRAP))
            .put("hardware", inHardware(key.private))
    }

    private fun inHardware(key: PrivateKey): Boolean {
        val info = KeyFactory.getInstance(key.algorithm, KEYSTORE).getKeySpec(key, KeyInfo::class.java)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            return info.securityLevel == KeyProperties.SECURITY_LEVEL_TRUSTED_ENVIRONMENT ||
                info.securityLevel == KeyProperties.SECURITY_LEVEL_STRONGBOX ||
                info.securityLevel == KeyProperties.SECURITY_LEVEL_UNKNOWN_SECURE
        }
        @Suppress("DEPRECATION")
        return info.isInsideSecureHardware
    }
}
