// SPDX-License-Identifier: Apache-2.0
package com.workfort.app

import android.content.Context

/** Push through Firebase, which only builds for Google Play have. The connections do it all here. */
@Suppress("UNUSED_PARAMETER")
object StorePush {
    const val AVAILABLE = false

    fun start(app: Context) {}

    fun accountsChanged() {}

    fun directChanged() {}

    fun resumed() {}

    fun left() {}

    /** The connection does it, so it stays. */
    fun covered(): Boolean = false

    fun coverage(): List<PushWakes.Coverage> = emptyList()

    fun disconnecting(): Boolean = false

    fun retry() {}
}
