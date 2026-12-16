import { describe, expect, it } from 'vitest';
import { COURT_L, COURT_W, type Corners } from '../analysis/court';
import type { OverlaySnapshot, ShotRecord } from '../analysis/overlay';
import type { MatchConfig, Rally } from '../engine/types';
import { courtPoint } from './camera';
import { simulate, STEP_S } from './flight';

const HZ = Math.round(1 / STEP_S);
import { buildScene, frameAt } from './scene';
import { behindCamera } from './testUtil';

const cam = behindCamera();
const W = 1920, H = 1080;
const corners: Corners = (() => {
  const f = (u: number, v: number) => { const p = cam.project(courtPoint(u, v))!; return { x: p.x / W, y: p.y / H }; };
  return { farLeft: f(0, 0), farRight: f(1, 0), nearRight: f(1, 1), nearLeft: f(0, 1) };
})();

const config: MatchConfig = { type: 'doubles', players: { A: ['Ann', 'Bo'], B: ['Cy', 'Di'] }, bestOf: 1, firstServer: 'A' };

/** A two-shot rally from 5 s to 8 s: A1 hits a clear from near court, B2 answers with a drop that comes down. */
function game() {
  const clear = simulate({ p: { x: 2, y: 11.5, z: 2.5 }, v: { x: 0.4, y: -20, z: 13 } }, 1.5);
  const end1 = clear[clear.length - 1].p;
  const drop = simulate({ p: end1, v: { x: 0.2, y: 9, z: 2 } }, 1.2);
  const shuttle: { t: number; x: number; y: number }[] = [];
  clear.forEach((s, i) => { if (i % 2 === 0) { const q = cam.project(s.p)!; shuttle.push({ t: 5 + i / HZ, x: q.x, y: q.y }); } });
  drop.forEach((s, i) => { if (i % 2 === 0 && i > 0) { const q = cam.project(s.p)!; shuttle.push({ t: 6.5 + i / HZ, x: q.x, y: q.y }); } });
  const shots: ShotRecord[] = [
    { t: 5000, number: 1, player: 0, type: 'CLEAR', confidence: 0.6, kmh: null, metres: null, height: 'overhead', from: { u: 2 / COURT_W, v: 11.5 / COURT_L }, to: null },
    { t: 6500, number: 2, player: 2, type: 'DROP', confidence: 0.6, kmh: null, metres: null, height: 'overhead', from: { u: end1.x / COURT_W, v: end1.y / COURT_L }, to: null },
  ];
  const snapshots: OverlaySnapshot[] = [];
  for (let t = 0; t <= 12000; t += 250) {
    snapshots.push({ t, tracks: [{ id: 0, u: 0.3, v: 0.85 }, { id: 1, u: 0.7, v: 0.7 }, { id: 2, u: 0.5, v: 0.15 }, { id: 3, u: 0.4, v: 0.3 }], assign: [0, 1, 2, 3], dist: [null, null, null, null] });
  }
  const rallies: Rally[] = [{ winner: 'B', startMs: 5000, endMs: 7700, source: 'auto' }];
  return { shuttle, shots, snapshots, rallies };
}

describe('buildScene and frameAt', () => {
  const g = game();
  const scene = buildScene({
    session: 'TEST1', video: { width: W, height: H, fps: 30, duration: 12 }, config, corners, rallies: g.rallies,
    shots: g.shots, snapshots: g.snapshots, shuttle: g.shuttle,
  });

  it('calibrates and fits one flight per shot', () => {
    expect(scene.camera).not.toBeNull();
    expect(scene.segments.map((s) => s.label)).toEqual(['A1', 'B2']);
    expect(scene.segments[0].quality).toBe('fitted');
    expect(scene.segments[0].apexZ).toBeGreaterThan(4);
    expect(scene.segments[0].netClearance!).toBeGreaterThan(1);
    expect(scene.players.map((p) => `${p.label} ${p.color} ${p.side}`)).toEqual(['P1 lime A', 'P2 orange A', 'P3 black B', 'P4 blue B']);
  });

  it('names the moments around a rally', () => {
    expect(frameAt(scene, 1).stateLabel).toBe('READY');
    expect(frameAt(scene, 6).stateLabel).toBe('RALLY 01');
    expect(frameAt(scene, 9).stateLabel).toBe('RECOVERY');
    expect(frameAt(scene, 11).stateLabel).toBe('BETWEEN RALLIES');
  });

  it('shows the shot in the air with its height, speed and, once over the net, the clearance', () => {
    const early = frameAt(scene, 5.2);
    expect(early.frame).toBe(156);
    expect(early.shot?.label).toBe('A1');
    expect(early.shot?.netClearance).toBeNull();
    expect(early.shot!.trail.length).toBeGreaterThan(5);
    const late = frameAt(scene, 6.3);
    expect(late.shot?.netClearance).not.toBeNull();
    expect(late.shot!.heightM).toBeGreaterThan(0);
    expect(frameAt(scene, 6.8).shot?.label).toBe('B2');
    expect(frameAt(scene, 6.8).contacts.map((c) => c.number)).toEqual([1, 2]);
  });

  it('places the four players', () => {
    const f = frameAt(scene, 6);
    expect(f.players).toHaveLength(4);
    expect(f.players[0].x).toBeCloseTo(0.3 * COURT_W, 5);
  });

  it('is plain data that survives JSON', () => {
    const again = JSON.parse(JSON.stringify(scene));
    expect(frameAt(again, 6.3)).toEqual(frameAt(scene, 6.3));
  });
});
