package com.workfort.app

import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.Intent
import android.net.Uri
import android.util.Log
import android.widget.Toast

/**
 * Opens links that leave Scope with the system's handler: the default browser for
 * http(s), the mail app for `mailto:`. Go decides which links leave the app
 * (`go/scope/internal/native`); this checks again so that no other address can be opened.
 */
object ExternalLinks {
    private const val TAG = "ExternalLinks"
    private val SCHEMES = setOf("http", "https", "mailto")

    /** Loopback addresses (the signed media proxy) never leave the app. */
    private val LOOPBACK_HOSTS = setOf("127.0.0.1", "localhost", "[::1]", "::1")

    /** True when [scheme] and [host] may be handed to another app. */
    fun isOpenable(scheme: String?, host: String?): Boolean {
        val s = scheme?.lowercase() ?: return false
        if (s !in SCHEMES) return false
        if (s == "mailto") return true
        val h = host?.lowercase() ?: return false
        return h.isNotEmpty() && h !in LOOPBACK_HOSTS && !h.startsWith("127.")
    }

    /** Logs name only the scheme: addresses may hold secrets. */
    fun open(activity: Activity, url: String) {
        val uri = Uri.parse(url.trim())
        if (!isOpenable(uri.scheme, uri.host)) {
            Log.w(TAG, "refused a ${uri.scheme}: link")
            return
        }
        val intent = Intent(Intent.ACTION_VIEW, uri).addCategory(Intent.CATEGORY_BROWSABLE)
        try {
            activity.startActivity(intent)
        } catch (_: ActivityNotFoundException) {
            Log.w(TAG, "no app opens ${uri.scheme}: links")
            Toast.makeText(activity, "No app can open this link", Toast.LENGTH_SHORT).show()
        }
    }
}
