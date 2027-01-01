// SPDX-License-Identifier: Apache-2.0
package com.workfort.app

import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.ContentResolver
import android.content.Intent
import android.net.Uri
import android.webkit.MimeTypeMap
import android.webkit.PermissionRequest
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebView
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.result.contract.ActivityResultContracts

/**
 * The system's file chooser for `<input type="file">`. Make it before the activity starts. As the
 * page's [WebChromeClient] it also passes on what the page asks of the device, to [camera].
 */
class FilePicker(private val activity: ComponentActivity, private val camera: CameraPermission) : WebChromeClient() {
    private var waiting: ValueCallback<Array<Uri>>? = null
    private val chooser = activity.registerForActivityResult(ActivityResultContracts.StartActivityForResult()) {
        answer(if (it.resultCode == Activity.RESULT_OK) chosen(it.data) else null)
    }

    override fun onShowFileChooser(view: WebView?, callback: ValueCallback<Array<Uri>>?, params: FileChooserParams?): Boolean {
        answer(null) // the page may ask again only once it has an answer
        waiting = callback
        val types = mimeTypes(params?.acceptTypes.orEmpty()) { MimeTypeMap.getSingleton().getMimeTypeFromExtension(it) }
        val intent = Intent(Intent.ACTION_GET_CONTENT)
            .addCategory(Intent.CATEGORY_OPENABLE)
            .setType(types.singleOrNull() ?: "*/*")
            .putExtra(Intent.EXTRA_ALLOW_MULTIPLE, params?.mode == FileChooserParams.MODE_OPEN_MULTIPLE)
        if (types.size > 1) intent.putExtra(Intent.EXTRA_MIME_TYPES, types.toTypedArray())
        try {
            chooser.launch(Intent.createChooser(intent, params?.title))
        } catch (_: ActivityNotFoundException) {
            Toast.makeText(activity, R.string.file_picker_failed, Toast.LENGTH_LONG).show()
            answer(null)
        }
        return true
    }

    override fun onPermissionRequest(request: PermissionRequest) = camera.request(request)

    override fun onPermissionRequestCanceled(request: PermissionRequest) = camera.canceled(request)

    /** An unanswered input never opens a chooser again. */
    fun answer(files: Array<Uri>?) {
        waiting?.onReceiveValue(files)
        waiting = null
    }

    private fun chosen(data: Intent?): Array<Uri>? {
        val several = data?.clipData?.let { clip -> (0 until clip.itemCount).mapNotNull { clip.getItemAt(it).uri } }
        return (several ?: listOfNotNull(data?.data))
            .filter { mayUpload(it.scheme, it.authority, activity.packageName) }
            .toTypedArray().takeIf { it.isNotEmpty() }
    }

    companion object {
        /** A chooser app could name a file of ours, such as the database. The page must not get it. */
        fun mayUpload(scheme: String?, authority: String?, ownPackage: String): Boolean =
            scheme == ContentResolver.SCHEME_CONTENT && !authority.isNullOrEmpty() &&
                !authority.substringAfter('@').startsWith("$ownPackage.")

        /** `accept` as MIME types; empty when any file will do. [ofExtension] knows `png`, without a dot. */
        fun mimeTypes(accept: Array<out String>, ofExtension: (String) -> String?): List<String> {
            val asked = accept.flatMap { it.split(',') }.map { it.trim().lowercase() }.filter { it.isNotEmpty() }
            val types = asked.map { if (it.startsWith(".")) ofExtension(it.drop(1)) else it.takeIf { t -> '/' in t } }
            // One that Android doesn't know: better too many files than none.
            return if (null in types || "*/*" in types) emptyList() else types.filterNotNull().distinct()
        }
    }
}
