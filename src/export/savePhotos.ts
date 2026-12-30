/**
 * Saves a video the app made (or the recording) into the iPhone's Photos. Asks only for permission to add to Photos, never to see
 * them (app.json sets no full-library reason). The native module is loaded only when saving, so a build made before it was added
 * says so instead of failing to start.
 */
export type SaveResult = { ok: true } | { ok: false; reason: 'denied' | 'unavailable' | 'failed'; message: string };

export async function saveVideoToPhotos(uri: string): Promise<SaveResult> {
  let lib: typeof import('expo-media-library');
  try {
    lib = await import('expo-media-library');
  } catch {
    return { ok: false, reason: 'unavailable', message: 'This build cannot save to Photos yet; install a newer one.' };
  }
  try {
    const permission = await lib.requestPermissionsAsync(true);
    if (!permission.granted) {
      return { ok: false, reason: 'denied', message: 'RallyCam is not allowed to add to Photos. Turn it on in Settings › RallyCam › Photos.' };
    }
    await lib.Asset.create(uri);
    return { ok: true };
  } catch (e) {
    return { ok: false, reason: 'failed', message: e instanceof Error ? e.message : String(e) };
  }
}
