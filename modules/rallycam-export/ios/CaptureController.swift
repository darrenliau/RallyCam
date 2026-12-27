import AVFoundation
import CoreImage
import UIKit
import Vision

struct CaptureInfo {
  let fps: Int
  let width: Int
  let height: Int
  let lens: String
  /// "crop" when the camera really runs in auto-framing crop mode (4K, the saved video is a moving window), "lens" when it zooms the real lens, else "off".
  var framing: String = "off"
  /// Lens zoom mode: the window width of the tightest zoom as a fraction of the full picture (0.5 when the 1x lens takes over at 2x).
  var lensWideRatio: Double = 0
  /// Empty when all went as asked. Otherwise what auto-framing had to change at start-up and why (see configureAndRun).
  var framingNote: String = ""
}

enum CaptureError: LocalizedError {
  case notAuthorized(String)
  case noCamera
  case setup(String)

  var errorDescription: String? {
    switch self {
    case .notAuthorized(let what): return "\(what) access has not been allowed."
    case .noCamera: return "No back camera was found."
    case .setup(let m): return "Could not start the camera: \(m)"
    }
  }
}

private enum RecordingState {
  case idle
  case armed      // waiting for the next video frame to open the file
  case recording
  case stopping
}

/// Owns the camera. It shows a live preview, finds people in the court area, and records a video with the overlay
/// drawn onto every frame, so the file is finished the moment recording stops.
final class CaptureController: NSObject {
  static let shared = CaptureController()

  let session = AVCaptureSession()

  // Callbacks to JavaScript
  var onDetections: (([[String: Double]]) -> Void)?
  var onError: ((String) -> Void)?
  /// true when the camera was taken away (phone call, another app, background), false when it came back
  var onInterruption: ((Bool, String) -> Void)?
  /// "nominal", "fair", "serious", "critical" or "shutdown": how hot or strained the phone is
  var onPressure: ((String) -> Void)?
  private var pressureObservation: NSKeyValueObservation?

  private let sessionQueue = DispatchQueue(label: "rallycam.capture.session")
  private let videoQueue = DispatchQueue(label: "rallycam.capture.video", qos: .userInitiated)
  private let audioQueue = DispatchQueue(label: "rallycam.capture.audio")
  private let detectQueue = DispatchQueue(label: "rallycam.capture.detect", qos: .utility)
  private let overlayQueue = DispatchQueue(label: "rallycam.capture.overlay", qos: .userInitiated)

  private let videoOutput = AVCaptureVideoDataOutput()
  private let audioOutput = AVCaptureAudioDataOutput()
  private let ciContext = CIContext()

  private var frameWidth = 1920
  private var frameHeight = 1080
  private var configured = false

  // Overlay: replaced by JavaScript a few times a second, composited onto every recorded frame.
  private let overlayLock = NSLock()
  private var overlayImage: CIImage?
  // Auto-framing (see src/analysis/framing.ts). In `crop` mode the camera runs the ultra-wide at 4K and the saved video is a window cut from it.
  private var framingMode = "off"        // wanted; set before the camera starts
  private var framingActive = false      // the camera really is in crop mode
  private let viewLock = NSLock()
  private var viewHasTarget = false
  private var viewTarget = (cx: 0.5, cy: 0.5, w: 1.0)   // where JavaScript wants the window, as fractions of the full picture
  private var viewNow = (cx: 0.5, cy: 0.5, w: 1.0)      // where it is, eased toward the target on every frame
  private var viewNowT: Double?
  // Lens zoom mode: the dual-wide camera, whose zoom factor 1 is the full (0.5x) picture. The frames it delivers are already zoomed.
  private var lensActive = false
  private var lensDevice: AVCaptureDevice?
  private var lensMaxZoom = 2.0
  private var lensCommanded = 1.0
  private let zoomLock = NSLock()
  private var zoomHistory: [(t: Double, z: Double)] = []   // the zoom factor of each recent frame, by camera time
  private var worldOverlayImage: CIImage?               // crop mode: the part of the overlay that belongs to the picture, at camera size (guarded by overlayLock)

  // Shuttle tracking (experimental): looks for small fast-moving things in the court area, see ShuttleTracker.swift
  private let shuttleQueue = DispatchQueue(label: "rallycam.capture.shuttle", qos: .userInitiated)
  private let shuttleTracker = MotionShuttleTracker()
  private let shuttleLock = NSLock()
  private var shuttleROI: CGRect?          // fractions of the frame, top left origin
  private var shuttleBusy = false
  private var shuttleFrame = 0
  private let shuttleModel = ShuttleModel()
  private var modelFrame = 0
  private var stillWaiters: [(id: Int, maxWidth: Int, done: ((width: Int, height: Int, luma: Data)?) -> Void)] = []
  private var stillCounter = 0
  private var cameraFps = 60
  private var lastShuttleEmit = 0.0
  private var shuttleLog: FileHandle?
  private var shuttleLogBuffer = ""
  private var lastLogFlush = 0.0
  private var shuttleStats = (frames: 0, withCandidates: 0, confirmed: 0, shaky: 0, lastCandidates: 0)
  var onShuttle: (([String: Any]) -> Void)?
  /// Frames of the shuttle model (see ShuttleModel.swift): { frames: [{ t, x?, y? }], predictMs }
  var onShuttleModel: (([String: Any]) -> Void)?
  /// Body poses of the players nearest the shuttle: [{t, x, y, w, h, kp}] with the box and 13 joints (x, y, confidence) in frame fractions, top left origin.
  var onPose: (([[String: Any]]) -> Void)?
  private let poseQueue = DispatchQueue(label: "rallycam.capture.pose", qos: .utility)
  private var poseOn = false            // guarded by detectLock
  private var poseBusy = false
  private var lastPose = -Double.infinity
  private var poseGap = 0.12            // seconds between passes; a hot phone slows it, a very hot one stops it
  private var poseFocus: CGPoint?       // where the shuttle is, so the players nearest it are looked at

  // Detection
  private let detectLock = NSLock()
  private var detectionROI: CGRect?   // fractions of the frame, top left origin
  private var detectBusy = false
  private var detectRound = 0
  private var farPeople: [Found] = []     // from the zoomed far-court pass, guarded by detectLock
  private var farPeopleAt = 0.0
  private var lastDetect = CACurrentMediaTime()
  // People seen in the latest detection (frame fractions, top left origin), so the shuttle tracker can leave them alone. Guarded by detectLock.
  private var people: [CGRect] = []
  private var peopleAt = 0.0

  // Recording. `state` and the writer objects are only touched on videoQueue, except audioOpen (guarded by audioLock).
  private var state = RecordingState.idle
  private var recordingURL: URL?
  private var outputFps = 60.0
  private var outputWidth = 1920
  private var outputHeight = 1080
  private var outputBitRate = 14_000_000
  private var writer: AVAssetWriter?
  private var videoInput: AVAssetWriterInput?
  private var audioInput: AVAssetWriterInput?
  private var adaptor: AVAssetWriterInputPixelBufferAdaptor?
  private var sessionStart = CMTime.invalid
  private var nextKeep = -Double.infinity
  // A second, clean copy of the camera picture (no overlay) for analysing the game afterwards. Smaller than the main video,
  // because the shuttle model only looks at a 512 x 288 picture. Touched only on videoQueue.
  private var analysisURL: URL?
  private var analysisWriter: AVAssetWriter?
  private var analysisInput: AVAssetWriterInput?
  private var analysisAdaptor: AVAssetWriterInputPixelBufferAdaptor?
  private var analysisNext = -Double.infinity
  private var lastAnalysisPts = -Double.infinity
  private static let analysisFps = 60.0
  private static let analysisWidth = 960
  private static let analysisBitRate = 5_000_000
  private let audioLock = NSLock()
  private var audioOpen = false
  // The clean copy's sound: the same microphone samples as the main video. Touched under audioLock (the audio queue appends).
  private var analysisAudioInput: AVAssetWriterInput?
  private var analysisAudioWriter: AVAssetWriter?
  private var lastAnalysisAudioPts = -Double.infinity

  // Counters for the on-screen diagnostics (dev builds): is the overlay reaching the video?
  private let statsLock = NSLock()
  private var pushes = 0
  private var decoded = 0
  private var failed = 0
  private var lastVideoPts = -Double.infinity   // the writer rejects frames that go back in time
  private var lastAudioPts = -Double.infinity   // guarded by audioLock
  private var audioRejected = 0                  // guarded by audioLock
  private var videoWritten = 0
  private var firstPts = 0.0
  private var composited = 0
  private var withOverlay = 0
  private var lastProblem = ""
  private var lens = ""
  private var framesIn = 0
  private var luma = -1                 // average brightness of the camera picture, 0 (black) to 255
  private var audioBuffers = 0
  private var audioPeak: Float = 0      // loudest sample since the last status read, 0 to 1
  private var deviceName = ""
  private var activeDevice: AVCaptureDevice?
  private var cameraInput: AVCaptureDeviceInput?

  private func bump(_ change: () -> Void) {
    statsLock.lock()
    change()
    statsLock.unlock()
  }

  func status() -> [String: Any] {
    statsLock.lock()
    defer { audioPeak = 0; statsLock.unlock() }
    return [
      "overlayPushes": pushes,
      "overlayDecoded": decoded,
      "overlayFailed": failed,
      "framesWritten": composited,
      "framesWithOverlay": withOverlay,
      "lastProblem": lastProblem,
      "lens": lens,
      "running": session.isRunning,
      "framesIn": framesIn,
      "luma": luma,
      "audioBuffers": audioBuffers,
      "audioLevel": Double(audioPeak),
      "audioInFile": audioInput != nil,
      "device": deviceName,
      "exposureMs": (activeDevice.map { CMTimeGetSeconds($0.exposureDuration) * 1000 }) ?? 0,
      "iso": Double(activeDevice?.iso ?? 0),
      "interrupted": !session.isRunning,
    ]
  }

  // MARK: session

  /// Lenses this phone has, by the names JavaScript uses: "ultra-wide" (0.5x), "wide" (1x) and "tele".
  func availableLenses() -> [String] {
    CaptureController.lensTypes.compactMap { type, name in
      AVCaptureDevice.default(type, for: .video, position: .back) != nil ? name : nil
    }
  }

