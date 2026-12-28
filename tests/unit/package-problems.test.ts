// SDK-10, SDK-17: what is wrong with a package file, in plain words, with the line and the column.
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { HarborError } from '../../src/errors.js';
import { validateComposeSource } from '../../src/packages/compose-source.js';
import { validateManifestReferences, validateManifestShape } from '../../src/packages/manifest.js';
import { validatePackageFolder } from '../../src/packages/validate-folder.js';
import { parseRestrictedYaml } from '../../src/packages/yaml.js';
import { MINIMAL_COMPOSE, MINIMAL_MANIFEST } from './helpers.js';

const errorOf = (fn: () => unknown): HarborError => {
  try {
    fn();
  } catch (e) {
    if (e instanceof HarborError) return e;
    throw e;
  }
  throw new Error('expected an error');
};
const yaml = (text: string) => parseRestrictedYaml(Buffer.from(text), 'manifest.yaml');
const manifest = (text: string) => errorOf(() => validateManifestReferences(validateManifestShape(yaml(text)), validateComposeSource(yaml(MINIMAL_COMPOSE))));
const compose = (text: string) => errorOf(() => validateComposeSource(parseRestrictedYaml(Buffer.from(text), 'compose.yaml')));
const lineOf = (text: string, part: string) => text.split('\n').findIndex((l) => l.includes(part)) + 1;

describe('YAML that cannot be read', () => {
  it.each([
    ['a quote that is never closed: the line that opens it, not the end of the file', 'a: 1\nb: "x\nc: 3\nd: 4\n', 'line 2, column 4: this quote " is never closed'],
    ['a name twice', 'a: 1\nb:\n  c: 1\n  c: 2\n', 'line 4, column 3: duplicate name: c is already there above; keep one'],
    ['a tab', 'a:\n\tb: 1\n', 'line 2, column 1: tabs are not allowed as indentation; use spaces'],
    ['a colon in a value', 'name: x\ndescription: Foo: bar\n', 'line 2, column 14: this value has a ": " in it; put quotes around the whole value'],
    ['a line indented too far', 'a:\n  b: 1\n   c: 2\n', 'line 2, column 6: the line below is indented too far'],
    ['a line at another column', 'a:\n  b: 1\n c: 2\n', 'line 3, column 1: this line does not start at the same column as the lines it belongs with'],
    ['no colon', 'a: 1\nfoo\nb: 2\n', 'line 2, column 1: this line is not "name: value" (is the colon missing?)'],
    ['an open list', 'a: [1, 2\nb: 3\n', 'line 2, column 1: a list that starts with [ has no ]'],
    ['an anchor', 'a: 1\nb: &x 1\n', 'line 2, column 7: YAML anchors are not allowed'],
    ['a number as a name', 'a:\n  1: x\n', 'line 2, column 3: mapping keys must be plain strings (put quotes around a number)'],
    ['two documents', 'a: 1\n---\nb: 2\n', 'line 2, column 1: expected exactly one YAML document, found 2 (remove the --- between them)'],
  ])('%s', (_, text, expected) => {
    expect(errorOf(() => yaml(text)).message).toBe(`manifest.yaml, ${expected}`);
  });
  it('an empty file says so', () => {
    for (const text of ['', '# only a comment\n']) expect(errorOf(() => yaml(text)).message).toBe('manifest.yaml: the file is empty');
  });
});

