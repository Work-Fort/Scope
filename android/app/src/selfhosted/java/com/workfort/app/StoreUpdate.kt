// SPDX-License-Identifier: Apache-2.0
package com.workfort.app

import org.json.JSONObject

/** Updates through Google Play, which only builds for it have. */
@Suppress("UNUSED_PARAMETER")
object StoreUpdate {
    fun isSupported(): Boolean = false

    fun checkForUpdate(activity: MainActivity): JSONObject = StoreUpdateState(supported = false).json()

    fun startUpdate(activity: MainActivity, listing: Boolean) {}

    fun resumed(activity: MainActivity) {}
}
