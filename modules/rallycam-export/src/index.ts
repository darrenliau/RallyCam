import { NativeModule, requireOptionalNativeModule } from 'expo';

type Events = { onProgress: (event: { progress: number }) => void };

declare class RallyCamExportModule extends NativeModule<Events> {
  /** Draws the overlay scene onto every frame and writes a new video. Resolves with the new file's uri. */
  exportWithOverlay(videoUri: string, sceneUri: string, outUri: string, fps: number): Promise<string>;
  /**
   * Makes the rally-analysis video (the dashboard around the recording, phase C). `gameUri` is the game data file
   * (src/export/gameData.ts); `from` and `to` are seconds on the video clock, `to` 0 for the end. Resolves with the new file's uri and
   * notes on what made it poorer. `soundUri` ('' for none) is where the sound comes from when the video has none (a clean copy
   * recorded before it had sound: pass the main video). Builds made before phase C do not have it.
   */
  exportAnalysis?(videoUri: string, gameUri: string, outUri: string, from: number, to: number, soundUri: string): Promise<{ uri: string; notes: string[] }>;
  /**
   * The rally-only video (`{"mode":"rallies"}`) or the highlights (`{"mode":"highlights","longest":5,"picked":[3,7]}`), cut from
   * `videoUri` by the rallies in the game data file, with the RallyCam mark when `mark` is true. Builds before it do not have it.
   */
  exportRallies?(videoUri: string, gameUri: string, outUri: string, optionsJson: string, mark: boolean): Promise<{ uri: string; clips: number; seconds: number; skipped: number[]; heardSound: boolean }>;
  /** Cancels whichever export is running. */
  cancelExport(): void;
}

/** null in Expo Go, on Android, and in builds made before the module was added. */
export default requireOptionalNativeModule<RallyCamExportModule>('RallyCamExport');
