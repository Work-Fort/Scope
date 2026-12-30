// SPDX-License-Identifier: Apache-2.0
package com.workfort.app

import android.content.Context

/** Push through Firebase, which only builds for Google Play have. The connections do it all here. */
@Suppress("UNUSED_PARAMETER")
object StorePush {
    fun start(app: Context) {}

    fun accountsChanged() {}

    fun resumed() {}

    fun disconnecting(): Boolean = false

    fun retry() {}
}
