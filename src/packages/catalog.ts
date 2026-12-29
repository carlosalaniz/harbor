import { appLoginOf } from '../planner/gate.js';
import { asksForOwnLogin, packageAccessOf, type PackageAccess } from '../planner/access.js';
import { permissionDto, permissionsOf } from '../planner/permissions.js';
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { CATALOG_INDEX_SCHEMA, RELEASE_FILES } from '../contracts/release.schema.js';
import type { CatalogIndex, LoadedPackage, Manifest } from '../contracts/types.js';
import { compile, formatErrors } from '../contracts/validate.js';
import { HarborError } from '../errors.js';
import { validateComposeSource } from './compose-source.js';
import { parseReleaseInventory, sha256Hex, verifyInventory } from './inventory.js';
import { validateManifestReferences, validateManifestShape } from './manifest.js';
import { isNeedsHarbor, missingHarbor, needsHarborError, peekMinHarbor } from './min-harbor.js';
import { parseRestrictedYaml } from './yaml.js';
import { installTestOf } from './qualification.js';
import { packageVersionOf } from './version.js';
import { appTypeOf, searchWords } from './app-type.js';
import type { AppType } from '../contracts/api.js';

const MAX_README_BYTES = 256 * 1024;

export function readCatalogIndex(catalogDir: string): CatalogIndex {
  const indexPath = path.join(catalogDir, 'index.json');
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(indexPath, 'utf8'));
  } catch (e) {
    throw new HarborError('INVALID_PACKAGE', `catalog index ${indexPath} unreadable: ${(e as Error).message}`);
  }
  const validate = compile<CatalogIndex>(CATALOG_INDEX_SCHEMA);
  if (!validate(value)) {
    throw new HarborError('INVALID_PACKAGE', `catalog index invalid: ${formatErrors(validate.errors)[0]}`, { details: formatErrors(validate.errors) });
  }
  for (const [id, entry] of Object.entries(value.packages)) {
    if (entry.dir !== id) throw new HarborError('INVALID_PACKAGE', `catalog index: package ${id} must live in directory ${id}`);
  }
  return value;
}

function containedPath(root: string, ...segments: string[]): string {
  const resolved = path.resolve(root, ...segments);
  const rel = path.relative(path.resolve(root), resolved);
  if (rel.startsWith('..') || path.isAbsolute(rel)) throw new HarborError('INVALID_PACKAGE', `path escapes package directory: ${segments.join('/')}`);
  return resolved;
}

function readBounded(file: string, max: number): Buffer {
  const st = statSync(file, { throwIfNoEntry: false });
  if (!st || !st.isFile()) throw new HarborError('INVALID_PACKAGE', `missing package file ${path.basename(file)}`);
  if (st.size > max) throw new HarborError('INVALID_PACKAGE', `${path.basename(file)} exceeds ${max} bytes`);
  return readFileSync(file);
}

// Load and fully validate the four fixed package files from one directory (a bundled
// package directory or an instance's immutable release snapshot). With a running Harbor version, the
// manifest's own release.minHarbor (decision 161) is checked right after parsing, before the schema: a
// manifest written for a newer Harbor says "needs Harbor x.y.z or newer" instead of failing validation.
export function loadPackageDir(dir: string, id: string, label = id, opts: CatalogReadOptions = {}): LoadedPackage {
  const raw = {
    manifest: readBounded(containedPath(dir, 'manifest.yaml'), 256 * 1024),
    compose: readBounded(containedPath(dir, 'compose.yaml'), 256 * 1024),
    readme: readBounded(containedPath(dir, 'README.md'), MAX_README_BYTES),
    release: readBounded(containedPath(dir, 'release.json'), 256 * 1024),
  };
  const doc = parseRestrictedYaml(raw.manifest, `${label}/manifest.yaml`);
  const needs = missingHarbor(peekMinHarbor(doc), opts.harborVersion);
  if (needs) throw needsHarborError(needs, `Update Harbor (Settings → Machine and updates) to ${needs} or newer, then install ${id}.`);
  const manifest = validateManifestShape(doc, `${label}/manifest.yaml`);
  const compose = validateComposeSource(parseRestrictedYaml(raw.compose, `${label}/compose.yaml`), `${label}/compose.yaml`);
  validateManifestReferences(manifest, compose, `${label}/manifest.yaml`);
  if (manifest.metadata.id !== id) throw new HarborError('INVALID_PACKAGE', `${label}: manifest id ${manifest.metadata.id} does not match ${id}`);
  const release = parseReleaseInventory(raw.release, `${label}/release.json`);
  const hashes = verifyInventory(
    release,
    { 'manifest.yaml': raw.manifest, 'compose.yaml': raw.compose, 'README.md': raw.readme },
    manifest,
    compose,
    `${label}/release.json`,
  );
  // Presentation assets: only files named by the manifest, only inside the package dir, hashed in release.json.
  const assets: Record<string, Buffer> = {};
  const wanted = [...(manifest.presentation?.icon ? [manifest.presentation.icon] : []), ...(manifest.presentation?.gallery ?? [])];
  for (const name of wanted) {
    const expected = release.assets?.[name]?.sha256;
    if (!expected) throw new HarborError('INVALID_PACKAGE', `${label}: presentation asset ${name} is not listed in release.json assets`);
    const bytes = readBounded(containedPath(dir, name), name.endsWith('.svg') || name.endsWith('.png') && name === manifest.presentation?.icon ? 256 * 1024 : 1024 * 1024);
    const actual = sha256Hex(bytes);
    if (actual !== expected) throw new HarborError('INVALID_PACKAGE', `${label}: asset ${name} hash mismatch`);
    assets[name] = bytes;
  }
  return { id, revision: manifest.release.revision, dir, manifest, compose, release, readme: raw.readme.toString('utf8'), raw, hashes, assets };
}

