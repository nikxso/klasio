import Foundation

public struct AlignmentCropResult {
  public let rgbFloatNCHW: [Float]
  public let alignmentMode: String
  public let usedFallback: Bool
}

/// Exact port of DirectPerceptionModule.kt + FaceAligner.ts 5-point similarity alignment
/// and EdgeFace-XS NCHW float32 RGB normalization `(pixel - 127.5) / 127.5`.
public enum FaceAlignerIOS {
  public static let cropSize = 112

  /// Canonical ArcFace/EdgeFace 112x112 5-point destination coordinates in top-left pixel space:
  /// [image-left eye, image-right eye, nose tip, image-left mouth corner, image-right mouth corner].
  private static let canonical5Pt: [(Double, Double)] = [
    (38.2946, 51.6963),
    (73.5318, 51.5014),
    (56.0252, 71.7366),
    (41.5493, 92.3655),
    (70.7299, 92.2041),
  ]

  public static func alignAndPackNCHW(
    rgba: UprightRGBABuffer,
    box: [String: Double],
    landmarks: [String: Any]?
  ) throws -> AlignmentCropResult {
    guard rgba.width > 0, rgba.height > 0, rgba.bytes.count >= rgba.width * rgba.height * 4 else {
      throw KlasioPerceptionError.invalidFrame("RGBA buffer size mismatch")
    }

    if let pts = extractFivePoints(from: landmarks, frameWidth: Double(rgba.width), frameHeight: Double(rgba.height)),
       let inverseAffine = solveInverseSimilarity2x3(src: pts, dst: canonical5Pt) {
      let warpedRGB = warpBilinear112(rgba: rgba, inverse2x3: inverseAffine)
      return AlignmentCropResult(
        rgbFloatNCHW: warpedRGB,
        alignmentMode: "SIMILARITY_TRANSFORM_5PT",
        usedFallback: false
      )
    }

    let fallbackRGB = cropPaddedBoxBilinear112(rgba: rgba, box: box, paddingRatio: 0.15)
    return AlignmentCropResult(
      rgbFloatNCHW: fallbackRGB,
      alignmentMode: "NONE",
      usedFallback: true
    )
  }

  /// Extracts 5 facial landmarks in top-left pixel coordinates matching canonical5Pt order.
  /// Supports both `rightMouth`/`leftMouth` (raw Kotlin style) and `mouthRight`/`mouthLeft` (TS contract)
  /// without silently dropping mouth landmarks, and orders eye/mouth pairs spatially left-to-right
  /// so image-left always aligns to x=38.2946 / 41.5493 regardless of mirrored/anatomical labels.
  private static func extractFivePoints(
    from landmarks: [String: Any]?,
    frameWidth: Double,
    frameHeight: Double
  ) -> [(Double, Double)]? {
    guard let landmarks else { return nil }

    func readPoint(_ primaryKey: String, _ secondaryKey: String? = nil) -> (Double, Double)? {
      let dict = (landmarks[primaryKey] as? [String: Any]) ??
        (secondaryKey.flatMap { landmarks[$0] as? [String: Any] })
      guard let dict,
            let x = toDouble(dict["x"]),
            let y = toDouble(dict["y"]),
            x.isFinite, y.isFinite else {
        return nil
      }
      return (x * frameWidth, y * frameHeight)
    }

    guard let eyeA = readPoint("rightEye"),
          let eyeB = readPoint("leftEye"),
          let nose = readPoint("noseTip"),
          let mouthA = readPoint("rightMouth", "mouthRight"),
          let mouthB = readPoint("leftMouth", "mouthLeft") else {
      return nil
    }

    // Ensure spatial ordering aligns image-left eye -> 38.2946, image-right eye -> 73.5318.
    let (imgLeftEye, imgRightEye) = eyeA.0 <= eyeB.0 ? (eyeA, eyeB) : (eyeB, eyeA)
    let (imgLeftMouth, imgRightMouth) = mouthA.0 <= mouthB.0 ? (mouthA, mouthB) : (mouthB, mouthA)

    return [imgLeftEye, imgRightEye, nose, imgLeftMouth, imgRightMouth]
  }

  /// Computes 4-DOF similarity transform `dst = M * src` matching `DirectPerceptionModule.kt` lines 770-807,
  /// then inverts `M` so output pixel `(col, row)` maps to source `(sx, sy)`.
  private static func solveInverseSimilarity2x3(
    src: [(Double, Double)],
    dst: [(Double, Double)]
  ) -> (Double, Double, Double, Double, Double, Double)? {
    guard src.count == 5, dst.count == 5 else { return nil }

    var sumX = 0.0, sumY = 0.0, sumU = 0.0, sumV = 0.0
    var sumXXYY = 0.0, sumUXVY = 0.0, sumVXUY = 0.0
    let n = 5.0

    for i in 0..<5 {
      let (x, y) = src[i]
      let (u, v) = dst[i]
      sumX += x
      sumY += y
      sumU += u
      sumV += v
      sumXXYY += x * x + y * y
      sumUXVY += u * x + v * y
      sumVXUY += v * x - u * y
    }

    let meanX = sumX / n
    let meanY = sumY / n
    let meanU = sumU / n
    let meanV = sumV / n

    let denom = sumXXYY - n * (meanX * meanX + meanY * meanY)
    guard denom > 1e-6 else { return nil }

    let a = (sumUXVY - n * (meanU * meanX + meanV * meanY)) / denom
    let b = (sumVXUY - n * (meanV * meanX - meanU * meanY)) / denom
    let tx = meanU - a * meanX + b * meanY
    let ty = meanV - b * meanX - a * meanY

    let det = a * a + b * b
    guard det > 1e-9 else { return nil }

    // Forward:
    // u = a*x - b*y + tx
    // v = b*x + a*y + ty
    // Inverse:
    // x = (a*(u - tx) + b*(v - ty)) / det = ia*u + ib*v + itx
    // y = (-b*(u - tx) + a*(v - ty)) / det = (-ib)*u + ia*v + ity
    let ia = a / det
    let ib = b / det
    let itx = (-a * tx - b * ty) / det
    let ity = (b * tx - a * ty) / det

    return (ia, ib, itx, -ib, ia, ity)
  }

