import type { Corners } from '../analysis/court';
import type { OverlayData } from '../analysis/overlay';
import type { MatchConfig, Rally } from '../engine/types';
import type { AnalysisScene } from '../rallyExport/scene';
import type { ReplayResult } from './replay';

/**
 * What the server sends back for one game (server/worker writes it as results.json). The app saves `rallies` as the game's points,
 * `overlay` as its overlay data (the Review screen draws it over the video) and `scene` for the rally-analysis export.
 */
export interface AnalysisResults {
  version: 1;
  /** Seconds the server spent on each step, for cost tracking. */
  timings: Record<string, number>;
  video: { width: number; height: number; fps: number; duration: number };
  config: MatchConfig;
  corners: Corners;
  rallies: Rally[];
  overlay: OverlayData;
  scene: AnalysisScene;
  tally: ReplayResult['tally'];
}

/** The game as the phone sends it with the video (game.json). */
export interface GameUpload {
  version: 1;
  session: string;
  config: MatchConfig;
  /** Court corners as fractions of the uploaded video's frame. */
  corners: Corners;
  /** Points the user entered by hand while recording, if any: kept as they are, the analysis only fills in the rest. */
  manualRallies?: Rally[];
}
