import type { Ctx2D } from './dashboard';

/**
 * The dashboard's drawing calls as a compact list, so code that cannot run the JavaScript canvas can still draw a frame: on the
 * phone, the analysis exporter (modules/rallycam-export/ios/DashboardExporter.swift) runs the dashboard in JavaScriptCore, takes
 * this list for each frame and plays it with CoreGraphics. `replayDrawList` plays it onto any Ctx2D, which is how it is tested.
 *
 * The list is numbers: an op code followed by its arguments. Strings (colours, fonts, text) are numbers into a string table that
 * grows over the whole export; each frame hands over only the strings it added (`takeNewStrings`).
 */
export const OP = {
  save: 0, restore: 1, beginPath: 2, closePath: 3, moveTo: 4, lineTo: 5, arc: 6, rect: 7, fill: 8, stroke: 9, clip: 10,
  fillRect: 11, strokeRect: 12, fillText: 13, setLineDash: 14,
  fillStyle: 20, strokeStyle: 21, lineWidth: 22, font: 23, textAlign: 24, textBaseline: 25, globalAlpha: 26,
} as const;

/** Arguments after each op code (setLineDash: a count, then that many numbers). */
const ARGS: Record<number, number> = {
  [OP.save]: 0, [OP.restore]: 0, [OP.beginPath]: 0, [OP.closePath]: 0, [OP.moveTo]: 2, [OP.lineTo]: 2, [OP.arc]: 5, [OP.rect]: 4,
  [OP.fill]: 0, [OP.stroke]: 0, [OP.clip]: 0, [OP.fillRect]: 4, [OP.strokeRect]: 4, [OP.fillText]: 3,
  [OP.fillStyle]: 1, [OP.strokeStyle]: 1, [OP.lineWidth]: 1, [OP.font]: 1, [OP.textAlign]: 1, [OP.textBaseline]: 1, [OP.globalAlpha]: 1,
};

export const TEXT_ALIGN: Ctx2D['textAlign'][] = ['left', 'right', 'center', 'start', 'end'];
export const TEXT_BASELINE: Ctx2D['textBaseline'][] = ['top', 'middle', 'bottom', 'alphabetic', 'hanging', 'ideographic'];

/** A Ctx2D that records instead of drawing. Reuse one for the whole export: `reset()` before each frame. */
export class DrawListRecorder implements Ctx2D {
  ops = new Float64Array(16384);
  length = 0;
  private strings: string[] = [];
  private index = new Map<string, number>();
  private handedOver = 0;
  private state = { fillStyle: '#000000', strokeStyle: '#000000', lineWidth: 1, font: '10px sans-serif', textAlign: 'start' as Ctx2D['textAlign'], textBaseline: 'alphabetic' as Ctx2D['textBaseline'], globalAlpha: 1 };
  private stack: (typeof this.state)[] = [];

  reset() {
    this.length = 0;
    this.stack = [];
    // each frame starts from the canvas defaults, as a fresh canvas would
    this.state = { fillStyle: '#000000', strokeStyle: '#000000', lineWidth: 1, font: '10px sans-serif', textAlign: 'start', textBaseline: 'alphabetic', globalAlpha: 1 };
  }

  /** The strings added since the last call, in order (their numbers follow on from the ones already handed over). */
  takeNewStrings(): string[] {
    const out = this.strings.slice(this.handedOver);
    this.handedOver = this.strings.length;
    return out;
  }

  /** Every string so far, for a replay that starts from nothing. */
  allStrings(): string[] { return this.strings; }

  private str(s: string): number {
    let i = this.index.get(s);
    if (i === undefined) { i = this.strings.length; this.strings.push(s); this.index.set(s, i); }
    return i;
  }

  private push(...v: number[]) {
    if (this.length + v.length > this.ops.length) {
      const grown = new Float64Array(this.ops.length * 2 + v.length);
      grown.set(this.ops.subarray(0, this.length));
      this.ops = grown;
    }
    for (const x of v) this.ops[this.length++] = x;
  }

