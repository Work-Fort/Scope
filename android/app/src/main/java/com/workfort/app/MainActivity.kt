// SPDX-License-Identifier: Apache-2.0
package com.workfort.app

import android.annotation.SuppressLint
import android.content.Intent
import android.content.pm.ApplicationInfo
import android.graphics.Bitmap
import android.graphics.Color
import android.os.Bundle
import android.os.SystemClock
import android.text.format.DateFormat
import android.util.Log
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebStorage
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.activity.SystemBarStyle
import androidx.activity.enableEdgeToEdge
import androidx.appcompat.app.AppCompatActivity
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import org.json.JSONObject
import java.io.IOException
import java.lang.ref.WeakReference
import java.util.concurrent.Executors

/**
 * The window with the shell, which [GoHost] serves on a loopback address of this launch. The
 * page and Kotlin talk through Go ([HostCommands]) and window events, never through a
 * JavaScript interface.
 */
class MainActivity : AppCompatActivity() {
    private val worker = Executors.newSingleThreadExecutor()
    private lateinit var frame: FrameLayout
    private lateinit var camera: CameraPermission
    private lateinit var picker: FilePicker
    private lateinit var downloads: Downloads
    private lateinit var fullscreenVideo: FullscreenVideoHelper
    private lateinit var shellBack: ShellBackController
    private val statusRefresh = ServiceStatusRefresh(object : ServiceStatusRefresh.Host {
        override fun isServiceRunning() = SharkfinNotificationService.isRunning

        override fun canPost() = SharkfinNotificationService.canPostNotifications(this@MainActivity)

        override fun refreshStatus() = SharkfinNotificationService.refreshStatus(this@MainActivity)
    })
    private var webView: WebView? = null
    private var isDarkSystemBars = true
    private var lastOpenMs = 0L

    /** The shell has started in this WebView. */
    @Volatile private var pageWorked = false

    /** The page's address; empty until Go runs. */
    @Volatile private var origin = ""

    /** Where the page's Live Design previews are. */
    @Volatile private var previewOrigin = ""

