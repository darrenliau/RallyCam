import { NativeModule, requireOptionalNativeModule } from 'expo';

type Events = { onProgress: (event: { progress: number }) => void };

declare class RallyCamExportModule extends NativeModule<Events> {
  /** Draws the overlay scene onto every frame and writes a new video. Resolves with the new file's uri. */
  exportWithOverlay(videoUri: string, sceneUri: string, outUri: string, fps: number): Promise<string>;
  /**
   * Makes the rally-analysis video (the dashboard around the recording, phase C). `gameUri` is the game data file
   * (src/export/gameData.ts); `from` and `to` are seconds on the video clock, `to` 0 for the end. Resolves with the new file's uri and
   * notes on what made it poorer. Builds made before phase C do not have it.
   */
  exportAnalysis?(videoUri: string, gameUri: string, outUri: string, from: number, to: number): Promise<{ uri: string; notes: string[] }>;
  /** Cancels whichever export is running. */
  cancelExport(): void;
}

/** null in Expo Go, on Android, and in builds made before the module was added. */
export default requireOptionalNativeModule<RallyCamExportModule>('RallyCamExport');
