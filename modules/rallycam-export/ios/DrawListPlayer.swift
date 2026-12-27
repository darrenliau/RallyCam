import CoreGraphics
import UIKit

/// Plays the dashboard's drawing list (src/rallyExport/drawList.ts) with CoreGraphics, following the HTML canvas rules the list was
/// made with. The TypeScript `replayDrawList` is the reference; the op codes and argument counts must match `OP` there.
///
/// Two canvas rules differ from CoreGraphics and are kept by hand: filling or stroking does not use up the path (the dashboard fills
/// a dot and then strokes its ring), so the path is kept here and handed to the context at each fill, stroke or clip; and the fill and
/// stroke colours, font and text alignment are part of save/restore.
final class DrawListPlayer {
  private var strings: [String] = []
  private var colors: [Int: CGColor] = [:]
  private var fonts: [Int: UIFont] = [:]

  private struct State {
    var fill: CGColor = UIColor.black.cgColor
    var stroke: CGColor = UIColor.black.cgColor
    var font: UIFont = .systemFont(ofSize: 10)
    var align = 3 // start
    var baseline = 3 // alphabetic
  }
  private var state = State()
  private var stack: [State] = []
  private var path = CGMutablePath()

  /// Adds the strings a frame handed over (they are numbered on from the ones already here).
  func addStrings(_ joined: String) {
    if joined.isEmpty { return }
    strings.append(contentsOf: joined.components(separatedBy: "\u{0001}"))
  }

  /// `ctx` must be set up so that (0, 0) is the top left and one unit is one dashboard point.
  func play(_ ops: UnsafePointer<Double>, count: Int, into ctx: CGContext) {
    state = State()
    stack.removeAll()
    path = CGMutablePath()
    ctx.saveGState()
    defer { ctx.restoreGState() }
    ctx.setLineDash(phase: 0, lengths: [])
    ctx.setLineWidth(1)
    ctx.setAlpha(1)

    var i = 0
    func a(_ k: Int) -> Double { ops[i + k] }
    func f(_ k: Int) -> CGFloat { CGFloat(ops[i + k]) }
    while i < count {
      let op = Int(ops[i])
      i += 1
      var args = 0
      switch op {
      case 0: // save
        ctx.saveGState(); stack.append(state)
      case 1: // restore
        ctx.restoreGState(); if let s = stack.popLast() { state = s }
      case 2: // beginPath
        path = CGMutablePath()
      case 3: // closePath
        if !path.isEmpty { path.closeSubpath() }
      case 4: // moveTo
        path.move(to: CGPoint(x: f(0), y: f(1))); args = 2
      case 5: // lineTo
        if path.isEmpty { path.move(to: CGPoint(x: f(0), y: f(1))) } else { path.addLine(to: CGPoint(x: f(0), y: f(1))) }
        args = 2
      case 6: // arc (x, y, r, a0, a1), clockwise on screen as on a canvas; with y down that is CoreGraphics' "not clockwise"
        path.addArc(center: CGPoint(x: f(0), y: f(1)), radius: max(0, f(2)), startAngle: f(3), endAngle: f(4), clockwise: false)
        args = 5
      case 7: // rect
        path.addRect(CGRect(x: f(0), y: f(1), width: f(2), height: f(3))); args = 4
      case 8: // fill
        if !path.isEmpty { ctx.setFillColor(state.fill); ctx.addPath(path); ctx.fillPath() }
      case 9: // stroke
        if !path.isEmpty { ctx.setStrokeColor(state.stroke); ctx.addPath(path); ctx.strokePath() }
      case 10: // clip
        if !path.isEmpty { ctx.addPath(path); ctx.clip() }
      case 11: // fillRect
        ctx.setFillColor(state.fill); ctx.fill(CGRect(x: f(0), y: f(1), width: f(2), height: f(3))); args = 4
      case 12: // strokeRect
        ctx.setStrokeColor(state.stroke); ctx.stroke(CGRect(x: f(0), y: f(1), width: f(2), height: f(3))); args = 4
      case 13: // fillText (string, x, y)
        drawText(Int(a(0)), x: f(1), y: f(2), ctx); args = 3
      case 14: // setLineDash (n, then n lengths)
        let n = Int(a(0))
        ctx.setLineDash(phase: 0, lengths: (0..<n).map { CGFloat(ops[i + 1 + $0]) })
        args = 1 + n
      case 20: state.fill = color(Int(a(0))); args = 1
      case 21: state.stroke = color(Int(a(0))); args = 1
      case 22: ctx.setLineWidth(f(0)); args = 1
      case 23: state.font = font(Int(a(0))); args = 1
      case 24: state.align = Int(a(0)); args = 1
      case 25: state.baseline = Int(a(0)); args = 1
      case 26: ctx.setAlpha(f(0)); args = 1
      default:
        return // an op this player does not know: stop rather than draw nonsense
      }
      i += args
    }
  }

