import { describe, expect, it } from 'vitest';
import { COURT_L, COURT_W } from '../analysis/court';
import { courtPoint } from './camera';
import {
  DASH_H, DASH_W, drawDashboard, flightView, formatClock, LAYOUT, statsText, topView, type Ctx2D, type Rect,
} from './dashboard';
import { frameAt, sceneCamera, type AnalysisScene } from './scene';
import { behindCamera } from './testUtil';

/** A 2D context that only records what is drawn: the text, and every point drawn to outside a clip (clipped drawing may overrun). */
function recorder() {
  const texts: string[] = [];
  const points: { x: number; y: number }[] = [];
  let depth = 0, clippedAt = -1;
  const pt = (x: number, y: number) => { if (clippedAt < 0) points.push({ x, y }); };
  const ctx: Ctx2D = {
    fillStyle: '', strokeStyle: '', lineWidth: 1, font: '', textAlign: 'left', textBaseline: 'top', globalAlpha: 1,
    save() { depth++; },
    restore() { depth--; if (clippedAt > depth) clippedAt = -1; },
    clip() { if (clippedAt < 0) clippedAt = depth; },
    beginPath() {}, closePath() {}, fill() {}, stroke() {}, setLineDash() {},
    moveTo: pt, lineTo: pt, arc: (x, y) => pt(x, y), rect: (x, y, w, h) => { pt(x, y); pt(x + w, y + h); },
    fillRect: (x, y, w, h) => { pt(x, y); pt(x + w, y + h); }, strokeRect: (x, y, w, h) => { pt(x, y); pt(x + w, y + h); },
    fillText: (t, x, y) => { texts.push(t); pt(x, y); },
  };
  return { ctx, texts, points };
}

const inside = (p: { x: number; y: number } | null, r: Rect) => !!p && p.x >= r.x && p.x <= r.x + r.w && p.y >= r.y && p.y <= r.y + r.h;
const corners = [courtPoint(0, 0), courtPoint(1, 0), courtPoint(1, 1), courtPoint(0, 1)];

/** A one-rally scene: rally 1 from 2 s to 4 s, one shot A1 from 2 s to 3 s that crosses the net. */
function scene(): AnalysisScene {
  const cam = behindCamera();
  const samples: [number, number, number, number, number][] = [];
  for (let i = 0; i <= 60; i++) {
    const t = 2 + i / 60;
    samples.push([t, 3, 11 - 8 * (i / 60), 2 + 2 * Math.sin((Math.PI * i) / 60), 60 - 30 * (i / 60)]);
  }
  return {
    version: 1, session: 'TEST-1',
    video: { width: 1920, height: 1080, fps: 30, duration: 6 },
    camera: { f: cam.f, hfovDeg: cam.hfovDeg, position: cam.position, focalSource: 'solved', rmsPx: 0, R: cam.R, t: cam.t },
    players: [{ index: 0, label: 'P1', color: 'lime', name: 'Ann', side: 'A' }, { index: 1, label: 'P2', color: 'blue', name: 'Cy', side: 'B' }],
    playerTracks: Array.from({ length: 13 }, (_, i) => ({ t: i / 2, pos: [{ x: 3, y: 11 }, { x: 3, y: 2 }] })),
    rallies: [{ number: 1, start: 2, end: 4 }],
    segments: [{
      label: 'A1', rally: 1, number: 1, player: 0, side: 'A', type: 'CLEAR', t0: 2, t1: 3, quality: 'fitted', rmsPx: 2,
      startKmh: 60, apexZ: 4, netClearance: 2.3, samples,
    }],
    contacts: [{ t: 2, source: 'video', hit: 0 }],
    audio: { duration: 6, waveform: Array.from({ length: 300 }, (_, i) => (i % 50 === 0 ? 0.9 : 0.05)), events: [{ t: 2, kind: 'hit' }, { t: 3.5, kind: 'squeak' }] },
  };
}