  /// Posted after the camera input changed, so the preview can turn its new connection landscape.
  static let cameraChanged = Notification.Name("RallyCamCameraChanged")

  private static let lensTypes: [(AVCaptureDevice.DeviceType, String)] = [
    (.builtInUltraWideCamera, "ultra-wide"), (.builtInWideAngleCamera, "wide"), (.builtInTelephotoCamera, "tele"),
  ]

  /// What auto-framing this phone can do, for the Settings screen (see src/framingSupport.ts).
  /// crop: the ultra-wide camera has a 4K format, and `cropFps` is the most frames a second it can do at 4K.
  /// lens: one camera that joins the ultra-wide and the wide lens, so the real zoom can glide from one to the other (the ultra-wide / wide camera exists and has a 1080p format).
  func framingSupport() -> [String: Any] {
    var cropFps = 0
    if let ultra = AVCaptureDevice.default(.builtInUltraWideCamera, for: .video, position: .back) {
      for format in ultra.formats {
        let dims = CMVideoFormatDescriptionGetDimensions(format.formatDescription)
        guard dims.width == 3840, dims.height == 2160,
              CMFormatDescriptionGetMediaSubType(format.formatDescription) == kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange else { continue }
        cropFps = max(cropFps, Int(format.videoSupportedFrameRateRanges.map { $0.maxFrameRate }.max() ?? 0))
      }
    }
    var lens = false
    if let virtual = AVCaptureDevice.default(.builtInDualWideCamera, for: .video, position: .back) ?? AVCaptureDevice.default(.builtInTripleCamera, for: .video, position: .back) {
      lens = bestFormat(of: virtual, targetFps: 30) != nil
    }
    return ["cropFps": cropFps, "lens": lens]
  }

  /// Switches to another lens while the camera is running. Not while recording: the picture, and so the court, would jump.
  func switchLens(_ lens: String, targetFps: Int, completion: @escaping (Result<CaptureInfo, Error>) -> Void) {
    sessionQueue.async {
      guard self.state != .recording && self.state != .stopping else {
        completion(.failure(CaptureError.setup("The lens cannot be changed while recording")))
        return
      }
      do {
        let fps = try self.configure(targetFps: targetFps, lens: lens)
        // A new camera input makes new connections, which start in portrait. Turn them landscape again, preview included.
        if let c = self.videoOutput.connection(with: .video), c.isVideoOrientationSupported {
          c.videoOrientation = CaptureController.currentVideoOrientation()
          if c.isVideoStabilizationSupported { c.preferredVideoStabilizationMode = .off }
        }
        DispatchQueue.main.async { NotificationCenter.default.post(name: CaptureController.cameraChanged, object: nil) }
        completion(.success(CaptureInfo(fps: fps, width: self.frameWidth, height: self.frameHeight, lens: self.currentLens())))
      } catch {
        completion(.failure(error))
      }
    }
  }

  private func currentLens() -> String {
    statsLock.lock(); defer { statsLock.unlock() }
    return lens
  }

  func start(targetFps: Int, lens: String = "auto", completion: @escaping (Result<CaptureInfo, Error>) -> Void) {
    sessionQueue.async {
      do {
        let info = try self.configureAndRun(targetFps: targetFps, lens: lens)
        completion(.success(info))
      } catch {
        completion(.failure(error))
      }
    }
  }

  private func configureAndRun(targetFps: Int, lens wanted: String) throws -> CaptureInfo {
    NSLog("RallyCam: starting the camera, wanted \(targetFps) fps, lens \(wanted), framing \(framingMode)")
    observeSession()
    let wantedMode = framingMode
    defer { framingMode = wantedMode }

    // Auto-framing is only trusted once pictures really arrive: try the wanted mode, then the same at 30 fps (far lighter at 4K), then the plain camera.
    var attempts: [(mode: String, fps: Int)] = [(wantedMode, targetFps)]
    if wantedMode != "off" { attempts.append((wantedMode, 30)); attempts.append(("off", targetFps)) }
    var notes: [String] = []
    var fps = 0
    var firstFps = 0
    for (index, attempt) in attempts.enumerated() {
      if index > 0 && attempt.mode != "off" && attempt.fps >= firstFps { continue }   // the same attempt again
      framingMode = attempt.mode
      fps = try configure(targetFps: attempt.fps, lens: wanted)
      cameraFps = fps
      if index == 0 { firstFps = fps }
      let before = framesSeen()
      if !session.isRunning { session.startRunning() }
      NSLog("RallyCam: camera session running = \(session.isRunning), \(fps) fps, lens \(lens), framing \(framingActive ? "crop" : lensActive ? "lens" : "off")")
      if attempt.mode == "off" {                                // the plain camera is not checked: it is what worked before
        if index > 0 { notes.append("Auto-framing was switched off.") }
        break
      }
      if !framingActive && !lensActive {                        // the phone could not do the mode at all: configure already used the plain camera
        notes.append("\(attempt.mode == "crop" ? "Crop" : "Lens zoom") is not possible on this phone's camera, so the plain camera is used.")
        break
      }
      let rate = measureFrames(since: before)
      let name = attempt.mode == "crop" ? "Crop (4K)" : "Lens zoom"
      if rate >= max(15, Double(fps) * 0.5) {
        if index > 0 { notes.append("\(name) runs at \(fps) fps: \(firstFps) fps did not keep up.") }
        break
      }
      NSLog("RallyCam: \(name) at \(fps) fps gave \(rate) frames a second, trying the next choice")
      notes.append(rate <= 0 ? "No picture arrived with \(name) at \(fps) fps." : "\(name) at \(fps) fps gave only \(Int(rate)) frames a second.")
    }
    // The preview has no camera connection until the session has its input, and new connections start in portrait. The preview
    // only turned them landscape when its view next laid out, which could be before the camera was ready. So tell it now, and once
    // more when the screen has finished turning to landscape.
    DispatchQueue.main.async {
      NotificationCenter.default.post(name: CaptureController.cameraChanged, object: nil)
      DispatchQueue.main.asyncAfter(deadline: .now() + 0.6) {
        NotificationCenter.default.post(name: CaptureController.cameraChanged, object: nil)
        self.refreshOrientation()
      }
    }
    return CaptureInfo(fps: fps, width: frameWidth, height: frameHeight, lens: lens, framing: framingActive ? "crop" : lensActive ? "lens" : "off", lensWideRatio: lensActive ? 1 / lensMaxZoom : 0, framingNote: notes.joined(separator: " "))
  }

  private func framesSeen() -> Int {
    statsLock.lock()
    defer { statsLock.unlock() }
    return framesIn
  }

  /// Waits up to 2.5 s for pictures to arrive after `before` frames, then measures how many a second come over the next 0.6 s. 0 when none came.
  private func measureFrames(since before: Int) -> Double {
    let start = CACurrentMediaTime()
    while CACurrentMediaTime() - start < 2.5 && framesSeen() - before < 3 { Thread.sleep(forTimeInterval: 0.05) }
    guard framesSeen() - before >= 3 else { return 0 }
    let n0 = framesSeen()
    let t0 = CACurrentMediaTime()
    Thread.sleep(forTimeInterval: 0.6)
    return Double(framesSeen() - n0) / (CACurrentMediaTime() - t0)
  }

  private var observing = false

  /// Reports camera problems that happen after start (another app took the camera, a hardware error, and so on).
  private func observeSession() {
    guard !observing else { return }
    observing = true
    let center = NotificationCenter.default
    _ = center.addObserver(forName: AVCaptureSession.runtimeErrorNotification, object: session, queue: nil) { [weak self] note in
      let message = (note.userInfo?[AVCaptureSessionErrorKey] as? Error)?.localizedDescription ?? "unknown"
      NSLog("RallyCam: camera error: \(message)")
      self?.onError?("The camera stopped: \(message)")
    }
    _ = center.addObserver(forName: AVCaptureSession.wasInterruptedNotification, object: session, queue: nil) { [weak self] note in
      let raw = (note.userInfo?[AVCaptureSessionInterruptionReasonKey] as? Int) ?? 0
      let reason = CaptureController.describe(interruption: raw)
      NSLog("RallyCam: camera interrupted: \(reason)")
      self?.onInterruption?(true, reason)
    }
    _ = center.addObserver(forName: AVCaptureSession.interruptionEndedNotification, object: session, queue: nil) { [weak self] _ in
      NSLog("RallyCam: camera interruption ended")
      self?.onInterruption?(false, "")
    }
  }

  static func describe(interruption raw: Int) -> String {
    switch raw {
    case 1: return "the app was in the background"
    case 2: return "another app is using the microphone"
    case 3: return "another app is using the camera"
    case 4: return "the camera is not available while two apps share the screen"
    case 5: return "the phone is too hot or under too much load"
    default: return "the camera was taken away"
    }
  }

  /// Tells JavaScript when the phone starts to overheat, so it can warn before the camera is slowed down.
  private func watchPressure(of device: AVCaptureDevice) {
    pressureObservation = device.observe(\.systemPressureState, options: [.new]) { [weak self] device, _ in
      let level: String
      switch device.systemPressureState.level {
      case .nominal: level = "nominal"
      case .fair: level = "fair"
      case .serious: level = "serious"
      case .critical: level = "critical"
      case .shutdown: level = "shutdown"
      default: level = "unknown"
      }
      NSLog("RallyCam: system pressure \(level)")
      WatchBridge.shared.setPressure(level)
      self?.setPosePressure(level)
      self?.onPressure?(level)
    }
  }

  /// The best 1080p format of a camera for the wanted frame rate, and the rate it can really do.
  private func bestFormat(of device: AVCaptureDevice, targetFps: Int, width: Int = 1920, height: Int = 1080) -> (format: AVCaptureDevice.Format, fps: Int)? {
    var best: (format: AVCaptureDevice.Format, fps: Int)?
    for format in device.formats {
      let dims = CMVideoFormatDescriptionGetDimensions(format.formatDescription)
      guard Int(dims.width) == width, Int(dims.height) == height else { continue }
      guard CMFormatDescriptionGetMediaSubType(format.formatDescription) == kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange else { continue }
      let maxFps = Int(format.videoSupportedFrameRateRanges.map { $0.maxFrameRate }.max() ?? 30)
      let achievable = min(maxFps, targetFps)
      if best == nil || achievable > best!.fps { best = (format, achievable) }
    }
    return best
  }

