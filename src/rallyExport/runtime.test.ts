import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import type { GameExport } from '../export/gameData';
import { courtPoint } from './camera';
import { drawDashboard, type Ctx2D } from './dashboard';
import { DrawListRecorder, replayDrawList } from './drawList';
import { sceneFromGame } from './fromGame';
import type { RallyDashApi } from './runtime';
import { STRING_SEPARATOR } from './runtime';
import { frameAt, sceneCamera } from './scene';
import { behindCamera } from './testUtil';

const ROOT = join(__dirname, '..', '..');
const BUNDLE = join(ROOT, 'modules/rallycam-export/ios/DashboardRuntime.js');

/** A context that writes down every call, with its arguments rounded, to compare two ways of drawing. */
function transcript(): { ctx: Ctx2D; lines: string[] } {
  const lines: string[] = [];
  const r = (v: unknown) => (typeof v === 'number' ? Math.round(v * 1000) / 1000 : v);
  const ctx = new Proxy({} as Ctx2D, {
    get: (_t, k: string) => (...args: unknown[]) => { lines.push(`${k}(${args.map(r).join(',')})`); },
    set: (_t, k: string, v) => { lines.push(`${k}=${r(v)}`); return true; },
  });
  return { ctx, lines };
}

/** A small doubles game as the phone shares it: one rally with two named shots, the players, the court. */
function game(): GameExport {
  const cam = behindCamera();
  const f = (u: number, v: number) => { const p = cam.project(courtPoint(u, v))!; return { x: p.x / 1920, y: p.y / 1080 }; };
  const corners = { farLeft: f(0, 0), farRight: f(1, 0), nearRight: f(1, 1), nearLeft: f(0, 1) };
  const snapshots = Array.from({ length: 40 }, (_, i) => ({
    t: i * 250, tracks: [0, 1, 2, 3].map((id) => ({ id, u: 0.3 + 0.4 * (id % 2), v: id < 2 ? 0.8 : 0.2 })), assign: [0, 1, 2, 3], dist: [0, 0, 0, 0],
  }));
  return {
    version: 1, session: 'mx1-runtime', config: { type: 'doubles', players: { A: ['a', 'b'], B: ['c', 'd'] }, bestOf: 1, firstServer: 'A' },
    corners, manualRallies: [],
    recorded: {
      app: 'RallyCam', createdAt: 0, durationMs: 10000, venueName: null,
      rallies: [{ winner: 'A', startMs: 2000, endMs: 6000, source: 'auto', confidence: 0.7 }],
      overlay: {
        version: 1, frameAspect: 16 / 9, corners, snapshots,
        shots: [
          { t: 2200, number: 1, player: 0, type: 'CLEAR', confidence: 0.6, kmh: null, metres: null, height: 'overhead', from: { u: 0.3, v: 0.85 }, to: { u: 0.6, v: 0.1 } },
          { t: 3800, number: 2, player: 2, type: 'DROP', confidence: 0.6, kmh: null, metres: null, height: 'overhead', from: { u: 0.6, v: 0.1 }, to: { u: 0.4, v: 0.62 } },
        ],
      },
    },
  };
}

const VIDEO = { width: 1920, height: 1080, fps: 30, duration: 10 };

describe('drawing lists', () => {
  it('replay into exactly the calls the dashboard makes', () => {
    const { scene } = sceneFromGame({ game: game(), video: VIDEO });
    const camera = sceneCamera(scene);
    for (const t of [1, 2.5, 3.9, 6.5]) {
      const direct = transcript();
      drawDashboard(direct.ctx, scene, frameAt(scene, t), { camera, hasVideo: true });
      const rec = new DrawListRecorder();
      drawDashboard(rec, scene, frameAt(scene, t), { camera, hasVideo: true });
      const replayed = transcript();
      replayDrawList(rec.ops, rec.length, rec.allStrings(), replayed.ctx);
      expect(replayed.lines).toEqual(direct.lines);
      expect(direct.lines.length).toBeGreaterThan(200);
    }
  });
});

