package com.workfort.app

import android.content.Context
import android.util.Log
import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject

/**
 * A connection to a hardware key, called from Go. It only moves bytes: what they mean is
 * up to `go/scope/internal/hardwarekey`. Each call throws once the key is gone.
 */
interface HardwareKeyLink {
    /** NFC: sends a command and returns the answer. */
    fun transceive(data: ByteArray): ByteArray

    /** USB: sends one message or report. */
    fun write(data: ByteArray): ByteArray?

    /** USB: the next message or report, or null if none came in time. [unused] is empty. */
    fun read(unused: ByteArray): ByteArray?
}

/** A checked request, to be shown in full, or why there is none. */
sealed class HardwareKeyReview {
    data class Request(
        val handle: Long,
        val title: String,
        val lines: List<Pair<String, String>>,
        val keys: List<String>,
        val key: Int,
        /** Uses the key's FIDO2 side, otherwise its smart card side. */
        val fido: Boolean,
    ) : HardwareKeyReview() {
        /** Which of the key's two PINs is needed. The wrong one uses up a try. */
        val pinLabel: Int
            get() = if (fido) R.string.hardware_key_pin_fido2 else R.string.hardware_key_pin_piv

        /** The line below the PIN's field. */
        val pinHint: Int
            get() = if (fido) R.string.hardware_key_pin_fido2_hint else R.string.hardware_key_pin_piv_hint
    }

    data class Refused(val message: String) : HardwareKeyReview()

    companion object {
        /** Reads what `go/scope/internal/native/hardwarekey.go` returns. */
        fun parse(json: String): HardwareKeyReview = try {
            val root = JSONObject(json)
            if (root.has("error")) {
                Refused(root.getString("error"))
            } else {
                Request(
                    handle = root.getLong("handle"),
                    title = root.getString("title"),
                    lines = root.getJSONArray("lines").map { getJSONArray(it) }
                        .map { it.getString(0) to it.getString(1) },
                    keys = root.getJSONArray("keys").map { getString(it) },
                    key = root.getInt("key"),
                    fido = root.getBoolean("fido"),
                )
            }
        } catch (_: JSONException) {
            Refused(UNAVAILABLE)
        }

        const val UNAVAILABLE = "WorkFort can't use hardware keys right now."

        private fun <T> JSONArray.map(item: JSONArray.(Int) -> T): List<T> = (0 until length()).map { item(it) }
    }
}

/** Hardware-key requests, implemented in Go (`go/scope/internal/native/hardwarekey.go`). */
object HardwareKeyNative {
    private const val TAG = "HardwareKeyNative"

    @JvmStatic private external fun status(folder: String, id: String): String?
    @JvmStatic private external fun prepare(folder: String, id: String, key: Int): String?
    @JvmStatic private external fun execute(
        folder: String,
        handle: Long,
        pin: ByteArray,
        link: HardwareKeyLink,
        usb: Boolean,
    ): String?
    @JvmStatic private external fun close(folder: String, handle: Long)

    /** Android may restart the app with only [HardwareKeyActivity], which doesn't load it. */
    private val loaded: Boolean by lazy {
        try {
            System.loadLibrary("workfort_lib")
            true
        } catch (e: UnsatisfiedLinkError) {
            Log.w(TAG, "native hardware keys unavailable")
            false
        }
    }

    /** One word about a request. The only thing web content can read. */
    fun statusOf(context: Context, id: String): String =
        (if (loaded) status(folder(context), id) else null) ?: "unsupported"

    fun review(context: Context, id: String, key: Int): HardwareKeyReview {
        val json = if (loaded) prepare(folder(context), id, key) else null
        return json?.let(HardwareKeyReview::parse) ?: HardwareKeyReview.Refused(HardwareKeyReview.UNAVAILABLE)
    }

    /** Asks the key. Returns null on success, otherwise what went wrong. Wipes [pin]. */
    fun run(context: Context, handle: Long, pin: ByteArray, link: HardwareKeyLink, usb: Boolean): String? =
        try {
            val answer = JSONObject(execute(folder(context), handle, pin, link, usb).orEmpty())
            if (answer.has("error")) answer.getString("error") else null
        } catch (_: JSONException) {
            HardwareKeyReview.UNAVAILABLE
        } finally {
            pin.fill(0)
        }

    /** The person cancelled or left. A key that is being asked is told to stop. */
    fun cancel(context: Context, handle: Long) {
        if (loaded) close(folder(context), handle)
    }

    /** Private to the app and never backed up. */
    private fun folder(context: Context): String = context.noBackupFilesDir.path
}
