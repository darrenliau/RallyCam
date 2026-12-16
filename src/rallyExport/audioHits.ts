/**
 * Finds racket hits in the recording's sound. A racket meeting a shuttle makes a short, sharp, broadband crack: it rises in a
 * millisecond or two and dies away in a few tens of milliseconds. Shoe squeaks are tonal (a whistle around 1 to 4 kHz) and last
 * longer; voices, claps from other courts and the hall's hum are slower or quieter. Each loud moment is measured on those terms and
 * named as the reference "rally analysis" view does: a hit peak, a possible hit, a squeak, or other.
 *
 * Sound is a better clock for the moment of contact than the picture (at 30 to 60 frames a second a smash crosses the frame
 * between two pictures), so the hits found here refine the hit times the video found (see `fuseContacts`).
 */

export type AudioEventKind = 'hit' | 'possible' | 'squeak' | 'other';

export interface AudioEvent {
  /** Seconds from the start of the samples, at the onset. */
  t: number;
  kind: AudioEventKind;
  /** Peak level above the background, dB. */
  prominenceDb: number;
  /** Onset to peak, milliseconds. */
  riseMs: number;
  /** Peak to 15 dB below it, milliseconds. */
  decayMs: number;
  /** How tonal (0 noise ... 1 a pure whistle). */
  tonality: number;
  /** 0..1, how sure the kind is. */
  confidence: number;
}

export interface AudioHitOptions {
  /** Ignore anything less than this far above the background (dB). Default 10. */
  minProminenceDb?: number;
}

const HOP_S = 0.0025;
const WIN_S = 0.005;
const BACKGROUND_S = 1.0;
const MIN_GAP_S = 0.06;

/** Running median of `v` over a window of `w` values centred on each index (sampled every few values for speed). */
function runningMedian(v: Float64Array, w: number): Float64Array {
  const out = new Float64Array(v.length);
  const half = Math.floor(w / 2);
  const stride = Math.max(1, Math.floor(w / 40));
  for (let i = 0; i < v.length; i += stride) {
    const a = Math.max(0, i - half), b = Math.min(v.length, i + half + 1);
    const win: number[] = [];
    for (let k = a; k < b; k += stride) win.push(v[k]);
    win.sort((x, y) => x - y);
    const m = win[Math.floor(win.length / 2)];
    for (let k = i; k < Math.min(v.length, i + stride); k++) out[k] = m;
  }
  return out;
}

/** Normalised autocorrelation peak for pitches between 600 Hz and 5 kHz: near 1 for a whistle, low for a crack or hiss. */
function tonalityAt(x: Float32Array, start: number, len: number, sr: number): number {
  const end = Math.min(x.length, start + len);
  if (end - start < 64) return 0;
  const minLag = Math.max(2, Math.floor(sr / 5000));
  const maxLag = Math.min(Math.floor(sr / 600), Math.floor((end - start) / 2));
  let e0 = 0;
  for (let i = start; i < end; i++) e0 += x[i] * x[i];
  if (e0 <= 1e-12) return 0;
  let best = 0;
  for (let lag = minLag; lag <= maxLag; lag++) {
    let s = 0, ea = 0, eb = 0;
    for (let i = start; i + lag < end; i++) {
      s += x[i] * x[i + lag];
      ea += x[i] * x[i];
      eb += x[i + lag] * x[i + lag];
    }
    const r = s / Math.sqrt(ea * eb + 1e-20);
    if (r > best) best = r;
  }
  return Math.max(0, Math.min(1, best));
}

/** Finds and names the loud moments in a mono recording. */
export function detectAudioEvents(samples: Float32Array, sampleRate: number, opts: AudioHitOptions = {}): AudioEvent[] {
  const minProm = opts.minProminenceDb ?? 10;
  const hop = Math.max(1, Math.round(HOP_S * sampleRate));
  const win = Math.max(hop, Math.round(WIN_S * sampleRate));
  // first difference: a gentle high-pass that favours the crack of a hit over the low rumble of feet and voices
  const hp = new Float32Array(samples.length);
  for (let i = 1; i < samples.length; i++) hp[i] = samples[i] - samples[i - 1];
  const n = Math.max(0, Math.floor((hp.length - win) / hop) + 1);
  const db = new Float64Array(n);
  for (let f = 0; f < n; f++) {
    let e = 0;
    const a = f * hop;
    for (let i = a; i < a + win; i++) e += hp[i] * hp[i];
    db[f] = 10 * Math.log10(e / win + 1e-12);
  }
  const bg = runningMedian(db, Math.round(BACKGROUND_S / HOP_S));
  const events: AudioEvent[] = [];
  const gap = Math.round(MIN_GAP_S / HOP_S);
  let f = 2;
  while (f < n - 1) {
    const prom = db[f] - bg[f];
    // an onset: well above the background and climbing fast
    const rise = db[f] - Math.min(db[f - 1], db[f - 2]);
    if (prom < minProm || rise < 4) { f++; continue; }
    // the peak: the loudest frame in the next 30 ms
    let p = f;
    for (let k = f; k < Math.min(n, f + Math.round(0.03 / HOP_S)); k++) if (db[k] > db[p]) p = k;
    const peakDb = db[p];
    // where it started: back from the peak to 20 dB below it (or to the background)
    let o = p;
    while (o > 0 && db[o - 1] > Math.max(peakDb - 20, bg[o] + 3) && p - o < 40) o--;
    let d = p;
    while (d < n - 1 && db[d + 1] > Math.max(peakDb - 15, bg[d] + 3) && d - p < 400) d++;
    const prominenceDb = peakDb - bg[p];
    const riseMs = (p - o) * HOP_S * 1000;
    const decayMs = (d - p) * HOP_S * 1000;
    const tonality = tonalityAt(samples, p * hop, Math.round(0.03 * sampleRate), sampleRate);
    const ev = classify({ t: o * hop / sampleRate, prominenceDb, riseMs, decayMs, tonality });
    events.push(ev);
    f = Math.max(d, p + gap) + 1;
  }
  return events;
}

