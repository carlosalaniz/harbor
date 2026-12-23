// IDrive's own Linux client, installed at first start (the image does not carry it: its licence is IDrive's).
// The download is checked against the hash this app was tested with; a different file is refused, never run.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, rmSync, writeFileSync, chmodSync } from 'node:fs';
import { spawn } from 'node:child_process';
import path from 'node:path';

export const CLIENT = {
  version: '3.12.0',
  url: 'https://www.idrivedownloads.com/downloads/linux/download-for-linux/linux-bin/idriveforlinux.bin',
  sha256: 'a2510e754aa580ef05f861980150c5bccc09ee363a60bb0020783953a59ea31a',
};
export const INSTALL_DIR = '/opt/IDriveForLinux';
export const BIN_DIR = `${INSTALL_DIR}/bin`;

export function installed() {
  return existsSync(path.join(BIN_DIR, 'idrive'));
}

export function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function run(cmd, args, opts) {
  return new Promise((resolve) => {
    const c = spawn(cmd, args, { ...opts, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    c.stdout.on('data', (b) => (out += b));
    c.stderr.on('data', (b) => (out += b));
    c.on('exit', (code) => resolve({ code: code ?? -1, out }));
    c.on('error', (e) => resolve({ code: -1, out: e.message }));
  });
}

// Installs once; afterwards the client and its sign-in live on the app's `client` volume.
export async function ensureClient({ fetchImpl = fetch, tmp = '/tmp/idrive-install', expect = CLIENT.sha256, log = () => {} } = {}) {
  if (installed()) return { ok: true, fresh: false };
  log(`downloading IDrive for Linux ${CLIENT.version}`);
  const res = await fetchImpl(CLIENT.url, { redirect: 'follow' });
  if (!res.ok) return { ok: false, message: `IDrive's download answered HTTP ${res.status}`, next: 'Try again later; the app retries on its own.' };
  const buf = Buffer.from(await res.arrayBuffer());
  const got = sha256(buf);
  if (got !== expect) return { ok: false, message: `IDrive's download changed (sha256 ${got.slice(0, 12)}…, expected ${expect.slice(0, 12)}…), so it was not installed`, next: 'IDrive released a new client. Update this app when its next version is out.' };
  rmSync(tmp, { recursive: true, force: true });
  mkdirSync(tmp, { recursive: true });
  const file = path.join(tmp, 'idriveforlinux.bin');
  writeFileSync(file, buf);
  chmodSync(file, 0o755);
  // `silent` is the installer's own non-interactive mode: it skips the terms prompt. Installing this app
  // accepted IDrive's terms (the app's README and sign-in page say so).
  const r = await run(file, ['--install', 'silent'], { cwd: tmp });
  rmSync(tmp, { recursive: true, force: true });
  if (!installed()) return { ok: false, message: `IDrive's installer did not finish (exit ${r.code})`, next: 'Restart the app; it tries again.', detail: r.out.slice(-2000) };
  log('IDrive for Linux installed');
  return { ok: true, fresh: true };
}
