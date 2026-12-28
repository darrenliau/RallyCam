import AVFoundation
import QuartzCore
import UIKit

/// The rally-only and highlight videos: the game with the time between rallies cut out, or only some rallies, with an optional small
/// "RallyCam" mark. Where each rally is comes from the TypeScript rally cut (src/export/rallyCut.ts), run in the dashboard runtime:
/// it uses the serve times, the named shots and, read here, the racket hits in the sound. Each piece is cut from the video with its
/// sound in one go (AVMutableComposition), so they stay in step.
final class RallyVideoExporter {
  struct Result {
    let url: URL
    let clips: Int
    let seconds: Double
    /// Rallies left out because their end time is missing.
    let skipped: [Int]
    /// The sound was read, so starts could be found from racket hits.
    let heardSound: Bool
  }

  private let lock = NSLock()
  private var cancelFlag = false
  private var session: AVAssetExportSession?

  func cancel() {
    lock.lock()
    cancelFlag = true
    let s = session
    lock.unlock()
    s?.cancelExport()
  }

  private var isCancelled: Bool { lock.lock(); defer { lock.unlock() }; return cancelFlag }

  /// `optionsJson`: { mode: "rallies" | "highlights", longest, picked } (see RallyDash.rallyCut). `mark`: draw the RallyCam mark.
  func run(
    videoURL: URL, gameURL: URL, outURL: URL, optionsJson: String, mark: Bool,
    progress: @escaping (Double) -> Void,
    completion: @escaping (Swift.Result<Result, Error>) -> Void
  ) {
    DispatchQueue.global(qos: .userInitiated).async {
      do {
        completion(.success(try self.export(videoURL: videoURL, gameURL: gameURL, outURL: outURL, optionsJson: optionsJson, mark: mark, progress: progress)))
      } catch {
        try? FileManager.default.removeItem(at: outURL)
        completion(.failure(error))
      }
    }
  }

  private static func ms(_ v: Double) -> CMTime { CMTime(seconds: v / 1000, preferredTimescale: 600) }

  private func export(videoURL: URL, gameURL: URL, outURL: URL, optionsJson: String, mark: Bool, progress: @escaping (Double) -> Void) throws -> Result {
    let asset = AVURLAsset(url: videoURL)
    guard let videoTrack = asset.tracks(withMediaType: .video).first else { throw ExportError.noVideoTrack }
    let trackStart = videoTrack.timeRange.start
    let durationMs = CMTimeGetSeconds(asset.duration) * 1000
    progress(0)

    // 1. where the rallies are
    let runtime = try DashboardExporter.Runtime()
    let gameJson = try String(contentsOf: gameURL, encoding: .utf8)
    let sound = (try? DashboardExporter.readSound(asset: asset, startingAt: trackStart, sampleRate: 16000)) ?? []
    if isCancelled { throw ExportError.cancelled }
    var options = ((try? JSONSerialization.jsonObject(with: Data(optionsJson.utf8))) as? [String: Any]) ?? [:]
    options["durationMs"] = durationMs
    let optionsText = String(data: try JSONSerialization.data(withJSONObject: options), encoding: .utf8) ?? "{}"
    let cutText = try runtime.call("rallyCut", [gameJson, runtime.float32Array(sound), 16000.0, optionsText]).toString() ?? "{}"
    guard let cut = (try? JSONSerialization.jsonObject(with: Data(cutText.utf8))) as? [String: Any] else {
      throw ExportError.writer("the rally cut gave nothing")
    }
    let clips = ((cut["clips"] as? [[String: Any]]) ?? []).compactMap { c -> (Double, Double)? in
      guard let s = (c["start"] as? NSNumber)?.doubleValue, let e = (c["end"] as? NSNumber)?.doubleValue, e > s else { return nil }
      return (max(0, s), min(e, durationMs))
    }.filter { $0.1 > $0.0 }
    let skipped = ((cut["skipped"] as? [NSNumber]) ?? []).map { $0.intValue }
    guard !clips.isEmpty else { throw ExportError.writer("no rallies have times to cut by") }
    progress(0.05)

    // 2. the pieces, video and sound together
    let composition = AVMutableComposition()
    var cursor = CMTime.zero
    for (s, e) in clips {
      let range = CMTimeRange(start: CMTimeAdd(trackStart, Self.ms(s)), end: CMTimeAdd(trackStart, Self.ms(e)))
      try composition.insertTimeRange(range, of: asset, at: cursor)
      cursor = CMTimeAdd(cursor, range.duration)
    }
    if let track = composition.tracks(withMediaType: .video).first { track.preferredTransform = videoTrack.preferredTransform }

    // 3. writing, with the mark when asked
    try? FileManager.default.removeItem(at: outURL)
    guard let session = AVAssetExportSession(asset: composition, presetName: AVAssetExportPresetHighestQuality) else {
      throw ExportError.writer("cannot export this video")
    }
    session.outputURL = outURL
    session.outputFileType = .mp4
    session.shouldOptimizeForNetworkUse = true
    if mark { session.videoComposition = Self.withMark(composition) }
    lock.lock()
    self.session = session
    let cancelledAlready = cancelFlag
    lock.unlock()
    if cancelledAlready { throw ExportError.cancelled }

    let done = DispatchSemaphore(value: 0)
    session.exportAsynchronously { done.signal() }
    while done.wait(timeout: .now() + 0.25) == .timedOut {
      progress(0.05 + 0.95 * Double(session.progress))
    }
    switch session.status {
    case .completed:
      progress(1)
      return Result(url: outURL, clips: clips.count, seconds: CMTimeGetSeconds(cursor), skipped: skipped, heardSound: (cut["heardSound"] as? Bool) ?? false)
    case .cancelled:
      throw ExportError.cancelled
    default:
      throw ExportError.writer(session.error?.localizedDescription ?? "the export stopped")
    }
  }

  /// The video as it is, with a small "RallyCam" in the bottom right corner (Core Animation, drawn on every frame by the export).
  static func withMark(_ composition: AVComposition) -> AVMutableVideoComposition {
    let video = AVMutableVideoComposition(propertiesOf: composition)
    let size = video.renderSize
    let parent = CALayer()
    parent.frame = CGRect(origin: .zero, size: size)
    let picture = CALayer()
    picture.frame = parent.frame
    parent.addSublayer(picture)

    let fontSize = max(14, min(size.width, size.height) * 0.04)
    let text = CATextLayer()
    text.string = "RallyCam"
    text.font = "Helvetica-Bold" as CFString
    text.fontSize = fontSize
    text.foregroundColor = UIColor.white.withAlphaComponent(0.85).cgColor
    text.alignmentMode = .right
    text.contentsScale = 2
    text.shadowColor = UIColor.black.cgColor
    text.shadowOpacity = 0.6
    text.shadowRadius = 2
    text.shadowOffset = CGSize(width: 0, height: -1)
    let w = fontSize * 6, h = fontSize * 1.3, margin = fontSize * 0.7
    // here (0, 0) is the bottom left of the picture
    text.frame = CGRect(x: size.width - w - margin, y: margin, width: w, height: h)
    parent.addSublayer(text)

    video.animationTool = AVVideoCompositionCoreAnimationTool(postProcessingAsVideoLayer: picture, in: parent)
    return video
  }
}
