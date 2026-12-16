import { describe, expect, it } from 'vitest';
import { detectAudioEvents, fuseContacts, waveformPeaks, type AudioEvent } from './audioHits';
import { rng } from './testUtil';

const SR = 44100;

function hall(seconds: number) {
  const r = rng(7);
  const x = new Float32Array(SR * seconds);
  for (let i = 0; i < x.length; i++) x[i] = 0.003 * r() * 2 + 0.01 * Math.sin((2 * Math.PI * 120 * i) / SR);
  const add = (t: number, len: number, f: (k: number) => number) => {
    const a = Math.floor(t * SR);
    for (let k = 0; k < len * SR && a + k < x.length; k++) x[a + k] += f(k / SR);
  };
  return {
    x,
    hit: (t: number, amp: number) => add(t, 0.06, (k) => amp * r() * 2 * Math.exp(-k / 0.006)),
    squeak: (t: number) => add(t, 0.2, (k) => 0.15 * Math.sin(2 * Math.PI * (2400 + 3000 * k) * k) * Math.min(1, k / 0.01) * Math.exp(-k / 0.08)),
    thump: (t: number) => add(t, 0.4, (k) => 0.3 * Math.sin(2 * Math.PI * 150 * k) * Math.min(1, k / 0.03) * Math.exp(-k / 0.1)),
  };
}

describe('detectAudioEvents', () => {
  it('finds racket hits and tells squeaks apart', () => {
    const h = hall(6);
    h.hit(0.5, 0.5); h.hit(1.3, 0.4); h.squeak(2.0); h.thump(3.6); h.hit(4.4, 0.6); h.squeak(5.1);
    const ev = detectAudioEvents(h.x, SR);
    const at = (t: number) => ev.find((e) => Math.abs(e.t - t) < 0.02);
    for (const t of [0.5, 1.3, 4.4]) expect(at(t)?.kind).toBe('hit');
    for (const t of [2.0, 5.1]) expect(at(t)?.kind).toBe('squeak');
    // the low thump is no hit
    expect(['hit', 'possible']).not.toContain(at(3.6)?.kind);
    // onsets are timed to within 5 ms
    expect(Math.abs(at(0.5)!.t - 0.5)).toBeLessThan(0.005);
  });

  it('finds nothing in a quiet hall', () => {
    expect(detectAudioEvents(hall(3).x, SR)).toEqual([]);
  });
});

describe('waveformPeaks', () => {
  it('scales to the loudest slice', () => {
    const w = waveformPeaks(new Float32Array([0, 0.5, 0, -1, 0.25, 0]), 3);
    expect(w).toEqual([0.5, 1, 0.25]);
  });
});

describe('fuseContacts', () => {
  const ev = (t: number, kind: AudioEvent['kind'] = 'hit'): AudioEvent => ({ t, kind, prominenceDb: 30, riseMs: 2, decayMs: 10, tonality: 0.1, confidence: 0.9 });

  it('times visual hits by the sound, less the time the sound took to arrive', () => {
    const c = fuseContacts([1.0, 2.05], [ev(1.06), ev(2.0)], { soundDistanceM: () => 17.15 });
    expect(c.map((x) => x.source)).toEqual(['audio+video', 'audio+video']);
    expect(c[0].t).toBeCloseTo(1.01, 3);
    expect(c[1].t).toBeCloseTo(1.95, 3);
  });

  it('keeps visual hits with no sound, and clear sounds in a rally with no visual hit', () => {
    const c = fuseContacts([1.0], [ev(1.6), ev(2.0, 'squeak'), ev(9)], { rallies: [{ start: 0, end: 3 }] });
    expect(c).toEqual([{ t: 1.0, source: 'video', hit: 0 }, { t: 1.6, source: 'audio' }]);
  });
});
