/**
 * Renders the "rally analysis" dashboard (src/rallyExport/dashboard.ts) from a scene file (tools/rally-scene.ts) into an MP4,
 * offline: phase B of the export. With --video the recording fills the video panel (and its sound goes into the MP4); without it
 * the panel shows the court as the camera saw it, with the shuttle and players marked.
 *
 *   npx tsx tools/rally-render.ts scene.json [--video game.mp4] [--rally 3 | --from s --to s] [--fps 30] [--out out.mp4]
 *   npx tsx tools/rally-render.ts scene.json --still 12.5 [--video game.mp4] --out frame.png
 *
 * --rally renders one rally with 2 s either side. Times are seconds on the scene's clock (the video's, less any --from given to
 * rally-scene). Drawing uses @napi-rs/canvas (a dev dependency); encoding needs ffmpeg with libx264 on the PATH.
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { createCanvas, type SKRSContext2D } from '@napi-rs/canvas';
import { DASH_H, DASH_W, drawDashboard, LAYOUT, type Ctx2D } from '../src/rallyExport/dashboard';
import { frameAt, sceneCamera, type AnalysisScene } from '../src/rallyExport/scene';

const args = process.argv.slice(2);
const flag = (name: string) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const sceneFile = args.find((a) => !a.startsWith('--') && a.endsWith('.json'));
if (!sceneFile) {
  console.error('usage: tsx tools/rally-render.ts scene.json [--video game.mp4] [--rally n | --from s --to s] [--fps 30] [--still s] [--out out.mp4]');
  process.exit(1);
}
const scene = JSON.parse(readFileSync(sceneFile, 'utf8')) as AnalysisScene;
const video = flag('--video');
/** Where the scene's clock starts in the video file (the --from given to rally-scene). */
const videoOffset = Number(flag('--video-offset') ?? 0);
const fps = Number(flag('--fps') ?? 30);
const camera = sceneCamera(scene);

let from = Number(flag('--from') ?? 0);
let to = Number(flag('--to') ?? scene.video.duration);
if (flag('--rally')) {
  const r = scene.rallies.find((x) => x.number === Number(flag('--rally')));
  if (!r) { console.error(`No rally ${flag('--rally')}; the scene has 1 to ${scene.rallies.length}.`); process.exit(1); }
  from = Math.max(0, r.start - 2);
  to = Math.min(scene.video.duration, r.end + 2);
}

const canvas = createCanvas(DASH_W, DASH_H);
const ctx = canvas.getContext('2d');
const v = LAYOUT.video;
// the video picture keeps its shape inside the panel
const fit = Math.min(v.w / scene.video.width, v.h / scene.video.height);
const vw = Math.round((scene.video.width * fit) / 2) * 2, vh = Math.round((scene.video.height * fit) / 2) * 2;
const vx = Math.round(v.x + (v.w - vw) / 2), vy = Math.round(v.y + (v.h - vh) / 2);

/** Reads raw RGBA frames of the video, scaled to the panel, at the output rate. */
function videoFrames(start: number, duration: number) {
  const dec = spawn('ffmpeg', [
    '-v', 'error', '-nostdin', '-ss', String(start + videoOffset), '-t', String(duration), '-i', video as string,
    '-vf', `fps=${fps},scale=${vw}:${vh}`, '-f', 'rawvideo', '-pix_fmt', 'rgba', '-',
  ]);
  const size = vw * vh * 4;
  let buf = Buffer.alloc(0);
  let ended = false;
  const waiting: (() => void)[] = [];
  dec.stdout.on('data', (d: Buffer) => {
    buf = Buffer.concat([buf, d]);
    if (buf.length > size * 4) dec.stdout.pause();
    waiting.splice(0).forEach((f) => f());
  });
  dec.stdout.on('end', () => { ended = true; waiting.splice(0).forEach((f) => f()); });
  let stopped = false;
  dec.stderr.on('data', (d) => { if (!stopped) process.stderr.write(d); });
  return {
    async next(): Promise<Buffer | null> {
      while (buf.length < size && !ended) {
        dec.stdout.resume();
        await new Promise<void>((r) => waiting.push(r));
      }
      if (buf.length < size) return null;
      const f = buf.subarray(0, size);
      buf = buf.subarray(size);
      if (buf.length < size * 2) dec.stdout.resume();
      return Buffer.from(f);
    },
    /** Stops the decoder at once (ffmpeg blocked on a full pipe would not finish on a polite SIGTERM). */
    stop() { stopped = true; dec.stdout.destroy(); dec.kill('SIGKILL'); },
  };
}

