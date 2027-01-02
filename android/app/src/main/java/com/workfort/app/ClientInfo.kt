// SPDX-License-Identifier: Apache-2.0
package com.workfort.app

import android.content.Context
import android.os.Build
import org.json.JSONObject

/**
 * What Go tells the user's forts about this app (`go/scope/internal/presence`): its version and
 * where it came from, and nothing that names the phone. The page can't ask for it.
 */
object ClientInfo {
    private const val PLAY = "com.android.vending"

    /** May wait for Google Play, so not on the main thread. */
    fun read(context: Context): JSONObject = json(
        version = BuildConfig.VERSION_NAME,
        osVersion = Build.VERSION.RELEASE,
        channel = channel(installer(context), StoreUpdate.isSupported()),
        currency = StoreUpdate.currency(context),
        now = System.currentTimeMillis(),
    )

    fun json(version: String, osVersion: String?, channel: String?, currency: StoreCurrency, now: Long): JSONObject {
        val info = JSONObject()
            .put("version", version)
            .put("os_version", osVersion.orEmpty())
            .put("currency", currency.name.lowercase())
        if (channel != null) info.put("install_channel", channel)
        // Only an answer counts as a check.
        if (currency != StoreCurrency.UNKNOWN) info.put("checked_at", now)
        return info
    }

    /** Null: not known, such as a build for Google Play that something else installed. */
    fun channel(installer: String?, storeBuild: Boolean): String? = when {
        installer == PLAY -> "play-store"
        !storeBuild -> "apk"
        else -> null
    }

    private fun installer(context: Context): String? = try {
        val packages = context.packageManager
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            packages.getInstallSourceInfo(context.packageName).installingPackageName
        } else {
            @Suppress("DEPRECATION")
            packages.getInstallerPackageName(context.packageName)
        }
    } catch (_: Exception) {
        null
    }
}
