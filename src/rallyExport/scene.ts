import { COURT_L, COURT_W, type Corners } from '../analysis/court';
import type { OverlaySnapshot, ShotRecord } from '../analysis/overlay';
import type { MatchConfig, Rally, Side } from '../engine/types';
import { detectAudioEvents, fuseContacts, waveformPeaks, type AudioEvent, type Contact } from './audioHits';
import { calibrateFromCorners, cameraFromPose, courtPoint, distance, type CalibrateOptions, type CourtCamera, type CourtPoint } from './camera';
import { fitFlight, type FlightFit, type FlightInput, type HitHeight } from './flight';

/**
 * Everything the "rally analysis" export draws, worked out once for the whole recording: the camera, the players' floor positions,
 * one 3D flight per shot, the sound with its hits, and the rallies. It is plain data (JSON), so the same file feeds the offline
 * renderer and the phone's exporter. `frameAt` turns it into what one video frame shows.
 */
export interface AnalysisScene {
  version: 1;
  session: string;
  video: { width: number; height: number; fps: number; duration: number };
  camera: {
    f: number; hfovDeg: number; position: CourtPoint; focalSource: CourtCamera['focalSource']; rmsPx: number;
    /** The pose, so a renderer can project court points into the video (cameraFromPose). */
    R: CourtCamera['R']; t: CourtCamera['t'];
  } | null;
  players: ScenePlayer[];
  /**
   * Court corners as fractions of the video frame. Floor positions are put on the video through them (the same mapping as the
   * overlay drawn while recording), which is exact at the corners whatever the lens; the camera model adds only the height.
   */
  corners: Corners | null;
  /** Floor positions over time, court metres, one entry per player (null = not seen). */
  playerTracks: { t: number; pos: ({ x: number; y: number } | null)[] }[];
  rallies: { number: number; start: number; end: number; winner?: Side }[];
  segments: Segment[];
  contacts: Contact[];
  audio: { duration: number; waveform: number[]; events: { t: number; kind: AudioEvent['kind'] }[] } | null;
}

export interface ScenePlayer { index: number; label: string; color: PlayerColor; name: string; side: Side }

/** The reference's player colours, in order: P1 lime, P2 orange, P3 black (drawn pink), P4 blue. */
export type PlayerColor = 'lime' | 'orange' | 'black' | 'blue';
export const PLAYER_COLORS: PlayerColor[] = ['lime', 'orange', 'black', 'blue'];

/** One shot: from a hit to the next hit (or the landing), with its 3D flight. */
export interface Segment {
  /** Side letter and the shot's number in the rally, as "A5" or "B3". */
  label: string;
  rally: number;
  number: number;
  player: number | null;
  side: Side;
  type?: string;
  t0: number;
  t1: number;
  quality: FlightFit['quality'];
  /** How far the fitted flight is from the sightings in the picture, pixels (null with too few sightings). */
  rmsPx: number | null;
  startKmh: number;
  apexZ: number;
  netClearance: number | null;
  /** [t, x, y, z, km/h] every 1/60 s. */
  samples: [number, number, number, number, number][];
}

export interface SceneInput {
  session: string;
  video: { width: number; height: number; fps: number; duration: number };
  config: MatchConfig;
  /** Court corners as fractions of the video frame (OverlayData.corners). */
  corners: Corners | null;
  calibration?: CalibrateOptions;
  /** Overlay snapshots (t in ms since the recording started, which is the video clock). */
  snapshots?: OverlaySnapshot[];
  shots?: ShotRecord[];
  rallies: Rally[];
  /** Shuttle sightings in video pixels, t in seconds on the video clock. */
  shuttle?: { t: number; x: number; y: number }[];
  /** The recording's sound, mono. */
  audio?: { samples: Float32Array; sampleRate: number };
  /** How many slices the waveform strip has. Default 600. */
  waveformBins?: number;
}

/** Floor position of each player at time t, from the snapshots around it. */
function playersAt(tracks: AnalysisScene['playerTracks'], n: number, t: number): ({ x: number; y: number } | null)[] {
  const out: ({ x: number; y: number } | null)[] = new Array(n).fill(null);
  if (!tracks.length) return out;
  let lo = 0, hi = tracks.length - 1, i = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (tracks[mid].t <= t) { i = mid; lo = mid + 1; } else hi = mid - 1;
  }
  const a = i >= 0 ? tracks[i] : undefined;
  const b = tracks[i + 1];
  for (let p = 0; p < n; p++) {
    const pa = a?.pos[p], pb = b?.pos[p];
    if (pa && pb && a && b && b.t - a.t < 1.5) {
      const w = (t - a.t) / (b.t - a.t);
      out[p] = { x: pa.x + (pb.x - pa.x) * w, y: pa.y + (pb.y - pa.y) * w };
    } else if (pa && a && t - a.t < 1.5) out[p] = pa;
    else if (pb && b && b.t - t < 0.3) out[p] = pb;
  }
  return out;
}

