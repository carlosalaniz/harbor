import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { CatalogStatusDto } from '../contracts/api.js';
import { ResponseTooLarge, type Fetcher } from '../appearance/fetcher.js';
import type { Logger } from '../lifecycle/context.js';
import { BUNDLE_FILES, BUNDLE_SIG_FILE, catalogDownloadBase, catalogReleasesBase, catalogTagFromLocation, MAX_BUNDLE_META_BYTES, openBundle, parseBundleMeta, type CatalogBundleMeta } from '../packages/catalog-bundle.js';
import { readCatalogIndex } from '../packages/catalog.js';
import { HarborError } from '../errors.js';
import { RELEASE_KEYS, type ReleaseKey } from '../release-keys.js';
import { checkSignature, MAX_SIGNATURE_BYTES, signatureProblem } from '../signing.js';
import { rfc3339, type Clock } from '../util.js';

// The official app catalog, kept current without a Harbor release (decision 158). Two places can hold it:
//   seed        config.catalogDir (/opt/harbor/catalog): the bundle the Harbor release shipped with. A release
//               build copies the bundle's catalog.json next to it; without it (dev, tests) the seed is serial 0.
//   downloaded  <stateDir>/catalog/<serial>/ (same layout), the active one named by <stateDir>/catalog/current.json.
// Whichever has the higher serial is the catalog; a missing or broken pointer or folder means the seed.
// Trust (decision 168): a downloaded catalog.json is used only after a pinned release key (src/release-keys.ts,
// the key that signs Harbor's own releases) verifies catalog.json.sig over its exact bytes; catalog.json then
// pins catalog.zip by sha256 and size. An unsigned or badly signed bundle is refused (a status error) and the
// box keeps the catalog it has. The seed needs no signature: it is inside the signed Harbor release.
// A downloaded folder counts only while its stored catalog.json still parses, names that folder's serial
// (= the pointer) and still verifies with the catalog.json.sig stored beside it: a damaged folder, or one an
// older Harbor downloaded without a signature, falls back to the seed, and the next good bundle is compared
// with the seed, not with the folder that broke.
// A check resolves the newest release once (`…/releases/latest` redirects to `…/tag/c<serial>`) and takes every
// file from `…/releases/download/c<serial>/`, so a release landing mid-check can never mix two bundles, and the
// serial in catalog.json must be the tag's. A tag not newer than the active catalog downloads nothing; an
// equal or older bundle (a rollback) never replaces it, and a serial more than a day ahead of the clock is
// refused (it would block every newer bundle until then). A catalog.url that is not a `…/releases/latest/download`
// URL (a mirror) is read as is: there a publish between two reads can still mix two bundles, so a mirror check
// that sees one (a checksum or signature that does not match) starts over once. The whole check has one
// deadline (CHECK_DEADLINE_MS) below the CLI's 300 s wait for response headers.
// Never touches Docker: installed apps see a new revision as an ordinary update.

export const CATALOG_FIRST_CHECK_MS = 60_000;
export const CATALOG_CHECK_INTERVAL_MS = 3600_000; // decision 164: hourly (was six hours)
const META_TIMEOUT_MS = 30_000;
const ZIP_TIMEOUT_MS = 5 * 60_000;
export const CHECK_DEADLINE_MS = 240_000;
const MAX_FUTURE_S = 24 * 3600;

export interface CatalogUpdateDeps {
  seedDir: string;
  stateDir: string;
  // release-asset base URL (…/releases/latest/download); null = updates off, never fetches
  url: string | null;
  fetcher: Fetcher;
  clock: Clock;
  log: Logger;
  // milliseconds for the check deadline (never the wall clock, which an operator may change); tests fake it
  monotonicMs?: () => number;
  // the keys a catalog.json.sig must verify with (default: the pinned release keys); tests pass throwaway ones
  keys?: readonly ReleaseKey[];
}

