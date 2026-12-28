// REL-16: a file that only takes up room. When the disk is full and Harbor cannot even store a login, it deletes this
// file, so the person can log in and clean up. It is written again once there is plenty of room.
import { randomBytes } from 'node:crypto';
import { existsSync, rmSync } from 'node:fs';
import { open, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { freeBytes } from './no-space.js';

export const RESERVE_FILE = 'disk-reserve';
const MIB = 1024 * 1024;
const RESERVE_BYTES = 32 * MIB;
const REFILL_FREE_BYTES = 1024 * MIB; // only with this much free: never the file that fills the disk
const FULL_BYTES = 4 * MIB; // Harbor cannot count on starting with less
const PLENTY_BYTES = 64 * MIB;

export interface DiskReserveOptions {
  bytes?: number;
  refillFreeBytes?: number;
  free?: (dir: string) => number | null;
}

export class DiskReserve {
  readonly file: string;
  private readonly free: (dir: string) => number | null;

  constructor(
    private readonly stateDir: string,
    private readonly opts: DiskReserveOptions = {},
  ) {
    this.file = path.join(stateDir, RESERVE_FILE);
    this.free = opts.free ?? freeBytes;
  }

  /** Give the room back. True when that helped: not when this disk has room (another drive is the full one). */
  release(): boolean {
    const free = this.free(this.stateDir);
    if (!existsSync(this.file) || (free !== null && free > PLENTY_BYTES)) return false;
    try {
      rmSync(this.file);
      return true;
    } catch {
      return false;
    }
  }

  /** Before the database is opened: on a full disk even that can fail (SQLite needs its side files). */
  releaseIfFull(): boolean {
    const free = this.free(this.stateDir);
    return free !== null && free < FULL_BYTES && this.release();
  }

  /** Write the reserve when it is missing and there is plenty of room. Real bytes: a sparse file would hold no room. */
  async refill(): Promise<boolean> {
    if (existsSync(this.file)) return false;
    const free = this.free(this.stateDir);
    if (free === null || free < (this.opts.refillFreeBytes ?? REFILL_FREE_BYTES)) return false;
    const tmp = `${this.file}.partial`;
    await rm(tmp, { force: true });
    try {
      const fh = await open(tmp, 'wx', 0o600);
      try {
        const chunk = randomBytes(MIB); // random: a compressing file system would shrink zeros to nothing
        for (let left = this.opts.bytes ?? RESERVE_BYTES; left > 0; left -= chunk.length) await fh.writeFile(left < chunk.length ? chunk.subarray(0, left) : chunk);
      } finally {
        await fh.close();
      }
      await rename(tmp, this.file);
      return true;
    } catch (e) {
      await rm(tmp, { force: true });
      throw e;
    }
  }
}
