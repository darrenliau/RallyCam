import { COURT_L, COURT_W, courtMap, denormalizeCorners, floorPosition, type Corners } from '../analysis/court';
import { courtRegion } from '../analysis/courtRegion';
import type { Detection } from '../analysis/detector';
import { hitterSide } from '../analysis/hitter';
import { ModelTrackFilter, type ModelFrame } from '../analysis/modelTrack';
import { courtOfServer, inferWinnerFromServe } from '../analysis/nextServe';
import type { OverlaySnapshot, ShotRecord } from '../analysis/overlay';
import { DistanceMeter, type Track } from '../analysis/players';
import { PlayerMotion } from '../analysis/playerMotion';
import { decodePose, hitPose, PoseHistory } from '../analysis/pose';
import { frameToScreen } from '../analysis/preprocess';
import { isRallyOver, judgeRally, judgeServe, serveProblem, type Verdict } from '../analysis/rallyEnd';
import { toShotRecord } from '../analysis/shotRecord';
import type { ShuttleStats } from '../analysis/shuttle';
import { ShuttleEstimator } from '../analysis/shuttleStats';
import { PlayerTrackerCore, type FrameGeometry } from '../analysis/tracker';
import { addRally, editRally, newMatch } from '../engine/scoring';
import type { MatchConfig, MatchState, Rally, Side } from '../engine/types';

/**
 * The game, worked out after the recording instead of while it happens. The models (run on a server, see server/worker) give the
 * shuttle's position in every frame and the people, with their body pose, in frames a few times a second; this plays them through
 * the same logic the Record screen used live: the player tracker, the shuttle filter and estimator, the hitter and the pose of each
 * hit, and the rules that end a rally and say who won it. Times are seconds on the video clock.
 */

/** One person the model found in one frame: box and joints as fractions of the frame, shirt colour as [luma, Cb, Cr]. */
export interface PersonFound {
  x: number; y: number; w: number; h: number;
  score: number;
  look?: [number, number, number];
  /** The 13 joints of pose.ts JOINTS, each x, y (fractions of the frame), confidence 0..1. */
  kp?: number[];
}
export interface PlayerFrame { t: number; people: PersonFound[] }

export interface ReplayInput {
  config: MatchConfig;
  /** Court corners as fractions of the video frame. */
  corners: Corners;
  /** Width / height of the video. */
  frameAspect: number;
  /** The shuttle model's frames, in time order: position as fractions of the frame, or nothing seen. */
  shuttle: ModelFrame[];
  /** The people found, in time order. */
  players: PlayerFrame[];
  /** Only sightings over this court count (as on the phone, where it is always on). Default true. */
  courtOnly?: boolean;
  /** How often the live screen made its decisions (seconds). Default 0.12, as on the phone. */
  tickS?: number;
  /** How often the overlay was saved (seconds). Default 0.25. */
  snapshotS?: number;
}

export interface ReplayResult {
  rallies: Rally[];
  shots: ShotRecord[];
  snapshots: OverlaySnapshot[];
  state: MatchState;
  /** What happened along the way, for checking the analysis. */
  tally: { points: number; undecided: number; notServe: number; fromServe: number; serveDisagrees: number; hitterAgrees: number; hitterDiffers: number };
}

const other = (s: Side): Side => (s === 'A' ? 'B' : 'A');
const r1 = (n: number) => Math.round(n * 10) / 10;
const r3 = (n: number) => Math.round(n * 1000) / 1000;

