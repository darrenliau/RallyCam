/**
 * Writes the notices third-party code needs when the app ships: THIRD_PARTY_NOTICES.md (to read) and src/licences/notices.json (for
 * the app's Acknowledgements screen). Every production npm package (they include the native code built into the app), with its
 * licence name and the licence text from the package, plus the bundled models, which are not npm packages. Licences that put
 * conditions on a closed, paid app (GPL, LGPL, AGPL, MPL, EPL, CDDL, CC-BY-SA, ...) or that cannot be read are listed first, to check.
 *
 *   npx tsx tools/third-party-notices.ts          (run again after adding or updating packages; a test checks it is up to date)
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(__dirname, '..');
const OWN = new Set(['rallycam', 'rallycam-export']);
const CHECK = /\b(A?GPL|LGPL|MPL|EPL|CDDL|EUPL|OSL|CC-BY-SA|CC-BY-NC|SSPL|BUSL|FSL|Commons Clause)\b/i;
/** Packages that are only build tools (they run on the build machine and are not in the app): noted, not a problem. */
const BUILD_ONLY = /^@sentry\/cli(-|$)/;

const MIT = (who: string) => `MIT License

Copyright (c) ${who}

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the
"Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish,
distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to
the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY
CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE
SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.`;
const ISC = (who: string) => `ISC License

Copyright (c) ${who}

Permission to use, copy, modify, and/or distribute this software for any purpose with or without fee is hereby granted, provided that the
above copyright notice and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF
MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES
WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF
OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.`;

/** The package's authors, for a standard licence text when the package ships none. */
function authorOf(pkg: { author?: unknown; name: string }): string {
  const a = pkg.author;
  const who = typeof a === 'string' ? a.replace(/\s*[<(].*$/, '') : (a as { name?: string } | undefined)?.name;
  return who?.trim() || `the ${pkg.name} authors`;
}

interface Entry { name: string; version: string; license: string; source: string; text: string; check?: string }

function licenseName(pkg: { license?: unknown; licenses?: unknown }): string {
  const l = pkg.license ?? pkg.licenses;
  if (typeof l === 'string') return l;
  if (Array.isArray(l)) return l.map((x) => (typeof x === 'string' ? x : (x as { type?: string }).type ?? '?')).join(' OR ');
  if (l && typeof l === 'object') return (l as { type?: string }).type ?? 'UNKNOWN';
  return 'UNKNOWN';
}

function licenseText(dir: string): string {
  const files = readdirSync(dir).filter((f) => /^(licen[cs]e|copying|notice)(\.|-|$)/i.test(f)).sort();
  return files.map((f) => readFileSync(join(dir, f), 'utf8').trim()).join('\n\n');
}

export function collect(): Entry[] {
  const tree = JSON.parse(execFileSync('npm', ['ls', '--omit=dev', '--all', '--long', '--json'], { cwd: ROOT, encoding: 'utf8', maxBuffer: 1 << 28 }));
  const seen = new Map<string, Entry>();
  const walk = (node: { dependencies?: Record<string, { version?: string; path?: string; dependencies?: unknown }> }) => {
    for (const [name, dep] of Object.entries(node.dependencies ?? {})) {
      const key = `${name}@${dep.version}`;
      if (OWN.has(name) || seen.has(key) || !dep.path || !existsSync(join(dep.path, 'package.json'))) continue;
      const pkg = JSON.parse(readFileSync(join(dep.path, 'package.json'), 'utf8'));
      const license = licenseName(pkg);
      const repo = typeof pkg.repository === 'string' ? pkg.repository : pkg.repository?.url ?? pkg.homepage ?? '';
      let text = licenseText(dep.path);
      let note = '';
      // MIT and ISC packages that ship no licence file: the standard text with their authors, which is what the licence asks to keep
      if (!text && license === 'MIT') { text = MIT(authorOf(pkg)); note = ' (standard text; the package ships none)'; }
      if (!text && license === 'ISC') { text = ISC(authorOf(pkg)); note = ' (standard text; the package ships none)'; }
      const check = BUILD_ONLY.test(name) ? undefined
        : CHECK.test(license) ? `${license} puts conditions on distributing a closed app`
        : license === 'UNKNOWN' || !text ? 'no licence name or text in the package' : undefined;
      const buildOnly = BUILD_ONLY.test(name) ? ' · build tool only, not in the app' : '';
      seen.set(key, { name, version: dep.version ?? '', license: license + note + buildOnly, source: String(repo).replace(/^git\+/, ''), text, ...(check ? { check } : {}) });
      walk(dep as never);
    }
  };
  walk(tree);
  const apache = [...seen.values()].find((e) => /^Apache-2\.0$/.test(e.license) && e.text.includes('TERMS AND CONDITIONS'))?.text ?? 'Apache License, Version 2.0: https://www.apache.org/licenses/LICENSE-2.0';
  const models: Entry[] = [
    {
      name: 'TrackNetV3 (shuttle model, converted to Core ML)', version: 'commit 6eda442', license: 'MIT',
      source: 'https://github.com/qaz812345/TrackNetV3', text: readFileSync(join(ROOT, 'src/licences/TrackNetV3.LICENSE.txt'), 'utf8').trim(),
    },
    {
      name: 'SSD MobileNet v2 COCO, quantised (person detector)', version: 'google-coral/test_data', license: 'Apache-2.0',
      source: 'https://github.com/google-coral/test_data (from the TensorFlow Object Detection API)', text: apache,
    },
  ];
  return [...models, ...[...seen.values()].sort((a, b) => a.name.localeCompare(b.name))];
}

function main() {
  const entries = collect();
  const flagged = entries.filter((e) => e.check);
  const byLicense = new Map<string, number>();
  for (const e of entries) byLicense.set(e.license, (byLicense.get(e.license) ?? 0) + 1);
  const md = [
    '# Third-party notices',
    '',
    'RallyCam includes the software and models below. Their licences require these notices to be shipped with the app; the app shows',
    'them in Settings › Acknowledgements. Generated by `npx tsx tools/third-party-notices.ts`; do not edit by hand.',
    '',
    `${entries.length} components: ${[...byLicense.entries()].sort((a, b) => b[1] - a[1]).map(([l, n]) => `${l} ${n}`).join(', ')}.`,
    '',
    '## To check',
    '',
    flagged.length ? flagged.map((e) => `- **${e.name} ${e.version}** (${e.license}): ${e.check}`).join('\n') : 'Nothing: no copyleft or unreadable licences.',
    '',
    '## Components',
    '',
    ...entries.flatMap((e) => [`### ${e.name} ${e.version}`, '', `Licence: ${e.license}${e.source ? ` · ${e.source}` : ''}`, '', '```', e.text || '(no licence text in the package)', '```', '']),
  ].join('\n');
  writeFileSync(join(ROOT, 'THIRD_PARTY_NOTICES.md'), md);
  // the app's copy: licence texts stored once each
  const texts: string[] = [];
  const index = new Map<string, number>();
  const items = entries.map((e) => {
    let i = index.get(e.text);
    if (i === undefined) { i = texts.length; texts.push(e.text); index.set(e.text, i); }
    return { n: e.name, v: e.version, l: e.license, t: i };
  });
  writeFileSync(join(ROOT, 'src/licences/notices.json'), JSON.stringify({ items, texts }));
  console.log(`${entries.length} components, ${texts.length} different licence texts, ${flagged.length} to check:`);
  for (const e of flagged) console.log(`  ${e.name} ${e.version} (${e.license}): ${e.check}`);
}

if (require.main === module) main();
