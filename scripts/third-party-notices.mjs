// THIRD_PARTY_NOTICES of a release archive (LEG-8): the name, version, licence and licence text of every npm package that
// is really in it, in node_modules (the daemon) and in the console's bundle, plus the other software it carries.
// scripts/package.mjs writes it from the staged files, so it cannot drift from what ships.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';

const TEXT_FILE = /^(licen[cs]e|copying|notice|copyright)/i;

// Packages that declare a licence and carry no licence file: the standard text, with the holder package.json names.
const STANDARD = {
  MIT: (holder) => `Copyright (c) ${holder}

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.`,
  ISC: (holder) => `Copyright (c) ${holder}

Permission to use, copy, modify, and/or distribute this software for any purpose with or without fee is hereby granted, provided that the above copyright notice and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.`,
};

/** Every package folder below a node_modules folder, nested ones included. */
export function installedPackages(nodeModules) {
  const found = [];
  if (!existsSync(nodeModules)) return found;
  for (const e of readdirSync(nodeModules, { withFileTypes: true })) {
    if (!e.isDirectory() || e.name.startsWith('.')) continue;
    const at = path.join(nodeModules, e.name);
    const dirs = e.name.startsWith('@') ? readdirSync(at).map((n) => path.join(at, n)) : [at];
    for (const dir of dirs) {
      if (existsSync(path.join(dir, 'package.json'))) found.push(dir);
      found.push(...installedPackages(path.join(dir, 'node_modules')));
    }
  }
  return found;
}

/** -> { name, version, license, text }; throws when nothing says under which terms the package may be shipped. */
export function packageNotice(dir) {
  const pkg = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8'));
  const license = typeof pkg.license === 'string' ? pkg.license : (pkg.license?.type ?? pkg.licenses?.map((l) => l.type).join(' OR ') ?? null);
  const files = readdirSync(dir, { withFileTypes: true }).filter((e) => e.isFile() && TEXT_FILE.test(e.name) && !/\.[cm]?[jt]s$/.test(e.name)).map((e) => e.name).sort();
  let text = files.map((f) => readFileSync(path.join(dir, f), 'utf8').trim()).filter(Boolean).join('\n\n');
  if (!text) {
    const author = typeof pkg.author === 'string' ? pkg.author : pkg.author?.name;
    const standard = STANDARD[license];
    if (!standard) throw new Error(`${pkg.name}@${pkg.version} has no licence file and declares ${license ?? 'no licence'}: check its terms before shipping it (scripts/third-party-notices.mjs)`);
    text = `(The package has no licence file; it declares ${license}.)\n\n${standard(author ?? `the ${pkg.name} authors`)}`;
  }
  return { name: pkg.name, version: pkg.version, license: license ?? 'see the text', text };
}

/** `daemon` and `web`: package folders. `node`: the bundled Node.js version. */
export function renderNotices({ daemon, web, node }) {
  const byId = new Map();
  for (const [where, dirs] of [['daemon', daemon], ['console', web]]) {
    for (const dir of dirs) {
      const n = packageNotice(dir);
      const id = `${n.name}@${n.version}`;
      const seen = byId.get(id);
      if (seen) seen.in.add(where);
      else byId.set(id, { ...n, in: new Set([where]) });
    }
  }
  const all = [...byId.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const rule = '='.repeat(100);
  return `Third-party software in this Harbor release

Harbor contains the software below. Each part stays under its own licence. This file is made from the files of
this release when it is built.

Other software in this archive
- Node.js ${node} (MIT) and the libraries built into it: node/LICENSE
- SQLite (public domain), built into better-sqlite3
- A seccomp profile from the moby project (Apache-2.0, Copyright Docker, Inc. and the moby contributors),
  changed as seccomp/README.md says: seccomp/LICENSE

Not in this archive, downloaded by the machine from their own projects: restic (BSD-2-Clause), rclone (MIT), and
the packages of the operating system that Harbor's installer adds.

npm packages (${all.length}): "daemon" is in node_modules/, "console" is in web/assets/
${all.map(([id, n]) => `- ${id} (${n.license}): ${[...n.in].join(', ')}`).join('\n')}

${all.map(([id, n]) => `${rule}\n${id}\n${rule}\n\n${n.text}\n`).join('\n')}`;
}
