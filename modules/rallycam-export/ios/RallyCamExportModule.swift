import ExpoModulesCore

/// JavaScript side: modules/rallycam-export/src/index.ts
public class RallyCamExportModule: Module {
  private var exporter: OverlayExporter?
  private var analysisExporter: DashboardExporter?
  private var rallyExporter: RallyVideoExporter?

  public func definition() -> ModuleDefinition {
    Name("RallyCamExport")

    Events("onProgress")

    // exportWithOverlay(videoUri, sceneUri, outUri, fps) -> output file uri
    // fps 0 keeps the video's own frame rate. The scene file is the JSON written by src/export/nativeExport.ts.
    AsyncFunction("exportWithOverlay") { (videoUri: String, sceneUri: String, outUri: String, fps: Double, promise: Promise) in
      let exporter = OverlayExporter()
      self.exporter = exporter

      var lastSent = 0.0
      exporter.run(
        videoURL: RallyCamExportModule.url(from: videoUri),
        sceneURL: RallyCamExportModule.url(from: sceneUri),
        outURL: RallyCamExportModule.url(from: outUri),
        fps: fps,
        progress: { [weak self] value in
          // about 20 updates over the whole export is plenty
          if value - lastSent >= 0.05 || value >= 1 {
            lastSent = value
            DispatchQueue.main.async {
              self?.sendEvent("onProgress", ["progress": value])
            }
          }
        },
        completion: { [weak self] result in
          self?.exporter = nil
          switch result {
          case .success(let url):
            promise.resolve(url.absoluteString)
          case .failure(let error):
            let code = (error as? ExportError)?.isCancelled == true ? "ERR_CANCELLED" : "ERR_EXPORT"
            promise.reject(code, error.localizedDescription)
          }
        }
      )
    }

    // exportAnalysis(videoUri, gameUri, outUri, from, to, soundUri) -> { uri, notes }
    // The rally-analysis video (phase C, DashboardExporter.swift). The game file is the JSON of src/export/gameData.ts; from and to
    // are seconds on the video clock (to of 0 means to the end). soundUri ("" for none) is where the sound comes from when the video
    // has none. Progress goes out as onProgress, like exportWithOverlay.
    AsyncFunction("exportAnalysis") { (videoUri: String, gameUri: String, outUri: String, from: Double, to: Double, soundUri: String, promise: Promise) in
      let exporter = DashboardExporter()
      self.analysisExporter = exporter
      var lastSent = 0.0
      exporter.run(
        videoURL: RallyCamExportModule.url(from: videoUri),
        soundURL: soundUri.isEmpty ? nil : RallyCamExportModule.url(from: soundUri),
        gameURL: RallyCamExportModule.url(from: gameUri),
        outURL: RallyCamExportModule.url(from: outUri),
        from: from,
        to: to,
        progress: { [weak self] value in
          if value - lastSent >= 0.01 || value >= 1 || value == 0 {
            lastSent = value
            DispatchQueue.main.async { self?.sendEvent("onProgress", ["progress": value]) }
          }
        },
        completion: { [weak self] result in
          self?.analysisExporter = nil
          switch result {
          case .success(let r):
            promise.resolve(["uri": r.url.absoluteString, "notes": r.notes])
          case .failure(let error):
            let code = (error as? ExportError)?.isCancelled == true ? "ERR_CANCELLED" : "ERR_EXPORT"
            promise.reject(code, error.localizedDescription)
          }
        }
      )
    }

    // exportRallies(videoUri, gameUri, outUri, optionsJson, mark) -> { uri, clips, seconds, skipped, heardSound }
    // The rally-only video ({"mode":"rallies"}) or the highlights ({"mode":"highlights","longest":5,"picked":[3,7]}), with the
    // RallyCam mark when `mark` is true (RallyVideoExporter.swift). Progress goes out as onProgress.
    AsyncFunction("exportRallies") { (videoUri: String, gameUri: String, outUri: String, optionsJson: String, mark: Bool, promise: Promise) in
      let exporter = RallyVideoExporter()
      self.rallyExporter = exporter
      var lastSent = -1.0
      exporter.run(
        videoURL: RallyCamExportModule.url(from: videoUri),
        gameURL: RallyCamExportModule.url(from: gameUri),
        outURL: RallyCamExportModule.url(from: outUri),
        optionsJson: optionsJson,
        mark: mark,
        progress: { [weak self] value in
          if value - lastSent >= 0.01 || value >= 1 {
            lastSent = value
            DispatchQueue.main.async { self?.sendEvent("onProgress", ["progress": value]) }
          }
        },
        completion: { [weak self] result in
          self?.rallyExporter = nil
          switch result {
          case .success(let r):
            promise.resolve(["uri": r.url.absoluteString, "clips": r.clips, "seconds": r.seconds, "skipped": r.skipped, "heardSound": r.heardSound])
          case .failure(let error):
            let code = (error as? ExportError)?.isCancelled == true ? "ERR_CANCELLED" : "ERR_EXPORT"
            promise.reject(code, error.localizedDescription)
          }
        }
      )
    }

    Function("cancelExport") {
      self.exporter?.cancel()
      self.analysisExporter?.cancel()
      self.rallyExporter?.cancel()
    }
  }

  /// Accepts both "file:///..." and plain paths.
  private static func url(from string: String) -> URL {
    if let url = URL(string: string), url.scheme != nil { return url }
    return URL(fileURLWithPath: string)
  }
}