function classify(m: Omit<AudioEvent, 'kind' | 'confidence'>): AudioEvent {
  const clamp = (v: number) => Math.max(0, Math.min(1, v));
  // squeak: a sustained whistle
  if (m.tonality >= 0.6 && m.decayMs >= 30) {
    return { ...m, kind: 'squeak', confidence: clamp((m.tonality - 0.5) * 2.5) };
  }
  // how much it sounds like a racket: sharp start, short tail, noisy, loud
  const sharp = clamp(1 - (m.riseMs - 4) / 12);
  const short = clamp(1 - (m.decayMs - 40) / 80);
  const noisy = clamp(1 - (m.tonality - 0.35) / 0.4);
  const loud = clamp((m.prominenceDb - 10) / 15);
  const score = sharp * short * noisy * (0.4 + 0.6 * loud);
  if (score >= 0.55 && m.prominenceDb >= 18) return { ...m, kind: 'hit', confidence: clamp(score) };
  if (score >= 0.25) return { ...m, kind: 'possible', confidence: clamp(score) };
  return { ...m, kind: 'other', confidence: clamp(1 - score) };
}

/** A small picture of the sound for drawing: the peak level of each of `bins` equal slices, 0..1 of the loudest. */
export function waveformPeaks(samples: Float32Array, bins: number): number[] {
  const out = new Array(bins).fill(0);
  if (!samples.length) return out;
  const per = samples.length / bins;
  let top = 0;
  for (let b = 0; b < bins; b++) {
    let m = 0;
    const a = Math.floor(b * per), e = Math.min(samples.length, Math.floor((b + 1) * per));
    for (let i = a; i < e; i++) m = Math.max(m, Math.abs(samples[i]));
    out[b] = m;
    top = Math.max(top, m);
  }
  return top > 0 ? out.map((v) => v / top) : out;
}

/** Speed of sound in a sports hall, m/s. */
export const SOUND_MS = 343;

export interface Contact {
  /** Estimated moment of contact, seconds on the video clock. */
  t: number;
  source: 'audio+video' | 'video' | 'audio';
  /** The visual hit this came from, by index, when there was one. */
  hit?: number;
}

/**
 * Joins the hits the video found with the sound. A visual hit with a racket sound within `window` seconds takes the sound's time,
 * moved earlier by the time the sound took to reach the phone (`soundDistanceM(i)`, metres from the hitter to the camera);
 * a clear hit sound inside a rally with no visual hit near it is kept as an audio-only contact, which is what fills the gaps
 * when the shuttle was hidden.
 */
export function fuseContacts(
  visualHits: number[],
  events: AudioEvent[],
  opts: { window?: number; soundDistanceM?: (hitIndex: number) => number; rallies?: { start: number; end: number }[] } = {},
): Contact[] {
  const window = opts.window ?? 0.15;
  const used = new Set<number>();
  const out: Contact[] = [];
  visualHits.forEach((tv, i) => {
    const delay = (opts.soundDistanceM?.(i) ?? 0) / SOUND_MS;
    let best = -1;
    let bestScore = -Infinity;
    events.forEach((e, k) => {
      if (used.has(k) || (e.kind !== 'hit' && e.kind !== 'possible')) return;
      const dt = Math.abs(e.t - delay - tv);
      if (dt > window) return;
      const score = (e.kind === 'hit' ? 1 : 0.5) + e.confidence - dt / window;
      if (score > bestScore) { bestScore = score; best = k; }
    });
    if (best >= 0) {
      used.add(best);
      out.push({ t: events[best].t - delay, source: 'audio+video', hit: i });
    } else out.push({ t: tv, source: 'video', hit: i });
  });
  if (opts.rallies) {
    events.forEach((e, k) => {
      if (used.has(k) || e.kind !== 'hit') return;
      if (!opts.rallies!.some((r) => e.t >= r.start && e.t <= r.end)) return;
      if (out.some((c) => Math.abs(c.t - e.t) < window)) return;
      out.push({ t: e.t, source: 'audio' });
    });
  }
  return out.sort((a, b) => a.t - b.t);
}