interface ActiveCatalog {
  dir: string;
  serial: number;
  origin: CatalogStatusDto['origin'];
}

// A file over the size catalog.json gives it, or (from the fetcher) a response cut off at the limit.
class TooLarge extends Error {
  constructor(readonly file: string, maxBytes: number) {
    super(`${file} is larger than ${maxBytes} bytes`);
  }
}

// A catalog.json.sig that does not vouch for the catalog.json beside it.
class SignatureRefused extends Error {
  constructor(message: string, readonly reason: 'missing' | 'malformed' | 'untrusted') {
    super(message);
  }
}

// What a publish between two reads of a mirror looks like: one bundle's catalog.json with the other's archive
// or signature.
function mixedBundle(e: unknown): boolean {
  if (e instanceof TooLarge) return e.file === BUNDLE_FILES.zip;
  if (e instanceof SignatureRefused) return e.reason === 'untrusted';
  return HarborError.is(e, 'INVALID_PACKAGE') && e.reason === 'checksum-mismatch';
}

function readMetaIn(dir: string): CatalogBundleMeta | null {
  const file = path.join(dir, BUNDLE_FILES.meta);
  try {
    if (!existsSync(file)) return null;
    return parseBundleMeta(readFileSync(file));
  } catch {
    return null;
  }
}

export class CatalogUpdateService {
  private readonly seedSerial: number;
  private checkedAt: string | null = null;
  private error: string | null = null;
  private inflight: Promise<CatalogStatusDto> | null = null;
  private firstTimer: NodeJS.Timeout | null = null;
  private timer: NodeJS.Timeout | null = null;
  // the last downloaded folder checked for integrity (activeDir() runs on every catalog read)
  private checked: { key: string; ok: boolean } | null = null;
  constructor(private readonly deps: CatalogUpdateDeps) {
    // The seed only changes with a Harbor upgrade, which restarts the daemon: read it once.
    const seed = readMetaIn(deps.seedDir);
    if (!seed && existsSync(path.join(deps.seedDir, BUNDLE_FILES.meta))) deps.log.warn(`the bundled app catalog's ${BUNDLE_FILES.meta} is unreadable; treating it as the oldest catalog`);
    this.seedSerial = seed?.serial ?? 0;
  }

  private get root(): string {
    return path.join(this.deps.stateDir, 'catalog');
  }
  private get pointerFile(): string {
    return path.join(this.root, 'current.json');
  }

  // The downloaded serial current.json names, when it parses and its folder still has an index.
  private pointer(): number | null {
    try {
      const v = JSON.parse(readFileSync(this.pointerFile, 'utf8')) as { serial?: unknown };
      const serial = v?.serial;
      if (typeof serial !== 'number' || !Number.isSafeInteger(serial) || serial < 1) return null;
      return existsSync(path.join(this.root, String(serial), 'index.json')) ? serial : null;
    } catch {
      return null;
    }
  }

  // True while <serial>/catalog.json verifies with the catalog.json.sig stored beside it, parses and names that
  // serial (the folder the pointer chose). The signature check also retires a folder that Harbor 0.31 or older
  // downloaded unsigned (decision 168). Cached by serial + size/mtime of both files; a folder that fails is
  // warned about once.
  private intact(serial: number): boolean {
    const dir = path.join(this.root, String(serial));
    const metaFile = path.join(dir, BUNDLE_FILES.meta);
    const sigFile = path.join(dir, BUNDLE_SIG_FILE);
    const m = statSync(metaFile, { throwIfNoEntry: false });
    const g = statSync(sigFile, { throwIfNoEntry: false });
    const key = `${serial}:${m ? `${m.size}:${m.mtimeMs}` : '-'}:${g ? `${g.size}:${g.mtimeMs}` : '-'}`;
    if (this.checked?.key === key) return this.checked.ok;
    let reason: string | null = null;
    let damaged = true;
    try {
      if (!m) throw new Error(`it has no ${BUNDLE_FILES.meta}`);
      const bytes = readFileSync(metaFile);
      const keys = this.deps.keys ?? RELEASE_KEYS;
      const verdict = checkSignature(bytes, g ? readFileSync(sigFile) : null, keys);
      if (!verdict.ok) {
        damaged = verdict.reason !== 'missing';
        reason = signatureProblem(`its ${BUNDLE_FILES.meta}`, BUNDLE_SIG_FILE, verdict.reason, keys);
      } else {
        const meta = parseBundleMeta(bytes);
        if (meta.serial !== serial) reason = `its ${BUNDLE_FILES.meta} names serial ${meta.serial}`;
      }
    } catch (e) {
      reason = e instanceof Error ? e.message : String(e);
    }
    this.checked = { key, ok: reason === null };
    if (reason !== null) this.deps.log.warn(`the downloaded app catalog ${serial} is ${damaged ? 'damaged' : 'not signed'} (${reason}); using the catalog bundled with Harbor`);
    return reason === null;
  }

