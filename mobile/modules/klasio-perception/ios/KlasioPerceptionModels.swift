import Accelerate
import CoreImage
import CryptoKit
import Foundation
import UIKit
import onnxruntime_objc

public struct CanonicalModelSpec {
  public let resourceName: String
  public let fileExtension: String
  public let modelName: String
  public let modelVersion: String
  public let expectedByteSize: Int
  public let expectedSha256: String

  public var fileName: String {
    "\(resourceName).\(fileExtension)"
  }
}

public struct VerifiedModelInfo {
  public let spec: CanonicalModelSpec
  public let url: URL
  public let actualByteSize: Int
  public let actualSha256: String
  public let verified: Bool

  public func toDictionary(executionProvider: String) -> [String: Any] {
    return [
      "modelName": spec.modelName,
      "modelVersion": spec.modelVersion,
      "sha256": actualSha256,
      "fileSizeBytes": actualByteSize,
      "executionProvider": executionProvider,
      "verified": verified,
    ]
  }
}

public final class KlasioPerceptionRuntime {
  public static let shared = KlasioPerceptionRuntime()

  public static let yunetSpec = CanonicalModelSpec(
    resourceName: "yunet_2023mar",
    fileExtension: "onnx",
    modelName: "YuNet",
    modelVersion: "2023mar",
    expectedByteSize: 232_589,
    expectedSha256: "8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4"
  )

  public static let edgeFaceSpec = CanonicalModelSpec(
    resourceName: "edgeface_xs",
    fileExtension: "onnx",
    modelName: "EdgeFace-XS",
    modelVersion: "gamma_0.6",
    expectedByteSize: 7_277_264,
    expectedSha256: "9206e2eb13a2761d7b5b76e13016d4b9acd3fa3535a9a09939f3adacd139a5ff"
  )

  private let lock = NSRecursiveLock()
  private var ortEnv: ORTEnv?
  private var yunetSession: ORTSession?
  private var edgeFaceSession: ORTSession?
  private var yunetModelInfo: VerifiedModelInfo?
  private var edgeFaceModelInfo: VerifiedModelInfo?
  private var lastInitError: String?

  public let ciContext: CIContext = CIContext(options: [.useSoftwareRenderer: false])
  public let yunetQueue = DispatchQueue(label: "com.klasio.app.perception.yunet", qos: .userInteractive)
  public let edgeFaceQueue = DispatchQueue(label: "com.klasio.app.perception.edgeface", qos: .userInitiated)

  private init() {}

  public var isInitialized: Bool {
    lock.lock()
    defer { lock.unlock() }
    return yunetSession != nil && edgeFaceSession != nil
  }

  public func ensureInitialized() throws -> (yunet: ORTSession, edgeFace: ORTSession) {
    lock.lock()
    defer { lock.unlock() }

    if let yunet = yunetSession, let edge = edgeFaceSession {
      return (yunet, edge)
    }

    do {
      let yInfo = try locateAndVerifyModel(Self.yunetSpec)
      let eInfo = try locateAndVerifyModel(Self.edgeFaceSpec)
      yunetModelInfo = yInfo
      edgeFaceModelInfo = eInfo

      let env = try ortEnv ?? ORTEnv(loggingLevel: .warning)
      ortEnv = env

      let sessionOptions = try ORTSessionOptions()
      try sessionOptions.setIntraOpNumThreads(4)
      try sessionOptions.setGraphOptimizationLevel(.all)

      let ySession = try ORTSession(
        env: env,
        modelPath: yInfo.url.path,
        sessionOptions: sessionOptions
      )
      let eSession = try ORTSession(
        env: env,
        modelPath: eInfo.url.path,
        sessionOptions: sessionOptions
      )

      yunetSession = ySession
      edgeFaceSession = eSession
      lastInitError = nil
      return (ySession, eSession)
    } catch let error as KlasioPerceptionError {
      lastInitError = error.localizedDescription
      throw error
    } catch {
      let wrapped = KlasioPerceptionError.modelInitFailed(error.localizedDescription)
      lastInitError = wrapped.localizedDescription
      throw wrapped
    }
  }

