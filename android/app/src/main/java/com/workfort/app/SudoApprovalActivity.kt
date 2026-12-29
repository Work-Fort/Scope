package com.workfort.app

import android.annotation.SuppressLint
import android.content.Context
import android.content.Intent
import android.graphics.Color
import android.net.Uri
import android.os.Bundle
import android.util.Log
import android.webkit.JavascriptInterface
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import androidx.activity.OnBackPressedCallback
import androidx.activity.SystemBarStyle
import androidx.activity.enableEdgeToEdge
import androidx.appcompat.app.AppCompatActivity
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import org.json.JSONException
import org.json.JSONObject
import java.io.ByteArrayInputStream
import java.io.IOException

/**
 * The window that shows agents' `sudo` requests and takes the answers. It has a WebView
 * of its own with nothing but the page from this APK: the fort services' interfaces run in
 * the main one and must never get to approve anything, or to change what is shown.
 */
class SudoApprovalActivity : AppCompatActivity() {
    private lateinit var webView: WebView
    @Volatile private var view: SudoView = SudoView.List
    private val changed: () -> Unit = { follow() }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        val light = MainActivity.isLight()
        val background = if (light) Color.WHITE else Color.BLACK
        val bars = if (light) {
            SystemBarStyle.light(Color.TRANSPARENT, Color.TRANSPARENT)
        } else {
            SystemBarStyle.dark(Color.TRANSPARENT)
        }
        enableEdgeToEdge(bars, bars)
        super.onCreate(savedInstanceState)
        view = viewOf(intent)

        webView = WebView(this)
        webView.setBackgroundColor(background)
        // No click through another app's window on top.
        webView.filterTouchesWhenObscured = true
        webView.settings.apply {
            javaScriptEnabled = true
            allowFileAccess = false
            allowContentAccess = false
            setSupportZoom(false)
        }
        webView.webViewClient = OwnPage(this)
        webView.addJavascriptInterface(Bridge(), "WorkFortSudo")
        val frame = FrameLayout(this)
        frame.setBackgroundColor(background)
        frame.addView(webView)
        ViewCompat.setOnApplyWindowInsetsListener(frame) { v, insets ->
            val space = insets.getInsets(
                WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout(),
            )
            v.setPadding(space.left, space.top, space.right, space.bottom)
            WindowInsetsCompat.CONSUMED
        }
        setContentView(frame)

