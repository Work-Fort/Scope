package com.workfort.app

/**
 * Android Back for the shell's own overlays (Voidable menus, popovers,
 * dialogs) and the mobile channel sidebar.
 *
 * The page turns interception on while something is open
 * (`WorkFortAndroid.setBackInterceptEnabled`), so predictive Back and wry's
 * WebView history handler keep working when nothing is. While on, Back is
 * handed to the page as a `workfort:android-back` event and the WebView never
 * navigates back.
 *
 * Kept free of Android types so it can be unit-tested on the JVM; the [Host]
 * owns the `OnBackPressedCallback` and the WebView. Must be used from the UI
 * thread.
 */
class ShellBackController(private val host: Host) {

    interface Host {
        /** Turns the shell's `OnBackPressedCallback` on or off. */
        fun setBackHandlerEnabled(enabled: Boolean)

        /** Dispatches the `workfort:android-back` event to the page. */
        fun dispatchBackToPage()
    }

    var isIntercepting: Boolean = false
        private set

    private var destroyed = false

    /** Called (on the UI thread) when the page reports whether anything is open. */
    fun setInterceptEnabled(enabled: Boolean) {
        if (destroyed || enabled == isIntercepting) return
        isIntercepting = enabled
        host.setBackHandlerEnabled(enabled)
    }

    /**
     * Called from `handleOnBackPressed`. Returns `false` (and does nothing)
     * when interception is off. The page decides what closes and reports the
     * new state itself, so interception stays on until it does.
     */
    fun onBackPressed(): Boolean {
        if (destroyed || !isIntercepting) return false
        host.dispatchBackToPage()
        return true
    }

    /** Called from `Activity.onDestroy`. Later calls are ignored. */
    fun destroy() {
        if (destroyed) return
        if (isIntercepting) host.setBackHandlerEnabled(false)
        isIntercepting = false
        destroyed = true
    }

    companion object {
        const val BACK_EVENT = "workfort:android-back"
    }
}
