// SPDX-License-Identifier: Apache-2.0
package com.workfort.app

import android.Manifest
import android.content.pm.PackageManager
import android.webkit.PermissionRequest
import androidx.activity.ComponentActivity
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.content.ContextCompat

/**
 * What the page asks of the device. It may have the camera, if the user lets the app have it, and
 * nothing else: no microphone, also not together with the camera.
 *
 * Free of Android's classes, for unit tests: [R] is WebView's request. For the UI thread only.
 */
class CameraRequests<R : Any>(private val host: Host<R>) {
    interface Host<R> {
        /** The shell's address; empty until there is a page. */
        val origin: String

        fun originOf(request: R): String
        fun resourcesOf(request: R): List<String>

        /** Whether the app has the camera permission. */
        fun granted(): Boolean

        /** Asks the user for it, and then calls [answered]. */
        fun ask()

        /** Lets [request] have the camera only. */
        fun grant(request: R)
        fun deny(request: R)
    }

    /** What waits for the user. WebView takes one answer for each, and none once it is canceled. */
    private val waiting = mutableListOf<R>()
    private var asking = false

    fun request(request: R) {
        when {
            !allowed(host.origin, host.originOf(request), host.resourcesOf(request)) -> host.deny(request)
            host.granted() -> host.grant(request)
            else -> {
                waiting += request
                if (!asking) {
                    asking = true
                    host.ask()
                }
            }
        }
    }

    fun canceled(request: R) {
        waiting.removeAll { it === request }
    }

    /** The user's answer. */
    fun answered(granted: Boolean) {
        asking = false
        take().forEach { if (granted) host.grant(it) else host.deny(it) }
    }

    /** The page goes: a later answer is not for it. */
    fun drop() = take().forEach(host::deny)

    private fun take(): List<R> = waiting.toList().also { waiting.clear() }

    companion object {
        /** [PermissionRequest.RESOURCE_VIDEO_CAPTURE]. */
        const val CAMERA = "android.webkit.resource.VIDEO_CAPTURE"

        /** [shell] is the page's address, and [origin] that of whoever asks: a preview has another. */
        fun allowed(shell: String, origin: String, resources: List<String>): Boolean =
            shell.isNotEmpty() && PageRules.isOwn(shell, origin) && resources.isNotEmpty() && resources.all { it == CAMERA }
    }
}

/** [CameraRequests] in the app. Make it before the activity starts. */
class CameraPermission(private val activity: ComponentActivity, private val shell: () -> String) :
    CameraRequests.Host<PermissionRequest> {
    private val requests = CameraRequests(this)
    private val question = activity.registerForActivityResult(ActivityResultContracts.RequestPermission()) { requests.answered(it) }

    fun request(request: PermissionRequest) = requests.request(request)

    fun canceled(request: PermissionRequest) = requests.canceled(request)

    fun drop() = requests.drop()

    override val origin get() = shell()

    override fun originOf(request: PermissionRequest) = request.origin?.toString().orEmpty()

    override fun resourcesOf(request: PermissionRequest) = request.resources?.toList().orEmpty()

    override fun granted() =
        ContextCompat.checkSelfPermission(activity, Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED

    override fun ask() = question.launch(Manifest.permission.CAMERA)

    override fun grant(request: PermissionRequest) = request.grant(arrayOf(PermissionRequest.RESOURCE_VIDEO_CAPTURE))

    override fun deny(request: PermissionRequest) = request.deny()
}
