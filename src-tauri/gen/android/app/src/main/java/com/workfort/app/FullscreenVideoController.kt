package com.workfort.app

/**
 * State machine for HTML5 `<video>` fullscreen (`WebChromeClient.onShowCustomView`).
 *
 * Kept free of Android types so it can be unit-tested on the JVM: [V] is the
 * custom view WebView hands over, and the [Host] does the platform work
 * (mounting the view above the app content, hiding the system bars, enabling
 * the Back handler). Must be used from the UI thread.
 */
class FullscreenVideoController<V : Any>(private val host: Host<V>) {

    interface Host<V> {
        /** Mounts [view] edge to edge above the app content. */
        fun mount(view: V)

        /** Removes [view] (mounted by [mount]) again. */
        fun unmount(view: V)

        /** Hides the status and navigation bars (immersive, swipe shows them transiently). */
        fun enterImmersive()

        /** Shows the system bars again and restores their theme. */
        fun exitImmersive()

        /** Turns the high-priority Back handler that exits fullscreen on or off. */
        fun setBackHandlerEnabled(enabled: Boolean)
    }

    private class Session<V>(val view: V, val onHidden: () -> Unit)

    private var session: Session<V>? = null

    val isShowing: Boolean
        get() = session != null

    /**
     * Enters fullscreen with [view]. [onHidden] is WebView's
     * `CustomViewCallback.onCustomViewHidden` and is called exactly once, when
     * fullscreen ends. If a view is already shown, the new request is cancelled
     * (its [onHidden] is called immediately) and `false` is returned.
     */
    fun show(view: V, onHidden: () -> Unit): Boolean {
        if (session != null) {
            onHidden()
            return false
        }
        session = Session(view, onHidden)
        host.mount(view)
        host.enterImmersive()
        host.setBackHandlerEnabled(true)
        return true
    }

    /**
     * Leaves fullscreen (WebView's `onHideCustomView`, Back, or teardown).
     * Idempotent: returns `false` when nothing is shown. The state is cleared
     * before WebView is told, so a re-entrant `onHideCustomView` is a no-op.
     */
    fun hide(): Boolean {
        val current = session ?: return false
        session = null
        host.setBackHandlerEnabled(false)
        host.unmount(current.view)
        host.exitImmersive()
        current.onHidden()
        return true
    }

    /** Called from `Activity.onDestroy`: leaves fullscreen if it is shown. */
    fun destroy() {
        hide()
    }
}
