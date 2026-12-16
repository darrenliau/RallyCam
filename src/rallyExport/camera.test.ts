import { describe, expect, it } from 'vitest';
import { COURT_L } from '../analysis/court';
import { calibrateCamera, calibrateFromCorners, courtPoint, lookAtCamera, NET_POST_M, type CourtCamera } from './camera';
import { near, rng } from './testUtil';

const corners = (cam: CourtCamera) =>
  [[0, 0], [1, 0], [1, 1], [0, 1]].map(([u, v]) => ({ court: courtPoint(u, v), px: cam.project(courtPoint(u, v))! }));

const VIEWS = [
  { name: 'behind the baseline', eye: { x: 3.05, y: 17, z: 2.5 }, fOverW: 0.72 },
  { name: 'behind and to the left, low', eye: { x: -3, y: 15, z: 1.6 }, fOverW: 0.72 },
  { name: 'beside the court, ultra-wide', eye: { x: 8, y: 10, z: 3 }, fOverW: 0.42 },
  { name: 'square on, low', eye: { x: 3.05, y: 16, z: 1.2 }, fOverW: 0.72 },
];

describe('calibrateCamera', () => {
  for (const v of VIEWS) {
    it(`recovers the phone's place and lens: ${v.name}`, () => {
      const truth = lookAtCamera({ width: 1920, height: 1080, fOverW: v.fOverW, eye: v.eye, target: { x: 3.05, y: 6.7, z: 0 } });
      const cam = calibrateCamera(corners(truth), 1920, 1080)!;
      expect(cam).not.toBeNull();
      expect(cam.f / 1920).toBeCloseTo(v.fOverW, 1);
      expect(near(cam.position, v.eye)).toBeLessThan(0.1);
      // a point off the floor (the top of a net post) lands where the true camera sees it
      const post = { x: 0, y: COURT_L / 2, z: NET_POST_M };
      const a = cam.project(post)!, b = truth.project(post)!;
      expect(Math.hypot(a.x - b.x, a.y - b.y)).toBeLessThan(2);
    });
  }

  it('stays close with corners marked a few pixels off', () => {
    const truth = lookAtCamera({ width: 1920, height: 1080, fOverW: 0.72, eye: { x: 2, y: 16.5, z: 2.3 }, target: { x: 3.05, y: 6.7, z: 0 } });
    const r = rng(3);
    const noisy = corners(truth).map((c) => ({ ...c, px: { x: c.px.x + r() * 6, y: c.px.y + r() * 6 } }));
    const cam = calibrateCamera(noisy, 1920, 1080)!;
    expect(near(cam.position, { x: 2, y: 16.5, z: 2.3 })).toBeLessThan(0.8);
    expect(cam.rmsPx).toBeLessThan(5);
  });

  it('works from the saved corner fractions, including a corner off the picture', () => {
    // the corners marked on the second real-court set (phase0/labels/new-corners.json): near right is off the frame
    const cam = calibrateFromCorners(
      { farLeft: { x: 0.4458, y: 0.5776 }, farRight: { x: 0.617, y: 0.5868 }, nearRight: { x: 1.14, y: 0.8057 }, nearLeft: { x: 0.0827, y: 0.8647 } },
      1920, 1080,
    )!;
    expect(cam).not.toBeNull();
    expect(cam.position.z).toBeGreaterThan(0.5);
    expect(cam.position.z).toBeLessThan(5);
    expect(cam.position.y).toBeGreaterThan(COURT_L); // behind the near baseline
    // hand-marked corners, one of them off the picture, on the 0.5x lens: a few pixels of disagreement is expected
    expect(cam.rmsPx).toBeLessThan(15);
    expect(cam.f / 1920).toBeGreaterThan(0.35);
    expect(cam.f / 1920).toBeLessThan(0.6);
  });

  it('casts rays back onto the floor', () => {
    const cam = lookAtCamera({ width: 1920, height: 1080, fOverW: 0.72, eye: { x: 3.05, y: 17, z: 2.2 }, target: { x: 3.05, y: 6.7, z: 0 } });
    const p = { x: 1.2, y: 4.5, z: 0 };
    const q = cam.onPlane(cam.project(p)!, 0)!;
    expect(near(p, q)).toBeLessThan(1e-6);
  });
});