const HEIGHT_OF: Record<string, HitHeight> = { overhead: 'overhead', side: 'side', low: 'low' };

/** Builds the scene. Pure: give it the saved game and, when available, the sound and the shuttle sightings. */
export function buildScene(input: SceneInput): AnalysisScene {
  const { width, height } = input.video;
  const cam = input.corners ? calibrateFromCorners(input.corners, width, height, input.calibration) : null;

  const names = [...input.config.players.A, ...input.config.players.B];
  const nA = input.config.players.A.length;
  const players: ScenePlayer[] = names.map((name, i) => ({
    index: i, label: `P${i + 1}`, color: PLAYER_COLORS[i % PLAYER_COLORS.length], name, side: i < nA ? 'A' : 'B',
  }));

  const playerTracks: AnalysisScene['playerTracks'] = (input.snapshots ?? []).map((s) => {
    const pos: ({ x: number; y: number } | null)[] = new Array(names.length).fill(null);
    for (const tr of s.tracks) {
      if (tr.lost) continue;
      const p = s.assign[tr.id] ?? tr.id;
      if (p >= 0 && p < names.length) pos[p] = { x: tr.u * COURT_W, y: tr.v * COURT_L };
    }
    return { t: s.t / 1000, pos };
  });

  const rallies = input.rallies
    .filter((r) => r.startMs != null && r.endMs != null)
    .map((r, i) => ({ number: i + 1, start: (r.startMs as number) / 1000, end: (r.endMs as number) / 1000, winner: r.winner }));
  const rallyOf = (t: number) => rallies.find((r) => t >= r.start - 0.5 && t <= r.end + 0.5);

  // sound
  let audio: AnalysisScene['audio'] = null;
  let events: AudioEvent[] = [];
  if (input.audio && input.audio.samples.length) {
    events = detectAudioEvents(input.audio.samples, input.audio.sampleRate);
    audio = {
      duration: input.audio.samples.length / input.audio.sampleRate,
      waveform: waveformPeaks(input.audio.samples, input.waveformBins ?? 600),
      events: events.map((e) => ({ t: e.t, kind: e.kind })),
    };
  }

  // hits: the named shots, timed by the sound where it agrees
  const shots = [...(input.shots ?? [])].sort((a, b) => a.t - b.t);
  const hitterPos = (s: ShotRecord): CourtPoint | undefined => {
    if (s.from) return courtPoint(s.from.u, s.from.v);
    if (s.player != null) {
      const p = playersAt(playerTracks, names.length, s.t / 1000)[s.player];
      if (p) return { x: p.x, y: p.y, z: 0 };
    }
    return undefined;
  };
  const contacts = fuseContacts(shots.map((s) => s.t / 1000), events, {
    rallies,
    soundDistanceM: (i) => {
      const p = hitterPos(shots[i]);
      return cam && p ? distance({ ...p, z: 1.5 }, cam.position) : 0;
    },
  });
  const contactTime = new Map<number, number>();
  for (const c of contacts) if (c.hit != null) contactTime.set(c.hit, c.t);

  // flights
  const sightings = [...(input.shuttle ?? [])].sort((a, b) => a.t - b.t);
  const segments: Segment[] = [];
  if (cam) {
    shots.forEach((s, i) => {
      const t0 = contactTime.get(i) ?? s.t / 1000;
      const rally = rallyOf(t0);
      if (!rally) return;
      const next = shots[i + 1];
      const nextT = next ? contactTime.get(i + 1) ?? next.t / 1000 : undefined;
      const nextInRally = next && nextT != null && nextT <= rally.end + 0.5 && next.number > s.number;
      const t1 = nextInRally ? (nextT as number) : Math.min(rally.end, t0 + 3);
      if (!(t1 - t0 > 0.1)) return;
      const hitter = hitterPos(s);
      const end = nextInRally
        ? { kind: 'hit' as const, receiver: hitterPos(next as ShotRecord), height: next?.height ? HEIGHT_OF[next.height] : undefined }
        : { kind: 'floor' as const, landing: s.to ? courtPoint(s.to.u, s.to.v) : undefined };
      const obs = sightings.filter((o) => o.t >= t0 && o.t <= t1).map((o) => ({ t: o.t, px: { x: o.x, y: o.y } }));
      const pieces = fitWithSplits(cam, { t0, t1, obs, hitter, hitHeight: s.height ? HEIGHT_OF[s.height] : undefined, end });
      pieces.forEach((fit, k) => {
        // the first piece is the named shot; later pieces are hits the video missed, found from the sightings
        const known = k === 0;
        const side: Side = known && s.player != null ? (s.player < nA ? 'A' : 'B') : fit.start.p.y < COURT_L / 2 ? 'B' : 'A';
        const r3 = (v: number) => Math.round(v * 1000) / 1000;
        segments.push({
          label: '', rally: rally.number, number: 0, player: known ? s.player : null, side, type: known ? s.type : undefined,
          t0: fit.t0, t1: fit.t1, quality: fit.quality, rmsPx: fit.rmsPx == null ? null : Math.round(fit.rmsPx * 10) / 10,
          startKmh: fit.startKmh, apexZ: fit.apex.z, netClearance: fit.netClearance,
          samples: fit.samples.map((q) => [r3(q.t), r3(q.p.x), r3(q.p.y), r3(q.p.z), Math.round(q.speedKmh * 10) / 10]),
        });
      });
    });
  }
  // number the shots of each rally in order, now that missed hits may have been added
  const count = new Map<number, number>();
  for (const seg of segments) {
    const n = (count.get(seg.rally) ?? 0) + 1;
    count.set(seg.rally, n);
    seg.number = n;
    seg.label = `${seg.side}${n}`;
  }

  return {
    version: 1,
    session: input.session,
    video: input.video,
    corners: input.corners,
    camera: cam ? { f: cam.f, hfovDeg: cam.hfovDeg, position: cam.position, focalSource: cam.focalSource, rmsPx: cam.rmsPx, R: cam.R, t: cam.t } : null,
    players,
    playerTracks,
    rallies,
    segments,
    contacts,
    audio,
  };
}

