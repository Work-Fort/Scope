package com.workfort.app

import android.graphics.Bitmap
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.Message
import android.util.Log
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.webkit.ConsoleMessage
import android.webkit.GeolocationPermissions
import android.webkit.JsPromptResult
import android.webkit.JsResult
import android.webkit.PermissionRequest
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebStorage
import android.webkit.WebView
import android.widget.FrameLayout
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import androidx.webkit.WebViewCompat

/**
 * Native fullscreen for HTML5 `<video>` in the app's WebView.
 *
 * wry's `RustWebChromeClient` cancels `onShowCustomView` straight away, so the
 * WebView never goes fullscreen. [install] wraps the chrome client wry set in a
 * [FullscreenChromeClient] that forwards everything else to it and handles the
 * custom view itself: it is shown in a black, full-bleed layer on the window's
 * decor view (above `android.R.id.content`, whose system-bar padding would
 * otherwise letterbox it), with the system bars hidden, and Back leaves
 * fullscreen instead of navigating the WebView.
 */
class FullscreenVideoHelper(
    private val activity: ComponentActivity,
    private val restoreSystemBarTheme: () -> Unit,
) : FullscreenVideoController.Host<View> {

    private val controller = FullscreenVideoController(this)
    private var container: FrameLayout? = null

    // Registered after wry's own Back callback (added in `setWebView`, before
    // `onWebViewCreate`), so it takes precedence while enabled.
    private val backCallback = object : OnBackPressedCallback(false) {
        override fun handleOnBackPressed() {
            controller.hide()
        }
    }

    init {
        activity.onBackPressedDispatcher.addCallback(activity, backCallback)
    }

    val isShowing: Boolean
        get() = controller.isShowing

    /**
     * Wraps [webView]'s chrome client. wry calls `onWebViewCreate` before it
     * sets its chrome client, so this runs on the next main-looper turn.
     */
    fun install(webView: WebView) {
        Handler(Looper.getMainLooper()).post { wrapChromeClient(webView) }
    }

    fun destroy() {
        controller.destroy()
        backCallback.remove()
    }

    private fun wrapChromeClient(webView: WebView) {
        val current = try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                webView.webChromeClient
            } else {
                WebViewCompat.getWebChromeClient(webView)
            }
        } catch (e: Exception) {
            // Old WebView providers (API < 26) may not expose the getter; keep
            // wry's client untouched rather than drop its behaviour.
            Log.w(TAG, "Cannot read WebChromeClient; video fullscreen disabled", e)
            return
        }
        if (current is FullscreenChromeClient) return
        webView.webChromeClient = FullscreenChromeClient(current ?: WebChromeClient(), controller)
    }

    override fun mount(view: View) {
        val decor = activity.window.decorView as ViewGroup
        val layer = FrameLayout(activity).apply {
            setBackgroundColor(Color.BLACK)
            isClickable = true // keep touches from reaching the WebView below
        }
        (view.parent as? ViewGroup)?.removeView(view)
        layer.addView(
            view,
            FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT,
                Gravity.CENTER,
            ),
        )
        decor.addView(
            layer,
            ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT),
        )
        container = layer
    }

    override fun unmount(view: View) {
        val layer = container ?: return
        container = null
        layer.removeView(view)
        (layer.parent as? ViewGroup)?.removeView(layer)
    }

    override fun enterImmersive() {
        val controller = WindowCompat.getInsetsController(activity.window, activity.window.decorView)
        controller.systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
        controller.hide(WindowInsetsCompat.Type.systemBars())
    }

    override fun exitImmersive() {
        val controller = WindowCompat.getInsetsController(activity.window, activity.window.decorView)
        controller.show(WindowInsetsCompat.Type.systemBars())
        controller.systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_DEFAULT
        restoreSystemBarTheme()
    }

    override fun setBackHandlerEnabled(enabled: Boolean) {
        backCallback.isEnabled = enabled
    }

    private companion object {
        const val TAG = "WorkFortFullscreen"
    }
}

/**
 * Forwards every [WebChromeClient] callback to [delegate] (wry's
 * `RustWebChromeClient`: file chooser, permissions, JS dialogs, console, …)
 * except the custom-view (fullscreen) pair, which goes to [controller].
 */
