import type { AddSourceResult, PackageSourceDto } from '../contracts/api.js';
import type { PackageSourceRow } from '../state/repo.js';
import { HarborError } from '../errors.js';
import { type MachineWrappedKey, unwrapSecretForMachine, wrapSecretForMachine } from '../storage/app-home.js';
import { zeroMachineKey } from '../auth/machine-key.js';
import { rfc3339 } from '../util.js';
import { repoFullNameOf } from '../github/client.js';
import { credentialLost, isCredentialLost, sourceRefused, validateGitSourceInput, validateGitToken, type GitAuth, type GitHead } from '../packages/git.js';
import type { Ctx } from './context.js';
import type { ApplicationService } from './service.js';

// Git package sources (decision 80): repositories whose harbor/ folder is an app's package. Their access tokens
// (decision 211) and GitHub accounts (decision 226), the check for a newer commit, and redeploy on commit.
export type SourcesHost = Pick<ApplicationService, 'refuseUntrusted' | 'currentRevisionsSafe' | 'runsUnattended' | 'updateFor' | 'autoTried' | 'setAutoTried' | 'updatesAfterBackup' | 'homeUnreachable' | 'createPlan' | 'submit'>;

const ACCOUNT_REFUSED_PREFIX = 'GitHub refused the sign-in of ';

export class PackageSources {
  constructor(
    private readonly ctx: Ctx,
    private readonly service: SourcesHost,
  ) {}

  private sourceDto(s: PackageSourceRow): PackageSourceDto {
    return {
      id: s.id,
      kind: s.kind,
      url: s.url,
      ref: s.ref,
      subpath: s.subpath,
      packageId: s.packageId,
      pinnedCommit: s.pinnedCommit,
      lastSeenCommit: s.lastSeenCommit,
      autoRedeploy: s.autoRedeploy,
      createdAt: s.createdAt,
      checkedAt: s.checkedAt,
      note: s.note,
      updateAvailable: Boolean(s.lastSeenCommit && s.pinnedCommit && s.lastSeenCommit !== s.pinnedCommit),
      hasToken: s.id in this.sourceTokens(),
      account: this.ctx.github?.accountOfSource(s.id) ?? null,
    };
  }

