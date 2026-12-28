import AVFoundation
import ExpoModulesCore
import UIKit

/// Camera preview. The camera itself is owned by CaptureController, so the view only displays its session.
public class RallyCamCapturePreview: ExpoView {
  private let previewLayer = AVCaptureVideoPreviewLayer()

  public required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    clipsToBounds = true
    previewLayer.session = CaptureController.shared.session
    previewLayer.videoGravity = .resizeAspectFill   // fills the screen, like the overlay's "cover" maths assumes
    layer.addSublayer(previewLayer)
    NotificationCenter.default.addObserver(self, selector: #selector(cameraChanged), name: CaptureController.cameraChanged, object: nil)
  }

  @objc private func cameraChanged() { turnLandscape(); setNeedsLayout() }

  deinit { NotificationCenter.default.removeObserver(self) }

  private func turnLandscape() {
    if let connection = previewLayer.connection, connection.isVideoOrientationSupported {
      connection.videoOrientation = CaptureController.currentVideoOrientation()
    }
  }

  public override func layoutSubviews() {
    super.layoutSubviews()
    previewLayer.frame = bounds
    turnLandscape()
    CaptureController.shared.refreshOrientation()
  }
}

/// JavaScript side: modules/rallycam-export/src/capture.ts
public class RallyCamCaptureModule: Module {
  public func definition() -> ModuleDefinition {
    Name("RallyCamCapture")

    Events("onDetections", "onError", "onInterruption", "onPressure", "onShuttle", "onShuttleModel", "onPose", "onWatchCommand")

    OnCreate {
      let controller = CaptureController.shared
      controller.onDetections = { [weak self] boxes in
        DispatchQueue.main.async { self?.sendEvent("onDetections", ["boxes": boxes]) }
      }
      controller.onError = { [weak self] message in
        DispatchQueue.main.async { self?.sendEvent("onError", ["message": message]) }
      }
      controller.onInterruption = { [weak self] interrupted, reason in
        DispatchQueue.main.async { self?.sendEvent("onInterruption", ["interrupted": interrupted, "reason": reason]) }
      }
      controller.onPose = { [weak self] poses in
        DispatchQueue.main.async { self?.sendEvent("onPose", ["poses": poses]) }
      }
      controller.onShuttle = { [weak self] payload in
        DispatchQueue.main.async { self?.sendEvent("onShuttle", payload) }
      }
      controller.onShuttleModel = { [weak self] payload in
        DispatchQueue.main.async { self?.sendEvent("onShuttleModel", payload) }
      }
      controller.onPressure = { [weak self] level in
        DispatchQueue.main.async { self?.sendEvent("onPressure", ["level": level]) }
      }
      // The watch app: its button presses come in as events, and it is sent a picture and the state of the game (see WatchBridge.swift)
      WatchBridge.shared.onCommand = { [weak self] message in
        var payload: [String: Any] = [:]
        if let command = message["command"] as? String { payload["command"] = command }
        if let side = message["side"] as? String { payload["side"] = side }
        // which point a confirm or swap was for (a number from the watch)
        if let index = message["index"] as? Int { payload["index"] = index }
        DispatchQueue.main.async { self?.sendEvent("onWatchCommand", payload) }
      }
      WatchBridge.shared.start()
    }

    // Starts the camera. Resolves with the frame rate and size it really settled on.
    AsyncFunction("startSession") { (targetFps: Int, lens: String, promise: Promise) in
      CaptureController.shared.start(targetFps: targetFps, lens: lens) { result in
        switch result {
        case .success(let info):
          promise.resolve(["fps": info.fps, "width": info.width, "height": info.height, "lens": info.lens, "framing": info.framing, "lensWideRatio": info.lensWideRatio, "framingNote": info.framingNote])
        case .failure(let error):
          promise.reject("ERR_CAPTURE", error.localizedDescription)
        }
      }
    }

    // Auto-framing. setFramingMode ("off" | "crop" | "lens") before startSession; setFramingTarget while it runs ("crop" cuts a window; "lens" zooms the real lens).
    Function("setFramingMode") { (mode: String) in
      CaptureController.shared.setFramingMode(mode)
    }
    Function("setFramingTarget") { (mode: String, cx: Double, cy: Double, w: Double) in
      if mode == "crop" { CaptureController.shared.setFramingTarget(cx: cx, cy: cy, w: w) }
      else if mode == "lens" { CaptureController.shared.setLensTarget(w: w) }
    }

    // What auto-framing the phone can do: { cropFps: most frames a second at 4K on the ultra-wide camera (0 = no 4K), lens: a camera joining the ultra-wide and wide lenses exists }.
    Function("getFramingSupport") { () -> [String: Any] in
      CaptureController.shared.framingSupport()
    }

    // The lenses this phone has: "ultra-wide", "wide", "tele".
    Function("getLenses") { () -> [String] in
      CaptureController.shared.availableLenses()
    }

    // Changes lens while the camera is running (not while recording). Resolves with the frame rate and lens now in use.
    AsyncFunction("setLens") { (lens: String, targetFps: Int, promise: Promise) in
      CaptureController.shared.switchLens(lens, targetFps: targetFps) { result in
        switch result {
        case .success(let info):
          promise.resolve(["fps": info.fps, "width": info.width, "height": info.height, "lens": info.lens])
        case .failure(let error):
          promise.reject("ERR_LENS", error.localizedDescription)
        }
      }
    }

    AsyncFunction("stopSession") { (promise: Promise) in
      CaptureController.shared.stop { promise.resolve(nil) }
    }

    // Starts writing a video at the next frame. The file has outputFps frames per second, is width x height, and about bitRate bits per second.
    // analysisUri, when given, is a second file that gets a clean (no overlay), smaller copy of the picture for analysing the game afterwards.
    Function("startRecording") { (uri: String, outputFps: Double, width: Int, height: Int, bitRate: Int, analysisUri: String?) in
      func fileURL(_ s: String) -> URL { URL(string: s).flatMap { $0.scheme != nil ? $0 : nil } ?? URL(fileURLWithPath: s) }
      CaptureController.shared.startRecording(url: fileURL(uri), outputFps: outputFps, width: width, height: height, bitRate: bitRate, analysisURL: analysisUri.map(fileURL))
    }

    // Resolves with the finished file's uri (overlay included) and the clean analysis copy's uri, each null if there is none.
    AsyncFunction("stopRecording") { (promise: Promise) in
      CaptureController.shared.stopRecording { url, analysis, error in
        if let error {
          promise.reject("ERR_RECORDING", error.localizedDescription)
        } else {
          promise.resolve(["uri": url?.absoluteString ?? NSNull(), "analysisUri": analysis?.absoluteString ?? NSNull()] as [String: Any])
        }
      }
    }

    // The overlay to draw on every frame from now on (a scene file as JSON, see src/export/ass.ts buildLiveScene).
    Function("setOverlay") { (json: String) in
      CaptureController.shared.setOverlay(json: json)
    }

    // Counters for the on-screen diagnostics: pushes, decoded, failed, framesWritten, framesWithOverlay, lastProblem.
    Function("getStatus") { () -> [String: Any] in
      CaptureController.shared.status()
    }

    // Experimental shuttle tracking. The area is as fractions of the frame. enabled false turns it off.
    Function("setShuttle") { (enabled: Bool, x: Double, y: Double, w: Double, h: Double) in
      CaptureController.shared.setShuttle(roi: enabled ? CGRect(x: x, y: y, width: w, height: h) : nil)
    }

    // The next camera frame as a grey picture, for finding the court lines. Resolves with { width, height, data (base64) }.
    AsyncFunction("grabStill") { (maxWidth: Int, promise: Promise) in
      CaptureController.shared.requestStill(maxWidth: maxWidth) { still in
        if let still {
          promise.resolve(["width": still.width, "height": still.height, "data": still.luma.base64EncodedString()])
        } else {
          promise.reject("ERR_STILL", "No camera picture arrived")
        }
      }
    }

    // The shuttle model (TrackNetV3 on the Neural Engine). It reports positions with the onShuttleModel event, 8 frames at a time.
    // Body pose of the players nearest the shuttle, a few times a second (onPose events). x and y are where the shuttle is (frame fractions); NaN when not seen.
    Function("setPose") { (enabled: Bool) in
      CaptureController.shared.setPose(enabled: enabled)
    }
    Function("setPoseFocus") { (x: Double, y: Double) in
      CaptureController.shared.setPoseFocus(x.isNaN || y.isNaN ? nil : CGPoint(x: x, y: y))
    }

    Function("setShuttleModel") { (enabled: Bool) in
      CaptureController.shared.setShuttleModel(enabled: enabled)
    }

    // The part of the frame the shuttle model looks at (fractions, top left origin); all zeros means the whole frame.
    Function("setShuttleModelCrop") { (x: Double, y: Double, w: Double, h: Double) in
      CaptureController.shared.setShuttleModelCrop(x: x, y: y, w: w, h: h)
    }

    Function("setShuttleModelFull") { (full: Bool) in
      CaptureController.shared.setShuttleModelFull(full)
    }

    // { state: off | loading | ready | missing | failed, problem, framesSeen, framesDropped, windows, windowsDropped, detections, predictMs }
    // The watch app: whether to send it pictures, the state of the game as JSON text, and whether a watch is paired and reachable.
    Function("setWatchPreview") { (on: Bool) in
      WatchBridge.shared.setPreview(on)
    }

    Function("sendWatchState") { (json: String) in
      WatchBridge.shared.sendState(json)
    }

    Function("getWatchStatus") { () -> [String: Any] in
      WatchBridge.shared.status()
    }

    Function("getShuttleModelStatus") { () -> [String: Any] in
      CaptureController.shared.shuttleModelStatus()
    }

    Function("startShuttleLog") { (uri: String) in
      let url = URL(string: uri).flatMap { $0.scheme != nil ? $0 : nil } ?? URL(fileURLWithPath: uri)
      CaptureController.shared.startShuttleLog(url: url)
    }

    Function("stopShuttleLog") {
      CaptureController.shared.stopShuttleLog()
    }

    Function("getShuttleStatus") { () -> [String: Any] in
      CaptureController.shared.shuttleStatus()
    }

    // Court area to look for people in, as fractions of the frame. enabled false turns detection off.
    Function("setDetection") { (enabled: Bool, x: Double, y: Double, w: Double, h: Double) in
      CaptureController.shared.setDetection(roi: enabled ? CGRect(x: x, y: y, width: w, height: h) : nil)
    }

    View(RallyCamCapturePreview.self) {}
  }
}
