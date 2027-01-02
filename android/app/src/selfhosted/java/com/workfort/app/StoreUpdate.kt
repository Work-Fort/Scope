// SPDX-License-Identifier: Apache-2.0
package com.workfort.app

import android.content.Context
import org.json.JSONObject

/** Updates through Google Play, which only builds for it have. */
@Suppress("UNUSED_PARAMETER")
object StoreUpdate {
    fun isSupported(): Boolean = false

    fun checkForUpdate(activity: MainActivity): JSONObject = StoreUpdateState(supported = false).json()

    /** Nobody looks for a newer version of this build. */
    fun currency(context: Context): StoreCurrency = StoreCurrency.UNKNOWN

    fun startUpdate(activity: MainActivity, listing: Boolean) {}

    fun resumed(activity: MainActivity) {}
}
