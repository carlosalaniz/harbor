// Drive formatting for app installs: turn a removable drive into an ext4 home
// for encrypted apps. Root-only (run by harbor-device-mount@<name>:format via
// the same polkit-allowed template unit as mount/unmount), removable-only,
// and refused while any app (bind folder OR app home) lives on the drive.
// Progress goes to <stateDir>/devices/<name>/format-status.json so the console
// can poll it like mount status.
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { HarborError } from '../errors.js';
import { PRODUCT } from '../naming.js';
import { loadConfig } from '../config.js';
import { DEVICE_HOST, mountArgsFor, type DeviceHost } from './device-mount-apply.js';
import { writeStatusFile } from './safe-write.js';

export type DeviceFormatState = 'requested' | 'formatting' | 'formatted' | 'failed';
export interface DeviceFormatStatus {
  device: string;
  state: DeviceFormatState;
  message: string;
  fsType: string | null;
  mountpoint: string | null;
  at: string;
}

export function deviceFormatStatusFile(stateDir: string, name: string): string {
  return path.join(stateDir, 'devices', name, 'format-status.json');
}

function writeStatus(stateDir: string, name: string, state: DeviceFormatState, message: string, fsType: string | null, mountpoint: string | null): void {
  const file = deviceFormatStatusFile(stateDir, name);
  try {
    // decision 169: devices/ is harbor-owned; no symlink is followed on the way to the file
    writeStatusFile(stateDir, file, JSON.stringify({ device: name, state, message, fsType, mountpoint, at: new Date().toISOString() }), { mode: 0o600 });
  } catch {
    /* status is best effort */
  }
}

export function readDeviceFormatStatus(stateDir: string, name: string): DeviceFormatStatus | null {
  try {
    const file = deviceFormatStatusFile(stateDir, name);
    if (!existsSync(file)) return null;
    return JSON.parse(readFileSync(file, 'utf8')) as DeviceFormatStatus;
  } catch {
    return null;
  }
}

function validDeviceName(name: string): boolean {
  return /^[a-z]+[0-9]+$/.test(name) && name.length <= 16;
}

// Format one removable partition as ext4 (the only filesystem Harbor trusts
// for app homes) and mount it at /mnt/<label>. Wipes the partition signature
// first so a stale vfat superblock can never shadow the new filesystem.
// The caller (DeviceMountService.format) already refused while apps use the
// drive; this re-checks the allowlist itself because it runs as root.
export async function applyDeviceFormat(device: string, log: (m: string) => void): Promise<void> {
  if (!validDeviceName(device)) throw new HarborError('INVALID_REQUEST', `not a device name: ${device}`);
  if (typeof process.getuid === 'function' && process.getuid() !== 0) throw new HarborError('INVALID_REQUEST', 'device-format must run as root (it is started by harbor-device-mount@.service)');
  await runDeviceFormat(device, loadConfig(`${PRODUCT.paths.etc}/harbor.json`).stateDir, log);
}

