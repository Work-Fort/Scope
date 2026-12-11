package com.workfort.app

import android.content.Context
import android.system.Os
import android.util.Base64
import android.util.Log
import java.io.File
import java.security.KeyStore
import java.security.cert.X509Certificate

/**
 * Exports Android user-installed CA certificates from `AndroidCAStore` into a
 * PEM bundle and sets `WORKFORT_CA_BUNDLE` so the Rust TLS stack trusts them.
 */
object UserCaExporter {
    private const val TAG = "UserCaExporter"
    private const val PEM_FILE_NAME = "android-user-cas.pem"

    fun exportUserCasToEnv(context: Context) {
        try {
            val keyStore = KeyStore.getInstance("AndroidCAStore")
            keyStore.load(null, null)

            val pemBuilder = StringBuilder()
            var count = 0
            val aliases = keyStore.aliases()
            while (aliases.hasMoreElements()) {
                val alias = aliases.nextElement()
                if (!alias.startsWith("user:")) continue
                val cert = keyStore.getCertificate(alias) as? X509Certificate ?: continue
                val encoded = Base64.encodeToString(cert.encoded, Base64.NO_WRAP)
                pemBuilder.append("-----BEGIN CERTIFICATE-----\n")
                var idx = 0
                while (idx < encoded.length) {
                    val end = minOf(idx + 64, encoded.length)
                    pemBuilder.append(encoded, idx, end).append('\n')
                    idx = end
                }
                pemBuilder.append("-----END CERTIFICATE-----\n")
                count++
            }

            val outFile = File(context.filesDir, PEM_FILE_NAME)
            outFile.writeText(pemBuilder.toString(), Charsets.UTF_8)
            Os.setenv("WORKFORT_CA_BUNDLE", outFile.absolutePath, true)
            Log.i(TAG, "Exported $count user CA certificate(s) to ${outFile.absolutePath}")
        } catch (e: Exception) {
            Log.w(TAG, "Failed to export Android user CAs: ${e.message}", e)
        }
    }
}
