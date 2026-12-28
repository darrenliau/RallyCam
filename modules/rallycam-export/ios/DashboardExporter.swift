import AVFoundation
import CoreImage
import JavaScriptCore
import UIKit

/// Makes the "rally analysis" video on the phone (phase C): the recording in the video panel, with the 45 degree flight view, the
/// top view, the shot's numbers and the sound strip around it, 30 frames a second, the recording's own sound.
///
/// The dashboard itself is TypeScript (src/rallyExport), bundled into DashboardRuntime.js and run here in JavaScriptCore, so the
/// phone draws exactly what the offline renderer (tools/rally-render.ts) draws. This file does the media: it reads the sound for the
/// hit finder, asks the runtime for each frame's drawing list, puts the video frame in its panel and plays the list over it.
final class DashboardExporter {
  /// The dashboard is laid out 1280 x 588 points; the video is written this many times larger (1920 x 882).
  static let outputScale: CGFloat = 1.5
  static let outputFps: Double = 30

  struct Result {
    let url: URL
    /// What made the result poorer, from the runtime (no court, players not tracked, ...).
    let notes: [String]
  }

  private let lock = NSLock()
  private var cancelFlag = false
  func cancel() { lock.lock(); cancelFlag = true; lock.unlock() }
  private var isCancelled: Bool { lock.lock(); defer { lock.unlock() }; return cancelFlag }

  /// `soundURL`: where to take the sound from when the video has none (a clean copy recorded before it had sound; the main video
  /// started at the same moment, so its clock is the same).
  func run(
    videoURL: URL, soundURL: URL?, gameURL: URL, outURL: URL, from: Double, to: Double,
    progress: @escaping (Double) -> Void,
    completion: @escaping (Swift.Result<Result, Error>) -> Void
  ) {
    DispatchQueue.global(qos: .userInitiated).async {
      do {
        let r = try self.export(videoURL: videoURL, soundURL: soundURL, gameURL: gameURL, outURL: outURL, from: from, to: to, progress: progress)
        completion(.success(r))
      } catch {
        try? FileManager.default.removeItem(at: outURL)
        completion(.failure(error))
      }
    }
  }

  // MARK: - the JavaScript runtime

  /// The last JavaScript error, set by the context's exception handler.
  final class Problem { var message: String? }

  /// The dashboard runtime (DashboardRuntime.js) in JavaScriptCore. Also used by RallyVideoExporter for the rally cut.
  final class Runtime {
    let context: JSContext
    let dash: JSValue
    private let problem = Problem()

    init() throws {
      guard let context = JSContext() else { throw ExportError.writer("JavaScriptCore is not available") }
      self.context = context
      guard let url = Runtime.locate(), let source = try? String(contentsOf: url, encoding: .utf8) else {
        throw ExportError.writer("the dashboard runtime (DashboardRuntime.js) is missing from this build")
      }
      let problem = self.problem
      context.exceptionHandler = { _, exception in
        let message = exception?.toString() ?? "unknown error"
        let stack = exception?.objectForKeyedSubscript("stack")?.toString() ?? ""
        problem.message = "\(message) \(stack)"
      }
      context.evaluateScript(source, withSourceURL: url)
      guard let dash = context.objectForKeyedSubscript("RallyDash"), dash.isObject else {
        throw ExportError.writer("the dashboard runtime did not start: \(problem.message ?? "no RallyDash")")
      }
      self.dash = dash
    }

    private static func locate() -> URL? {
      var bundles: [Bundle] = [Bundle.main, Bundle(for: DashboardExporter.self)]
      for b in bundles {
        if let rb = b.url(forResource: "RallyCamDashboard", withExtension: "bundle"), let nested = Bundle(url: rb) { bundles.append(nested) }
      }
      for b in bundles {
        if let url = b.url(forResource: "DashboardRuntime", withExtension: "js") { return url }
      }
      return nil
    }

    /// Calls RallyDash.<name>(args) and throws the JavaScript error, if it raised one.
    func call(_ name: String, _ args: [Any]) throws -> JSValue {
      problem.message = nil
      guard let v = dash.invokeMethod(name, withArguments: args), problem.message == nil else {
        throw ExportError.writer("the dashboard failed in \(name): \(problem.message ?? "no result")")
      }
      return v
    }

