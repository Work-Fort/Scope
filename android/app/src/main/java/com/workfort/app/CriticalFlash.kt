package com.workfort.app

import android.content.Context
import android.hardware.camera2.CameraCharacteristics
import android.hardware.camera2.CameraManager
import android.os.Handler
import android.os.Looper
import android.util.Log

/**
 * Blinks the rear camera flash for a critical notification. `setTorchMode` needs no
 * permission. Does nothing without a flash, while the camera is in use, or when the
 * torch is already on (switching it off would take away the user's flashlight).
 */
class CriticalFlash(context: Context) {
    private val cameras = context.getSystemService(Context.CAMERA_SERVICE) as? CameraManager
    private val handler = Handler(Looper.getMainLooper())

    // Main thread only.
    private var running: Pulse? = null

    /** Starts one series of blinks unless one is running. Callable from any thread. */
    fun pulse() {
        handler.post {
            if (running != null) return@post
            val manager = cameras ?: return@post
            val cameraId = rearFlash(manager) ?: return@post
            running = Pulse(manager, cameraId).also { it.start() }
        }
    }

    /** Ends a running series, with the flash off. */
    fun stop() {
        handler.post { running?.finish() }
    }

    private fun rearFlash(manager: CameraManager): String? = try {
        manager.cameraIdList.firstOrNull { id ->
            val c = manager.getCameraCharacteristics(id)
            c.get(CameraCharacteristics.FLASH_INFO_AVAILABLE) == true &&
                c.get(CameraCharacteristics.LENS_FACING) == CameraCharacteristics.LENS_FACING_BACK
        }
    } catch (e: Exception) {
        Log.i(TAG, "No camera flash: ${e.javaClass.simpleName}")
        null
    }

    private inner class Pulse(
        private val manager: CameraManager,
        private val cameraId: String,
    ) : CameraManager.TorchCallback() {
        private var started = false
        private var lit = false
        private val timeout = Runnable { finish() }
        private var next: Runnable? = null

        fun start() {
            handler.postDelayed(timeout, TIMEOUT_MS)
            try {
                // Reports the torch's current state first, which decides whether to blink.
                manager.registerTorchCallback(this, handler)
            } catch (e: Exception) {
                Log.i(TAG, "Camera flash unavailable: ${e.javaClass.simpleName}")
                finish()
            }
        }

        override fun onTorchModeChanged(cameraId: String, enabled: Boolean) {
            if (cameraId != this.cameraId || started || running !== this) return
            started = true
            if (enabled) finish() else step(0)
        }

        override fun onTorchModeUnavailable(cameraId: String) {
            if (cameraId == this.cameraId) finish()
        }

        private fun step(index: Int) {
            if (running !== this) return
            if (index >= BLINKS * 2 || !setTorch(index % 2 == 0)) {
                finish()
                return
            }
            next = Runnable { step(index + 1) }.also { handler.postDelayed(it, STEP_MS) }
        }

        private fun setTorch(on: Boolean): Boolean = try {
            manager.setTorchMode(cameraId, on)
            lit = on
            true
        } catch (e: Exception) {
            // Camera in use, disabled by policy, or gone.
            Log.i(TAG, "Camera flash unavailable: ${e.javaClass.simpleName}")
            false
        }

        fun finish() {
            if (running !== this) return
            running = null
            handler.removeCallbacks(timeout)
            next?.let { handler.removeCallbacks(it) }
            if (lit) setTorch(false)
            try {
                manager.unregisterTorchCallback(this)
            } catch (_: Exception) {}
        }
    }

    companion object {
        private const val TAG = "CriticalFlash"
        private const val BLINKS = 3
        private const val STEP_MS = 180L
        private const val TIMEOUT_MS = 3_000L
    }
}
