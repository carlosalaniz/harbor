import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import type { FakeCryptoProvider } from '../storage/crypto-provider.js';
import type { FakeDocker, FakeDockerState } from './fake.js';

// `pnpm dev` only: the pretend Docker and the pretend encryption live in memory, while Harbor's own database is on
// disk. Without this file every restart left the installed apps pointing at containers that no longer existed.
export class FakeStateFile {
  private written = '';
  constructor(
    private readonly file: string,
    private readonly docker: FakeDocker,
    private readonly crypto: FakeCryptoProvider,
  ) {}

  /** Put back what the last run saved. A file that cannot be read is an empty start, as with a deleted one. */
  async load(): Promise<void> {
    if (!existsSync(this.file)) return;
    let s: { docker: FakeDockerState; sealed: string[]; open: string[] };
    try {
      s = JSON.parse(readFileSync(this.file, 'utf8')) as typeof s;
    } catch {
      return;
    }
    await this.docker.restore(s.docker);
    for (const h of s.sealed) this.crypto.sealed.add(h);
    for (const h of s.open) this.crypto.open.add(h); // the kernel keeps a home open while Harbor restarts
  }

  /** Write the file when something changed since the last call. */
  save(): void {
    const text = JSON.stringify({ docker: this.docker.snapshot(), sealed: [...this.crypto.sealed], open: [...this.crypto.open] });
    if (text === this.written) return;
    writeFileSync(`${this.file}.tmp`, text, { mode: 0o600 });
    renameSync(`${this.file}.tmp`, this.file);
    this.written = text;
  }
}
