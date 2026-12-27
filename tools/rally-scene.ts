/**
 * Builds the "rally analysis" scene (src/rallyExport/scene.ts) from a recorded shuttle track, the way the export will on the phone:
 * rallies and hits from the app's own shuttle logic (as tools/analyze-track.ts), the camera from the court corners, one 3D flight
 * per shot, and, when the video is given, the hits heard in its sound. Prints each shot and writes the scene as JSON for the renderer.
 *
 *   npx tsx tools/rally-scene.ts track.csv --corners corners.json [--video game.mp4] [--from 0] [--to 120] [--singles] [--out scene.json]
 *
 * track.csv is a TrackNet-style prediction file (Frame,Visibility,X,Y in video pixels); its `<name>.json` (fps, width, height,
 * frames) is read from next to it when there, else give --fps --width --height, or --video to read them from the file with ffprobe.
 * There are no players in a bare track, so the flights lean only on the sightings and the court (the hitter's spot is where the
 * shuttle turned).
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { courtMap, floorPosition, type Corners } from '../src/analysis/court';
import type { ShotRecord } from '../src/analysis/overlay';
import { ModelTrackFilter, type ModelFrame } from '../src/analysis/modelTrack';
import { isRallyOver, judgeRally } from '../src/analysis/rallyEnd';
import { ShuttleEstimator, type ShotEvent } from '../src/analysis/shuttleStats';
import { parseTracknetCsv } from '../src/analysis/tracknetCsv';
import type { MatchConfig, Rally } from '../src/engine/types';
import { calibrateFromCorners } from '../src/rallyExport/camera';
import { buildScene } from '../src/rallyExport/scene';

const args = process.argv.slice(2);
const flag = (name: string) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const csvFile = args.find((a) => !a.startsWith('--') && a.endsWith('.csv'));
if (!csvFile || !flag('--corners')) {
  console.error('usage: tsx tools/rally-scene.ts track.csv --corners corners.json [--video game.mp4] [--from s] [--to s] [--singles] [--out scene.json]');
  process.exit(1);
}
const video = flag('--video');
const singles = args.includes('--singles');
const metaFile = csvFile.replace(/\.csv$/, '.json');
const meta = existsSync(metaFile) ? JSON.parse(readFileSync(metaFile, 'utf8')) : {};
let probe: { width?: number; height?: number; fps?: number; duration?: number } = {};
if (video) {
  const out = execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height,r_frame_rate:format=duration', '-of', 'json', video], { encoding: 'utf8' });
  const j = JSON.parse(out);
  const [n, d] = String(j.streams?.[0]?.r_frame_rate ?? '0/1').split('/').map(Number);
  probe = { width: j.streams?.[0]?.width, height: j.streams?.[0]?.height, fps: d ? n / d : undefined, duration: Number(j.format?.duration) };
}
const fps = Number(flag('--fps') ?? meta.fps ?? probe.fps ?? 60);
const width = Number(flag('--width') ?? meta.width ?? probe.width ?? 1920);
const height = Number(flag('--height') ?? meta.height ?? probe.height ?? 1080);
const from = Number(flag('--from') ?? 0);
const corners = JSON.parse(readFileSync(flag('--corners')!, 'utf8')) as Corners;

const px = (p: { x: number; y: number }) => ({ x: p.x * 1920, y: p.y * 1080 });
const map = courtMap({ farLeft: px(corners.farLeft), farRight: px(corners.farRight), nearRight: px(corners.nearRight), nearLeft: px(corners.nearLeft) });
const toFloor = (x: number, y: number) => floorPosition(map, { x: x * 1920, y: y * 1080 });

const raw = parseTracknetCsv(readFileSync(csvFile, 'utf8'), fps, meta.frames);
const to = Number(flag('--to') ?? raw.length / fps);
const frames: ModelFrame[] = raw
  .filter((r) => r.t >= from && r.t <= to)
  .map((r) => (r.track ? { t: r.t, x: r.track.x / width, y: r.track.y / height } : { t: r.t }));

// rallies and hits, as the app finds them while recording
const filter = new ModelTrackFilter();
// No players in a bare track: the hitter is taken to stand under the shuttle where it turned, at a usual contact height (1.8 m).
// A turn that puts them well off the court is the ceiling, a wall or the next court, not a hit.
const camera = calibrateFromCorners(corners, width, height);
const hitterAt = (h: { x: number; y: number }) => {
  const p = camera?.onPlane({ x: h.x * width, y: h.y * height }, 1.8);
  if (!p) return null;
  const u = p.x / 6.1, v = p.y / 13.4;
  return u > -0.15 && u < 1.15 && v > -0.1 && v < 1.1 ? { u, v } : null;
};
const estimator = new ShuttleEstimator(toFloor, hitterAt);
const sightings: { t: number; x: number; y: number }[] = [];
const rallies: Rally[] = [];
const shots: ShotRecord[] = [];
const keepShots = (list: ShotEvent[]) => {
  for (const e of list) {
    shots.push({
      t: (e.t - from) * 1000, number: e.number, player: null, type: e.type, note: e.note, confidence: e.confidence,
      kmh: e.kmh, metres: e.metres, height: e.height, from: e.from, to: e.to,
    });
  }
};
const SEQ = 8;
for (let i = 0; i + SEQ <= frames.length; i += SEQ) {
  const win = frames.slice(i, i + SEQ);
  const now = win[SEQ - 1].t;
  for (const s of filter.push(win)) {
    estimator.push(s);
    sightings.push({ t: s.t - from, x: s.x * width, y: s.y * height });
  }
  keepShots(estimator.takeShots());
  const trace = estimator.trace();
  if (!isRallyOver(trace, now, singles)) continue;
  const verdict = judgeRally(trace, now, singles);
  if (trace.firstSeen && trace.lastSeen && trace.shots >= 1) {
    rallies.push({
      winner: verdict?.winner ?? 'A', source: 'auto', confidence: verdict?.confidence ?? 0,
      startMs: (trace.firstSeen.t - from) * 1000, endMs: (trace.lastSeen.t - from) * 1000, shots: trace.shots,
    });
  }
  estimator.newRally();
  keepShots(estimator.takeShots());
  filter.reset();
}

// the sound, as 16 kHz mono floats
let audio: { samples: Float32Array; sampleRate: number } | undefined;
if (video) {
  const sr = 16000;
  try {
    const buf = execFileSync('ffmpeg', ['-v', 'error', '-ss', String(from), '-t', String(to - from), '-i', video, '-vn', '-ac', '1', '-ar', String(sr), '-f', 'f32le', '-'], { maxBuffer: 1 << 30 });
    audio = { samples: new Float32Array(buf.buffer, buf.byteOffset, Math.floor(buf.byteLength / 4)), sampleRate: sr };
  } catch {
    console.warn('No sound read from the video (it may have no audio track).');
  }
}

const config: MatchConfig = { type: singles ? 'singles' : 'doubles', players: singles ? { A: ['Near'], B: ['Far'] } : { A: ['Near 1', 'Near 2'], B: ['Far 1', 'Far 2'] }, bestOf: 1, firstServer: 'A' };
const t0 = Date.now();
const scene = buildScene({
  session: flag('--session') ?? 'OFFLINE',
  video: { width, height, fps, duration: to - from },
  config, corners, rallies, shots, shuttle: sightings, audio,
  // 50 slices a second, so the renderer's scrolling sound strip stays sharp
  waveformBins: Math.max(600, Math.round((to - from) * 50)),
});

const cam = scene.camera;
console.log(cam
  ? `Camera: ${cam.position.z.toFixed(2)} m up, ${(cam.position.y - 13.4).toFixed(1)} m behind the near baseline, ${cam.position.x.toFixed(1)} m across; lens ${cam.hfovDeg.toFixed(0)} degrees wide (${cam.focalSource}); corners fit to ${cam.rmsPx.toFixed(1)} px.`
  : 'No camera: the corners did not give one.');
console.log(`${rallies.length} rallies, ${shots.length} shots, ${sightings.length} sightings${audio ? `, ${scene.audio?.events.filter((e) => e.kind === 'hit').length} hit sounds` : ''}. Built in ${Date.now() - t0} ms.\n`);
console.log(' rally shot  time     quality  sightings  px rms  start km/h  apex m  net m');
for (const s of scene.segments) {
  const n = sightings.filter((o) => o.t >= s.t0 && o.t <= s.t1).length;
  console.log(`${String(s.rally).padStart(5)}  ${s.label.padEnd(4)} ${s.t0.toFixed(2).padStart(7)}  ${s.quality.padEnd(8)} ${String(n).padStart(9)}  ${(s.rmsPx == null ? '-' : s.rmsPx.toFixed(1)).padStart(6)}  ${s.startKmh.toFixed(0).padStart(10)}  ${s.apexZ.toFixed(2).padStart(6)}  ${s.netClearance == null ? '   --' : s.netClearance.toFixed(2).padStart(5)}`);
}
const q = (k: string) => scene.segments.filter((s) => s.quality === k).length;
console.log(`\n${q('fitted')} fitted, ${q('rough')} rough, ${q('priors')} from the court only.`);
if (flag('--out')) writeFileSync(flag('--out')!, JSON.stringify(scene));
