import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

// #66: the files GitHub and a new contributor read. GitHub ignores a broken form without a word.
const read = (f: string) => readFileSync(f, 'utf8');
const ADVISORY = 'https://github.com/carlosalaniz/harbor/security/advisories/new';

describe('issue forms', () => {
  it('the bug form is one GitHub accepts', () => {
    const text = read('.github/ISSUE_TEMPLATE/bug.yml');
    expect(text).not.toMatch(/^---/m); // front matter belongs to .md templates
    const form = parse(text) as { name: string; description: string; body: { type: string; id?: string; attributes: Record<string, unknown> }[] };
    expect(form.name && form.description).toBeTruthy();
    const ids = form.body.filter((b) => b.type !== 'markdown').map((b) => b.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const b of form.body) {
      expect(['markdown', 'textarea', 'input', 'dropdown', 'checkboxes']).toContain(b.type);
      if (b.type === 'markdown') expect(typeof b.attributes['value']).toBe('string');
      else expect(b.id).toMatch(/^[\w-]+$/);
      if (b.type !== 'markdown') expect(typeof b.attributes['label']).toBe('string');
      if (b.type === 'dropdown') expect((b.attributes['options'] as unknown[]).length).toBeGreaterThan(1);
    }
  });

  it('security problems go to the private form, everywhere', () => {
    const config = parse(read('.github/ISSUE_TEMPLATE/config.yml')) as { contact_links: { name: string; url: string; about: string }[] };
    for (const l of config.contact_links) expect(l.name && l.url && l.about).toBeTruthy();
    expect(config.contact_links.map((l) => l.url)).toContain(ADVISORY);
    expect(read('SECURITY.md')).toContain(ADVISORY);
  });

  it('every link to an issue form names a file that exists', () => {
    for (const f of ['SECURITY.md', 'CONTRIBUTING.md', 'docs/OPERATOR_GUIDE.md', 'docs/PRIVACY.md']) {
      for (const m of read(f).matchAll(/issues\/new\?template=([\w.-]+)/g)) expect(existsSync(`.github/ISSUE_TEMPLATE/${m[1]!}`), `${f}: ${m[1]!}`).toBe(true);
    }
  });
});

describe('CONTRIBUTING.md', () => {
  const doc = read('CONTRIBUTING.md');
  const scripts = (JSON.parse(read('package.json')) as { scripts: Record<string, string> }).scripts;

  it('names commands and files that exist', () => {
    for (const m of doc.matchAll(/`(?:[A-Z_]+=\S+ )*pnpm ([a-z][\w:]*)/g)) if (!['install', 'exec'].includes(m[1]!)) expect(scripts, m[1]).toHaveProperty([m[1]!]);
    for (const m of doc.matchAll(/\]\((?!https?:)([^)#]+)/g)) expect(existsSync(path.normalize(m[1]!)), m[1]).toBe(true);
    expect(read('.nvmrc').trim()).toBe(/node-version: (\S+)/.exec(read('.github/workflows/ci.yml'))![1]);
  });

  it('lists every setting `pnpm dev` reads', () => {
    const used = new Set(['src/dev.ts', 'src/daemon.ts', 'src/system/kernel.ts', 'src/system/host-storage.ts', 'web/vite.config.ts'].flatMap((f) => [...read(f).matchAll(/process\.env\['(HARBOR_(?:DEV_[A-Z_]+|DEVICES_JSON))'\]/g)].map((m) => m[1]!)));
    expect(used.size).toBeGreaterThan(12);
    for (const name of used) expect(doc, name).toContain(name);
  });
});