  // Decision 211: a private repository's access token, wrapped under the machine key (AES-256-GCM, like the backup
  // key) in the `sources.tokens` setting, keyed by source id. Only this process ever holds it in clear, for one git
  // command at a time; it is never in the source row, a DTO, a log line, an event or an error.
  private static readonly SOURCE_TOKENS = 'sources.tokens';
  private sourceTokens(): Record<string, MachineWrappedKey> {
    return this.ctx.repo.setting<Record<string, MachineWrappedKey>>(PackageSources.SOURCE_TOKENS) ?? {};
  }
  private sourceKeyLocked(): HarborError {
    return new HarborError('MACHINE_KEY_LOCKED', 'Harbor restarted since your last login, so it cannot reach this repository\'s access token', { nextAction: 'Type your password to unlock this machine\'s key (log in again, or run harbor account unlock); checks of private repositories resume on their own.' });
  }
  private storeSourceToken(id: string, token: string | null): void {
    const all = this.sourceTokens();
    if (token === null) {
      if (!(id in all)) return;
      delete all[id];
    } else {
      const mk = this.ctx.machineKey.take();
      if (!mk) throw this.sourceKeyLocked();
      try {
        all[id] = wrapSecretForMachine(Buffer.from(token, 'utf8'), mk);
      } finally {
        zeroMachineKey(mk);
      }
    }
    if (Object.keys(all).length) this.ctx.repo.setSetting(PackageSources.SOURCE_TOKENS, all);
    else this.ctx.repo.deleteSetting(PackageSources.SOURCE_TOKENS);
  }
  // The token for one git command (undefined = public source). Throws MACHINE_KEY_LOCKED before a login.
  // Decision 226: a source read through a GitHub account takes that account's token.
  private sourceAuth(id: string): GitAuth | undefined {
    const accountId = this.ctx.github?.sourceLinks()[id];
    if (accountId) return { token: this.ctx.github!.token(accountId) };
    const wrapped = this.sourceTokens()[id];
    if (!wrapped) return undefined;
    const mk = this.ctx.machineKey.take();
    if (!mk) throw this.sourceKeyLocked();
    try {
      let b: Buffer;
      try {
        b = unwrapSecretForMachine(wrapped, mk);
      } catch {
        throw credentialLost('the access token of this repository', 'Type a token again: harbor sources token <app> --token-stdin, or App Store → Your own apps → ⋯ → Change the sign-in.');
      }
      try {
        return { token: b.toString('utf8') };
      } finally {
        b.fill(0);
      }
    } finally {
      zeroMachineKey(mk);
    }
  }
  // A refusal ("sign-in wanted" / "token refused") is recorded on the source and raised once in the bell; the next
  // successful contact clears both.
  private static isRefusalNote(note: string | null): boolean {
    return note === sourceRefused(true).message || note === sourceRefused(false).message || Boolean(note?.startsWith(ACCOUNT_REFUSED_PREFIX)) || isCredentialLost(note);
  }
  // decision 226: a refusal through a GitHub account names the account and the two ways to repair it
  private refusalFor(s: PackageSourceRow, e: HarborError): HarborError {
    const account = this.ctx.github?.accountOfSource(s.id);
    if (!account || e.code !== 'SOURCE_REFUSED' || isCredentialLost(e.message)) return e;
    return new HarborError('SOURCE_REFUSED', `${ACCOUNT_REFUSED_PREFIX}${account.login} for this repository`, { nextAction: `Sign in to ${account.login} again (App Store → Your own apps → Add an app → GitHub → Add account), or give the Harbor App Manager access to the repository on GitHub.` });
  }
  private recordSourceRefused(s: PackageSourceRow, e: HarborError): void {
    this.ctx.repo.updatePackageSource(s.id, { note: e.message, checkedAt: rfc3339(this.ctx.clock.now()) });
    // only on the way into the refused state: the bell re-creates a dismissed row, and channels would get it every poll
    if (PackageSources.isRefusalNote(s.note)) return;
    this.ctx.notifier.notify({ kind: 'source-refused', severity: 'warning', title: `Harbor cannot read the repository of ${s.packageId}`, body: `${e.message}. ${e.nextAction.replace('<app>', s.packageId)}`, dedupeKey: `source-refused:${s.id}` });
  }
  private clearSourceRefused(s: PackageSourceRow): void {
    if (PackageSources.isRefusalNote(s.note)) this.ctx.repo.updatePackageSource(s.id, { note: null });
    this.ctx.notifier.resolve(`source-refused:${s.id}`);
  }

