// CAT-5: a package's README is shown as text. Nothing in it may become a tag, a picture or a script.
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { plainPackageText } from '../../src/packages/store.js';
import { parseInline, parseReadme, type Inline } from '../../web/src/app/readme.js';

const read = (inline: Inline[]) => inline.map((x) => x.text).join('');

describe('parseInline', () => {
  it('knows bold, code and https links', () => {
    expect(parseInline('Use **admin** and `abc`, see [the docs](https://example.com/a) or https://example.org/b.')).toEqual([
      { t: 'text', text: 'Use ' },
      { t: 'strong', text: 'admin' },
      { t: 'text', text: ' and ' },
      { t: 'code', text: 'abc' },
      { t: 'text', text: ', see ' },
      { t: 'link', text: 'the docs', href: 'https://example.com/a' },
      { t: 'text', text: ' or ' },
      { t: 'link', text: 'https://example.org/b', href: 'https://example.org/b' },
      { t: 'text', text: '.' },
    ]);
  });
  it('HTML stays visible text, a picture becomes its description, and only https is a link', () => {
    expect(parseInline('<img src=x onerror=alert(1)>')).toEqual([{ t: 'text', text: '<img src=x onerror=alert(1)>' }]);
    expect(parseInline('![a map](https://example.com/track.png)')).toEqual([{ t: 'text', text: 'a map' }]);
    for (const href of ['javascript:alert(1)', 'http://example.com', 'data:text/html,x', '/v1/system', '//example.com']) expect(parseInline(`[click](${href})`).filter((x) => x.t === 'link'), href).toEqual([]);
  });
});

describe('parseReadme', () => {
  it('reads headings, lists, tables and code; the title is left out', () => {
    const b = parseReadme('# App\n\nHello\nthere.\n\n## Login\n- one\n  wrapped\n  - two\n\n1. first\n\n| A | B |\n|---|---|\n| 1 | `2` |\n\n```\n<b>x</b>\n```\n');
    expect(b.map((x) => x.t)).toEqual(['p', 'heading', 'list', 'list', 'table', 'code']);
    expect(b[0]).toEqual({ t: 'p', inline: [{ t: 'text', text: 'Hello there.' }] });
    expect(b[2]).toMatchObject({ ordered: false, items: [{ depth: 0 }, { depth: 1 }] });
    expect(b[3]).toMatchObject({ ordered: true });
    expect(b[5]).toEqual({ t: 'code', text: '<b>x</b>' });
  });
  it('reads every README of the test catalog without losing its words', () => {
    const dir = path.resolve('tests/fixtures/catalog');
    for (const id of readdirSync(dir).filter((x) => !x.includes('.'))) {
      const blocks = parseReadme(readFileSync(path.join(dir, id, 'README.md'), 'utf8'));
      expect(blocks.length, id).toBeGreaterThan(0);
      expect(blocks.map((b) => (b.t === 'p' ? read(b.inline) : '')).join('').length, id).toBeGreaterThan(20);
    }
  });
  it('no text makes it hang', () => {
    const t = Date.now();
    for (const s of ['[', '![', '**a', '`', '*a ', '| ', '[a](', '- ', '> ', '#', 'https://']) parseReadme(s.repeat(Math.floor(256_000 / s.length)));
    expect(Date.now() - t).toBeLessThan(10_000);
  });
});

it('control characters and marks that turn text around are removed before it leaves the daemon', () => {
  expect(plainPackageText('a\u001b[31mb\r\nc\u202Ed\u0000\te\u2066')).toBe('a[31mb\ncd\te');
});
