import Foundation
import UIKit

public enum KlasioPlatformServices {
  /// Writes report file (CSV/TXT) to Documents/KlasioExports and presents the iOS share sheet
  /// cleanly across both iPhone and iPad.
  public static func saveAndShareReportFile(
    fileName: String,
    content: String,
    mimeType: String
  ) async throws -> String {
    let safeFileName = sanitizeFileName(fileName)
    let fileManager = FileManager.default
    guard let docsDir = fileManager.urls(for: .documentDirectory, in: .userDomainMask).first else {
      throw KlasioPerceptionError.exportFailed("Unable to resolve iOS Documents directory")
    }

    let exportDir = docsDir.appendingPathComponent("KlasioExports", isDirectory: true)
    try fileManager.createDirectory(at: exportDir, withIntermediateDirectories: true)

    let targetURL = exportDir.appendingPathComponent(safeFileName)
    guard let data = content.data(using: .utf8) else {
      throw KlasioPerceptionError.exportFailed("Report content could not be UTF-8 encoded")
    }
    try data.write(to: targetURL, options: [.atomic])

    await MainActor.run {
      presentShareSheet(for: targetURL, mimeType: mimeType)
    }

    return targetURL.absoluteString
  }

  public static func loadUIImage(from uriString: String) throws -> UIImage {
    let cleanPath: String
    if let url = URL(string: uriString), url.isFileURL {
      cleanPath = url.path
    } else if uriString.hasPrefix("file://") {
      cleanPath = String(uriString.dropFirst("file://".count))
    } else {
      cleanPath = uriString
    }

    guard FileManager.default.fileExists(atPath: cleanPath),
          let image = UIImage(contentsOfFile: cleanPath) else {
      throw KlasioPerceptionError.invalidFrame("Image file not found or unreadable at \(uriString)")
    }
    return image
  }

  private static func sanitizeFileName(_ raw: String) -> String {
    let trimmed = (raw as NSString).lastPathComponent
    let cleaned = trimmed.replacingOccurrences(of: "[^A-Za-z0-9._-]", with: "_", options: .regularExpression)
    return cleaned.isEmpty ? "klasio_report.csv" : cleaned
  }

  @MainActor
  private static func presentShareSheet(for fileURL: URL, mimeType: String) {
    guard let topVC = findTopViewController() else {
      return
    }
    let activityVC = UIActivityViewController(activityItems: [fileURL], applicationActivities: nil)
    if let popover = activityVC.popoverPresentationController {
      popover.sourceView = topVC.view
      popover.sourceRect = CGRect(
        x: topVC.view.bounds.midX,
        y: topVC.view.bounds.midY,
        width: 1,
        height: 1
      )
      popover.permittedArrowDirections = []
    }
    topVC.present(activityVC, animated: true)
  }

  @MainActor
  private static func findTopViewController() -> UIViewController? {
    let scenes = UIApplication.shared.connectedScenes
      .compactMap { $0 as? UIWindowScene }
      .filter { $0.activationState == .foregroundActive || $0.activationState == .foregroundInactive }

    let root = scenes
      .flatMap { $0.windows }
      .first(where: { $0.isKeyWindow })?.rootViewController
      ?? scenes.flatMap { $0.windows }.first?.rootViewController

    var current = root
    while let presented = current?.presentedViewController {
      current = presented
    }
    return current
  }
}
