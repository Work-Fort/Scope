package com.workfort.app

import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.graphics.Color
import android.hardware.usb.UsbDevice
import android.hardware.usb.UsbManager
import android.nfc.NfcAdapter
import android.nfc.Tag
import android.os.Build
import android.os.Bundle
import android.text.InputType
import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import android.view.inputmethod.EditorInfo
import android.widget.ArrayAdapter
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.Spinner
import android.widget.TextView
import androidx.activity.SystemBarStyle
import androidx.activity.enableEdgeToEdge
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import java.io.IOException
import java.nio.CharBuffer
import java.util.concurrent.Executors

/**
 * Shows one hardware-key request and carries it out: review, PIN, then the key over NFC or
 * USB. All of it is native views. No WebView sees the request, the PIN or the key.
 *
 * If Android ends the app meanwhile, the request is opened anew by its ID. Go then knows
 * whether the key was already asked, and never asks it twice.
 */
class HardwareKeyActivity : AppCompatActivity(), NfcAdapter.ReaderCallback {
    private val worker = Executors.newSingleThreadExecutor()
    private val usb by lazy { getSystemService(USB_SERVICE) as UsbManager }
    private val nfc: NfcAdapter? by lazy { NfcAdapter.getDefaultAdapter(this) }

    private lateinit var content: LinearLayout
    private var request: HardwareKeyReview.Request? = null

    /** The PIN after the person agreed, until a key is there. Guarded by [lock]. */
    private var pin: ByteArray? = null
    private val lock = Any()
    @Volatile private var working = false