  get fillStyle() { return this.state.fillStyle; }
  set fillStyle(v: string) { this.state.fillStyle = v; this.push(OP.fillStyle, this.str(v)); }
  get strokeStyle() { return this.state.strokeStyle; }
  set strokeStyle(v: string) { this.state.strokeStyle = v; this.push(OP.strokeStyle, this.str(v)); }
  get lineWidth() { return this.state.lineWidth; }
  set lineWidth(v: number) { this.state.lineWidth = v; this.push(OP.lineWidth, v); }
  get font() { return this.state.font; }
  set font(v: string) { this.state.font = v; this.push(OP.font, this.str(v)); }
  get textAlign() { return this.state.textAlign; }
  set textAlign(v: Ctx2D['textAlign']) { this.state.textAlign = v; this.push(OP.textAlign, TEXT_ALIGN.indexOf(v)); }
  get textBaseline() { return this.state.textBaseline; }
  set textBaseline(v: Ctx2D['textBaseline']) { this.state.textBaseline = v; this.push(OP.textBaseline, TEXT_BASELINE.indexOf(v)); }
  get globalAlpha() { return this.state.globalAlpha; }
  set globalAlpha(v: number) { this.state.globalAlpha = v; this.push(OP.globalAlpha, v); }

  save() { this.stack.push({ ...this.state }); this.push(OP.save); }
  restore() { const s = this.stack.pop(); if (s) this.state = s; this.push(OP.restore); }
  beginPath() { this.push(OP.beginPath); }
  closePath() { this.push(OP.closePath); }
  moveTo(x: number, y: number) { this.push(OP.moveTo, x, y); }
  lineTo(x: number, y: number) { this.push(OP.lineTo, x, y); }
  arc(x: number, y: number, r: number, a0: number, a1: number) { this.push(OP.arc, x, y, r, a0, a1); }
  rect(x: number, y: number, w: number, h: number) { this.push(OP.rect, x, y, w, h); }
  fill() { this.push(OP.fill); }
  stroke() { this.push(OP.stroke); }
  clip() { this.push(OP.clip); }
  fillRect(x: number, y: number, w: number, h: number) { this.push(OP.fillRect, x, y, w, h); }
  strokeRect(x: number, y: number, w: number, h: number) { this.push(OP.strokeRect, x, y, w, h); }
  fillText(text: string, x: number, y: number) { this.push(OP.fillText, this.str(text), x, y); }
  setLineDash(segments: number[]) { this.push(OP.setLineDash, segments.length, ...segments); }
}

/** Plays a recorded list onto a context (the reference for the Swift player). */
export function replayDrawList(ops: ArrayLike<number>, length: number, strings: readonly string[], ctx: Ctx2D): void {
  let i = 0;
  while (i < length) {
    const op = ops[i++];
    const a = (k: number) => ops[i + k];
    switch (op) {
      case OP.save: ctx.save(); break;
      case OP.restore: ctx.restore(); break;
      case OP.beginPath: ctx.beginPath(); break;
      case OP.closePath: ctx.closePath(); break;
      case OP.moveTo: ctx.moveTo(a(0), a(1)); break;
      case OP.lineTo: ctx.lineTo(a(0), a(1)); break;
      case OP.arc: ctx.arc(a(0), a(1), a(2), a(3), a(4)); break;
      case OP.rect: ctx.rect(a(0), a(1), a(2), a(3)); break;
      case OP.fill: ctx.fill(); break;
      case OP.stroke: ctx.stroke(); break;
      case OP.clip: ctx.clip(); break;
      case OP.fillRect: ctx.fillRect(a(0), a(1), a(2), a(3)); break;
      case OP.strokeRect: ctx.strokeRect(a(0), a(1), a(2), a(3)); break;
      case OP.fillText: ctx.fillText(strings[a(0)], a(1), a(2)); break;
      case OP.setLineDash: {
        const n = a(0);
        ctx.setLineDash(Array.from({ length: n }, (_, k) => ops[i + 1 + k]));
        i += 1 + n;
        continue;
      }
      case OP.fillStyle: ctx.fillStyle = strings[a(0)]; break;
      case OP.strokeStyle: ctx.strokeStyle = strings[a(0)]; break;
      case OP.lineWidth: ctx.lineWidth = a(0); break;
      case OP.font: ctx.font = strings[a(0)]; break;
      case OP.textAlign: ctx.textAlign = TEXT_ALIGN[a(0)]; break;
      case OP.textBaseline: ctx.textBaseline = TEXT_BASELINE[a(0)]; break;
      case OP.globalAlpha: ctx.globalAlpha = a(0); break;
      default: throw new Error(`Unknown draw op ${op} at ${i - 1}`);
    }
    i += ARGS[op];
  }
}
