import Foundation

public struct CachedPerceptionFrame {
  public let frameHandleId: String
  public let timestampMs: Double
  public let rgba: UprightRGBABuffer
  public let byteSize: Int
}

public enum KlasioFrameLookupError: LocalizedError {
  case emptyStore
  case unknownOrEvictedHandle(String)
  case expiredHandle(String, ageMs: Double, maxAgeMs: Double)

  public var errorDescription: String? {
    switch self {
    case .emptyStore:
      return "No active camera frame is available in KlasioFrameStore."
    case .unknownOrEvictedHandle(let id):
      return "Frame handle '\(id)' is unknown, evicted, or cleared after session interruption."
    case .expiredHandle(let id, let ageMs, let maxAgeMs):
      return "Frame handle '\(id)' expired (age \(Int(ageMs.rounded())) ms > \(Int(maxAgeMs.rounded())) ms limit)."
    }
  }
}

/// Thread-safe bounded cache of upright oriented RGBA frame snapshots.
/// Retains compact CPU RGBA buffers rather than live CVPixelBuffers so AVFoundation's
/// camera buffer pool never stalls. Enforces both entry-count and byte-budget limits,
/// timestamp freshness validation, and exact handle lookup without stale fallback.
public final class KlasioFrameStore {
  public static let shared = KlasioFrameStore()

  public static let defaultMaxRetainedFrames = 3
  public static let defaultMaxRetainedBytes = 24 * 1024 * 1024 // 24 MB hard cap
  public static let defaultEmbeddingMaxAgeMs = 2500.0
  public static let defaultCaptureMaxAgeMs = 5000.0

  private let lock = NSLock()
  private var framesByHandle: [String: CachedPerceptionFrame] = [:]
  private var handleOrder: [String] = []
  private var latestHandleId: String?
  private var totalRetainedBytes: Int = 0
  private var monotonicCounter: UInt64 = 0

  private init() {}

  public func nextFrameHandleId() -> String {
    lock.lock()
    defer { lock.unlock() }
    monotonicCounter += 1
    return "ios_frame_\(monotonicCounter)"
  }

  public func storeFrame(handleId: String, timestampMs: Double, rgba: UprightRGBABuffer) {
    let byteSize = rgba.bytes.count
    lock.lock()
    defer { lock.unlock() }

    if let existing = framesByHandle.removeValue(forKey: handleId) {
      totalRetainedBytes = max(0, totalRetainedBytes - existing.byteSize)
      handleOrder.removeAll { $0 == handleId }
    }

    // Refuse caching individual buffers that alone exceed the total memory cap
    guard byteSize <= Self.defaultMaxRetainedBytes else {
      return
    }

    let entry = CachedPerceptionFrame(
      frameHandleId: handleId,
      timestampMs: timestampMs,
      rgba: rgba,
      byteSize: byteSize
    )
    framesByHandle[handleId] = entry
    handleOrder.append(handleId)
    latestHandleId = handleId
    totalRetainedBytes += byteSize

    while handleOrder.count > Self.defaultMaxRetainedFrames ||
      (totalRetainedBytes > Self.defaultMaxRetainedBytes && handleOrder.count > 1) {
      let oldest = handleOrder.removeFirst()
      if let removed = framesByHandle.removeValue(forKey: oldest) {
        totalRetainedBytes = max(0, totalRetainedBytes - removed.byteSize)
      }
      if latestHandleId == oldest {
        latestHandleId = handleOrder.last
      }
    }
  }

  /// Resolves an explicit handle ID strictly (`handleId != nil` NEVER falls back to latest)
  /// or resolves the latest fresh frame when `handleId == nil`.
  public func requireFrame(
    forHandleId handleId: String?,
    maxAgeMs: Double = defaultEmbeddingMaxAgeMs,
    nowMs: Double = Date().timeIntervalSince1970 * 1000.0
  ) throws -> CachedPerceptionFrame {
    lock.lock()
    defer { lock.unlock() }

    if let id = handleId, !id.isEmpty {
      guard let match = framesByHandle[id] else {
        throw KlasioFrameLookupError.unknownOrEvictedHandle(id)
      }
      let ageMs = max(0.0, nowMs - match.timestampMs)
      if ageMs > maxAgeMs {
        framesByHandle.removeValue(forKey: id)
        handleOrder.removeAll { $0 == id }
        totalRetainedBytes = max(0, totalRetainedBytes - match.byteSize)
        if latestHandleId == id {
          latestHandleId = handleOrder.last
        }
        throw KlasioFrameLookupError.expiredHandle(id, ageMs: ageMs, maxAgeMs: maxAgeMs)
      }
      return match
    }

    guard let latestId = latestHandleId, let latest = framesByHandle[latestId] else {
      throw KlasioFrameLookupError.emptyStore
    }
    let ageMs = max(0.0, nowMs - latest.timestampMs)
    if ageMs > maxAgeMs {
      throw KlasioFrameLookupError.expiredHandle(latestId, ageMs: ageMs, maxAgeMs: maxAgeMs)
    }
    return latest
  }

  public func frame(forHandleId handleId: String?) -> CachedPerceptionFrame? {
    return try? requireFrame(forHandleId: handleId)
  }

  public func latestFrame(maxAgeMs: Double = defaultCaptureMaxAgeMs) -> CachedPerceptionFrame? {
    return try? requireFrame(forHandleId: nil, maxAgeMs: maxAgeMs)
  }

  public func metrics() -> (count: Int, totalRetainedBytes: Int) {
    lock.lock()
    defer { lock.unlock() }
    return (framesByHandle.count, totalRetainedBytes)
  }

  public func clear() {
    lock.lock()
    defer { lock.unlock() }
    framesByHandle.removeAll()
    handleOrder.removeAll()
    latestHandleId = nil
    totalRetainedBytes = 0
  }
}