  /// Sets up the camera, microphone and outputs. Returns the frame rate the camera will really run at.
  /// `wanted` is "auto" (the widest lens that can keep the frame rate) or one of the names from availableLenses().
  private func configure(targetFps: Int, lens wanted: String) throws -> Int {
    guard AVCaptureDevice.authorizationStatus(for: .video) == .authorized else { throw CaptureError.notAuthorized("Camera") }
    let micAllowed = AVCaptureDevice.authorizationStatus(for: .audio) == .authorized

    // The ultra-wide camera (0.5x) sees more of the court from close range. The listed order is the preference: it
    // wins unless the main camera can run at a higher frame rate.
    var chosen: (device: AVCaptureDevice, format: AVCaptureDevice.Format, fps: Int, lens: String)?
    // Auto-framing crop: the ultra-wide camera at 4K, if it can do at least 30 frames a second. Otherwise the normal choice below.
    var cropped = false
    if framingMode == "crop", let ultra = AVCaptureDevice.default(.builtInUltraWideCamera, for: .video, position: .back),
       let pick = bestFormat(of: ultra, targetFps: targetFps, width: 3840, height: 2160), pick.fps >= 30 {
      chosen = (ultra, pick.format, pick.fps, "ultra-wide")
      cropped = true
    }
    // Auto-framing lens zoom: the camera that joins the ultra-wide and wide lenses, which zooms from the full picture (factor 1) to the 1x lens.
    var lensZoom = false
    if framingMode == "lens", chosen == nil,
       let virtual = AVCaptureDevice.default(.builtInDualWideCamera, for: .video, position: .back) ?? AVCaptureDevice.default(.builtInTripleCamera, for: .video, position: .back),
       let pick = bestFormat(of: virtual, targetFps: targetFps) {
      chosen = (virtual, pick.format, pick.fps, "ultra-wide")   // reported as the ultra-wide: at zoom 1 it is, so saved courts still fit
      lensZoom = true
    }
    if chosen == nil {
      var candidates = wanted == "auto" ? Array(CaptureController.lensTypes.prefix(2)) : CaptureController.lensTypes.filter { $0.1 == wanted }
      if candidates.isEmpty || AVCaptureDevice.default(candidates[0].0, for: .video, position: .back) == nil { candidates = Array(CaptureController.lensTypes.prefix(2)) }
      for (type, name) in candidates {
        guard let device = AVCaptureDevice.default(type, for: .video, position: .back), let pick = bestFormat(of: device, targetFps: targetFps) else { continue }
        if chosen == nil || pick.fps > chosen!.fps { chosen = (device, pick.format, pick.fps, name) }
      }
    }
    guard let chosen else { throw CaptureError.noCamera }
    let device = chosen.device

    session.beginConfiguration()
    defer { session.commitConfiguration() }
    // Swap the camera input when the lens changes; the outputs stay as they are.
    if cameraInput?.device != device {
      session.sessionPreset = .inputPriority
      let input = try AVCaptureDeviceInput(device: device)
      if let old = cameraInput { session.removeInput(old) }
      guard session.canAddInput(input) else { throw CaptureError.setup("cannot add the camera") }
      session.addInput(input)
      cameraInput = input
    }
    if !configured {

      videoOutput.videoSettings = [kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange]
      videoOutput.alwaysDiscardsLateVideoFrames = true
      videoOutput.setSampleBufferDelegate(self, queue: videoQueue)
      guard session.canAddOutput(videoOutput) else { throw CaptureError.setup("cannot add the video output") }
      session.addOutput(videoOutput)

      if micAllowed, let mic = AVCaptureDevice.default(for: .audio), let micInput = try? AVCaptureDeviceInput(device: mic), session.canAddInput(micInput) {
        session.addInput(micInput)
        audioOutput.setSampleBufferDelegate(self, queue: audioQueue)
        if session.canAddOutput(audioOutput) { session.addOutput(audioOutput) }
      }
      configured = true
    }

    do {
      try device.lockForConfiguration()
      device.activeFormat = chosen.format
      let duration = CMTime(value: 1, timescale: CMTimeScale(chosen.fps))
      device.activeVideoMinFrameDuration = duration
      device.activeVideoMaxFrameDuration = duration
      if lensZoom {
        device.videoZoomFactor = 1
        let switchOver = device.virtualDeviceSwitchOverVideoZoomFactors.first?.doubleValue ?? 2
        lensMaxZoom = max(1.2, min(switchOver, Double(chosen.format.videoMaxZoomFactor)))
        lensCommanded = 1
      }
      // Straight court lines matter for the court mapping. The ultra-wide camera bends them unless this is on.
      if device.isGeometricDistortionCorrectionSupported { device.isGeometricDistortionCorrectionEnabled = true }
      device.unlockForConfiguration()
    } catch {
      throw CaptureError.setup(error.localizedDescription)
    }

    // Upright landscape frames, so the overlay and the saved video need no rotation. No stabilisation: the court must not move.
    if let connection = videoOutput.connection(with: .video) {
      connection.videoOrientation = CaptureController.currentVideoOrientation()
      if connection.isVideoStabilizationSupported { connection.preferredVideoStabilizationMode = .off }
    }
    framingActive = cropped
    lensActive = lensZoom
    lensDevice = lensZoom ? device : nil
    zoomLock.lock(); zoomHistory.removeAll(); zoomLock.unlock()
    frameWidth = cropped ? 3840 : 1920
    frameHeight = cropped ? 2160 : 1080
    NSLog("RallyCam: framing \(cropped ? "crop (4K)" : lensZoom ? "lens" : "off"), wanted \(framingMode)")
    statsLock.lock()
    lens = chosen.lens
    activeDevice = device
    deviceName = device.localizedName
    statsLock.unlock()
    watchPressure(of: device)
    return chosen.fps
  }

  func stop(completion: @escaping () -> Void) {
    sessionQueue.async {
      if self.session.isRunning { self.session.stopRunning() }
      // Remove everything, so the next start chooses the camera again and sets up from scratch.
      self.session.beginConfiguration()
      for input in self.session.inputs { self.session.removeInput(input) }
      for output in self.session.outputs { self.session.removeOutput(output) }
      self.session.commitConfiguration()
      self.configured = false
      completion()
    }
  }

  /// The interface is locked to landscape, but it can be either way round.
  static func currentVideoOrientation() -> AVCaptureVideoOrientation {
    var orientation = UIInterfaceOrientation.landscapeRight
    let read = {
      if let scene = UIApplication.shared.connectedScenes.compactMap({ $0 as? UIWindowScene }).first {
        orientation = scene.interfaceOrientation
      }
    }
    if Thread.isMainThread { read() } else { DispatchQueue.main.sync(execute: read) }
    // The screen may still be turning to landscape when the camera starts. Frames must always be landscape.
    if let o = AVCaptureVideoOrientation(rawValue: orientation.rawValue), o == .landscapeLeft || o == .landscapeRight { return o }
    return .landscapeRight
  }

  /// Called when the phone is turned the other way round.
  func refreshOrientation() {
    let o = CaptureController.currentVideoOrientation()
    sessionQueue.async {
      if let c = self.videoOutput.connection(with: .video), c.isVideoOrientationSupported { c.videoOrientation = o }
    }
  }

  // MARK: auto-framing

  /// "off", "crop" or "lens". Takes effect when the camera next starts (so call it before startSession).
  func setFramingMode(_ mode: String) { framingMode = mode == "crop" || mode == "lens" ? mode : "off" }

  /// Where JavaScript wants the window (centre and width as fractions of the full picture). The saved video eases toward it on every frame.
  func setFramingTarget(cx: Double, cy: Double, w: Double) {
    viewLock.lock()
    viewTarget = (cx, cy, w)
    if !viewHasTarget { viewNow = viewTarget; viewNowT = nil; viewHasTarget = true }
    viewLock.unlock()
  }

  /// Lens mode: zoom the real lens so the picture shows a window `w` wide (1 is the full picture), gliding there at up to 1.5 doublings a second.
  func setLensTarget(w: Double) {
    sessionQueue.async {
      guard self.lensActive, let device = self.lensDevice else { return }
      let z = min(self.lensMaxZoom, max(1, 1 / max(0.05, w)))
      if abs(z - self.lensCommanded) < 0.003 { return }
      do {
        try device.lockForConfiguration()
        device.ramp(toVideoZoomFactor: z, withRate: 1.5)
        device.unlockForConfiguration()
        self.lensCommanded = z
      } catch {}
    }
  }

  private func recordZoom(_ t: Double, _ z: Double) {
    zoomLock.lock()
    zoomHistory.append((t, z))
    if zoomHistory.count > 300 { zoomHistory.removeFirst(zoomHistory.count - 300) }
    zoomLock.unlock()
  }

  /// The zoom factor the frame at camera time `t` was taken with (1 when not in lens mode).
  private func zoomAt(_ t: Double) -> Double {
    guard lensActive else { return 1 }
    zoomLock.lock()
    defer { zoomLock.unlock() }
    var best = zoomHistory.last?.z ?? 1
    var bestD = Double.infinity
    for e in zoomHistory.reversed() {
      let d = abs(e.t - t)
      if d < bestD { bestD = d; best = e.z } else if e.t < t { break }
    }
    return best
  }

  private func currentZoom() -> Double {
    zoomLock.lock()
    defer { zoomLock.unlock() }
    return zoomHistory.last?.z ?? 1
  }

  /// A region given in the full picture, as a region of the zoomed picture the camera delivers now (lens mode), kept inside it; nil when none of it is in view.
  private func viewROI(_ r: CGRect?) -> CGRect? {
    guard let r, lensActive else { return r }
    let z = currentZoom()
    if z <= 1.001 { return r }
    let w = 1 / z
    let o = 0.5 - w / 2
    let x0 = max(0, (r.minX - o) / w), y0 = max(0, (r.minY - o) / w)
    let x1 = min(1, (r.maxX - o) / w), y1 = min(1, (r.maxY - o) / w)
    return x1 - x0 > 0.02 && y1 - y0 > 0.02 ? CGRect(x: x0, y: y0, width: x1 - x0, height: y1 - y0) : nil
  }