    /// The sound as a JavaScript Float32Array that shares the samples' memory (freed by JavaScriptCore when it is collected).
    func float32Array(_ samples: [Float]) -> JSValue {
      let bytes = samples.count * MemoryLayout<Float>.size
      guard bytes > 0, let memory = malloc(bytes) else { return JSValue(nullIn: context) }
      samples.withUnsafeBytes { memory.copyMemory(from: $0.baseAddress!, byteCount: bytes) }
      var exception: JSValueRef?
      let ref = JSObjectMakeTypedArrayWithBytesNoCopy(
        context.jsGlobalContextRef, kJSTypedArrayTypeFloat32Array, memory, bytes,
        { pointer, _ in free(pointer) }, nil, &exception
      )
      guard let ref, exception == nil else { free(memory); return JSValue(nullIn: context) }
      return JSValue(jsValueRef: ref, in: context)
    }

    /// The numbers of the frame's drawing list, read where JavaScript keeps them (no copy).
    func withOps<T>(count: Int, _ body: (UnsafePointer<Double>) -> T) throws -> T {
      let ops = try call("ops", [])
      var exception: JSValueRef?
      let ctx = context.jsGlobalContextRef
      guard let object = JSValueToObject(ctx, ops.jsValueRef, &exception),
            JSValueGetTypedArrayType(ctx, ops.jsValueRef, &exception) == kJSTypedArrayTypeFloat64Array,
            let base = JSObjectGetTypedArrayBytesPtr(ctx, object, &exception) else {
        throw ExportError.writer("the dashboard's drawing list could not be read")
      }
      let offset = JSObjectGetTypedArrayByteOffset(ctx, object, &exception)
      let length = JSObjectGetTypedArrayLength(ctx, object, &exception)
      guard count <= length else { throw ExportError.writer("the dashboard's drawing list is shorter than it says") }
      let pointer = (base + offset).assumingMemoryBound(to: Double.self)
      return body(UnsafePointer(pointer))
    }
  }

  // MARK: - export

