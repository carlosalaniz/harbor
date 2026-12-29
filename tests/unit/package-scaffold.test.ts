// Issue #73: the starting files of an app (`harbor packages init`), the template in docs/DEVELOPER_PACKAGES.md and the
// published schemas say the same as the checks of the daemon.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { describe, expect, it } from 'vitest';
import { packageSchemaFiles, SCHEMA_DIR } from '../../scripts/package-schemas.js';
import { validateManifestShape } from '../../src/packages/manifest.js';
import { schemaAddress, scaffoldFiles, scaffoldNames } from '../../src/packages/scaffold.js';
import { validatePackageFolder } from '../../src/packages/validate-folder.js';
import { parseRestrictedYaml } from '../../src/packages/yaml.js';
import { Cli } from '../integration/cli-run.js';
import { REPO_CATALOG } from './helpers.js';

const temp = () => mkdtempSync(path.join(tmpdir(), 'harbor-scaffold-'));
const write = (files: Record<string, string>) => {
  const dir = temp();
  for (const [name, text] of Object.entries(files)) writeFileSync(path.join(dir, name), text);
  return dir;
};
const read = (dir: string) => Object.fromEntries(readdirSync(dir).map((f) => [f, readFileSync(path.join(dir, f), 'utf8')]));
const parse = (text: string) => parseRestrictedYaml(Buffer.from(text), 'x');
const files = scaffoldFiles({ id: 'my-app', name: 'My App', harborVersion: '0.58.0' });
// what the file says: remove the # of the optional parts (no space after it)
const withOptions = (text: string) => text.replace(/^( *)#(?! \S)/gm, '$1');

describe('harbor packages init', () => {
  const cli = new Cli('http://127.0.0.1:1', null); // no daemon there, no login
  it('init, then validate: no error, no question, no daemon', async () => {
    const dir = path.join(temp(), 'My notes');
    const said = await cli.ok(['packages', 'init', dir]);
    expect(said).toContain('My Notes (my-notes)');
    expect(said).toContain(`Next: harbor packages validate '${dir}'`);
    expect(readdirSync(dir).sort()).toEqual(['README.md', 'compose.yaml', 'icon.svg', 'manifest.yaml']);
    const checked = await cli.ok(['packages', 'validate', dir]);
    expect(checked).toContain('My Notes (my-notes) revision 1: the package is valid.');
    expect(checked).toContain('nginx:1.28-alpine is pinned by digest when Harbor imports the package');
    expect(checked).toContain(`Next: harbor packages try '${dir}' (runs it on the Docker of this computer), or harbor packages add '${dir}'`);
  });
  it('--json gives the same to a program', async () => {
    const dir = path.join(temp(), 'app');
    const r = await cli.json(['packages', 'init', dir]);
    expect(r).toMatchObject({ code: 0, body: { dir, id: 'app', name: 'App', files: ['manifest.yaml', 'compose.yaml', 'README.md', 'icon.svg'], next: `harbor packages validate ${dir}` } });
    expect((await cli.json(['packages', 'validate', dir])).body).toMatchObject({ id: 'app', revision: '1' });
  });
  it('a folder with something in it is left alone; an empty one is used', async () => {
    const dir = write({ 'notes.txt': 'mine' });
    const refused = await cli.json<{ error: { code: string; message: string } }>(['packages', 'init', dir]);
    expect(refused).toMatchObject({ code: 2, body: { error: { code: 'INVALID_REQUEST', message: `${dir}: this folder is not empty` } } });
    expect(read(dir)).toEqual({ 'notes.txt': 'mine' });
    expect((await cli.json<{ error: { message: string } }>(['packages', 'init', path.join(dir, 'notes.txt')])).body.error.message).toMatch(/this is a file, not a folder/);
    await cli.ok(['packages', 'init', temp()]);
  });
  it('harbor/ in a repository is called like the repository, and validate finds it from there', async () => {
    const repo = path.join(temp(), 'my-repo');
    mkdirSync(repo);
    await cli.ok(['packages', 'init', path.join(repo, 'harbor')]);
    const checked = await cli.ok(['packages', 'validate', repo]);
    expect(checked).toContain('(my-repo) revision 1');
    expect(checked).toContain('harbor sources add');
  });
  it('any folder name makes a valid id and name', () => {
    for (const [folder, id] of [['Café_Über', 'cafe-uber'], ['2048', 'app-2048'], ['true', 'true'], ['null', 'null'], ['日本', 'my-app'], ['-', 'my-app'], ['a'.repeat(80), 'a'.repeat(63)]]) {
      const names = scaffoldNames(folder!);
      expect(names.id).toBe(id);
      expect(validatePackageFolder(write(scaffoldFiles({ ...names, harborVersion: '0.58.0' }))).id).toBe(id);
    }
  });
});

describe('the starting files', () => {
  it('are valid with every optional part switched on', () => {
    const all = { ...files, 'manifest.yaml': withOptions(files['manifest.yaml']), 'compose.yaml': withOptions(files['compose.yaml']) };
    validatePackageFolder(write(all));
    expect(parse(all['manifest.yaml'])).toMatchObject({ release: { minHarbor: '0.58.0' }, access: { ownLogin: 'none' }, storage: [{ composeVolume: 'data' }] });
    expect(parse(all['compose.yaml'])).toMatchObject({ services: { web: { environment: { TZ: 'UTC' }, volumes: [{ source: 'data' }] } }, volumes: { data: {} } });
  });
  it('name an address where this repository keeps the schemas', () => {
    for (const file of ['manifest', 'compose'] as const) {
      expect(files[`${file}.yaml`].split('\n')[0]).toBe(`# yaml-language-server: $schema=${schemaAddress(file, '0.58.0')}`);
      const inRepo = schemaAddress(file, '0.58.0').replace('https://raw.githubusercontent.com/carlosalaniz/harbor/v0.58.0/', '');
      expect(existsSync(path.resolve(import.meta.dirname, '../..', inRepo)), inRepo).toBe(true);
    }
  });
});

describe('docs/DEVELOPER_PACKAGES.md', () => {
  const doc = readFileSync(path.resolve(import.meta.dirname, '../../docs/DEVELOPER_PACKAGES.md'), 'utf8');
  const section = (n: number) => doc.slice(doc.indexOf(`\n## ${n}. `), doc.indexOf(`\n## ${n + 1}. `));
  const blocks = (n: number) => [...section(n).matchAll(/```yaml\n([\s\S]*?)```/g)].map((m) => m[1]!);
  const [manifest, compose] = blocks(1);
  it('the template is valid exactly as it stands', () => {
    const r = validatePackageFolder(write({ 'manifest.yaml': manifest!, 'compose.yaml': compose!, 'icon.svg': files['icon.svg'] }));
    expect(r).toMatchObject({ id: 'my-app', name: 'My App', revision: '1' });
  });
  it('the template is what init writes', () => {
    const release = (text: string) => text.replace(/\/harbor\/v[\d.]+\//, '/harbor/v0.58.0/');
    expect(release(manifest!)).toBe(files['manifest.yaml']);
    expect(release(compose!)).toBe(files['compose.yaml']);
  });
  it('the list of options has only fields and values that Harbor takes', () => {
    const options = blocks(2)[0]!;
    expect(options).toContain('provisionedCredentials:');
    validateManifestShape(parse(options));
  });
});

describe('the published schemas (docs/schemas)', () => {
  const schemas = packageSchemaFiles();
  const check = (name: string) => new Ajv2020({ strict: false, allErrors: true }).compile(JSON.parse(schemas[name]!) as object);
  const [manifest, compose, release] = ['manifest.schema.json', 'compose.schema.json', 'release.schema.json'].map(check) as [ReturnType<typeof check>, ReturnType<typeof check>, ReturnType<typeof check>];
  it('are current: a change of the package format fails here until pnpm openapi ran', () => {
    expect(readdirSync(SCHEMA_DIR).sort()).toEqual(Object.keys(schemas).sort());
    for (const [name, text] of Object.entries(schemas)) expect(readFileSync(path.join(SCHEMA_DIR, name), 'utf8') === text, `${name}: run pnpm openapi`).toBe(true);
  });
  it('accept the starting files and every app of the test catalog', () => {
    expect(manifest(parse(withOptions(files['manifest.yaml']))), JSON.stringify(manifest.errors)).toBe(true);
    expect(compose(parse(withOptions(files['compose.yaml']))), JSON.stringify(compose.errors)).toBe(true);
    for (const id of readdirSync(REPO_CATALOG).filter((x) => !x.includes('.'))) {
      const file = (name: string) => readFileSync(path.join(REPO_CATALOG, id, name), 'utf8');
      expect(manifest(parse(file('manifest.yaml'))), id).toBe(true);
      expect(compose(parse(file('compose.yaml'))), id).toBe(true);
      expect(release(JSON.parse(file('release.json'))), id).toBe(true);
    }
  });
  it('take the images an author writes, and refuse what Harbor refuses', () => {
    const image = (ref: string) => compose({ services: { web: { image: ref } } });
    for (const ref of ['nginx', 'nginx:1.28-alpine', 'ghcr.io/you/app:v1.0_x', 'localhost:5000/a/b:1', `nginx@sha256:${'a'.repeat(64)}`]) expect(image(ref), ref).toBe(true);
    for (const ref of ['Nginx', 'nginx:', 'nginx:a b', '${IMAGE}', 'nginx@sha256:abc']) expect(image(ref), ref).toBe(false);
    expect(compose({ services: { web: { image: 'nginx', ports: ['80:80'] } } })).toBe(false);
    expect(manifest({ ...(parse(files['manifest.yaml']) as object), extra: 1 })).toBe(false);
  });
});