export function replayGame(input: ReplayInput): ReplayResult {
  const { config } = input;
  const tickS = input.tickS ?? 0.12;
  const snapshotS = input.snapshotS ?? 0.25;
  const nNear = config.players.A.length;
  const names = [...config.players.A, ...config.players.B];

  // The "screen" is the video frame itself, 1080 pixels high (hitter.ts and the tracker measure in pixels).
  const SCREEN_H = 1080;
  const g: FrameGeometry = { frameAspect: input.frameAspect, screenW: input.frameAspect * SCREEN_H, screenH: SCREEN_H };
  const map = courtMap(denormalizeCorners(input.corners, g.screenW, g.screenH));
  const toScreen = (p: { x: number; y: number }) => frameToScreen(p, g);

  const tracker = new PlayerTrackerCore({ nNear, nFar: names.length - nNear });
  const motion = new PlayerMotion();
  const meter = new DistanceMeter();
  const poses = new PoseHistory(5);
  // Track ids are fixed player slots (tracker.ts), so with nobody swapped by hand track id = player index
  const assign = names.map((_, i) => i);
  let tracks: Track[] = [];

  const filter = new ModelTrackFilter();
  if (input.courtOnly ?? true) filter.setRegion(courtRegion(input.corners));
  const estimator = new ShuttleEstimator(
    (x, y) => floorPosition(map, toScreen({ x, y })),
    (hit) => {
      if (!tracks.some((t) => !t.lost)) return undefined;
      const h = hitterSide(toScreen({ x: hit.x, y: hit.y }), tracks, map);
      return h ? { u: h.track.u, v: h.track.v, track: h.track.id } : null;
    },
    (track, t) => hitPose(poses.of(track), t),
  );

  let state = newMatch(config);
  let lastEndMs = 0;
  const shots: ShotRecord[] = [];
  const snapshots: OverlaySnapshot[] = [];
  const tally: ReplayResult['tally'] = { points: 0, undecided: 0, notServe: 0, fromServe: 0, serveDisagrees: 0, hitterAgrees: 0, hitterDiffers: 0 };
  let hitState: { shots: number; side?: Side } = { shots: 0 };
  // After a point (or an undecided rally), the next serve says who won it (nextServe.ts)
  let nextServe: { open: boolean; winner?: Side; at: number } | null = null;
  let keepEstimator = false;

  const newRally = () => {
    estimator.newRally();
    filter.reset();
    hitState = { shots: 0 };
  };
  const givePoint = (winner: Side, endT: number, confidence: number) => {
    state = addRally(state, { winner, startMs: lastEndMs, endMs: Math.round(endT * 1000), source: 'auto', confidence });
    lastEndMs = Math.round(endT * 1000);
    tally.points += 1;
  };

  const people = (f: PlayerFrame): Detection[] => f.people.map((p) => ({ x: p.x, y: p.y, w: p.w, h: p.h, score: p.score, ...(p.look ? { look: p.look } : {}) }));

  const end = Math.max(input.shuttle[input.shuttle.length - 1]?.t ?? 0, input.players[input.players.length - 1]?.t ?? 0);
  let pi = 0;
  let si = 0;
  let nextSnapshot = 0;
  let lastStats: ShuttleStats | null = null;
  const SEQ = 8;   // the phone's model looks at 8 frames at a time, and the filter was tuned on batches like that
  let batch: ModelFrame[] = [];

  for (let now = 0; now <= end + tickS; now += tickS) {
    // people up to now
    while (pi < input.players.length && input.players[pi].t <= now) {
      const f = input.players[pi++];
      tracks = tracker.update(people(f), map, g);
      motion.push(f.t, tracks);
      meter.update(tracks, (id) => assign[id] ?? id);
      for (const p of f.people) {
        if (!p.kp) continue;
        const s = decodePose({ t: f.t, x: p.x, y: p.y, w: p.w, h: p.h, kp: p.kp }, input.frameAspect);
        if (!s) continue;
        const feet = floorPosition(map, toScreen({ x: s.box.x + s.box.w / 2, y: s.box.y + s.box.h }));
        let best: { id: number; d: number } | null = null;
        for (const t of tracks) {
          if (t.lost) continue;
          const d = Math.hypot((t.u - feet.u) * COURT_W, (t.v - feet.v) * COURT_L);
          if (d <= 2 && (!best || d < best.d)) best = { id: t.id, d };
        }
        if (best) poses.add(best.id, s.pose);
      }
    }
    // shuttle up to now, in the model's batches
    while (si < input.shuttle.length && input.shuttle[si].t <= now) {
      batch.push(input.shuttle[si++]);
      if (batch.length === SEQ) {
        for (const s of filter.push(batch)) estimator.push(s);
        batch = [];
      }
    }

    // --- the live screen's decisions, every tick ---
    lastStats = estimator.stats(now);
    for (const e of estimator.takeShots()) {
      const owner = e.track != null ? assign[e.track] ?? e.track : null;
      shots.push(toShotRecord(e, e.t * 1000, owner != null && owner < names.length ? owner : null));
    }
    const ctx = { singles: config.type === 'singles', over: !!state.matchWinner };

    // the next serve shows who won the rally before
    if (nextServe && !ctx.over) {
      if (now - nextServe.at > 90) nextServe = null;
      else {
        const tr0 = estimator.trace();
        if (tr0.firstImage && tr0.firstSeen && tr0.firstSeen.t > nextServe.at && tr0.shots >= 2) {
          const ns = nextServe;
          nextServe = null;
          const obs = hitterSide(toScreen(tr0.firstImage), tracks, map);
          if (obs) {
            if (ns.open) {
              const expected = { A: addRally(state, { winner: 'A', source: 'auto' }).serve, B: addRally(state, { winner: 'B', source: 'auto' }).serve };
              const r = inferWinnerFromServe(expected, { side: obs.side, court: courtOfServer(obs.side, obs.track.u) });
              givePoint(r.winner, tr0.firstSeen.t, r.confidence);
              tally.fromServe += 1;
              keepEstimator = true;   // the serve being tracked is the next rally's: keep it
            } else if (ns.winner !== obs.side) {
              const i = state.rallies.length - 1;
              const last = state.rallies[i];
              if (last && last.source === 'auto') {
                state = editRally(state, i, { confidence: Math.min(0.3, last.confidence ?? 1) });
                tally.serveDisagrees += 1;
              }
            }
          }
        }
      }
    }
    // a point was just given from the next serve, which is already being tracked: no judging this tick, and no reset
    const skipJudge = keepEstimator;
    keepEstimator = false;

    // who was nearest at each new hit
    {
      const tr = estimator.trace();
      if (tr.shots > hitState.shots) {
        hitState.shots = tr.shots;
        hitState.side = tr.hitImage ? hitterSide(toScreen(tr.hitImage), tracks, map)?.side : undefined;
      }
    }

    const trace = estimator.trace();
    const calm = trace.lastSeen ? motion.calm(now, now - trace.lastSeen.t) : undefined;
    if (skipJudge) {
      // nothing
    } else if (config.training || ctx.over) {
      if (isRallyOver(trace, now, ctx.singles, calm)) newRally();
    } else if (isRallyOver(trace, now, ctx.singles, calm)) {
      const sv = state.serve;
      const playerIdx = (sv.side === 'A' ? 0 : nNear) + sv.playerIndex;
      const serverTrack = tracks.find((x) => !x.lost && (assign[x.id] ?? x.id) === playerIdx);
      const problem = serveProblem(trace, { side: sv.side, court: sv.court, server: serverTrack ? { u: serverTrack.u, v: serverTrack.v } : undefined });
      let verdict: Verdict | null = null;
      if (problem) {
        tally.notServe += 1;
      } else {
        const byParity: Side = trace.shots % 2 === 1 ? sv.side : other(sv.side);
        const named = hitState.side;
        if (named) { if (named === byParity) tally.hitterAgrees += 1; else tally.hitterDiffers += 1; }
        verdict = trace.shots === 1
          ? judgeServe(trace, now, ctx.singles, { side: sv.side, court: sv.court }, calm)
          : judgeRally(trace, now, ctx.singles, calm, named ?? byParity);
        if (!verdict) {
          tally.undecided += 1;
          if (trace.shots >= 2) nextServe = { open: true, at: now };
        }
      }
      if (verdict) {
        givePoint(verdict.winner, trace.lastSeen?.t ?? now, verdict.confidence);
        nextServe = { open: false, winner: verdict.winner, at: now };
      }
      newRally();
    }

    // the overlay, about four times a second
    if (now >= nextSnapshot) {
      nextSnapshot = now + snapshotS;
      const tracking = tracks.length > 0;
      if (tracking || lastStats) {
        snapshots.push({
          t: Math.round(now * 1000),
          tracks: tracks.map((x) => ({ id: x.id, u: r3(x.u), v: r3(x.v), ...(x.lost ? { lost: x.lost } : {}) })),
          assign: [...assign],
          dist: names.map((_, i) => (tracking ? r1(meter.metres(i)) : null)),
          ...(lastStats ? { shuttle: { speedKmh: lastStats.speedKmh, shots: lastStats.shots } } : {}),
        });
      }
    }
  }
  // the last shot of the game ends where it came down
  estimator.newRally();
  for (const e of estimator.takeShots()) {
    const owner = e.track != null ? assign[e.track] ?? e.track : null;
    shots.push(toShotRecord(e, e.t * 1000, owner != null && owner < names.length ? owner : null));
  }

  return { rallies: state.rallies, shots, snapshots, state, tally };
}