/** The real camera of a scene, to project court points into the video; null when the scene has none. */
export function sceneCamera(scene: AnalysisScene): CourtCamera | null {
  const c = scene.camera;
  return c ? cameraFromPose(scene.video.width, scene.video.height, c.f, c.R, c.t) : null;
}

/** What the header says. */
export type SceneState = 'READY' | 'RALLY' | 'RECOVERY' | 'BETWEEN RALLIES';
/** After a rally ends, this long is "recovery"; this long before the next serve is "ready". */
export const RECOVERY_S = 2.5;
export const READY_S = 2;

export interface FrameState {
  t: number;
  frame: number;
  state: SceneState;
  /** "RALLY 02", "BETWEEN RALLIES" and so on. */
  stateLabel: string;
  rally: number | null;
  players: { label: string; color: PlayerColor; side: Side; x: number; y: number }[];
  /** The shot in the air, if any. */
  shot: {
    label: string;
    type?: string;
    quality: Segment['quality'];
    shuttle: CourtPoint;
    /** The flight so far, court metres. */
    trail: CourtPoint[];
    heightM: number;
    speedKmh: number;
    /** Shown once the shuttle has passed the net. */
    netClearance: number | null;
    /**
     * No sightings of the shuttle backed this flight: it is a guess from where it was hit and came down. Drawn as a guess, with no
     * height, speed or net clearance.
     */
    estimated: boolean;
  } | null;
  /** Where each hit of the current rally so far was made, numbered (the small markers on the top view). */
  contacts: { number: number; x: number; y: number; side: Side }[];
  /** Playhead as a fraction of the audio strip. */
  audioPlayhead: number | null;
}

/** What one frame of the export shows at time t (seconds on the video clock). */
export function frameAt(scene: AnalysisScene, t: number): FrameState {
  const frame = Math.floor(t * scene.video.fps + 1e-6);
  const rally = scene.rallies.find((r) => t >= r.start && t <= r.end) ?? null;
  let state: SceneState;
  if (rally) state = 'RALLY';
  else {
    const before = [...scene.rallies].reverse().find((r) => r.end < t);
    const next = scene.rallies.find((r) => r.start > t);
    if (before && t - before.end <= RECOVERY_S) state = 'RECOVERY';
    else if (!before || (next && next.start - t <= READY_S)) state = 'READY';
    else state = 'BETWEEN RALLIES';
  }
  const stateLabel = rally ? `RALLY ${String(rally.number).padStart(2, '0')}` : state;

  const pos = playersAt(scene.playerTracks, scene.players.length, t);
  const players = scene.players.flatMap((p, i) => (pos[i] ? [{ label: p.label, color: p.color, side: p.side, x: pos[i]!.x, y: pos[i]!.y }] : []));

  let shot: FrameState['shot'] = null;
  const seg = rally ? scene.segments.find((s) => s.rally === rally.number && t >= s.t0 && t < s.t1) : undefined;
  if (seg && seg.samples.length && plausible(seg)) {
    const k = Math.min(seg.samples.length - 1, Math.max(0, Math.floor((t - seg.t0) * 60)));
    const at = (q: Segment['samples'][number]): CourtPoint => ({ x: q[1], y: q[2], z: q[3] });
    const cur = seg.samples[k];
    const trail = seg.samples.slice(0, k + 1).map(at);
    const crossed = trail.length > 1 && (trail[0].y - COURT_L / 2) * (trail[trail.length - 1].y - COURT_L / 2) <= 0;
    shot = {
      label: seg.label, type: seg.type, quality: seg.quality, shuttle: at(cur), trail,
      heightM: cur[3], speedKmh: cur[4], netClearance: crossed ? seg.netClearance : null,
      estimated: seg.quality === 'priors',
    };
  }

  const contacts = rally
    ? scene.segments.filter((s) => s.rally === rally.number && s.t0 <= t && s.samples.length)
        .map((s) => ({ number: s.number, x: s.samples[0][1], y: s.samples[0][2], side: s.side }))
    : [];

  const audioPlayhead = scene.audio && scene.audio.duration > 0 ? Math.max(0, Math.min(1, t / scene.audio.duration)) : null;
  return { t, frame, state, stateLabel, rally: rally?.number ?? null, players, shot, contacts, audioPlayhead };
}

