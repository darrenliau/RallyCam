import { COURT_L, COURT_W, type Pt } from '../analysis/court';
import { NET_CENTRE_M, NET_POST_M, type CourtCamera, type CourtPoint } from './camera';
import { levenbergMarquardt } from './linalg';

/**
 * A feather shuttle's flight: gravity plus air drag that grows with the square of the speed, dv/dt = g - (g / vt^2) |v| v,
 * with a terminal speed vt of about 6.7 m/s. Drag is why a shuttle's path is not a parabola: it slows hard and comes down
 * steeply at the end. There is no closed form in two or three dimensions, so the path is stepped numerically.
 */
export const GRAVITY = 9.81;
export const TERMINAL_MS = 6.7;
/** Simulation step. Fourth-order steps of 1/120 s follow even a smash's hard braking to well under a centimetre. */
export const STEP_S = 1 / 120;

export interface FlightState { p: CourtPoint; v: CourtPoint }

/** Steps the flight from `s` by dt seconds (fourth-order Runge-Kutta). */
export function stepFlight(s: FlightState, dt: number, terminal = TERMINAL_MS): FlightState {
  const k = GRAVITY / (terminal * terminal);
  const acc = (v: CourtPoint): CourtPoint => {
    const sp = Math.hypot(v.x, v.y, v.z);
    return { x: -k * sp * v.x, y: -k * sp * v.y, z: -GRAVITY - k * sp * v.z };
  };
  const addv = (a: CourtPoint, b: CourtPoint, h: number): CourtPoint => ({ x: a.x + b.x * h, y: a.y + b.y * h, z: a.z + b.z * h });
  const a1 = acc(s.v);
  const v2 = addv(s.v, a1, dt / 2);
  const a2 = acc(v2);
  const v3 = addv(s.v, a2, dt / 2);
  const a3 = acc(v3);
  const v4 = addv(s.v, a3, dt);
  const a4 = acc(v4);
  const p = {
    x: s.p.x + (dt / 6) * (s.v.x + 2 * v2.x + 2 * v3.x + v4.x),
    y: s.p.y + (dt / 6) * (s.v.y + 2 * v2.y + 2 * v3.y + v4.y),
    z: s.p.z + (dt / 6) * (s.v.z + 2 * v2.z + 2 * v3.z + v4.z),
  };
  const v = {
    x: s.v.x + (dt / 6) * (a1.x + 2 * a2.x + 2 * a3.x + a4.x),
    y: s.v.y + (dt / 6) * (a1.y + 2 * a2.y + 2 * a3.y + a4.y),
    z: s.v.z + (dt / 6) * (a1.z + 2 * a2.z + 2 * a3.z + a4.z),
  };
  return { p, v };
}

/** The flight sampled every STEP_S from 0 to `duration` seconds. */
export function simulate(start: FlightState, duration: number, terminal = TERMINAL_MS): FlightState[] {
  const n = Math.max(1, Math.ceil(duration / STEP_S));
  const out: FlightState[] = [start];
  let s = start;
  for (let i = 0; i < n; i++) {
    s = stepFlight(s, STEP_S, terminal);
    out.push(s);
  }
  return out;
}

/** State at time `t` (seconds from the start) by linear interpolation between steps. */
function stateAt(path: FlightState[], t: number): FlightState {
  const f = Math.max(0, Math.min(path.length - 1, t / STEP_S));
  const i = Math.min(path.length - 2, Math.floor(f));
  if (i < 0) return path[0];
  const w = f - i;
  const a = path[i], b = path[i + 1];
  const mix = (p: CourtPoint, q: CourtPoint) => ({ x: p.x + (q.x - p.x) * w, y: p.y + (q.y - p.y) * w, z: p.z + (q.z - p.z) * w });
  return { p: mix(a.p, b.p), v: mix(a.v, b.v) };
}

