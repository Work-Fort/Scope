package com.workfort.app

import android.content.Intent
import android.os.Bundle
import android.view.View
import android.webkit.WebView
import androidx.activity.enableEdgeToEdge
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import org.json.JSONObject

class MainActivity : TauriActivity() {
    private var webView: WebView? = null
    @Volatile private var pendingCallbackUrl: String? = null
    @Volatile private var pendingRoute: String? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        UserCaExporter.exportUserCasToEnv(this)
        enableEdgeToEdge()
        super.onCreate(savedInstanceState)

        val contentView = findViewById<View>(android.R.id.content)
        ViewCompat.setOnApplyWindowInsetsListener(contentView) { v, insets ->
            val imeBottom = insets.getInsets(WindowInsetsCompat.Type.ime()).bottom
            val navBottom = insets.getInsets(WindowInsetsCompat.Type.navigationBars()).bottom
            val bottomPadding = if (imeBottom > navBottom) imeBottom - navBottom else 0
            v.setPadding(0, 0, 0, bottomPadding)
            insets
        }

        handleIncomingIntent(intent)

        if (SecureSessionStore(this).load() != null && !SharkfinNotificationService.isRunning) {
            SharkfinNotificationService.start(this)
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        handleIncomingIntent(intent)
    }

    override fun onWebViewCreate(webView: WebView) {
        super.onWebViewCreate(webView)
        this.webView = webView
        webView.addJavascriptInterface(WorkFortJsBridge(this), "WorkFortAndroid")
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

    private fun handleIncomingIntent(intent: Intent?) {
        val data = intent?.data ?: return
        if (data.scheme != "workfort") return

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
                pendingRoute = route
                dispatchEventToWebView("workfort:open-route", route)
            }
        }
    }

    private fun dispatchEventToWebView(eventName: String, detailValue: String) {
        val wv = webView ?: return
        val quoted = JSONObject.quote(detailValue)
        val js = "window.dispatchEvent(new CustomEvent('$eventName', { detail: $quoted }));"
        wv.post { wv.evaluateJavascript(js, null) }
    }

    companion object {
        const val REQ_POST_NOTIFICATIONS = 1001
    }
}
