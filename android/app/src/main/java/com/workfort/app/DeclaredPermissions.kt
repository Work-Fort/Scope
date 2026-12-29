package com.workfort.app

import android.content.Context
import android.content.pm.PackageManager

/** Permissions in this build's manifest; Google Play builds leave some out (`src/play`). */
object DeclaredPermissions {
    /**
     * Whether the manifest names [permission], granted or not. `checkSelfPermission` won't do:
     * it reports REQUEST_INSTALL_PACKAGES as denied until the user allows it.
     */
    fun has(context: Context, permission: String): Boolean {
        val info = context.packageManager.getPackageInfo(context.packageName, PackageManager.GET_PERMISSIONS)
        return info.requestedPermissions?.contains(permission) == true
    }
}
