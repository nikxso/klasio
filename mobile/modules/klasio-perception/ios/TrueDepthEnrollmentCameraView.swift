import AVFoundation
import CoreMedia
import CoreVideo
import ExpoModulesCore
import Foundation
import UIKit

/// Single-owner front-camera AVCaptureSession combining synchronized RGB video + TrueDepth
/// depth data for single-person front-camera enrollment guidance on supported iPhones/iPads.
/// Never exports raw depth maps across the bridge and falls back cleanly when TrueDepth is absent.
public final class KlasioTrueDepthCameraView: ExpoView, AVCaptureDataOutputSynchronizerDelegate {
  public let onTrueDepthFrame = EventDispatcher()
  public let onSessionError = EventDispatcher()

  private let sessionQueue = DispatchQueue(label: "com.klasio.app.truedepth.session")
  private let outputQueue = DispatchQueue(label: "com.klasio.app.truedepth.output", qos: .userInteractive)

  private var captureSession: AVCaptureSession?
  private var videoOutput: AVCaptureVideoDataOutput?
  private var depthOutput: AVCaptureDepthDataOutput?
  private var synchronizer: AVCaptureDataOutputSynchronizer?
  private let previewLayer = AVCaptureVideoPreviewLayer()

  private let stateLock = NSLock()
  private var isDesiredActive = false
  private var isTrueDepthEnabled = true
  private var throttleMs: Double = 140.0
  private var depthSyncThresholdMs: Double = 50.0
  private var isDepthOrientationAligned = true
  private var lastProcessedMs: Double = 0.0
  private var isRunningInference = false
  private var observers: [NSObjectProtocol] = []

