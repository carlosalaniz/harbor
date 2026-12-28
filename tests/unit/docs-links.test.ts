import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

// #63: a link in the documents people read goes somewhere: the file or picture exists, and so does the heading.
// Left out: docs/dev, docs/evidence, docs/spec and docs/releases (history, not edited).
const md = (dir: string) => readdirSync(dir).filter((f) => f.endsWith('.md')).map((f) => path.join(dir, f));
const files = ['README.md', 'CHANGELOG.md', 'SECURITY.md', 'CONTRIBUTING.md', 'AGENTS.md', ...md('docs'), ...md('docs/design')];

// Text in code blocks (and, for links, in inline code) is not Markdown.
const prose = (file: string) => readFileSync(file, 'utf8').replace(/^ *(`{3,}|~{3,}).*\n[\s\S]*?^ *\1 *$/gm, '');

// GitHub's address for a heading; the second one with the same text gets "-1".
function anchors(file: string): Set<string> {
  const seen = new Map<string, number>();
  const out = new Set<string>();
  for (const m of prose(file).matchAll(/^#{1,6} +(.+?) *#* *$/gm)) {
    const slug = m[1]!.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').toLowerCase().replace(/[^\p{L}\p{N}_ -]/gu, '').replace(/ /g, '-');
    const n = seen.get(slug) ?? 0;
    seen.set(slug, n + 1);
    out.add(n ? `${slug}-${n}` : slug);
  }
  return out;
}

describe('links in the documents', () => {
  it.each(files)('%s', (file) => {
    const text = prose(file).replace(/`[^`\n]*`/g, '');
    const targets = [...text.matchAll(/\]\(\s*<?([^)\s>]+)>?[^)]*\)/g), ...text.matchAll(/^\[[^\]]+\]: +(\S+)/gm)].map((m) => m[1]!);
    const broken: string[] = [];
    for (const target of targets) {
      if (/^[a-z][a-z0-9+.-]*:/i.test(target)) continue; // another site
      const [file2, hash] = target.split('#') as [string, string | undefined];
      const to = file2 ? path.join(path.dirname(file), decodeURIComponent(file2)) : file;
      if (!existsSync(to)) broken.push(target);
      else if (hash && statSync(to).isFile() && to.endsWith('.md') && !anchors(to).has(hash)) broken.push(target);
    }
    expect(broken).toEqual([]);
  });

  it('README sends people to the pages they need', () => {
    for (const page of ['docs/OPERATOR_GUIDE.md', 'docs/PRIVACY.md', 'docs/FAQ.md', 'docs/STABILITY.md', 'docs/AUTOMATION.md', 'CHANGELOG.md', 'SECURITY.md', 'CONTRIBUTING.md']) expect(readFileSync('README.md', 'utf8')).toContain(`](${page}`);
  });
});