// What the caller knows about the running Harbor. Pure: the daemon passes its own version in; without one
// (scripts, tests) `minHarbor` is not enforced.
export interface CatalogReadOptions {
  harborVersion?: string;
}

// Decision 158: a catalog entry may name the oldest Harbor that runs it. Checked from the index alone,
// before the package files are parsed, because a newer package may use manifest fields this Harbor rejects.
// Since decision 161 the bundle copies it from the manifest's release.minHarbor, which loadPackageDir checks too.
export function requiredHarbor(entry: CatalogIndex['packages'][string], opts: CatalogReadOptions): string | null {
  return missingHarbor(entry.minHarbor, opts.harborVersion);
}

// Load one bundled package through the catalog index. Only the index's entry is trusted.
export function loadPackage(catalogDir: string, id: string, expectedRevision?: string, opts: CatalogReadOptions = {}): LoadedPackage {
  const index = readCatalogIndex(catalogDir);
  const entry = index.packages[id];
  if (!entry) throw new HarborError('NOT_FOUND', `unknown package ${id}`);
  const needs = requiredHarbor(entry, opts);
  if (needs) throw needsHarborError(needs, `Update Harbor (Settings → Machine and updates) to ${needs} or newer, then install ${id}.`);
  const dir = containedPath(catalogDir, entry.dir);
  const pkg = loadPackageDir(dir, id, id, opts);
  if (pkg.revision !== entry.revision) throw new HarborError('INVALID_PACKAGE', `${id}: manifest revision ${pkg.revision} does not match catalog index ${entry.revision}`);
  if (expectedRevision !== undefined && pkg.revision !== expectedRevision) {
    throw new HarborError('STATE_CHANGED', `${id}: bundled revision ${pkg.revision} differs from expected ${expectedRevision}`);
  }
  return pkg;
}

export type PackageOrigin = 'bundled' | 'local';
export interface CatalogItem {
  id: string;
  name: string;
  description: string;
  revision: string;
  version: string | null;
  origin: PackageOrigin;
  availability: 'available' | 'unavailable';
  reason: string | null;
  qualification: 'passed' | 'blocked' | 'pending' | 'invalid';
  requiresHttps: boolean;
  login: { locked: 'required' | 'never' | null; ownLogin: boolean } | null;
  access?: PackageAccess;
  installTest?: { date: string; harbor: string | null };
  presentation: { type: AppType; keywords?: string[]; recommended?: true; tagline: string | null; category: string; icon: string | null; gallery: string[]; developer: string | null; website: string | null; source: string | null; releaseNotes: string | null; sizeHint: string | null; hasWidget: boolean };
  defaultCredentials: { username: string; password: string; note: string | null } | null;
  setup: boolean;
  storage: number;
  claims: { id: string; purpose: string; external: { hint: string; required: boolean; readOnly: boolean } | null }[];
  operatorSecrets: { id: string; prompt: string; optional: boolean; minLength: number | null; maxLength: number | null }[];
  links: { id: string; purpose: string; optional: boolean; packages: string[] | null; endpoint: string | null }[];
  multiInstance?: boolean; // decision 170
  internet?: 'direct' | 'vpn' | 'offline'; // decision 185
  permissions?: ReturnType<typeof permissionDto>[]; // decision 163
}

// Decisions 125/126: what an install asks for besides storage.
export function operatorSecretsOf(m: Manifest): CatalogItem['operatorSecrets'] {
  return (m.secrets ?? []).filter((s) => s.source === 'operator').map((s) => ({ id: s.id, prompt: s.prompt ?? s.id, optional: s.optional ?? false, minLength: s.minLength ?? null, maxLength: s.maxLength ?? null }));
}
export function linksOf(m: Manifest): CatalogItem['links'] {
  return (m.links ?? []).map((l) => ({ id: l.id, purpose: l.purpose, optional: l.optional ?? false, packages: l.provider?.packages ?? null, endpoint: l.provider?.endpoint ?? null }));
}