  private active(): ActiveCatalog {
    const p = this.pointer();
    if (p !== null && p > this.seedSerial && this.intact(p)) return { dir: path.join(this.root, String(p)), serial: p, origin: 'downloaded' };
    return { dir: this.deps.seedDir, serial: this.seedSerial, origin: 'bundled' };
  }

  // Called on every catalog read (PackageStore): current.json, two stats, and a parse of catalog.json only
  // when the folder or that file changed.
  activeDir(): string {
    return this.active().dir;
  }

  status(): CatalogStatusDto {
    const a = this.active();
    const meta = readMetaIn(a.dir);
    let packages: number;
    try {
      packages = Object.keys(readCatalogIndex(a.dir).packages).length;
    } catch {
      packages = 0;
    }
    return { source: this.deps.url, serial: a.serial, commit: meta?.commit ?? null, createdAt: meta?.createdAt ?? null, origin: a.origin, packages, checkedAt: this.checkedAt, error: this.error };
  }

  // Single-flight: a click during the timer's check joins it. Never throws; the outcome is in status().
  refresh(): Promise<CatalogStatusDto> {
    if (!this.deps.url) return Promise.resolve(this.status());
    if (!this.inflight) {
      this.inflight = this.check(this.deps.url).finally(() => {
        this.inflight = null;
      });
    }
    return this.inflight;
  }

  private monotonic(): number {
    return this.deps.monotonicMs ? this.deps.monotonicMs() : performance.now();
  }

  // One step of a check: its own timeout, cut to what is left of the check's deadline. `missingOk`: a 404 is null.
  private async get(url: string, name: string, maxBytes: number, stepTimeoutMs: number, deadline: number, opts: { missingOk?: boolean; redirect?: 'manual' } = {}): Promise<{ body: Buffer; status: number; location: string | null } | null> {
    const left = Math.floor(deadline - this.monotonic());
    if (left <= 0) throw new Error(`the app catalog check took longer than ${CHECK_DEADLINE_MS / 1000} s (stopped before ${name}); Harbor tries again at the next check`);
    let r;
    try {
      r = await this.deps.fetcher.fetch(url, { maxBytes, timeoutMs: Math.min(stepTimeoutMs, left), headers: { accept: 'application/octet-stream' }, ...(opts.redirect ? { redirect: opts.redirect } : {}) });
    } catch (e) {
      if (e instanceof ResponseTooLarge) throw new TooLarge(name, maxBytes);
      throw new Error(`could not download ${name} from the catalog server (${e instanceof Error ? e.message : String(e)})`, { cause: e });
    }
    if (r.status === 404 && opts.missingOk) return null;
    const redirected = opts.redirect === 'manual' && r.status >= 300 && r.status <= 399;
    if (r.status !== 200 && !redirected) throw new Error(`the catalog server answered HTTP ${r.status} for ${name}`);
    if (r.body.length > maxBytes) throw new TooLarge(name, maxBytes);
    return { body: r.body, status: r.status, location: r.location ?? null };
  }