/** Net height at a point across the court: 1.55 m at the posts (on the doubles side lines), sagging to 1.524 m in the middle. */
export function netHeightAt(x: number): number {
  const d = (x - COURT_W / 2) / (COURT_W / 2);
  return NET_CENTRE_M + (NET_POST_M - NET_CENTRE_M) * Math.min(1, d * d);
}

/** Where the hit was made from, as far as the hand height says. */
export type HitHeight = 'overhead' | 'side' | 'low';

/** Contact height priors (metres, mean and spread) for each hand height, for a player of ordinary height. */
const CONTACT_Z: Record<HitHeight | 'unknown', [number, number]> = {
  overhead: [2.6, 0.45],
  side: [1.3, 0.5],
  low: [0.6, 0.4],
  unknown: [1.8, 0.9],
};

export interface FlightInput {
  /** Hit time and the time the flight ended (next hit, or the landing), seconds on the video clock. */
  t0: number;
  t1: number;
  /** Shuttle sightings in the picture during the flight (video pixels, seconds). */
  obs: { t: number; px: Pt }[];
  /** Where the hitter stood (court metres, z ignored), when known. */
  hitter?: CourtPoint;
  hitHeight?: HitHeight;
  /** How the flight ended: met by the player at `receiver` (court metres), came down at `landing`, or not known. */
  end?: { kind: 'hit'; receiver?: CourtPoint; height?: HitHeight } | { kind: 'floor'; landing?: CourtPoint };
}

export interface FlightFit {
  t0: number;
  t1: number;
  start: FlightState;
  /** Samples every 1/60 s from t0 to t1, video clock. */
  samples: { t: number; p: CourtPoint; speedKmh: number }[];
  /** Speed off the racket, km/h. */
  startKmh: number;
  apex: CourtPoint;
  /** Height over the net where the shuttle crossed it (negative: below the tape), or null when it did not cross. */
  netClearance: number | null;
  /** RMS picture error of the sightings (pixels), or null when there were too few to fit. */
  rmsPx: number | null;
  /** fitted: from the sightings; priors: from where the players stood only, the sightings were too few. */
  quality: 'fitted' | 'rough' | 'priors';
  /** Position and speed at a time on the video clock (clamped to the flight). */
  at(t: number): { p: CourtPoint; speedKmh: number };
}

/** Pixel noise of a sighting at 1920 wide. */
const OBS_SIGMA_PX = 5;
const MIN_OBS = 4;

/**
 * Fits the 3D flight of one shot. One camera sees only a direction to the shuttle, not its distance; what fixes the distance is
 * the physics (gravity and drag act in metres, so how the picture path bends tells its size) together with where the players stood:
 * the hit was made near the hitter's body and the shuttle went to the next hitter or came down on the floor. Those are soft
 * conditions (priors), so the sightings win wherever they are clear.
 */
