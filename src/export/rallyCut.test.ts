import { describe, expect, it } from 'vitest';
import type { ShotRecord } from '../analysis/overlay';
import type { Rally } from '../engine/types';
import { cutLength, pickHighlights, rallyCut, startFromHits } from './rallyCut';

/** Points as the app saves them: each one's startMs is when the point before it was given. */
function game(ends: (number | undefined)[], extra: Partial<Rally>[] = []): Rally[] {
  let prev = 0;
  return ends.map((end, i) => {
    const r: Rally = { winner: i % 2 ? 'B' : 'A', source: 'auto', startMs: prev, endMs: end, ...(extra[i] ?? {}) };
    if (end != null) prev = end;
    return r;
  });
}
const shot = (t: number, number = 1): ShotRecord => ({ t, number, player: 0, type: 'CLEAR', confidence: 0.5, kmh: null, metres: null, from: null, to: null });

describe('rallyCut', () => {
  it('uses the serve time when the camera saw it', () => {
    const cut = rallyCut(game([30000, 60000], [{ playStartMs: 22000 }, { playStartMs: 51000 }]));
    expect(cut.windows).toEqual([
      { rally: 1, playStart: 22000, playEnd: 30000, source: 'serve' },
      { rally: 2, playStart: 51000, playEnd: 60000, source: 'serve' },
    ]);
    expect(cut.clips).toEqual([{ start: 20500, end: 31500, rallies: [1] }, { start: 49500, end: 61500, rallies: [2] }]);
    expect(cutLength(cut)).toBe(11000 + 12000); // the 20 s break is gone
  });

  it('falls back to the first named shot, then the run of racket hits, then a guess', () => {
    const rallies = game([30000, 60000, 90000]);
    const cut = rallyCut(rallies, {
      shots: [shot(24000)],
      // rally 2: a stray hit at 35 s (warming up), then a rally from 50 s with hits 1-3 s apart until 58.5 s
      hitsMs: [35000, 50000, 52000, 53500, 56000, 58500],
    });
    expect(cut.windows.map((w) => [w.rally, w.playStart, w.source])).toEqual([[1, 24000, 'shot'], [2, 50000, 'sound'], [3, 78000, 'estimate']]);
  });

  it('never starts a rally before the point before it, and joins clips that touch', () => {
    const cut = rallyCut(game([10000, 14000]), {}, { fallbackMs: 12000 });
    expect(cut.windows[1].playStart).toBe(10000); // the guess is cut at the point before
    expect(cut.clips).toEqual([{ start: 0, end: 15500, rallies: [1, 2] }]);
  });

  it('leaves out rallies with no end time and says which, and keeps clips inside the video', () => {
    const cut = rallyCut(game([30000, undefined, 60000], [{ playStartMs: 25000 }, {}, { playStartMs: 55000 }]), {}, { durationMs: 60500 });
    expect(cut.skipped).toEqual([2]);
    expect(cut.windows.map((w) => w.rally)).toEqual([1, 3]);
    expect(cut.clips[cut.clips.length - 1].end).toBe(60500);
  });

  it('ignores a serve time that is not inside its rally', () => {
    const cut = rallyCut(game([30000, 60000], [{}, { playStartMs: 20000 }]));
    expect(cut.windows[1].source).toBe('estimate');
    expect(cut.windows[1].playStart).toBe(48000);
  });
});

describe('startFromHits', () => {
  it('needs two hits, close to the end', () => {
    expect(startFromHits([29000], 0, 30000, 4000)).toBeNull();
    expect(startFromHits([10000, 12000], 0, 30000, 4000)).toBeNull(); // over long before the end
    expect(startFromHits([26000, 28000, 29500], 0, 30000, 4000)).toBe(26000);
  });
});

describe('pickHighlights', () => {
  it('keeps the longest rallies and the picked ones, in game order', () => {
    const cut = rallyCut(game([30000, 60000, 90000, 120000], [
      { playStartMs: 28000 }, // 2 s
      { playStartMs: 40000 }, // 20 s
      { playStartMs: 85000 }, // 5 s
      { playStartMs: 100000 }, // 20 s
    ]));
    const h = pickHighlights(cut, 2, [1]);
    expect(h.windows.map((w) => w.rally)).toEqual([1, 2, 4]);
    expect(h.clips.map((c) => c.rallies)).toEqual([[1], [2], [4]]);
    expect(pickHighlights(cut, 0, []).clips).toEqual([]);
  });
});