  private async file(base: string, name: string, maxBytes: number, stepTimeoutMs: number, deadline: number): Promise<Buffer> {
    return (await this.get(`${base}/${name}`, name, maxBytes, stepTimeoutMs, deadline))!.body;
  }

  // Where this check reads its files from: `…/releases/download/c<serial>` for the newest release (one lookup of
  // `…/releases/latest`), or the configured URL itself when it is not a GitHub-style latest URL (a mirror).
  private async resolve(url: string, deadline: number): Promise<{ base: string; tag: number | null }> {
    let releases: string;
    try {
      releases = catalogReleasesBase(url);
    } catch {
      return { base: url, tag: null };
    }
    const r = (await this.get(`${releases}/latest`, 'the newest catalog release', MAX_BUNDLE_META_BYTES, META_TIMEOUT_MS, deadline, { redirect: 'manual' }))!;
    if (r.status === 200) throw new Error('the catalog server answered releases/latest without naming a release (HTTP 200, expected a redirect to its tag)');
    const tag = catalogTagFromLocation(r.location, releases);
    return { base: catalogDownloadBase(releases, tag), tag };
  }

  private async check(url: string): Promise<CatalogStatusDto> {
    const deadline = this.monotonic() + CHECK_DEADLINE_MS;
    try {
      const where = await this.resolve(url, deadline);
      try {
        await this.download(where, deadline);
      } catch (e) {
        // a tag pins every file, so only a mirror can read two bundles in one check
        if (where.tag !== null || !mixedBundle(e)) throw e;
        this.deps.log.info(`app catalog check read two different bundles from the mirror (${(e as Error).message}); checking again`);
        await this.download(where, deadline);
      }
      this.error = null;
    } catch (e) {
      this.error = e instanceof Error ? e.message : String(e);
      this.deps.log.warn(`app catalog check failed: ${this.error}`);
    }
    this.checkedAt = rfc3339(this.deps.clock.now());
    return this.status();
  }