  /// The window for the frame at `t` seconds: eased toward the target with a time constant of 0.12 s, and kept inside the picture.
  private func currentWindow(at t: Double) -> (cx: Double, cy: Double, w: Double) {
    viewLock.lock()
    defer { viewLock.unlock() }
    guard viewHasTarget else { return (0.5, 0.5, 1) }
    if let last = viewNowT {
      let dt = min(0.25, max(0, t - last))
      let k = 1 - exp(-dt / 0.12)
      viewNow = (viewNow.cx + (viewTarget.cx - viewNow.cx) * k, viewNow.cy + (viewTarget.cy - viewNow.cy) * k, viewNow.w + (viewTarget.w - viewNow.w) * k)
    }
    viewNowT = t
    let w = min(1, max(0.25, viewNow.w))
    return (min(1 - w / 2, max(w / 2, viewNow.cx)), min(1 - w / 2, max(w / 2, viewNow.cy)), w)
  }

  // MARK: overlay

  /// `json` is a scene file (see OverlayScene.swift) whose items are all visible now. It replaces the previous overlay.
  func setOverlay(json: String) {
    bump { pushes += 1 }
    overlayQueue.async {
      let scene: SceneFile
      do {
        guard let data = json.data(using: .utf8) else { throw CaptureError.setup("overlay text is not UTF-8") }
        scene = try JSONDecoder().decode(SceneFile.self, from: data)
      } catch {
        self.bump { self.failed += 1; self.lastProblem = "overlay decode: \(error)" }
        return
      }
      // Normally one picture the size of the camera frame. In crop mode two: what belongs to the picture (rings, shuttle trail) at camera size,
      // cut with the video, and what belongs to the screen (score, cards, court map) at the size of the saved video, drawn after the cut.
      func render(_ renderer: OverlayRenderer, width w: Int, height h: Int) -> CIImage? {
        guard let ctx = CGContext(
          data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: 0,
          space: CGColorSpaceCreateDeviceRGB(),
          bitmapInfo: CGImageAlphaInfo.premultipliedFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue
        ) else { return nil }
        ctx.translateBy(x: 0, y: CGFloat(h))
        ctx.scaleBy(x: 1, y: -1)
        let scale = CGFloat(w) / CGFloat(scene.width)
        ctx.scaleBy(x: scale, y: scale)
        renderer.draw(into: ctx, atMs: 0)
        return ctx.makeImage().map { CIImage(cgImage: $0) }
      }
      var world: CIImage?
      var screen: CIImage?
      if self.framingActive || self.lensActive {
        // lens mode: the picture's items are drawn twice as large as the frame, so a zoom of up to 2x is still sharp, and scaled on every frame to the zoom of that frame
        let lens = self.lensActive
        world = render(OverlayRenderer(file: scene, only: { $0.wd == 1 }), width: lens ? self.frameWidth * 2 : self.frameWidth, height: lens ? self.frameHeight * 2 : self.frameHeight)
        screen = render(OverlayRenderer(file: scene, only: { $0.wd != 1 }), width: lens ? self.frameWidth : self.outputWidth, height: lens ? self.frameHeight : self.outputHeight)
        if world == nil || screen == nil {
          self.bump { self.failed += 1; self.lastProblem = "overlay image could not be made" }
          return
        }
      } else {
        screen = render(OverlayRenderer(file: scene), width: self.frameWidth, height: self.frameHeight)
        if screen == nil {
          self.bump { self.failed += 1; self.lastProblem = "overlay image could not be made" }
          return
        }
      }
      self.overlayLock.lock()
      self.overlayImage = screen
      self.worldOverlayImage = world
      self.overlayLock.unlock()
      self.bump { self.decoded += 1 }
    }
  }

  private func currentOverlay() -> CIImage? {
    overlayLock.lock()
    defer { overlayLock.unlock() }
    return overlayImage
  }

  // MARK: detection

  /// `roi` is the court area as fractions of the frame (top left origin). Pass nil to turn detection off.
  func setDetection(roi: CGRect?) {
    detectLock.lock()
    detectionROI = roi
    detectLock.unlock()
  }

  /// A person found in the picture: the box in frame fractions (top left origin), the detector's confidence, and the torso colour.
  private struct Found {
    var rect: CGRect
    var score: Double
    var look: (Double, Double, Double)?

    var dictionary: [String: Double] {
      var d: [String: Double] = ["x": Double(rect.minX), "y": Double(rect.minY), "w": Double(rect.width), "h": Double(rect.height), "score": score]
      if let look { d["ly"] = look.0; d["lcb"] = look.1; d["lcr"] = look.2 }
      return d
    }
  }

  /// Looks for people in `area` (frame fractions, top left origin). The area is scaled so it is `width` pixels wide, at most `maxScale` times its real size.
  private func findPeople(in pixelBuffer: CVPixelBuffer, area: CGRect, width: CGFloat, maxScale: CGFloat) -> [Found] {
    let fw = CGFloat(CVPixelBufferGetWidth(pixelBuffer))
    let fh = CGFloat(CVPixelBufferGetHeight(pixelBuffer))
    // Core Image has its origin at the bottom left
    let crop = CGRect(x: area.minX * fw, y: (1 - area.maxY) * fh, width: area.width * fw, height: area.height * fh)
    let scale = min(maxScale, width / crop.width)
    let outW = max(16, Int(crop.width * scale))
    let outH = max(16, Int(crop.height * scale))
    var small: CVPixelBuffer?
    CVPixelBufferCreate(nil, outW, outH, kCVPixelFormatType_32BGRA, [kCVPixelBufferMetalCompatibilityKey as String: true] as CFDictionary, &small)
    guard let target = small else { return [] }
    let image = CIImage(cvPixelBuffer: pixelBuffer)
      .cropped(to: crop)
      .transformed(by: CGAffineTransform(translationX: -crop.minX, y: -crop.minY))
      .transformed(by: CGAffineTransform(scaleX: scale, y: scale))
    ciContext.render(image, to: target)

    let request = VNDetectHumanRectanglesRequest()
    request.upperBodyOnly = false
    do { try VNImageRequestHandler(cvPixelBuffer: target, options: [:]).perform([request]) } catch { return [] }
    CVPixelBufferLockBaseAddress(target, .readOnly)
    defer { CVPixelBufferUnlockBaseAddress(target, .readOnly) }
    return (request.results ?? []).map { o in
      let b = o.boundingBox   // normalised to the crop, origin bottom left
      let rect = CGRect(x: area.minX + b.minX * area.width, y: area.minY + (1 - b.maxY) * area.height, width: b.width * area.width, height: b.height * area.height)
      // shirt colour, so two players can be told apart when they cross (see look in detector.ts)
      return Found(rect: rect, score: Double(o.confidence), look: CaptureController.torsoColour(of: target, box: b))
    }
  }

  /// The far half of the court is small in the picture and the detector misses people there when it looks at the whole court.
  /// So the far part is looked at again in two overlapping pieces, each scaled up. People whose middle is in the far part come from
  /// those, the rest from the whole-court pass. The far pass runs every other time, and its last result is reused in between.
  private static let farShare: CGFloat = 0.55

  private func detectIfDue(_ pixelBuffer: CVPixelBuffer) {
    let now = CACurrentMediaTime()
    detectLock.lock()
    let roi = viewROI(detectionROI)
    let due = roi != nil && !detectBusy && now - lastDetect >= 0.066
    if due { detectBusy = true; lastDetect = now; detectRound += 1 }
    let round = detectRound
    detectLock.unlock()
    guard due, let roi else { return }

    detectQueue.async {
      defer {
        self.detectLock.lock()
        self.detectBusy = false
        self.detectLock.unlock()
      }
      let whole = self.findPeople(in: pixelBuffer, area: roi, width: 960, maxScale: 1)

      // far part: from the top of the court area down a little past the boundary, so nobody standing on it is cut off
      let boundary = roi.minY + roi.height * CaptureController.farShare
      if round % 2 == 0 {
        let strip = CGRect(x: roi.minX, y: roi.minY, width: roi.width, height: min(roi.height, roi.height * (CaptureController.farShare + 0.1)))
        let overlap = roi.width * 0.08
        let left = CGRect(x: strip.minX, y: strip.minY, width: strip.width * 0.5 + overlap, height: strip.height)
        let right = CGRect(x: strip.minX + strip.width * 0.5 - overlap, y: strip.minY, width: strip.width * 0.5 + overlap, height: strip.height)
        var far: [Found] = []
        for tile in [left, right] {
          for f in self.findPeople(in: pixelBuffer, area: tile, width: 1280, maxScale: 1.6) {
            // the same person can turn up in both tiles where they overlap: keep the surer one
            if let i = far.firstIndex(where: { CaptureController.overlap($0.rect, f.rect) > 0.5 }) {
              if f.score > far[i].score { far[i] = f }
            } else {
              far.append(f)
            }
          }
        }
        self.detectLock.lock()
        self.farPeople = far.filter { $0.rect.midY < boundary }
        self.farPeopleAt = CACurrentMediaTime()
        self.detectLock.unlock()
      }

      self.detectLock.lock()
      let farFresh = CACurrentMediaTime() - self.farPeopleAt < 0.35
      let far = farFresh ? self.farPeople : []
      self.detectLock.unlock()

      // far people from the zoomed pass, everyone else from the whole-court pass (which still covers the far part when the zoomed pass is not fresh)
      let near = farFresh ? whole.filter { $0.rect.midY >= boundary } : whole
      let all = near + far
      self.detectLock.lock()
      self.people = all.map { $0.rect }
      self.peopleAt = CACurrentMediaTime()
      self.detectLock.unlock()
      let z = self.currentZoom()
      self.onDetections?(all.map { var d = $0.dictionary; if self.lensActive { d["z"] = z }; return d })
    }
  }

  // MARK: body pose