  public func inspectModelsWithoutSessionCreation() -> (
    yunet: Result<VerifiedModelInfo, Error>,
    edgeFace: Result<VerifiedModelInfo, Error>
  ) {
    return (
      Result { try locateAndVerifyModel(Self.yunetSpec) },
      Result { try locateAndVerifyModel(Self.edgeFaceSpec) }
    )
  }

  public func capabilitiesDictionary() -> [String: Any] {
    lock.lock()
    defer { lock.unlock() }

    let inspected = inspectModelsWithoutSessionCreation()
    let trueDepthCaps = TrueDepthCapabilityService.probeCapabilities()

    var modelsDict: [String: Any] = [:]
    var failureReason = lastInitError

    switch inspected.yunet {
    case .success(let info):
      yunetModelInfo = info
      modelsDict["detector"] = info.toDictionary(executionProvider: "CPUExecutionProvider")
    case .failure(let err):
      if failureReason == nil {
        failureReason = err.localizedDescription
      }
    }

    switch inspected.edgeFace {
    case .success(let info):
      edgeFaceModelInfo = info
      modelsDict["recognizer"] = info.toDictionary(executionProvider: "CPUExecutionProvider")
    case .failure(let err):
      if failureReason == nil {
        failureReason = err.localizedDescription
      }
    }

    let bothModelsVerified = (try? inspected.yunet.get())?.verified == true &&
      (try? inspected.edgeFace.get())?.verified == true

    let frameProcessorCompiled =
      NSClassFromString("FrameProcessorPlugin") != nil &&
      NSClassFromString("KlasioPerceptionFrameProcessorPlugin") != nil

    var dict: [String: Any] = [
      "platform": "ios",
      "backend": "klasio_perception_frame_processor",
      "moduleAvailable": true,
      "ready": bothModelsVerified && frameProcessorCompiled && (lastInitError == nil || isInitialized),
      "initialized": isInitialized,
      "frameProcessorAvailable": frameProcessorCompiled,
      "executionProviders": ["CPUExecutionProvider"],
      "supportsBatchEmbedding": true,
      "supportsFrameHandleCache": true,
      "supportsFileReportExport": true,
      "trueDepth": trueDepthCaps,
      "models": modelsDict,
    ]
    if let failureReason {
      dict["reason"] = failureReason
    }
    return dict
  }

  public func dispose() {
    lock.lock()
    defer { lock.unlock() }
    yunetSession = nil
    edgeFaceSession = nil
    ortEnv = nil
    lastInitError = nil
    KlasioFrameStore.shared.clear()
  }

  private func locateAndVerifyModel(_ spec: CanonicalModelSpec) throws -> VerifiedModelInfo {
    let candidateBundles: [Bundle] = [
      Bundle.main,
      Bundle(for: KlasioPerceptionRuntime.self),
    ]

    var resolvedURL: URL?
    for bundle in candidateBundles {
      if let direct = bundle.url(forResource: spec.resourceName, withExtension: spec.fileExtension) {
        resolvedURL = direct
        break
      }
      if let inModels = bundle.url(
        forResource: spec.resourceName,
        withExtension: spec.fileExtension,
        subdirectory: "Models"
      ) {
        resolvedURL = inModels
        break
      }
    }

    guard let url = resolvedURL else {
      throw KlasioPerceptionError.modelMissing(fileName: spec.fileName)
    }

    let data: Data
    do {
      data = try Data(contentsOf: url, options: [.mappedIfSafe])
    } catch {
      throw KlasioPerceptionError.modelInitFailed("Unable to read \(spec.fileName): \(error.localizedDescription)")
    }

    let digest = SHA256.hash(data: data)
    let hexSha = digest.map { String(format: "%02x", $0) }.joined()
    guard data.count == spec.expectedByteSize, hexSha == spec.expectedSha256 else {
      throw KlasioPerceptionError.modelChecksumMismatch(
        fileName: spec.fileName,
        expected: "\(spec.expectedSha256) (\(spec.expectedByteSize) bytes)",
        actual: "\(hexSha) (\(data.count) bytes)"
      )
    }

    return VerifiedModelInfo(
      spec: spec,
      url: url,
      actualByteSize: data.count,
      actualSha256: hexSha,
      verified: true
    )
  }
}

public struct UprightRGBABuffer {
  public let width: Int
  public let height: Int
  public let bytes: [UInt8]
  public let orientationDegrees: Int
  public let isMirrored: Bool
}

