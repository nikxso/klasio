import Foundation
import onnxruntime_objc

public struct YuNetDetection {
  public let x1: Double
  public let y1: Double
  public let x2: Double
  public let y2: Double
  public let confidence: Double
  /// Five 2D normalized coordinates [imageLeftEye, imageRightEye, noseTip, imageLeftMouth, imageRightMouth]
  public let landmarks: [(Double, Double)]

  public func toDictionary(index: Int) -> [String: Any] {
    let bw = max(0.0, min(1.0 - x1, x2 - x1))
    let bh = max(0.0, min(1.0 - y1, y2 - y1))
    return [
      "faceId": "ios_face_\(index)",
      "box": [
        "x": x1,
        "y": y1,
        "width": bw,
        "height": bh,
      ],
      "confidence": confidence,
      "landmarks": [
        // Preserves DirectPerceptionModule.kt / DirectOnDeviceDetector.ts anatomical key contract
        // while supplying both mouth naming variants so 5-point alignment never falls back silently.
        "rightEye": ["x": landmarks[0].0, "y": landmarks[0].1],
        "leftEye": ["x": landmarks[1].0, "y": landmarks[1].1],
        "noseTip": ["x": landmarks[2].0, "y": landmarks[2].1],
        "mouthRight": ["x": landmarks[3].0, "y": landmarks[3].1],
        "mouthLeft": ["x": landmarks[4].0, "y": landmarks[4].1],
        "rightMouth": ["x": landmarks[3].0, "y": landmarks[3].1],
        "leftMouth": ["x": landmarks[4].0, "y": landmarks[4].1],
      ],
    ]
  }
}

public struct YuNetInferenceOutput {
  public let detections: [YuNetDetection]
  public let logicalInputSize: Int
  public let tensorInputSize: Int
  public let inferenceMs: Double
}

public enum YuNetDetectorIOS {
  /// yunet_2023mar.onnx declares static input [1, 3, 640, 640].
  public static let modelTensorSize = 640
  private static let nmsIouThreshold = 0.4
  private static let strides = [8, 16, 32]

  public static func detect(
    rgba: UprightRGBABuffer,
    minConfidence: Double = 0.5,
    requestedInputSize _ignoredRequestedSize: Int = 640
  ) throws -> YuNetInferenceOutput {
    // yunet_2023mar.onnx declares static [1, 3, 640, 640] tensor dimensions; the non-equivalent
    // 320-in-640 logical crop path has been disabled so iOS uses the validated 640x640 pipeline.
    let sessions = try KlasioPerceptionRuntime.shared.ensureInitialized()

    let startNs = DispatchTime.now().uptimeNanoseconds

    let prep = packCenteredLetterboxBGRTensor640(rgba: rgba)
    let byteCount = prep.tensorNCHW.count * MemoryLayout<Float>.size
    let tensorData = NSMutableData(bytes: prep.tensorNCHW, length: byteCount)

    let shape: [NSNumber] = [1, 3, NSNumber(value: modelTensorSize), NSNumber(value: modelTensorSize)]
    let inputTensor = try ORTValue(
      tensorData: tensorData,
      elementType: .float,
      shape: shape
    )

    let outputNames: Set<String> = [
      "cls_8", "cls_16", "cls_32",
      "obj_8", "obj_16", "obj_32",
      "bbox_8", "bbox_16", "bbox_32",
      "kps_8", "kps_16", "kps_32",
    ]

    let outputs: [String: ORTValue] = try KlasioPerceptionRuntime.shared.yunetQueue.sync {
      return try sessions.yunet.run(
        withInputs: ["input": inputTensor],
        outputNames: outputNames,
        runOptions: nil
      )
    }

    let rawCandidates = try decodeMultiScaleOutputs(
      outputs: outputs,
      minConfidence: minConfidence,
      scale: prep.scale,
      padX: prep.padX,
      padY: prep.padY,
      srcWidth: Double(rgba.width),
      srcHeight: Double(rgba.height)
    )

    let filtered = applyNMS(rawCandidates, iouThreshold: nmsIouThreshold)
    let elapsedMs = Double(DispatchTime.now().uptimeNanoseconds - startNs) / 1_000_000.0

    return YuNetInferenceOutput(
      detections: filtered,
      logicalInputSize: modelTensorSize,
      tensorInputSize: modelTensorSize,
      inferenceMs: elapsedMs
    )
  }