export function fitFlight(cam: CourtCamera, input: FlightInput): FlightFit | null {
  const T = input.t1 - input.t0;
  if (!(T > 0.05 && T < 4)) return null;
  const pxScale = cam.width / 1920;
  const obs = mainChain(input.obs.filter((o) => o.t >= input.t0 - 1e-6 && o.t <= input.t1 + 1e-6), pxScale);
  const sigmaPx = OBS_SIGMA_PX * pxScale;

  const [z0, z0s] = CONTACT_Z[input.hitHeight ?? 'unknown'];
  const hitter = input.hitter;
  const end = input.end;
  const receiver = end?.kind === 'hit' ? end.receiver : undefined;
  const landing = end?.kind === 'floor' ? end.landing : undefined;
  const [z1, z1s] = end?.kind === 'hit' ? CONTACT_Z[end.height ?? 'unknown'] : [0, 0.1];

  const residuals = (x: number[], withObs = true): number[] => {
    const start: FlightState = { p: { x: x[0], y: x[1], z: x[2] }, v: { x: x[3], y: x[4], z: x[5] } };
    const path = simulate(start, T);
    const r: number[] = [];
    if (withObs) {
      for (const o of obs) {
        const q = cam.project(stateAt(path, o.t - input.t0).p);
        if (!q) { r.push(50, 50); continue; }
        // a robust (Cauchy-like) weight, so one wrong sighting does not drag the whole flight
        const ex = (q.x - o.px.x) / sigmaPx, ey = (q.y - o.px.y) / sigmaPx;
        const e = Math.hypot(ex, ey);
        const w = e > 3 ? Math.sqrt((3 * (2 * e - 3)) / (e * e)) : 1;
        r.push(ex * w, ey * w);
      }
    }
    // start: near the hitter's body, at a contact height
    if (hitter) {
      r.push((x[0] - hitter.x) / 1.0, (x[1] - hitter.y) / 1.0);
    } else {
      r.push((x[0] - COURT_W / 2) / 5, (x[1] - COURT_L / 2) / 8);
    }
    r.push((x[2] - z0) / z0s);
    const e = stateAt(path, T).p;
    if (receiver) r.push((e.x - receiver.x) / 1.2, (e.y - receiver.y) / 1.2);
    if (landing) r.push((e.x - landing.x) / 0.6, (e.y - landing.y) / 0.6);
    if (end) r.push((e.z - z1) / z1s);
    // the shuttle never goes below the floor, and rarely above 12 m
    let below = 0;
    let above = 0;
    for (let i = 0; i < path.length; i += 3) {
      below = Math.max(below, -path[i].p.z);
      above = Math.max(above, path[i].p.z - 12);
    }
    r.push(below / 0.05, above / 0.5);
    // shuttles leave the racket at 5 to 120 m/s
    const sp = Math.hypot(x[3], x[4], x[5]);
    r.push(sp > 120 ? (sp - 120) / 2 : sp < 3 ? (3 - sp) / 1 : 0);
    return r;
  };

  // starting guesses: the hitter (or the first sighting put on a contact-height plane), towards the receiver, landing or last sighting
  const starts: number[][] = [];
  const p0s: CourtPoint[] = [];
  if (hitter) p0s.push({ x: hitter.x, y: hitter.y, z: z0 });
  if (obs.length) {
    const q = cam.onPlane(obs[0].px, z0);
    if (q && q.x > -3 && q.x < COURT_W + 3 && q.y > -3 && q.y < COURT_L + 3) p0s.push(q);
  }
  if (!p0s.length) p0s.push({ x: COURT_W / 2, y: COURT_L * 0.75, z: z0 });
  const targets: CourtPoint[] = [];
  if (receiver) targets.push(receiver);
  if (landing) targets.push(landing);
  if (obs.length >= 2) {
    const q = cam.onPlane(obs[obs.length - 1].px, end?.kind === 'floor' ? 0.2 : z1);
    if (q && q.x > -3 && q.x < COURT_W + 3 && q.y > -3 && q.y < COURT_L + 3) targets.push(q);
  }
  if (!targets.length) for (const p of p0s) targets.push({ x: COURT_W - p.x, y: COURT_L - p.y, z: 1.5 });
  const L = (TERMINAL_MS * TERMINAL_MS) / GRAVITY;
  for (const p0 of p0s) {
    for (const tgt of targets) {
      const d = Math.hypot(tgt.x - p0.x, tgt.y - p0.y);
      const vh = Math.min(110, (L / T) * (Math.exp(Math.min(d, 25) / L) - 1));
      const ux = d > 1e-6 ? (tgt.x - p0.x) / d : 0;
      const uy = d > 1e-6 ? (tgt.y - p0.y) / d : 1;
      for (const lift of [-0.4, 0, 0.5, 1.2, 2.5]) starts.push([p0.x, p0.y, p0.z, vh * ux, vh * uy, Math.max(2, vh) * lift]);
    }
  }

  const useObs = obs.length >= MIN_OBS;
  const steps = [1e-3, 1e-3, 1e-3, 1e-3, 1e-3, 1e-3];
  // quick screen of each guess, then the full fit from the best few
  const ranked = starts
    .map((x0) => ({ x0, c: residuals(x0, useObs).reduce((s, v) => s + v * v, 0) }))
    .sort((a, b) => a.c - b.c)
    .slice(0, 3);
  let best: { x: number[]; cost: number } | null = null;
  for (const { x0 } of ranked) {
    const fit = levenbergMarquardt((x) => residuals(x, useObs), x0, { steps, maxIterations: 40, tolerance: 1e-6 });
    if (!best || fit.cost < best.cost) best = fit;
  }
  if (!best) return null;
  const x = best.x;
  const start: FlightState = { p: { x: x[0], y: x[1], z: x[2] }, v: { x: x[3], y: x[4], z: x[5] } };
  const path = simulate(start, T);

  let rmsPx: number | null = null;
  if (useObs) {
    let s = 0;
    for (const o of obs) {
      const q = cam.project(stateAt(path, o.t - input.t0).p);
      s += q ? (q.x - o.px.x) ** 2 + (q.y - o.px.y) ** 2 : 1e6;
    }
    rmsPx = Math.sqrt(s / obs.length);
  }

  let apex = path[0].p;
  let netClearance: number | null = null;
  for (let i = 0; i < path.length; i++) {
    if (path[i].p.z > apex.z) apex = path[i].p;
    if (i > 0 && netClearance == null) {
      const a = path[i - 1].p, b = path[i].p;
      const half = COURT_L / 2;
      if ((a.y - half) * (b.y - half) <= 0 && a.y !== b.y) {
        const w = (half - a.y) / (b.y - a.y);
        const z = a.z + (b.z - a.z) * w;
        const xx = a.x + (b.x - a.x) * w;
        netClearance = z - netHeightAt(xx);
      }
    }
  }

  const kmh = (v: CourtPoint) => Math.hypot(v.x, v.y, v.z) * 3.6;
  const samples: FlightFit['samples'] = [];
  for (let t = 0; t <= T + 1e-9; t += 1 / 60) {
    const s = stateAt(path, t);
    samples.push({ t: input.t0 + t, p: s.p, speedKmh: kmh(s.v) });
  }
  const goodPx = 12 * pxScale;
  return {
    t0: input.t0,
    t1: input.t1,
    start,
    samples,
    startKmh: kmh(start.v),
    apex,
    netClearance,
    rmsPx,
    quality: !useObs ? 'priors' : (rmsPx as number) <= goodPx ? 'fitted' : 'rough',
    at(t: number) {
      const s = stateAt(path, Math.max(0, Math.min(T, t - input.t0)));
      return { p: s.p, speedKmh: kmh(s.v) };
    },
  };
}

/**
 * The longest run of sightings that join up in the picture. A hall with several courts gives the model more than one shuttle, and
 * the sighting filter can let two interleave (ours, then the next court's, then ours again); no single flight fits both. Each
 * sighting joins the chain whose last point is nearest, if it is within reach of it; otherwise it starts a new chain.
 */
export function mainChain(obs: FlightInput['obs'], pxScale = 1): FlightInput['obs'] {
  if (obs.length < 3) return obs;
  const chains: FlightInput['obs'][] = [];
  for (const o of obs) {
    let best: FlightInput['obs'] | null = null;
    let bestD = Infinity;
    for (const c of chains) {
      const last = c[c.length - 1];
      const dt = o.t - last.t;
      if (dt <= 0 || dt > 0.4) continue;
      const d = Math.hypot(o.px.x - last.px.x, o.px.y - last.px.y);
      const reach = (40 + 24000 * dt) * pxScale;
      if (d <= reach && d < bestD) { bestD = d; best = c; }
    }
    if (best) best.push(o);
    else chains.push([o]);
  }
  chains.sort((a, b) => b.length - a.length);
  return chains[0];
}
