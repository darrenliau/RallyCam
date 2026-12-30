import type { GameExport } from '../export/gameData';
import { buildScene, type AnalysisScene } from './scene';

/**
 * The rally-analysis scene of a game the phone saved (src/export/gameData.ts), with what the video adds: its size and clock, its
 * sound and, when there is one, a shuttle track of it. Used on the phone by the analysis video export (the dashboard runtime) and
 * on a computer by tools/game-scene.ts.
 */
export interface GameSceneInput {
  game: GameExport;
  video: { width: number; height: number; fps: number; duration: number };
  /** The video's sound, mono. */
  audio?: { samples: Float32Array; sampleRate: number };
  /** Shuttle sightings in video pixels, t in seconds on the video clock. */
  shuttle?: { t: number; x: number; y: number }[];
}

export interface GameScene {
  scene: AnalysisScene;
  /** Things that make the result poorer, in words for the person. */
  notes: string[];
}

export function sceneFromGame({ game, video, audio, shuttle }: GameSceneInput): GameScene {
  const overlay = game.recorded.overlay;
  // the shuttle as the live tracker saw it while recording, when the game saved it and no other track was given
  const saved = overlay?.shuttleTrack;
  if (!shuttle && saved && saved.t.length === saved.x.length && saved.t.length === saved.y.length && saved.t.length) {
    shuttle = saved.t.map((t, i) => ({ t: t / 1000, x: saved.x[i] * video.width, y: saved.y[i] * video.height }));
  }
  const notes: string[] = [];
  if (!game.corners) notes.push('The court was not set for this game, so there is no 3D view of the shots.');
  if (overlay && Math.abs(overlay.frameAspect - video.width / video.height) > 0.02) {
    notes.push(`The video is ${(video.width / video.height).toFixed(2)}:1 but the game was recorded at ${overlay.frameAspect.toFixed(2)}:1, so the court may not line up.`);
  }
  if (overlay?.framing) notes.push(`Auto-framing (${overlay.framing}) was on: if this is the framed video, the court moves in it and the 3D view will be off.`);
  if (!overlay?.snapshots.length) notes.push('Players were not tracked in this game, so no player positions are shown.');
  if (!overlay?.shots?.length) notes.push('Shot types were off in this game, so there are no shot flights.');
  else if (!shuttle?.length) notes.push('Where the shuttle was in the picture was not saved for this game (games from before this version), so the shot flights are estimates.');

  const scene = buildScene({
    session: game.session.slice(0, 12).toUpperCase(),
    video,
    config: game.config,
    corners: game.corners,
    snapshots: overlay?.snapshots,
    shots: overlay?.shots,
    rallies: game.recorded.rallies,
    shuttle,
    audio,
    // 50 slices a second, so the scrolling sound strip stays sharp
    waveformBins: Math.max(600, Math.round(video.duration * 50)),
  });
  return { scene, notes };
}