// Everything after the root check, against `h` (exported for the unit tests).
export async function runDeviceFormat(device: string, stateDir: string, log: (m: string) => void, h: DeviceHost = DEVICE_HOST): Promise<void> {
  const found = h.listDevices().find((d) => d.name === device);
  if (!found) throw new HarborError('NOT_FOUND', `device ${device} not found`, { nextAction: 'Re-insert the drive and retry.' });
  if (!found.removable) throw new HarborError('INVALID_REQUEST', `device ${device} is not removable media`, { nextAction: 'Harbor only formats removable drives; system disks are never touched.' });
  writeStatus(stateDir, device, 'formatting', `formatting ${found.device} as ext4 (all data on it is being erased)`, null, found.mountpoint ?? null);
  log(`formatting ${found.device} as ext4`);
  try {
    // Unmount first when mounted (a mounted vfat cannot be formatted). The
    // kernel can hold the partition lock for a beat after an unmount (the
    // exit-18 "Resource temporarily unavailable" class of failure): wait and
    // retry the wipe once instead of surfacing a raw exit code.
    if (found.mounted && found.mountpoint) {
      await h.execOk('/usr/bin/umount', [found.mountpoint], { timeoutMs: 60_000 });
      await h.sleep(3000);
    }
    // The partition table nests a "dos" signature inside the partition itself
    // (a leftover of the factory vfat/NTFS layout): plain `wipefs -a` refuses
    // to touch it ("ignoring nested dos partition table, use --force") and
    // mkfs would then inherit a stale shadow. Force the wipe — the drive is
    // being erased anyway, and only removable media ever reaches this step.
    // One self-retry on transient lock contention (see device-mount-apply's
    // isDriveBusyError): the first wipe can race the unmount above.
    let wiped = false;
    let lastWipeErr: unknown = null;
    for (let attempt = 0; attempt < 2 && !wiped; attempt++) {
      try {
        await h.execOk('/usr/sbin/wipefs', ['--force', '-a', found.device], { timeoutMs: 60_000 });
        wiped = true;
      } catch (e) {
        lastWipeErr = e;
        const msg = e instanceof Error ? e.message : String(e);
        const { isDriveBusyError } = await import('./device-mount-apply.js');
        if (attempt === 0 && isDriveBusyError(msg)) {
          log(`drive busy on first wipe attempt, waiting 5s and retrying once`);
          await h.sleep(5000);
          continue;
        }
        throw e;
      }
    }
    if (!wiped) throw lastWipeErr;
    // -O encrypt: enable native directory encryption at format time so every
    // app home's volumes dir can be sealed per-app with fscrypt (stage 4).
    // Without the feature flag the filesystem can never hold encrypted dirs
    // (tune2fs later is possible but riskier on a live mount).
    await h.execOk('/usr/sbin/mkfs.ext4', ['-F', '-O', 'encrypt', '-L', (found.label ?? device).slice(0, 16), found.device], { timeoutMs: 300_000 });
    // Re-read the device so the mountpoint suggestion uses the fresh label.
    const fresh = h.listDevices().find((d) => d.name === device);
    const { suggestedMountpoint } = await import('../system/host-storage.js');
    const mp = suggestedMountpoint({ name: device, label: fresh?.label ?? found.label ?? device });
    const holder = h.mountedAt(mp);
    if (holder) throw new HarborError('INVALID_REQUEST', `formatted ${found.device}, but ${mp} already holds ${holder}; not mounting on top of it`, { nextAction: 'Eject the other drive, then mount this one from Storage.' });
    mkdirSync(h.root + mp, { recursive: true, mode: 0o755 });
    await h.execOk('/usr/bin/mount', mountArgsFor(found.device, mp, null), { timeoutMs: 60_000 });
    const uid = Number((await h.exec('/usr/bin/id', ['-u', PRODUCT.serviceUser])).stdout.trim());
    const gid = Number((await h.exec('/usr/bin/id', ['-g', PRODUCT.serviceUser])).stdout.trim());
    await h.execOk('/usr/bin/chown', [`${uid}:${gid}`, mp], { timeoutMs: 30_000 });
    // fscrypt metadata dirs at the filesystem root (<mount>/.fscrypt): without
    // them no directory on this drive can be sealed. Best-effort here (the
    // install path re-runs setup anyway); a missing fscrypt binary never
    // fails the format itself.
    try {
      await h.execOk('/usr/bin/fscrypt', ['setup', mp, '--quiet', '--all-users'], { timeoutMs: 60_000 });
    } catch (e) {
      log(`fscrypt setup on ${mp} did not run (${e instanceof Error ? e.message : String(e)}); installs will set it up`);
    }
    writeStatus(stateDir, device, 'formatted', `formatted as ext4 with encryption and mounted at ${mp}`, 'ext4', mp);
    log(`formatted as ext4 with encryption and mounted at ${mp}`);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    writeStatus(stateDir, device, 'failed', msg, null, found.mountpoint ?? null);
    throw e;
  }
}
