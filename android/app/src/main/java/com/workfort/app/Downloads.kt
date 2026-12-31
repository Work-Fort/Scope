// SPDX-License-Identifier: Apache-2.0
package com.workfort.app

import android.app.DownloadManager
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.util.Log
import android.webkit.URLUtil
import android.widget.Toast
import org.json.JSONObject
import java.util.concurrent.Executors

/**
 * Saves files with the system's [DownloadManager], straight from the storage's signed
 * link: HTTPS, or plain HTTP for a fort that is on plain HTTP itself. No byte goes through Go
 * or the page, and no token goes to the storage.
 */
class Downloads(private val activity: MainActivity) {
    private val worker = Executors.newSingleThreadExecutor()

    /** [url] is a link of the page, on its own [origin] or elsewhere. */
    fun start(origin: String, url: String, disposition: String? = null, mimeType: String? = null) {
        if (!PageRules.isOwn(origin, url)) return save(url, HostAuth.plainHttp, disposition, mimeType)
        val path = PageRules.pathOf(url) ?: return failed()
        worker.execute {
            val link = try {
                GoHost.request("download_link", JSONObject().put("path", path)) as? String
            } catch (e: Exception) {
                Log.w(TAG, "no link: ${e.javaClass.simpleName}")
                null
            }
            activity.runOnUiThread {
                // Go gives a plain HTTP link only for a file of a fort on plain HTTP.
                if (link == null) failed() else save(link, plainHttp = true, disposition, mimeType)
            }
        }
    }

    fun close() = worker.shutdown()

    private fun save(url: String, plainHttp: Boolean, disposition: String?, mimeType: String?) {
        if (!PageRules.isSavable(url, plainHttp)) return failed()
        val type = mimeType?.takeIf { it.isNotBlank() }
        val asked = disposition?.takeIf { it.isNotBlank() } ?: PageRules.disposition(url)
        val name = PageRules.fileName(URLUtil.guessFileName(url, asked, type))
        try {
            val request = DownloadManager.Request(Uri.parse(url.trim()))
                .setTitle(name)
                .setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
            if (type != null) request.setMimeType(type)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                request.setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, name)
            } else {
                // The shared folder would need a storage permission.
                request.setDestinationInExternalFilesDir(activity, Environment.DIRECTORY_DOWNLOADS, name)
            }
            activity.getSystemService(DownloadManager::class.java).enqueue(request)
            activity.showToast(activity.getString(R.string.download_started, name))
        } catch (e: RuntimeException) {
            // The user can turn the system's downloads off.
            Log.w(TAG, "not started: ${e.javaClass.simpleName}")
            failed()
        }
    }

    private fun failed() = Toast.makeText(activity, R.string.download_failed, Toast.LENGTH_LONG).show()

    private companion object {
        const val TAG = "Downloads"
    }
}
