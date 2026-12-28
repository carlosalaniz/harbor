import path from 'node:path';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { HarborError } from '../../errors.js';

// ---- restore helpers (decision 153): the state slice comes back as files in memory, never via disk

export function restoredFiles(files: { path: string; base64: string }[]): Map<string, Buffer> {
  return new Map(files.map((f) => [f.path, Buffer.from(f.base64, 'base64')]));
}

export function restoredKey(meta: Map<string, Buffer>): Buffer {
  const hex = meta.get('app-key')?.toString('utf8').trim() ?? '';
  if (!/^[0-9a-f]{64}$/i.test(hex)) throw new HarborError('DATA_MISSING', 'the restore point carries no app key');
  return Buffer.from(hex, 'hex');
}

export function restoredManifest(meta: Map<string, Buffer>): Buffer {
  const bytes = meta.get('home-manifest.json');
  if (!bytes) throw new HarborError('DATA_MISSING', 'the restore point carries no app home manifest');
  return bytes;
}

export function writeRestoredTree(dir: string, meta: Map<string, Buffer>, prefix: string): void {
  for (const [p, bytes] of meta) {
    if (!p.startsWith(prefix)) continue;
    const rel = p.slice(prefix.length);
    if (!rel || rel.split('/').some((s) => s === '..' || s === '.' || s === '')) continue;
    const file = path.join(dir, rel);
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(file, bytes, { mode: 0o600 });
  }
}

function restoreTree(dir: string, files: Map<string, Buffer>): void {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const [rel, bytes] of files) {
    mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true, mode: 0o700 });
    writeFileSync(path.join(dir, rel), bytes, { mode: 0o600 });
  }
}

export function replaceTree(dir: string, meta: Map<string, Buffer>, prefix: string, required: boolean): void {
  const files = new Map<string, Buffer>();
  for (const [p, bytes] of meta) if (p.startsWith(prefix)) files.set(p.slice(prefix.length), bytes);
  if (!files.size && required) throw new HarborError('DATA_MISSING', `the restore point carries no ${prefix.replace(/\/$/, '')}`);
  for (const rel of files.keys()) if (rel.split('/').some((s) => s === '..' || s === '.' || s === '')) throw new HarborError('INVALID_REQUEST', `unsafe path ${rel} in the restore point`);
  restoreTree(dir, files);
}
