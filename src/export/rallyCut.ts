import type { ShotRecord } from '../analysis/overlay';
import type { Rally } from '../engine/types';

/**
 * Where each rally is in the video, for the rally-only and highlight videos. A saved point's `startMs` is when the point before it
 * was given (the time between rallies included), so the start of play is found, best first, from:
 *   1. `playStartMs`: when the camera saw the serve (saved from this version on, with automatic scoring),
 *   2. the first named shot after the point before (shot types on),
 *   3. the racket hits in the sound: the run of hits leading up to the end, each within a few seconds of the next,
 *   4. a guess: a typical rally length before the end.
 * Then a little time is added either side and windows that touch are joined. All times are milliseconds on the video clock.
 */
export type StartSource = 'serve' | 'shot' | 'sound' | 'estimate';

export interface RallyWindow {
  /** The rally's number in the game, from 1. */
  rally: number;
  /** Start and end of play (no padding). */
  playStart: number;
  playEnd: number;
  /** Where the start came from. */
  source: StartSource;
}

export interface Cut {
  /** The pieces of video to keep, padded, in order, not overlapping. */
  clips: { start: number; end: number; rallies: number[] }[];
  /** The rallies and where each one's play was found. */
  windows: RallyWindow[];
  /** Rallies left out because their end time is missing. */
  skipped: number[];
}

export interface CutOptions {
  /** Time kept before the start of play and after the end. */
  padBeforeMs?: number;
  padAfterMs?: number;
  /** The guess when nothing better is known. */
  fallbackMs?: number;
  /** Racket hits further apart than this are not the same rally. */
  hitGapMs?: number;
  /** The video's length, to keep clips inside it. */
  durationMs?: number;
}

export const CUT_DEFAULTS = { padBeforeMs: 1500, padAfterMs: 1500, fallbackMs: 12000, hitGapMs: 4000 } as const;

/** The start of play from the racket hits: the run of hits that ends just before `end`, back to the first gap longer than `gap`. */
export function startFromHits(hitsMs: readonly number[], after: number, end: number, gap: number): number | null {
  const inside = hitsMs.filter((t) => t > after && t <= end).sort((a, b) => a - b);
  if (inside.length < 2) return null;
  // the last hit must be close to the end, or these hits are not this rally's
  if (end - inside[inside.length - 1] > gap * 2) return null;
  let start = inside[inside.length - 1];
  for (let k = inside.length - 2; k >= 0; k--) {
    if (start - inside[k] > gap) break;
    start = inside[k];
  }
  return start < inside[inside.length - 1] ? start : null;
}

/** Where each rally's play is, and the padded clips to keep. `hitsMs` are racket-hit sounds (audioHits.ts), if the sound was read. */
export function rallyCut(
  rallies: readonly Rally[],
  extra: { shots?: readonly ShotRecord[]; hitsMs?: readonly number[] } = {},
  options: CutOptions = {},
): Cut {
  const o = { ...CUT_DEFAULTS, ...options };
  const shots = [...(extra.shots ?? [])].sort((a, b) => a.t - b.t);
  const windows: RallyWindow[] = [];
  const skipped: number[] = [];
  let prevEnd = 0;
  rallies.forEach((r, i) => {
    const end = r.endMs;
    if (end == null || !(end > prevEnd)) {
      skipped.push(i + 1);
      if (end != null) prevEnd = Math.max(prevEnd, end);
      return;
    }
    const after = Math.max(prevEnd, r.startMs ?? 0);
    let start: number | null = null;
    let source: StartSource = 'estimate';
    if (r.playStartMs != null && r.playStartMs > after && r.playStartMs < end) { start = r.playStartMs; source = 'serve'; }
    if (start == null) {
      const shot = shots.find((s) => s.t > after && s.t < end);
      if (shot) { start = shot.t; source = 'shot'; }
    }
    if (start == null && extra.hitsMs) {
      const h = startFromHits(extra.hitsMs, after, end, o.hitGapMs);
      if (h != null) { start = h; source = 'sound'; }
    }
    if (start == null) { start = Math.max(after, end - o.fallbackMs); source = 'estimate'; }
    windows.push({ rally: i + 1, playStart: start, playEnd: end, source });
    prevEnd = end;
  });
  return { clips: joinClips(windows, o), windows, skipped };
}

/** Pads each window and joins the ones that touch. */
export function joinClips(windows: readonly RallyWindow[], options: CutOptions = {}): Cut['clips'] {
  const o = { ...CUT_DEFAULTS, ...options };
  const clips: Cut['clips'] = [];
  for (const w of [...windows].sort((a, b) => a.playStart - b.playStart)) {
    const start = Math.max(0, w.playStart - o.padBeforeMs);
    const end = o.durationMs != null ? Math.min(o.durationMs, w.playEnd + o.padAfterMs) : w.playEnd + o.padAfterMs;
    if (!(end > start)) continue;
    const last = clips[clips.length - 1];
    if (last && start <= last.end) { last.end = Math.max(last.end, end); last.rallies.push(w.rally); }
    else clips.push({ start, end, rallies: [w.rally] });
  }
  return clips;
}

/** The highlights: the `longest` longest rallies by play time, plus the ones picked (by number), in game order. */
export function pickHighlights(cut: Cut, longest: number, picked: readonly number[], options: CutOptions = {}): Cut {
  const byLength = [...cut.windows].sort((a, b) => (b.playEnd - b.playStart) - (a.playEnd - a.playStart));
  const keep = new Set([...byLength.slice(0, Math.max(0, longest)).map((w) => w.rally), ...picked]);
  const windows = cut.windows.filter((w) => keep.has(w.rally));
  return { clips: joinClips(windows, options), windows, skipped: cut.skipped.filter((n) => picked.includes(n)) };
}

/** Total length of the clips, ms. */
export const cutLength = (cut: Cut): number => cut.clips.reduce((t, c) => t + (c.end - c.start), 0);
