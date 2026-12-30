import type { Corners } from '../analysis/court';
import type { OverlayData } from '../analysis/overlay';
import type { MatchRecord } from '../db/matches';
import type { Rally } from '../engine/types';
import type { GameUpload } from '../serverAnalysis/results';

/**
 * Everything the phone knows about one game, as one JSON file ("Share game data" on the game screen). It is a superset of the
 * server worker's game.json (`GameUpload`: config, court corners, points entered by hand), so the same file can be uploaded, and
 * it adds what was saved while recording (all the points, the overlay with the players' floor positions and the named shots), so
 * the rally-analysis export can be built and checked on a computer (tools/game-scene.ts).
 */
export interface GameExport extends Omit<GameUpload, 'corners'> {
  /** Court corners as fractions of the video frame; null when the court was never set (the worker cannot use the game then). */
  corners: Corners | null;
  /**
   * How a video made from this file is drawn, when the phone makes one. `bakedOverlay`: the video already has the app's overlay
   * drawn in (no clean copy), so the analysis video adds no rings or shuttle marks of its own on it.
   */
  render?: { bakedOverlay?: boolean };
  recorded: {
    app: 'RallyCam';
    createdAt: number;
    durationMs: number | null;
    venueName: string | null;
    /** Every point, as the Review screen shows it (times are ms on the video clock). */
    rallies: Rally[];
    /** The overlay saved while recording; null when there was none (an imported video). */
    overlay: OverlayData | null;
  };
}

export function buildGameExport(match: MatchRecord, overlay: OverlayData | null): GameExport {
  const rallies = match.state.rallies;
  return {
    version: 1,
    session: match.id,
    config: match.state.config,
    corners: overlay?.corners ?? null,
    manualRallies: rallies.filter((r) => r.source === 'manual'),
    recorded: {
      app: 'RallyCam',
      createdAt: match.createdAt,
      durationMs: match.durationMs,
      venueName: match.venueName,
      rallies,
      overlay,
    },
  };
}

/** The file name: the game's id, so it sorts next to its videos. */
export const gameExportName = (match: MatchRecord) => `${match.id}.game.json`;
