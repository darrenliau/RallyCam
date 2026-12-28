import * as Sentry from '@sentry/react-native';
import { scrubBreadcrumb, scrubEvent, type Breadcrumb, type CrashEvent } from './crashScrub';

/**
 * Crash reports (Sentry). Off until a project's DSN is set (EXPO_PUBLIC_SENTRY_DSN at build time; no account exists yet) and
 * whenever the person turns "Send crash reports" off in Settings. A report says what failed and where in the code, with the phone
 * model and iOS version. It never carries video, pictures, screenshots, the screen's layout, file contents, player names or
 * network calls: those collectors are off, and crashScrub.ts trims the rest before sending. docs/privacy-policy.md says the same.
 *
 * To turn it on: create the Sentry project, set the DSN for builds, and (for readable stack traces) add the @sentry/react-native
 * config plugin to app.json with an auth token for symbol upload in Xcode Cloud. Without the token the plugin's upload step fails
 * the build, which is why it is not in app.json yet.
 */
export const CRASH_DSN = process.env.EXPO_PUBLIC_SENTRY_DSN ?? '';

let started = false;

/** Starts crash reporting if it is set up and allowed. Returns whether it is running. */
export function startCrashReports(allowed: boolean): boolean {
  if (!allowed) {
    if (started) { Sentry.close().catch(() => {}); started = false; }
    return false;
  }
  if (started || !CRASH_DSN) return started;
  Sentry.init({
    dsn: CRASH_DSN,
    sendDefaultPii: false,
    attachScreenshot: false,
    attachViewHierarchy: false,
    enableCaptureFailedRequests: false,
    tracesSampleRate: 0,
    maxBreadcrumbs: 40,
    beforeBreadcrumb: (b) => scrubBreadcrumb(b as Breadcrumb) as typeof b | null,
    beforeSend: (e) => scrubEvent(e as unknown as CrashEvent) as unknown as typeof e,
  });
  started = true;
  return true;
}
