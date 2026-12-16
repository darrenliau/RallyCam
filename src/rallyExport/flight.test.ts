import { describe, expect, it } from 'vitest';
import { lookAtCamera } from './camera';
import { fitFlight, netHeightAt, simulate, STEP_S, TERMINAL_MS, type HitHeight } from './flight';

const HZ = Math.round(1 / STEP_S);
import { behindCamera, rng } from './testUtil';

describe('simulate', () => {
  it('falls at the terminal speed when dropped', () => {
    const path = simulate({ p: { x: 3, y: 6, z: 20 }, v: { x: 0, y: 0, z: 0 } }, 5);
    expect(-path[path.length - 1].v.z).toBeCloseTo(TERMINAL_MS, 2);
  });

  it('slows a smash hard', () => {
    const path = simulate({ p: { x: 3, y: 3, z: 2.8 }, v: { x: 0, y: 80, z: -10 } }, 0.4);
    const v = path[path.length - 1].v;
    expect(Math.hypot(v.x, v.y, v.z)).toBeLessThan(25);
  });
});

describe('netHeightAt', () => {
  it('is 1.524 m in the middle and 1.55 m at the posts', () => {
    expect(netHeightAt(3.05)).toBeCloseTo(1.524, 3);
    expect(netHeightAt(0)).toBeCloseTo(1.55, 3);
  });
});

const SHOTS: { name: string; p: { x: number; y: number; z: number }; v: { x: number; y: number; z: number }; T: number; hh: HitHeight }[] = [
  { name: 'clear', p: { x: 2, y: 12, z: 2.6 }, v: { x: 0.5, y: -22, z: 14 }, T: 1.6, hh: 'overhead' },
  { name: 'smash from the far side', p: { x: 3, y: 3, z: 2.8 }, v: { x: -1, y: 40, z: -12 }, T: 0.45, hh: 'overhead' },
  { name: 'drop', p: { x: 4, y: 11.5, z: 2.5 }, v: { x: -0.5, y: -13, z: 4 }, T: 1.2, hh: 'overhead' },
  { name: 'lift', p: { x: 2.5, y: 5, z: 0.5 }, v: { x: 0.3, y: 15, z: 14 }, T: 1.7, hh: 'low' },
];

describe('fitFlight', () => {
  const cam = behindCamera();
  for (const s of SHOTS) {
    it(`recovers the 3D flight of a ${s.name} from one camera`, () => {
      const r = rng(11);
      const path = simulate({ p: s.p, v: s.v }, s.T);
      const t0 = 10;
      const obs = [];
      for (let i = 0; i < path.length; i += 2) {
        if (r() < -0.3) continue; // missed sightings
        const q = cam.project(path[i].p)!;
        obs.push({ t: t0 + i / HZ, px: { x: q.x + r() * 6, y: q.y + r() * 6 } });
      }
      const end = path[path.length - 1].p;
      const fit = fitFlight(cam, {
        t0, t1: t0 + s.T, obs,
        hitter: { x: s.p.x + r(), y: s.p.y + r(), z: 0 }, hitHeight: s.hh,
        end: { kind: 'hit', receiver: { x: end.x + r(), y: end.y + r(), z: 0 } },
      })!;
      const apex = path.reduce((a, b) => (b.p.z > a.p.z ? b : a)).p;
      const kmh = Math.hypot(s.v.x, s.v.y, s.v.z) * 3.6;
      expect(fit.quality).toBe('fitted');
      expect(fit.rmsPx!).toBeLessThan(4);
      expect(Math.abs(fit.apex.z - apex.z)).toBeLessThan(0.25);
      expect(Math.abs(fit.startKmh - kmh) / kmh).toBeLessThan(0.15);
      // halfway through the flight it is where it really was, to within half a metre
      const mid = fit.at(t0 + s.T / 2).p;
      const truth = path[Math.round(s.T / 2 * HZ)].p;
      expect(Math.hypot(mid.x - truth.x, mid.y - truth.y, mid.z - truth.z)).toBeLessThan(0.5);
    });
  }

  it('measures net clearance on a shot that crosses the net', () => {
    const path = simulate({ p: { x: 3, y: 11, z: 1.0 }, v: { x: 0, y: -14, z: 6 } }, 0.9);
    const obs = path.filter((_, i) => i % 2 === 0).map((s, i) => ({ t: (i * 2) / HZ, px: cam.project(s.p)! }));
    const fit = fitFlight(cam, { t0: 0, t1: 0.9, obs, hitter: { x: 3, y: 11, z: 0 }, hitHeight: 'side' })!;
    const cross = path.find((s) => s.p.y <= 6.7)!;
    expect(fit.netClearance).not.toBeNull();
    expect(Math.abs((fit.netClearance as number) - (cross.p.z - netHeightAt(cross.p.x)))).toBeLessThan(0.2);
  });

  it('makes a believable flight from the players alone when the shuttle was not seen', () => {
    const fit = fitFlight(cam, {
      t0: 0, t1: 1.5, obs: [],
      hitter: { x: 2, y: 12, z: 0 }, hitHeight: 'overhead',
      end: { kind: 'hit', receiver: { x: 4, y: 1.5, z: 0 }, height: 'overhead' },
    })!;
    expect(fit.quality).toBe('priors');
    const end = fit.at(1.5).p;
    expect(Math.hypot(end.x - 4, end.y - 1.5)).toBeLessThan(1);
    expect(fit.apex.z).toBeGreaterThan(2.6);
  });

  it('works from a camera beside the court too', () => {
    const side = lookAtCamera({ width: 1920, height: 1080, fOverW: 0.42, eye: { x: 9, y: 8, z: 2.5 }, target: { x: 3.05, y: 6.7, z: 0 } });
    const s = SHOTS[0];
    const path = simulate({ p: s.p, v: s.v }, s.T);
    const obs = path.filter((_, i) => i % 2 === 0).map((p, i) => ({ t: (i * 2) / HZ, px: side.project(p.p)! }));
    const end = path[path.length - 1].p;
    const fit = fitFlight(side, { t0: 0, t1: s.T, obs, hitter: { ...s.p, z: 0 }, hitHeight: 'overhead', end: { kind: 'hit', receiver: end } })!;
    expect(Math.abs(fit.apex.z - path.reduce((a, b) => (b.p.z > a.p.z ? b : a)).p.z)).toBeLessThan(0.25);
  });
});