    /** Guards what waits for the page. Once it [listens], it gets events instead. */
    private val pendingLock = Any()
    private var listens = false
    private var pendingCallbackUrl: String? = null
    private var pendingRoute: String? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        enableEdgeToEdge(SystemBarStyle.dark(Color.TRANSPARENT), SystemBarStyle.dark(Color.TRANSPARENT))
        super.onCreate(savedInstanceState)
        camera = CameraPermission(this) { origin }
        picker = FilePicker(this, camera)
        downloads = Downloads(this)
        frame = FrameLayout(this)
        ViewCompat.setOnApplyWindowInsetsListener(frame) { v, insets ->
            val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())
            val ime = insets.getInsets(WindowInsetsCompat.Type.ime())
            v.setPadding(bars.left, bars.top, bars.right, maxOf(bars.bottom, ime.bottom))
            WindowInsetsCompat.CONSUMED
        }
        setContentView(frame)
        applySystemBarTheme(isDark = true)

        // The callback added last goes first: fullscreen video, the shell's overlays, history.
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                val view = webView
                if (view?.canGoBack() == true) view.goBack() else moveTaskToBack(true)
            }
        })
        installShellBack()
        fullscreenVideo = FullscreenVideoHelper(this) { applySystemBarTheme(isDarkSystemBars) }

        // Recreated: the previous instance has handled the intent already.
        if (savedInstanceState == null) handleIncomingIntent(intent)
        LegacyDictationCleanup.run(this)
        current = WeakReference(this)
        openPage()
        HostAuth.sync(this)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        handleIncomingIntent(intent)
    }

    override fun onResume() {
        super.onResume()
        statusRefresh.onResume()
        StorePush.resumed()
        StoreUpdate.resumed(this)
        // Android doesn't tell when a tap took a notification away.
        MessageTray.sync(this)
        val is24 = DateFormat.is24HourFormat(this)
        dispatch("workfort:hour-cycle", JSONObject().put("hourCycle", if (is24) "h23" else "h12").put("is24Hour", is24))
        dispatchState()
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        statusRefresh.onPermissionResult(requestCode)
        dispatchState()
    }

    override fun onDestroy() {
        if (current?.get() === this) current = null
        picker.answer(null)
        fullscreenVideo.destroy()
        shellBack.destroy()
        downloads.close()
        worker.shutdown()
        closePage()
        super.onDestroy()
    }

    // ---- The page ---------------------------------------------------------------------------

    /** Opens the shell with a new single-use value, in a new WebView. */
    private fun openPage() {
        lastOpenMs = SystemClock.elapsedRealtime()
        pageWorked = false
        worker.execute {
            try {
                val boot = GoHost.request("bootstrap") as JSONObject
                runOnUiThread { if (!isDestroyed) showPage(boot) }
            } catch (e: IOException) {
                Log.e(TAG, "no page: ${e.message}")
                runOnUiThread { if (!isDestroyed) showMessage(getString(R.string.host_not_started), retry = true) }
            }
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun showPage(boot: JSONObject) {
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) {
            showMessage(getString(R.string.host_old_webview), retry = false)
            return
        }
        closePage()
        origin = boot.getString("origin")
        previewOrigin = boot.optString("preview_origin")
        val view = WebView(this)
        WebView.setWebContentsDebuggingEnabled(applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE != 0)
        view.setBackgroundColor(Color.TRANSPARENT)
        view.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            allowFileAccess = false
            allowContentAccess = false
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            mediaPlaybackRequiresUserGesture = false
            setGeolocationEnabled(false)
            setSupportZoom(false)
        }
        CookieManager.getInstance().setAcceptThirdPartyCookies(view, false)
        view.webViewClient = Page()
        view.webChromeClient = picker
        view.setDownloadListener { url, _, disposition, type, _ -> downloads.start(origin, url, disposition, type) }
        // The token goes to the main frame of this address only.
        WebViewCompat.addDocumentStartJavaScript(
            view,
            HostCommands.bootScript(boot.getString("token"), boot.getJSONArray("capabilities"), DateFormat.is24HourFormat(this)),
            setOf(origin),
        )
        frame.removeAllViews()
        frame.addView(view, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        webView = view
        fullscreenVideo.install(view)

        val open = { view.loadUrl("$origin/", mapOf(BOOT_HEADER to boot.getString("boot"))) }
        if (cleaned) return open()
        // Every launch has another address: what earlier ones stored is of no use to any page.
        cleaned = true
        WebStorage.getInstance().deleteAllData()
        CookieManager.getInstance().removeAllCookies { if (webView === view) open() }
    }

    private fun closePage() {
        synchronized(pendingLock) { listens = false }
        camera.drop()
        val old = webView ?: return
        webView = null
        frame.removeView(old)
        old.destroy()
    }

    /** The page is lost: its session with Go, or its process. Not over and over. */
    private fun reopenPage() {
        if (!pageWorked && SystemClock.elapsedRealtime() - lastOpenMs < REOPEN_MIN_MS) {
            closePage()
            showMessage(getString(R.string.host_not_started), retry = true)
        } else {
            openPage()
        }
    }

    private fun showMessage(text: String, retry: Boolean) {
        val color = if (isDarkSystemBars) Color.WHITE else Color.BLACK
        val content = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            val space = (24 * resources.displayMetrics.density).toInt()
            setPadding(space, space, space, space)
        }
        content.addView(TextView(this).apply {
            this.text = text
            textSize = 18f
            gravity = Gravity.CENTER
            setTextColor(color)
        })
        if (retry) {
            content.addView(
                Button(this).apply {
                    setText(R.string.host_retry)
                    isAllCaps = false
                    setOnClickListener { openPage() }
                },
                LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT),
            )
        }
        frame.removeAllViews()
        frame.addView(content)
    }

    private inner class Page : WebViewClient() {
        /** Also when the shell reloads itself: until it asks again, it hears nothing. */
        override fun onPageStarted(view: WebView, url: String, favicon: Bitmap?) {
            if (view === webView) synchronized(pendingLock) { listens = false }
        }

        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
            val url = request.url.toString()
            if (PageRules.isPreviewFrame(previewOrigin, url, request.isForMainFrame)) return false
            when (PageRules.navigation(origin, url, HostAuth.plainHttp)) {
                PageRules.Action.Load -> return false
                PageRules.Action.Download -> downloads.start(origin, url)
                PageRules.Action.Leave -> if (request.isForMainFrame) ExternalLinks.open(this@MainActivity, url)
                PageRules.Action.Refuse -> Log.w(TAG, "refused a ${request.url.scheme}: page")
            }
            return true
        }

        /** Go doesn't know the page's cookie, for example on a reload that sends the used value again. */
        override fun onReceivedHttpError(view: WebView, request: WebResourceRequest, response: WebResourceResponse) {
            if (view === webView && request.isForMainFrame && response.statusCode == 401) reopenPage()
        }

        override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
            if (view === webView && request.isForMainFrame) reopenPage()
        }

        override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
            Log.w(TAG, "the page's process ended")
            if (view === webView) reopenPage()
            return true
        }
    }

    // ---- What the page hears and asks -------------------------------------------------------

    /** Runs only in the shell: the WebView shows nothing else. Callable from any thread. */
    private fun dispatch(event: String, detail: Any) {
        val js = HostCommands.event(event, detail)
        runOnUiThread { webView?.evaluateJavascript(js, null) }
    }

    private fun dispatchState() {
        if (synchronized(pendingLock) { !listens } || worker.isShutdown) return
        worker.execute { dispatch(STATE_EVENT, HostCommands.state(this)) }
    }

    /** `android_state`: the page's first question. From now on it hears events. */
    fun takeState(): JSONObject {
        pageWorked = true
        val state = HostCommands.state(this)
        synchronized(pendingLock) {
            listens = true
            return state.put("pendingCallbackUrl", consumePendingCallbackUrl().orEmpty())
                .put("pendingRoute", consumePendingRoute().orEmpty())
        }
    }

    fun consumePendingCallbackUrl(): String? = synchronized(pendingLock) {
        pendingCallbackUrl.also { pendingCallbackUrl = null }
    }

    fun consumePendingRoute(): String? = synchronized(pendingLock) {
        pendingRoute.also { pendingRoute = null }
    }

    /** A link that the page's external-link handler gave to `open_external_url`. */
    fun openLink(url: String) = runOnUiThread {
        when (PageRules.leaving(url, HostAuth.plainHttp)) {
            PageRules.Action.Download -> downloads.start(origin, url)
            PageRules.Action.Leave -> ExternalLinks.open(this, url)
            else -> Log.w(TAG, "refused a link")
        }
    }

    /**
     * Handles a `workfort://auth/callback` or `workfort://open?route=…` intent once. Android
     * delivers the first intent again from Recents; that one is ignored.
     */
    private fun handleIncomingIntent(intent: Intent?) {
        if (intent == null || IncomingIntents.isReplayed(intent.flags)) return
        val data = intent.data ?: return
        if (data.scheme != "workfort") return
        intent.data = null
        when (data.host) {
            "auth" -> if (data.path?.startsWith("/callback") == true) {
                val url = data.toString()
                if (synchronized(pendingLock) { if (!listens) pendingCallbackUrl = url; listens }) {
                    dispatch("workfort:oidc-callback", url)
                }
            }
            "open" -> {
                CriticalRef.from(intent.extras)?.let { CriticalDismissReceiver.handled(it) }
                val route = data.getQueryParameter("route") ?: return
                if (synchronized(pendingLock) { if (!listens) pendingRoute = route; listens }) {
                    dispatch("workfort:open-route", route)
                }
            }
        }
    }

    private fun installShellBack() {
        val callback = object : OnBackPressedCallback(false) {
            override fun handleOnBackPressed() {
                shellBack.onBackPressed()
            }
        }
        shellBack = ShellBackController(object : ShellBackController.Host {
            override fun setBackHandlerEnabled(enabled: Boolean) {
                callback.isEnabled = enabled
            }

            override fun dispatchBackToPage() = dispatch(ShellBackController.BACK_EVENT, JSONObject())
        })
        onBackPressedDispatcher.addCallback(this, callback)
    }

    /** On while an overlay or the sidebar is open: Back closes it. */
    fun setBackInterceptEnabled(enabled: Boolean) {
        runOnUiThread { shellBack.setInterceptEnabled(enabled) }
    }

    fun applySystemBarTheme(isDark: Boolean) {
        runOnUiThread {
            isDarkSystemBars = isDark
            val background = if (isDark) Color.BLACK else Color.WHITE
            window.decorView.setBackgroundColor(background)
            findViewById<View>(android.R.id.content)?.setBackgroundColor(background)
            val controller = WindowCompat.getInsetsController(window, window.decorView)
            controller.isAppearanceLightStatusBars = !isDark
            controller.isAppearanceLightNavigationBars = !isDark
        }
    }

    fun showToast(text: String) {
        runOnUiThread { Toast.makeText(applicationContext, text, Toast.LENGTH_SHORT).show() }
    }

    companion object {
        private const val TAG = "MainActivity"
        private const val BOOT_HEADER = "X-Workfort-Boot"
        private const val STATE_EVENT = "workfort:android-state"
        private const val REOPEN_MIN_MS = 5_000L
        const val REQ_POST_NOTIFICATIONS = 1001

        /** Earlier launches' storage is gone. Once per process, as its address stays. */
        private var cleaned = false

        @Volatile private var current: WeakReference<MainActivity>? = null

        fun current(): MainActivity? = current?.get()

        /** Tells the shell, while it runs, that the number of open `sudo` requests changed. */
        fun sudoApprovalsChanged() {
            val activity = current() ?: return
            activity.dispatch("workfort:sudo-approvals", JSONObject(SudoApprovals.summary()))
        }

        /** Tells the shell, while it runs, that Google Play has downloaded an update. */
        fun storeUpdateChanged(state: StoreUpdateState) {
            current()?.dispatch("workfort:store-update", state.json())
        }

        /** Gives the shell, while it runs, the phone's state again. */
        fun stateChanged() {
            val activity = current() ?: return
            activity.runOnUiThread { activity.dispatchState() }
        }

        /** Whether the shell shows its light theme, for windows beside it. */
        fun isLight(): Boolean = current()?.isDarkSystemBars == false

        /**
         * A service refused the OIDC token: asks Go for another one, also when no page is open.
         * [service] doesn't matter, as they all take the same token.
         */
        @Suppress("UNUSED_PARAMETER")
        fun requestNotificationAuthRefresh(service: String): Boolean {
            HostAuth.refresh(WorkFortApp.instance ?: return false)
            return true
        }

        /** After a sign-in, while the user looks at the app. */
        fun askForNotifications() {
            val activity = current() ?: return
            val status = JSONObject(WorkFortJsBridge(activity).getServiceStatus())
            if (!status.optBoolean("notificationsGranted", true)) WorkFortJsBridge(activity).requestNotificationPermission()
        }
    }
}
