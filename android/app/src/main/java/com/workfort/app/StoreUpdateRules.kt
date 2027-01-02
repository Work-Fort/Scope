// SPDX-License-Identifier: Apache-2.0
package com.workfort.app

import org.json.JSONObject

/** What the shell shows of an update in Google Play (`web/shell/src/components/android-update-settings.tsx`). */
data class StoreUpdateState(
    val supported: Boolean,
    val available: Boolean = false,
    /** It only waits for a restart of the app. */
    val downloaded: Boolean = false,
    val availableVersionCode: Int? = null,
    /** For logs and support: the shell has a sentence of its own. */
    val error: String? = null,
) {
    fun json(): JSONObject = JSONObject()
        .put("supported", supported)
        .put("available", available)
        .put("downloaded", downloaded)
        // Null leaves the key out.
        .put("availableVersionCode", availableVersionCode)
        .put("error", error)
}

/**
 * Whether this is the newest version. [UNKNOWN] is never the same as up to date:
 * [StoreUpdateState.available] is false for both.
 */
enum class StoreCurrency { UNKNOWN, UP_TO_DATE, UPDATE_AVAILABLE }

/** What `StoreUpdate` decides, without Google's library. */
object StoreUpdateRules {
    enum class Step { RESTART, FLEXIBLE, IMMEDIATE, LISTING }

    /**
     * What a tap leads to. The app never downloads an update itself: without Google Play's own
     * sheet it is the app's page in the store.
     *
     * @param downloading the page in the store shows how far it is
     * @param interrupted an immediate update that the user left; only that type can go on
     */
    fun step(
        state: StoreUpdateState,
        downloading: Boolean = false,
        interrupted: Boolean = false,
        flexible: Boolean = false,
        immediate: Boolean = false,
    ): Step = when {
        state.downloaded -> Step.RESTART
        !state.available || downloading -> Step.LISTING
        interrupted && immediate -> Step.IMMEDIATE
        flexible -> Step.FLEXIBLE
        immediate -> Step.IMMEDIATE
        else -> Step.LISTING
    }

    /** The app's page in the store: in the Play Store app, else in the browser. */
    fun listings(appId: String): List<String> = listOf(
        "market://details?id=$appId",
        "https://play.google.com/store/apps/details?id=$appId",
    )

    /** [open] says whether something opened the address. */
    fun openListing(appId: String, open: (String) -> Boolean): Boolean = listings(appId).any(open)
}
