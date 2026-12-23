// The app's small state file (last write from Harbor, a short activity list); uploads are in box/manifest.jsonl. No secrets: IDrive's client keeps
// its sign-in. Schedules, retention and restores are Harbor's; the bridge has no settings of its own.
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';

export class Store {
  constructor(file) {
    this.file = file;
    this.data = { activity: [], lastWriteAt: null };
    if (existsSync(file)) {
      try {
        const d = JSON.parse(readFileSync(file, 'utf8'));
        delete d.settings;
        delete d.backupSetAt;
        delete d.lastUploadAt;
        delete d.lastCopy;
        this.data = { ...this.data, ...d };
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