public enum KlasioImageConverter {
  /// Maps VisionCamera / UIImage.Orientation + mirroring into EXIF orientation values so CIImage
  /// produces an upright viewer-space pixel buffer matching Portrait-oriented screen coordinates.
  public static func renderUprightRGBA(
    from pixelBuffer: CVPixelBuffer,
    uiOrientation: UIImage.Orientation,
    isMirrored: Bool,
    ciContext: CIContext
  ) throws -> UprightRGBABuffer {
    var ciImage = CIImage(cvPixelBuffer: pixelBuffer)
    let exifOrientation = exifOrientationForUIImageOrientation(uiOrientation)
    let oriented = ciImage.oriented(forExifOrientation: exifOrientation)
    ciImage = oriented

    if isMirrored {
      let w = ciImage.extent.width
      let mirrorTransform = CGAffineTransform(translationX: w, y: 0).scaledBy(x: -1, y: 1)
      ciImage = ciImage.transformed(by: mirrorTransform)
    }

    let translatedOrigin = CGAffineTransform(
      translationX: -ciImage.extent.origin.x,
      y: -ciImage.extent.origin.y
    )
    ciImage = ciImage.transformed(by: translatedOrigin)

    let width = Int(ciImage.extent.width.rounded())
    let height = Int(ciImage.extent.height.rounded())
    guard width > 0, height > 0 else {
      throw KlasioPerceptionError.invalidFrame("Oriented frame extent is empty (\(width)x\(height))")
    }

    guard let cgImage = ciContext.createCGImage(ciImage, from: CGRect(x: 0, y: 0, width: width, height: height)) else {
      throw KlasioPerceptionError.invalidFrame("Failed to materialize CGImage from CIImage")
    }

    let bytes = try extractRGBA8(from: cgImage)
    return UprightRGBABuffer(
      width: width,
      height: height,
      bytes: bytes,
      orientationDegrees: degreesForUIImageOrientation(uiOrientation),
      isMirrored: isMirrored
    )
  }

  public static func renderUprightRGBA(from uiImage: UIImage) throws -> UprightRGBABuffer {
    guard let rawCG = uiImage.cgImage else {
      if let ci = uiImage.ciImage {
        let context = KlasioPerceptionRuntime.shared.ciContext
        guard let cg = context.createCGImage(ci, from: ci.extent) else {
          throw KlasioPerceptionError.invalidFrame("Image has no renderable CGImage backing")
        }
        return UprightRGBABuffer(
          width: cg.width,
          height: cg.height,
          bytes: try extractRGBA8(from: cg),
          orientationDegrees: 0,
          isMirrored: false
        )
      }
      throw KlasioPerceptionError.invalidFrame("UIImage has no CGImage or CIImage")
    }

    let ciImage = CIImage(cgImage: rawCG)
      .oriented(forExifOrientation: exifOrientationForUIImageOrientation(uiImage.imageOrientation))
    let extent = CGRect(x: 0, y: 0, width: ciImage.extent.width, height: ciImage.extent.height)
    let normalized = ciImage.transformed(
      by: CGAffineTransform(translationX: -ciImage.extent.origin.x, y: -ciImage.extent.origin.y)
    )
    let w = Int(extent.width.rounded())
    let h = Int(extent.height.rounded())
    guard w > 0, h > 0,
          let uprightCG = KlasioPerceptionRuntime.shared.ciContext.createCGImage(
            normalized,
            from: CGRect(x: 0, y: 0, width: w, height: h)
          ) else {
      throw KlasioPerceptionError.invalidFrame("Failed normalizing UIImage orientation")
    }

    return UprightRGBABuffer(
      width: w,
      height: h,
      bytes: try extractRGBA8(from: uprightCG),
      orientationDegrees: degreesForUIImageOrientation(uiImage.imageOrientation),
      isMirrored: false
    )
  }

