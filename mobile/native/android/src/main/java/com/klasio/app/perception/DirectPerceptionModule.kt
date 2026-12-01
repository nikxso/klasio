// Copyright 2026 Nikhil Soniya
// SPDX-License-Identifier: Apache-2.0

package com.klasio.app.perception

import android.content.ContentValues
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Matrix
import android.graphics.Paint
import android.graphics.RectF
import android.os.Environment
import android.provider.MediaStore
import android.util.Base64
import android.util.Log
import com.facebook.react.bridge.*
import com.facebook.react.uimanager.UIManagerHelper
import com.facebook.react.uimanager.common.UIManagerType
import com.mrousavy.camera.react.CameraView
import ai.onnxruntime.OnnxTensor
import ai.onnxruntime.OrtEnvironment
import ai.onnxruntime.OrtSession
import kotlinx.coroutines.*
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileOutputStream
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.nio.FloatBuffer
import kotlin.math.exp
import kotlin.math.max
import kotlin.math.min
import kotlin.math.sqrt

class DirectPerceptionModule(private val reactContext: ReactApplicationContext) :
    ReactContextBaseJavaModule(reactContext) {

    companion object {
        const val TAG = "DirectPerception"
        const val MODULE_NAME = "DirectPerception"
        private const val BIOMETRIC_EMBEDDING_SIZE = 512
    }

    private var ortEnv: OrtEnvironment? = null
    private var ortSession: OrtSession? = null
    private var recognizerSession: OrtSession? = null
    private var currentModelName: String = "YuNet"
    private var currentRecognizerName: String = "EdgeFace-XS"
    @Volatile private var batchEmbeddingVerified = false
    @Volatile private var batchEmbeddingDisabled = false
    @Volatile private var latestFrameBitmap: Bitmap? = null
    @Volatile private var latestFrameCapturedAtMs: Long = 0
    @Volatile private var latestFrameMirroredForEnrollment: Boolean = false
    private val scope = CoroutineScope(Dispatchers.Default + SupervisorJob())

    override fun getName(): String = MODULE_NAME

    private fun getModelFile(modelFileName: String): File {
        // Priority 1: Check /data/local/tmp/atten_lab/models/
        val labPath = File("/data/local/tmp/atten_lab/models/$modelFileName")
        if (labPath.exists() && labPath.canRead()) {
            Log.i(TAG, "Using model from lab storage: ${labPath.absolutePath}")
            return labPath
        }

        // Priority 2: Check app filesDir cache
        val localFile = File(reactContext.filesDir, modelFileName)
        if (localFile.exists() && localFile.length() > 0) {
            return localFile
        }

        // Priority 3: Extract from APK assets
        try {
            reactContext.assets.open("models/$modelFileName").use { input ->
                FileOutputStream(localFile).use { output ->
                    input.copyTo(output)
                }
            }
            Log.i(TAG, "Extracted model from assets: ${localFile.absolutePath} (${localFile.length()} bytes)")
            return localFile
        } catch (e: Exception) {
            Log.w(TAG, "Could not extract asset models/$modelFileName: ${e.message}")
        }

        return localFile
    }

    private fun ensureOrtInitialized(modelName: String = "YuNet") {
        if (ortEnv == null) {
            ortEnv = OrtEnvironment.getEnvironment()
        }

        if (ortSession == null || currentModelName != modelName) {
            val fileName = "yunet_2023mar.onnx"
            val modelFile = getModelFile(fileName)
            if (!modelFile.exists()) {
                throw IllegalStateException("Model file not found: ${modelFile.absolutePath}")
            }

            val opts = OrtSession.SessionOptions().apply {
                setIntraOpNumThreads(4)
                setOptimizationLevel(OrtSession.SessionOptions.OptLevel.ALL_OPT)
            }
            ortSession?.close()
            ortSession = ortEnv!!.createSession(modelFile.absolutePath, opts)
            currentModelName = modelName
            Log.i(TAG, "Loaded ONNX model '$modelName' from ${modelFile.absolutePath}")
        }
    }

    private fun ensureRecognizerInitialized(modelName: String = "EdgeFace-XS") {
        if (ortEnv == null) {
            ortEnv = OrtEnvironment.getEnvironment()
        }

        if (recognizerSession == null || currentRecognizerName != modelName) {
            val fileName = "edgeface_xs.onnx"
            val modelFile = getModelFile(fileName)
            if (!modelFile.exists()) {
                throw IllegalStateException("Recognizer model file not found: ${modelFile.absolutePath}")
            }

            val opts = OrtSession.SessionOptions().apply {
                setIntraOpNumThreads(4)
                setOptimizationLevel(OrtSession.SessionOptions.OptLevel.ALL_OPT)
            }
            recognizerSession?.close()
            recognizerSession = ortEnv!!.createSession(modelFile.absolutePath, opts)
            currentRecognizerName = modelName
            Log.i(TAG, "Loaded ONNX recognizer '$modelName' from ${modelFile.absolutePath}")

            // Verify output tensor produces valid 512-D embedding
            try {
                val testBuffer = FloatBuffer.allocate(1 * 3 * 112 * 112)
                val testTensor = OnnxTensor.createTensor(ortEnv, testBuffer, longArrayOf(1, 3, 112, 112))
                val inputName = recognizerSession!!.inputNames.iterator().next()
                val outputs = recognizerSession!!.run(mapOf(inputName to testTensor))
                val outTensor = outputs.get(0) as OnnxTensor
                val dim = outTensor.floatBuffer.capacity()
                testTensor.close()
                outputs.close()
                if (modelName.equals("EdgeFace-XS", ignoreCase = true) && dim != 512) {
                    throw IllegalStateException("EdgeFace-XS model output dimension is $dim, expected 512")
                }
                Log.i(TAG, "Verified ONNX recognizer '$modelName' output dimension = $dim")
            } catch (vErr: Exception) {
                Log.e(TAG, "Recognizer verification pass failed: ${vErr.message}", vErr)
                recognizerSession?.close()
                recognizerSession = null
                throw vErr
            }
        }
    }

    @ReactMethod
    fun initDetector(modelName: String, promise: Promise) {
        scope.launch {
            try {
                ensureOrtInitialized(modelName)
                promise.resolve(true)
            } catch (e: Exception) {
                promise.reject("INIT_ERROR", "Failed to initialize detector: ${e.message}", e)
            }
        }
    }

    @ReactMethod
    fun initRecognizer(modelName: String, promise: Promise) {
        scope.launch {
            try {
                ensureRecognizerInitialized(modelName)
                promise.resolve(true)
            } catch (e: Exception) {
                promise.reject("INIT_RECOGNIZER_ERROR", "Failed to initialize recognizer: ${e.message}", e)
            }
        }
    }

    private suspend fun grabBitmapFromCamera(viewTag: Int): Pair<Bitmap, Long> {
        val grabStart = System.nanoTime()
        val overrideFile = File("/data/local/tmp/atten_lab/camera_override.jpg")
        if (overrideFile.exists() && overrideFile.canRead() && overrideFile.length() > 0) {
            val overrideBmp = android.graphics.BitmapFactory.decodeFile(overrideFile.absolutePath)
            if (overrideBmp != null) {
                val grabMs = (System.nanoTime() - grabStart) / 1_000_000
                return Pair(overrideBmp, grabMs)
            }
        }
        return withContext(Dispatchers.Main) {
            val uiManager = UIManagerHelper.getUIManager(reactContext, UIManagerType.FABRIC)
                ?: UIManagerHelper.getUIManager(reactContext, UIManagerType.DEFAULT)
                ?: throw IllegalStateException("UIManager not found")

            val view = uiManager.resolveView(viewTag)
                ?: throw IllegalStateException("View not found for tag: $viewTag")

            val cameraView = view as? CameraView
                ?: throw IllegalStateException("View is not a CameraView (was ${view::class.java.simpleName})")

            val previewViewField = CameraView::class.java.getDeclaredField("previewView").apply {
                isAccessible = true
            }
            val previewViewObj = previewViewField.get(cameraView)
                ?: throw IllegalStateException("PreviewView is null in CameraView")

            val getBitmapMethod = previewViewObj::class.java.getMethod("getBitmap")
            val bitmap = getBitmapMethod.invoke(previewViewObj) as? Bitmap
                ?: throw IllegalStateException("previewView.getBitmap() returned null")

            val grabMs = (System.nanoTime() - grabStart) / 1_000_000
            Pair(bitmap, grabMs)
        }
    }

    private fun runNms(
        boxes: List<FloatArray>,
        scores: List<Float>,
        iouThresh: Float = 0.4f
    ): List<Int> {
        if (boxes.isEmpty()) return emptyList()

        val indices = scores.indices.sortedByDescending { scores[it] }.toMutableList()
        val keep = mutableListOf<Int>()

        while (indices.isNotEmpty()) {
            val current = indices.removeAt(0)
            keep.add(current)

            val curBox = boxes[current]
            val curArea = curBox[2] * curBox[3]

            indices.removeAll { idx ->
                val otherBox = boxes[idx]
                val xx1 = max(curBox[0], otherBox[0])
                val yy1 = max(curBox[1], otherBox[1])
                val xx2 = min(curBox[0] + curBox[2], otherBox[0] + otherBox[2])
                val yy2 = min(curBox[1] + curBox[3], otherBox[1] + otherBox[3])

                val w = max(0f, xx2 - xx1)
                val h = max(0f, yy2 - yy1)
                val inter = w * h
                val otherArea = otherBox[2] * otherBox[3]
                val union = curArea + otherArea - inter

                val iou = if (union > 0f) inter / union else 0f
                iou > iouThresh
            }
        }
        return keep
    }

    /**
     * Aligns a detected face using 5-point similarity transform to canonical ArcFace coordinates,
     * normalizes to NCHW RGB [-1, 1], and runs genuine ONNX neural inference returning unit L2 vector.
     */
    private fun alignAndEmbedFace(
        sourceBitmap: Bitmap,
        box: FloatArray,
        kps: FloatArray?,
        mirrorSourceHorizontally: Boolean = false
    ): FloatArray {
        val targetDim = 112
        val alignedBitmap = createAlignedFaceBitmap(sourceBitmap, box, kps, mirrorSourceHorizontally)
        val pixels = IntArray(targetDim * targetDim)
        alignedBitmap.getPixels(pixels, 0, targetDim, 0, 0, targetDim, targetDim)
        val floatBuffer = FloatBuffer.allocate(1 * 3 * targetDim * targetDim)
        val numPixels = targetDim * targetDim

        for (i in 0 until numPixels) {
            val r = (pixels[i] shr 16) and 0xFF
            floatBuffer.put((r - 127.5f) / 127.5f)
        }
        for (i in 0 until numPixels) {
            val g = (pixels[i] shr 8) and 0xFF
            floatBuffer.put((g - 127.5f) / 127.5f)
        }
        for (i in 0 until numPixels) {
            val b = pixels[i] and 0xFF
            floatBuffer.put((b - 127.5f) / 127.5f)
        }
        floatBuffer.rewind()

        val tensor = OnnxTensor.createTensor(
            ortEnv,
            floatBuffer,
            longArrayOf(1, 3, targetDim.toLong(), targetDim.toLong())
        )

        val inputName = recognizerSession!!.inputNames.iterator().next()
        val outputs = recognizerSession!!.run(mapOf(inputName to tensor))
        val outputTensor = outputs.get(0) as OnnxTensor
        val embBuf = outputTensor.floatBuffer
        val dim = embBuf.capacity()
        val rawVector = FloatArray(dim)
        embBuf.get(rawVector, 0, dim)

        tensor.close()
        outputs.close()
        alignedBitmap.recycle()

        return normalizeEmbedding(rawVector)
    }

    private fun createAlignedFaceBitmap(
        sourceBitmap: Bitmap,
        box: FloatArray,
        kps: FloatArray?,
        mirrorSourceHorizontally: Boolean = false
    ): Bitmap {
        val targetDim = 112
        val alignedBitmap = Bitmap.createBitmap(targetDim, targetDim, Bitmap.Config.ARGB_8888)
        val canvas = Canvas(alignedBitmap)
        val paint = Paint(Paint.ANTI_ALIAS_FLAG or Paint.FILTER_BITMAP_FLAG)

        var alignedWithLandmarks = false
        if (kps != null && kps.size >= 10) {
            val dst = floatArrayOf(
                38.2946f, 51.6963f, // right eye (image left)
                73.5318f, 51.5014f, // left eye (image right)
                56.0252f, 71.7366f, // nose tip
                41.5493f, 92.3655f, // right mouth (image left)
                70.7299f, 92.2041f  // left mouth (image right)
            )

            val sourceKps = kps.copyOf()
            if (mirrorSourceHorizontally) {
                for (i in 0 until 5) sourceKps[i * 2] = sourceBitmap.width - sourceKps[i * 2]
            }
            val mx = (sourceKps[0] + sourceKps[2] + sourceKps[4] + sourceKps[6] + sourceKps[8]) / 5f
            val my = (kps[1] + kps[3] + kps[5] + kps[7] + kps[9]) / 5f
            val txm = (dst[0] + dst[2] + dst[4] + dst[6] + dst[8]) / 5f
            val tym = (dst[1] + dst[3] + dst[5] + dst[7] + dst[9]) / 5f

            var den = 0f
            var numA = 0f
            var numB = 0f
            for (i in 0 until 5) {
                val sx = sourceKps[i * 2] - mx
                val sy = sourceKps[i * 2 + 1] - my
                val dx = dst[i * 2] - txm
                val dy = dst[i * 2 + 1] - tym
                den += sx * sx + sy * sy
                numA += sx * dx + sy * dy
                numB += sx * dy - sy * dx
            }

            if (den > 1e-6f) {
                val a = numA / den
                val b = numB / den
                val tx = txm - (a * mx - b * my)
                val ty = tym - (b * mx + a * my)

                val matrix = Matrix()
                if (mirrorSourceHorizontally) {
                    matrix.setValues(floatArrayOf(
                        -a, -b, tx + a * sourceBitmap.width,
                        -b,  a, ty + b * sourceBitmap.width,
                        0f, 0f, 1f
                    ))
                } else {
                    matrix.setValues(floatArrayOf(a, -b, tx, b, a, ty, 0f, 0f, 1f))
                }
                canvas.drawBitmap(sourceBitmap, matrix, paint)
                alignedWithLandmarks = true
            }
        }

        if (!alignedWithLandmarks) {
            val padW = box[2] * 0.15f
            val padH = box[3] * 0.15f
            val cropX = max(0f, box[0] - padW).toInt()
            val cropY = max(0f, box[1] - padH).toInt()
            val cropW = min(sourceBitmap.width - cropX, (box[2] + 2 * padW).toInt())
            val cropH = min(sourceBitmap.height - cropY, (box[3] + 2 * padH).toInt())
            if (cropW > 0 && cropH > 0) {
                val cropped = Bitmap.createBitmap(sourceBitmap, cropX, cropY, cropW, cropH)
                val scaledCrop = Bitmap.createScaledBitmap(cropped, targetDim, targetDim, true)
                if (mirrorSourceHorizontally) {
                    val cropMatrix = Matrix().apply {
                        setScale(-1f, 1f)
                        postTranslate(targetDim.toFloat(), 0f)
                    }
                    canvas.drawBitmap(scaledCrop, cropMatrix, paint)
                } else {
                    canvas.drawBitmap(scaledCrop, 0f, 0f, paint)
                }
                if (cropped != scaledCrop) cropped.recycle()
                scaledCrop.recycle()
            }
        }

        return alignedBitmap
    }

    private fun normalizeEmbedding(raw: FloatArray): FloatArray {
        var sumSq = 0.0
        for (v in raw) sumSq += (v * v).toDouble()
        val norm = sqrt(sumSq).toFloat()
        val normalized = FloatArray(raw.size)
        if (norm > 1e-12f) for (i in raw.indices) normalized[i] = raw[i] / norm
        return normalized
    }

    private fun runSingleAlignedBitmap(bitmap: Bitmap): FloatArray {
        val size = 112
        val pixels = IntArray(size * size)
        bitmap.getPixels(pixels, 0, size, 0, 0, size, size)
        val input = FloatBuffer.allocate(3 * size * size)
        val plane = size * size
        for (i in 0 until plane) input.put((((pixels[i] shr 16) and 0xFF) - 127.5f) / 127.5f)
        for (i in 0 until plane) input.put((((pixels[i] shr 8) and 0xFF) - 127.5f) / 127.5f)
        for (i in 0 until plane) input.put(((pixels[i] and 0xFF) - 127.5f) / 127.5f)
        input.rewind()
        val tensor = OnnxTensor.createTensor(ortEnv, input, longArrayOf(1, 3, size.toLong(), size.toLong()))
        val inputName = recognizerSession!!.inputNames.iterator().next()
        val outputs = recognizerSession!!.run(mapOf(inputName to tensor))
        val output = outputs.get(0) as OnnxTensor
        val raw = FloatArray(output.floatBuffer.capacity())
        output.floatBuffer.get(raw)
        tensor.close()
        outputs.close()
        return normalizeEmbedding(raw)
    }

    private fun runAlignedBitmapBatch(bitmaps: List<Bitmap>): List<FloatArray> {
        val size = 112
        val plane = size * size
        val batch = bitmaps.size
        val input = ByteBuffer.allocateDirect(batch * 3 * plane * 4)
            .order(ByteOrder.nativeOrder()).asFloatBuffer()
        for (bitmap in bitmaps) {
            val pixels = IntArray(plane)
            bitmap.getPixels(pixels, 0, size, 0, 0, size, size)
            for (i in 0 until plane) input.put((((pixels[i] shr 16) and 0xFF) - 127.5f) / 127.5f)
            for (i in 0 until plane) input.put((((pixels[i] shr 8) and 0xFF) - 127.5f) / 127.5f)
            for (i in 0 until plane) input.put(((pixels[i] and 0xFF) - 127.5f) / 127.5f)
        }
        input.rewind()
        val tensor = OnnxTensor.createTensor(
            ortEnv, input, longArrayOf(batch.toLong(), 3, size.toLong(), size.toLong())
        )
        val inputName = recognizerSession!!.inputNames.iterator().next()
        val outputs = recognizerSession!!.run(mapOf(inputName to tensor))
        val output = outputs.get(0) as OnnxTensor
        val outputBuffer = output.floatBuffer
        val expectedSize = batch * BIOMETRIC_EMBEDDING_SIZE
        if (outputBuffer.capacity() != expectedSize) {
            tensor.close()
            outputs.close()
            throw IllegalStateException("EdgeFace batch output has ${outputBuffer.capacity()} values, expected $expectedSize")
        }
        val raw = FloatArray(expectedSize)
        outputBuffer.get(raw)
        tensor.close()
        outputs.close()
        return (0 until batch).map { index ->
            normalizeEmbedding(raw.copyOfRange(index * BIOMETRIC_EMBEDDING_SIZE, (index + 1) * BIOMETRIC_EMBEDDING_SIZE))
        }
    }

    private fun cosineSimilarity(a: FloatArray, b: FloatArray): Float {
        if (a.size != b.size) return -1f
        var dot = 0.0
        for (i in a.indices) dot += (a[i] * b[i]).toDouble()
        return dot.toFloat()
    }

    @ReactMethod
    fun embedFaces(viewTag: Int, faces: ReadableArray, promise: Promise) {
        scope.launch {
            val alignedBitmaps = mutableListOf<Bitmap>()
            try {
                ensureRecognizerInitialized("EdgeFace-XS")
                val source = latestFrameBitmap?.takeIf { !it.isRecycled }
                    ?: grabBitmapFromCamera(viewTag).first.also {
                        latestFrameBitmap = it
                        latestFrameCapturedAtMs = System.currentTimeMillis()
                        latestFrameMirroredForEnrollment = false
                    }
                val count = min(4, faces.size())
                for (index in 0 until count) {
                    val face = faces.getMap(index) ?: continue
                    val boxMap = face.getMap("box") ?: continue
                    val x = boxMap.getDouble("x").toFloat()
                    val y = boxMap.getDouble("y").toFloat()
                    val width = boxMap.getDouble("width").toFloat()
                    val height = boxMap.getDouble("height").toFloat()
                    val box = floatArrayOf(x * source.width, y * source.height, width * source.width, height * source.height)
                    val landmarks = face.getMap("landmarks")
                    val points = if (landmarks != null) {
                        val names = arrayOf("rightEye", "leftEye", "noseTip", "rightMouth", "leftMouth")
                        if (names.all { landmarks.hasKey(it) }) {
                            FloatArray(10).also { values ->
                                names.forEachIndexed { pointIndex, name ->
                                    val point = landmarks.getMap(name)!!
                                    values[pointIndex * 2] = point.getDouble("x").toFloat() * source.width
                                    values[pointIndex * 2 + 1] = point.getDouble("y").toFloat() * source.height
                                }
                            }
                        } else null
                    } else null
                    val mirrorCrop = if (face.hasKey("mirrorSourceHorizontally")) {
                        face.getBoolean("mirrorSourceHorizontally")
                    } else latestFrameMirroredForEnrollment
                    alignedBitmaps.add(createAlignedFaceBitmap(source, box, points, mirrorCrop))
                }
                if (alignedBitmaps.isEmpty()) {
                    promise.resolve(Arguments.createArray())
                    return@launch
                }

                var embeddings = if (batchEmbeddingDisabled) {
                    alignedBitmaps.map { runSingleAlignedBitmap(it) }
                } else {
                    try {
                        runAlignedBitmapBatch(alignedBitmaps).also { batchOutput ->
                            if (!batchEmbeddingVerified) {
                                val singleOutput = runSingleAlignedBitmap(alignedBitmaps.first())
                                val similarity = cosineSimilarity(batchOutput.first(), singleOutput)
                                Log.i(TAG, "Batch-vs-single EdgeFace cosine=$similarity")
                                if (similarity < 0.999f) {
                                    batchEmbeddingDisabled = true
                                    Log.w(TAG, "Disabling EdgeFace batching: cosine $similarity is below 0.999")
                                    throw IllegalStateException("Batch output cosine $similarity < 0.999")
                                }
                                batchEmbeddingVerified = true
                            }
                        }
                    } catch (batchError: Exception) {
                        batchEmbeddingDisabled = true
                        Log.w(TAG, "EdgeFace batch failed; falling back to single-face inference: ${batchError.message}")
                        alignedBitmaps.map { runSingleAlignedBitmap(it) }
                    }
                }

                val results = Arguments.createArray()
                for (embedding in embeddings) {
                    val vector = Arguments.createArray()
                    for (value in embedding) vector.pushDouble(value.toDouble())
                    results.pushMap(Arguments.createMap().apply { putArray("embedding", vector) })
                }
                promise.resolve(results)
            } catch (error: Exception) {
                Log.e(TAG, "embedFaces failed", error)
                promise.reject("BATCH_EMBEDDING_FAILED", error.message, error)
            } finally {
                alignedBitmaps.forEach { if (!it.isRecycled) it.recycle() }
            }
        }
    }

    @ReactMethod
    fun computeEmbedding(viewTag: Int, boxMap: ReadableMap, landmarksMap: ReadableMap?, promise: Promise) {
        val targetDim = 640
        scope.launch {
            try {
                ensureRecognizerInitialized("EdgeFace-XS")
                val cachedBitmap = latestFrameBitmap?.takeIf { !it.isRecycled }
                val rawBitmap = cachedBitmap ?: grabBitmapFromCamera(viewTag).first.also {
                    latestFrameBitmap = it
                    latestFrameCapturedAtMs = System.currentTimeMillis()
                }
                val origW = rawBitmap.width
                val origH = rawBitmap.height
                val normX = boxMap.getDouble("x").toFloat()
                val normY = boxMap.getDouble("y").toFloat()
                val normW = boxMap.getDouble("width").toFloat()
                val normH = boxMap.getDouble("height").toFloat()
                val box = floatArrayOf(
                    normX * origW, normY * origH,
                    normW * origW, normH * origH
                )

                val kps = if (landmarksMap != null &&
                    landmarksMap.hasKey("rightEye") &&
                    landmarksMap.hasKey("leftEye") &&
                    landmarksMap.hasKey("noseTip") &&
                    landmarksMap.hasKey("rightMouth") &&
                    landmarksMap.hasKey("leftMouth")
                ) {
                    val rEye = landmarksMap.getMap("rightEye")!!
                    val lEye = landmarksMap.getMap("leftEye")!!
                    val nose = landmarksMap.getMap("noseTip")!!
                    val rMouth = landmarksMap.getMap("rightMouth")!!
                    val lMouth = landmarksMap.getMap("leftMouth")!!
                    floatArrayOf(
                        rEye.getDouble("x").toFloat() * origW, rEye.getDouble("y").toFloat() * origH,
                        lEye.getDouble("x").toFloat() * origW, lEye.getDouble("y").toFloat() * origH,
                        nose.getDouble("x").toFloat() * origW, nose.getDouble("y").toFloat() * origH,
                        rMouth.getDouble("x").toFloat() * origW, rMouth.getDouble("y").toFloat() * origH,
                        lMouth.getDouble("x").toFloat() * origW, lMouth.getDouble("y").toFloat() * origH
                    )
                } else null

                val emb = alignAndEmbedFace(rawBitmap, box, kps, latestFrameMirroredForEnrollment)

                val embArr = Arguments.createArray()
                for (v in emb) embArr.pushDouble(v.toDouble())

                val res = Arguments.createMap().apply {
                    putBoolean("success", true)
                    putArray("embedding", embArr)
                    putInt("dimension", emb.size)
                    putString("model", currentRecognizerName)
                }
                promise.resolve(res)
            } catch (e: Exception) {
                Log.e(TAG, "computeEmbedding failed", e)
                promise.reject("EMBEDDING_FAILED", e.message, e)
            }
        }
    }

    @ReactMethod
    fun detectFacesInMemory(viewTag: Int, options: ReadableMap?, promise: Promise) {
        val totalStart = System.nanoTime()
        val captureTimestampMs = System.currentTimeMillis()
        val confThresh = (options?.getDouble("confidenceThreshold") ?: 0.35).toFloat()
        val computeEmbeddings = if (options?.hasKey("computeEmbeddings") == true) options.getBoolean("computeEmbeddings") else false
        val mirrorInputHorizontally = options?.let {
            it.hasKey("mirrorInputHorizontally") && it.getBoolean("mirrorInputHorizontally")
        } ?: false
        val requestedTargetDim = options?.let {
            if (it.hasKey("targetSize")) it.getInt("targetSize") else 640
        } ?: 640
        val targetDim = if (requestedTargetDim == 320) 320 else 640

        scope.launch {
            try {
                ensureOrtInitialized("YuNet")
                if (computeEmbeddings) {
                    try {
                        ensureRecognizerInitialized("EdgeFace-XS")
                    } catch (recErr: Exception) {
                        Log.w(TAG, "Recognizer preload warning: ${recErr.message}")
                    }
                }

                // Stage 1: IN-MEMORY FRAME ACQUISITION (ZERO DISK, ZERO JPEG)
                val (capturedBitmap, grabMs) = grabBitmapFromCamera(viewTag)
                val rawBitmap = capturedBitmap
                latestFrameBitmap = rawBitmap
                latestFrameCapturedAtMs = captureTimestampMs
                latestFrameMirroredForEnrollment = mirrorInputHorizontally

                // Stage 2: IN-MEMORY PREPROCESSING
                val preStart = System.nanoTime()
                val origW = rawBitmap.width
                val origH = rawBitmap.height

                // Letterbox instead of stretching the entire preview into a square.
                val fitScale = min(targetDim.toFloat() / origW, targetDim.toFloat() / origH)
                val fittedW = (origW * fitScale).toInt().coerceAtLeast(1)
                val fittedH = (origH * fitScale).toInt().coerceAtLeast(1)
                val fitted = Bitmap.createScaledBitmap(rawBitmap, fittedW, fittedH, true)
                val scaled = Bitmap.createBitmap(targetDim, targetDim, Bitmap.Config.ARGB_8888)
                val fitCanvas = Canvas(scaled)
                fitCanvas.drawColor(android.graphics.Color.BLACK)
                val padX = (targetDim - fittedW) / 2f
                val padY = (targetDim - fittedH) / 2f
                if (mirrorInputHorizontally) {
                    fitCanvas.save()
                    fitCanvas.scale(-1f, 1f, targetDim / 2f, targetDim / 2f)
                }
                fitCanvas.drawBitmap(fitted, padX, padY, Paint(Paint.FILTER_BITMAP_FLAG))
                if (mirrorInputHorizontally) fitCanvas.restore()
                if (fitted !== rawBitmap) fitted.recycle()

                val pixels = IntArray(targetDim * targetDim)
                scaled.getPixels(pixels, 0, targetDim, 0, 0, targetDim, targetDim)

                val floatBuffer = ByteBuffer.allocateDirect(1 * 3 * targetDim * targetDim * 4)
                    .order(ByteOrder.nativeOrder()).asFloatBuffer()
                val numPixels = targetDim * targetDim

                // CHW layout with BGR channels (standard YuNet format, values 0.0 to 255.0)
                for (i in 0 until numPixels) floatBuffer.put((pixels[i] and 0xFF).toFloat())
                for (i in 0 until numPixels) floatBuffer.put(((pixels[i] shr 8) and 0xFF).toFloat())
                for (i in 0 until numPixels) floatBuffer.put(((pixels[i] shr 16) and 0xFF).toFloat())
                floatBuffer.rewind()

                val tensor = OnnxTensor.createTensor(
                    ortEnv,
                    floatBuffer,
                    longArrayOf(1, 3, targetDim.toLong(), targetDim.toLong())
                )
                val preprocMs = (System.nanoTime() - preStart) / 1_000_000

                // Stage 3: ON-DEVICE NEURAL INFERENCE (LOCAL ONNX RUNTIME)
                val inferStart = System.nanoTime()
                val outputs = ortSession!!.run(mapOf("input" to tensor))
                val inferMs = (System.nanoTime() - inferStart) / 1_000_000

                // Stage 4: IN-MEMORY POSTPROCESSING & STRIDE DECODING
                val postStart = System.nanoTime()
                val strides = intArrayOf(8, 16, 32)
                val rawBoxes = mutableListOf<FloatArray>()
                val rawScores = mutableListOf<Float>()
                val rawKps = mutableListOf<FloatArray>()

                for (stride in strides) {
                    val clsTensor = outputs.get("cls_$stride").get() as OnnxTensor
                    val objTensor = outputs.get("obj_$stride").get() as OnnxTensor
                    val bboxTensor = outputs.get("bbox_$stride").get() as OnnxTensor
                    val kpsTensor = outputs.get("kps_$stride").get() as OnnxTensor

                    val clsBuf = clsTensor.floatBuffer
                    val objBuf = objTensor.floatBuffer
                    val bboxBuf = bboxTensor.floatBuffer
                    val kpsBuf = kpsTensor.floatBuffer

                    val gridW = targetDim / stride
                    val numAnchors = clsBuf.capacity()

                    for (i in 0 until numAnchors) {
                        val clsVal = clsBuf.get(i)
                        val objVal = objBuf.get(i)
                        val score = sqrt(max(0.0, (clsVal * objVal).toDouble())).toFloat()

                        if (score >= confThresh) {
                            val c = (i % gridW).toFloat()
                            val r = (i / gridW).toFloat()

                            val dx = bboxBuf.get(i * 4 + 0)
                            val dy = bboxBuf.get(i * 4 + 1)
                            val dw = bboxBuf.get(i * 4 + 2)
                            val dh = bboxBuf.get(i * 4 + 3)

                            val cx = (c + dx) * stride
                            val cy = (r + dy) * stride
                            val w = exp(dw.toDouble()).toFloat() * stride
                            val h = exp(dh.toDouble()).toFloat() * stride
                            val x = cx - w / 2f
                            val y = cy - h / 2f

                            rawBoxes.add(floatArrayOf(x, y, w, h))
                            rawScores.add(score)

                            val kps = FloatArray(10)
                            for (k in 0 until 5) {
                                kps[k * 2 + 0] = (c + kpsBuf.get(i * 10 + 2 * k + 0)) * stride
                                kps[k * 2 + 1] = (r + kpsBuf.get(i * 10 + 2 * k + 1)) * stride
                            }
                            rawKps.add(kps)
                        }
                    }
                }

                val keep = runNms(rawBoxes, rawScores, 0.4f)
                val facesArray = Arguments.createArray()

                for ((fIdx, kIdx) in keep.withIndex()) {
                    val box = rawBoxes[kIdx]
                    val score = rawScores[kIdx]
                    val kps = rawKps[kIdx]

                    // Expose geometry in original preview coordinates. Keep model-space
                    // coordinates below for embedding alignment against the letterboxed bitmap.
                    val sourceNormX = max(0f, min(1f, (box[0] - padX) / fittedW))
                    val normY = max(0f, min(1f, (box[1] - padY) / fittedH))
                    val normW = max(0f, min(1f - sourceNormX, box[2] / fittedW))
                    val normH = max(0f, min(1f - normY, box[3] / fittedH))
                    val normX = if (mirrorInputHorizontally) 1f - sourceNormX - normW else sourceNormX
                    fun mapSourceX(modelX: Float): Float {
                        val sourceX = max(0f, min(1f, (modelX - padX) / fittedW))
                        return if (mirrorInputHorizontally) 1f - sourceX else sourceX
                    }

                    val faceMap = Arguments.createMap().apply {
                        putString("id", "inmem_face_${fIdx + 1}")
                        putDouble("confidence", Math.round(score * 1000.0) / 1000.0)

                        val bMap = Arguments.createMap().apply {
                            putDouble("x", normX.toDouble())
                            putDouble("y", normY.toDouble())
                            putDouble("width", normW.toDouble())
                            putDouble("height", normH.toDouble())
                        }
                        putMap("box", bMap)

                        val lmMap = Arguments.createMap().apply {
                            putMap("rightEye", Arguments.createMap().apply {
                                putDouble("x", mapSourceX(kps[0]).toDouble())
                                putDouble("y", max(0f, min(1f, (kps[1] - padY) / fittedH)).toDouble())
                            })
                            putMap("leftEye", Arguments.createMap().apply {
                                putDouble("x", mapSourceX(kps[2]).toDouble())
                                putDouble("y", max(0f, min(1f, (kps[3] - padY) / fittedH)).toDouble())
                            })
                            putMap("noseTip", Arguments.createMap().apply {
                                putDouble("x", mapSourceX(kps[4]).toDouble())
                                putDouble("y", max(0f, min(1f, (kps[5] - padY) / fittedH)).toDouble())
                            })
                            putMap("rightMouth", Arguments.createMap().apply {
                                putDouble("x", mapSourceX(kps[6]).toDouble())
                                putDouble("y", max(0f, min(1f, (kps[7] - padY) / fittedH)).toDouble())
                            })
                            putMap("leftMouth", Arguments.createMap().apply {
                                putDouble("x", mapSourceX(kps[8]).toDouble())
                                putDouble("y", max(0f, min(1f, (kps[9] - padY) / fittedH)).toDouble())
                            })
                        }
                        putMap("landmarks", lmMap)

                        // Stage 4B: GENUINE ONNX NEURAL EMBEDDING (512-D L2 Normalized)
                        if (computeEmbeddings && recognizerSession != null) {
                            try {
                                val emb = alignAndEmbedFace(scaled, box, kps)
                                val embArr = Arguments.createArray()
                                for (v in emb) {
                                    embArr.pushDouble(v.toDouble())
                                }
                                putArray("embedding", embArr)
                            } catch (embErr: Exception) {
                                Log.w(TAG, "Embedding extraction failed for face $fIdx: ${embErr.message}")
                            }
                        }
                    }
                    facesArray.pushMap(faceMap)
                }

                val postprocMs = (System.nanoTime() - postStart) / 1_000_000
                val totalE2EMs = (System.nanoTime() - totalStart) / 1_000_000

                // Stage 5: BUILD RESPONSE MAP
                val timingsMap = Arguments.createMap().apply {
                    putDouble("frameAcquisitionMs", grabMs.toDouble())
                    putDouble("preprocessMs", preprocMs.toDouble())
                    putDouble("onnxInferenceMs", inferMs.toDouble())
                    putDouble("postprocessMs", postprocMs.toDouble())
                    putDouble("totalEndToEndMs", totalE2EMs.toDouble())
                }

                val result = Arguments.createMap().apply {
                    putBoolean("success", true)
                    putString("detector", "YuNet (Direct In-Memory)")
                    putString("recognizer", if (computeEmbeddings && recognizerSession != null) currentRecognizerName else "None")
                    putString("modelVersion", "2023mar-ort-inmem")
                    putDouble("captureTimestamp", captureTimestampMs.toDouble())
                    putInt("facesCount", keep.size)
                    putInt("sourceFrameWidth", origW)
                    putInt("sourceFrameHeight", origH)
                    putArray("faces", facesArray)
                    putMap("timings", timingsMap)
                    putDouble("totalLatencyMs", totalE2EMs.toDouble())
                    putDouble("inferenceLatencyMs", inferMs.toDouble())
                }

                tensor.close()
                outputs.close()
                if (scaled != rawBitmap) {
                    scaled.recycle()
                }

                promise.resolve(result)
            } catch (e: Exception) {
                Log.e(TAG, "Direct in-memory detection error", e)
                promise.reject("DETECTION_FAILED", e.message, e)
            }
        }
    }

    private fun detectLeadingFaceBoundingBox(sourceBitmap: Bitmap): RectF? {
        val session = ortSession ?: return null
        val env = ortEnv ?: return null
        val targetDim = 640
        val origW = sourceBitmap.width
        val origH = sourceBitmap.height

        val scaled = if (origW == targetDim && origH == targetDim) {
            sourceBitmap
        } else {
            Bitmap.createScaledBitmap(sourceBitmap, targetDim, targetDim, true)
        }

        val pixels = IntArray(targetDim * targetDim)
        scaled.getPixels(pixels, 0, targetDim, 0, 0, targetDim, targetDim)

        val floatBuffer = FloatBuffer.allocate(1 * 3 * targetDim * targetDim)
        val numPixels = targetDim * targetDim

        for (c in 0 until 3) {
            for (i in 0 until numPixels) {
                val p = pixels[i]
                val v = when (c) {
                    0 -> (p and 0xFF).toFloat()
                    1 -> ((p shr 8) and 0xFF).toFloat()
                    2 -> ((p shr 16) and 0xFF).toFloat()
                    else -> 0f
                }
                floatBuffer.put(v)
            }
        }
        floatBuffer.rewind()

        val tensor = OnnxTensor.createTensor(
            env,
            floatBuffer,
            longArrayOf(1, 3, targetDim.toLong(), targetDim.toLong())
        )
        val outputs = session.run(mapOf("input" to tensor))

        val strides = intArrayOf(8, 16, 32)
        val rawBoxes = mutableListOf<FloatArray>()
        val rawScores = mutableListOf<Float>()

        for (stride in strides) {
            val clsTensor = outputs.get("cls_$stride").get() as OnnxTensor
            val objTensor = outputs.get("obj_$stride").get() as OnnxTensor
            val bboxTensor = outputs.get("bbox_$stride").get() as OnnxTensor

            val clsBuf = clsTensor.floatBuffer
            val objBuf = objTensor.floatBuffer
            val bboxBuf = bboxTensor.floatBuffer

            val gridW = targetDim / stride
            val numAnchors = clsBuf.capacity()

            for (i in 0 until numAnchors) {
                val clsVal = clsBuf.get(i)
                val objVal = objBuf.get(i)
                val score = sqrt(max(0.0, (clsVal * objVal).toDouble())).toFloat()

                if (score >= 0.40f) {
                    val c = (i % gridW).toFloat()
                    val r = (i / gridW).toFloat()

                    val dx = bboxBuf.get(i * 4 + 0)
                    val dy = bboxBuf.get(i * 4 + 1)
                    val dw = bboxBuf.get(i * 4 + 2)
                    val dh = bboxBuf.get(i * 4 + 3)

                    val cx = (c + dx) * stride
                    val cy = (r + dy) * stride
                    val w = exp(dw.toDouble()).toFloat() * stride
                    val h = exp(dh.toDouble()).toFloat() * stride
                    val x = cx - w / 2f
                    val y = cy - h / 2f

                    rawBoxes.add(floatArrayOf(x, y, w, h))
                    rawScores.add(score)
                }
            }
        }

        tensor.close()
        outputs.close()
        if (scaled != sourceBitmap) {
            scaled.recycle()
        }

        val keep = runNms(rawBoxes, rawScores, 0.4f)
        if (keep.isEmpty()) return null

        val topIdx = keep[0]
        val box = rawBoxes[topIdx]

        val scaleX = origW.toFloat() / targetDim
        val scaleY = origH.toFloat() / targetDim

        val fx = box[0] * scaleX
        val fy = box[1] * scaleY
        val fw = box[2] * scaleX
        val fh = box[3] * scaleY

        return RectF(fx, fy, fx + fw, fy + fh)
    }

    @ReactMethod
    fun capturePhotoFromCamera(viewTag: Int, promise: Promise) {
        scope.launch {
            try {
                val (rawBitmap, _) = grabBitmapFromCamera(viewTag)
                val srcW = rawBitmap.width
                val srcH = rawBitmap.height

                val detectedFace = try {
                    detectLeadingFaceBoundingBox(rawBitmap)
                } catch (e: Exception) {
                    Log.w(TAG, "Face detection during photo capture fallback to center crop: ${e.message}")
                    null
                }

                val targetDim = 512
                val croppedBitmap = if (detectedFace != null) {
                    val fw = detectedFace.width()
                    val fh = detectedFace.height()
                    val faceDim = max(fw, fh)
                    val cropSize = (faceDim * 1.85f).toInt()
                    val cx = detectedFace.centerX()
                    // Slight vertical offset (headroom) so eyes sit comfortably at ~42% from top
                    val cy = detectedFace.centerY() - (0.08f * faceDim)

                    var left = (cx - cropSize / 2f).toInt()
                    var top = (cy - cropSize / 2f).toInt()

                    left = max(0, min(srcW - cropSize, left))
                    top = max(0, min(srcH - cropSize, top))
                    val actualCropSize = min(cropSize, min(srcW - left, srcH - top))

                    Bitmap.createBitmap(rawBitmap, max(0, left), max(0, top), max(1, actualCropSize), max(1, actualCropSize))
                } else {
                    val side = min(srcW, srcH)
                    val left = (srcW - side) / 2
                    val top = max(0, min(srcH - side, (srcH - side) / 3))
                    Bitmap.createBitmap(rawBitmap, left, top, side, side)
                }

                val finalBitmap = Bitmap.createScaledBitmap(croppedBitmap, targetDim, targetDim, true)
                val bos = ByteArrayOutputStream()
                finalBitmap.compress(Bitmap.CompressFormat.JPEG, 90, bos)
                val bytes = bos.toByteArray()
                val b64 = Base64.encodeToString(bytes, Base64.NO_WRAP)

                val result = Arguments.createMap().apply {
                    putBoolean("success", true)
                    putString("base64", b64)
                    putInt("width", targetDim)
                    putInt("height", targetDim)
                    putInt("sizeBytes", bytes.size)
                }

                if (croppedBitmap != rawBitmap && croppedBitmap != finalBitmap) {
                    croppedBitmap.recycle()
                }
                if (finalBitmap != rawBitmap) {
                    finalBitmap.recycle()
                }

                promise.resolve(result)
            } catch (e: Exception) {
                Log.e(TAG, "capturePhotoFromCamera failed", e)
                promise.reject("CAPTURE_PHOTO_ERROR", "Failed to capture photo: ${e.message}", e)
            }
        }
    }

    @ReactMethod
    fun saveReportFile(fileName: String, content: String, mimeType: String, promise: Promise) {
        scope.launch(Dispatchers.IO) {
            try {
                val resolver = reactContext.contentResolver
                val contentValues = ContentValues().apply {
                    put(MediaStore.MediaColumns.DISPLAY_NAME, fileName)
                    put(MediaStore.MediaColumns.MIME_TYPE, mimeType)
                    put(
                        MediaStore.MediaColumns.RELATIVE_PATH,
                        Environment.DIRECTORY_DOWNLOADS + "/Klasio"
                    )
                }

                val uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, contentValues)
                if (uri == null) {
                    val file = File(reactContext.cacheDir, fileName)
                    file.writeText(content, Charsets.UTF_8)
                    promise.resolve(file.absolutePath)
                    return@launch
                }

                resolver.openOutputStream(uri)?.use { os ->
                    os.write(content.toByteArray(Charsets.UTF_8))
                }

                withContext(Dispatchers.Main) {
                    val shareIntent = Intent(Intent.ACTION_SEND).apply {
                        type = mimeType
                        putExtra(Intent.EXTRA_STREAM, uri)
                        addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                    }
                    val chooser = Intent.createChooser(shareIntent, "Share Attendance Report").apply {
                        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                    }
                    reactContext.startActivity(chooser)
                }

                promise.resolve(uri.toString())
            } catch (e: Exception) {
                Log.e(TAG, "Failed to save report file", e)
                promise.reject("SAVE_FILE_ERROR", "Failed to save file: ${e.message}", e)
            }
        }
    }

    override fun invalidate() {
        super.invalidate()
        scope.cancel()
        recognizerSession?.close()
        ortSession?.close()
        ortEnv?.close()
    }
}
