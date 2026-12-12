package com.workfort.app

import android.Manifest
import android.annotation.SuppressLint
import android.content.Context
import android.content.pm.PackageManager
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaRecorder
import android.os.SystemClock
import android.util.Log
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat
import com.k2fsa.sherpa.onnx.FeatureConfig
import com.k2fsa.sherpa.onnx.OfflineModelConfig
import com.k2fsa.sherpa.onnx.OfflineRecognizer
import com.k2fsa.sherpa.onnx.OfflineRecognizerConfig
import com.k2fsa.sherpa.onnx.OfflineWhisperModelConfig
import com.k2fsa.sherpa.onnx.OnlineModelConfig
import com.k2fsa.sherpa.onnx.OnlineRecognizer
import com.k2fsa.sherpa.onnx.OnlineRecognizerConfig
import com.k2fsa.sherpa.onnx.OnlineStream
import com.k2fsa.sherpa.onnx.OnlineTransducerModelConfig
import okhttp3.Call
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.util.Locale
import java.util.concurrent.Executors
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import kotlin.math.sqrt

/**
 * On-device speech-to-text manager backed by sherpa-onnx:
 * - `live.en`: real-time word-by-word streaming Zipformer English (`OnlineRecognizer`)
 * - `tiny.en` / `base.en` / `small.en`: offline Whisper ONNX (`OfflineRecognizer`)
 * Models are downloaded and cached in app-private storage on first use.
 */
