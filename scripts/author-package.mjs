#!/usr/bin/env node
// pnpm package:author: builds the small npm package for app authors (issue #75) from this repository:
//   release/author/harbor-app-<version>.tgz
// One bundled file with everything it needs, so an install brings no other package and nothing native. The code is Harbor's own
// (src/cli/author-commands.ts). It never publishes: that is a decision of the maintainer, by hand.
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { build } from 'vite';
import { packageNotice } from './third-party-notices.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const NAME = 'harbor-app'; // AUTHOR_TOOL in src/naming.ts

/** Writes the package folder and its .tgz into `out`; returns the path of the .tgz and the npm packages inside. */
export async function buildAuthorPackage(out) {
  const { version, license } = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const dir = path.join(out, 'package');
  rmSync(out, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const inside = new Set();
  await build({
    root: ROOT,
    configFile: false,
    logLevel: 'warn',
    plugins: [
      {
        name: 'inside',
        generateBundle(_options, bundle) {
          for (const chunk of Object.values(bundle)) {
            for (const id of chunk.type === 'chunk' ? Object.keys(chunk.modules) : []) {
              const at = /^(.*\/node_modules\/(?:@[^/]+\/)?[^/]+)\//.exec(id.replace(/^\0/, ''))?.[1];
              if (at) inside.add(at);
            }
          }
        },
      },
    ],
    ssr: { noExternal: true },
    build: { ssr: path.join(ROOT, 'scripts/author-package/main.ts'), outDir: dir, emptyOutDir: false, copyPublicDir: false, target: 'node22', minify: false, rollupOptions: { output: { entryFileNames: `${NAME}.mjs`, format: 'es' } } },
  });
  const manifest = {
    name: NAME,
    version,
    description: 'Write an app for Harbor: start one, check it, try it on your own Docker',
    license,
    type: 'module',
    bin: { [NAME]: `${NAME}.mjs` },
    files: [`${NAME}.mjs`, 'THIRD_PARTY_NOTICES'],
    engines: { node: '>=22.12' },
    repository: { type: 'git', url: 'git+https://github.com/carlosalaniz/harbor.git' },
    homepage: 'https://github.com/carlosalaniz/harbor/blob/main/docs/DEVELOPER_PACKAGES.md',
  };
  writeFileSync(path.join(dir, 'package.json'), JSON.stringify(manifest, null, 2) + '\n');
  cpSync(path.join(ROOT, 'scripts/author-package/README.md'), path.join(dir, 'README.md'));
  cpSync(path.join(ROOT, 'LICENSE'), path.join(dir, 'LICENSE'));
  const notices = [...inside].sort().map(packageNotice);
  writeFileSync(path.join(dir, 'THIRD_PARTY_NOTICES'), `Third-party software inside ${NAME}.mjs. Each part stays under its own licence.\n\n${notices.map((n) => `${'='.repeat(100)}\n${n.name}@${n.version} (${n.license})\n${'='.repeat(100)}\n\n${n.text}\n`).join('\n')}`);
  execFileSync('npm', ['pack', '--ignore-scripts', '--pack-destination', out], { cwd: dir, stdio: 'pipe' });
  return { tgz: path.join(out, `${NAME}-${version}.tgz`), inside: notices.map((n) => n.name) };
}

if (process.argv[1] && path.resolve(process.argv[1]) === import.meta.filename) {
  const { tgz } = await buildAuthorPackage(path.join(ROOT, 'release', 'author'));
  console.log(`${path.relative(ROOT, tgz)}\nTo use it on this computer: npm install --global ${path.relative(ROOT, tgz)}`);
}
