// The app's own small state file (settings, activity, last upload). No secrets: IDrive's client keeps its sign-in.
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';

export const DEFAULTS = { every: 'hour', speed: 100, cleanup: true };
const EVERY = { hour: 3600_000, '6h': 6 * 3600_000, day: 24 * 3600_000 };

export function everyMs(every) {
  return EVERY[every] ?? EVERY.hour;
}

export function checkSettings(next) {
  const out = {};
  if ('every' in next) {
    if (!(next.every in EVERY)) throw new Error('every must be hour, 6h or day');
    out.every = next.every;
  }
  if ('speed' in next) {
    const n = Number(next.speed);
    if (![25, 50, 100].includes(n)) throw new Error('speed must be 25, 50 or 100');
    out.speed = n;
  }
  if ('cleanup' in next) out.cleanup = next.cleanup === true;
  return out;
}

export class Store {
  constructor(file) {
    this.file = file;
    this.data = { settings: { ...DEFAULTS }, activity: [], lastUploadAt: null, lastWriteAt: null, uploadedThrough: null };
    if (existsSync(file)) {
      try {
        const d = JSON.parse(readFileSync(file, 'utf8'));
        this.data = { ...this.data, ...d, settings: { ...DEFAULTS, ...(d.settings ?? {}) } };
      } catch {
        /* a broken file starts fresh; nothing in it is irreplaceable */
      }
    }
  }
  save() {
    writeFileSync(`${this.file}.tmp`, JSON.stringify(this.data, null, 2));
    renameSync(`${this.file}.tmp`, this.file);
  }
  note(text, tone = 'info') {
    this.data.activity.unshift({ at: new Date().toISOString(), text, tone });
    this.data.activity = this.data.activity.slice(0, 50);
    this.save();
  }
}