function draw(t: number, picture: Buffer | null) {
  if (picture) {
    const img = ctx.createImageData(vw, vh);
    img.data.set(picture);
    ctx.putImageData(img, vx, vy);
    ctx.fillStyle = '#000';
    // letterbox inside the panel when the picture is not 16:9
    if (vw < v.w || vh < v.h) {
      ctx.fillRect(v.x, v.y, v.w, vy - v.y);
      ctx.fillRect(v.x, vy + vh, v.w, v.y + v.h - vy - vh);
      ctx.fillRect(v.x, v.y, vx - v.x, v.h);
      ctx.fillRect(vx + vw, v.y, v.x + v.w - vx - vw, v.h);
    }
  }
  drawDashboard(ctx as unknown as Ctx2D, scene, frameAt(scene, t), { camera, hasVideo: !!picture });
}

/** Writes one frame, waiting while ffmpeg catches up. */
const write = (enc: ChildProcessWithoutNullStreams, data: Buffer) =>
  new Promise<void>((resolve) => {
    if (enc.stdin.write(data)) resolve();
    else enc.stdin.once('drain', resolve);
  });

async function main() {
  const still = flag('--still');
  if (still != null) {
    const t = Number(still);
    let picture: Buffer | null = null;
    if (video) { const src = videoFrames(t, 1 / fps + 0.5); picture = await src.next(); src.stop(); }
    draw(t, picture);
    const out = flag('--out') ?? 'frame.png';
    writeFileSync(out, canvas.toBuffer('image/png'));
    console.log(`Wrote ${out} (${(ctx as SKRSContext2D).canvas.width} x ${DASH_H}) at ${t} s.`);
    return;
  }

  const out = flag('--out') ?? 'rally-analysis.mp4';
  const n = Math.max(1, Math.round((to - from) * fps));
  const encArgs = ['-v', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', `${DASH_W}x${DASH_H}`, '-r', String(fps), '-i', '-'];
  if (video) encArgs.push('-ss', String(from + videoOffset), '-t', String(to - from), '-i', video, '-map', '0:v', '-map', '1:a?', '-c:a', 'aac', '-b:a', '128k');
  encArgs.push('-c:v', 'libx264', '-preset', 'medium', '-crf', '20', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', '-shortest', out);
  const enc = spawn('ffmpeg', encArgs);
  enc.stderr.on('data', (d) => process.stderr.write(d));
  enc.on('error', (e) => { console.error(`Could not run ffmpeg: ${e.message}`); process.exit(1); });
  const done = new Promise<number>((r) => enc.on('close', (code) => r(code ?? 1)));
  const src = video ? videoFrames(from, to - from) : null;
  const t0 = Date.now();
  for (let i = 0; i < n; i++) {
    const t = from + i / fps;
    draw(t, src ? await src.next() : null);
    await write(enc, Buffer.from(ctx.getImageData(0, 0, DASH_W, DASH_H).data.buffer));
    if (i % (fps * 10) === 0) process.stdout.write(`\r${formatPct(i / n)} ${t.toFixed(1)} s`);
  }
  src?.stop();
  enc.stdin.end();
  const code = await done;
  if (code !== 0) { console.error(`\nffmpeg failed (${code}).`); process.exit(1); }
  const secs = (Date.now() - t0) / 1000;
  console.log(`\rWrote ${out}: ${n} frames (${(to - from).toFixed(1)} s from ${from.toFixed(1)} s) in ${secs.toFixed(1)} s, ${(n / secs).toFixed(0)} frames a second.`);
}

const formatPct = (x: number) => `${(x * 100).toFixed(0).padStart(3)}%`;

main().catch((e) => { console.error(e); process.exit(1); });