  /// Switches body-pose finding on or off. It looks at the (at most two) players nearest the shuttle, a few times a second, so it costs little.
  func setPose(enabled: Bool) {
    detectLock.lock()
    poseOn = enabled
    detectLock.unlock()
  }

  /// Where the shuttle is (frame fractions, top left origin), or nil when not seen.
  func setPoseFocus(_ point: CGPoint?) {
    detectLock.lock()
    poseFocus = point
    detectLock.unlock()
  }

  /// A hot phone does less: serious pressure makes it a third as often, critical turns it off, so the camera and the recording come first.
  private func setPosePressure(_ level: String) {
    detectLock.lock()
    switch level {
    case "serious": poseGap = 0.36
    case "critical", "shutdown": poseGap = .infinity
    default: poseGap = 0.12
    }
    detectLock.unlock()
  }

  private static let poseJoints: [VNHumanBodyPoseObservation.JointName] = [
    .nose, .leftShoulder, .rightShoulder, .leftElbow, .rightElbow, .leftWrist, .rightWrist,
    .leftHip, .rightHip, .leftKnee, .rightKnee, .leftAnkle, .rightAnkle,
  ]

  private func poseIfDue(_ pixelBuffer: CVPixelBuffer, time: Double) {
    let now = CACurrentMediaTime()
    detectLock.lock()
    let fresh = now - peopleAt < 0.4
    let people = fresh ? self.people : []
    let focus = poseFocus
    let due = poseOn && !poseBusy && !people.isEmpty && now - lastPose >= poseGap
    if due { poseBusy = true; lastPose = now }
    detectLock.unlock()
    guard due else { return }

    // the two players nearest the shuttle: the distance is to the box, so a player reaching up for it counts as near
    func distance(_ r: CGRect) -> CGFloat {
      guard let f = focus else { return 0 }
      let dx = max(r.minX - f.x, 0, f.x - r.maxX)
      let dy = max(r.minY - f.y, 0, f.y - r.maxY)
      return hypot(dx, dy)
    }
    let chosen = Array(people.sorted { distance($0) < distance($1) }.prefix(2))
    poseQueue.async {
      defer {
        self.detectLock.lock()
        self.poseBusy = false
        self.detectLock.unlock()
      }
      var found: [[String: Any]] = []
      for rect in chosen {
        if let d = self.pose(of: rect, in: pixelBuffer, time: time) { found.append(d) }
      }
      if !found.isEmpty { self.onPose?(found) }
    }
  }

  /// The joints of the person in `rect` (frame fractions). The picture is cut out with room around it (the racket arm goes up over the head), scaled up when the person is small.
  private func pose(of rect: CGRect, in pixelBuffer: CVPixelBuffer, time: Double) -> [String: Any]? {
    let padX = rect.width * 0.25, padTop = rect.height * 0.2, padBottom = rect.height * 0.05
    let area = CGRect(x: max(0, rect.minX - padX), y: max(0, rect.minY - padTop), width: 0, height: 0)
    let right = min(1, rect.maxX + padX), bottom = min(1, rect.maxY + padBottom)
    let box = CGRect(x: area.minX, y: area.minY, width: right - area.minX, height: bottom - area.minY)
    guard box.width > 0, box.height > 0 else { return nil }

    let fw = CGFloat(CVPixelBufferGetWidth(pixelBuffer))
    let fh = CGFloat(CVPixelBufferGetHeight(pixelBuffer))
    let crop = CGRect(x: box.minX * fw, y: (1 - box.maxY) * fh, width: box.width * fw, height: box.height * fh)   // Core Image: origin bottom left
    let scale = min(3, 320 / crop.height)
    let outW = max(16, Int(crop.width * scale))
    let outH = max(16, Int(crop.height * scale))
    var small: CVPixelBuffer?
    CVPixelBufferCreate(nil, outW, outH, kCVPixelFormatType_32BGRA, [kCVPixelBufferMetalCompatibilityKey as String: true] as CFDictionary, &small)
    guard let target = small else { return nil }
    let image = CIImage(cvPixelBuffer: pixelBuffer)
      .cropped(to: crop)
      .transformed(by: CGAffineTransform(translationX: -crop.minX, y: -crop.minY))
      .transformed(by: CGAffineTransform(scaleX: scale, y: scale))
    ciContext.render(image, to: target)

    let request = VNDetectHumanBodyPoseRequest()
    do { try VNImageRequestHandler(cvPixelBuffer: target, options: [:]).perform([request]) } catch { return nil }
    guard let observation = request.results?.first, let points = try? observation.recognizedPoints(.all) else { return nil }
    var kp: [Double] = []
    for name in CaptureController.poseJoints {
      if let p = points[name], p.confidence > 0 {
        kp += [Double(box.minX + p.location.x * box.width), Double(box.minY + (1 - p.location.y) * box.height), Double(p.confidence)]
      } else {
        kp += [0, 0, 0]
      }
    }
    return ["t": time, "z": zoomAt(time), "x": Double(rect.minX), "y": Double(rect.minY), "w": Double(rect.width), "h": Double(rect.height), "kp": kp]
  }

  /// Intersection over union of two boxes, 0 to 1.
  private static func overlap(_ a: CGRect, _ b: CGRect) -> CGFloat {
    let i = a.intersection(b)
    if i.isNull || i.width <= 0 || i.height <= 0 { return 0 }
    let inter = i.width * i.height
    return inter / (a.width * a.height + b.width * b.height - inter)
  }

  // MARK: shuttle

  /// `roi` is the area to watch for the shuttle, as fractions of the frame. Pass nil to turn it off.
  func setShuttle(roi: CGRect?) {
    shuttleLock.lock()
    shuttleROI = roi
    shuttleLock.unlock()
    shuttleQueue.async { self.shuttleTracker.reset() }
  }

  /// Starts writing one line per analysed frame (candidates and track) to a CSV file, for studying the tracker on a computer.
  func startShuttleLog(url: URL) {
    shuttleQueue.async {
      self.shuttleLog?.closeFile()
      FileManager.default.createFile(atPath: url.path, contents: nil)
      self.shuttleLog = try? FileHandle(forWritingTo: url)
      self.shuttleLogBuffer = "t,frameW,frameH,activeFraction,shaky,candidates,c1x,c1y,c1area,c2x,c2y,c2area,c3x,c3y,c3area,confirmed,tx,ty,tvx,tvy\n"
      self.lastLogFlush = 0
    }
  }

  func stopShuttleLog() {
    shuttleQueue.async {
      if let log = self.shuttleLog {
        log.write(Data(self.shuttleLogBuffer.utf8))
        log.closeFile()
      }
      self.shuttleLog = nil
      self.shuttleLogBuffer = ""
    }
  }

  func shuttleStatus() -> [String: Any] {
    statsLock.lock()
    defer { statsLock.unlock() }
    return [
      "shuttleFrames": shuttleStats.frames,
      "shuttleWithCandidates": shuttleStats.withCandidates,
      "shuttleConfirmed": shuttleStats.confirmed,
      "shuttleShaky": shuttleStats.shaky,
      "shuttleLastCandidates": shuttleStats.lastCandidates,
    ]
  }

  /// The next camera frame as a grey picture, shrunk by a whole number to about `maxWidth` pixels wide. Used to find the court lines.
  /// Completes with nil if no frame arrives within 3 seconds.
  func requestStill(maxWidth: Int, completion: @escaping ((width: Int, height: Int, luma: Data)?) -> Void) {
    videoQueue.async {
      self.stillCounter += 1
      let id = self.stillCounter
      self.stillWaiters.append((id: id, maxWidth: maxWidth, done: completion))
      self.videoQueue.asyncAfter(deadline: .now() + 3) {
        guard let i = self.stillWaiters.firstIndex(where: { $0.id == id }) else { return }
        let waiter = self.stillWaiters.remove(at: i)
        waiter.done(nil)
      }
    }
  }

  /// On the video queue, with a frame: answer everyone waiting for a still.
  private func serveStills(_ pixelBuffer: CVPixelBuffer) {
    guard CVPixelBufferGetPlaneCount(pixelBuffer) > 0 else { return }
    let waiters = stillWaiters
    stillWaiters.removeAll()
    CVPixelBufferLockBaseAddress(pixelBuffer, .readOnly)
    defer { CVPixelBufferUnlockBaseAddress(pixelBuffer, .readOnly) }
    guard let base = CVPixelBufferGetBaseAddressOfPlane(pixelBuffer, 0) else { waiters.forEach { $0.done(nil) }; return }
    let w = CVPixelBufferGetWidthOfPlane(pixelBuffer, 0)
    let h = CVPixelBufferGetHeightOfPlane(pixelBuffer, 0)
    let stride = CVPixelBufferGetBytesPerRowOfPlane(pixelBuffer, 0)
    let luma = base.assumingMemoryBound(to: UInt8.self)
    for waiter in waiters {
      let factor = max(1, Int((Double(w) / Double(max(1, waiter.maxWidth))).rounded()))
      let outW = w / factor, outH = h / factor
      var out = [UInt8](repeating: 0, count: outW * outH)
      let area = factor * factor
      for y in 0..<outH {
        for x in 0..<outW {
          var sum = 0
          for dy in 0..<factor {
            let row = luma + (y * factor + dy) * stride + x * factor
            for dx in 0..<factor { sum += Int(row[dx]) }
          }
          out[y * outW + x] = UInt8(sum / area)
        }
      }
      waiter.done((width: outW, height: outH, luma: Data(out)))
    }
  }

  /// Switches the shuttle model (TrackNetV3 on the Neural Engine) on or off. See ShuttleModel.swift.
  func setShuttleModel(enabled: Bool) {
    shuttleModel.onWindow = { [weak self] frames, ms in
      guard let self, let callback = self.onShuttleModel else { return }
      let list: [[String: Any]] = frames.map { f in
        var d: [String: Any] = ["t": f.t]
        if self.lensActive { d["z"] = self.zoomAt(f.t) }
        if let x = f.x, let y = f.y { d["x"] = x; d["y"] = y }
        return d
      }
      callback(["frames": list, "predictMs": ms])
    }
    shuttleModel.setEnabled(enabled)
  }

