import CoreMedia
import Foundation
import VisionCamera

@objc(KlasioPerceptionFrameProcessorPlugin)
public final class KlasioPerceptionFrameProcessorPlugin: FrameProcessorPlugin {
  private let lock = NSLock()
  private var isProcessing = false
  private var lastProcessedTimeMs: Double = 0.0

  public override init(proxy: VisionCameraProxyHolder, options: [AnyHashable: Any]! = [:]) {
    super.init(proxy: proxy, options: options)
  }

  public override func callback(_ frame: Frame, withArguments arguments: [AnyHashable: Any]?) -> Any? {
    guard frame.isValid else {
      return nil
    }

    let nowMs = Date().timeIntervalSince1970 * 1000.0
    let minIntervalMs = Self.readDouble(arguments?["minIntervalMs"]) ?? 120.0
    let minConfidence = Self.readDouble(arguments?["minConfidence"]) ?? 0.5
    let requestedInputSize = Int(Self.readDouble(arguments?["inputSize"]) ?? 640.0)
    let includeEmbeddings = (arguments?["includeEmbeddings"] as? Bool) ?? false

    lock.lock()
    if isProcessing || (nowMs - lastProcessedTimeMs) < minIntervalMs {
      lock.unlock()
      return ["dropped": true, "timestampMs": nowMs]
    }
    isProcessing = true
    lastProcessedTimeMs = nowMs
    lock.unlock()

    defer {
      lock.lock()
      isProcessing = false
      lock.unlock()
    }

    guard let pixelBuffer = CMSampleBufferGetImageBuffer(frame.buffer) else {
      return ["error": "INVALID_FRAME: CMSampleBuffer lacks CVPixelBuffer", "faces": []]
    }

    do {
      let upright = try KlasioImageConverter.renderUprightRGBA(
        from: pixelBuffer,
        uiOrientation: frame.orientation,
        isMirrored: frame.isMirrored,
        ciContext: KlasioPerceptionRuntime.shared.ciContext
      )

      let handleId = KlasioFrameStore.shared.nextFrameHandleId()
      KlasioFrameStore.shared.storeFrame(handleId: handleId, timestampMs: nowMs, rgba: upright)

      let detection = try YuNetDetectorIOS.detect(
        rgba: upright,
        minConfidence: minConfidence,
        requestedInputSize: requestedInputSize
      )

      var facesPayload: [[String: Any]] = []
      facesPayload.reserveCapacity(detection.detections.count)

      for (idx, det) in detection.detections.enumerated() {
        var faceDict = det.toDictionary(index: idx)
        if includeEmbeddings {
          let emb = try EdgeFaceRecognizerIOS.computeEmbedding(
            rgba: upright,
            box: faceDict["box"] as? [String: Double] ?? [:],
            landmarks: faceDict["landmarks"] as? [String: Any]
          )
          faceDict["embedding"] = emb.embedding
          faceDict["alignmentMode"] = emb.alignmentMode
          faceDict["embeddingInferenceMs"] = emb.inferenceMs
        }
        facesPayload.append(faceDict)
      }

      return [
        "frameId": handleId,
        "frameHandleId": handleId,
        "timestampMs": nowMs,
        "width": upright.width,
        "height": upright.height,
        "logicalInputSize": detection.logicalInputSize,
        "tensorInputSize": detection.tensorInputSize,
        "inferenceMs": detection.inferenceMs,
        "orientationDegrees": upright.orientationDegrees,
        "isMirrored": upright.isMirrored,
        "faces": facesPayload,
      ]
    } catch {
      return [
        "error": error.localizedDescription,
        "timestampMs": nowMs,
        "faces": [],
      ]
    }
  }

  private static func readDouble(_ value: Any?) -> Double? {
    if let d = value as? Double { return d }
    if let i = value as? Int { return Double(i) }
    if let n = value as? NSNumber { return n.doubleValue }
    return nil
  }
}
