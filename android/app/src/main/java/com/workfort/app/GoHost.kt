// SPDX-License-Identifier: Apache-2.0
package com.workfort.app

import android.annotation.SuppressLint
import android.content.Context
import android.util.Log
import org.json.JSONObject
import org.json.JSONTokener
import java.io.File
import java.io.IOException
import java.util.concurrent.Executors

/**
 * The Go core (`go/scope/internal/native`), once per process. It keeps the database and the
 * sign-in, and serves the shell to this app's WebView on a loopback address.
 *
 * Android ends the process without a warning, so nothing ever stops it.
 */
@SuppressLint("StaticFieldLeak") // the application's context
object GoHost {
    private const val TAG = "GoHost"

    /** `BellNative` and `HardwareKeyNative` load it by this name, too. */
    private const val LIBRARY = "workfort_lib"

    /** The same file as in every released version: it has the sign-ins. */
    private const val DATABASE = "scope.db"

    private val starter = Executors.newSingleThreadExecutor()
    private lateinit var app: Context
    private var started = false

    @JvmStatic private external fun start(config: ByteArray): ByteArray
    @JvmStatic private external fun ask(method: String, args: ByteArray): ByteArray

    /** Starts Go on a thread of its own. */
    fun launch(context: Context) {
        app = context.applicationContext
        starter.execute {
            try {
                startNow()
            } catch (e: Exception) {
                Log.e(TAG, "not started: ${e.message}")
            }
        }
    }

    /** Starts Go if it doesn't run yet. Not on the main thread. */
    @Synchronized
    @Throws(IOException::class)
    fun startNow() {
        if (started) return
        try {
            System.loadLibrary(LIBRARY)
        } catch (e: UnsatisfiedLinkError) {
            throw IOException("no Go library for this phone", e)
        }
        UserCaExporter.exportUserCasToEnv(app)
        val certificates = File(app.filesDir, "android-user-cas.pem")
        val config = JSONObject()
            .put("database", File(app.dataDir, DATABASE).path)
            .put("package", app.applicationInfo.sourceDir)
            .put("shell", "assets/shell")
            .put("ca_bundle", if (certificates.length() > 0) certificates.path else "")
            .put("temp", app.cacheDir.path)
        HostAnswer.read(start(config.toString().toByteArray()))
        started = true
    }

    /**
     * Asks Go. The answer may hold secrets: never log it, and never pass it to the page.
     * Waits, so not on the main thread.
     */
    @Throws(IOException::class)
    fun request(method: String, args: JSONObject = JSONObject()): Any? {
        startNow()
        return HostAnswer.read(ask(method, args.toString().toByteArray()))
    }

    /** Go asks Kotlin, on any thread but the main one. `proguard-rules.pro` keeps it. */
    @JvmStatic
    fun fromGo(method: String, args: ByteArray): ByteArray = HostAnswer.of {
        when (method) {
            "auth_changed" -> HostAuth.sync(app)
            "client_info" -> ClientInfo.read(app)
            else -> HostCommands.run(method, JSONObject(String(args, Charsets.UTF_8)))
        }
    }
}

/** `{"ok": …}` or `{"error": "…"}`, in both directions. */
object HostAnswer {
    /** Shown to the user, so it is a sentence. */
    class Refused(message: String) : Exception(message)

    fun read(answer: ByteArray): Any? {
        val json = JSONTokener(String(answer, Charsets.UTF_8)).nextValue() as? JSONObject
            ?: throw IOException("unreadable answer")
        if (json.has("error")) throw IOException(json.getString("error"))
        return json.opt("ok").takeUnless { it == JSONObject.NULL }
    }

    fun of(work: () -> Any?): ByteArray {
        val answer = JSONObject()
        try {
            val value = work()
            answer.put("ok", if (value == null || value == Unit) JSONObject.NULL else value)
        } catch (e: Refused) {
            answer.put("error", e.message)
        } catch (_: Exception) {
            // Its text could hold an address or a token.
            answer.put("error", "WorkFort couldn't do that.")
        }
        return answer.toString().toByteArray()
    }
}
