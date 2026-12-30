import { File, Paths } from 'expo-file-system';
import { Platform } from 'react-native';
import RallyCamExport from '../../modules/rallycam-export/src';
import type { OverlayData } from '../analysis/overlay';
import type { MatchRecord } from '../db/matches';
import { buildScene, type AssInput } from './ass';
import { buildGameExport } from './gameData';

/** True only in an iPhone build that includes the native module (not Expo Go, not Android). */
export const canExportOnDevice = Platform.OS === 'ios' && RallyCamExport != null;

/**
 * Burns the overlay into a copy of the video on the phone. Resolves with the new file's uri.
 * `fps` of 0 keeps the recording's own frame rate; 30 makes a much smaller, faster export.
 */
export async function exportVideoWithOverlay(opts: {
  videoUri: string;
  input: AssInput;
  name: string;
  fps: number;
  onProgress: (fraction: number) => void;
}): Promise<string> {
  if (!RallyCamExport) throw new Error('On-phone export needs a development build on an iPhone.');

  const scene = buildScene(opts.input);
  const sceneFile = new File(Paths.cache, `${opts.name}.scene.json`);
  sceneFile.create({ overwrite: true });
  sceneFile.write(JSON.stringify(scene));
  const out = new File(Paths.cache, `${opts.name}-overlay.mp4`);

  const sub = RallyCamExport.addListener('onProgress', (e) => opts.onProgress(e.progress));
  try {
    return await RallyCamExport.exportWithOverlay(opts.videoUri, sceneFile.uri, out.uri, opts.fps);
  } finally {
    sub.remove();
    try { sceneFile.delete(); } catch { /* cache files are cleaned up by the system anyway */ }
  }
}

export const cancelExport = () => RallyCamExport?.cancelExport();

/** True in an iPhone build that has the rally-analysis exporter (phase C); builds made before it have only the overlay export. */
export const canExportAnalysisOnDevice = Platform.OS === 'ios' && typeof RallyCamExport?.exportAnalysis === 'function';

/**
 * Makes the rally-analysis video on the phone: the recording in the video panel, with the 45 degree flight view, the top view,
 * the shot's numbers and the sound strip around it (src/rallyExport/dashboard.ts, drawn natively by DashboardExporter.swift).
 * `from` and `to` are seconds on the video clock (to 0 for the end). Resolves with the new file's uri and notes on what made it poorer.
 */
export async function exportAnalysisVideo(opts: {
  videoUri: string;
  /** Where the sound comes from if `videoUri` has none (the main video, when making it from a clean copy). */
  soundUri?: string | null;
  /** `videoUri` already has the app's overlay drawn in (it is not the clean copy): the dashboard draws no rings of its own on it. */
  bakedOverlay?: boolean;
  match: MatchRecord;
  overlay: OverlayData | null;
  from?: number;
  to?: number;
  onProgress: (fraction: number) => void;
}): Promise<{ uri: string; notes: string[] }> {
  if (!RallyCamExport?.exportAnalysis) throw new Error('This build cannot make the analysis video yet; install a newer one.');
  const gameFile = new File(Paths.cache, `${opts.match.id}.analysis-game.json`);
  gameFile.create({ overwrite: true });
  gameFile.write(JSON.stringify({ ...buildGameExport(opts.match, opts.overlay), render: { bakedOverlay: !!opts.bakedOverlay } }));
  const out = new File(Paths.cache, `${opts.match.id}-analysis.mp4`);
  const sub = RallyCamExport.addListener('onProgress', (e) => opts.onProgress(e.progress));
  try {
    return await RallyCamExport.exportAnalysis(opts.videoUri, gameFile.uri, out.uri, opts.from ?? 0, opts.to ?? 0, opts.soundUri ?? '');
  } finally {
    sub.remove();
    try { gameFile.delete(); } catch { /* cache files are cleaned up by the system anyway */ }
  }
}

/** True in an iPhone build that can make rally-only and highlight videos. */
export const canExportRalliesOnDevice = Platform.OS === 'ios' && typeof RallyCamExport?.exportRallies === 'function';

export type RallyVideoKind = { mode: 'rallies' } | { mode: 'highlights'; longest: number; picked: number[] };

/**
 * Makes the rally-only video (the time between rallies cut out) or the highlights (the longest rallies plus the starred ones), on the
 * phone, from `videoUri` (the video with the score drawn in, when there is one). `mark` draws the small RallyCam mark (see pro.ts).
 */
export async function exportRallyVideo(opts: {
  videoUri: string;
  match: MatchRecord;
  overlay: OverlayData | null;
  kind: RallyVideoKind;
  mark: boolean;
  onProgress: (fraction: number) => void;
}): Promise<{ uri: string; clips: number; seconds: number; skipped: number[]; heardSound: boolean }> {
  if (!RallyCamExport?.exportRallies) throw new Error('This build cannot make rally videos yet; install a newer one.');
  const gameFile = new File(Paths.cache, `${opts.match.id}.rallies-game.json`);
  gameFile.create({ overwrite: true });
  gameFile.write(JSON.stringify(buildGameExport(opts.match, opts.overlay)));
  const out = new File(Paths.cache, `${opts.match.id}-${opts.kind.mode}.mp4`);
  const sub = RallyCamExport.addListener('onProgress', (e) => opts.onProgress(e.progress));
  try {
    return await RallyCamExport.exportRallies(opts.videoUri, gameFile.uri, out.uri, JSON.stringify(opts.kind), opts.mark);
  } finally {
    sub.remove();
    try { gameFile.delete(); } catch { /* cache files are cleaned up by the system anyway */ }
  }
}