        onBackPressedDispatcher.addCallback(
            this,
            object : OnBackPressedCallback(true) {
                override fun handleOnBackPressed() {
                    if ((view as? SudoView.Review)?.fromList == true) show(SudoView.List) else finish()
                }
            },
        )
        SudoApprovals.addListener(changed)
        webView.loadUrl("$ORIGIN/$PAGE?theme=${if (light) "light" else "dark"}")
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        show(viewOf(intent))
    }

    override fun onResume() {
        super.onResume()
        SudoApprovals.sync(this)
    }

    override fun onDestroy() {
        SudoApprovals.removeListener(changed)
        webView.destroy()
        super.onDestroy()
    }

    private fun show(next: SudoView) {
        view = next
        refresh()
    }

    /** The reviewed request may be gone: answered here, or elsewhere. */
    private fun follow() {
        val next = SudoApprovals.follow(view)
        if (next == null) finish() else show(next)
    }

    private fun refresh() {
        runOnUiThread {
            if (!isDestroyed) webView.evaluateJavascript("window.dispatchEvent(new Event('workfort:sudo-approvals'))", null)
        }
    }

    /** `window.WorkFortSudo`; the commands of `web/shell/src/sudo/api.ts`. Runs off the main thread. */
    inner class Bridge {
        /** Requests are shown even if the phone has no usable key. */
        private val device: JSONObject? by lazy {
            try {
                SudoDeviceKey.describe(applicationContext)
            } catch (e: Exception) {
                Log.w(TAG, "No key to sign with: ${e.javaClass.simpleName}")
                null
            }
        }

        @JavascriptInterface
        fun call(command: String, args: String): String {
            val answer = JSONObject()
            try {
                answer.put("ok", run(command, JSONObject(args)) ?: JSONObject.NULL)
            } catch (_: JSONException) {
                answer.put("error", "unreadable command")
            } catch (e: Exception) {
                Log.w(TAG, "$command failed: ${e.javaClass.simpleName}")
                answer.put("error", "WorkFort couldn't do that.")
            }
            return answer.toString()
        }

        private fun run(command: String, args: JSONObject): Any? {
            when (command) {
                "sudo_approval_state" -> {
                    return SudoApprovals.snapshot(view, device)
                }
                "sudo_approval_request" -> return SudoApprovals.detail(args.getString("id"))
                "sudo_approval_show" ->
                    show(if (args.isNull("id")) SudoView.List else SudoView.Review(args.getString("id"), fromList = true))
                "sudo_approval_show_device" -> show(SudoView.Device)
                "sudo_approval_show_jobs" -> show(SudoView.Jobs)
                "sudo_approval_load_jobs" -> SudoApprovals.loadJobs(applicationContext)
                "sudo_approval_job_off" -> {
                    val job = args.getJSONObject("job")
                    SudoApprovals.switchOff(
                        applicationContext,
                        JobOff(
                            item = job.getString("item"),
                            machineId = job.getString("machine_id"),
                            jobName = job.getString("job_name"),
                            nonce = job.getString("nonce"),
                        ),
                    )
                }
                "sudo_approval_answer" ->
                    SudoApprovals.answer(applicationContext, args.getString("id"), args.getBoolean("approve"))
                "sudo_approval_close" -> runOnUiThread { finish() }
                "sudo_approval_dismiss_notice" -> {}
                else -> throw JSONException("unknown command")
            }
            return null
        }
    }

    /** Serves the page from the APK. Nothing else loads: no other page, and nothing from the network. */
    private class OwnPage(private val context: Context) : WebViewClient() {
        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean = true

        override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse {
            val path = SudoPage.assetPath(request.url.scheme, request.url.authority, request.url.path)
                ?: return refused()
            return try {
                val file = context.assets.open("sudo/$path")
                WebResourceResponse(SudoPage.mimeType(path), "utf-8", 200, "OK", HEADERS, file)
            } catch (_: IOException) {
                refused()
            }
        }

        private fun refused() =
            WebResourceResponse("text/plain", "utf-8", 404, "Not Found", HEADERS, ByteArrayInputStream(ByteArray(0)))
    }

    companion object {
        private const val TAG = "SudoApprovalActivity"
        private const val ORIGIN = "https://${SudoPage.HOST}"
        private const val PAGE = "sudo-approval.html"
        private const val EXTRA_VIEW = "view"
        private const val EXTRA_KEY = "key"
        private val HEADERS = mapOf(
            "Content-Security-Policy" to SudoPage.POLICY,
            "X-Content-Type-Options" to "nosniff",
            "Cache-Control" to "no-store",
        )

        fun intent(context: Context, view: SudoView): Intent {
            val intent = Intent(context, SudoApprovalActivity::class.java)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
            return when (view) {
                SudoView.List -> intent.putExtra(EXTRA_VIEW, "list")
                SudoView.Device -> intent.putExtra(EXTRA_VIEW, "device")
                SudoView.Jobs -> intent.putExtra(EXTRA_VIEW, "jobs")
                // The data tells pending intents of two requests apart; extras don't.
                is SudoView.Review -> intent.putExtra(EXTRA_VIEW, "review").putExtra(EXTRA_KEY, view.key)
                    .setData(Uri.fromParts("workfort-sudo", view.key, null))
            }
        }

        private fun viewOf(intent: Intent): SudoView {
            val key = intent.getStringExtra(EXTRA_KEY)
            return when {
                intent.getStringExtra(EXTRA_VIEW) == "device" -> SudoView.Device
                intent.getStringExtra(EXTRA_VIEW) == "jobs" -> SudoView.Jobs
                key != null -> SudoView.Review(key, fromList = false)
                else -> SudoView.List
            }
        }
    }
}

/** What the window may load, as pure Kotlin. */
object SudoPage {
    /** Reserved by Google for pages inside an app; it never resolves. */
    const val HOST = "appassets.androidplatform.net"

    const val POLICY = "default-src 'none'; script-src 'self'; worker-src 'self'; style-src 'self' 'unsafe-inline'; " +
        "font-src 'self' data:; img-src 'self' data:; connect-src 'self'; base-uri 'none'; " +
        "form-action 'none'; frame-ancestors 'none'"

    private val PATH = Regex("^/((?:assets/)?[A-Za-z0-9_-][A-Za-z0-9._-]*)$")

    fun assetPath(scheme: String?, authority: String?, path: String?): String? =
        if (scheme == "https" && authority == HOST) PATH.matchEntire(path.orEmpty())?.groupValues?.get(1) else null

    fun mimeType(path: String): String = when (path.substringAfterLast('.')) {
        "html" -> "text/html"
        "js" -> "text/javascript"
        "css" -> "text/css"
        "json" -> "application/json"
        "svg" -> "image/svg+xml"
        "png" -> "image/png"
        "woff2" -> "font/woff2"
        "woff" -> "font/woff"
        else -> "application/octet-stream"
    }
}
