import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { collect } from '../../tools/third-party-notices';

const ROOT = join(__dirname, '..', '..');
const committed = JSON.parse(readFileSync(join(ROOT, 'src/licences/notices.json'), 'utf8')) as { items: { n: string; v: string; l: string; t: number }[]; texts: string[] };

describe('third-party notices', () => {
  it('are up to date with the installed packages (run npx tsx tools/third-party-notices.ts)', () => {
    const now = collect().map((e) => `${e.name}@${e.version}`).sort();
    expect(committed.items.map((i) => `${i.n}@${i.v}`).sort()).toEqual(now);
  }, 60000);

  it('cover every package the app depends on, and the bundled models, each with a licence text', () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { dependencies: Record<string, string> };
    const names = new Set(committed.items.map((i) => i.n));
    for (const d of Object.keys(pkg.dependencies)) expect(names.has(d), d).toBe(true);
    expect([...names].some((n) => n.startsWith('TrackNetV3'))).toBe(true);
    expect([...names].some((n) => n.startsWith('SSD MobileNet'))).toBe(true);
    // build tools only (not in the app) need no notice in it
    for (const i of committed.items.filter((x) => !x.l.includes("build tool only"))) expect(committed.texts[i.t].length, `${i.n} has a licence text`).toBeGreaterThan(50);
  });
});
