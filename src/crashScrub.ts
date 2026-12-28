/**
 * What a crash report may carry (src/crash.ts). Reports say what failed and where in the code; they never carry video, pictures,
 * screenshots, file contents, player names or anything that points at a person. This trims what the crash-reporting SDK collected
 * before it is sent. Pure, so it is tested (crashScrub.test.ts).
 */

/** File paths and URIs (they hold the phone's folder names and game ids) become "<file>". */
const PATHS = /(file:\/\/\S+|(?:\/private)?\/var\/mobile\/\S+|\/Users\/\S+|[\w.-]+\.(?:mp4|mov|m4a|csv|json|jpg|jpeg|png|heic))/gi;

export function scrubText(text: string): string {
  return text.replace(PATHS, '<file>');
}

interface Frame { filename?: string; abs_path?: string; [k: string]: unknown }
export interface CrashEvent {
  message?: string | { message?: string; formatted?: string };
  exception?: { values?: { value?: string; stacktrace?: { frames?: Frame[] } }[] };
  breadcrumbs?: Breadcrumb[];
  user?: unknown;
  request?: unknown;
  extra?: Record<string, unknown>;
  contexts?: Record<string, unknown>;
  tags?: Record<string, unknown>;
  [k: string]: unknown;
}
export interface Breadcrumb { category?: string; message?: string; data?: Record<string, unknown>; [k: string]: unknown }

/** Kinds of breadcrumbs that are dropped: touches (which could name what was tapped) and network calls (there are none). */
const DROP_CATEGORIES = new Set(['touch', 'ui.click', 'xhr', 'fetch', 'http']);

export function scrubBreadcrumb(b: Breadcrumb): Breadcrumb | null {
  if (b.category && DROP_CATEGORIES.has(b.category)) return null;
  return { ...b, ...(b.message ? { message: scrubText(b.message) } : {}), data: undefined };
}

/** The event as it may be sent: no user, no request, no extra data, paths scrubbed from messages and stack frames. */
export function scrubEvent<E extends CrashEvent>(e: E): E {
  const out: CrashEvent = { ...e, user: undefined, request: undefined, extra: undefined };
  if (typeof e.message === 'string') out.message = scrubText(e.message);
  else if (e.message) out.message = { ...e.message, message: e.message.message && scrubText(e.message.message), formatted: e.message.formatted && scrubText(e.message.formatted) };
  if (e.exception?.values) {
    out.exception = {
      ...e.exception,
      values: e.exception.values.map((v) => ({
        ...v,
        value: v.value && scrubText(v.value),
        stacktrace: v.stacktrace && { ...v.stacktrace, frames: v.stacktrace.frames?.map((f) => ({ ...f, abs_path: f.abs_path && scrubText(f.abs_path) })) },
      })),
    };
  }
  if (e.breadcrumbs) out.breadcrumbs = e.breadcrumbs.map(scrubBreadcrumb).filter((b): b is Breadcrumb => b != null);
  return out as E;
}