  public static func extractRGBA8(from cgImage: CGImage) throws -> [UInt8] {
    let width = cgImage.width
    let height = cgImage.height
    guard width > 0, height > 0 else {
      throw KlasioPerceptionError.invalidFrame("Empty CGImage dimensions \(width)x\(height)")
    }

    let colorSpace = CGColorSpaceCreateDeviceRGB()
    var format = vImage_CGImageFormat(
      bitsPerComponent: 8,
      bitsPerPixel: 32,
      colorSpace: Unmanaged.passUnretained(colorSpace),
      bitmapInfo: CGBitmapInfo(
        rawValue: CGImageAlphaInfo.noneSkipLast.rawValue | CGBitmapInfo.byteOrder32Big.rawValue
      ),
      version: 0,
      decode: nil,
      renderingIntent: .defaultIntent
    )

    var vBuffer = vImage_Buffer()
    let err = vImageBuffer_InitWithCGImage(
      &vBuffer,
      &format,
      nil,
      cgImage,
      vImage_Flags(kvImageNoFlags)
    )
    guard err == kvImageNoError, let srcData = vBuffer.data else {
      throw KlasioPerceptionError.invalidFrame("vImageBuffer_InitWithCGImage failed (code \(err))")
    }
    defer {
      free(vBuffer.data)
    }

    let outRowBytes = width * 4
    var output = [UInt8](repeating: 0, count: height * outRowBytes)
    let srcPtr = srcData.assumingMemoryBound(to: UInt8.self)
    let srcRowBytes = vBuffer.rowBytes

    output.withUnsafeMutableBytes { dstRaw in
      guard let dstBase = dstRaw.baseAddress?.assumingMemoryBound(to: UInt8.self) else { return }
      for row in 0..<height {
        let srcRow = srcPtr.advanced(by: row * srcRowBytes)
        let dstRow = dstBase.advanced(by: row * outRowBytes)
        dstRow.initialize(from: srcRow, count: outRowBytes)
      }
    }

    return output
  }

  public static func jpegBase64(from buffer: UprightRGBABuffer, maxSize: Int = 640, quality: CGFloat = 0.85) throws -> (base64: String, width: Int, height: Int, sizeBytes: Int) {
    let colorSpace = CGColorSpaceCreateDeviceRGB()
    let bitmapInfo = CGBitmapInfo.byteOrder32Big.rawValue | CGImageAlphaInfo.noneSkipLast.rawValue
    let data = Data(buffer.bytes) as CFData
    guard let provider = CGDataProvider(data: data),
          let cgImage = CGImage(
            width: buffer.width,
            height: buffer.height,
            bitsPerComponent: 8,
            bitsPerPixel: 32,
            bytesPerRow: buffer.width * 4,
            space: colorSpace,
            bitmapInfo: CGBitmapInfo(rawValue: bitmapInfo),
            provider: provider,
            decode: nil,
            shouldInterpolate: true,
            intent: .defaultIntent
          ) else {
      throw KlasioPerceptionError.invalidFrame("Unable to reconstruct CGImage for JPEG capture")
    }

    let scale = min(1.0, Double(maxSize) / Double(max(buffer.width, buffer.height)))
    let outW = max(1, Int((Double(buffer.width) * scale).rounded()))
    let outH = max(1, Int((Double(buffer.height) * scale).rounded()))

    let uiImage = UIImage(cgImage: cgImage)
    let rendererFormat = UIGraphicsImageRendererFormat.default()
    rendererFormat.scale = 1.0
    rendererFormat.opaque = true
    let renderer = UIGraphicsImageRenderer(size: CGSize(width: outW, height: outH), format: rendererFormat)
    let resized = renderer.image { _ in
      uiImage.draw(in: CGRect(x: 0, y: 0, width: outW, height: outH))
    }

    guard let jpegData = resized.jpegData(compressionQuality: quality) else {
      throw KlasioPerceptionError.exportFailed("JPEG compression returned nil")
    }

    return (
      base64: jpegData.base64EncodedString(),
      width: outW,
      height: outH,
      sizeBytes: jpegData.count
    )
  }

  private static func exifOrientationForUIImageOrientation(_ orientation: UIImage.Orientation) -> Int32 {
    switch orientation {
    case .up: return 1
    case .upMirrored: return 2
    case .down: return 3
    case .downMirrored: return 4
    case .leftMirrored: return 5
    case .right: return 6
    case .rightMirrored: return 7
    case .left: return 8
    @unknown default: return 1
    }
  }

  private static func degreesForUIImageOrientation(_ orientation: UIImage.Orientation) -> Int {
    switch orientation {
    case .right, .rightMirrored: return 90
    case .down, .downMirrored: return 180
    case .left, .leftMirrored: return 270
    default: return 0
    }
  }
}