describe('the dashboard runtime bundle', () => {
  it('is up to date with the source (run npm run build:dashboard)', () => {
    const fresh = execFileSync(join(ROOT, 'node_modules/.bin/esbuild'), [
      'src/rallyExport/runtime.ts', '--bundle', '--format=iife', '--platform=neutral', '--target=es2020', '--legal-comments=none', '--log-level=warning',
    ], { cwd: ROOT, encoding: 'utf8' });
    expect(readFileSync(BUNDLE, 'utf8') === fresh).toBe(true);
  });

  it('runs in a bare JavaScript context, as in JavaScriptCore, and draws what the source draws', () => {
    // Only what JavaScriptCore has: no require, no process, no timers.
    const sandbox: Record<string, unknown> = {};
    sandbox.globalThis = sandbox;
    runInNewContext(readFileSync(BUNDLE, 'utf8'), sandbox);
    const D = sandbox.RallyDash as RallyDashApi;

    const info = JSON.parse(D.load(JSON.stringify(game()), VIDEO.width, VIDEO.height, VIDEO.fps, VIDEO.duration, null, 16000));
    expect(info.rallies).toEqual([{ number: 1, start: 2, end: 6 }]);
    expect(info.segments).toBe(2);
    const layout = JSON.parse(D.layout());
    expect(layout).toMatchObject({ width: 1280, height: 588, video: { x: 12, y: 52 } });

    // Swift's way: a frame at a time, keeping the string table from the handed-over strings.
    const strings: string[] = [];
    const { scene } = sceneFromGame({ game: game(), video: VIDEO });
    const camera = sceneCamera(scene);
    for (const t of [0.5, 2.6, 4.2, 5.9, 8]) {
      const n = D.frame(t);
      const added = D.takeStrings();
      if (added) strings.push(...added.split(STRING_SEPARATOR));
      const fromBundle = transcript();
      replayDrawList(D.ops(), n, strings, fromBundle.ctx);
      const direct = transcript();
      drawDashboard(direct.ctx, scene, frameAt(scene, t), { camera, hasVideo: true });
      expect(fromBundle.lines).toEqual(direct.lines);
    }
    expect(strings).toEqual(expect.arrayContaining(['RALLY 01', 'SESSION MX1-RUNTIME']));
  });

  it('reads sound handed over as a Float32Array', () => {
    const sandbox: Record<string, unknown> = {};
    sandbox.globalThis = sandbox;
    runInNewContext(readFileSync(BUNDLE, 'utf8'), sandbox);
    const D = sandbox.RallyDash as RallyDashApi;
    const sr = 16000;
    const audio = new Float32Array(sr * 10);
    let s = 1;
    const rnd = () => ((s = (s * 16807) % 2147483647) / 2147483647) - 0.5;
    for (let i = 0; i < audio.length; i++) audio[i] = rnd() * 0.02;
    for (const at of [2.2, 3.8]) for (let k = 0; k < 400; k++) audio[Math.floor(at * sr) + k] += Math.exp(-k / 60) * rnd() * 1.5;
    const info = JSON.parse(D.load(JSON.stringify(game()), VIDEO.width, VIDEO.height, VIDEO.fps, VIDEO.duration, audio, sr));
    expect(info.hits).toBeGreaterThanOrEqual(2);
  });
});

describe('the rally cut in the bundle', () => {
  it('finds where play starts from the racket hits in the sound when the camera did not see the serve', () => {
    const sandbox: Record<string, unknown> = {};
    sandbox.globalThis = sandbox;
    runInNewContext(readFileSync(BUNDLE, 'utf8'), sandbox);
    const D = sandbox.RallyDash as RallyDashApi;
    // two points given by hand at 20 s and 45 s, no shots named; hits 1.2 s apart from 12 s and from 36 s
    const g = game();
    g.recorded.overlay = null;
    g.recorded.rallies = [
      { winner: 'A', source: 'manual', startMs: 0, endMs: 20000 },
      { winner: 'B', source: 'manual', startMs: 20000, endMs: 45000, starred: true },
    ];
    const sr = 16000;
    const audio = new Float32Array(sr * 50);
    let s = 3;
    const rnd = () => ((s = (s * 16807) % 2147483647) / 2147483647) - 0.5;
    for (let i = 0; i < audio.length; i++) audio[i] = rnd() * 0.01;
    for (const from of [12, 36]) for (let at = from; at < from + 7; at += 1.2) for (let k = 0; k < 400; k++) audio[Math.floor(at * sr) + k] += Math.exp(-k / 60) * rnd() * 1.5;
    const cut = JSON.parse(D.rallyCut(JSON.stringify(g), audio, sr, JSON.stringify({ mode: 'rallies', durationMs: 50000 })));
    expect(cut.heardSound).toBe(true);
    expect(cut.windows.map((w: { source: string }) => w.source)).toEqual(['sound', 'sound']);
    expect(Math.abs(cut.windows[0].playStart - 12000)).toBeLessThan(300);
    expect(Math.abs(cut.windows[1].playStart - 36000)).toBeLessThan(300);
    // the highlights of one longest rally plus the starred one
    const h = JSON.parse(D.rallyCut(JSON.stringify(g), null, sr, JSON.stringify({ mode: 'highlights', longest: 0, picked: [2] })));
    expect(h.windows.map((w: { rally: number }) => w.rally)).toEqual([2]);
    expect(h.heardSound).toBe(false);
  });
});