    private val usbEvents = object : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) = lookForUsbKey(ask = intent.action != ACTION_PERMISSION)
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        val light = MainActivity.isLight()
        val bars = if (light) {
            SystemBarStyle.light(Color.TRANSPARENT, Color.TRANSPARENT)
        } else {
            SystemBarStyle.dark(Color.TRANSPARENT)
        }
        enableEdgeToEdge(bars, bars)
        super.onCreate(savedInstanceState)
        window.addFlags(WindowManager.LayoutParams.FLAG_SECURE or WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) window.setHideOverlayWindows(true)

        content = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            val space = dp(20)
            setPadding(space, space, space, space)
            // Before Android 9 the PIN's field would take the focus by itself, and scroll
            // away what has to be read first.
            isFocusableInTouchMode = true
            descendantFocusability = ViewGroup.FOCUS_BEFORE_DESCENDANTS
        }
        val scroll = ScrollView(this).apply {
            setBackgroundColor(if (light) Color.WHITE else Color.BLACK)
            // No tap through another app's window on top.
            filterTouchesWhenObscured = true
            addView(content)
        }
        ViewCompat.setOnApplyWindowInsetsListener(scroll) { v, insets ->
            val space = insets.getInsets(
                WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout() or
                    WindowInsetsCompat.Type.ime(),
            )
            v.setPadding(space.left, space.top, space.right, space.bottom)
            WindowInsetsCompat.CONSUMED
        }
        setContentView(scroll)

        val filter = IntentFilter(ACTION_PERMISSION).apply { addAction(UsbManager.ACTION_USB_DEVICE_ATTACHED) }
        ContextCompat.registerReceiver(this, usbEvents, filter, ContextCompat.RECEIVER_NOT_EXPORTED)
        load(key = 0)
    }

    override fun onPause() {
        nfc?.disableReaderMode(this)
        super.onPause()
    }

    override fun onResume() {
        super.onResume()
        if (synchronized(lock) { pin != null }) startReading()
    }

    override fun onDestroy() {
        unregisterReceiver(usbEvents)
        forgetPin()
        request?.let { HardwareKeyNative.cancel(applicationContext, it.handle) }
        worker.shutdown()
        super.onDestroy()
    }

    private fun load(key: Int) {
        val id = intent.getStringExtra(EXTRA_ID).orEmpty()
        val previous = request
        request = null
        showMessage(getString(R.string.hardware_key_loading), done = false)
        worker.execute {
            previous?.let { HardwareKeyNative.cancel(applicationContext, it.handle) }
            val review = HardwareKeyNative.review(applicationContext, id, key)
            runOnUiThread {
                when (review) {
                    is HardwareKeyReview.Refused -> showMessage(review.message, done = true)
                    is HardwareKeyReview.Request ->
                        if (isDestroyed) {
                            HardwareKeyNative.cancel(applicationContext, review.handle)
                        } else {
                            request = review
                            showReview(review)
                        }
                }
            }
        }
    }

    private fun showReview(review: HardwareKeyReview.Request) {
        content.removeAllViews()
        addText(review.title, size = 22f)
        for ((name, value) in review.lines) {
            addText(name, size = 13f, top = 12)
            addText(value, size = 16f)
        }
        addText(getString(R.string.hardware_key_key), size = 13f, top = 12)
        val keys = Spinner(this).apply {
            adapter = ArrayAdapter(context, android.R.layout.simple_spinner_dropdown_item, review.keys)
            setSelection(review.key, false)
        }
        keys.onItemSelectedListener = object : android.widget.AdapterView.OnItemSelectedListener {
            override fun onItemSelected(parent: android.widget.AdapterView<*>?, view: View?, position: Int, id: Long) {
                // Each key can stand for other content, so it is checked and shown anew.
                if (position != review.key) load(position)
            }

            override fun onNothingSelected(parent: android.widget.AdapterView<*>?) = Unit
        }
        content.addView(keys)
        val entry = EditText(this).apply {
            id = View.generateViewId()
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD
            imeOptions = EditorInfo.IME_FLAG_NO_PERSONALIZED_LEARNING or EditorInfo.IME_ACTION_DONE
            isSaveEnabled = false
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                importantForAutofill = View.IMPORTANT_FOR_AUTOFILL_NO
            }
        }
        // Above the field, not in it: there it would be gone once someone types.
        addText(getString(review.pinLabel), size = 13f, top = 12).labelFor = entry.id
        content.addView(entry)
        addText(getString(review.pinHint), size = 13f, dim = true)
        addButton(review.title) {
            if (entry.text.isEmpty()) return@addButton
            val chars = CharArray(entry.length()).also { entry.text.getChars(0, it.size, it, 0) }
            entry.text.clear()
            val encoded = Charsets.UTF_8.encode(CharBuffer.wrap(chars))
            chars.fill('\u0000')
            val typed = ByteArray(encoded.remaining()).also { encoded.get(it) }
            encoded.array().fill(0)
            synchronized(lock) { pin = typed }
            waitForKey()
        }
        addButton(getString(android.R.string.cancel)) { finish() }
        (content.parent as ScrollView).scrollTo(0, 0)
    }

    private fun waitForKey() {
        val hasNfc = nfc?.isEnabled == true
        val hasUsb = packageManager.hasSystemFeature("android.hardware.usb.host")
        if (!hasNfc && !hasUsb) {
            forgetPin()
            showMessage(getString(R.string.hardware_key_no_connection), done = true)
            return
        }
        showMessage(
            getString(if (hasNfc) R.string.hardware_key_connect else R.string.hardware_key_connect_usb),
            done = false,
        )
        startReading()
    }

    private fun startReading() {
        val flags = NfcAdapter.FLAG_READER_NFC_A or NfcAdapter.FLAG_READER_NFC_B or NfcAdapter.FLAG_READER_SKIP_NDEF_CHECK
        nfc?.enableReaderMode(this, this, flags, null)
        lookForUsbKey(ask = true)
    }

    /** Called off the main thread, with a key held to the phone. */
    override fun onTagDiscovered(tag: Tag) = use(overUsb = false) { NfcLink.open(tag) }

    private fun lookForUsbKey(ask: Boolean) {
        val fido = request?.fido ?: return
        if (synchronized(lock) { pin == null }) return
        val key: UsbDevice = usb.deviceList.values.singleOrNull(UsbLink::isKey) ?: return
        if (usb.hasPermission(key)) {
            use(overUsb = true) { UsbLink.open(usb, key, fido) }
        } else if (ask) {
            // Mutable, because Android adds the answer. Only this app gets it.
            val flags = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) PendingIntent.FLAG_MUTABLE else 0
            val answer = Intent(ACTION_PERMISSION).setPackage(packageName)
            usb.requestPermission(key, PendingIntent.getBroadcast(this, 0, answer, flags))
        } else {
            forgetPin()
            showMessage(getString(R.string.hardware_key_no_permission), done = true)
        }
    }

    /** Takes the PIN, so that only the first key that shows up is asked, and only once. */
    private fun use(overUsb: Boolean, open: () -> HardwareKeyLink?) {
        val handle = request?.handle ?: return
        val typed = synchronized(lock) {
            val taken = pin ?: return
            pin = null
            working = true
            taken
        }
        runOnUiThread { showMessage(getString(R.string.hardware_key_touch), done = false) }
        worker.execute {
            val problem = try {
                val link = open()
                if (link == null) {
                    getString(R.string.hardware_key_unsuitable)
                } else {
                    (link as AutoCloseable).use { HardwareKeyNative.run(applicationContext, handle, typed, link, overUsb) }
                }
            } catch (_: IOException) {
                getString(R.string.hardware_key_removed)
            } catch (_: SecurityException) {
                getString(R.string.hardware_key_no_permission)
            } finally {
                typed.fill(0)
                working = false
            }
            runOnUiThread { showMessage(problem ?: getString(R.string.hardware_key_done), done = true) }
        }
    }

    private fun forgetPin() = synchronized(lock) {
        pin?.fill(0)
        pin = null
    }

    private fun showMessage(text: String, done: Boolean) {
        if (isDestroyed) return
        content.removeAllViews()
        addText(text, size = 18f)
        addButton(getString(if (done) R.string.hardware_key_close else android.R.string.cancel)) {
            val shown = request
            if (working && shown != null) {
                // Stays until the key has answered, and then says how it ended.
                HardwareKeyNative.cancel(applicationContext, shown.handle)
            } else {
                finish()
            }
        }
    }

    private fun addText(text: String, size: Float, top: Int = 0, dim: Boolean = false): TextView {
        val view = TextView(this).apply {
            this.text = text
            textSize = size
            setTextColor(if (MainActivity.isLight()) Color.BLACK else Color.WHITE)
            if (dim) alpha = 0.7f
            setPadding(0, dp(top), 0, 0)
        }
        content.addView(view)
        return view
    }

    private fun addButton(label: String, onClick: () -> Unit) {
        content.addView(
            Button(this).apply {
                text = label
                isAllCaps = false
                filterTouchesWhenObscured = true
                setOnClickListener { onClick() }
            },
        )
    }

    private fun dp(value: Int): Int = (value * resources.displayMetrics.density).toInt()

    companion object {
        private const val EXTRA_ID = "request_id"
        private const val ACTION_PERMISSION = "com.workfort.app.HARDWARE_KEY_PERMISSION"

        fun intent(context: Context, requestId: String): Intent =
            Intent(context, HardwareKeyActivity::class.java).putExtra(EXTRA_ID, requestId)
    }
}
