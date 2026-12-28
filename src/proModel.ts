/**
 * Free and Pro (docs/free-pro.md). Every Pro feature asks here, so turning on purchases later changes one place.
 *
 * Free: recording, scoring (buttons, watch, automatic with Confirm points), the video with the score drawn in (with the small
 * RallyCam mark), the last few games' stats.
 * Pro: no mark, rally-only and highlight videos, the rally analysis video, all-time stats.
 *
 * There are no purchases yet: nobody has Pro, except that test builds can preview it (Settings > Test build > Preview Pro).
 */
export type ProFeature = 'noMark' | 'rallyVideos' | 'analysisVideo' | 'longTermStats';

export const PRO_FEATURES: Record<ProFeature, { title: string; detail: string }> = {
  noMark: { title: 'No RallyCam mark', detail: 'Videos you make and share without the small RallyCam mark.' },
  rallyVideos: { title: 'Rally-only and highlight videos', detail: 'The game with the time between rallies cut out, or just the best rallies.' },
  analysisVideo: { title: 'Rally analysis video', detail: 'A 3D view of every shot, its height, speed and net clearance, and the hits in the sound.' },
  longTermStats: { title: 'All-time stats', detail: 'Every game you have played, not only the last few, with your trends over time.' },
};

/** The plan prices to show (App Store prices are set in App Store Connect; these are the planned US prices). */
export const PRO_PRICES = { monthly: 'US$7.99 a month', yearly: 'US$49.99 a year' } as const;

/** How many of the latest games Free shows in Stats. */
export const FREE_STATS_GAMES = 5;

export interface Entitlement {
  /** Has Pro: a purchase (none yet) or the test-build preview. */
  pro: boolean;
  /** Pro only because a test build is previewing it. */
  preview: boolean;
}

/** Pure, for tests: purchases are not on, so Pro comes only from the preview in a test build. */
export function entitlement(input: { experiments: boolean; previewPro: boolean; purchased?: boolean }): Entitlement {
  const preview = input.experiments && input.previewPro && !input.purchased;
  return { pro: !!input.purchased || preview, preview };
}

export const canUse = (feature: ProFeature, e: Entitlement): boolean => {
  void feature; // every Pro feature comes with Pro; kept per feature so a trial or a feature-by-feature plan fits later
  return e.pro;
};

/** The small RallyCam mark on videos the app makes: off with Pro. */
export const showMark = (e: Entitlement): boolean => !canUse('noMark', e);