  func shuttleModelStatus() -> [String: Any] { shuttleModel.status() }

  func setShuttleModelCrop(x: Double, y: Double, w: Double, h: Double) { shuttleModel.setCrop(x: x, y: y, w: w, h: h) }

  func setShuttleModelFull(_ full: Bool) { shuttleModel.setFullFrame(full) }

  /// Offers the model about 60 frames a second, which is what it was shown in testing: every second frame of a 120 fps camera.
  private func shuttleModelIfDue(_ pixelBuffer: CVPixelBuffer, time: CMTime) {
    modelFrame += 1
    let every = cameraFps >= 100 ? 2 : 1
    guard modelFrame % every == 0 else { return }
    shuttleModel.push(pixelBuffer, time: CMTimeGetSeconds(time))
  }

  /// Runs the shuttle tracker on about every second camera frame, off the camera's own queue.
  private func shuttleIfDue(_ pixelBuffer: CVPixelBuffer, time: CMTime) {
    shuttleFrame += 1
    guard shuttleFrame % 2 == 0 else { return }
    shuttleLock.lock()
    let roi = viewROI(shuttleROI)
    let due = roi != nil && !shuttleBusy
    if due { shuttleBusy = true }
    shuttleLock.unlock()
    guard due, let roi else { return }

    let t = CMTimeGetSeconds(time)
    shuttleQueue.async {
      defer {
        self.shuttleLock.lock()
        self.shuttleBusy = false
        self.shuttleLock.unlock()
      }
      CVPixelBufferLockBaseAddress(pixelBuffer, .readOnly)
      defer { CVPixelBufferUnlockBaseAddress(pixelBuffer, .readOnly) }
      guard CVPixelBufferGetPlaneCount(pixelBuffer) > 0, let base = CVPixelBufferGetBaseAddressOfPlane(pixelBuffer, 0) else { return }
      let fw = CVPixelBufferGetWidthOfPlane(pixelBuffer, 0)
      let fh = CVPixelBufferGetHeightOfPlane(pixelBuffer, 0)
      let stride = CVPixelBufferGetBytesPerRowOfPlane(pixelBuffer, 0)
      let x0 = max(0, min(fw - 16, Int(roi.minX * CGFloat(fw))))
      let y0 = max(0, min(fh - 16, Int(roi.minY * CGFloat(fh))))
      let w = max(16, min(fw - x0, Int(roi.width * CGFloat(fw))))
      let h = max(16, min(fh - y0, Int(roi.height * CGFloat(fh))))

      // players, as boxes in the pixels of the watched area. A detection older than a moment ago is not trusted.
      self.detectLock.lock()
      let seen = CACurrentMediaTime() - self.peopleAt < 0.6 ? self.people : []
      self.detectLock.unlock()
      let masks = seen.map { p -> CGRect in
        let box = CGRect(x: p.minX * CGFloat(fw) - CGFloat(x0), y: p.minY * CGFloat(fh) - CGFloat(y0), width: p.width * CGFloat(fw), height: p.height * CGFloat(fh))
        return playerMask(box, boundsW: CGFloat(w), boundsH: CGFloat(h))
      }

      let result = self.shuttleTracker.update(plane: base.assumingMemoryBound(to: UInt8.self), stride: stride, x0: x0, y0: y0, w: w, h: h, t: t, masks: masks)
      self.bump {
        self.shuttleStats.frames += 1
        if !result.candidates.isEmpty { self.shuttleStats.withCandidates += 1 }
        if result.track?.confirmed == true && result.track?.misses == 0 { self.shuttleStats.confirmed += 1 }
        if result.shaky { self.shuttleStats.shaky += 1 }
        self.shuttleStats.lastCandidates = result.candidates.count
      }
      self.writeShuttleLog(result, t: t, frame: (fw, fh), origin: (x0, y0))

      // tell JavaScript about the track at most 30 times a second
      if t - self.lastShuttleEmit >= 1.0 / 30, let onShuttle = self.onShuttle {
        self.lastShuttleEmit = t
        var payload: [String: Any] = [
          "t": t,
          "z": self.zoomAt(t),
          "candidates": result.candidates.count,
          "shaky": result.shaky,
        ]
        if let tr = result.track, tr.confirmed {
          // frame fractions, and fractions per second
          payload["x"] = (Double(x0) + tr.x) / Double(fw)
          payload["y"] = (Double(y0) + tr.y) / Double(fh)
          payload["vx"] = tr.vx / Double(fw)
          payload["vy"] = tr.vy / Double(fh)
          payload["misses"] = tr.misses
          payload["tTrack"] = tr.t
        }
        onShuttle(payload)
      }
    }
  }

  private func writeShuttleLog(_ r: ShuttleResult, t: Double, frame: (Int, Int), origin: (Int, Int)) {
    guard shuttleLog != nil else { return }
    func f(_ v: Double) -> String { String(format: "%.1f", v) }
    var cols = ["\(String(format: "%.4f", t))", "\(frame.0)", "\(frame.1)", String(format: "%.5f", r.activeFraction), r.shaky ? "1" : "0", "\(r.candidates.count)"]
    for i in 0..<3 {
      if i < r.candidates.count {
        let c = r.candidates[i]
        cols += [f(c.x + Double(origin.0)), f(c.y + Double(origin.1)), "\(c.area)"]
      } else {
        cols += ["", "", ""]
      }
    }
    if let tr = r.track, tr.confirmed {
      cols += ["1", f(tr.x + Double(origin.0)), f(tr.y + Double(origin.1)), f(tr.vx), f(tr.vy)]
    } else {
      cols += ["0", "", "", "", ""]
    }
    shuttleLogBuffer += cols.joined(separator: ",") + "\n"
    if t - lastLogFlush >= 1 {
      lastLogFlush = t
      shuttleLog?.write(Data(shuttleLogBuffer.utf8))
      shuttleLogBuffer = ""
    }
  }

  // MARK: recording

  func startRecording(url: URL, outputFps: Double, width: Int, height: Int, bitRate: Int, analysisURL: URL? = nil) {
    bump { pushes = 0; decoded = 0; failed = 0; composited = 0; withOverlay = 0; lastProblem = "" }
    videoQueue.async {
      self.recordingURL = url
      self.outputFps = outputFps > 0 ? outputFps : 60
      self.outputWidth = width > 0 ? width : 1920
      self.outputHeight = height > 0 ? height : 1080
      self.outputBitRate = bitRate > 0 ? bitRate : 14_000_000
      self.nextKeep = -Double.infinity
      self.analysisURL = analysisURL
      self.analysisNext = -Double.infinity
      self.state = .armed
    }
  }

  /// Finishes the clean analysis copy, if there is one. It is optional: if it failed, whatever was written is kept, or nothing.
  private func finishAnalysis(_ done: @escaping (URL?) -> Void) {
    guard let w = analysisWriter else { done(nil); return }
    let url = w.outputURL
    audioLock.lock()
    let analysisAudio = analysisAudioInput
    analysisAudioInput = nil
    analysisAudioWriter = nil
    audioLock.unlock()
    analysisAudio?.markAsFinished()
    analysisInput?.markAsFinished()
    analysisWriter = nil
    analysisInput = nil
    analysisAdaptor = nil
    analysisURL = nil
    if w.status == .writing {
      w.finishWriting { done(FileManager.default.fileExists(atPath: url.path) ? url : nil) }
    } else {
      done(FileManager.default.fileExists(atPath: url.path) ? url : nil)
    }
  }

  /// Completes with the finished video, the clean analysis copy (nil if none was asked for or it failed), and an error if the video failed.
  func stopRecording(completion: @escaping (URL?, URL?, Error?) -> Void) {
    videoQueue.async {
      if self.state != .recording, let failedWriter = self.writer, failedWriter.status == .failed {
        // The file is written in pieces, so what was saved before the failure can still be played.
        let url = failedWriter.outputURL
        self.writer = nil; self.videoInput = nil; self.audioInput = nil; self.adaptor = nil
        self.state = .idle
        self.finishAnalysis { analysis in
          completion(FileManager.default.fileExists(atPath: url.path) ? url : nil, analysis, nil)
        }
        return
      }
      guard self.state == .recording, let writer = self.writer else {
        self.state = .idle
        self.finishAnalysis { analysis in completion(nil, analysis, nil) }
        return
      }
      self.state = .stopping
      self.audioLock.lock()
      self.audioOpen = false
      self.audioLock.unlock()
      self.videoInput?.markAsFinished()
      self.audioInput?.markAsFinished()
      writer.finishWriting {
        let url = writer.outputURL
        var error: Error? = writer.status == .completed ? nil : writer.error
        if error != nil, FileManager.default.fileExists(atPath: url.path) {
          // The file is written in pieces, so what was saved before the failure can still be played.
          NSLog("RallyCam: finishing failed (\(CaptureController.describe(error))), keeping what was written")
          error = nil
        }
        self.videoQueue.async {
          self.writer = nil
          self.videoInput = nil
          self.audioInput = nil
          self.adaptor = nil
          self.state = .idle
          self.finishAnalysis { analysis in completion(error == nil ? url : nil, analysis, error) }
        }
      }
    }
  }