  private func export(videoURL: URL, soundURL: URL?, gameURL: URL, outURL: URL, from: Double, to: Double, progress: @escaping (Double) -> Void) throws -> Result {
    let asset = AVURLAsset(url: videoURL)
    guard let videoTrack = asset.tracks(withMediaType: .video).first else { throw ExportError.noVideoTrack }
    // the sound: the video's own, else the other file's (both clocks start when the recording did)
    var soundAsset: AVAsset = asset
    if asset.tracks(withMediaType: .audio).isEmpty, let soundURL {
      let other = AVURLAsset(url: soundURL)
      if !other.tracks(withMediaType: .audio).isEmpty { soundAsset = other }
    }
    let soundTrack = soundAsset.tracks(withMediaType: .audio).first
    // where each file's clock starts (its video track's start), so the sound is moved onto the video's timeline
    let soundStart = soundAsset.tracks(withMediaType: .video).first?.timeRange.start ?? .zero
    let transform = videoTrack.preferredTransform
    let upright = videoTrack.naturalSize.applying(transform)
    let videoW = abs(upright.width), videoH = abs(upright.height)
    let fps = Double(videoTrack.nominalFrameRate > 0 ? videoTrack.nominalFrameRate : 30)
    let duration = max(0.001, CMTimeGetSeconds(asset.duration))
    let trackStart = videoTrack.timeRange.start

    // the part to make (seconds on the video clock); `to` of 0 or less means to the end
    let start = max(0, min(from, duration))
    let end = to > start ? min(to, duration) : duration

    // 1. the runtime, the game and the sound
    progress(0)
    let runtime = try Runtime()
    let gameJson = try String(contentsOf: gameURL, encoding: .utf8)
    let audio = try Self.readSound(asset: soundAsset, startingAt: soundStart, sampleRate: 16000)
    if isCancelled { throw ExportError.cancelled }
    let loaded = try runtime.call("load", [gameJson, Double(videoW), Double(videoH), fps, duration, runtime.float32Array(audio), 16000.0])
    let info = (try? JSONSerialization.jsonObject(with: Data((loaded.toString() ?? "{}").utf8))) as? [String: Any]
    let notes = info?["notes"] as? [String] ?? []
    let layoutJson = try runtime.call("layout", []).toString() ?? "{}"
    guard let layout = (try? JSONSerialization.jsonObject(with: Data(layoutJson.utf8))) as? [String: Any],
          let dashW = layout["width"] as? Double, let dashH = layout["height"] as? Double,
          let v = layout["video"] as? [String: Double] else {
      throw ExportError.writer("the dashboard gave no layout")
    }
    let scale = Self.outputScale
    let outW = Int((CGFloat(dashW) * scale / 2).rounded()) * 2, outH = Int((CGFloat(dashH) * scale / 2).rounded()) * 2
    let videoRect = CGRect(x: CGFloat(v["x"] ?? 0) * scale, y: CGFloat(v["y"] ?? 0) * scale, width: CGFloat(v["w"] ?? 0) * scale, height: CGFloat(v["h"] ?? 0) * scale)
    progress(0.02)

    // 2. reading the part asked for
    try? FileManager.default.removeItem(at: outURL)
    let reader = try AVAssetReader(asset: asset)
    let range = CMTimeRange(
      start: CMTimeAdd(trackStart, CMTime(seconds: start, preferredTimescale: 600)),
      end: CMTimeAdd(trackStart, CMTime(seconds: end, preferredTimescale: 600))
    )
    reader.timeRange = range
    let videoOutput = AVAssetReaderTrackOutput(track: videoTrack, outputSettings: [kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA])
    videoOutput.alwaysCopiesSampleData = false
    guard reader.canAdd(videoOutput) else { throw ExportError.reader("cannot read the video track") }
    reader.add(videoOutput)
    // the sound is read by its own reader, as it may come from the other file
    var audioReader: AVAssetReader?
    var audioOutput: AVAssetReaderTrackOutput?
    if let soundTrack, let r = try? AVAssetReader(asset: soundAsset) {
      r.timeRange = CMTimeRange(
        start: CMTimeAdd(soundStart, CMTime(seconds: start, preferredTimescale: 600)),
        end: CMTimeAdd(soundStart, CMTime(seconds: end, preferredTimescale: 600))
      )
      let output = AVAssetReaderTrackOutput(track: soundTrack, outputSettings: [
        AVFormatIDKey: kAudioFormatLinearPCM, AVLinearPCMBitDepthKey: 16, AVLinearPCMIsFloatKey: false,
        AVLinearPCMIsBigEndianKey: false, AVLinearPCMIsNonInterleaved: false, AVSampleRateKey: 44100, AVNumberOfChannelsKey: 2,
      ])
      if r.canAdd(output) { r.add(output); audioReader = r; audioOutput = output }
    }
    // sound times are moved by this much to land on the video's timeline
    let soundShift = CMTimeSubtract(trackStart, soundStart)

    // 3. writing the dashboard video
    let writer = try AVAssetWriter(outputURL: outURL, fileType: .mp4)
    let videoInput = AVAssetWriterInput(mediaType: .video, outputSettings: [
      AVVideoCodecKey: AVVideoCodecType.h264, AVVideoWidthKey: outW, AVVideoHeightKey: outH,
      AVVideoCompressionPropertiesKey: [
        AVVideoAverageBitRateKey: Int(Double(outW * outH) * Self.outputFps * 0.1),
        AVVideoProfileLevelKey: AVVideoProfileLevelH264HighAutoLevel,
        AVVideoExpectedSourceFrameRateKey: Int(Self.outputFps),
      ],
    ])
    videoInput.expectsMediaDataInRealTime = false
    let adaptor = AVAssetWriterInputPixelBufferAdaptor(assetWriterInput: videoInput, sourcePixelBufferAttributes: [
      kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA,
      kCVPixelBufferWidthKey as String: outW, kCVPixelBufferHeightKey as String: outH,
      kCVPixelBufferIOSurfacePropertiesKey as String: [String: Any](),
    ])
    guard writer.canAdd(videoInput) else { throw ExportError.writer("cannot add the video input") }
    writer.add(videoInput)
    var audioInput: AVAssetWriterInput?
    if audioOutput != nil {
      let input = AVAssetWriterInput(mediaType: .audio, outputSettings: [
        AVFormatIDKey: kAudioFormatMPEG4AAC, AVSampleRateKey: 44100, AVNumberOfChannelsKey: 2, AVEncoderBitRateKey: 128_000,
      ])
      input.expectsMediaDataInRealTime = false
      if writer.canAdd(input) { writer.add(input); audioInput = input } else { audioOutput = nil }
    }

    guard reader.startReading() else { throw ExportError.reader(reader.error?.localizedDescription ?? "unknown") }
    if let audioReader, !audioReader.startReading() { audioOutput = nil; audioInput = nil }
    guard writer.startWriting() else { throw ExportError.writer(writer.error?.localizedDescription ?? "unknown") }
    writer.startSession(atSourceTime: range.start)

    let ci = CIContext(options: [.cacheIntermediates: false])
    let colorSpace = CGColorSpaceCreateDeviceRGB()
    let player = DrawListPlayer()
    let background = CIImage(color: .black).cropped(to: CGRect(x: 0, y: 0, width: outW, height: outH))

    let group = DispatchGroup()
    let stateLock = NSLock()
    var failure: Error?
    func fail(_ e: Error) { stateLock.lock(); if failure == nil { failure = e }; stateLock.unlock() }

    // video: keep about 30 frames a second, put each in its panel, draw the dashboard over it
    let interval = 1 / Self.outputFps
    var nextKeep = -Double.infinity
    var videoDone = false
    group.enter()
    videoInput.requestMediaDataWhenReady(on: DispatchQueue(label: "rallycam.analysis.video")) { [self] in
      func finish() { videoDone = true; videoInput.markAsFinished(); group.leave() }
      while videoInput.isReadyForMoreMediaData && !videoDone {
        if isCancelled { finish(); return }
        guard let sample = videoOutput.copyNextSampleBuffer() else { finish(); return }
        let pts = CMSampleBufferGetPresentationTimeStamp(sample)
        let t = CMTimeGetSeconds(CMTimeSubtract(pts, trackStart))
        if nextKeep != -Double.infinity && t + 1e-4 < nextKeep { continue }
        nextKeep = (nextKeep == -Double.infinity || t > nextKeep + interval) ? t + interval : nextKeep + interval

        guard let source = CMSampleBufferGetImageBuffer(sample), let pool = adaptor.pixelBufferPool else { continue }
        var created: CVPixelBuffer?
        CVPixelBufferPoolCreatePixelBuffer(nil, pool, &created)
        guard let target = created else { continue }

        do {
          // one frame's objects (Core Image, JavaScript values) are let go of at once, not at the end of a long run of frames
          try autoreleasepool {
            try drawFrame(source: source, target: target, t: t, transform: transform, videoRect: videoRect, outW: outW, outH: outH,
                          background: background, ci: ci, colorSpace: colorSpace, runtime: runtime, player: player, scale: scale)
          }
        } catch {
          fail(error); finish(); return
        }

        if !adaptor.append(target, withPresentationTime: pts) {
          fail(ExportError.writer(writer.error?.localizedDescription ?? "could not append a frame")); finish(); return
        }
        progress(0.02 + 0.98 * min(1, max(0, (t - start) / max(0.001, end - start))))
      }
    }

    // sound: as it is
    if let audioOutput, let audioInput {
      var audioDone = false
      group.enter()
      audioInput.requestMediaDataWhenReady(on: DispatchQueue(label: "rallycam.analysis.audio")) { [self] in
        while audioInput.isReadyForMoreMediaData && !audioDone {
          guard !isCancelled, let read = audioOutput.copyNextSampleBuffer() else {
            audioDone = true; audioInput.markAsFinished(); group.leave(); return
          }
          guard let sample = Self.shifted(read, by: soundShift) else { continue }
          if !audioInput.append(sample) {
            fail(ExportError.writer(writer.error?.localizedDescription ?? "could not append the sound"))
            audioDone = true; audioInput.markAsFinished(); group.leave(); return
          }
        }
      }
    }

    group.wait()
    if isCancelled { reader.cancelReading(); audioReader?.cancelReading(); writer.cancelWriting(); throw ExportError.cancelled }
    if let failure { reader.cancelReading(); audioReader?.cancelReading(); writer.cancelWriting(); throw failure }
    if reader.status == .failed { writer.cancelWriting(); throw ExportError.reader(reader.error?.localizedDescription ?? "unknown") }
    let finished = DispatchSemaphore(value: 0)
    writer.finishWriting { finished.signal() }
    finished.wait()
    if writer.status != .completed { throw ExportError.writer(writer.error?.localizedDescription ?? "unknown") }
    progress(1)
    return Result(url: outURL, notes: notes)
  }