  packageSources(): PackageSourceDto[] {
    return this.ctx.repo.packageSources().map((s) => this.sourceDto(s));
  }
  async addPackageSource(req: { url: string; ref?: string; subpath?: string | null; autoRedeploy?: boolean; token?: string; accountId?: string }, actor: string): Promise<AddSourceResult> {
    const url = req.url.trim().replace(/\.git$/, '');
    const ref = req.ref?.trim() || 'main';
    const subpath = req.subpath?.trim() || null;
    validateGitSourceInput(url, ref, subpath);
    const accountId = req.accountId ?? null;
    if (accountId && req.token) throw new HarborError('INVALID_REQUEST', 'give either a GitHub account or an access token, not both');
    if (accountId && !repoFullNameOf(url)) throw new HarborError('INVALID_REQUEST', 'a GitHub account reads github.com repositories only', { nextAction: 'Use https://github.com/<owner>/<name>, or add other hosts with an access token.' });
    if (accountId && !this.ctx.github) throw new HarborError('INVALID_STATE', 'GitHub sign-in is turned off on this Harbor');
    // decision 226: the account's token (also proves the account exists and the key is unlocked, before any fetch)
    const token = accountId ? this.ctx.github!.token(accountId) : req.token?.trim() || null;
    if (token && !accountId) {
      validateGitToken(token);
      // before any fetch: a locked key must not leave an imported package behind with no token to update it
      if (!this.ctx.machineKey.unlocked) throw this.sourceKeyLocked();
    }
    if (this.ctx.repo.packageSources().some((s) => s.url === url && s.ref === ref && (s.subpath ?? null) === subpath)) {
      throw new HarborError('NAME_CONFLICT', 'this repository, branch and path are already a source', { nextAction: 'Use "check now" on the existing source, or remove it first.' });
    }
    const tree = await this.ctx.git.fetch(url, ref, token ? { auth: { token } } : {});
    try {
      const r = await this.ctx.packages.importGitTree(tree, { url, ref, subpath, permit: (m) => this.service.refuseUntrusted(m, 'local', m.metadata.name, {}) });
      const source: Omit<PackageSourceRow, 'createdAt' | 'checkedAt'> = {
        id: this.ctx.ids.uuid(),
        kind: 'git',
        url,
        ref,
        subpath,
        pinnedCommit: tree.commit,
        lastSeenCommit: tree.commit,
        autoRedeploy: req.autoRedeploy ?? false,
        packageId: r.item.id,
        note: null,
      };
      this.ctx.repo.insertPackageSource(source);
      if (accountId) this.ctx.github!.linkSource(source.id, accountId);
      else if (token) this.storeSourceToken(source.id, token);
      this.ctx.log.info('git source added', { url, ref, commit: tree.commit, packageId: r.item.id, private: Boolean(token), github: accountId ? this.ctx.github!.accountOfSource(source.id)?.login : undefined, actor });
      const row = this.ctx.repo.packageSource(source.id)!;
      return { source: this.sourceDto(row), import: { item: r.item, pinned: r.pinned, notes: r.notes, replacedRevision: r.replacedRevision, updatable: [] } };
    } finally {
      tree.cleanup();
    }
  }
  removePackageSource(id: string): void {
    const s = this.ctx.repo.packageSource(id);
    if (!s) throw new HarborError('NOT_FOUND', `unknown source ${id}`);
    // The package (and installed apps) stay; only the link to the repository (and its token) goes.
    this.ctx.repo.deletePackageSource(id);
    this.storeSourceToken(id, null);
    this.ctx.github?.linkSource(id, null);
    this.ctx.notifier.resolve(`source-refused:${id}`);
  }
  setSourceAutoRedeploy(id: string, on: boolean): PackageSourceDto {
    const s = this.ctx.repo.packageSource(id);
    if (!s) throw new HarborError('NOT_FOUND', `unknown source ${id}`);
    this.ctx.repo.updatePackageSource(id, { autoRedeploy: on });
    return this.sourceDto(this.ctx.repo.packageSource(id)!);
  }
  // Decision 211: replace (a new token is tried against the branch first; a refused one is never stored) or remove the token.
  async setSourceToken(id: string, token: string | null, actor: string): Promise<PackageSourceDto> {
    const s = this.ctx.repo.packageSource(id);
    if (!s) throw new HarborError('NOT_FOUND', `unknown source ${id}`);
    if (token === null) {
      this.storeSourceToken(id, null);
      this.ctx.log.info('git source token removed', { url: s.url, packageId: s.packageId, actor });
      return this.sourceDto(this.ctx.repo.packageSource(id)!);
    }
    validateGitToken(token);
    if (!this.ctx.machineKey.unlocked) throw this.sourceKeyLocked();
    const head = await this.ctx.git.head(s.url, s.ref, { token });
    this.storeSourceToken(id, token);
    this.ctx.github?.linkSource(id, null);
    this.ctx.repo.updatePackageSource(id, { lastSeenCommit: head.commit, checkedAt: rfc3339(this.ctx.clock.now()) });
    this.clearSourceRefused(s);
    this.ctx.log.info('git source token replaced', { url: s.url, packageId: s.packageId, actor });
    return this.sourceDto(this.ctx.repo.packageSource(id)!);
  }
  // Decision 226: read a source through a GitHub account (null = stop; the source goes on without a token). The account
  // is tried against the branch first; a refused one is not linked. The source's own token (decision 211) goes.
  async setSourceAccount(id: string, accountId: string | null, actor: string): Promise<PackageSourceDto> {
    const s = this.ctx.repo.packageSource(id);
    if (!s) throw new HarborError('NOT_FOUND', `unknown source ${id}`);
    if (!this.ctx.github) throw new HarborError('INVALID_STATE', 'GitHub sign-in is turned off on this Harbor');
    if (accountId === null) {
      this.ctx.github.linkSource(id, null);
      this.ctx.log.info('git source github account removed', { url: s.url, packageId: s.packageId, actor });
      return this.sourceDto(this.ctx.repo.packageSource(id)!);
    }
    if (!repoFullNameOf(s.url)) throw new HarborError('INVALID_REQUEST', 'a GitHub account reads github.com repositories only');
    const head = await this.ctx.git.head(s.url, s.ref, { token: this.ctx.github.token(accountId) });
    this.ctx.github.linkSource(id, accountId);
    this.storeSourceToken(id, null);
    this.ctx.repo.updatePackageSource(id, { lastSeenCommit: head.commit, checkedAt: rfc3339(this.ctx.clock.now()) });
    this.clearSourceRefused(s);
    this.ctx.log.info('git source reads through a github account', { url: s.url, packageId: s.packageId, login: this.ctx.github.accountOfSource(id)?.login, actor });
    return this.sourceDto(this.ctx.repo.packageSource(id)!);
  }
  // Decision 222: follow another branch of the same repository, keeping the source's id, stored token and redeploy
  // switch (before this the only way was Forget + add again, which drops the token). The new branch is fetched with
  // the stored token and imported first; a refused branch, a missing harbor/ folder or another metadata.id leaves the
  // source exactly as it was. A different head commit becomes a new package revision like any check would.
  async setSourceRef(id: string, refIn: string, actor: string): Promise<PackageSourceDto> {
    const s = this.ctx.repo.packageSource(id);
    if (!s) throw new HarborError('NOT_FOUND', `unknown source ${id}`);
    const ref = refIn.trim();
    validateGitSourceInput(s.url, ref, s.subpath);
    if (ref === s.ref) return this.sourceDto(s);
    if (this.ctx.repo.packageSources().some((o) => o.id !== id && o.url === s.url && o.ref === ref && (o.subpath ?? null) === (s.subpath ?? null))) {
      throw new HarborError('NAME_CONFLICT', `branch ${ref} of this repository is already another source`, { nextAction: 'Stop following that one first, or keep this one on its branch.' });
    }
    const auth = this.sourceAuth(id);
    const head = await this.ctx.git.head(s.url, ref, auth);
    if (head.commit !== s.pinnedCommit) {
      const tree = await this.ctx.git.fetch(s.url, ref, { commit: head.commit, ...(auth ? { auth } : {}) });
      try {
        await this.ctx.packages.importGitTree(tree, { url: s.url, ref, subpath: s.subpath, expectedId: s.packageId, permit: (m) => this.service.refuseUntrusted(m, 'local', m.metadata.name, {}) });
      } finally {
        tree.cleanup();
      }
    }
    this.ctx.repo.updatePackageSource(id, { ref, pinnedCommit: head.commit, lastSeenCommit: head.commit, note: null, checkedAt: rfc3339(this.ctx.clock.now()) });
    this.clearSourceRefused(s);
    this.ctx.log.info('git source branch changed', { url: s.url, from: s.ref, to: ref, commit: head.commit, packageId: s.packageId, actor });
    if (head.commit !== s.pinnedCommit) {
      this.ctx.notifier.notify({ kind: 'source-commit', severity: 'info', title: `New commit for ${s.packageId}`, body: `${s.url.replace(/^https:\/\//, '')} now follows ${ref}, at ${head.commit.slice(0, 12)}. ${s.autoRedeploy ? 'Redeploy starts automatically.' : "Update the app from the app's page or Home."}`, dedupeKey: `source-commit:${s.id}:${head.commit}` });
    }
    return this.sourceDto(this.ctx.repo.packageSource(id)!);
  }
  // Fetch the branch head; import a newer commit as a new revision. Returns the refreshed source.
  // Import + notify only — the update plan flows through the normal update machinery afterwards.
  async checkPackageSource(id: string, actor: string): Promise<PackageSourceDto> {
    const s = this.ctx.repo.packageSource(id);
    if (!s) throw new HarborError('NOT_FOUND', `unknown source ${id}`);
    let auth: GitAuth | undefined;
    let head: GitHead;
    try {
      auth = this.sourceAuth(id);
      head = await this.ctx.git.head(s.url, s.ref, auth);
    } catch (e) {
      if (e instanceof HarborError && e.code === 'SOURCE_REFUSED') {
        const refused = this.refusalFor(s, e);
        this.recordSourceRefused(s, refused);
        throw refused;
      }
      throw e;
    }
    this.clearSourceRefused(s);
    this.ctx.repo.updatePackageSource(id, { lastSeenCommit: head.commit, checkedAt: rfc3339(this.ctx.clock.now()) });
    if (head.commit !== s.pinnedCommit) {
      const tree = await this.ctx.git.fetch(s.url, s.ref, { commit: head.commit, ...(auth ? { auth } : {}) });
      try {
        await this.ctx.packages.importGitTree(tree, { url: s.url, ref: s.ref, subpath: s.subpath, expectedId: s.packageId, permit: (m) => this.service.refuseUntrusted(m, 'local', m.metadata.name, {}) });
        this.ctx.repo.updatePackageSource(id, { pinnedCommit: head.commit, note: null });
        this.ctx.log.info('git source updated', { url: s.url, from: s.pinnedCommit, to: head.commit, actor });
        this.ctx.notifier.notify({ kind: 'source-commit', severity: 'info', title: `New commit for ${s.packageId}`, body: `${s.url.replace(/^https:\/\//, '')} ${s.ref} moved to ${head.commit.slice(0, 12)}. ${s.autoRedeploy ? 'Redeploy starts automatically.' : "Update the app from the app's page or Home."}`, dedupeKey: `source-commit:${s.id}:${head.commit}` });
      } catch (e) {
        // A broken commit must not wedge the source: record the failure and keep the old revision installed.
        const msg = e instanceof Error ? e.message : String(e);
        this.ctx.repo.updatePackageSource(id, { note: `commit ${head.commit.slice(0, 12)} was not imported: ${msg}` });
        this.ctx.notifier.notify({ kind: 'source-broken', severity: 'warning', title: `Commit ${head.commit.slice(0, 12)} of ${s.packageId} is not installable`, body: msg, dedupeKey: `source-broken:${s.id}:${head.commit}` });
      } finally {
        tree.cleanup();
      }
    }
    return this.sourceDto(this.ctx.repo.packageSource(id)!);
  }
  // Called by the observer on its own cadence: check every source; auto-redeploy rides runAutoUpdates
  // (an imported newer revision makes updateFor() fire; sources with autoRedeploy get the plan below).
  private sourceWaitingForKey = new Set<string>();
  async checkAllSources(): Promise<void> {
    for (const s of this.ctx.repo.packageSources()) {
      try {
        await this.checkPackageSource(s.id, 'git-source');
        this.sourceWaitingForKey.delete(s.id);
      } catch (e) {
        // decision 211: a private source waits for the first login after a restart (said once per boot, not every pass)
        if (e instanceof HarborError && e.code === 'MACHINE_KEY_LOCKED') {
          if (!this.sourceWaitingForKey.has(s.id)) this.ctx.log.info(`source check ${s.url}@${s.ref} waits for a login: its access token is wrapped under the machine key`);
          this.sourceWaitingForKey.add(s.id);
          continue;
        }
        this.ctx.log.warn(`source check ${s.url}@${s.ref} failed: ${(e as Error).message}`);
      }
    }
    // Redeploy-on-commit: submit updates for instances of auto-redeploy sources.
    const current = this.service.currentRevisionsSafe();
    for (const s of this.ctx.repo.packageSources()) {
      if (!s.autoRedeploy) continue;
      for (const i of this.ctx.repo.listInstances()) {
        if (i.packageId !== s.packageId || i.installState !== 'installed' || i.activeOperationId) continue;
        if (!this.service.runsUnattended(i)) continue;
        const upd = this.service.updateFor(i, current);
        if (!upd) continue;
        if (this.service.autoTried()[i.id] === upd.revision || this.service.updatesAfterBackup.waiting(i.id)) continue;
        // decision 190: a locked app's update is refused at plan time; wait for the unlock instead of marking it tried
        if (this.service.homeUnreachable(i)) continue;
        this.service.setAutoTried(i.id, upd.revision);
        try {
          const plan = await this.service.createPlan({ kind: 'update', instanceId: i.id }, 'git-source');
          this.service.submit(plan.id, this.ctx.ids.uuid(), 'git-source', { unattended: true });
          this.ctx.log.info('redeploy-on-commit submitted', { instanceId: i.id, to: upd.revision });
        } catch (e) {
          this.ctx.log.warn(`redeploy of ${i.name} could not start: ${(e as Error).message}`);
        }
      }
    }
  }
}