  /// Centered letterbox source upright RGBA frame within `[1, 3, 640, 640]` BGR float32 `[0..255]`,
  /// matching DirectPerceptionModule.kt's centered black padding `(640 - fittedW)/2, (640 - fittedH)/2`.
  private static func packCenteredLetterboxBGRTensor640(
    rgba: UprightRGBABuffer
  ) -> (tensorNCHW: [Float], scale: Double, padX: Int, padY: Int) {
    let srcW = rgba.width
    let srcH = rgba.height
    let tensorDim = modelTensorSize
    let scale = min(Double(tensorDim) / Double(srcW), Double(tensorDim) / Double(srcH))
    let resizedW = max(1, min(tensorDim, Int(Double(srcW) * scale)))
    let resizedH = max(1, min(tensorDim, Int(Double(srcH) * scale)))
    let padX = (tensorDim - resizedW) / 2
    let padY = (tensorDim - resizedH) / 2

    let planeSize = tensorDim * tensorDim
    var nchw = [Float](repeating: 0, count: 3 * planeSize)

    let invScaleX = Double(srcW) / Double(resizedW)
    let invScaleY = Double(srcH) / Double(resizedH)

    for y in 0..<resizedH {
      let sy = min(Double(srcH - 1), max(0.0, (Double(y) + 0.5) * invScaleY - 0.5))
      let y0 = Int(floor(sy))
      let y1 = min(srcH - 1, y0 + 1)
      let wy = Float(sy - Double(y0))
      let oneMinusWy = 1.0 - wy

      let dstRowBase = (y + padY) * tensorDim
      let srcRow0 = y0 * srcW * 4
      let srcRow1 = y1 * srcW * 4

      for x in 0..<resizedW {
        let sx = min(Double(srcW - 1), max(0.0, (Double(x) + 0.5) * invScaleX - 0.5))
        let x0 = Int(floor(sx))
        let x1 = min(srcW - 1, x0 + 1)
        let wx = Float(sx - Double(x0))
        let oneMinusWx = 1.0 - wx

        let o00 = srcRow0 + x0 * 4
        let o10 = srcRow0 + x1 * 4
        let o01 = srcRow1 + x0 * 4
        let o11 = srcRow1 + x1 * 4

        let w00 = oneMinusWx * oneMinusWy
        let w10 = wx * oneMinusWy
        let w01 = oneMinusWx * wy
        let w11 = wx * wy

        // Source is RGBA; YuNet expects BGR NCHW float32 in [0..255]
        let r = Float(rgba.bytes[o00]) * w00 + Float(rgba.bytes[o10]) * w10 +
          Float(rgba.bytes[o01]) * w01 + Float(rgba.bytes[o11]) * w11
        let g = Float(rgba.bytes[o00 + 1]) * w00 + Float(rgba.bytes[o10 + 1]) * w10 +
          Float(rgba.bytes[o01 + 1]) * w01 + Float(rgba.bytes[o11 + 1]) * w11
        let b = Float(rgba.bytes[o00 + 2]) * w00 + Float(rgba.bytes[o10 + 2]) * w10 +
          Float(rgba.bytes[o01 + 2]) * w01 + Float(rgba.bytes[o11 + 2]) * w11

        let idx = dstRowBase + padX + x
        nchw[idx] = b
        nchw[planeSize + idx] = g
        nchw[2 * planeSize + idx] = r
      }
    }

    return (nchw, scale, padX, padY)
  }

