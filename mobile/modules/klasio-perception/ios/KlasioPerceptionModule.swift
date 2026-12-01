// Copyright 2026 Nikhil Soniya
// SPDX-License-Identifier: Apache-2.0

import ExpoModulesCore
import Foundation

public final class KlasioPerceptionModule: Module {
  public func definition() -> ModuleDefinition {
    Name("KlasioPerception")

    OnDestroy {
      KlasioPerceptionRuntime.shared.dispose()
    }

    Function("getCapabilitiesSync") {
      return KlasioPerceptionRuntime.shared.capabilitiesDictionary()
    }

    AsyncFunction("getCapabilities") {
      return KlasioPerceptionRuntime.shared.capabilitiesDictionary()
    }

    Function("getTrueDepthCapabilitiesSync") {
      return TrueDepthCapabilityService.probeCapabilities()
    }

    AsyncFunction("initialize") { (_ config: [String: Any]?) throws -> [String: Any] in
      _ = try KlasioPerceptionRuntime.shared.ensureInitialized()
      return KlasioPerceptionRuntime.shared.capabilitiesDictionary()
    }

    AsyncFunction("dispose") { () -> Bool in
      KlasioPerceptionRuntime.shared.dispose()
      return true
    }

    AsyncFunction("computeEmbeddingFromFrame") { (
      frameHandleId: String?,
      faceBox: [String: Any],
      landmarks: [String: Any]?
    ) throws -> [String: Any] in
      let cached: CachedPerceptionFrame
      do {
        cached = try KlasioFrameStore.shared.requireFrame(
          forHandleId: frameHandleId,
          maxAgeMs: KlasioFrameStore.defaultEmbeddingMaxAgeMs
        )
      } catch {
        throw KlasioPerceptionError.invalidFrame(error.localizedDescription)
      }

      let out = try EdgeFaceRecognizerIOS.computeEmbedding(
        rgba: cached.rgba,
        box: Self.parseBox(faceBox),
        landmarks: landmarks
      )
      return [
        "frameId": cached.frameHandleId,
        "embedding": out.embedding,
        "alignmentMode": out.alignmentMode,
        "usedFallback": out.usedFallback,
        "inferenceMs": out.inferenceMs,
      ]
    }

    AsyncFunction("embedFaces") { (
      frameHandleId: String?,
      faceQueries: [[String: Any]]
    ) throws -> [String: Any] in
      let cached: CachedPerceptionFrame
      do {
        cached = try KlasioFrameStore.shared.requireFrame(
          forHandleId: frameHandleId,
          maxAgeMs: KlasioFrameStore.defaultEmbeddingMaxAgeMs
        )
      } catch {
        throw KlasioPerceptionError.invalidFrame(error.localizedDescription)
      }

      let parsedQueries: [(box: [String: Double], landmarks: [String: Any]?)] = faceQueries.map { item in
        let box = Self.parseBox(item["box"])
        let landmarks = item["landmarks"] as? [String: Any]
        return (box: box, landmarks: landmarks)
      }

      let result = try EdgeFaceRecognizerIOS.computeEmbeddingsBatch(
        rgba: cached.rgba,
        queries: parsedQueries
      )

      return [
        "frameId": cached.frameHandleId,
        "inferenceMs": result.inferenceMs,
        "batchUsed": result.batchUsed,
        "embeddings": result.embeddings.map { $0.embedding },
        "alignmentModes": result.embeddings.map { $0.alignmentMode },
      ]
    }

    AsyncFunction("processImageUri") { (
      imageUri: String,
      minConfidence: Double?,
      inputSize: Int?
    ) throws -> [String: Any] in
      let uiImage = try KlasioPlatformServices.loadUIImage(from: imageUri)
      let rgba = try KlasioImageConverter.renderUprightRGBA(from: uiImage)
      let handleId = KlasioFrameStore.shared.nextFrameHandleId()
      let nowMs = Date().timeIntervalSince1970 * 1000.0
      KlasioFrameStore.shared.storeFrame(handleId: handleId, timestampMs: nowMs, rgba: rgba)

      let det = try YuNetDetectorIOS.detect(
        rgba: rgba,
        minConfidence: minConfidence ?? 0.5,
        requestedInputSize: inputSize ?? 640
      )

      var faceResults: [[String: Any]] = []
      for (idx, face) in det.detections.enumerated() {
        var dict = face.toDictionary(index: idx)
        let emb = try EdgeFaceRecognizerIOS.computeEmbedding(
          rgba: rgba,
          box: dict["box"] as? [String: Double] ?? [:],
          landmarks: dict["landmarks"] as? [String: Any]
        )
        dict["embedding"] = emb.embedding
        dict["alignmentMode"] = emb.alignmentMode
        faceResults.append(dict)
      }

      return [
        "frameId": handleId,
        "frameHandleId": handleId,
        "width": rgba.width,
        "height": rgba.height,
        "inferenceMs": det.inferenceMs,
        "faces": faceResults,
      ]
    }

    AsyncFunction("captureLatestFramePhoto") { () throws -> [String: Any] in
      let cached: CachedPerceptionFrame
      do {
        cached = try KlasioFrameStore.shared.requireFrame(
          forHandleId: nil,
          maxAgeMs: KlasioFrameStore.defaultCaptureMaxAgeMs
        )
      } catch {
        throw KlasioPerceptionError.cameraUnavailable(error.localizedDescription)
      }
      let photo = try KlasioImageConverter.jpegBase64(from: cached.rgba)
      return [
        "success": true,
        "base64": photo.base64,
        "width": photo.width,
        "height": photo.height,
        "sizeBytes": photo.sizeBytes,
      ]
    }

    AsyncFunction("saveReportFile") { (
      fileName: String,
      content: String,
      mimeType: String?
    ) async throws -> String in
      return try await KlasioPlatformServices.saveAndShareReportFile(
        fileName: fileName,
        content: content,
        mimeType: mimeType ?? "text/csv"
      )
    }

    View(KlasioTrueDepthCameraView.self) {
      Events("onTrueDepthFrame", "onSessionError")

      Prop("active") { (view: KlasioTrueDepthCameraView, active: Bool) in
        view.setActive(active)
      }

      Prop("enableTrueDepth") { (view: KlasioTrueDepthCameraView, enabled: Bool) in
        view.setEnableTrueDepth(enabled)
      }

      Prop("frameThrottleMs") { (view: KlasioTrueDepthCameraView, ms: Double) in
        view.setFrameThrottleMs(ms)
      }

      Prop("depthSyncThresholdMs") { (view: KlasioTrueDepthCameraView, ms: Double) in
        view.setDepthSyncThresholdMs(ms)
      }
    }
  }

  private static func parseBox(_ raw: Any?) -> [String: Double] {
    guard let dict = raw as? [String: Any] else { return [:] }
    var parsed: [String: Double] = [:]
    for key in ["x", "y", "width", "height"] {
      if let d = dict[key] as? Double {
        parsed[key] = d
      } else if let n = dict[key] as? NSNumber {
        parsed[key] = n.doubleValue
      }
    }
    return parsed
  }
}