  private static func warpBilinear112(
    rgba: UprightRGBABuffer,
    inverse2x3 m: (Double, Double, Double, Double, Double, Double)
  ) -> [Float] {
    let planeSize = cropSize * cropSize
    var nchw = [Float](repeating: Float(-127.5 / 127.5), count: 3 * planeSize)

    for row in 0..<cropSize {
      let v = Double(row)
      let rowOffset = row * cropSize
      for col in 0..<cropSize {
        let u = Double(col)
        let sx = m.0 * u + m.1 * v + m.2
        let sy = m.3 * u + m.4 * v + m.5
        let (r, g, b) = sampleBilinearRGB(rgba: rgba, sx: sx, sy: sy)
        let idx = rowOffset + col
        nchw[idx] = Float((r - 127.5) / 127.5)
        nchw[planeSize + idx] = Float((g - 127.5) / 127.5)
        nchw[2 * planeSize + idx] = Float((b - 127.5) / 127.5)
      }
    }

    return nchw
  }

  /// Fallback 15%-padded bounding box crop resized bilinearly to 112x112 (matches DirectPerceptionModule.kt lines 834-856).
  private static func cropPaddedBoxBilinear112(
    rgba: UprightRGBABuffer,
    box: [String: Double],
    paddingRatio: Double
  ) -> [Float] {
    let w = Double(rgba.width)
    let h = Double(rgba.height)

    let bx = (box["x"] ?? 0.0) * w
    let by = (box["y"] ?? 0.0) * h
    let bw = max(2.0, (box["width"] ?? 0.5) * w)
    let bh = max(2.0, (box["height"] ?? 0.5) * h)

    let padX = bw * paddingRatio
    let padY = bh * paddingRatio

    let cropX = max(0.0, bx - padX)
    let cropY = max(0.0, by - padY)
    let cropRight = min(w, bx + bw + padX)
    let cropBottom = min(h, by + bh + padY)
    let cropW = max(2.0, cropRight - cropX)
    let cropH = max(2.0, cropBottom - cropY)

    let scaleX = cropW / Double(cropSize)
    let scaleY = cropH / Double(cropSize)

    let planeSize = cropSize * cropSize
    var nchw = [Float](repeating: 0, count: 3 * planeSize)

    for row in 0..<cropSize {
      let sy = cropY + (Double(row) + 0.5) * scaleY - 0.5
      let rowOffset = row * cropSize
      for col in 0..<cropSize {
        let sx = cropX + (Double(col) + 0.5) * scaleX - 0.5
        let (r, g, b) = sampleBilinearRGB(rgba: rgba, sx: sx, sy: sy)
        let idx = rowOffset + col
        nchw[idx] = Float((r - 127.5) / 127.5)
        nchw[planeSize + idx] = Float((g - 127.5) / 127.5)
        nchw[2 * planeSize + idx] = Float((b - 127.5) / 127.5)
      }
    }

    return nchw
  }

  /// OpenCV `BORDER_CONSTANT` (zero black padding outside image bounds) bilinear sampler.
  @inline(__always)
  private static func sampleBilinearRGB(
    rgba: UprightRGBABuffer,
    sx: Double,
    sy: Double
  ) -> (Double, Double, Double) {
    if sx <= -1.0 || sy <= -1.0 || sx >= Double(rgba.width) || sy >= Double(rgba.height) {
      return (0.0, 0.0, 0.0)
    }

    let x0 = Int(floor(sx))
    let y0 = Int(floor(sy))
    let x1 = x0 + 1
    let y1 = y0 + 1
    let wx = sx - Double(x0)
    let wy = sy - Double(y0)

    @inline(__always)
    func pixelAt(_ x: Int, _ y: Int) -> (Double, Double, Double) {
      if x < 0 || y < 0 || x >= rgba.width || y >= rgba.height {
        return (0.0, 0.0, 0.0)
      }
      let offset = (y * rgba.width + x) * 4
      return (
        Double(rgba.bytes[offset]),
        Double(rgba.bytes[offset + 1]),
        Double(rgba.bytes[offset + 2])
      )
    }

    let p00 = pixelAt(x0, y0)
    let p10 = pixelAt(x1, y0)
    let p01 = pixelAt(x0, y1)
    let p11 = pixelAt(x1, y1)

    let w00 = (1.0 - wx) * (1.0 - wy)
    let w10 = wx * (1.0 - wy)
    let w01 = (1.0 - wx) * wy
    let w11 = wx * wy

    let r = p00.0 * w00 + p10.0 * w10 + p01.0 * w01 + p11.0 * w11
    let g = p00.1 * w00 + p10.1 * w10 + p01.1 * w01 + p11.1 * w11
    let b = p00.2 * w00 + p10.2 * w10 + p01.2 * w01 + p11.2 * w11
    return (r, g, b)
  }

  private static func toDouble(_ value: Any?) -> Double? {
    if let d = value as? Double { return d }
    if let f = value as? Float { return Double(f) }
    if let n = value as? NSNumber { return n.doubleValue }
    return nil
  }
}
