import { parseLastGame } from './lastGame';

export type VideoQuality = 'high' | 'balanced' | 'small';

/** Which camera lens to film with. "auto" picks the widest one that keeps the frame rate. */
export type Lens = 'auto' | 'ultra-wide' | 'wide' | 'tele';
export const LENSES: Lens[] = ['auto', 'ultra-wide', 'wide', 'tele'];

/** The lens after `current` in the phone's list, going back to the first after the last (and to the first if `current` is not in the list). */
export function nextLensName(available: string[], current: string | undefined): string | undefined {
  if (!available.length) return undefined;
  const i = current === undefined ? -1 : available.indexOf(current);
  return available[(i + 1) % available.length];
}

/** What to call a lens on screen. */
export const LENS_LABEL: Record<string, string> = { auto: 'Auto', 'ultra-wide': '0.5×', wide: '1×', tele: 'Tele' };

export interface QualityPreset {
  label: string;
  width: number;
  height: number;
  fps: number;
  /** Video bits per second. */
  bitrate: number;
  note: string;
}

export const QUALITY: Record<VideoQuality, QualityPreset> = {
  high: { label: 'High', width: 1920, height: 1080, fps: 60, bitrate: 14_000_000, note: '1080p, 60 frames per second. Smoothest for fast play.' },
  balanced: { label: 'Balanced', width: 1920, height: 1080, fps: 30, bitrate: 8_000_000, note: '1080p, 30 frames per second. Good for most games.' },
  small: { label: 'Small', width: 1280, height: 720, fps: 30, bitrate: 4_000_000, note: '720p, 30 frames per second. Smallest files.' },
};

/** Footage mode for shuttle-tracking training: always the camera's best. */
export const FOOTAGE_PRESET: QualityPreset = { label: 'Footage', width: 1920, height: 1080, fps: 120, bitrate: 30_000_000, note: '' };

/** About how many megabytes one minute of video takes (video track only, sound adds a little). */
export const mbPerMinute = (p: QualityPreset): number => (p.bitrate / 8) * 60 / 1e6;

/** Auto-framing: show and record a tighter view that widens when play nears the edge. `crop` cuts a moving window from a 4K picture, `lens` zooms the real lens. */
export const FRAMING_MODES = ['off', 'crop', 'lens'] as const;
export type FramingMode = (typeof FRAMING_MODES)[number];

export interface Settings {
  quality: VideoQuality;
  /** The first-run guide has been seen. */
  guideSeen: boolean;
  /** Automatic scoring: follow the shuttle with the camera and give points (iPhone only). The stored key keeps its old name. */
  experimentalShuttle: boolean;
  /** Name each shot (clear, drop, smash...) and draw a stick figure of the hit, using body pose on the players nearest the shuttle. Needs shuttle tracking. */
  shotTypes: boolean;
  /** The setup of the last game started (JSON text, see lastGame.ts), so the watch can start another one. Empty until one has been. */
  lastGame: string;
  /** Send the Apple Watch app a small live picture of the camera while the Record screen is open. */
  watchPreview: boolean;
  /** Also keep a clean, smaller copy of each game with no overlay, for analysing the shuttle afterwards (iPhone only). */
  keepAnalysisCopy: boolean;
  /** See FRAMING_MODES. Experimental; needs shuttle tracking and a build that has it. */
  framing: FramingMode;
  /** The lens last used, so the saved court lines still fit next time. */
  lens: Lens;
  /** Automatic points wait for a tap on the phone or watch: Confirm, or Swap (engine/confirm.ts). Unanswered ones are flagged in Review. */
  confirmPoints: boolean;
  /** Send crash reports (src/crash.ts): what failed and where in the code, never video, pictures or names. */
  crashReports: boolean;
  /** Test builds only: act as if Pro were bought, to try the Pro features (src/pro.ts). */
  previewPro: boolean;
}

export const DEFAULT_SETTINGS: Settings = { quality: 'balanced', guideSeen: false, experimentalShuttle: false, shotTypes: true, watchPreview: true, lastGame: '', keepAnalysisCopy: true, framing: 'off', lens: 'auto', confirmPoints: true, crashReports: true, previewPro: false };

/**
 * What used to be switches and is now always so: the trained shuttle model (the simple tracker takes over if the model cannot load),
 * cropping its view to the court (it widens when the shuttle leaves), following only the shuttle over this court, and moving the
 * court with small camera moves. Stored values of the old switches are ignored.
 */
export const ALWAYS = { shuttleModel: true, cropModel: true, courtOnly: true, courtFollow: true } as const;

/** Reads one stored value back into the right type, ignoring anything unexpected. */
export function parseSetting<K extends keyof Settings>(key: K, raw: string): Settings[K] | undefined {
  if (key === 'quality') return (raw in QUALITY ? raw : undefined) as Settings[K] | undefined;
  if (key === 'guideSeen' || key === 'experimentalShuttle' || key === 'shotTypes' || key === 'watchPreview' || key === 'keepAnalysisCopy' || key === 'confirmPoints' || key === 'crashReports' || key === 'previewPro') return (raw === '1' ? true : raw === '0' ? false : undefined) as Settings[K] | undefined;
  if (key === 'lastGame') return (parseLastGame(raw) ? raw : undefined) as Settings[K] | undefined;
  if (key === 'framing') return ((FRAMING_MODES as readonly string[]).includes(raw) ? raw : undefined) as Settings[K] | undefined;
  if (key === 'lens') return ((LENSES as string[]).includes(raw) ? raw : undefined) as Settings[K] | undefined;
  return undefined;
}

