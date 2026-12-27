/**
 * The Node half of the server analysis (server/worker runs it after the models): plays the models' output through the app's own game
 * logic (src/serverAnalysis/replay.ts), builds the rally-analysis scene (src/rallyExport/scene.ts) and writes results.json.
 *
 *   npx tsx tools/server-analysis.ts --game game.json --video-meta video.json --shuttle shuttle.csv --players players.jsonl \
 *     [--audio audio.f32 --audio-rate 16000] [--timings timings.json] --out results.json
 *
 * shuttle.csv: TrackNetV3's Frame,Visibility,X,Y in video pixels. players.jsonl: one line per analysed frame,
 * {"t": seconds, "people": [{"x","y","w","h","score","look":[Y,Cb,Cr],"kp":[x,y,c x13]}]} in fractions of the frame.
 * audio.f32: mono 32-bit float samples. video.json: {"width","height","fps","duration"}.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import type { ModelFrame } from '../src/analysis/modelTrack';
import { parseTracknetCsv } from '../src/analysis/tracknetCsv';
import { buildScene } from '../src/rallyExport/scene';
import { replayGame, type PlayerFrame } from '../src/serverAnalysis/replay';
import type { AnalysisResults, GameUpload } from '../src/serverAnalysis/results';

const args = process.argv.slice(2);
const flag = (n: string) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };
const need = (n: string) => { const v = flag(n); if (!v) { console.error(`missing ${n}`); process.exit(2); } return v; };

const t0 = Date.now();
const game = JSON.parse(readFileSync(need('--game'), 'utf8')) as GameUpload;
const video = JSON.parse(readFileSync(need('--video-meta'), 'utf8')) as AnalysisResults['video'];
const frames = Math.round(video.duration * video.fps);
const track = parseTracknetCsv(readFileSync(need('--shuttle'), 'utf8'), video.fps, frames);
const shuttle: ModelFrame[] = track.map((r) => (r.track ? { t: r.t, x: r.track.x / video.width, y: r.track.y / video.height } : { t: r.t }));
const players: PlayerFrame[] = readFileSync(need('--players'), 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
let audio: { samples: Float32Array; sampleRate: number } | undefined;
if (flag('--audio')) {
  const buf = readFileSync(flag('--audio')!);
  audio = { samples: new Float32Array(buf.buffer, buf.byteOffset, Math.floor(buf.byteLength / 4)), sampleRate: Number(flag('--audio-rate') ?? 16000) };
}
const timings: Record<string, number> = flag('--timings') ? JSON.parse(readFileSync(flag('--timings')!, 'utf8')) : {};

const frameAspect = video.width / video.height;
const replay = replayGame({ config: game.config, corners: game.corners, frameAspect, shuttle, players });
// Points entered by hand while recording win over the analysis: the analysis is only used when there are none.
const rallies = game.manualRallies?.length ? game.manualRallies : replay.rallies;
const tReplay = Date.now();

const scene = buildScene({
  session: game.session, video, config: game.config, corners: game.corners,
  snapshots: replay.snapshots, shots: replay.shots, rallies,
  shuttle: track.filter((r) => r.track).map((r) => ({ t: r.t, x: r.track!.x, y: r.track!.y })),
  audio,
});
const tScene = Date.now();

timings.replay_s = (tReplay - t0) / 1000;
timings.scene_s = (tScene - tReplay) / 1000;
const results: AnalysisResults = {
  version: 1, timings, video, config: game.config, corners: game.corners, rallies,
  overlay: { version: 1, frameAspect, corners: game.corners, snapshots: replay.snapshots, shots: replay.shots },
  scene, tally: replay.tally,
};
writeFileSync(need('--out'), JSON.stringify(results));
const s = scene.segments;
console.log(`${rallies.length} points (${replay.rallies.length} from the analysis), ${replay.shots.length} shots, ${s.length} 3D flights (${s.filter((x) => x.quality === 'fitted').length} fitted), ${replay.snapshots.length} overlay snapshots; replay ${timings.replay_s.toFixed(1)} s, scene ${timings.scene_s.toFixed(1)} s.`);
