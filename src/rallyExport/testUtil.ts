/** Shared helpers for the rally export tests: a repeatable random source and a typical phone view of the court. */
import { lookAtCamera, type CourtCamera, type CourtPoint } from './camera';

export function rng(seed = 1) {
  let s = seed;
  return () => {
    s = (s * 16807) % 2147483647;
    return s / 2147483647 - 0.5;
  };
}

/** A phone on a tripod behind the near baseline, 2.2 m up, iPhone main lens, 1080p. */
export const behindCamera = (): CourtCamera =>
  lookAtCamera({ width: 1920, height: 1080, fOverW: 0.72, eye: { x: 3.05, y: 17, z: 2.2 }, target: { x: 3.05, y: 6.7, z: 0 } });

export const near = (a: CourtPoint, b: CourtPoint) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