  /// Opens the file when the first frame after "start" arrives, so it has the real frame size and start time.
  private func openWriter(width: Int, height: Int, firstTime: CMTime) {
    guard let url = recordingURL else { state = .idle; return }
    do {
      try? FileManager.default.removeItem(at: url)
      let w = try AVAssetWriter(outputURL: url, fileType: .mp4)
      // Write the file in pieces, so a game that is cut off (app killed, battery died) can still be played up to that moment.
      w.movieFragmentInterval = CMTime(seconds: 5, preferredTimescale: 600)
      // `width` and `height` are the camera frame. The file may be smaller (see the quality setting).
      let v = AVAssetWriterInput(mediaType: .video, outputSettings: [
        AVVideoCodecKey: AVVideoCodecType.h264,
        AVVideoWidthKey: outputWidth,
        AVVideoHeightKey: outputHeight,
        AVVideoCompressionPropertiesKey: [
          AVVideoAverageBitRateKey: outputBitRate,
          AVVideoProfileLevelKey: AVVideoProfileLevelH264HighAutoLevel,
          // No B-frames: frames are written in the order they arrive, which is simpler for the live encoder
          AVVideoAllowFrameReorderingKey: false,
          AVVideoExpectedSourceFrameRateKey: Int(outputFps),
        ],
      ])
      v.expectsMediaDataInRealTime = true
      let a = AVPixelBufferAdaptorFactory.make(for: v, width: outputWidth, height: outputHeight)
      guard w.canAdd(v) else { throw CaptureError.setup("cannot add the video input") }
      w.add(v)

      var audio: AVAssetWriterInput?
      var audioSettings: [String: Any]?
      if session.outputs.contains(audioOutput) {
        var settings = audioOutput.recommendedAudioSettingsForAssetWriter(writingTo: .mp4) as? [String: Any]
        if settings == nil || settings?.isEmpty == true {
          // Uncompressed audio cannot go in an .mp4, so ask for AAC explicitly
          settings = [
            AVFormatIDKey: kAudioFormatMPEG4AAC,
            AVNumberOfChannelsKey: 1,
            AVSampleRateKey: 44100,
            AVEncoderBitRateKey: 96_000,
          ]
        }
        NSLog("RallyCam: audio writer settings \(String(describing: settings))")
        let input = AVAssetWriterInput(mediaType: .audio, outputSettings: settings)
        input.expectsMediaDataInRealTime = true
        if w.canAdd(input) { w.add(input); audio = input; audioSettings = settings } else { NSLog("RallyCam: the video file cannot take the audio input") }
      }

      guard w.startWriting() else { throw CaptureError.setup(w.error?.localizedDescription ?? "cannot start writing") }
      w.startSession(atSourceTime: firstTime)
      writer = w
      videoInput = v
      adaptor = a
      audioLock.lock()
      audioInput = audio
      sessionStart = firstTime
      audioOpen = audio != nil
      audioLock.unlock()
      openAnalysisWriter(cameraWidth: width, cameraHeight: height, firstTime: firstTime, audioSettings: audioSettings)
      lastVideoPts = -Double.infinity
      videoWritten = 0
      firstPts = CMTimeGetSeconds(firstTime)
      audioLock.lock(); lastAudioPts = -Double.infinity; audioRejected = 0; audioLock.unlock()
      state = .recording
    } catch {
      state = .idle
      onError?("Recording could not start: \(error.localizedDescription)")
    }
  }

  /// Opens the clean copy next to the main video. A failure here is only logged: the game video matters more.
  /// `audioSettings` are the main video's: the copy gets the same sound, so the hit finder and the analysis video can use it.
  private func openAnalysisWriter(cameraWidth: Int, cameraHeight: Int, firstTime: CMTime, audioSettings: [String: Any]?) {
    guard let url = analysisURL else { return }
    do {
      try? FileManager.default.removeItem(at: url)
      let w = try AVAssetWriter(outputURL: url, fileType: .mp4)
      w.movieFragmentInterval = CMTime(seconds: 5, preferredTimescale: 600)
      let width = CaptureController.analysisWidth
      var height = Int((Double(width) * Double(cameraHeight) / Double(max(1, cameraWidth))).rounded())
      height -= height % 2
      let input = AVAssetWriterInput(mediaType: .video, outputSettings: [
        AVVideoCodecKey: AVVideoCodecType.h264,
        AVVideoWidthKey: width,
        AVVideoHeightKey: height,
        AVVideoCompressionPropertiesKey: [
          AVVideoAverageBitRateKey: CaptureController.analysisBitRate,
          AVVideoProfileLevelKey: AVVideoProfileLevelH264HighAutoLevel,
          AVVideoAllowFrameReorderingKey: false,
          AVVideoExpectedSourceFrameRateKey: Int(CaptureController.analysisFps),
        ],
      ])
      input.expectsMediaDataInRealTime = true
      let adaptor = AVPixelBufferAdaptorFactory.make(for: input, width: width, height: height)
      guard w.canAdd(input) else { throw CaptureError.setup("cannot add the analysis input") }
      w.add(input)
      var sound: AVAssetWriterInput?
      if let audioSettings {
        let a = AVAssetWriterInput(mediaType: .audio, outputSettings: audioSettings)
        a.expectsMediaDataInRealTime = true
        if w.canAdd(a) { w.add(a); sound = a } else { NSLog("RallyCam: the analysis copy cannot take the sound; it is picture only") }
      }
      guard w.startWriting() else { throw CaptureError.setup(w.error?.localizedDescription ?? "cannot start the analysis copy") }
      w.startSession(atSourceTime: firstTime)
      analysisWriter = w
      analysisInput = input
      analysisAdaptor = adaptor
      lastAnalysisPts = -Double.infinity
      audioLock.lock()
      analysisAudioInput = sound
      analysisAudioWriter = sound != nil ? w : nil
      lastAnalysisAudioPts = -Double.infinity
      audioLock.unlock()
    } catch {
      NSLog("RallyCam: the clean analysis copy could not be started: \(error.localizedDescription)")
      analysisWriter = nil
      analysisURL = nil
    }
  }

  /// Writes one camera frame, scaled down and with no overlay, to the analysis copy.
  private func appendAnalysis(_ pixelBuffer: CVPixelBuffer, time: CMTime) {
    guard let w = analysisWriter, let input = analysisInput, let adaptor = analysisAdaptor else { return }
    if w.status == .failed {
      NSLog("RallyCam: the analysis copy stopped: \(CaptureController.describe(w.error))")
      return
    }
    guard w.status == .writing, input.isReadyForMoreMediaData, let pool = adaptor.pixelBufferPool else { return }
    let seconds = CMTimeGetSeconds(time)
    guard seconds > lastAnalysisPts else { return }
    var created: CVPixelBuffer?
    CVPixelBufferPoolCreatePixelBuffer(nil, pool, &created)
    guard let target = created else { return }
    let scale = CGFloat(CVPixelBufferGetWidth(target)) / CGFloat(CVPixelBufferGetWidth(pixelBuffer))
    ciContext.render(CIImage(cvPixelBuffer: pixelBuffer).transformed(by: CGAffineTransform(scaleX: scale, y: scale)), to: target)
    if adaptor.append(target, withPresentationTime: time) { lastAnalysisPts = seconds }
  }

  private func appendVideo(_ pixelBuffer: CVPixelBuffer, time: CMTime) {
    guard let adaptor, let videoInput, videoInput.isReadyForMoreMediaData, let pool = adaptor.pixelBufferPool else { return }
    if let w = writer, w.status == .failed { reportWriterFailure(w); return }
    guard writer?.status == .writing, CMTimeGetSeconds(time) > lastVideoPts else { return }
    var created: CVPixelBuffer?
    CVPixelBufferPoolCreatePixelBuffer(nil, pool, &created)
    guard let target = created else { return }
    var image = CIImage(cvPixelBuffer: pixelBuffer)
    let sourceWidth = CGFloat(CVPixelBufferGetWidth(pixelBuffer))
    let sourceHeight = CGFloat(CVPixelBufferGetHeight(pixelBuffer))
    let overlay = currentOverlay()
    if framingActive {
      // Auto-framing crop: draw what belongs to the picture on the whole 4K frame, cut the window out and scale it to the size of the file,
      // then draw the score, cards and court map on top at the size of the file.
      overlayLock.lock()
      let world = worldOverlayImage
      overlayLock.unlock()
      if let world { image = world.composited(over: image) }
      let win = currentWindow(at: CMTimeGetSeconds(time))
      let cw = CGFloat(win.w) * sourceWidth
      let ch = CGFloat(win.w) * sourceHeight
      let rect = CGRect(x: CGFloat(win.cx - win.w / 2) * sourceWidth, y: sourceHeight - CGFloat(win.cy - win.w / 2) * sourceHeight - ch, width: cw, height: ch)   // Core Image has its origin at the bottom left
      image = image.cropped(to: rect)
        .transformed(by: CGAffineTransform(translationX: -rect.minX, y: -rect.minY))
        .transformed(by: CGAffineTransform(scaleX: CGFloat(outputWidth) / cw, y: CGFloat(outputHeight) / ch))
      if let overlay { image = overlay.composited(over: image) }
    } else if lensActive {
      // Lens zoom: the frame is already the zoomed picture. The picture's items (made for the full picture, at twice the frame size) are scaled by this
      // frame's zoom about the centre, then the screen's items go on top, then everything is scaled to the size of the file.
      overlayLock.lock()
      let world = worldOverlayImage
      overlayLock.unlock()
      if let world {
        let z = CGFloat(zoomAt(CMTimeGetSeconds(time)))
        let move = CGAffineTransform(scaleX: z / 2, y: z / 2).concatenating(CGAffineTransform(translationX: sourceWidth / 2 * (1 - z), y: sourceHeight / 2 * (1 - z)))
        image = world.transformed(by: move).composited(over: image).cropped(to: CGRect(x: 0, y: 0, width: sourceWidth, height: sourceHeight))
      }
      if let overlay { image = overlay.composited(over: image) }
      if Int(sourceWidth) != outputWidth || Int(sourceHeight) != outputHeight {
        image = image.transformed(by: CGAffineTransform(scaleX: CGFloat(outputWidth) / sourceWidth, y: CGFloat(outputHeight) / sourceHeight))
      }
    } else {
      if let overlay { image = overlay.composited(over: image) }
      // The overlay is drawn at camera size first, then everything is scaled down to the size of the file.
      if Int(sourceWidth) != outputWidth || Int(sourceHeight) != outputHeight {
        image = image.transformed(by: CGAffineTransform(scaleX: CGFloat(outputWidth) / sourceWidth, y: CGFloat(outputHeight) / sourceHeight))
      }
    }
    ciContext.render(image, to: target)
    let ok = adaptor.append(target, withPresentationTime: time)
    if ok { lastVideoPts = CMTimeGetSeconds(time); videoWritten += 1 }
    bump {
      if ok { composited += 1; if overlay != nil { withOverlay += 1 } } else { lastProblem = "a video frame could not be written" }
    }
    if !ok, let w = writer, w.status == .failed { reportWriterFailure(w) }
  }

