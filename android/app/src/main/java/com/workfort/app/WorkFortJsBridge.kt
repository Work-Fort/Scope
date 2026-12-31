package com.workfort.app

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.PowerManager
import android.provider.Settings
import android.text.format.DateFormat
import android.widget.Toast
import androidx.browser.customtabs.CustomTabsIntent
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat
import org.json.JSONArray
import org.json.JSONObject

/**
 * JS bridge (`window.WorkFortAndroid`) connecting Scope's WebView to Android Custom Tabs,
 * background notification foreground service, and battery/notification permissions.
 */
class WorkFortJsBridge(private val activity: MainActivity) {
    fun openCustomTab(url: String) {
        activity.runOnUiThread {
            val uri = Uri.parse(url)
            try {
                val customTabsIntent = CustomTabsIntent.Builder().build()
                val hasChrome = try {
                    activity.packageManager.getApplicationInfo("com.android.chrome", 0).enabled
                } catch (_: Exception) {
                    false
                }
                if (hasChrome) {
                    customTabsIntent.intent.setPackage("com.android.chrome")
                }
                customTabsIntent.launchUrl(activity, uri)
            } catch (_: Exception) {
                try {
                    CustomTabsIntent.Builder().build().launchUrl(activity, uri)
                } catch (_: Exception) {
                    activity.startActivity(Intent(Intent.ACTION_VIEW, uri))
                }
            }
        }
    }

