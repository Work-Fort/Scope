package com.workfort.app

import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.os.Bundle
import android.text.format.DateFormat
import android.view.View
import android.webkit.WebView
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.activity.SystemBarStyle
import androidx.activity.enableEdgeToEdge
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import org.json.JSONObject
import java.lang.ref.WeakReference

class MainActivity : TauriActivity() {
    private var webView: WebView? = null
    private var fullscreenVideo: FullscreenVideoHelper? = null
    private var shellBack: ShellBackController? = null
    private var shellBackCallback: OnBackPressedCallback? = null
    private var isDarkSystemBars = true
    @Volatile private var pendingCallbackUrl: String? = null
    @Volatile private var pendingRoute: String? = null
    lateinit var whisperDictation: WhisperDictationManager
        private set

    override fun onCreate(savedInstanceState: Bundle?) {
        UserCaExporter.exportUserCasToEnv(this)
        whisperDictation = WhisperDictationManager(this) { eventName, jsonPayload ->
            dispatchJsonEventToWebView(eventName, jsonPayload)
        }
        enableEdgeToEdge(
            statusBarStyle = SystemBarStyle.dark(Color.TRANSPARENT),
            navigationBarStyle = SystemBarStyle.dark(Color.TRANSPARENT),
        )
        super.onCreate(savedInstanceState)

        val contentView = findViewById<View>(android.R.id.content)
        applySystemBarTheme(isDark = true)
        ViewCompat.setOnApplyWindowInsetsListener(contentView) { v, insets ->
            val sysBars = insets.getInsets(
                WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout(),
            )
            val ime = insets.getInsets(WindowInsetsCompat.Type.ime())
            v.setPadding(
                sysBars.left,
                sysBars.top,
                sysBars.right,
                maxOf(sysBars.bottom, ime.bottom),
            )
            WindowInsetsCompat.CONSUMED
        }
        ViewCompat.requestApplyInsets(contentView)

        // Recreated after a configuration change or process death: the launch
        // intent was already handled by the previous instance.
        if (savedInstanceState == null) handleIncomingIntent(intent)

        if (SecureSessionStore(this).load() != null && !SharkfinNotificationService.isRunning) {
            SharkfinNotificationService.start(this)
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        handleIncomingIntent(intent)
    }

    override fun onResume() {
        super.onResume()
        dispatchHourCycleToWebView()
    }

    override fun onRequestPermissionsResult(
        requestCode: Int,
        permissions: Array<out String>,
        grantResults: IntArray,
    ) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode == REQ_RECORD_AUDIO) {
            val granted = grantResults.isNotEmpty() &&
                grantResults[0] == PackageManager.PERMISSION_GRANTED
            whisperDictation.onPermissionResult(granted)
        }
    }

    override fun onDestroy() {
        if (current?.get() === this) current = null
        fullscreenVideo?.destroy()
        fullscreenVideo = null
        shellBack?.destroy()
        shellBack = null
        shellBackCallback?.remove()
        shellBackCallback = null
        whisperDictation.shutdown()
        super.onDestroy()
    }

    override fun onWebViewCreate(webView: WebView) {
        super.onWebViewCreate(webView)
        this.webView = webView
        current = WeakReference(this)
        webView.settings.setSupportZoom(false)
        webView.settings.builtInZoomControls = false
        webView.settings.displayZoomControls = false
        webView.addJavascriptInterface(WorkFortJsBridge(this), "WorkFortAndroid")
        // OnBackPressedDispatcher runs the most recently added enabled callback
        // first: wry's (added in `super`) is lowest, the shell's overlays and
        // sidebar come next, and fullscreen video (added below) wins.
        if (shellBack == null) installShellBack()
        if (fullscreenVideo == null) {
            fullscreenVideo = FullscreenVideoHelper(this) { applySystemBarTheme(isDarkSystemBars) }
        }
        fullscreenVideo?.install(webView)
    }

    private fun installShellBack() {
        val callback = object : OnBackPressedCallback(false) {
            override fun handleOnBackPressed() {
                shellBack?.onBackPressed()
            }
        }
        shellBackCallback = callback
        shellBack = ShellBackController(object : ShellBackController.Host {
            override fun setBackHandlerEnabled(enabled: Boolean) {
                callback.isEnabled = enabled
            }

            override fun dispatchBackToPage() {
                // Never `webView.goBack()`: the page closes its top overlay.
                val wv = webView ?: return
                val js = "window.dispatchEvent(new CustomEvent('${ShellBackController.BACK_EVENT}'));"
                wv.post { wv.evaluateJavascript(js, null) }
            }
        })
        onBackPressedDispatcher.addCallback(this, callback)
    }

    /** Called from the page (any thread) while an overlay or the sidebar is open. */
    fun setBackInterceptEnabled(enabled: Boolean) {
        runOnUiThread { shellBack?.setInterceptEnabled(enabled) }
    }

    fun applySystemBarTheme(isDark: Boolean) {
        runOnUiThread {
            isDarkSystemBars = isDark
            val bgColor = if (isDark) Color.BLACK else Color.WHITE
            window.decorView.setBackgroundColor(bgColor)
            findViewById<View>(android.R.id.content)?.setBackgroundColor(bgColor)
            val controller = WindowCompat.getInsetsController(window, window.decorView)
            controller.isAppearanceLightStatusBars = !isDark
            controller.isAppearanceLightNavigationBars = !isDark
        }
    }

    /**
     * Opens a link that leaves the app in the system browser or handler. Called
     * from Rust (`external_links.rs`) after its link rules allowed it.
     */
    fun openExternalUrl(url: String) {
        runOnUiThread { ExternalLinks.open(this, url) }
    }

    // Download reports from Rust (`media_download.rs`); see MediaDownloadCenter.
    // String arguments only (android_bridge.rs); an empty total means unknown.

    fun downloadStarted(id: String) = MediaDownloadCenter.started(this, id)

    fun downloadNamed(id: String, name: String) = MediaDownloadCenter.named(this, id, name)

    fun downloadProgress(id: String, downloaded: String, total: String) =
        MediaDownloadCenter.progress(this, id, downloaded.toLongOrNull() ?: 0L, total.toLongOrNull())

    /** The file is complete in the cache: move it to Downloads and say so. */
    fun downloadFinished(id: String, path: String, contentType: String) =
        MediaDownloadCenter.finished(this, id, path, contentType)

    fun downloadFailed(id: String, name: String, reason: String, retryable: String) =
        MediaDownloadCenter.failed(this, id, name, reason, retryable == "true")

    fun downloadCancelled(id: String) = MediaDownloadCenter.cancelled(this, id)

    /** Shows a short toast; callable from any thread (and from Rust). */
    fun showToast(text: String) {
        runOnUiThread { Toast.makeText(applicationContext, text, Toast.LENGTH_SHORT).show() }
    }

    fun consumePendingCallbackUrl(): String? {
        val current = pendingCallbackUrl
        pendingCallbackUrl = null
        return current
    }

    fun consumePendingRoute(): String? {
        val current = pendingRoute
        pendingRoute = null
        return current
    }

    /**
     * Handles a `workfort://auth/callback` or `workfort://open?route=…` intent
     * once. Relaunches from Recents (`FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY`)
     * carry the original launch intent and are ignored, and the consumed data
     * is cleared, so a crash, process kill or configuration change never
     * replays an old notification route.
     */
    private fun handleIncomingIntent(intent: Intent?) {
        if (intent == null || IncomingIntents.isReplayed(intent.flags)) return
        val data = intent.data ?: return
        if (data.scheme != "workfort") return
        intent.data = null

        when (data.host) {
            "auth" -> {
                if (data.path?.startsWith("/callback") == true) {
                    val fullUrl = data.toString()
                    pendingCallbackUrl = fullUrl
                    dispatchEventToWebView("workfort:oidc-callback", fullUrl)
                }
            }
            "open" -> {
                val route = data.getQueryParameter("route") ?: return
                // Kept until the page takes it: a page that isn't loaded yet
                // misses the event and reads it with consumePendingRoute(). A
                // mounted shell handles the event and consumes it right away
                // (listenOpenRoute), so a later shell reload can't replay it.
                pendingRoute = route
                dispatchEventToWebView("workfort:open-route", route)
            }
        }
    }

    private fun dispatchHourCycleToWebView() {
        val wv = webView ?: return
        val is24 = DateFormat.is24HourFormat(this)
        val hourCycle = if (is24) "h23" else "h12"
        val js =
            "window.__WORKFORT_HOUR_CYCLE__ = '$hourCycle';" +
            "if (document.documentElement) { document.documentElement.dataset.hourCycle = '$hourCycle'; }" +
            "window.dispatchEvent(new CustomEvent('workfort:hour-cycle', { detail: { hourCycle: '$hourCycle', is24Hour: $is24 } }));"
        wv.post { wv.evaluateJavascript(js, null) }
    }

    private fun dispatchEventToWebView(eventName: String, detailValue: String) {
        val wv = webView ?: return
        val quoted = JSONObject.quote(detailValue)
        val js = "window.dispatchEvent(new CustomEvent('$eventName', { detail: $quoted }));"
        wv.post { wv.evaluateJavascript(js, null) }
    }

    private fun dispatchJsonEventToWebView(eventName: String, jsonPayload: String) {
        val wv = webView ?: return
        val js = "window.dispatchEvent(new CustomEvent('$eventName', { detail: $jsonPayload }));"
        wv.post { wv.evaluateJavascript(js, null) }
    }

    companion object {
        const val REQ_POST_NOTIFICATIONS = 1001
        const val REQ_RECORD_AUDIO = 1002

        /** Window event asking the shell to hand a refreshed OIDC token to the notification service. */
        const val NOTIFICATION_AUTH_EVENT = "workfort:android-notification-auth"

        /** The activity whose WebView hosts the shell, while it is alive. */
        @Volatile private var current: WeakReference<MainActivity>? = null

        /**
         * Asks the running shell for a refreshed OIDC token (it answers through
         * `WorkFortAndroid.setNotificationAuth`). Returns `false` when no shell runs:
         * the shell then hands fresh credentials the next time it starts.
         */
        fun requestNotificationAuthRefresh(service: String): Boolean {
            val activity = current?.get() ?: return false
            if (activity.webView == null) return false
            activity.dispatchEventToWebView(NOTIFICATION_AUTH_EVENT, service)
            return true
        }
    }
}