  /// Most often the phone is out of space, or the encoder gave up. Stop writing and say why, instead of pretending to record.
  private func reportWriterFailure(_ w: AVAssetWriter) {
    guard state == .recording else { return }
    state = .idle
    audioLock.lock(); let aPts = lastAudioPts; let aBad = audioRejected; audioLock.unlock()
    let context = String(format: "after %.1fs, %ld frames, last video %.2fs, last audio %.2fs, audio refused %ld", lastVideoPts - firstPts, videoWritten, lastVideoPts - firstPts, aPts - firstPts, aBad)
    let detail = CaptureController.describe(w.error) + ", " + context
    NSLog("RallyCam: writer failed: \(detail)")
    onError?("The video stopped saving (\(detail)). The score is still kept.")
  }
}

extension CaptureController {
  /// Average colour of a person's torso as (luma, blue chroma, red chroma), 0 to 255. `box` is normalised to the picture, origin bottom left.
  static func torsoColour(of buffer: CVPixelBuffer, box b: CGRect) -> (Double, Double, Double)? {
    guard let base = CVPixelBufferGetBaseAddress(buffer) else { return nil }
    let w = CVPixelBufferGetWidth(buffer), h = CVPixelBufferGetHeight(buffer)
    let stride = CVPixelBufferGetBytesPerRow(buffer)
    // the middle of the box, from just below the head to the waist
    let x0 = max(0, Int((b.minX + 0.25 * b.width) * CGFloat(w))), x1 = min(w - 1, Int((b.maxX - 0.25 * b.width) * CGFloat(w)))
    let top = (1 - b.maxY) * CGFloat(h)
    let y0 = max(0, Int(top + 0.2 * b.height * CGFloat(h))), y1 = min(h - 1, Int(top + 0.55 * b.height * CGFloat(h)))
    if x1 <= x0 || y1 <= y0 { return nil }
    var r = 0.0, g = 0.0, bl = 0.0, n = 0.0
    for y in Swift.stride(from: y0, through: y1, by: 2) {
      let row = base.advanced(by: y * stride).assumingMemoryBound(to: UInt8.self)
      for x in Swift.stride(from: x0, through: x1, by: 2) {
        bl += Double(row[x * 4]); g += Double(row[x * 4 + 1]); r += Double(row[x * 4 + 2]); n += 1   // BGRA
      }
    }
    if n == 0 { return nil }
    r /= n; g /= n; bl /= n
    return (0.299 * r + 0.587 * g + 0.114 * bl, 128 - 0.168736 * r - 0.331264 * g + 0.5 * bl, 128 + 0.5 * r - 0.418688 * g - 0.081312 * bl)
  }

  /// The error with its code and the error underneath it, for example "AVFoundationErrorDomain -11800 / NSOSStatusErrorDomain -12780, 3.2 GB free".
  static func describe(_ error: Error?) -> String {
    guard let ns = error as NSError? else { return "unknown reason" }
    var text = "\(ns.domain) \(ns.code)"
    if let inner = ns.userInfo[NSUnderlyingErrorKey] as? NSError { text += " / \(inner.domain) \(inner.code)" }
    if let free = try? URL(fileURLWithPath: NSHomeDirectory()).resourceValues(forKeys: [.volumeAvailableCapacityForImportantUsageKey]).volumeAvailableCapacityForImportantUsage {
      text += String(format: ", %.1f GB free", Double(free) / 1_000_000_000)
    }
    return text
  }

  /// Average brightness (0 to 255) of a camera frame, from a coarse grid of the luma plane. Near 0 means the picture is black.
  static func brightness(of buffer: CVPixelBuffer) -> Int {
    CVPixelBufferLockBaseAddress(buffer, .readOnly)
    defer { CVPixelBufferUnlockBaseAddress(buffer, .readOnly) }
    guard CVPixelBufferGetPlaneCount(buffer) > 0, let base = CVPixelBufferGetBaseAddressOfPlane(buffer, 0) else { return -1 }
    let width = CVPixelBufferGetWidthOfPlane(buffer, 0)
    let height = CVPixelBufferGetHeightOfPlane(buffer, 0)
    let stride = CVPixelBufferGetBytesPerRowOfPlane(buffer, 0)
    var total = 0
    var count = 0
    for gy in 0..<9 {
      for gx in 0..<16 {
        let x = (gx * 2 + 1) * width / 32
        let y = (gy * 2 + 1) * height / 18
        total += Int(base.load(fromByteOffset: y * stride + x, as: UInt8.self))
        count += 1
      }
    }
    return count > 0 ? total / count : -1
  }

  /// Loudest sample in an audio buffer, 0 to 1.
  static func peak(of sample: CMSampleBuffer) -> Float {
    guard
      let format = CMSampleBufferGetFormatDescription(sample),
      let asbd = CMAudioFormatDescriptionGetStreamBasicDescription(format)?.pointee,
      let block = CMSampleBufferGetDataBuffer(sample)
    else { return 0 }
    var length = 0
    var pointer: UnsafeMutablePointer<Int8>?
    guard CMBlockBufferGetDataPointer(block, atOffset: 0, lengthAtOffsetOut: nil, totalLengthOut: &length, dataPointerOut: &pointer) == kCMBlockBufferNoErr,
          let base = pointer
    else { return 0 }
    var peak: Float = 0
    if asbd.mFormatFlags & kAudioFormatFlagIsFloat != 0 && asbd.mBitsPerChannel == 32 {
      let count = length / 4
      base.withMemoryRebound(to: Float.self, capacity: count) { p in
        for i in 0..<count { peak = max(peak, abs(p[i])) }
      }
    } else if asbd.mBitsPerChannel == 16 {
      let count = length / 2
      base.withMemoryRebound(to: Int16.self, capacity: count) { p in
        for i in 0..<count { peak = max(peak, abs(Float(p[i])) / 32768) }
      }
    }
    return peak
  }
}

/// Small helper so the adaptor settings live in one place.
enum AVPixelBufferAdaptorFactory {
  static func make(for input: AVAssetWriterInput, width: Int, height: Int) -> AVAssetWriterInputPixelBufferAdaptor {
    AVAssetWriterInputPixelBufferAdaptor(
      assetWriterInput: input,
      sourcePixelBufferAttributes: [
        kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA,
        kCVPixelBufferWidthKey as String: width,
        kCVPixelBufferHeightKey as String: height,
        kCVPixelBufferMetalCompatibilityKey as String: true,
      ]
    )
  }
}

extension CaptureController: AVCaptureVideoDataOutputSampleBufferDelegate, AVCaptureAudioDataOutputSampleBufferDelegate {
  func captureOutput(_ output: AVCaptureOutput, didOutput sampleBuffer: CMSampleBuffer, from connection: AVCaptureConnection) {
    if output === audioOutput {
      let peak = CaptureController.peak(of: sampleBuffer)
      bump { audioBuffers += 1; audioPeak = max(audioPeak, peak) }
      audioLock.lock()
      defer { audioLock.unlock() }
      guard audioOpen else { return }
      // audio from before the first video frame is dropped
      let audioPts = CMSampleBufferGetPresentationTimeStamp(sampleBuffer)
      if CMTimeCompare(audioPts, sessionStart) < 0 { return }
      let audioSeconds = CMTimeGetSeconds(audioPts)
      // one out-of-order audio buffer fails the whole file, so skip it
      if let input = audioInput, input.isReadyForMoreMediaData, audioSeconds > lastAudioPts, writer?.status == .writing {
        if input.append(sampleBuffer) { lastAudioPts = audioSeconds } else { audioRejected += 1 }
      }
      // the clean copy gets the same sound (it started at the same moment); a problem there costs only the copy its sound
      if let input = analysisAudioInput, input.isReadyForMoreMediaData, audioSeconds > lastAnalysisAudioPts,
         analysisAudioWriter?.status == .writing {
        if input.append(sampleBuffer) { lastAnalysisAudioPts = audioSeconds }
      }
      return
    }

    guard output === videoOutput, let pixelBuffer = CMSampleBufferGetImageBuffer(sampleBuffer) else { return }
    let pts = CMSampleBufferGetPresentationTimeStamp(sampleBuffer)
    if lensActive, let d = lensDevice { recordZoom(CMTimeGetSeconds(pts), Double(d.videoZoomFactor)) }
    if framesIn % 30 == 0 {
      let measured = CaptureController.brightness(of: pixelBuffer)
      bump { luma = measured }
    }
    bump {
      framesIn += 1
      if framesIn == 1 { NSLog("RallyCam: first camera frame, \(CVPixelBufferGetWidth(pixelBuffer))x\(CVPixelBufferGetHeight(pixelBuffer))") }
    }

    detectIfDue(pixelBuffer)
    poseIfDue(pixelBuffer, time: CMTimeGetSeconds(pts))
    shuttleIfDue(pixelBuffer, time: pts)
    shuttleModelIfDue(pixelBuffer, time: pts)
    WatchBridge.shared.offer(pixelBuffer, time: CMTimeGetSeconds(pts))   // a small picture for the watch, when one is due
    if !stillWaiters.isEmpty { serveStills(pixelBuffer) }

    if state == .armed {
      openWriter(width: CVPixelBufferGetWidth(pixelBuffer), height: CVPixelBufferGetHeight(pixelBuffer), firstTime: pts)
    }
    if state == .recording {
      let seconds = CMTimeGetSeconds(pts)
      // the clean analysis copy keeps 60 frames a second whatever the video's own frame rate is
      if analysisWriter != nil {
        let step = 1.0 / CaptureController.analysisFps
        if analysisNext == -Double.infinity || seconds + 1e-4 >= analysisNext {
          analysisNext = (analysisNext == -Double.infinity || seconds > analysisNext + step) ? seconds + step : analysisNext + step
          appendAnalysis(pixelBuffer, time: pts)
        }
      }
      // keep about `outputFps` frames per second of the 120 the camera delivers
      let interval = 1.0 / outputFps
      if nextKeep != -Double.infinity && seconds + 1e-4 < nextKeep { return }
      nextKeep = (nextKeep == -Double.infinity || seconds > nextKeep + interval) ? seconds + interval : nextKeep + interval
      appendVideo(pixelBuffer, time: pts)
    }
  }
}