class FullscreenChromeClient(
    private val delegate: WebChromeClient,
    private val controller: FullscreenVideoController<View>,
) : WebChromeClient() {

    override fun onShowCustomView(view: View, callback: CustomViewCallback) {
        controller.show(view) { callback.onCustomViewHidden() }
    }

    @Deprecated("Deprecated in Java")
    override fun onShowCustomView(view: View, requestedOrientation: Int, callback: CustomViewCallback) {
        onShowCustomView(view, callback)
    }

    override fun onHideCustomView() {
        controller.hide()
    }

    override fun getDefaultVideoPoster(): Bitmap? = delegate.defaultVideoPoster

    override fun getVideoLoadingProgressView(): View? = delegate.videoLoadingProgressView

    override fun getVisitedHistory(callback: ValueCallback<Array<String>>?) =
        delegate.getVisitedHistory(callback)

    override fun onCloseWindow(window: WebView?) = delegate.onCloseWindow(window)

    override fun onConsoleMessage(consoleMessage: ConsoleMessage?): Boolean =
        delegate.onConsoleMessage(consoleMessage)

    @Deprecated("Deprecated in Java")
    @Suppress("DEPRECATION")
    override fun onConsoleMessage(message: String?, lineNumber: Int, sourceID: String?) =
        delegate.onConsoleMessage(message, lineNumber, sourceID)

    override fun onCreateWindow(view: WebView?, isDialog: Boolean, isUserGesture: Boolean, resultMsg: Message?): Boolean =
        delegate.onCreateWindow(view, isDialog, isUserGesture, resultMsg)

    @Deprecated("Deprecated in Java")
    @Suppress("DEPRECATION")
    override fun onExceededDatabaseQuota(
        url: String?,
        databaseIdentifier: String?,
        quota: Long,
        estimatedDatabaseSize: Long,
        totalQuota: Long,
        quotaUpdater: WebStorage.QuotaUpdater?,
    ) = delegate.onExceededDatabaseQuota(url, databaseIdentifier, quota, estimatedDatabaseSize, totalQuota, quotaUpdater)

    override fun onGeolocationPermissionsHidePrompt() = delegate.onGeolocationPermissionsHidePrompt()

    override fun onGeolocationPermissionsShowPrompt(origin: String?, callback: GeolocationPermissions.Callback?) =
        delegate.onGeolocationPermissionsShowPrompt(origin, callback)

    override fun onJsAlert(view: WebView?, url: String?, message: String?, result: JsResult?): Boolean =
        delegate.onJsAlert(view, url, message, result)

    override fun onJsBeforeUnload(view: WebView?, url: String?, message: String?, result: JsResult?): Boolean =
        delegate.onJsBeforeUnload(view, url, message, result)

    override fun onJsConfirm(view: WebView?, url: String?, message: String?, result: JsResult?): Boolean =
        delegate.onJsConfirm(view, url, message, result)

    override fun onJsPrompt(
        view: WebView?,
        url: String?,
        message: String?,
        defaultValue: String?,
        result: JsPromptResult?,
    ): Boolean = delegate.onJsPrompt(view, url, message, defaultValue, result)

    @Deprecated("Deprecated in Java")
    @Suppress("DEPRECATION")
    override fun onJsTimeout(): Boolean = delegate.onJsTimeout()

    override fun onPermissionRequest(request: PermissionRequest?) = delegate.onPermissionRequest(request)

    override fun onPermissionRequestCanceled(request: PermissionRequest?) =
        delegate.onPermissionRequestCanceled(request)

    override fun onProgressChanged(view: WebView?, newProgress: Int) = delegate.onProgressChanged(view, newProgress)

    override fun onReceivedIcon(view: WebView?, icon: Bitmap?) = delegate.onReceivedIcon(view, icon)

    override fun onReceivedTitle(view: WebView?, title: String?) = delegate.onReceivedTitle(view, title)

    override fun onReceivedTouchIconUrl(view: WebView?, url: String?, precomposed: Boolean) =
        delegate.onReceivedTouchIconUrl(view, url, precomposed)

    override fun onRequestFocus(view: WebView?) = delegate.onRequestFocus(view)

    override fun onShowFileChooser(
        webView: WebView?,
        filePathCallback: ValueCallback<Array<Uri>>?,
        fileChooserParams: FileChooserParams?,
    ): Boolean = delegate.onShowFileChooser(webView, filePathCallback, fileChooserParams)
}