describe('fields that do not fit', () => {
  const at = (part: string, column: number) => `manifest.yaml, line ${lineOf(MINIMAL_MANIFEST, part)}, column ${column}: `;
  it('a missing field is reported at the group it belongs in; at the top there is no line', () => {
    expect(manifest(MINIMAL_MANIFEST.replace('  path: /\n', '')).message).toBe(`${at('health:', 1)}health.path is missing`);
    expect(manifest(MINIMAL_MANIFEST.replace(/ui:\n.*\n/, '')).message).toBe('manifest.yaml: ui is missing');
  });
  it('a field Harbor does not know lists the ones it does', () => {
    expect(manifest(MINIMAL_MANIFEST.replace('  name: Demo', '  title: Demo\n  name: Demo')).message).toBe(`${at('  name:', 3)}metadata.title is not a field Harbor knows; metadata can have: id, name, description`);
  });
  it('a value of the wrong kind says which kind, and when quotes are the fix', () => {
    expect(manifest(MINIMAL_MANIFEST.replace('revision: "1"', 'revision: 1')).message).toBe(`${at('revision:', 3)}release.revision must be text, not a number: write it in quotes, "1"`);
    expect(manifest(MINIMAL_MANIFEST.replace('containerPort: 80', 'containerPort: "80"')).message).toBe(`${at('containerPort:', 5)}endpoints.web.containerPort must be a whole number, not text: write it without quotes`);
    expect(manifest(MINIMAL_MANIFEST.replace('multiInstance: true', 'multiInstance: yes')).message).toBe(`${at('multiInstance:', 3)}deployment.multiInstance must be true or false, not text`);
    expect(manifest(MINIMAL_MANIFEST.replace('name: Demo', 'name:')).message).toBe(`${at('  name:', 3)}metadata.name is empty; it must be text`);
    expect(manifest(MINIMAL_MANIFEST.replace('browserContext: secure', 'browserContext: http')).message).toBe(`${at('browserContext:', 5)}endpoints.web.browserContext must be one of: secure, ordinary`);
    expect(manifest(MINIMAL_MANIFEST.replace('id: demo', 'id: My_Demo')).message).toBe(`${at('id: demo', 3)}metadata.id must be lowercase letters, digits and dashes, starting with a letter (at most 63)`);
    expect(manifest(MINIMAL_MANIFEST.replace('timeoutSeconds: 5', 'timeoutSeconds: 500')).message).toBe(`${at('timeoutSeconds:', 3)}health.timeoutSeconds must be 30 or less`);
  });
  it('every problem is in the details, each with its place', () => {
    const e = manifest(MINIMAL_MANIFEST.replace('id: demo', 'id: My_Demo').replace('  path: /\n', '  path: x\n'));
    expect(e.code).toBe('INVALID_PACKAGE');
    expect(e.details).toEqual([expect.stringMatching(/^line 4, column 3: metadata\.id must/), expect.stringMatching(/^line \d+, column 3: health\.path must be a path that starts with \//)]);
  });
  it('what does not fit together has its place too, also in a list', () => {
    const e = manifest(`${MINIMAL_MANIFEST.replace('primaryEndpoint: web', 'primaryEndpoint: api')}secrets:\n  - id: key\n    retention: retain\n    bindings: [{service: db, environment: KEY}]\n`);
    expect(e.details[0]).toBe(`line ${lineOf(MINIMAL_MANIFEST, 'primaryEndpoint:')}, column 3: ui.primaryEndpoint references unknown endpoint api`);
    expect(e.details[1]).toMatch(new RegExp(`^line ${MINIMAL_MANIFEST.split('\n').length + 1}, column 5: secrets\\.key references unknown service db`));
  });
  it('a value that was not read from a file has no place, and the message still says what is wrong', () => {
    expect(errorOf(() => validateManifestShape({})).message).toBe('manifest.yaml: apiVersion is missing');
    expect(errorOf(() => validateManifestShape(null)).message).toBe('manifest.yaml: the file is empty; it must be a group of "name: value" lines');
  });
});

describe('compose.yaml written for Docker Compose', () => {
  const N = MINIMAL_COMPOSE.split('\n').length; // the line of the first one added
  it('a key Harbor does not take: its line, and what to do instead', () => {
    const e = compose(`${MINIMAL_COMPOSE}    ports: ["80:80"]\n`);
    expect(e.code).toBe('UNSUPPORTED_CAPABILITY');
    expect(e.message).toBe(`compose.yaml, line ${N}, column 5: service web uses unsupported key 'ports': remove it and name the port under endpoints in manifest.yaml; Harbor publishes it`);
    expect(compose(`${MINIMAL_COMPOSE}    volumes:\n      - data:/data\n`).message).toBe(`compose.yaml, line ${N + 1}, column 9: service web uses short-form volume syntax; use long form with type: volume, here {type: volume, source: data, target: /data}`);
  });
  it('a health check for a shell: the exact form to write, which is then accepted (SDK-10)', () => {
    for (const test of ['[CMD-SHELL, "pg_isready -U app || exit 1"]', 'pg_isready -U app || exit 1']) {
      const e = compose(`${MINIMAL_COMPOSE}    healthcheck:\n      test: ${test}\n`);
      expect(e.message).toBe(`compose.yaml, line ${N + 1}, column 7: service web healthcheck test must be a list that starts with CMD. Write the same check as: test: [CMD, sh, -c, "pg_isready -U app || exit 1"]`);
      const form = e.message.split('Write the same check as: ')[1]!;
      const fixed = validateComposeSource(yaml(`${MINIMAL_COMPOSE}    healthcheck:\n      ${form}\n`));
      expect(fixed.services['web']!.healthcheck!.test).toEqual(['CMD', 'sh', '-c', 'pg_isready -U app || exit 1']);
    }
    expect(compose(`${MINIMAL_COMPOSE}    healthcheck:\n      test: [CMD-SHELL, "pg_isready -U $$USER"]\n`).message).toMatch(/with the values themselves instead of \$ variables$/);
    expect(compose(`${MINIMAL_COMPOSE}    healthcheck:\n      test: [NONE]\n`).message).toMatch(/write healthcheck: \{disable: true\}$/);
  });
  it('harbor packages validate says the same for a folder', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'harbor-problems-'));
    writeFileSync(path.join(dir, 'manifest.yaml'), MINIMAL_MANIFEST);
    writeFileSync(path.join(dir, 'compose.yaml'), 'services:\n  web:\n    image: Nginx:1.28\n');
    expect(errorOf(() => validatePackageFolder(dir)).message).toBe('compose.yaml, line 3, column 5: services.web.image must be an image name in lowercase, such as ghcr.io/you/app:1.0');
  });
});
