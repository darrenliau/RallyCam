import type { GameExport } from '../export/gameData';
import { DASH_H, DASH_W, drawDashboard, LAYOUT } from './dashboard';
import { DrawListRecorder } from './drawList';
import { sceneFromGame } from './fromGame';
import { frameAt, sceneCamera, type AnalysisScene } from './scene';

/**
 * The rally-analysis dashboard as a plain JavaScript library for the phone's exporter. It is bundled into one file
 * (npm run build:dashboard -> modules/rallycam-export/ios/DashboardRuntime.js), which DashboardExporter.swift runs in
 * JavaScriptCore: it loads the game, then asks for one frame at a time and plays the returned drawing list with CoreGraphics.
 * The same file runs in Node, which is how it is tested (src/rallyExport/runtime.test.ts).
 *
 * Swift's side of the contract:
 *   RallyDash.load(gameJson, width, height, fps, duration, audio | null, sampleRate) -> JSON { notes, rallies, segments }
 *   RallyDash.layout() -> JSON { width, height, video: { x, y, w, h } }     (dashboard points; scale them for the output size)
 *   RallyDash.frame(t) -> how many numbers of RallyDash.ops() make this frame's drawing list (t in seconds on the video clock)
 *   RallyDash.ops() -> the Float64Array holding the list (it can be replaced by a bigger one, so fetch it after each frame)
 *   RallyDash.takeStrings() -> the strings the list added since the last call, joined by U+0001 (empty when none)
 */
export const STRING_SEPARATOR = '\u0001';

let scene: AnalysisScene | null = null;
let camera: ReturnType<typeof sceneCamera> = null;
const recorder = new DrawListRecorder();

export const RallyDash = {
  load(gameJson: string, width: number, height: number, fps: number, duration: number, audio: Float32Array | null, sampleRate: number): string {
    const game = JSON.parse(gameJson) as GameExport;
    if (game.version !== 1 || !game.recorded) throw new Error('Not a RallyCam game data file.');
    const built = sceneFromGame({
      game,
      video: { width, height, fps, duration },
      audio: audio && audio.length ? { samples: audio, sampleRate } : undefined,
    });
    scene = built.scene;
    camera = sceneCamera(scene);
    return JSON.stringify({
      notes: built.notes,
      rallies: scene.rallies.map((r) => ({ number: r.number, start: r.start, end: r.end })),
      segments: scene.segments.length,
      hits: scene.audio?.events.filter((e) => e.kind === 'hit').length ?? 0,
    });
  },

  layout(): string {
    return JSON.stringify({ width: DASH_W, height: DASH_H, video: LAYOUT.video });
  },

  frame(t: number): number {
    if (!scene) throw new Error('RallyDash.load first.');
    recorder.reset();
    drawDashboard(recorder, scene, frameAt(scene, t), { camera, hasVideo: true });
    return recorder.length;
  },

  ops(): Float64Array { return recorder.ops; },

  takeStrings(): string {
    const s = recorder.takeNewStrings();
    if (s.some((x) => x.includes(STRING_SEPARATOR))) throw new Error('A dashboard string holds the separator.');
    return s.join(STRING_SEPARATOR);
  },
};

export type RallyDashApi = typeof RallyDash;

// The bundle puts the library where JavaScriptCore (and Node) can find it.
(globalThis as unknown as { RallyDash: RallyDashApi }).RallyDash = RallyDash;
