import { describe, expect, it } from 'vitest';
import { scrubBreadcrumb, scrubEvent, scrubText } from './crashScrub';

describe('crash reports carry no files or personal data', () => {
  it('replaces file paths and video file names', () => {
    expect(scrubText('Could not read file:///var/mobile/Containers/Data/Application/ABC/Documents/games/mx1-abc.mp4 at 3 s'))
      .toBe('Could not read <file> at 3 s');
    expect(scrubText('open /private/var/mobile/x.json failed')).toBe('open <file> failed');
    expect(scrubText('mx1-abc.analysis.mp4 missing')).toBe('<file> missing');
    expect(scrubText('Division by zero in frameAt')).toBe('Division by zero in frameAt');
  });

  it('drops the user, the request and extra data, and scrubs messages and stack frames', () => {
    const e = scrubEvent({
      message: 'saving file:///a/b.mov',
      user: { id: 'x' },
      request: { url: 'y' },
      extra: { names: ['Ann', 'Bo'] },
      exception: { values: [{ value: 'ENOENT file:///docs/g.mp4', stacktrace: { frames: [{ filename: 'app:///index.js', abs_path: '/Users/me/app/x.mp4' }] } }] },
      breadcrumbs: [{ category: 'console', message: 'export to file:///v.mp4', data: { players: 'Ann' } }, { category: 'touch', message: 'Ann & Bo' }],
    });
    expect(e.user).toBeUndefined();
    expect(e.request).toBeUndefined();
    expect(e.extra).toBeUndefined();
    expect(e.message).toBe('saving <file>');
    expect(e.exception?.values?.[0].value).toBe('ENOENT <file>');
    expect(e.exception?.values?.[0].stacktrace?.frames?.[0].abs_path).toBe('<file>');
    expect(e.exception?.values?.[0].stacktrace?.frames?.[0].filename).toBe('app:///index.js'); // where in the code is kept
    expect(e.breadcrumbs).toEqual([{ category: 'console', message: 'export to <file>', data: undefined }]);
  });

  it('drops touch and network breadcrumbs', () => {
    expect(scrubBreadcrumb({ category: 'touch', message: 'Point to Ann' })).toBeNull();
    expect(scrubBreadcrumb({ category: 'fetch' })).toBeNull();
    expect(scrubBreadcrumb({ category: 'navigation', message: '/match/mx1-abc' })).toMatchObject({ category: 'navigation' });
  });
});