class WhisperDictationManager(
    private val activity: MainActivity,
    private val emitJsonEvent: (eventName: String, jsonPayload: String) -> Unit,
) {
    private data class ModelFileSpec(
        val fileName: String,
        val url: String,
        val weight: Double,
    )

    private val prefs = activity.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
    private val httpClient = OkHttpClient.Builder()
        .connectTimeout(30, TimeUnit.SECONDS)
        .readTimeout(120, TimeUnit.SECONDS)
        .followRedirects(true)
        .build()

    private val worker = Executors.newSingleThreadExecutor { r ->
        Thread(r, "WorkFortWhisperWorker").apply { isDaemon = true }
    }

    private val stateLock = Any()

    @Volatile private var currentState: String = STATE_IDLE
    @Volatile private var selectedModel: String = loadInitialModel()
    @Volatile private var downloadProgress: Int = 0
    @Volatile private var currentElapsedMs: Long = 0L
    @Volatile private var currentLevel: Double = 0.0
    @Volatile private var currentError: String? = null
    @Volatile private var pendingStartAfterPermission: Boolean = false
    @Volatile private var cancelled: Boolean = false
    @Volatile private var activeDownloadCall: Call? = null

    @Volatile private var isRecording: Boolean = false
    @Volatile private var isStreamingSession: Boolean = false
    private var audioRecord: AudioRecord? = null
    private var audioThread: Thread? = null
    private var decodeThread: Thread? = null
    private var streamQueue: LinkedBlockingQueue<FloatArray>? = null
    private var recordedChunks: MutableList<FloatArray> = ArrayList()
    private var recordedSampleCount: Int = 0
    private var recordStartMs: Long = 0L

    private var cachedOfflineRecognizer: OfflineRecognizer? = null
    private var cachedOfflineModelId: String? = null
    private var cachedOnlineRecognizer: OnlineRecognizer? = null
    private var cachedOnlineModelId: String? = null

    private fun loadInitialModel(): String {
        if (!prefs.getBoolean(KEY_MODEL_EXPLICIT, false)) {
            return DEFAULT_MODEL
        }
        return sanitizeModel(prefs.getString(KEY_MODEL, DEFAULT_MODEL) ?: DEFAULT_MODEL)
    }

    fun getStatusJson(): String = buildStatusJson()

    fun setModel(modelId: String) {
        val next = sanitizeModel(modelId)
        synchronized(stateLock) {
            selectedModel = next
            prefs.edit()
                .putString(KEY_MODEL, next)
                .putBoolean(KEY_MODEL_EXPLICIT, true)
                .apply()
            if (currentState == STATE_ERROR) {
                currentState = STATE_IDLE
                currentError = null
            }
        }
        worker.execute {
            if (cachedOfflineModelId != null && cachedOfflineModelId != next) {
                releaseOfflineRecognizerLocked()
            }
            if (cachedOnlineModelId != null && cachedOnlineModelId != next) {
                releaseOnlineRecognizerLocked()
            }
        }
        emitState()
    }

    fun downloadModel(modelId: String) {
        val target = sanitizeModel(modelId)
        synchronized(stateLock) {
            if (currentState != STATE_IDLE && currentState != STATE_ERROR) return
            selectedModel = target
            prefs.edit()
                .putString(KEY_MODEL, target)
                .putBoolean(KEY_MODEL_EXPLICIT, true)
                .apply()
            cancelled = false
            currentError = null
        }
        worker.execute {
            if (!isModelDownloaded(target)) {
                if (!downloadModelFiles(target)) return@execute
            }
            if (!cancelled) {
                updateState(STATE_IDLE, progress = 100, elapsedMs = 0L, level = 0.0, error = null)
            }
        }
    }

    fun startDictation() {
        Log.i(TAG, "startDictation called: hasPermission=${hasAudioPermission()}, state=$currentState, model=$selectedModel")
        if (!hasAudioPermission()) {
            pendingStartAfterPermission = true
            activity.runOnUiThread {
                Log.i(TAG, "Requesting RECORD_AUDIO runtime permission")
                ActivityCompat.requestPermissions(
                    activity,
                    arrayOf(Manifest.permission.RECORD_AUDIO),
                    MainActivity.REQ_RECORD_AUDIO,
                )
            }
            return
        }

        val activeModel: String
        synchronized(stateLock) {
            if (currentState == STATE_LISTENING) {
                stopDictation()
                return
            }
            if (currentState == STATE_DOWNLOADING ||
                currentState == STATE_LOADING ||
                currentState == STATE_TRANSCRIBING
            ) {
                return
            }
            cancelled = false
            currentError = null
            downloadProgress = 0
            currentElapsedMs = 0L
            currentLevel = 0.0
            activeModel = selectedModel
        }

        if (isStreamingModel(activeModel)) {
            worker.execute {
                try {
                    if (!isModelDownloaded(activeModel)) {
                        if (!downloadModelFiles(activeModel)) return@execute
                    }
                    if (cancelled) return@execute
                    val recognizer = ensureOnlineRecognizer(activeModel) ?: return@execute
                    if (!cancelled) {
                        startStreamingCapture(activeModel, recognizer)
                    }
                } catch (t: Throwable) {
                    Log.e(TAG, "Streaming dictation initialization failed", t)
                    if (!cancelled) {
                        updateState(
                            STATE_ERROR,
                            progress = 0,
                            elapsedMs = 0L,
                            level = 0.0,
                            error = t.message ?: "Unable to initialize live dictation",
                        )
                    }
                }
            }
            return
        }

        if (isModelDownloaded(activeModel)) {
            startOfflineAudioCapture()
            return
        }

        worker.execute {
            if (!downloadModelFiles(activeModel)) return@execute
            if (!cancelled) {
                startOfflineAudioCapture()
            }
        }
    }

    fun stopDictation() {
        Log.i(TAG, "stopDictation called: state=$currentState, isRecording=$isRecording, streaming=$isStreamingSession")
        val wasListening: Boolean
        val wasStreaming: Boolean
        synchronized(stateLock) {
            wasListening = currentState == STATE_LISTENING || isRecording
            if (!wasListening) return
            isRecording = false
            wasStreaming = isStreamingSession
        }

        if (wasStreaming) {
            val durationMs = maxOf(0L, SystemClock.elapsedRealtime() - recordStartMs)
            updateState(
                STATE_TRANSCRIBING,
                progress = 0,
                elapsedMs = durationMs,
                level = 0.0,
                error = null,
            )
            worker.execute {
                finishAudioCapture()
                streamQueue?.offer(STOP_SENTINEL)
                val dec = synchronized(stateLock) { decodeThread }
                if (dec != null && Thread.currentThread() !== dec) {
                    try {
                        dec.join(4000L)
                    } catch (_: InterruptedException) {
                    }
                }
            }
            return
        }

        val captured = finishAudioCapture()
        if (cancelled || captured.size < MIN_CAPTURE_SAMPLES) {
            updateState(STATE_IDLE, progress = 0, elapsedMs = 0L, level = 0.0, error = null)
            return
        }

        val activeModel = selectedModel
        val durationMs = (captured.size * 1000L) / SAMPLE_RATE
        worker.execute {
            if (cancelled) return@execute
            try {
                val recognizer = ensureOfflineRecognizer(activeModel) ?: return@execute
                if (cancelled) return@execute

                updateState(
                    STATE_TRANSCRIBING,
                    progress = 0,
                    elapsedMs = durationMs,
                    level = 0.0,
                    error = null,
                )

                val segments = ArrayList<String>()
                var offset = 0
                while (offset < captured.size && !cancelled) {
                    val end = minOf(offset + MAX_CHUNK_SAMPLES, captured.size)
                    val chunk = if (offset == 0 && end == captured.size) {
                        captured
                    } else {
                        captured.copyOfRange(offset, end)
                    }
                    val stream = recognizer.createStream()
                    try {
                        stream.acceptWaveform(chunk, SAMPLE_RATE)
                        recognizer.decode(stream)
                        val cleaned = cleanTranscript(recognizer.getResult(stream).text)
                        if (cleaned.isNotEmpty()) {
                            segments.add(cleaned)
                        }
                    } finally {
                        stream.release()
                    }
                    offset = end
                }

                if (cancelled) {
                    updateState(STATE_IDLE, progress = 0, elapsedMs = 0L, level = 0.0, error = null)
                    return@execute
                }

                val text = segments.joinToString(" ").replace(WHITESPACE_RE, " ").trim()
                if (text.isNotEmpty()) {
                    val payload = JSONObject().apply {
                        put("text", text)
                        put("durationMs", durationMs)
                        put("model", activeModel)
                        put("streaming", false)
                    }.toString()
                    emitJsonEvent("workfort:dictation-result", payload)
                }
                updateState(STATE_IDLE, progress = 0, elapsedMs = 0L, level = 0.0, error = null)
            } catch (t: Throwable) {
                Log.e(TAG, "Whisper transcription failed", t)
                if (!cancelled) {
                    updateState(
                        STATE_ERROR,
                        progress = 0,
                        elapsedMs = 0L,
                        level = 0.0,
                        error = t.message ?: "Transcription failed",
                    )
                }
            }
        }
    }

    fun cancelDictation() {
        val wasStreaming: Boolean
        synchronized(stateLock) {
            wasStreaming = isStreamingSession
            cancelled = true
            pendingStartAfterPermission = false
            isRecording = false
            isStreamingSession = false
        }
        try {
            activeDownloadCall?.cancel()
        } catch (_: Exception) {
        }
        streamQueue?.offer(STOP_SENTINEL)
        finishAudioCapture()
        val dec = synchronized(stateLock) {
            val t = decodeThread
            decodeThread = null
            streamQueue = null
            t
        }
        if (dec != null && Thread.currentThread() !== dec) {
            try {
                dec.join(800L)
            } catch (_: InterruptedException) {
            }
        }
        if (wasStreaming) {
            emitJsonEvent("workfort:dictation-cancel", "{}")
        }
        updateState(STATE_IDLE, progress = 0, elapsedMs = 0L, level = 0.0, error = null)
    }

    fun onPermissionResult(granted: Boolean) {
        val shouldStart = pendingStartAfterPermission
        pendingStartAfterPermission = false
        Log.i(TAG, "onPermissionResult: granted=$granted, shouldStart=$shouldStart")
        if (!granted) {
            updateState(
                STATE_ERROR,
                progress = 0,
                elapsedMs = 0L,
                level = 0.0,
                error = "Microphone permission denied. Allow Microphone for WorkFort in Android Settings.",
            )
            return
        }
        emitState()
        if (shouldStart) {
            startDictation()
        }
    }

    fun shutdown() {
        cancelled = true
        isRecording = false
        isStreamingSession = false
        try {
            activeDownloadCall?.cancel()
        } catch (_: Exception) {
        }
        streamQueue?.offer(STOP_SENTINEL)
        finishAudioCapture()
        worker.execute {
            releaseRecognizersLocked()
        }
        worker.shutdown()
    }

    private fun hasAudioPermission(): Boolean =
        ContextCompat.checkSelfPermission(activity, Manifest.permission.RECORD_AUDIO) ==
            PackageManager.PERMISSION_GRANTED

    private fun sanitizeModel(raw: String): String =
        if (SUPPORTED_MODELS.contains(raw)) raw else DEFAULT_MODEL

    private fun isStreamingModel(modelId: String): Boolean = modelId == STREAMING_MODEL_ID

    private fun modelDir(modelId: String): File =
        File(File(activity.filesDir, "whisper"), modelId)

    private fun modelSpecs(modelId: String): List<ModelFileSpec> {
        if (modelId == STREAMING_MODEL_ID) {
            val baseUrl =
                "https://huggingface.co/csukuangfj/sherpa-onnx-streaming-zipformer-en-2023-06-26/resolve/main"
            return listOf(
                ModelFileSpec(
                    "encoder-epoch-99-avg-1-chunk-16-left-128.int8.onnx",
                    "$baseUrl/encoder-epoch-99-avg-1-chunk-16-left-128.int8.onnx",
                    0.95,
                ),
                ModelFileSpec(
                    "decoder-epoch-99-avg-1-chunk-16-left-128.onnx",
                    "$baseUrl/decoder-epoch-99-avg-1-chunk-16-left-128.onnx",
                    0.03,
                ),
                ModelFileSpec(
                    "joiner-epoch-99-avg-1-chunk-16-left-128.int8.onnx",
                    "$baseUrl/joiner-epoch-99-avg-1-chunk-16-left-128.int8.onnx",
                    0.015,
                ),
                ModelFileSpec("tokens.txt", "$baseUrl/tokens.txt", 0.005),
            )
        }

        val baseUrl = "https://huggingface.co/csukuangfj/sherpa-onnx-whisper-$modelId/resolve/main"
        return listOf(
            ModelFileSpec("$modelId-encoder.int8.onnx", "$baseUrl/$modelId-encoder.int8.onnx", 0.22),
            ModelFileSpec("$modelId-decoder.int8.onnx", "$baseUrl/$modelId-decoder.int8.onnx", 0.77),
            ModelFileSpec("$modelId-tokens.txt", "$baseUrl/$modelId-tokens.txt", 0.01),
        )
    }

    private fun isModelDownloaded(modelId: String): Boolean {
        val dir = modelDir(modelId)
        return modelSpecs(modelId).all { spec ->
            val f = File(dir, spec.fileName)
            f.isFile && f.length() > 0L
        }
    }

    private fun downloadModelFiles(modelId: String): Boolean {
        val dir = modelDir(modelId)
        if (!dir.exists() && !dir.mkdirs()) {
            updateState(STATE_ERROR, error = "Unable to create voice model directory")
            return false
        }

        val specs = modelSpecs(modelId)
        var completedWeight = 0.0
        updateState(STATE_DOWNLOADING, progress = 0, elapsedMs = 0L, level = 0.0, error = null)

        for (spec in specs) {
            if (cancelled) {
                updateState(STATE_IDLE, progress = 0, elapsedMs = 0L, level = 0.0, error = null)
                return false
            }
            val dest = File(dir, spec.fileName)
            if (dest.isFile && dest.length() > 0L) {
                completedWeight += spec.weight
                updateState(
                    STATE_DOWNLOADING,
                    progress = (completedWeight * 100.0).toInt().coerceIn(0, 99),
                    error = null,
                )
                continue
            }

            val tmp = File(dir, "${spec.fileName}.tmp")
            if (tmp.exists()) tmp.delete()

            val req = Request.Builder().url(spec.url).build()
            val call = httpClient.newCall(req)
            activeDownloadCall = call
            try {
                call.execute().use { resp ->
                    if (!resp.isSuccessful) {
                        throw IllegalStateException("HTTP ${resp.code} downloading ${spec.fileName}")
                    }
                    val body = resp.body ?: throw IllegalStateException("Empty body for ${spec.fileName}")
                    val totalBytes = body.contentLength()
                    var downloadedBytes = 0L
                    var lastEmitMs = 0L

                    FileOutputStream(tmp).use { out ->
                        body.byteStream().use { input ->
                            val buf = ByteArray(32768)
                            while (true) {
                                if (cancelled) {
                                    throw InterruptedException("Cancelled")
                                }
                                val read = input.read(buf)
                                if (read <= 0) break
                                out.write(buf, 0, read)
                                downloadedBytes += read
                                if (totalBytes > 0) {
                                    val now = SystemClock.elapsedRealtime()
                                    if (now - lastEmitMs >= 150L) {
                                        lastEmitMs = now
                                        val frac = downloadedBytes.toDouble() / totalBytes.toDouble()
                                        val pct = ((completedWeight + spec.weight * frac) * 100.0)
                                            .toInt()
                                            .coerceIn(0, 99)
                                        if (pct != downloadProgress) {
                                            updateState(STATE_DOWNLOADING, progress = pct, error = null)
                                        }
                                    }
                                }
                            }
                        }
                    }

                    if (tmp.length() <= 0L) {
                        throw IllegalStateException("Downloaded empty file ${spec.fileName}")
                    }
                    if (dest.exists()) dest.delete()
                    if (!tmp.renameTo(dest)) {
                        throw IllegalStateException("Failed saving ${spec.fileName}")
                    }
                }
            } catch (t: Throwable) {
                tmp.delete()
                if (cancelled) {
                    updateState(STATE_IDLE, progress = 0, elapsedMs = 0L, level = 0.0, error = null)
                } else {
                    Log.e(TAG, "Model download failed for $modelId/${spec.fileName}", t)
                    updateState(
                        STATE_ERROR,
                        progress = 0,
                        error = "Download failed: ${t.message ?: spec.fileName}",
                    )
                }
                return false
            } finally {
                activeDownloadCall = null
            }

            completedWeight += spec.weight
        }

        return true
    }

    @SuppressLint("MissingPermission")
    private fun startStreamingCapture(activeModel: String, recognizer: OnlineRecognizer) {
        if (!hasAudioPermission() || cancelled) return

        val minBufBytes = AudioRecord.getMinBufferSize(
            SAMPLE_RATE,
            AudioFormat.CHANNEL_IN_MONO,
            AudioFormat.ENCODING_PCM_16BIT,
        )
        if (minBufBytes <= 0) {
            updateState(STATE_ERROR, error = "Audio hardware unavailable on this device")
            return
        }

        // 100ms chunks give responsive word-by-word updates without CPU overhead.
        val bufferBytes = maxOf(minBufBytes * 2, (SAMPLE_RATE / 10) * 2)
        val recorder = createRecorder(bufferBytes)
        if (recorder == null) {
            updateState(STATE_ERROR, error = "Unable to open microphone")
            return
        }

        val queue = LinkedBlockingQueue<FloatArray>()
        synchronized(stateLock) {
            recordedChunks = ArrayList()
            recordedSampleCount = 0
            audioRecord = recorder
            streamQueue = queue
            isRecording = true
            isStreamingSession = true
            recordStartMs = SystemClock.elapsedRealtime()
            currentState = STATE_LISTENING
            currentElapsedMs = 0L
            currentLevel = 0.0
            currentError = null
        }

        val decoder = Thread({
            var stream: OnlineStream? = null
            val committedSegments = ArrayList<String>()
            var lastEmittedText = ""
            try {
                stream = recognizer.createStream()
                while (!cancelled) {
                    val chunk = queue.take()
                    if (chunk === STOP_SENTINEL || cancelled) break
                    stream.acceptWaveform(chunk, SAMPLE_RATE)
                    while (!cancelled && recognizer.isReady(stream)) {
                        recognizer.decode(stream)
                    }
                    val rawUtterance = cleanTranscript(recognizer.getResult(stream).text)
                    val formatted = formatStreamingUtterance(rawUtterance)
                    val liveText = combineSegments(committedSegments, formatted)
                    if (liveText.isNotEmpty() && liveText != lastEmittedText && !cancelled) {
                        lastEmittedText = liveText
                        val payload = JSONObject().apply {
                            put("text", liveText)
                            put("model", activeModel)
                        }.toString()
                        emitJsonEvent("workfort:dictation-partial", payload)
                    }
                    if (recognizer.isEndpoint(stream) && formatted.isNotEmpty()) {
                        committedSegments.add(formatted)
                        recognizer.reset(stream)
                    }
                }

                if (!cancelled && stream != null) {
                    stream.acceptWaveform(FloatArray(SAMPLE_RATE / 2), SAMPLE_RATE)
                    stream.inputFinished()
                    while (!cancelled && recognizer.isReady(stream)) {
                        recognizer.decode(stream)
                    }
                    val tailSegment = formatStreamingUtterance(cleanTranscript(recognizer.getResult(stream).text))
                    val finalText = combineSegments(committedSegments, tailSegment).ifEmpty { lastEmittedText }
                    val durationMs = maxOf(0L, SystemClock.elapsedRealtime() - recordStartMs)
                    if (finalText.isNotEmpty()) {
                        val payload = JSONObject().apply {
                            put("text", finalText)
                            put("durationMs", durationMs)
                            put("model", activeModel)
                            put("streaming", true)
                        }.toString()
                        emitJsonEvent("workfort:dictation-result", payload)
                    }
                }
            } catch (t: Throwable) {
                Log.e(TAG, "Streaming decode error", t)
                if (!cancelled) {
                    updateState(
                        STATE_ERROR,
                        progress = 0,
                        elapsedMs = 0L,
                        level = 0.0,
                        error = t.message ?: "Live transcription failed",
                    )
                    return@Thread
                }
            } finally {
                try {
                    stream?.release()
                } catch (_: Exception) {
                }
                synchronized(stateLock) {
                    isStreamingSession = false
                    streamQueue = null
                    decodeThread = null
                }
            }

            if (!cancelled) {
                updateState(STATE_IDLE, progress = 0, elapsedMs = 0L, level = 0.0, error = null)
            }
        }, "WorkFortStreamDecode")

        synchronized(stateLock) {
            decodeThread = decoder
        }
        emitState()

        try {
            recorder.startRecording()
            Log.i(TAG, "startStreamingCapture started recording with model=$activeModel")
        } catch (t: Throwable) {
            Log.e(TAG, "startRecording (streaming) failed", t)
            synchronized(stateLock) {
                isRecording = false
                isStreamingSession = false
                audioRecord = null
                streamQueue = null
                decodeThread = null
            }
            try {
                recorder.release()
            } catch (_: Exception) {
            }
            updateState(STATE_ERROR, error = t.message ?: "Unable to start microphone")
            return
        }

        decoder.start()

        val captureThread = Thread({
            val shortBuf = ShortArray((SAMPLE_RATE / 10))
            var lastUiMs = 0L
            while (isRecording && !cancelled) {
                val read = recorder.read(shortBuf, 0, shortBuf.size)
                if (read <= 0) continue

                val floats = FloatArray(read)
                var sumSq = 0.0
                for (i in 0 until read) {
                    val norm = shortBuf[i] / 32768.0f
                    floats[i] = norm
                    sumSq += norm * norm
                }

                queue.offer(floats)
                val now = SystemClock.elapsedRealtime()
                val elapsed = now - recordStartMs
                if (now - lastUiMs >= 120L) {
                    lastUiMs = now
                    val rms = sqrt(sumSq / read)
                    val level = (rms * 6.0).coerceIn(0.0, 1.0)
                    currentElapsedMs = elapsed
                    currentLevel = level
                    emitState()
                }

                if (elapsed >= MAX_RECORD_DURATION_MS) {
                    activity.runOnUiThread { stopDictation() }
                    break
                }
            }
        }, "WorkFortWhisperAudio")
        synchronized(stateLock) {
            audioThread = captureThread
        }
        captureThread.start()
    }

    @SuppressLint("MissingPermission")
    private fun startOfflineAudioCapture() {
        if (!hasAudioPermission()) return

        val minBufBytes = AudioRecord.getMinBufferSize(
            SAMPLE_RATE,
            AudioFormat.CHANNEL_IN_MONO,
            AudioFormat.ENCODING_PCM_16BIT,
        )
        if (minBufBytes <= 0) {
            updateState(STATE_ERROR, error = "Audio hardware unavailable on this device")
            return
        }

        val bufferBytes = maxOf(minBufBytes * 2, SAMPLE_RATE / 5 * 2)
        val recorder = createRecorder(bufferBytes)
        if (recorder == null) {
            updateState(STATE_ERROR, error = "Unable to open microphone")
            return
        }

        synchronized(stateLock) {
            recordedChunks = ArrayList()
            recordedSampleCount = 0
            audioRecord = recorder
            isRecording = true
            isStreamingSession = false
            recordStartMs = SystemClock.elapsedRealtime()
            currentState = STATE_LISTENING
            currentElapsedMs = 0L
            currentLevel = 0.0
            currentError = null
        }
        emitState()

        try {
            recorder.startRecording()
            Log.i(TAG, "startOfflineAudioCapture started recording with model=$selectedModel")
        } catch (t: Throwable) {
            Log.e(TAG, "startRecording failed", t)
            isRecording = false
            try {
                recorder.release()
            } catch (_: Exception) {
            }
            audioRecord = null
            updateState(STATE_ERROR, error = t.message ?: "Unable to start microphone")
            return
        }

        val thread = Thread({
            val shortBuf = ShortArray(bufferBytes / 2)
            var lastUiMs = 0L
            while (isRecording && !cancelled) {
                val read = recorder.read(shortBuf, 0, shortBuf.size)
                if (read <= 0) continue

                val floats = FloatArray(read)
                var sumSq = 0.0
                for (i in 0 until read) {
                    val norm = shortBuf[i] / 32768.0f
                    floats[i] = norm
                    sumSq += norm * norm
                }

                var autoStop = false
                synchronized(stateLock) {
                    if (isRecording) {
                        recordedChunks.add(floats)
                        recordedSampleCount += read
                        if (recordedSampleCount >= MAX_RECORD_SAMPLES) {
                            autoStop = true
                        }
                    }
                }

                val now = SystemClock.elapsedRealtime()
                if (now - lastUiMs >= 120L) {
                    lastUiMs = now
                    val rms = sqrt(sumSq / read)
                    val level = (rms * 6.0).coerceIn(0.0, 1.0)
                    currentElapsedMs = now - recordStartMs
                    currentLevel = level
                    emitState()
                }

                if (autoStop) {
                    activity.runOnUiThread { stopDictation() }
                    break
                }
            }
        }, "WorkFortWhisperAudio")
        synchronized(stateLock) {
            audioThread = thread
        }
        thread.start()
    }

    @SuppressLint("MissingPermission")
    private fun createRecorder(bufferBytes: Int): AudioRecord? {
        val sources = intArrayOf(
            MediaRecorder.AudioSource.VOICE_RECOGNITION,
            MediaRecorder.AudioSource.MIC,
        )
        for (src in sources) {
            try {
                val rec = AudioRecord(
                    src,
                    SAMPLE_RATE,
                    AudioFormat.CHANNEL_IN_MONO,
                    AudioFormat.ENCODING_PCM_16BIT,
                    bufferBytes,
                )
                if (rec.state == AudioRecord.STATE_INITIALIZED) {
                    return rec
                }
                rec.release()
            } catch (_: Throwable) {
            }
        }
        return null
    }

    private fun finishAudioCapture(): FloatArray {
        val recorder: AudioRecord?
        val thread: Thread?
        synchronized(stateLock) {
            recorder = audioRecord
            thread = audioThread
            audioRecord = null
            audioThread = null
        }

        if (recorder != null) {
            try {
                if (recorder.recordingState == AudioRecord.RECORDSTATE_RECORDING) {
                    recorder.stop()
                }
            } catch (_: Exception) {
            }
            try {
                recorder.release()
            } catch (_: Exception) {
            }
        }

        if (thread != null && Thread.currentThread() !== thread) {
            try {
                thread.join(800L)
            } catch (_: InterruptedException) {
            }
        }

        synchronized(stateLock) {
            val total = recordedSampleCount
            if (total <= 0) {
                recordedChunks.clear()
                return FloatArray(0)
            }
            val merged = FloatArray(total)
            var pos = 0
            for (chunk in recordedChunks) {
                System.arraycopy(chunk, 0, merged, pos, chunk.size)
                pos += chunk.size
            }
            recordedChunks.clear()
            recordedSampleCount = 0
            return merged
        }
    }

    private fun ensureOnlineRecognizer(modelId: String): OnlineRecognizer? {
        synchronized(stateLock) {
            val existing = cachedOnlineRecognizer
            if (existing != null && cachedOnlineModelId == modelId) {
                return existing
            }
        }

        updateState(STATE_LOADING, progress = 100, elapsedMs = 0L, level = 0.0, error = null)
        releaseRecognizersLocked()

        val dir = modelDir(modelId)
        val encoder = File(dir, "encoder-epoch-99-avg-1-chunk-16-left-128.int8.onnx")
        val decoder = File(dir, "decoder-epoch-99-avg-1-chunk-16-left-128.onnx")
        val joiner = File(dir, "joiner-epoch-99-avg-1-chunk-16-left-128.int8.onnx")
        val tokens = File(dir, "tokens.txt")
        if (!encoder.isFile || !decoder.isFile || !joiner.isFile || !tokens.isFile) {
            updateState(STATE_ERROR, error = "Streaming model $modelId files are missing")
            return null
        }

        val threads = minOf(4, maxOf(1, Runtime.getRuntime().availableProcessors()))
        val config = OnlineRecognizerConfig(
            featConfig = FeatureConfig(
                sampleRate = SAMPLE_RATE,
                featureDim = 80,
            ),
            modelConfig = OnlineModelConfig(
                transducer = OnlineTransducerModelConfig(
                    encoder = encoder.absolutePath,
                    decoder = decoder.absolutePath,
                    joiner = joiner.absolutePath,
                ),
                tokens = tokens.absolutePath,
                numThreads = threads,
                provider = "cpu",
            ),
            decodingMethod = "greedy_search",
            enableEndpoint = true,
        )

        val recognizer = OnlineRecognizer(config = config)
        synchronized(stateLock) {
            cachedOnlineRecognizer = recognizer
            cachedOnlineModelId = modelId
        }
        return recognizer
    }

    private fun ensureOfflineRecognizer(modelId: String): OfflineRecognizer? {
        synchronized(stateLock) {
            val existing = cachedOfflineRecognizer
            if (existing != null && cachedOfflineModelId == modelId) {
                return existing
            }
        }

        updateState(STATE_LOADING, progress = 100, elapsedMs = 0L, level = 0.0, error = null)
        releaseRecognizersLocked()

        val dir = modelDir(modelId)
        val encoder = File(dir, "$modelId-encoder.int8.onnx")
        val decoder = File(dir, "$modelId-decoder.int8.onnx")
        val tokens = File(dir, "$modelId-tokens.txt")
        if (!encoder.isFile || !decoder.isFile || !tokens.isFile) {
            updateState(STATE_ERROR, error = "Whisper model $modelId files are missing")
            return null
        }

        val threads = minOf(4, maxOf(1, Runtime.getRuntime().availableProcessors()))
        val config = OfflineRecognizerConfig(
            featConfig = FeatureConfig(
                sampleRate = SAMPLE_RATE,
                featureDim = 80,
            ),
            modelConfig = OfflineModelConfig(
                whisper = OfflineWhisperModelConfig(
                    encoder = encoder.absolutePath,
                    decoder = decoder.absolutePath,
                    language = "en",
                    task = "transcribe",
                    tailPaddings = 1000,
                ),
                tokens = tokens.absolutePath,
                numThreads = threads,
                provider = "cpu",
            ),
        )

        val recognizer = OfflineRecognizer(config = config)
        synchronized(stateLock) {
            cachedOfflineRecognizer = recognizer
            cachedOfflineModelId = modelId
        }
        return recognizer
    }

    private fun releaseOfflineRecognizerLocked() {
        val old: OfflineRecognizer?
        synchronized(stateLock) {
            old = cachedOfflineRecognizer
            cachedOfflineRecognizer = null
            cachedOfflineModelId = null
        }
        try {
            old?.release()
        } catch (_: Exception) {
        }
    }

    private fun releaseOnlineRecognizerLocked() {
        val old: OnlineRecognizer?
        synchronized(stateLock) {
            old = cachedOnlineRecognizer
            cachedOnlineRecognizer = null
            cachedOnlineModelId = null
        }
        try {
            old?.release()
        } catch (_: Exception) {
        }
    }

    private fun releaseRecognizersLocked() {
        releaseOfflineRecognizerLocked()
        releaseOnlineRecognizerLocked()
    }

    private fun cleanTranscript(raw: String): String =
        raw.replace(BLANK_ARTIFACT_RE, " ")
            .replace(WHITESPACE_RE, " ")
            .trim()

    private fun formatStreamingUtterance(raw: String): String {
        val clean = raw.trim()
        if (clean.isEmpty()) return ""
        val lower = clean.lowercase(Locale.US)
        val withPronoun = PRONOUN_I_RE.replace(lower) { mr ->
            "I" + mr.groupValues[1]
        }
        val chars = withPronoun.toCharArray()
        for (i in chars.indices) {
            if (chars[i].isLetter()) {
                chars[i] = chars[i].uppercaseChar()
                break
            }
        }
        return String(chars)
    }

    private fun combineSegments(committed: List<String>, activeSegment: String): String {
        if (committed.isEmpty()) return activeSegment
        if (activeSegment.isEmpty()) return committed.joinToString(". ")
        return committed.joinToString(". ") + ". " + activeSegment
    }

    private fun updateState(
        state: String,
        progress: Int = downloadProgress,
        elapsedMs: Long = currentElapsedMs,
        level: Double = currentLevel,
        error: String? = currentError,
    ) {
        synchronized(stateLock) {
            currentState = state
            downloadProgress = progress
            currentElapsedMs = elapsedMs
            currentLevel = level
            currentError = error
        }
        emitState()
    }

    private fun emitState() {
        emitJsonEvent("workfort:dictation-state", buildStatusJson())
    }

    private fun buildStatusJson(): String =
        JSONObject().apply {
            put("state", currentState)
            put("model", selectedModel)
            put("models", JSONArray(SUPPORTED_MODELS))
            put("modelReady", isModelDownloaded(selectedModel))
            put("progress", downloadProgress)
            put("elapsedMs", currentElapsedMs)
            put("level", currentLevel)
            put("error", currentError ?: JSONObject.NULL)
            put("permissionGranted", hasAudioPermission())
        }.toString()

    companion object {
        private const val TAG = "WorkFortWhisper"
        private const val PREFS_NAME = "workfort_whisper"
        private const val KEY_MODEL = "selected_model"
        private const val KEY_MODEL_EXPLICIT = "model_explicit_v2"
        private const val STREAMING_MODEL_ID = "live.en"
        private const val DEFAULT_MODEL = STREAMING_MODEL_ID
        private val SUPPORTED_MODELS = listOf("live.en", "tiny.en", "base.en", "small.en")

        private const val STATE_IDLE = "idle"
        private const val STATE_DOWNLOADING = "downloading"
        private const val STATE_LOADING = "loading"
        private const val STATE_LISTENING = "listening"
        private const val STATE_TRANSCRIBING = "transcribing"
        private const val STATE_ERROR = "error"

        private const val SAMPLE_RATE = 16000
        private const val MIN_CAPTURE_SAMPLES = 4000
        private const val MAX_CHUNK_SAMPLES = SAMPLE_RATE * 28
        private const val MAX_RECORD_SAMPLES = SAMPLE_RATE * 120
        private const val MAX_RECORD_DURATION_MS = 120_000L

        private val STOP_SENTINEL = FloatArray(0)

        private val BLANK_ARTIFACT_RE =
            Regex("""(\[(?:BLANK_AUDIO|silence|music|noise)\]|\((?:silence|music|inaudible)\))""", RegexOption.IGNORE_CASE)
        private val WHITESPACE_RE = Regex("""\s+""")
        private val PRONOUN_I_RE = Regex("""\bi('m|'ve|'ll|'d)?\b""")
    }
}