    fun startNotificationService(serverUrl: String, sessionToken: String, fortName: String) {
        if (serverUrl.isBlank() || sessionToken.isBlank()) return
        SecureSessionStore(activity).save(serverUrl, fortName.ifBlank { "default" }, sessionToken)
        SharkfinNotificationService.start(activity)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            ContextCompat.checkSelfPermission(activity, Manifest.permission.POST_NOTIFICATIONS) !=
            PackageManager.PERMISSION_GRANTED
        ) {
            requestNotificationPermission()
        }
    }

    /**
     * Hands the fort's OIDC access token and the services advertising a
     * `notification_path` (JSON array of `{name, base_url, notification_path}`) to the
     * notification service, which keeps one stream per service besides Sharkfin's.
     * The shell calls it after `startNotificationService` and whenever the service
     * asks for a refreshed token (`workfort:android-notification-auth`).
     */
    fun setNotificationAuth(oidcToken: String, servicesJson: String) {
        val store = SecureSessionStore(activity)
        if (store.load() == null) return
        val services = FortNotificationStreams.parseServices(servicesJson)
        store.saveNotificationAuth(oidcToken, FortNotificationStreams.servicesToJson(services))
        SharkfinNotificationService.updateAuth(activity)
        SudoApprovals.authChanged(activity)
    }

    fun stopNotificationService() {
        SecureSessionStore(activity).clearToken()
        SharkfinNotificationService.stop(activity)
        SudoApprovals.authChanged(activity)
    }

    /**
     * How many `sudo` requests wait, as `SudoSummary` in `web/shell/src/sudo/api.ts`. The
     * services' interfaces run in this WebView too, so it gets no more than the number:
     * showing and answering them is up to [SudoApprovalActivity].
     */
    fun getSudoSummary(): String = SudoApprovals.summary()

    /** Opens the window for `sudo` requests, with the `list`, this phone's key (`device`) or the fixed `jobs`. */
    fun openSudoApprovals(view: String) {
        activity.runOnUiThread {
            val target = when (view) {
                "device" -> SudoView.Device
                "jobs" -> SudoView.Jobs
                else -> SudoView.List
            }
            activity.startActivity(SudoApprovalActivity.intent(activity, target))
        }
    }

    /**
     * Shows a hardware-key request in [HardwareKeyActivity]. The services' interfaces run in
     * this WebView too, so all they can pass is an ID, and all they can read is one word.
     */
    fun openHardwareKeyRequest(requestId: String) {
        activity.runOnUiThread { activity.startActivity(HardwareKeyActivity.intent(activity, requestId)) }
    }

    fun getHardwareKeyStatus(requestId: String): String = HardwareKeyNative.statusOf(activity, requestId)

    fun getServiceStatus(): String {
        val store = SecureSessionStore(activity)
        val pm = activity.getSystemService(PowerManager::class.java)
        val batteryIgnored = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M && pm != null) {
            pm.isIgnoringBatteryOptimizations(activity.packageName)
        } else {
            true
        }
        val notificationsGranted = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            ContextCompat.checkSelfPermission(activity, Manifest.permission.POST_NOTIFICATIONS) ==
                PackageManager.PERMISSION_GRANTED
        } else {
            true
        }

        val notifPrefs = NotificationPreferencesStore(activity)
        val currentPrefs = notifPrefs.load()
        val suppressionReason = notifPrefs.suppressionReasonNow()

        return JSONObject().apply {
            put("isAndroid", true)
            put("running", SharkfinNotificationService.isRunning)
            put("connected", SharkfinNotificationService.isConnected)
            put("lastNotificationId", store.getLastNotificationId())
            put("lastError", SharkfinNotificationService.lastError ?: JSONObject.NULL)
            put(
                "streams",
                JSONObject().apply {
                    SharkfinNotificationService.streamStatus.forEach { (name, connected) -> put(name, connected) }
                },
            )
            put("pushAvailable", StorePush.AVAILABLE)
            put("directNotifications", currentPrefs.directNotifications)
            put("pushDisconnecting", StorePush.disconnecting())
            // Whether notifications come only while the app is open or connected, by fort.
            put("persistent", SharkfinNotificationService.mode == ConnectionMode.ALWAYS)
            put(
                "pushCoverage",
                JSONArray(
                    StorePush.coverage().map {
                        JSONObject().put("fort", it.account.key.fort).put("label", it.account.label).put("main", it.account.main)
                            .put("chat", it.chat).put("approvals", it.approvals)
                    },
                ),
            )
            put("batteryOptimizationIgnored", batteryIgnored)
            put("notificationsGranted", notificationsGranted)
            put("muted", currentPrefs.muted)
            put("quietHoursEnabled", currentPrefs.quietHoursEnabled)
            put("suppressedNow", suppressionReason != null)
            put("suppressionReason", suppressionReason ?: JSONObject.NULL)
        }.toString()
    }

    fun getNotificationPreferences(): String = NotificationPreferencesStore(activity).toJson()

    fun setNotificationPreferences(json: String): String {
        val store = NotificationPreferencesStore(activity)
        val before = store.load()
        val now = store.updateFromJson(json)
        SharkfinNotificationService.refreshStatus(activity)
        if (now.directNotifications != before.directNotifications) {
            StorePush.directChanged()
            NotificationConnection.update(activity)
        }
        return store.toJson()
    }

    /**
     * The shell's critical notification of `service`'s message `sourceId` was opened, dismissed
     * or read: removes it from the tray and stops its reminders.
     */
    fun dismissCriticalNotification(service: String, sourceId: String) {
        val id = sourceId.trim().toLongOrNull()?.takeIf { it > 0L } ?: return
        SharkfinNotificationService.dismissCritical(activity, service, id)
    }

    /** Stamp of the notification sounds last stored for `service` (`""` when none). */
    fun getNotificationSoundSource(service: String): String =
        NotificationSoundStore(activity).source(service)

    /**
     * Stores `service`'s validated notification sounds and per-app mode, and
     * rotates its notification channels (see `NotificationSoundStore.apply`).
     */
    fun setNotificationSounds(service: String, json: String): Boolean {
        if (service.isBlank()) return false
        return NotificationSoundStore(activity).apply(service, json)
    }

    /** Sets `service`'s sound mode: `app`, `system` or `muted`. */
    fun setNotificationSoundMode(service: String, mode: String) {
        if (service.isBlank()) return
        NotificationSoundStore(activity).setMode(service, mode)
    }

    /** Drops sounds and channels of every service not in the JSON array of names. */
    fun retainNotificationSoundServices(json: String) {
        val names = runCatching { JSONArray(json) }.getOrNull() ?: return
        NotificationSoundStore(activity).retain(names)
    }

    /**
     * Asks to exempt the app from battery optimization. Without the permission for that
     * question (Google Play builds) Android ignores it silently, so the app opens the
     * system's list instead, where the user picks the app.
     */
    fun requestBatteryOptimizationExemption() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) return
        activity.runOnUiThread {
            val canAsk = DeclaredPermissions.has(activity, Manifest.permission.REQUEST_IGNORE_BATTERY_OPTIMIZATIONS)
            if (canAsk) {
                val ask = Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS)
                    .setData(Uri.parse("package:${activity.packageName}"))
                if (tryStart(ask)) return@runOnUiThread
            }
            if (tryStart(Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS))) {
                val app = activity.applicationInfo.loadLabel(activity.packageManager)
                Toast.makeText(activity, "Show all apps, then choose $app", Toast.LENGTH_LONG).show()
            } else {
                // Some devices have no such list; the app's own page leads to its battery settings.
                tryStart(
                    Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS)
                        .setData(Uri.parse("package:${activity.packageName}")),
                )
            }
        }
    }

    private fun tryStart(intent: Intent): Boolean = try {
        activity.startActivity(intent)
        true
    } catch (_: Exception) {
        false
    }

    fun requestNotificationPermission() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return
        activity.runOnUiThread {
            ActivityCompat.requestPermissions(
                activity,
                arrayOf(Manifest.permission.POST_NOTIFICATIONS),
                MainActivity.REQ_POST_NOTIFICATIONS,
            )
        }
    }

    fun setSystemBarTheme(isDark: Boolean) {
        activity.applySystemBarTheme(isDark)
    }

    fun is24HourFormat(): Boolean = DateFormat.is24HourFormat(activity)

    fun consumePendingCallbackUrl(): String = activity.consumePendingCallbackUrl() ?: ""

    fun consumePendingRoute(): String = activity.consumePendingRoute() ?: ""

    /**
     * The page turns this on while a shell overlay or the mobile sidebar is
     * open, so Back closes it (`workfort:android-back`) instead of navigating.
     */
    fun setBackInterceptEnabled(enabled: Boolean) {
        activity.setBackInterceptEnabled(enabled)
    }
}
