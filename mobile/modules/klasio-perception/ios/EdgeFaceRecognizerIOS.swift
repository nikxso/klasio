import Foundation
import onnxruntime_objc

public struct EdgeFaceEmbeddingOutput {
  public let embedding: [Double]
  public let alignmentMode: String
  public let usedFallback: Bool
  public let inferenceMs: Double
}

public enum EdgeFaceRecognizerIOS {
  public static let embeddingDimension = 512
  private static let batchCosineParityThreshold = 0.999

  public static func computeEmbedding(
    rgba: UprightRGBABuffer,
    box: [String: Double],
    landmarks: [String: Any]?
  ) throws -> EdgeFaceEmbeddingOutput {
    let sessions = try KlasioPerceptionRuntime.shared.ensureInitialized()
    let startNs = DispatchTime.now().uptimeNanoseconds

    let aligned = try FaceAlignerIOS.alignAndPackNCHW(rgba: rgba, box: box, landmarks: landmarks)
    let rawBatch = try runSessionBatch(session: sessions.edgeFace, flattenedNCHW: aligned.rgbFloatNCHW, batchCount: 1)
    guard rawBatch.count == 1 else {
      throw KlasioPerceptionError.invalidEmbedding("Unexpected batch output count \(rawBatch.count)")
    }

    let elapsedMs = Double(DispatchTime.now().uptimeNanoseconds - startNs) / 1_000_000.0
    return EdgeFaceEmbeddingOutput(
      embedding: rawBatch[0],
      alignmentMode: aligned.alignmentMode,
      usedFallback: aligned.usedFallback,
      inferenceMs: elapsedMs
    )
  }

  public static func computeEmbeddingsBatch(
    rgba: UprightRGBABuffer,
    queries: [(box: [String: Double], landmarks: [String: Any]?)]
  ) throws -> (embeddings: [EdgeFaceEmbeddingOutput], inferenceMs: Double, batchUsed: Bool) {
    guard !queries.isEmpty else {
      return ([], 0.0, true)
    }

    if queries.count == 1 {
      let single = try computeEmbedding(rgba: rgba, box: queries[0].box, landmarks: queries[0].landmarks)
      return ([single], single.inferenceMs, false)
    }

    let sessions = try KlasioPerceptionRuntime.shared.ensureInitialized()
    let startNs = DispatchTime.now().uptimeNanoseconds

    var alignedList: [AlignmentCropResult] = []
    alignedList.reserveCapacity(queries.count)
    var concatenated = [Float]()
    concatenated.reserveCapacity(queries.count * 3 * FaceAlignerIOS.cropSize * FaceAlignerIOS.cropSize)

    for q in queries {
      let aligned = try FaceAlignerIOS.alignAndPackNCHW(rgba: rgba, box: q.box, landmarks: q.landmarks)
      alignedList.append(aligned)
      concatenated.append(contentsOf: aligned.rgbFloatNCHW)
    }

    // Attempt native [N, 3, 112, 112] batch and verify numerical parity against item 0 sequential
    // matching DirectPerceptionModule.kt's 0.999 cosine parity check.
    let batchVecs = try runSessionBatch(
      session: sessions.edgeFace,
      flattenedNCHW: concatenated,
      batchCount: queries.count
    )

    var verifiedBatch = batchVecs.count == queries.count
    if verifiedBatch {
      let refVecs = try runSessionBatch(
        session: sessions.edgeFace,
        flattenedNCHW: alignedList[0].rgbFloatNCHW,
        batchCount: 1
      )
      if let ref = refVecs.first {
        let cos = cosineSimilarity(batchVecs[0], ref)
        if !cos.isFinite || cos < batchCosineParityThreshold {
          verifiedBatch = false
        }
      } else {
        verifiedBatch = false
      }
    }

    if verifiedBatch {
      let elapsedMs = Double(DispatchTime.now().uptimeNanoseconds - startNs) / 1_000_000.0
      let perFaceMs = elapsedMs / Double(queries.count)
      let results = zip(batchVecs, alignedList).map { vec, crop in
        EdgeFaceEmbeddingOutput(
          embedding: vec,
          alignmentMode: crop.alignmentMode,
          usedFallback: crop.usedFallback,
          inferenceMs: perFaceMs
        )
      }
      return (results, elapsedMs, true)
    }

    // Sequential safe fallback if batched EP output diverged
    var sequentialResults: [EdgeFaceEmbeddingOutput] = []
    sequentialResults.reserveCapacity(queries.count)
    for crop in alignedList {
      let itemStart = DispatchTime.now().uptimeNanoseconds
      let vecs = try runSessionBatch(session: sessions.edgeFace, flattenedNCHW: crop.rgbFloatNCHW, batchCount: 1)
      let itemMs = Double(DispatchTime.now().uptimeNanoseconds - itemStart) / 1_000_000.0
      sequentialResults.append(
        EdgeFaceEmbeddingOutput(
          embedding: vecs[0],
          alignmentMode: crop.alignmentMode,
          usedFallback: crop.usedFallback,
          inferenceMs: itemMs
        )
      )
    }
    let totalMs = Double(DispatchTime.now().uptimeNanoseconds - startNs) / 1_000_000.0
    return (sequentialResults, totalMs, false)
  }