  private static func decodeMultiScaleOutputs(
    outputs: [String: ORTValue],
    minConfidence: Double,
    scale: Double,
    padX: Int,
    padY: Int,
    srcWidth: Double,
    srcHeight: Double
  ) throws -> [YuNetDetection] {
    var detections: [YuNetDetection] = []
    let scaledMaxW = scale * srcWidth
    let scaledMaxH = scale * srcHeight
    let padXd = Double(padX)
    let padYd = Double(padY)

    for stride in strides {
      guard let clsVal = outputs["cls_\(stride)"],
            let objVal = outputs["obj_\(stride)"],
            let bboxVal = outputs["bbox_\(stride)"],
            let kpsVal = outputs["kps_\(stride)"] else {
        throw KlasioPerceptionError.inferenceFailed("Missing YuNet outputs for stride \(stride)")
      }

      let clsArr = try floatArray(from: clsVal)
      let objArr = try floatArray(from: objVal)
      let bboxArr = try floatArray(from: bboxVal)
      let kpsArr = try floatArray(from: kpsVal)

      let cols = modelTensorSize / stride
      let rows = modelTensorSize / stride
      let totalAnchors = min(cols * rows, min(clsArr.count, objArr.count))

      for i in 0..<totalAnchors {
        let clsScore = Double(max(0.0, min(1.0, clsArr[i])))
        let objScore = Double(max(0.0, min(1.0, objArr[i])))
        let score = sqrt(clsScore * objScore)
        if score < minConfidence { continue }

        let row = i / cols
        let col = i % cols

        let bOff = i * 4
        guard bOff + 3 < bboxArr.count else { continue }
        let cx = (Double(col) + Double(bboxArr[bOff])) * Double(stride)
        let cy = (Double(row) + Double(bboxArr[bOff + 1])) * Double(stride)
        let bw = exp(max(-10.0, min(10.0, Double(bboxArr[bOff + 2])))) * Double(stride)
        let bh = exp(max(-10.0, min(10.0, Double(bboxArr[bOff + 3])))) * Double(stride)

        let x1 = max(0.0, min(1.0, (cx - bw * 0.5 - padXd) / scaledMaxW))
        let y1 = max(0.0, min(1.0, (cy - bh * 0.5 - padYd) / scaledMaxH))
        let x2 = max(0.0, min(1.0, (cx + bw * 0.5 - padXd) / scaledMaxW))
        let y2 = max(0.0, min(1.0, (cy + bh * 0.5 - padYd) / scaledMaxH))
        if x2 <= x1 || y2 <= y1 { continue }

        let kOff = i * 10
        guard kOff + 9 < kpsArr.count else { continue }
        var landmarks: [(Double, Double)] = []
        landmarks.reserveCapacity(5)
        for k in 0..<5 {
          let kx = ((Double(col) + Double(kpsArr[kOff + k * 2])) * Double(stride) - padXd) / scaledMaxW
          let ky = ((Double(row) + Double(kpsArr[kOff + k * 2 + 1])) * Double(stride) - padYd) / scaledMaxH
          landmarks.append((max(0.0, min(1.0, kx)), max(0.0, min(1.0, ky))))
        }

        detections.append(
          YuNetDetection(
            x1: x1,
            y1: y1,
            x2: x2,
            y2: y2,
            confidence: score,
            landmarks: landmarks
          )
        )
      }
    }

    return detections
  }

  private static func applyNMS(_ detections: [YuNetDetection], iouThreshold: Double) -> [YuNetDetection] {
    let sorted = detections.sorted { $0.confidence > $1.confidence }
    var kept: [YuNetDetection] = []
    var suppressed = [Bool](repeating: false, count: sorted.count)

    for i in 0..<sorted.count {
      if suppressed[i] { continue }
      let detA = sorted[i]
      kept.append(detA)
      for j in (i + 1)..<sorted.count {
        if !suppressed[j] && iou(detA, sorted[j]) > iouThreshold {
          suppressed[j] = true
        }
      }
    }
    return kept
  }

  private static func iou(_ a: YuNetDetection, _ b: YuNetDetection) -> Double {
    let ix1 = max(a.x1, b.x1)
    let iy1 = max(a.y1, b.y1)
    let ix2 = min(a.x2, b.x2)
    let iy2 = min(a.y2, b.y2)
    let interArea = max(0.0, ix2 - ix1) * max(0.0, iy2 - iy1)
    let areaA = max(0.0, a.x2 - a.x1) * max(0.0, a.y2 - a.y1)
    let areaB = max(0.0, b.x2 - b.x1) * max(0.0, b.y2 - b.y1)
    let unionArea = areaA + areaB - interArea
    return unionArea > 0 ? interArea / unionArea : 0.0
  }

  private static func floatArray(from ortValue: ORTValue) throws -> [Float] {
    let data = try ortValue.tensorData() as Data
    let count = data.count / MemoryLayout<Float>.size
    return data.withUnsafeBytes { rawPtr in
      let typed = rawPtr.bindMemory(to: Float.self)
      return Array(typed.prefix(count))
    }
  }
}