/** Highest a shuttle goes in play (a very high serve or lift), and longest one is in the air between hits. */
export const MAX_APEX_M = 7;
export const MAX_FLIGHT_S = 3;

/**
 * A flight that could happen. A guessed flight (no sightings) between hits far apart in time must climb very high to take that long,
 * and a fit to a few stray sightings can do the same: such arcs are not drawn (the hit markers stay).
 */
export function plausible(seg: Segment): boolean {
  if (seg.apexZ > MAX_APEX_M) return false;
  if (seg.quality === 'priors' && seg.t1 - seg.t0 > MAX_FLIGHT_S) return false;
  return true;
}

/** Picture positions where the sightings turn sharply: places a hit the video missed may be. Strongest turns first. */
function turningPoints(obs: FlightInput['obs'], t0: number, t1: number): number[] {
  const out: { t: number; cos: number }[] = [];
  for (let i = 2; i + 2 < obs.length; i++) {
    const a = obs[i - 2].px, b = obs[i].px, c = obs[i + 2].px;
    const ux = b.x - a.x, uy = b.y - a.y, vx = c.x - b.x, vy = c.y - b.y;
    const n = Math.hypot(ux, uy) * Math.hypot(vx, vy);
    if (n < 1) continue;
    const cos = (ux * vx + uy * vy) / n;
    if (cos < 0.5 && obs[i].t - t0 > 0.15 && t1 - obs[i].t > 0.15) out.push({ t: obs[i].t, cos });
  }
  out.sort((p, q) => p.cos - q.cos);
  const picked: number[] = [];
  for (const p of out) if (picked.every((t) => Math.abs(t - p.t) > 0.1) && picked.length < 4) picked.push(p.t);
  return picked;
}

const weightedRms = (fits: FlightFit[], obs: FlightInput['obs']) => {
  let s = 0, n = 0;
  for (const f of fits) {
    const k = obs.filter((o) => o.t >= f.t0 && o.t <= f.t1).length;
    if (f.rmsPx == null) continue;
    s += f.rmsPx * f.rmsPx * k;
    n += k;
  }
  return n ? Math.sqrt(s / n) : Infinity;
};

/**
 * Fits one shot's flight, and when the sightings will not fit one flight (a hit the video missed, so two flights were joined),
 * splits it at the sharpest turn of the picture path that makes both halves fit far better. Up to two levels deep.
 */
export function fitWithSplits(cam: CourtCamera, input: FlightInput, depth = 0): FlightFit[] {
  const whole = fitFlight(cam, input);
  if (!whole) return [];
  if (whole.quality !== 'rough' || input.obs.length < 10 || depth >= 2) return [whole];
  let best: FlightFit[] | null = null;
  let bestRms = (whole.rmsPx as number) * 0.5;
  for (const tc of turningPoints(input.obs, input.t0, input.t1)) {
    const a = fitFlight(cam, { ...input, t1: tc, end: { kind: 'hit' } });
    if (!a) continue;
    const meet = a.at(tc).p;
    const b = fitFlight(cam, { ...input, t0: tc, hitter: { ...meet, z: 0 }, hitHeight: undefined });
    if (!b) continue;
    const rms = weightedRms([a, b], input.obs);
    if (rms < bestRms) { bestRms = rms; best = [a, b]; }
  }
  if (!best) return [whole];
  const [a, b] = best;
  return [
    ...fitWithSplits(cam, { ...input, t1: a.t1, end: { kind: 'hit' } }, depth + 1),
    ...fitWithSplits(cam, { ...input, t0: b.t0, hitter: { ...a.at(a.t1).p, z: 0 }, hitHeight: undefined }, depth + 1),
  ];
}
