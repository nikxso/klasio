import ARKit
import AVFoundation
import CoreVideo
import Foundation

public enum TrueDepthCapabilityService {
  public static func probeCapabilities() -> [String: Any] {
    let discovery = AVCaptureDevice.DiscoverySession(
      deviceTypes: [.builtInTrueDepthCamera],
      mediaType: .video,
      position: .front
    )

    let trueDepthDevice = discovery.devices.first
    let arKitSupported = ARFaceTrackingConfiguration.isSupported
    let authStatus = AVCaptureDevice.authorizationStatus(for: .video)

    var depthFormatsCount = 0
    if let device = trueDepthDevice {
      depthFormatsCount = supportedDepthFormatCount(for: device)
    }

    let hardwareSupported = trueDepthDevice != nil && depthFormatsCount > 0
    let depthOutputSupported = trueDepthDevice != nil && !trueDepthDevice!.activeFormat.supportedDepthDataFormats.isEmpty

    var fallbackReason: String? = nil
    if trueDepthDevice == nil {
      #if targetEnvironment(simulator)
      fallbackReason = "iOS Simulator does not expose TrueDepth camera hardware; using RGB perception pipeline"
      #else
      fallbackReason = "Front camera on this iPhone/iPad lacks builtInTrueDepthCamera; using RGB perception pipeline"
      #endif
    } else if depthFormatsCount == 0 {
      fallbackReason = "TrueDepth camera found without compatible Float32/Float16 depth formats; using RGB perception pipeline"
    } else if authStatus == .denied || authStatus == .restricted {
      fallbackReason = "Camera permission is denied or restricted"
    }

    var result: [String: Any] = [
      "supported": hardwareSupported,
      "availableForFrontCamera": hardwareSupported && (authStatus == .authorized || authStatus == .notDetermined),
      "active": false,
      "arKitFaceTrackingSupported": arKitSupported,
      "depthDataOutputSupported": depthOutputSupported,
      "depthDataFormatsCount": depthFormatsCount,
    ]
    if let fallbackReason {
      result["rgbFallbackReason"] = fallbackReason
    }
    return result
  }

  public static func selectTrueDepthDeviceAndFormat() -> (device: AVCaptureDevice, videoFormat: AVCaptureDevice.Format, depthFormat: AVCaptureDevice.Format)? {
    let discovery = AVCaptureDevice.DiscoverySession(
      deviceTypes: [.builtInTrueDepthCamera],
      mediaType: .video,
      position: .front
    )
    guard let device = discovery.devices.first else {
      return nil
    }

    // Prefer 1280x720 or 640x480 BGRA format supporting Float32 depth output
    let candidateFormats = device.formats.filter { fmt in
      !fmt.supportedDepthDataFormats.isEmpty
    }

    var bestMatch: (AVCaptureDevice.Format, AVCaptureDevice.Format, Int)? = nil
    for videoFmt in candidateFormats {
      let dims = CMVideoFormatDescriptionGetDimensions(videoFmt.formatDescription)
      let depthFmts = videoFmt.supportedDepthDataFormats.filter { dFmt in
        let subType = CMFormatDescriptionGetMediaSubType(dFmt.formatDescription)
        return subType == kCVPixelFormatType_DepthFloat32 || subType == kCVPixelFormatType_DepthFloat16
      }
      guard let pickedDepth = depthFmts.first(where: {
        CMFormatDescriptionGetMediaSubType($0.formatDescription) == kCVPixelFormatType_DepthFloat32
      }) ?? depthFmts.first else {
        continue
      }

      let pixelArea = Int(dims.width) * Int(dims.height)
      let depthDims = CMVideoFormatDescriptionGetDimensions(pickedDepth.formatDescription)
      let videoAspect = dims.height > 0 ? Double(dims.width) / Double(dims.height) : 4.0 / 3.0
      let depthAspect = depthDims.height > 0 ? Double(depthDims.width) / Double(depthDims.height) : videoAspect
      let aspectPenalty = abs(videoAspect - depthAspect) > 0.05 ? 2_000 : 0
      let score = abs(Int(dims.width) - 720) + aspectPenalty + (pixelArea > 1920 * 1080 ? 10_000 : 0)
      if bestMatch == nil || score < bestMatch!.2 {
        bestMatch = (videoFmt, pickedDepth, score)
      }
    }

    if let match = bestMatch {
      return (device, match.0, match.1)
    }

    if let activeDepth = device.activeFormat.supportedDepthDataFormats.first {
      return (device, device.activeFormat, activeDepth)
    }

    return nil
  }

  private static func supportedDepthFormatCount(for device: AVCaptureDevice) -> Int {
    var count = 0
    for fmt in device.formats {
      for dFmt in fmt.supportedDepthDataFormats {
        let subType = CMFormatDescriptionGetMediaSubType(dFmt.formatDescription)
        if subType == kCVPixelFormatType_DepthFloat32 ||
          subType == kCVPixelFormatType_DepthFloat16 ||
          subType == kCVPixelFormatType_DisparityFloat32 ||
          subType == kCVPixelFormatType_DisparityFloat16 {
          count += 1
        }
      }
    }
    return count
  }
}