  /// Puts the video frame in its panel and draws the dashboard over it, into `target`.
  private func drawFrame(
    source: CVPixelBuffer, target: CVPixelBuffer, t: Double, transform: CGAffineTransform, videoRect: CGRect, outW: Int, outH: Int,
    background: CIImage, ci: CIContext, colorSpace: CGColorSpace, runtime: Runtime, player: DrawListPlayer, scale: CGFloat
  ) throws {
    // the picture, upright, fitted into the video panel (Core Image counts y from the bottom)
    var picture = CIImage(cvPixelBuffer: source).transformed(by: transform)
    picture = picture.transformed(by: CGAffineTransform(translationX: -picture.extent.minX, y: -picture.extent.minY))
    let fit = min(videoRect.width / picture.extent.width, videoRect.height / picture.extent.height)
    let w = picture.extent.width * fit, h = picture.extent.height * fit
    picture = picture
      .transformed(by: CGAffineTransform(scaleX: fit, y: fit))
      .transformed(by: CGAffineTransform(translationX: videoRect.minX + (videoRect.width - w) / 2,
                                         y: CGFloat(outH) - videoRect.maxY + (videoRect.height - h) / 2))
    ci.render(picture.composited(over: background), to: target, bounds: background.extent, colorSpace: colorSpace)

    // the dashboard's drawing list for this moment, played over it
    let count = Int(try runtime.call("frame", [t]).toInt32())
    player.addStrings(try runtime.call("takeStrings", []).toString() ?? "")
    CVPixelBufferLockBaseAddress(target, [])
    defer { CVPixelBufferUnlockBaseAddress(target, []) }
    guard let base = CVPixelBufferGetBaseAddress(target),
          let ctx = CGContext(data: base, width: outW, height: outH, bitsPerComponent: 8, bytesPerRow: CVPixelBufferGetBytesPerRow(target),
                              space: colorSpace, bitmapInfo: CGImageAlphaInfo.premultipliedFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue)
    else { throw ExportError.writer("could not draw on a frame") }
    // (0, 0) at the top left, one unit one dashboard point
    ctx.translateBy(x: 0, y: CGFloat(outH))
    ctx.scaleBy(x: scale, y: -scale)
    try runtime.withOps(count: count) { player.play($0, count: count, into: ctx) }
  }