// Catalog listing never throws for one bad package: it reports it as unavailable with the reason.
export function listCatalog(catalogDir: string, origin: PackageOrigin = 'bundled', opts: CatalogReadOptions = {}): CatalogItem[] {
  const index = readCatalogIndex(catalogDir);
  const items: CatalogItem[] = [];
  for (const id of Object.keys(index.packages).sort()) {
    try {
      const pkg = loadPackage(catalogDir, id, undefined, opts);
      const installTest = installTestOf(pkg.release);
      items.push({
        id,
        name: pkg.manifest.metadata.name,
        description: pkg.manifest.metadata.description,
        revision: pkg.revision,
        version: packageVersionOf(pkg),
        origin,
        availability: 'available',
        reason: null,
        qualification: pkg.release.qualification.status,
        requiresHttps: pkg.manifest.endpoints[pkg.manifest.ui.primaryEndpoint]?.httpsRequired === true,
        login: catalogLogin(pkg.manifest),
        access: packageAccessOf(pkg.manifest),
        presentation: presentationOf(pkg, origin),
        defaultCredentials: defaultCredentialsOf(pkg.manifest),
        ...(installTest ? { installTest } : {}),
        setup: Boolean(pkg.manifest.setup),
        storage: (pkg.manifest.storage ?? []).length,
        claims: (pkg.manifest.storage ?? []).map((s) => ({ id: s.id, purpose: s.purpose, external: s.external ? { hint: s.external.hint, required: s.external.required ?? false, readOnly: s.external.readOnly ?? false } : null })),
        operatorSecrets: operatorSecretsOf(pkg.manifest),
        links: linksOf(pkg.manifest),
        multiInstance: pkg.manifest.deployment.multiInstance,
        ...(pkg.manifest.network?.internet ? { internet: pkg.manifest.network.internet } : pkg.manifest.network?.requireVpn ? { internet: 'vpn' as const } : {}),
        ...(pkg.manifest.network?.requireVpn ? { requireVpn: true } : {}),
        ...(Object.keys(pkg.manifest.permissions ?? {}).length ? { permissions: permissionsOf(pkg.manifest).map(permissionDto) } : {}),
      });
    } catch (e) {
      // A package that needs a newer Harbor still shows its name and look when this Harbor can read them.
      let peek: LoadedPackage | null = null;
      if (isNeedsHarbor(e)) {
        try {
          peek = loadPackageDir(containedPath(catalogDir, index.packages[id]!.dir), id);
        } catch {
          peek = null;
        }
      }
      items.push({
        id,
        name: peek?.manifest.metadata.name ?? id,
        description: peek?.manifest.metadata.description ?? '',
        revision: index.packages[id]!.revision,
        version: peek ? packageVersionOf(peek) : null,
        origin,
        availability: 'unavailable',
        reason: e instanceof HarborError ? e.message : 'invalid package',
        qualification: 'invalid',
        requiresHttps: false,
        login: null,
        presentation: peek ? { ...presentationOf(peek, origin), icon: null, gallery: [] } : { type: 'other', tagline: null, category: 'other', icon: null, gallery: [], developer: null, website: null, source: null, releaseNotes: null, sizeHint: null, hasWidget: false },
        defaultCredentials: null,
        setup: false,
        storage: 0,
        claims: [],
        operatorSecrets: [],
        links: [],
        ...(peek ? { multiInstance: peek.manifest.deployment.multiInstance } : {}),
      });
    }
  }
  return items;
}

export { RELEASE_FILES };

// `recommended` counts only from the official catalog: an uploaded package cannot put itself in that row
export function presentationOf(pkg: LoadedPackage, origin: PackageOrigin): CatalogItem['presentation'] {
  const p = pkg.manifest.presentation ?? {};
  const keywords = searchWords(p.keywords ?? []);
  return { type: appTypeOf(p.category, p.keywords), ...(keywords.length ? { keywords } : {}), ...(origin === 'bundled' && p.recommended ? { recommended: true as const } : {}), tagline: p.tagline ?? null, category: p.category ?? 'other', icon: p.icon ?? null, gallery: p.gallery ?? [], developer: p.developer ?? null, website: p.website ?? null, source: p.source ?? null, releaseNotes: p.releaseNotes ?? null, sizeHint: p.sizeHint ?? null, hasWidget: p.widget != null };
}

export function defaultCredentialsOf(m: Manifest): CatalogItem['defaultCredentials'] {
  return m.defaultCredentials ? { username: m.defaultCredentials.username, password: m.defaultCredentials.password, note: m.defaultCredentials.note ?? null } : null;
}

// decision 195: what the install page says about the app's one login
function catalogLogin(manifest: Manifest): { locked: 'required' | 'never' | null; ownLogin: boolean } | null {
  const login = appLoginOf(manifest, {});
  return login ? { locked: login.locked, ownLogin: asksForOwnLogin(manifest) } : null;
}
