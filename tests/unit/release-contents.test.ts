// What a release carries (#56): no design-mode console, and a notice for every third-party package it ships.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { build } from 'vite';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { installedPackages, packageNotice, renderNotices } from '../../scripts/third-party-notices.mjs';

const ROOT = path.resolve(import.meta.dirname, '../..');

describe('the built console', () => {
  let files: { fileName: string; text: string }[] = [];
  beforeAll(async () => {
    const out = await build({ configFile: path.join(ROOT, 'web/vite.config.ts'), logLevel: 'silent', build: { write: false } });
    if (Array.isArray(out) || !('output' in out)) throw new Error('expected one bundle');
    files = out.output.map((f) => ({ fileName: f.fileName, text: f.type === 'chunk' ? f.code : Buffer.from(f.source).toString('utf8') }));
  }, 60_000);

  it('has no design-mode fixtures and no switch for them', () => {
    const js = files.filter((f) => f.fileName.endsWith('.js')).map((f) => f.text).join('\n');
    expect(js.length).toBeGreaterThan(100_000);
    for (const mark of ['harbor.ui-mock', 'VITE_HARBOR_UI_MOCK', 'op-mock-', 'inst-freshrss']) expect(js).not.toContain(mark);
  });

  it('loads Settings and the terminal only when opened, and carries the guide (#62)', () => {
    const js = files.filter((f) => f.fileName.endsWith('.js'));
    const first = js.find((f) => /index-/.test(f.fileName))!;
    const terminal = js.find((f) => /Terminal-/.test(f.fileName))!;
    expect(js.some((f) => /Settings-/.test(f.fileName))).toBe(true);
    expect(terminal.text).toContain('xterm-helper-textarea');
    expect(first.text).not.toContain('xterm-helper-textarea');
    expect(files.find((f) => f.fileName === 'guide.txt')!.text).toContain('# Harbor operator guide');
  });

  it('lists the npm packages in it, each with licence terms', () => {
    const dirs = JSON.parse(files.find((f) => f.fileName === 'bundled-packages.json')!.text) as string[];
    const notices = dirs.map((d) => packageNotice(path.join(ROOT, d)));
    expect(notices.map((n) => n.name)).toEqual(expect.arrayContaining(['react', 'react-dom', '@xterm/xterm', 'qrcode']));
    for (const n of notices) expect(n.text, n.name).toMatch(/copyright/i);
  });
});

describe('THIRD_PARTY_NOTICES', () => {
  let root = '';
  afterEach(() => rmSync(root, { recursive: true, force: true }));
  const pack = (dir: string, json: object, files: Record<string, string> = {}) => {
    const at = path.join(root, dir);
    mkdirSync(at, { recursive: true });
    writeFileSync(path.join(at, 'package.json'), JSON.stringify(json));
    for (const [n, text] of Object.entries(files)) writeFileSync(path.join(at, n), text);
    return at;
  };

  it('covers nested and scoped packages, once each, and says where they are', () => {
    root = mkdtempSync(path.join(tmpdir(), 'harbor-notices-'));
    pack('node_modules/a', { name: 'a', version: '1.0.0', license: 'MIT' }, { LICENSE: 'Copyright A' });
    pack('node_modules/a/node_modules/b', { name: 'b', version: '1.0.0', license: 'ISC' }, { 'LICENSE.md': 'Copyright old B' });
    pack('node_modules/@s/b', { name: '@s/b', version: '2.0.0', license: 'Apache-2.0' }, { LICENCE: 'Copyright S', NOTICE: 'Notice of S', 'license.js': 'code' });
    pack('node_modules/c', { name: 'c', version: '3.0.0', license: 'MIT', author: { name: 'Jane C' } });
    const web = [pack('web/a', { name: 'a', version: '1.0.0', license: 'MIT' }, { LICENSE: 'Copyright A' })];
    const text = renderNotices({ daemon: installedPackages(path.join(root, 'node_modules')), web, node: 'v24.0.0' });
    expect(text).toContain('npm packages (4)');
    expect(text).toContain('- a@1.0.0 (MIT): daemon, console');
    expect(text).toContain('Copyright old B');
    expect(text).toContain('Copyright S\n\nNotice of S');
    expect(text).not.toContain('code');
    expect(text).toContain('it declares MIT.)\n\nCopyright (c) Jane C'); // no licence file: the standard text
    expect(text).toContain('Node.js v24.0.0');
  });

  it('stops the build for a package without terms', () => {
    root = mkdtempSync(path.join(tmpdir(), 'harbor-notices-'));
    expect(() => packageNotice(pack('x', { name: 'x', version: '1.0.0' }))).toThrow(/x@1\.0\.0 has no licence file and declares no licence/);
  });
});

describe('the licence of Harbor itself (#80)', () => {
  it('is the AGPL-3.0-or-later, and a release carries its text', () => {
    expect(readFileSync(path.join(ROOT, 'LICENSE'), 'utf8')).toMatch(/^\s+GNU AFFERO GENERAL PUBLIC LICENSE\n\s+Version 3/);
    expect((JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8')) as { license: string }).license).toBe('AGPL-3.0-or-later');
    expect(readFileSync(path.join(ROOT, 'scripts/package.mjs'), 'utf8')).toContain("cpSync(path.join(ROOT, 'LICENSE'), path.join(stage, 'LICENSE'))");
  });
});
