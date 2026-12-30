import { describe, expect, it } from 'vitest';
import type { GameExport } from '../export/gameData';
import { courtPoint } from './camera';
import { simulate, STEP_S } from './flight';
import { sceneFromGame } from './fromGame';
import { behindCamera } from './testUtil';

const cam = behindCamera();
const W = cam.width, H = cam.height;
const frac = (u: number, v: number) => { const p = cam.project(courtPoint(u, v))!; return { x: p.x / W, y: p.y / H }; };
const corners = { farLeft: frac(0, 0), farRight: frac(1, 0), nearRight: frac(1, 1), nearLeft: frac(0, 1) };

/** A clear from near court at 5 s, answered at 6.5 s; the shuttle track as the Record screen saves it (video ms, frame fractions). */
function game(withTrack: boolean): GameExport {
  const clear = simulate({ p: { x: 2, y: 11.5, z: 2.5 }, v: { x: 0.4, y: -20, z: 13 } }, 1.5);
  const t: number[] = [], x: number[] = [], y: number[] = [];
  clear.forEach((s, i) => {
    if (i % 2) return;
    const q = cam.project(s.p)!;
    t.push(Math.round(5000 + i * STEP_S * 1000)); x.push(q.x / W); y.push(q.y / H);
  });
  const end = clear[clear.length - 1].p;
  return {
    version: 1, session: 'mx1-track', config: { type: 'singles', players: { A: ['Ann'], B: ['Bo'] }, bestOf: 1, firstServer: 'A' },
    corners, manualRallies: [],
    recorded: {
      app: 'RallyCam', createdAt: 0, durationMs: 10000, venueName: null,
      rallies: [{ winner: 'A', startMs: 0, endMs: 7500, source: 'auto' }],
      overlay: {
        version: 1, frameAspect: 16 / 9, corners, snapshots: [],
        shots: [
          { t: 5000, number: 1, player: 0, type: 'CLEAR', confidence: 0.6, kmh: null, metres: null, height: 'overhead', from: { u: 2 / 6.1, v: 11.5 / 13.4 }, to: null },
          { t: 6500, number: 2, player: 1, type: 'DROP', confidence: 0.6, kmh: null, metres: null, height: 'overhead', from: { u: end.x / 6.1, v: end.y / 13.4 }, to: null },
        ],
        ...(withTrack ? { shuttleTrack: { t, x, y } } : {}),
      },
    },
  };
}

const VIDEO = { width: W, height: H, fps: 30, duration: 10 };

describe('the shuttle track saved with the game', () => {
  it('gives fitted flights, not estimates', () => {
    const { scene, notes } = sceneFromGame({ game: game(true), video: VIDEO });
    const clear = scene.segments[0];
    expect(clear.quality).toBe('fitted');
    expect(clear.apexZ).toBeGreaterThan(4);
    expect(clear.apexZ).toBeLessThan(7);
    expect(notes.join(' ')).not.toContain('estimates');
  });

  it('without it, the flights are estimates and the notes say why', () => {
    const { scene, notes } = sceneFromGame({ game: game(false), video: VIDEO });
    expect(scene.segments[0].quality).toBe('priors');
    expect(notes.join(' ')).toContain('estimates');
  });

  it('keeps the corners in the scene for the video panel', () => {
    expect(sceneFromGame({ game: game(true), video: VIDEO }).scene.corners).toEqual(corners);
  });
});