  /// A sample buffer moved in time (the sound taken from the other file), or the same one when there is nothing to move.
  private static func shifted(_ sample: CMSampleBuffer, by shift: CMTime) -> CMSampleBuffer? {
    if CMTimeCompare(shift, .zero) == 0 { return sample }
    var count: CMItemCount = 0
    CMSampleBufferGetSampleTimingInfoArray(sample, entryCount: 0, arrayToFill: nil, entriesNeededOut: &count)
    var timing = [CMSampleTimingInfo](repeating: CMSampleTimingInfo(), count: max(1, count))
    CMSampleBufferGetSampleTimingInfoArray(sample, entryCount: count, arrayToFill: &timing, entriesNeededOut: &count)
    for i in 0..<count {
      timing[i].presentationTimeStamp = CMTimeAdd(timing[i].presentationTimeStamp, shift)
      if timing[i].decodeTimeStamp.isValid { timing[i].decodeTimeStamp = CMTimeAdd(timing[i].decodeTimeStamp, shift) }
    }
    var out: CMSampleBuffer?
    CMSampleBufferCreateCopyWithNewTiming(allocator: nil, sampleBuffer: sample, sampleTimingEntryCount: count, sampleTimingArray: &timing, sampleBufferOut: &out)
    return out
  }

  /// The recording's sound from `start` on (the file's clock start) as mono floats at `sampleRate`, for the hit finder. Empty when there is none.
  static func readSound(asset: AVAsset, startingAt start: CMTime, sampleRate: Double) throws -> [Float] {
    guard let track = asset.tracks(withMediaType: .audio).first else { return [] }
    let reader = try AVAssetReader(asset: asset)
    // sound from before the clock starts would shift every hit; it is left out
    reader.timeRange = CMTimeRange(start: start, duration: .positiveInfinity)
    let output = AVAssetReaderTrackOutput(track: track, outputSettings: [
      AVFormatIDKey: kAudioFormatLinearPCM, AVLinearPCMBitDepthKey: 32, AVLinearPCMIsFloatKey: true,
      AVLinearPCMIsBigEndianKey: false, AVLinearPCMIsNonInterleaved: false, AVSampleRateKey: sampleRate, AVNumberOfChannelsKey: 1,
    ])
    output.alwaysCopiesSampleData = false
    guard reader.canAdd(output) else { return [] }
    reader.add(output)
    guard reader.startReading() else { return [] }
    var samples: [Float] = []
    samples.reserveCapacity(Int(CMTimeGetSeconds(asset.duration) * sampleRate) + 1024)
    while let buffer = output.copyNextSampleBuffer() {
      guard let block = CMSampleBufferGetDataBuffer(buffer) else { continue }
      // copied out, as the block need not be one piece of memory
      let n = CMBlockBufferGetDataLength(block) / MemoryLayout<Float>.size
      if n == 0 { continue }
      var chunk = [Float](repeating: 0, count: n)
      let status = chunk.withUnsafeMutableBytes { CMBlockBufferCopyDataBytes(block, atOffset: 0, dataLength: n * MemoryLayout<Float>.size, destination: $0.baseAddress!) }
      if status == kCMBlockBufferNoErr { samples.append(contentsOf: chunk) }
    }
    return reader.status == .failed ? [] : samples
  }
}
