import { describe, expect, it } from 'vitest';
import type { Corners } from '../analysis/court';
import { courtPoint, lookAtCamera, type CourtPoint } from '../rallyExport/camera';
import { simulate, STEP_S } from '../rallyExport/flight';
import { levenbergMarquardt } from '../rallyExport/linalg';
import type { MatchConfig } from '../engine/types';
import { replayGame, type PlayerFrame } from './replay';

const W = 1920, H = 1080;
const cam = lookAtCamera({ width: W, height: H, fOverW: 0.72, eye: { x: 3.05, y: 17, z: 2.6 }, target: { x: 3.05, y: 6.7, z: 0 } });
const frac = (p: CourtPoint) => { const q = cam.project(p)!; return { x: q.x / W, y: q.y / H }; };
const corners: Corners = { farLeft: frac(courtPoint(0, 0)), farRight: frac(courtPoint(1, 0)), nearRight: frac(courtPoint(1, 1)), nearLeft: frac(courtPoint(0, 1)) };
const config: MatchConfig = { type: 'singles', players: { A: ['Ann'], B: ['Bo'] }, bestOf: 1, firstServer: 'A' };

/** A flight from p that reaches `to` after T seconds. */
function aim(p: CourtPoint, to: CourtPoint, T: number) {
  const f = levenbergMarquardt((v) => {
    const e = simulate({ p, v: { x: v[0], y: v[1], z: v[2] } }, T).at(-1)!.p;
    return [e.x - to.x, e.y - to.y, e.z - to.z];
  }, [(to.x - p.x) / T, ((to.y - p.y) / T) * 2, 8]);
  return simulate({ p, v: { x: f.x[0], y: f.x[1], z: f.x[2] } }, T);
}

/** A person standing at (x, y) on the court, as the model would report them: a box 1.8 m tall. */
function person(x: number, y: number) {
  const foot = frac({ x, y, z: 0 }), head = frac({ x, y, z: 1.8 });
  const h = foot.y - head.y;
  return { x: foot.x - (h * 0.2 * H) / W, y: head.y, w: (h * 0.4 * H) / W, h, score: 0.9 };
}

/**
 * One rally from 3 s: Ann (near, right court) serves to Bo at the back, Bo hits it back high, Ann smashes it down into Bo's court.
 * The shuttle is reported 60 times a second, the people 15 times a second, both as the models would.
 */
function rally() {
  const pts: CourtPoint[] = [{ x: 4.0, y: 11.6, z: 1.0 }, { x: 2.2, y: 2.0, z: 2.2 }, { x: 4.2, y: 11.0, z: 2.6 }, { x: 2.0, y: 4.0, z: 0 }];
  const durs = [1.1, 1.6, 0.6];
  const flights: { t0: number; path: ReturnType<typeof simulate> }[] = [];
  let t = 3;
  for (let i = 0; i < 3; i++) { flights.push({ t0: t, path: aim(pts[i], pts[i + 1], durs[i]) }); t += durs[i]; }
  const shuttle = [];
  for (let f = 0; f < 60 * 14; f++) {
    const tt = f / 60;
    let pos: CourtPoint | null = null;
    for (const fl of flights) { const k = Math.round((tt - fl.t0) / STEP_S); if (k >= 0 && k < fl.path.length) pos = fl.path[k].p; }
    shuttle.push(pos && pos.z > 0 ? { t: tt, ...frac(pos) } : { t: tt });
  }
  const players: PlayerFrame[] = [];
  for (let f = 0; f < 15 * 14; f++) {
    const tt = f / 15;
    const a = tt < 6.5 ? pts[0] : pts[2];
    players.push({ t: tt, people: [person(a.x, a.y + 0.3), person(pts[1].x, pts[1].y - 0.3)] });
  }
  return { shuttle, players };
}

describe('replayGame', () => {
  const { shuttle, players } = rally();
  const r = replayGame({ config, corners, frameAspect: 16 / 9, shuttle, players });

  it('gives the point to the side whose shot came down in', () => {
    expect(r.rallies).toHaveLength(1);
    expect(r.rallies[0].winner).toBe('A');
    expect(r.rallies[0].source).toBe('auto');
    expect(r.tally.hitterAgrees).toBe(1);
  });

  it('names the shots with who hit them', () => {
    expect(r.shots.length).toBeGreaterThanOrEqual(2);
    expect(r.shots[0]).toMatchObject({ number: 1, player: 0, type: 'SERVE' });
    expect(r.shots[1]).toMatchObject({ number: 2, player: 1 });
    expect(r.shots[0].t).toBeCloseTo(3000, -2);
  });

  it('saves the overlay about four times a second, with both players', () => {
    expect(r.snapshots.length).toBeGreaterThan(30);
    const s = r.snapshots.find((x) => x.t > 4000)!;
    expect(s.tracks.map((x) => x.id).sort()).toEqual([0, 1]);
    expect(s.assign).toEqual([0, 1]);
  });

  it('scores nothing in training mode', () => {
    const t = replayGame({ config: { ...config, training: true }, corners, frameAspect: 16 / 9, shuttle, players });
    expect(t.rallies).toEqual([]);
    expect(t.shots.length).toBeGreaterThanOrEqual(2);
  });
});
