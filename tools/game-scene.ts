/**
 * Builds the "rally analysis" scene (src/rallyExport/scene.ts) from a game shared from the phone ("Share game data (JSON)" on the
 * game screen, src/export/gameData.ts): the points, the players' floor positions and the named shots saved while recording, the
 * sound and size of the video, and, when given, a shuttle track of that video for the 3D flights. Then render it with
 * tools/rally-render.ts.
 *
 *   npx tsx tools/game-scene.ts game.json --video clean.mp4 [--track clean_ball.csv] [--out scene.json]
 *   npx tsx tools/rally-render.ts scene.json --video clean.mp4 --rally 1 --out rally1.mp4
 *
 * --video is the game's clean copy (or its video). --track is a TrackNet-style file of that same video (Frame,Visibility,X,Y in
 * its pixels; phase0/tools/run-coreml-video.sh makes one), its `<name>.json` read when there. Without a track the flights lean on
 * where the hitter stood and where the shuttle landed only. The phone's own shuttle log is not used: it is timed on the camera's
 * clock, not the video's.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { parseTracknetCsv } from '../src/analysis/tracknetCsv';
import type { GameExport } from '../src/export/gameData';
import { sceneFromGame } from '../src/rallyExport/fromGame';

const args = process.argv.slice(2);
const flag = (name: string) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const gameFile = args.find((a) => !a.startsWith('--') && a.endsWith('.json') && a !== flag('--out'));
const video = flag('--video');
if (!gameFile || !video) {
  console.error('usage: tsx tools/game-scene.ts game.json --video clean.mp4 [--track track.csv] [--out scene.json]');
  process.exit(1);
}
const game = JSON.parse(readFileSync(gameFile, 'utf8')) as GameExport;
if (game.version !== 1 || !game.recorded) {
  console.error(`${gameFile} is not a RallyCam game data file (version 1 with "recorded").`);
  process.exit(1);
}
const overlay = game.recorded.overlay;

const probe = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height,r_frame_rate:format=duration', '-of', 'json', video], { encoding: 'utf8' }));
const [fn, fd] = String(probe.streams?.[0]?.r_frame_rate ?? '30/1').split('/').map(Number);
const width = Number(probe.streams?.[0]?.width), height = Number(probe.streams?.[0]?.height);
const fps = fd ? fn / fd : 30;
const duration = Number(probe.format?.duration);

const warn: string[] = [];

// the shuttle, in video pixels on the video clock
let shuttle: { t: number; x: number; y: number }[] | undefined;
const track = flag('--track');
if (track) {
  const metaFile = track.replace(/\.csv$/, '.json');
  const meta = existsSync(metaFile) ? JSON.parse(readFileSync(metaFile, 'utf8')) : {};
  const tw = Number(meta.width ?? width), th = Number(meta.height ?? height);
  shuttle = parseTracknetCsv(readFileSync(track, 'utf8'), Number(meta.fps ?? fps), meta.frames)
    .flatMap((r) => (r.track ? [{ t: r.t, x: (r.track.x * width) / tw, y: (r.track.y * height) / th }] : []));
}

// the sound, as 16 kHz mono floats
let audio: { samples: Float32Array; sampleRate: number } | undefined;
try {
  const buf = execFileSync('ffmpeg', ['-v', 'error', '-i', video, '-vn', '-ac', '1', '-ar', '16000', '-f', 'f32le', '-'], { maxBuffer: 1 << 30 });
  if (buf.byteLength) audio = { samples: new Float32Array(buf.buffer, buf.byteOffset, Math.floor(buf.byteLength / 4)), sampleRate: 16000 };
} catch {
  warn.push('No sound read from the video.');
}

const t0 = Date.now();
const { scene, notes } = sceneFromGame({ game, video: { width, height, fps, duration }, audio, shuttle });
warn.push(...notes);

for (const w of warn) console.warn(`Note: ${w}`);
const cam = scene.camera;
console.log(cam ? `Camera: ${cam.position.z.toFixed(2)} m up, lens ${cam.hfovDeg.toFixed(0)} degrees wide; corners fit to ${cam.rmsPx.toFixed(1)} px.` : 'No camera.');
const q = (k: string) => scene.segments.filter((s) => s.quality === k).length;
console.log(`${scene.rallies.length} rallies, ${overlay?.shots?.length ?? 0} named shots, ${scene.segments.length} flights (${q('fitted')} fitted, ${q('rough')} rough, ${q('priors')} from the court only), `
  + `${scene.playerTracks.length} player snapshots, ${shuttle?.length ?? 0} shuttle sightings, ${scene.audio?.events.filter((e) => e.kind === 'hit').length ?? 0} hit sounds. Built in ${Date.now() - t0} ms.`);
const out = flag('--out') ?? gameFile.replace(/(\.game)?\.json$/, '.scene.json');
writeFileSync(out, JSON.stringify(scene));
console.log(`Wrote ${out}.`);