  private async download({ base, tag }: { base: string; tag: number | null }, deadline: number): Promise<void> {
    const before = this.active();
    if (tag !== null && tag <= before.serial) {
      this.deps.log.info('app catalog is up to date', { serial: before.serial, offered: tag });
      return;
    }
    const metaBytes = await this.file(base, BUNDLE_FILES.meta, MAX_BUNDLE_META_BYTES, META_TIMEOUT_MS, deadline);
    const sig = (await this.get(`${base}/${BUNDLE_SIG_FILE}`, BUNDLE_SIG_FILE, MAX_SIGNATURE_BYTES, META_TIMEOUT_MS, deadline, { missingOk: true }))?.body ?? null;
    // decision 168: nothing in catalog.json is read before a pinned key vouches for its exact bytes
    const keys = this.deps.keys ?? RELEASE_KEYS;
    const verdict = checkSignature(metaBytes, sig, keys);
    if (!verdict.ok) throw new SignatureRefused(`refusing the app catalog${tag !== null ? ` c${tag}` : ''}: ${signatureProblem(`its ${BUNDLE_FILES.meta}`, BUNDLE_SIG_FILE, verdict.reason, keys)}; Harbor keeps the catalog it has`, verdict.reason);
    const meta = parseBundleMeta(metaBytes);
    if (tag !== null && meta.serial !== tag) throw new Error(`the catalog release c${tag} carries a ${BUNDLE_FILES.meta} with serial ${meta.serial}; Harbor keeps the catalog it has`);
    const now = this.deps.clock.now();
    if (meta.serial > Math.floor(now.getTime() / 1000) + MAX_FUTURE_S) {
      throw new Error(`the app catalog is dated in the future (${rfc3339(new Date(meta.serial * 1000))}, this machine says ${rfc3339(now)}); Harbor keeps the catalog it has`);
    }
    if (meta.serial <= before.serial) {
      this.deps.log.info('app catalog is up to date', { serial: before.serial, offered: meta.serial });
      return;
    }
    let partial: string | null = null;
    try {
      const zip = await this.file(base, BUNDLE_FILES.zip, meta.zip.bytes, ZIP_TIMEOUT_MS, deadline);
      const { files } = openBundle({ meta: metaBytes, zip });

      // Stage next to the live folders, validate the way the store reads it, then swap in two renames.
      mkdirSync(this.root, { recursive: true, mode: 0o755 });
      partial = path.join(this.root, `.partial-${meta.serial}`);
      rmSync(partial, { recursive: true, force: true });
      mkdirSync(partial, { mode: 0o755 });
      for (const [name, bytes] of files) {
        const file = path.resolve(partial, name);
        if (!file.startsWith(partial + path.sep)) throw new Error(`the app catalog archive has an unsafe path ${JSON.stringify(name)}`);
        mkdirSync(path.dirname(file), { recursive: true, mode: 0o755 });
        writeFileSync(file, bytes, { mode: 0o644 });
      }
      writeFileSync(path.join(partial, BUNDLE_FILES.meta), metaBytes, { mode: 0o644 });
      // kept so every later read can tell this folder was signed (intact())
      writeFileSync(path.join(partial, BUNDLE_SIG_FILE), sig!, { mode: 0o644 });
      const index = readCatalogIndex(partial);
      for (const [id, entry] of Object.entries(index.packages)) {
        const st = statSync(path.join(partial, entry.dir), { throwIfNoEntry: false });
        if (!st?.isDirectory()) throw new Error(`the app catalog lists ${id} but has no ${entry.dir}/ folder`);
      }
      const target = path.join(this.root, String(meta.serial));
      rmSync(target, { recursive: true, force: true });
      renameSync(partial, target);
      partial = null;
      const tmp = `${this.pointerFile}.tmp`;
      writeFileSync(tmp, JSON.stringify({ serial: meta.serial }) + '\n', { mode: 0o644 });
      renameSync(tmp, this.pointerFile);
      // Keep the new catalog and the one it replaced (a read that started before the swap may still be in it).
      this.prune(new Set([meta.serial, ...(before.origin === 'downloaded' ? [before.serial] : [])]));
      this.deps.log.info('app catalog updated', { serial: meta.serial, commit: meta.commit, packages: Object.keys(index.packages).length, from: before.serial });
    } catch (e) {
      if (partial) rmSync(partial, { recursive: true, force: true });
      throw e;
    }
  }

  private prune(keep: Set<number>): void {
    let names: string[];
    try {
      names = readdirSync(this.root);
    } catch {
      return;
    }
    for (const n of names) {
      const stale = (/^\d+$/.test(n) && !keep.has(Number(n))) || n.startsWith('.partial-');
      if (!stale) continue;
      try {
        rmSync(path.join(this.root, n), { recursive: true, force: true });
      } catch (e) {
        this.deps.log.warn(`could not remove the old app catalog ${n}: ${(e as Error).message}`);
      }
    }
  }

  // First check a minute after start (the daemon settles first), then every hour. Off: no timer.
  start(firstDelayMs = CATALOG_FIRST_CHECK_MS, intervalMs = CATALOG_CHECK_INTERVAL_MS): void {
    this.stop();
    if (!this.deps.url) return;
    const tick = () => void this.refresh().catch(() => undefined);
    this.firstTimer = setTimeout(() => {
      this.firstTimer = null;
      tick();
      this.timer = setInterval(tick, intervalMs);
      this.timer.unref?.();
    }, firstDelayMs);
    this.firstTimer.unref?.();
  }
  stop(): void {
    if (this.firstTimer) clearTimeout(this.firstTimer);
    if (this.timer) clearInterval(this.timer);
    this.firstTimer = null;
    this.timer = null;
  }
}
