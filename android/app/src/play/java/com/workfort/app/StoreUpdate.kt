// SPDX-License-Identifier: Apache-2.0
package com.workfort.app

import android.annotation.SuppressLint
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.util.Log
import com.google.android.gms.tasks.Tasks
import com.google.android.play.core.appupdate.AppUpdateInfo
import com.google.android.play.core.appupdate.AppUpdateManager
import com.google.android.play.core.appupdate.AppUpdateManagerFactory
import com.google.android.play.core.appupdate.AppUpdateOptions
import com.google.android.play.core.install.InstallException
import com.google.android.play.core.install.model.ActivityResult
import com.google.android.play.core.install.model.AppUpdateType
import com.google.android.play.core.install.model.InstallStatus
import com.google.android.play.core.install.model.UpdateAvailability
import org.json.JSONObject
import java.util.concurrent.ExecutionException
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException

/**
 * Updates through Google Play's In-App Updates, on every track. In builds for Google Play only.
 * Google Play downloads and installs them; the app itself never does.
 */
@SuppressLint("StaticFieldLeak") // the application's context
object StoreUpdate {
    private const val TAG = "StoreUpdate"
    private const val WAIT_S = 10L

    private var manager: AppUpdateManager? = null

    fun isSupported(): Boolean = true

    /** Waits for Google Play, so not on the main thread. */
    fun checkForUpdate(activity: MainActivity): JSONObject = try {
        state(ask(activity)).json()
    } catch (e: Exception) {
        val error = reason(e)
        Log.w(TAG, "not checked: $error")
        StoreUpdateState(supported = true, error = error).json()
    }

    /** Waits for Google Play, so not on the main thread. Without an answer it is unknown. */
    fun currency(context: Context): StoreCurrency = try {
        val info = ask(context)
        when {
            state(info).available -> StoreCurrency.UPDATE_AVAILABLE
            info.updateAvailability() == UpdateAvailability.UPDATE_NOT_AVAILABLE -> StoreCurrency.UP_TO_DATE
            else -> StoreCurrency.UNKNOWN
        }
    } catch (e: Exception) {
        Log.w(TAG, "not checked: ${reason(e)}")
        StoreCurrency.UNKNOWN
    }

    /**
     * Restarts into a downloaded update, or opens Google Play's own sheet for it. [listing] is the
     * user's wish for the app's page in the store, which is also what everything else falls back to.
     * Waits for Google Play, so not on the main thread.
     */
    fun startUpdate(activity: MainActivity, listing: Boolean) {
        if (listing) return openListing(activity)
        // Asked again each time: one answer starts one update only.
        val info = try {
            ask(activity)
        } catch (e: Exception) {
            Log.w(TAG, "no update sheet: ${reason(e)}")
            return openListing(activity)
        }
        val step = StoreUpdateRules.step(
            state(info),
            downloading = info.installStatus() in listOf(InstallStatus.PENDING, InstallStatus.DOWNLOADING, InstallStatus.INSTALLING),
            interrupted = info.updateAvailability() == UpdateAvailability.DEVELOPER_TRIGGERED_UPDATE_IN_PROGRESS,
            flexible = info.isUpdateTypeAllowed(AppUpdateType.FLEXIBLE),
            immediate = info.isUpdateTypeAllowed(AppUpdateType.IMMEDIATE),
        )
        when (step) {
            StoreUpdateRules.Step.RESTART -> manager(activity).completeUpdate().addOnFailureListener { failed(activity, it) }
            StoreUpdateRules.Step.FLEXIBLE -> openSheet(activity, info, AppUpdateType.FLEXIBLE)
            StoreUpdateRules.Step.IMMEDIATE -> openSheet(activity, info, AppUpdateType.IMMEDIATE)
            StoreUpdateRules.Step.LISTING -> openListing(activity)
        }
    }

    /** An update may have finished its download while the app was away. */
    fun resumed(activity: MainActivity) {
        manager(activity).appUpdateInfo.addOnSuccessListener { info ->
            val state = state(info)
            if (state.downloaded) MainActivity.storeUpdateChanged(state)
        }
    }

    @Synchronized
    private fun manager(context: Context): AppUpdateManager = manager
        ?: AppUpdateManagerFactory.create(context.applicationContext).also { created ->
            created.registerListener { install ->
                if (install.installStatus() == InstallStatus.DOWNLOADED) {
                    MainActivity.storeUpdateChanged(StoreUpdateState(supported = true, available = true, downloaded = true))
                }
            }
            manager = created
        }

    private fun ask(context: Context): AppUpdateInfo = Tasks.await(manager(context).appUpdateInfo, WAIT_S, TimeUnit.SECONDS)

    private fun state(info: AppUpdateInfo): StoreUpdateState {
        val downloaded = info.installStatus() == InstallStatus.DOWNLOADED
        val available = downloaded || info.updateAvailability() in
            listOf(UpdateAvailability.UPDATE_AVAILABLE, UpdateAvailability.DEVELOPER_TRIGGERED_UPDATE_IN_PROGRESS)
        return StoreUpdateState(
            supported = true,
            available = available,
            downloaded = downloaded,
            availableVersionCode = if (available) info.availableVersionCode() else null,
        )
    }

    private fun openSheet(activity: MainActivity, info: AppUpdateInfo, type: Int) = activity.runOnUiThread {
        try {
            manager(activity).startUpdateFlow(info, activity, AppUpdateOptions.defaultOptions(type))
                // A user who says no has answered. Only a failure leads on to the store.
                .addOnSuccessListener { if (it == ActivityResult.RESULT_IN_APP_UPDATE_FAILED) openListing(activity) }
                .addOnFailureListener { failed(activity, it) }
        } catch (e: Exception) {
            failed(activity, e)
        }
    }

    private fun failed(activity: MainActivity, e: Exception) {
        Log.w(TAG, "not updated: ${reason(e)}")
        openListing(activity)
    }

    private fun openListing(activity: MainActivity) = activity.runOnUiThread {
        val opened = StoreUpdateRules.openListing(BuildConfig.APPLICATION_ID) { address ->
            try {
                activity.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(address)))
                true
            } catch (_: ActivityNotFoundException) {
                false
            }
        }
        if (!opened) Log.w(TAG, "nothing opens the app's page in the store")
    }

    private fun reason(e: Exception): String {
        val cause = (e as? ExecutionException)?.cause ?: e
        return when (cause) {
            is InstallException -> "play_${cause.errorCode}"
            is TimeoutException -> "timeout"
            else -> cause.javaClass.simpleName
        }
    }
}
