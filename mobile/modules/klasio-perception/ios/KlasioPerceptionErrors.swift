import Foundation

public enum KlasioPerceptionError: LocalizedError {
  case modelMissing(fileName: String)
  case modelChecksumMismatch(fileName: String, expected: String, actual: String)
  case modelInitFailed(String)
  case sessionNotInitialized
  case invalidFrame(String)
  case invalidLandmarks(String)
  case inferenceFailed(String)
  case invalidEmbedding(String)
  case cameraUnavailable(String)
  case trueDepthUnavailable(String)
  case exportFailed(String)

  public var code: String {
    switch self {
    case .modelMissing:
      return "MODEL_MISSING"
    case .modelChecksumMismatch:
      return "MODEL_CHECKSUM_MISMATCH"
    case .modelInitFailed:
      return "MODEL_INIT_FAILED"
    case .sessionNotInitialized:
      return "SESSION_NOT_INITIALIZED"
    case .invalidFrame:
      return "INVALID_FRAME"
    case .invalidLandmarks:
      return "INVALID_LANDMARKS"
    case .inferenceFailed:
      return "INFERENCE_FAILED"
    case .invalidEmbedding:
      return "INVALID_EMBEDDING"
    case .cameraUnavailable:
      return "CAMERA_UNAVAILABLE"
    case .trueDepthUnavailable:
      return "TRUEDEPTH_UNAVAILABLE"
    case .exportFailed:
      return "EXPORT_FAILED"
    }
  }

  public var errorDescription: String? {
    switch self {
    case .modelMissing(let fileName):
      return "\(code): Canonical ONNX model '\(fileName)' was not found in the iOS app bundle."
    case .modelChecksumMismatch(let fileName, let expected, let actual):
      return "\(code): Integrity check failed for '\(fileName)' (expected \(expected), got \(actual))."
    case .modelInitFailed(let reason):
      return "\(code): Failed to initialize ONNX Runtime session: \(reason)"
    case .sessionNotInitialized:
      return "\(code): KlasioPerception sessions are not initialized."
    case .invalidFrame(let reason):
      return "\(code): Invalid camera frame or image input: \(reason)"
    case .invalidLandmarks(let reason):
      return "\(code): Invalid facial landmarks: \(reason)"
    case .inferenceFailed(let reason):
      return "\(code): Native ONNX inference failed: \(reason)"
    case .invalidEmbedding(let reason):
      return "\(code): Invalid face embedding output: \(reason)"
    case .cameraUnavailable(let reason):
      return "\(code): \(reason)"
    case .trueDepthUnavailable(let reason):
      return "\(code): \(reason)"
    case .exportFailed(let reason):
      return "\(code): Report export failed: \(reason)"
    }
  }
}
