// SPDX-License-Identifier: Apache-2.0
package com.workfort.app

import java.net.URI
import java.net.URISyntaxException
import java.net.URLDecoder

/** Where a link of the page goes. Plain Kotlin, for unit tests. */
object PageRules {
    enum class Action {
        /** The WebView loads it: the shell's own pages. */
        Load,

        /** A file of a service or of its storage. */
        Download,

        /** The system's browser or mail app. */
        Leave,
        Refuse,
    }

    private val SERVICE_FILE = Regex("^/forts/[^/]+/api/.+")

    /**
     * [origin] is the page's: `http://wf-….localhost:<port>`. [plainHttp]: the fort that the app
     * shows is on plain HTTP itself, so its storage may be too.
     */
    fun navigation(origin: String, url: String, plainHttp: Boolean = false): Action {
        val uri = parse(url) ?: return Action.Refuse
        if (isOwn(origin, uri)) {
            return if (SERVICE_FILE.matches(uri.rawPath.orEmpty())) Action.Download else Action.Load
        }
        return leaving(url, plainHttp)
    }

    /** For a link out of the app. [plainHttp]: see [navigation]. */
    fun leaving(url: String, plainHttp: Boolean = false): Action {
        val uri = parse(url) ?: return Action.Refuse
        return when {
            isAttachment(uri, plainHttp) -> Action.Download
            ExternalLinks.isOpenable(uri.scheme, uri.host) && !uri.host.orEmpty().endsWith(".localhost", ignoreCase = true) -> Action.Leave
            else -> Action.Refuse
        }
    }

    fun isWeb(url: String): Boolean =
        parse(url)?.scheme?.lowercase() in setOf("http", "https") && leaving(url) != Action.Refuse

    fun isOwn(origin: String, url: String): Boolean = parse(url)?.let { isOwn(origin, it) } ?: false

    /**
     * A frame of the page may also show a preview, at the one origin that Go names. The window
     * never goes there. [preview] is "" when there is none.
     */
    fun isPreviewFrame(preview: String, url: String, mainFrame: Boolean): Boolean =
        !mainFrame && preview.isNotEmpty() && isOwn(preview, url)

    private fun isOwn(origin: String, uri: URI): Boolean =
        uri.rawUserInfo == null && "${uri.scheme}://${uri.rawAuthority}" == origin

    /** The part of an own address that Go gets: path and query. */
    fun pathOf(url: String): String? = parse(url)?.let { it.rawPath + (it.rawQuery?.let { q -> "?$q" } ?: "") }

    /** The storage's signed link to a file that is to be saved, and not shown. */
    private fun isAttachment(uri: URI, plainHttp: Boolean): Boolean = isSavable(uri, plainHttp) &&
        disposition(uri)?.trim()?.startsWith("attachment", ignoreCase = true) == true

    /**
     * Whether a file may be saved from [url]: over HTTPS, and over plain HTTP only with [plainHttp].
     * blob: and data: exist only inside the page.
     */
    fun isSavable(url: String, plainHttp: Boolean): Boolean = parse(url)?.let { isSavable(it, plainHttp) } ?: false

    private fun isSavable(uri: URI, plainHttp: Boolean): Boolean = !uri.host.isNullOrEmpty() && when (uri.scheme?.lowercase()) {
        "https" -> true
        // Never the app's own server, or another page's.
        "http" -> plainHttp && !uri.host.endsWith(".localhost", ignoreCase = true)
        else -> false
    }

    /** `Content-Disposition` that a signed S3 or R2 link asks its storage for. */
    fun disposition(url: String): String? = parse(url)?.let(::disposition)

    private fun disposition(uri: URI): String? = uri.rawQuery?.split('&')
        ?.firstOrNull { it.substringBefore('=').equals("response-content-disposition", ignoreCase = true) }
        ?.let {
            try {
                URLDecoder.decode(it.substringAfter('=', ""), "UTF-8")
            } catch (_: IllegalArgumentException) {
                null
            }
        }

    /** A name without folders or characters that a file system refuses. */
    fun fileName(guess: String): String =
        guess.substringAfterLast('/').substringAfterLast('\\')
            .map { if (it < ' ' || it in "\"*:<>?|") '_' else it }.joinToString("")
            .trim().trimStart('.').take(120).ifEmpty { "download" }

    private fun parse(url: String): URI? = try {
        URI(url.trim())
    } catch (_: URISyntaxException) {
        null
    }
}
