// SPDX-License-Identifier: Apache-2.0
package com.workfort.app

import org.json.JSONArray
import org.json.JSONObject

/**
 * The page's commands that Kotlin answers (`docs/frontend/host-bridge.md`). They come through
 * Go's `POST /_host/invoke`, which checks who asks; the WebView has no JavaScript interface.
 *
 * The services' interfaces run in the same page. So nothing here approves, signs, or returns a
 * token: `sudo` requests and hardware keys only get their native window opened.
 *
 * [WorkFortJsBridge] is an ordinary class here, not a JavaScript interface.
 */
object HostCommands {
    fun run(command: String, args: JSONObject): Any? {
        val activity = MainActivity.current() ?: throw HostAnswer.Refused("WorkFort is not open.")
        val bridge = WorkFortJsBridge(activity)
        when (command) {
            "android_state" -> return activity.takeState()
            "open_url" -> activity.openLink(args.getString("url"))
            "android_open_custom_tab" -> {
                val url = args.getString("url")
                if (!PageRules.isWeb(url)) throw HostAnswer.Refused("Only web pages can be opened.")
                bridge.openCustomTab(url)
            }
            "android_sudo_open" -> bridge.openSudoApprovals(args.getString("view"))
            "android_hardware_key_open" -> bridge.openHardwareKeyRequest(args.getString("id"))
            "android_hardware_key_status" -> return bridge.getHardwareKeyStatus(args.getString("id"))
            "android_notification_permission" -> bridge.requestNotificationPermission()
            "android_battery_exemption" -> bridge.requestBatteryOptimizationExemption()
            "android_push_retry" -> StorePush.retry()
            "android_store_update_check" -> return StoreUpdate.checkForUpdate(activity)
            "android_store_update_open" -> StoreUpdate.startUpdate(activity, listing = args.optBoolean("listing"))
            "android_notification_preferences_set" -> {
                bridge.setNotificationPreferences(args.getJSONObject("preferences").toString())
                return state(activity)
            }
            "android_critical_dismiss" ->
                bridge.dismissCriticalNotification(args.getString("service"), args.getString("sourceId"))
            "android_sounds_set" ->
                return bridge.setNotificationSounds(args.getString("service"), args.getJSONObject("sounds").toString())
            "android_sound_mode" -> bridge.setNotificationSoundMode(args.getString("service"), args.getString("mode"))
            "android_sounds_retain" -> bridge.retainNotificationSoundServices(args.getJSONArray("services").toString())
            "android_system_bars" -> bridge.setSystemBarTheme(args.getBoolean("dark"))
            "android_back_intercept" -> bridge.setBackInterceptEnabled(args.getBoolean("enabled"))
            else -> throw HostAnswer.Refused("This version of the app can't do that.")
        }
        return null
    }

    /** What the shell shows of the phone. The page gets it at its start and after each change. */
    fun state(activity: MainActivity): JSONObject {
        val bridge = WorkFortJsBridge(activity)
        val services = SecureSessionStore(activity).loadNotificationServices().map { it.name } + "sharkfin"
        return JSONObject()
            .put("status", JSONObject(bridge.getServiceStatus()))
            .put("notificationPreferences", JSONObject(bridge.getNotificationPreferences()))
            .put("sudo", JSONObject(bridge.getSudoSummary()))
            .put("is24Hour", bridge.is24HourFormat())
            .put("storeUpdatesSupported", StoreUpdate.isSupported())
            .put("soundSources", JSONObject(services.associateWith(bridge::getNotificationSoundSource)))
    }

    /** The object of `web/shell/src/lib/host.ts`, set before the page's own scripts run. */
    fun bootScript(token: String, capabilities: JSONArray, is24Hour: Boolean): String {
        val host = JSONObject()
            .put("version", 1)
            .put("transport", "loopback")
            .put("platform", "android")
            .put("token", token)
            .put("capabilities", capabilities)
            .put("hourCycle", if (is24Hour) "h23" else "h12")
        return "if (window === window.top) { window.__WORKFORT_HOST__ = ${script(host)}; }"
    }

    fun event(name: String, detail: Any): String =
        "window.dispatchEvent(new CustomEvent(${JSONObject.quote(name)}, { detail: ${script(detail)} }));"

    /** JSON as JavaScript source: old engines take these two for line ends. */
    private fun script(value: Any): String =
        (if (value is String) JSONObject.quote(value) else value.toString())
            .replace("\u2028", "\\u2028").replace("\u2029", "\\u2029")
}