describe('dashboard layout', () => {
  it('keeps every panel on the canvas, without overlaps', () => {
    const rects = Object.values(LAYOUT);
    for (const r of rects) expect(r.x >= 0 && r.y >= 0 && r.x + r.w <= DASH_W && r.y + r.h <= DASH_H).toBe(true);
    const overlap = (a: Rect, b: Rect) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
    for (let i = 0; i < rects.length; i++) for (let j = i + 1; j < rects.length; j++) expect(overlap(rects[i], rects[j])).toBe(false);
  });

  it('fits the court and the air above it into the 45 degree view, far end on the left', () => {
    const view = flightView(LAYOUT.flight);
    for (const c of corners) expect(inside(view.toPx(c), LAYOUT.flight)).toBe(true);
    for (const c of corners) expect(inside(view.toPx({ ...c, z: 3.5 }), LAYOUT.flight)).toBe(true);
    expect(view.toPx({ x: COURT_W / 2, y: 0, z: 0 })!.x).toBeLessThan(view.toPx({ x: COURT_W / 2, y: COURT_L, z: 0 })!.x);
    // higher is further up the panel
    expect(view.toPx({ x: 3, y: 6.7, z: 3 })!.y).toBeLessThan(view.toPx({ x: 3, y: 6.7, z: 0 })!.y);
  });

  it('draws the top view lengthways inside its panel', () => {
    const view = topView(LAYOUT.top);
    for (const c of corners) expect(inside(view.toPx(c), LAYOUT.top)).toBe(true);
    const far = view.toPx(courtPoint(0.5, 0))!, near = view.toPx(courtPoint(0.5, 1))!;
    expect(near.x - far.x).toBeGreaterThan(LAYOUT.top.w * 0.7);
  });
});

describe('dashboard text', () => {
  it('formats the clock as minutes, seconds and hundredths', () => {
    expect(formatClock(0)).toBe('00:00.00');
    expect(formatClock(67.4)).toBe('01:07.40');
    expect(formatClock(-1)).toBe('00:00.00');
  });

  it('gives the shot numbers, and dashes with no shot', () => {
    const s = scene();
    expect(statsText(frameAt(s, 1))).toEqual({ segment: '--', type: '', height: '--', speed: '--', net: '--' });
    const mid = statsText(frameAt(s, 2.6)); // just past the net
    expect(mid.segment).toBe('A1');
    expect(mid.type).toBe('CLEAR');
    expect(mid.height).toBe('3.90 m');
    expect(mid.speed).toBe('42 km/h');
    expect(mid.net).toBe('+2.30 m');
  });
});

describe('drawDashboard', () => {
  it('draws a rally frame on the canvas, with the state, shot and players', () => {
    const s = scene();
    const { ctx, texts, points } = recorder();
    drawDashboard(ctx, s, frameAt(s, 2.5), { camera: sceneCamera(s) });
    expect(texts).toEqual(expect.arrayContaining(['RALLY ANALYSIS', 'SESSION TEST-1', 'RALLY 01', '00:02.50', 'A1', '4.00 m', 'P1', 'P2']));
    expect(texts.some((t) => t.startsWith('NO VIDEO'))).toBe(true);
    for (const p of points) {
      expect(p.x).toBeGreaterThanOrEqual(-1);
      expect(p.x).toBeLessThanOrEqual(DASH_W + 1);
      expect(p.y).toBeGreaterThanOrEqual(-1);
      expect(p.y).toBeLessThanOrEqual(DASH_H + 1);
    }
  });

  it('copes with no camera, no players and no sound', () => {
    const s = { ...scene(), camera: null, players: [], playerTracks: [], audio: null };
    const { ctx, texts } = recorder();
    drawDashboard(ctx, s, frameAt(s, 5), { camera: sceneCamera(s), hasVideo: true });
    expect(texts).toEqual(expect.arrayContaining(['RECOVERY', 'NO SOUND IN THIS RECORDING', 'NO CAMERA: COURT CORNERS MISSING']));
    expect(texts.some((t) => t.startsWith('NO VIDEO'))).toBe(false);
  });
});

describe('sceneCamera', () => {
  it('rebuilds the saved camera so it projects as the original did', () => {
    const cam = behindCamera();
    const again = sceneCamera(scene())!;
    for (const p of [...corners, { x: 3, y: 6.7, z: 1.55 }]) {
      const a = cam.project(p)!, b = again.project(p)!;
      expect(Math.hypot(a.x - b.x, a.y - b.y)).toBeLessThan(1e-6);
    }
  });
});