  private func string(_ k: Int) -> String { k >= 0 && k < strings.count ? strings[k] : "" }

  /// "#rrggbb" or "rgba(r, g, b, a)".
  private func color(_ k: Int) -> CGColor {
    if let c = colors[k] { return c }
    let s = string(k).trimmingCharacters(in: .whitespaces)
    var c = UIColor.white.cgColor
    if s.hasPrefix("#"), s.count == 7, let v = UInt32(s.dropFirst(), radix: 16) {
      c = UIColor(red: CGFloat((v >> 16) & 0xFF) / 255, green: CGFloat((v >> 8) & 0xFF) / 255, blue: CGFloat(v & 0xFF) / 255, alpha: 1).cgColor
    } else if s.hasPrefix("rgba("), s.hasSuffix(")") {
      let parts = s.dropFirst(5).dropLast().split(separator: ",").compactMap { Double($0.trimmingCharacters(in: .whitespaces)) }
      if parts.count == 4 {
        c = UIColor(red: CGFloat(parts[0]) / 255, green: CGFloat(parts[1]) / 255, blue: CGFloat(parts[2]) / 255, alpha: CGFloat(parts[3])).cgColor
      }
    }
    colors[k] = c
    return c
  }

  /// "bold 11px sans-serif", "9px monospace".
  private func font(_ k: Int) -> UIFont {
    if let f = fonts[k] { return f }
    let s = string(k)
    let words = s.split(separator: " ")
    let size = words.compactMap { w -> Double? in w.hasSuffix("px") ? Double(w.dropLast(2)) : nil }.first ?? 10
    let weight: UIFont.Weight = words.contains("bold") ? .bold : .regular
    let f: UIFont = s.contains("monospace")
      ? .monospacedSystemFont(ofSize: CGFloat(size), weight: weight)
      : .systemFont(ofSize: CGFloat(size), weight: weight)
    fonts[k] = f
    return f
  }

  private func drawText(_ k: Int, x: CGFloat, y: CGFloat, _ ctx: CGContext) {
    let text = string(k) as NSString
    let attributes: [NSAttributedString.Key: Any] = [.font: state.font, .foregroundColor: UIColor(cgColor: state.fill)]
    let size = text.size(withAttributes: attributes)
    var left = x
    switch state.align {
    case 1, 4: left -= size.width // right, end
    case 2: left -= size.width / 2 // center
    default: break // left, start
    }
    // NSString draws with the top of the line at the point; move it so the canvas baseline lands on y
    let f = state.font
    var top = y
    switch state.baseline {
    case 0, 4: break // top, hanging
    case 1: top -= f.lineHeight / 2 // middle
    case 2, 5: top -= f.lineHeight // bottom, ideographic
    default: top -= f.ascender // alphabetic
    }
    UIGraphicsPushContext(ctx)
    text.draw(at: CGPoint(x: left, y: top), withAttributes: attributes)
    UIGraphicsPopContext()
  }
}