  public required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    backgroundColor = .black
    previewLayer.videoGravity = .resizeAspectFill
    layer.insertSublayer(previewLayer, at: 0)
    registerLifecycleNotifications()
  }

  deinit {
    unregisterLifecycleNotifications()
    tearDownSessionSync()
  }

  public override func layoutSubviews() {
    super.layoutSubviews()
    previewLayer.frame = bounds
  }

  public override func willMove(toWindow newWindow: UIWindow?) {
    super.willMove(toWindow: newWindow)
    if newWindow == nil {
      sessionQueue.async { [weak self] in
        self?.stopAndTeardownSession()
      }
    } else if isDesiredActive {
      sessionQueue.async { [weak self] in
        self?.configureAndStartSessionIfNeeded()
      }
    }
  }

  public func setActive(_ active: Bool) {
    isDesiredActive = active
    sessionQueue.async { [weak self] in
      guard let self else { return }
      if active {
        self.configureAndStartSessionIfNeeded()
      } else {
        self.stopAndTeardownSession()
      }
    }
  }

  public func setEnableTrueDepth(_ enabled: Bool) {
    let changed = isTrueDepthEnabled != enabled
    isTrueDepthEnabled = enabled
    if changed && isDesiredActive {
      sessionQueue.async { [weak self] in
        self?.stopAndTeardownSession()
        self?.configureAndStartSessionIfNeeded()
      }
    }
  }

  public func setFrameThrottleMs(_ ms: Double) {
    if ms.isFinite {
      throttleMs = max(60.0, ms)
    }
  }

  public func setDepthSyncThresholdMs(_ ms: Double) {
    if ms.isFinite {
      depthSyncThresholdMs = max(10.0, ms)
    }
  }

  private func configureAndStartSessionIfNeeded() {
    guard isDesiredActive else { return }
    if let existing = captureSession, existing.isRunning {
      return
    }

    let auth = AVCaptureDevice.authorizationStatus(for: .video)
    guard auth == .authorized else {
      emitError(
        code: "PERMISSION_DENIED",
        message: "Camera permission must be granted before starting TrueDepth capture session."
      )
      return
    }

    guard isTrueDepthEnabled, let selection = TrueDepthCapabilityService.selectTrueDepthDeviceAndFormat() else {
      emitError(
        code: "TRUEDEPTH_UNAVAILABLE",
        message: "TrueDepth camera hardware is unavailable on this device; use VisionCamera RGB capture."
      )
      return
    }

    let session = AVCaptureSession()
    session.beginConfiguration()
    session.sessionPreset = .inputPriority

    do {
      let input = try AVCaptureDeviceInput(device: selection.device)
      guard session.canAddInput(input) else {
        session.commitConfiguration()
        emitError(code: "CAMERA_UNAVAILABLE", message: "Unable to attach TrueDepth camera input.")
        return
      }
      session.addInput(input)

      try selection.device.lockForConfiguration()
      selection.device.activeFormat = selection.videoFormat
      selection.device.activeDepthDataFormat = selection.depthFormat
      selection.device.unlockForConfiguration()

      let vOut = AVCaptureVideoDataOutput()
      vOut.alwaysDiscardsLateVideoFrames = true
      vOut.videoSettings = [
        kCVPixelBufferPixelFormatTypeKey as String: Int(kCVPixelBufferPixelFormatType_32BGRA),
      ]
      guard session.canAddOutput(vOut) else {
        session.commitConfiguration()
        emitError(code: "CAMERA_UNAVAILABLE", message: "Unable to attach TrueDepth RGB video output.")
        return
      }
      session.addOutput(vOut)

      let vConn = vOut.connection(with: .video)
      if let vConn {
        if vConn.isVideoOrientationSupported {
          vConn.videoOrientation = .portrait
        }
        if vConn.isVideoMirroringSupported {
          vConn.isVideoMirrored = true
        }
      }

      let dOut = AVCaptureDepthDataOutput()
      dOut.isFilteringEnabled = true
      dOut.alwaysDiscardsLateDepthData = true
      guard session.canAddOutput(dOut) else {
        session.commitConfiguration()
        emitError(code: "TRUEDEPTH_UNAVAILABLE", message: "Unable to attach AVCaptureDepthDataOutput.")
        return
      }
      session.addOutput(dOut)

      let dConn = dOut.connection(with: .depthData)
      if let dConn {
        dConn.isEnabled = true
        if dConn.isVideoOrientationSupported {
          dConn.videoOrientation = .portrait
        }
        if dConn.isVideoMirroringSupported {
          dConn.isVideoMirrored = true
        }
      }

      let orientationMatch = vConn != nil && dConn != nil &&
        vConn!.videoOrientation == dConn!.videoOrientation &&
        vConn!.isVideoMirrored == dConn!.isVideoMirrored
      self.isDepthOrientationAligned = orientationMatch

      let sync = AVCaptureDataOutputSynchronizer(dataOutputs: [vOut, dOut])
      sync.setDelegate(self, queue: outputQueue)

      session.commitConfiguration()

      self.captureSession = session
      self.videoOutput = vOut
      self.depthOutput = dOut
      self.synchronizer = sync

      DispatchQueue.main.async { [weak self] in
        self?.previewLayer.session = session
        self?.previewLayer.frame = self?.bounds ?? .zero
      }

      session.startRunning()
    } catch {
      session.commitConfiguration()
      emitError(code: "CAMERA_UNAVAILABLE", message: error.localizedDescription)
    }
  }

  private func stopAndTeardownSession() {
    if let session = captureSession {
      if session.isRunning {
        session.stopRunning()
      }
      for input in session.inputs {
        session.removeInput(input)
      }
      for output in session.outputs {
        session.removeOutput(output)
      }
    }
    synchronizer?.setDelegate(nil, queue: nil)
    synchronizer = nil
    videoOutput = nil
    depthOutput = nil
    captureSession = nil
    KlasioFrameStore.shared.clear()
    DispatchQueue.main.async { [weak self] in
      self?.previewLayer.session = nil
    }
  }

  private func tearDownSessionSync() {
    sessionQueue.sync {
      stopAndTeardownSession()
    }
  }

  public func dataOutputSynchronizer(
    _ synchronizer: AVCaptureDataOutputSynchronizer,
    didOutput synchronizedDataCollection: AVCaptureSynchronizedDataCollection
  ) {
    guard let vOut = videoOutput, let dOut = depthOutput,
          let syncedVideo = synchronizedDataCollection.synchronizedData(for: vOut) as? AVCaptureSynchronizedSampleBufferData,
          !syncedVideo.sampleBufferWasDropped,
          let pixelBuffer = CMSampleBufferGetImageBuffer(syncedVideo.sampleBuffer) else {
      return
    }

    let syncedDepth = synchronizedDataCollection.synchronizedData(for: dOut) as? AVCaptureSynchronizedDepthData
    var depthData = (isDepthOrientationAligned && syncedDepth?.depthDataWasDropped == false)
      ? syncedDepth?.depthData
      : nil
    var rgbDepthTimestampDeltaMs: Double? = nil
    if let syncedDepth, depthData != nil {
      let deltaMs = abs(CMTimeGetSeconds(syncedVideo.timestamp) - CMTimeGetSeconds(syncedDepth.timestamp)) * 1000.0
      if deltaMs.isFinite {
        rgbDepthTimestampDeltaMs = deltaMs
        if deltaMs > depthSyncThresholdMs {
          depthData = nil
        }
      }
    }

    let nowMs = Date().timeIntervalSince1970 * 1000.0
    stateLock.lock()
    if isRunningInference || (nowMs - lastProcessedMs) < throttleMs {
      stateLock.unlock()
      return
    }
    isRunningInference = true
    lastProcessedMs = nowMs
    stateLock.unlock()

    defer {
      stateLock.lock()
      isRunningInference = false
      stateLock.unlock()
    }

    do {
      let upright = try KlasioImageConverter.renderUprightRGBA(
        from: pixelBuffer,
        uiOrientation: .up,
        isMirrored: false,
        ciContext: KlasioPerceptionRuntime.shared.ciContext
      )

      let handleId = KlasioFrameStore.shared.nextFrameHandleId()
      KlasioFrameStore.shared.storeFrame(handleId: handleId, timestampMs: nowMs, rgba: upright)

      let detection = try YuNetDetectorIOS.detect(
        rgba: upright,
        minConfidence: 0.5,
        requestedInputSize: 640
      )

      let primaryFace = detection.detections.max { a, b in
        a.confidence < b.confidence
      }

      let signals = evaluateTrueDepthSignals(
        depthData: depthData,
        primaryFace: primaryFace,
        rgbWidth: upright.width,
        rgbHeight: upright.height,
        rgbDepthTimestampDeltaMs: rgbDepthTimestampDeltaMs
      )

      let facesPayload = detection.detections.enumerated().map { idx, det in
        det.toDictionary(index: idx)
      }

      onTrueDepthFrame([
        "frameId": handleId,
        "frameHandleId": handleId,
        "timestampMs": nowMs,
        "width": upright.width,
        "height": upright.height,
        "inferenceMs": detection.inferenceMs,
        "faces": facesPayload,
        "trueDepthSignals": signals,
      ])
    } catch {
      emitError(code: "INFERENCE_FAILED", message: error.localizedDescription)
    }
  }

  /// Evaluates depth validity and capture distance metrics strictly inside the primary detected
  /// face box without computing fake embeddings or altering EdgeFace RGB biometrics.
  private func evaluateTrueDepthSignals(
    depthData: AVDepthData?,
    primaryFace: YuNetDetection?,
    rgbWidth: Int,
    rgbHeight: Int,
    rgbDepthTimestampDeltaMs: Double?
  ) -> [String: Any] {
    let deltaOrNull: Any = rgbDepthTimestampDeltaMs ?? NSNull()
    guard let face = primaryFace else {
      return [
        "hasDepth": depthData != nil,
        "rgbDepthTimestampDeltaMs": deltaOrNull,
        "depthValidRatio": 0.0,
        "faceDistanceCm": NSNull(),
        "distanceInRange": false,
        "yawDegrees": NSNull(),
        "pitchDegrees": NSNull(),
        "rollDegrees": NSNull(),
        "frontalPoseOk": false,
        "depthConsistencyOk": false,
        "guidanceCode": depthData == nil ? "NO_DEPTH" : "TURN_CENTER",
        "guidanceMessage": "Position your face in the center frame",
      ]
    }

    guard let rawDepth = depthData else {
      return [
        "hasDepth": false,
        "rgbDepthTimestampDeltaMs": deltaOrNull,
        "depthValidRatio": 0.0,
        "faceDistanceCm": NSNull(),
        "distanceInRange": true,
        "yawDegrees": NSNull(),
        "pitchDegrees": NSNull(),
        "rollDegrees": NSNull(),
        "frontalPoseOk": true,
        "depthConsistencyOk": false,
        "guidanceCode": "NO_DEPTH",
        "guidanceMessage": "Depth frame unavailable — continuing RGB verification",
      ]
    }

    let floatDepth = rawDepth.converting(toDepthDataType: kCVPixelFormatType_DepthFloat32)
    let map = floatDepth.depthDataMap
    CVPixelBufferLockBaseAddress(map, .readOnly)
    defer { CVPixelBufferUnlockBaseAddress(map, .readOnly) }

    let dWidth = CVPixelBufferGetWidth(map)
    let dHeight = CVPixelBufferGetHeight(map)
    let bytesPerRow = CVPixelBufferGetBytesPerRow(map)
    guard let basePtr = CVPixelBufferGetBaseAddress(map) else {
      return [
        "hasDepth": false,
        "rgbDepthTimestampDeltaMs": deltaOrNull,
        "depthValidRatio": 0.0,
        "faceDistanceCm": NSNull(),
        "distanceInRange": false,
        "yawDegrees": NSNull(),
        "pitchDegrees": NSNull(),
        "rollDegrees": NSNull(),
        "frontalPoseOk": false,
        "depthConsistencyOk": false,
        "guidanceCode": "NO_DEPTH",
        "guidanceMessage": "Unable to read depth map memory",
      ]
    }

    // Map inner face oval window [20%..80%] from normalized RGB coordinates to depth pixels,
    // compensating for centered FOV crop when video and depth aspect ratios differ.
    let rawMinU = face.x1 + (face.x2 - face.x1) * 0.20
    let rawMaxU = face.x1 + (face.x2 - face.x1) * 0.80
    let rawMinV = face.y1 + (face.y2 - face.y1) * 0.20
    let rawMaxV = face.y1 + (face.y2 - face.y1) * 0.80

    let rgbAspect = rgbHeight > 0 ? Double(rgbWidth) / Double(rgbHeight) : Double(dWidth) / Double(max(1, dHeight))
    let depthAspect = dHeight > 0 ? Double(dWidth) / Double(dHeight) : rgbAspect
    var uMin = rawMinU
    var uMax = rawMaxU
    var vMin = rawMinV
    var vMax = rawMaxV
    if abs(rgbAspect - depthAspect) > 0.02 {
      if rgbAspect < depthAspect {
        let ratio = rgbAspect / depthAspect
        uMin = 0.5 + (rawMinU - 0.5) * ratio
        uMax = 0.5 + (rawMaxU - 0.5) * ratio
      } else {
        let ratio = depthAspect / rgbAspect
        vMin = 0.5 + (rawMinV - 0.5) * ratio
        vMax = 0.5 + (rawMaxV - 0.5) * ratio
      }
    }

    let minX = max(0, min(dWidth - 1, Int(floor(uMin * Double(dWidth)))))
    let maxX = max(0, min(dWidth - 1, Int(ceil(uMax * Double(dWidth)))))
    let minY = max(0, min(dHeight - 1, Int(floor(vMin * Double(dHeight)))))
    let maxY = max(0, min(dHeight - 1, Int(ceil(vMax * Double(dHeight)))))

    var samples: [Double] = []
    var totalCount = 0
    let stepX = max(1, (maxX - minX) / 16)
    let stepY = max(1, (maxY - minY) / 16)

    for y in stride(from: minY, through: max(minY, maxY), by: stepY) {
      let rowPtr = basePtr.advanced(by: y * bytesPerRow).assumingMemoryBound(to: Float32.self)
      for x in stride(from: minX, through: max(minX, maxX), by: stepX) {
        totalCount += 1
        let meters = Double(rowPtr[x])
        if meters.isFinite && meters > 0.12 && meters < 2.0 {
          samples.append(meters * 100.0)
        }
      }
    }

    let validRatio = totalCount > 0 ? Double(samples.count) / Double(totalCount) : 0.0
    guard samples.count >= 5 else {
      return [
        "hasDepth": true,
        "rgbDepthTimestampDeltaMs": deltaOrNull,
        "depthValidRatio": validRatio,
        "faceDistanceCm": NSNull(),
        "distanceInRange": false,
        "yawDegrees": NSNull(),
        "pitchDegrees": NSNull(),
        "rollDegrees": NSNull(),
        "frontalPoseOk": false,
        "depthConsistencyOk": false,
        "guidanceCode": "NO_DEPTH",
        "guidanceMessage": "Keep your face clear so TrueDepth can measure distance",
      ]
    }

    let sorted = samples.sorted()
    let medianCm = sorted[sorted.count / 2]
    let p15 = sorted[max(0, Int(Double(sorted.count) * 0.15))]
    let p85 = sorted[min(sorted.count - 1, Int(Double(sorted.count) * 0.85))]
    let reliefSpanCm = p85 - p15

    let distanceInRange = medianCm >= 26.0 && medianCm <= 80.0
    let depthConsistencyOk = validRatio >= 0.45 && reliefSpanCm >= 0.6 && reliefSpanCm <= 18.0

    // Estimate subtle horizontal asymmetry / roll from eye-to-eye vertical offset
    let eyeDx = abs(face.landmarks[1].0 - face.landmarks[0].0)
    let eyeDy = face.landmarks[1].1 - face.landmarks[0].1
    let rollDeg = eyeDx > 1e-4 ? atan2(eyeDy, eyeDx) * 180.0 / .pi : 0.0
    let noseX = face.landmarks[2].0
    let eyeMidX = (face.landmarks[0].0 + face.landmarks[1].0) * 0.5
    let yawProxyDeg = eyeDx > 1e-4 ? ((noseX - eyeMidX) / eyeDx) * 45.0 : 0.0
    let frontalPoseOk = abs(rollDeg) <= 15.0 && abs(yawProxyDeg) <= 18.0

    let guidanceCode: String
    let guidanceMessage: String
    if medianCm < 26.0 {
      guidanceCode = "TOO_CLOSE"
      guidanceMessage = "Move slightly back (\(Int(medianCm.rounded())) cm)"
    } else if medianCm > 80.0 {
      guidanceCode = "TOO_FAR"
      guidanceMessage = "Move slightly closer (\(Int(medianCm.rounded())) cm)"
    } else if !frontalPoseOk {
      guidanceCode = "TURN_CENTER"
      guidanceMessage = "Face the camera straight ahead"
    } else if !depthConsistencyOk {
      guidanceCode = "NO_DEPTH"
      guidanceMessage = "Hold steady in even light for TrueDepth capture"
    } else {
      guidanceCode = "READY"
      guidanceMessage = "TrueDepth ready (\(Int(medianCm.rounded())) cm)"
    }

    return [
      "hasDepth": true,
      "rgbDepthTimestampDeltaMs": deltaOrNull,
      "depthValidRatio": validRatio,
      "faceDistanceCm": medianCm,
      "distanceInRange": distanceInRange,
      "yawDegrees": yawProxyDeg,
      "pitchDegrees": NSNull(),
      "rollDegrees": rollDeg,
      "frontalPoseOk": frontalPoseOk,
      "depthConsistencyOk": depthConsistencyOk,
      "guidanceCode": guidanceCode,
      "guidanceMessage": guidanceMessage,
    ]
  }

  private func emitError(code: String, message: String) {
    onSessionError([
      "code": code,
      "message": message,
    ])
  }

  private func registerLifecycleNotifications() {
    let nc = NotificationCenter.default
    observers.append(
      nc.addObserver(
        forName: AVCaptureSession.wasInterruptedNotification,
        object: nil,
        queue: .main
      ) { [weak self] _ in
        KlasioFrameStore.shared.clear()
        self?.emitError(code: "CAMERA_UNAVAILABLE", message: "TrueDepth camera session interrupted")
      }
    )
    observers.append(
      nc.addObserver(
        forName: UIApplication.didEnterBackgroundNotification,
        object: nil,
        queue: .main
      ) { [weak self] _ in
        self?.sessionQueue.async {
          self?.stopAndTeardownSession()
        }
      }
    )
  }

  private func unregisterLifecycleNotifications() {
    for token in observers {
      NotificationCenter.default.removeObserver(token)
    }
    observers.removeAll()
  }
}