  private static func runSessionBatch(
    session: ORTSession,
    flattenedNCHW: [Float],
    batchCount: Int
  ) throws -> [[Double]] {
    let expectedFloats = batchCount * 3 * FaceAlignerIOS.cropSize * FaceAlignerIOS.cropSize
    guard flattenedNCHW.count == expectedFloats else {
      throw KlasioPerceptionError.inferenceFailed(
        "EdgeFace input size mismatch: expected \(expectedFloats), got \(flattenedNCHW.count)"
      )
    }

    let tensorData = NSMutableData(
      bytes: flattenedNCHW,
      length: flattenedNCHW.count * MemoryLayout<Float>.size
    )
    let shape: [NSNumber] = [
      NSNumber(value: batchCount),
      3,
      NSNumber(value: FaceAlignerIOS.cropSize),
      NSNumber(value: FaceAlignerIOS.cropSize),
    ]
    let inputTensor = try ORTValue(tensorData: tensorData, elementType: .float, shape: shape)

    let outputs: [String: ORTValue] = try KlasioPerceptionRuntime.shared.edgeFaceQueue.sync {
      return try session.run(
        withInputs: ["input": inputTensor],
        outputNames: Set(["embedding"]),
        runOptions: nil
      )
    }

    guard let outVal = outputs["embedding"] else {
      throw KlasioPerceptionError.invalidEmbedding("EdgeFace model output 'embedding' missing")
    }

    let rawData = try outVal.tensorData() as Data
    let totalFloats = rawData.count / MemoryLayout<Float>.size
    guard totalFloats == batchCount * embeddingDimension else {
      throw KlasioPerceptionError.invalidEmbedding(
        "Expected \(batchCount * embeddingDimension) floats, got \(totalFloats)"
      )
    }

    let rawFloats: [Float] = rawData.withUnsafeBytes { ptr in
      Array(ptr.bindMemory(to: Float.self).prefix(totalFloats))
    }

    var results: [[Double]] = []
    results.reserveCapacity(batchCount)
    for b in 0..<batchCount {
      let start = b * embeddingDimension
      let slice = rawFloats[start..<(start + embeddingDimension)]
      results.append(try normalizeAndValidate(slice))
    }
    return results
  }

  private static func normalizeAndValidate(_ slice: ArraySlice<Float>) throws -> [Double] {
    var normSq = 0.0
    var vec = [Double]()
    vec.reserveCapacity(embeddingDimension)

    for v in slice {
      let d = Double(v)
      guard d.isFinite else {
        throw KlasioPerceptionError.invalidEmbedding("Non-finite value produced in EdgeFace embedding")
      }
      normSq += d * d
      vec.append(d)
    }

    let norm = sqrt(normSq)
    guard norm > 1e-6 else {
      throw KlasioPerceptionError.invalidEmbedding("Degenerate zero-norm EdgeFace embedding (\(norm))")
    }

    for i in 0..<vec.count {
      vec[i] /= norm
    }
    return vec
  }

  private static func cosineSimilarity(_ a: [Double], _ b: [Double]) -> Double {
    guard a.count == b.count else { return 0.0 }
    var dot = 0.0
    for i in 0..<a.count {
      dot += a[i] * b[i]
    }
    return dot
  }
}
