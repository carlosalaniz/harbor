import { HarborError } from '../errors.js';
import { assertNever } from '../assert-never.js';
import type { GithubAccountDto, GithubAccountsDto, GithubCheckDto, GithubFoundAppDto, GithubRepoDto, GithubSignInDto } from '../contracts/api.js';
import type { Logger } from '../lifecycle/context.js';
import type { MachineKeyHolder } from '../auth/machine-holder.js';
import type { Repo } from '../state/repo.js';
import type { Clock, Ids } from '../util.js';
import { rfc3339 } from '../util.js';
import { zeroMachineKey } from '../auth/machine-key.js';
import { unwrapSecretForMachine, wrapSecretForMachine, type MachineWrappedKey } from '../storage/app-home.js';
import { parseRestrictedYaml } from '../packages/yaml.js';
import { validateManifestShape } from '../packages/manifest.js';
import { UNREACHABLE, harborFolders, installUrl, repoCloneUrl, signedOut, validateRepoFullName, type GithubApi } from './client.js';

// GitHub accounts (decision 226). Each account is one GitHub user signed in through the Harbor GitHub App's device
// flow; its user token is wrapped under the machine key (AES-256-GCM, like source tokens, decision 211) in the
// `github.accounts` setting. Git sources point at an account (`sources.accounts`: source id → account id) instead of
// holding a token of their own. Signing in to the same GitHub user again replaces its token (how a revoked sign-in is
// repaired) and keeps the id, so the sources that use it carry on.

interface StoredAccount {
  id: string;
  githubId: number;
  login: string;
  addedAt: string;
  token: MachineWrappedKey;
}
interface Flow {
  id: string;
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  expiresAt: number; // ms
  intervalSeconds: number;
  nextPollAt: number; // ms
  state: GithubSignInDto['state'];
  accountId: string | null;
  error: string | null;
  polling: Promise<void> | null;
}

export interface GithubSettings {
  clientId: string;
  appSlug: string;
}

const ACCOUNTS = 'github.accounts';
const SOURCE_ACCOUNTS = 'sources.accounts';
const MAX_FLOWS = 8;
const MAX_FOLDERS = 10;

export class GithubAccounts {
  private flows = new Map<string, Flow>();
  constructor(
    private readonly deps: { repo: Repo; clock: Clock; ids: Ids; log: Logger; machineKey: MachineKeyHolder; api: GithubApi; app: GithubSettings | null; packageSourceIds: () => { id: string; packageId: string }[] },
  ) {}

  // ---- storage
  private stored(): StoredAccount[] {
    return this.deps.repo.setting<StoredAccount[]>(ACCOUNTS) ?? [];
  }
  private save(list: StoredAccount[]): void {
    if (list.length) this.deps.repo.setSetting(ACCOUNTS, list);
    else this.deps.repo.deleteSetting(ACCOUNTS);
  }
  sourceLinks(): Record<string, string> {
    return this.deps.repo.setting<Record<string, string>>(SOURCE_ACCOUNTS) ?? {};
  }
  linkSource(sourceId: string, accountId: string | null): void {
    const all = this.sourceLinks();
    if (accountId === null) {
      if (!(sourceId in all)) return;
      delete all[sourceId];
    } else {
      this.account(accountId);
      all[sourceId] = accountId;
    }
    if (Object.keys(all).length) this.deps.repo.setSetting(SOURCE_ACCOUNTS, all);
    else this.deps.repo.deleteSetting(SOURCE_ACCOUNTS);
  }
  accountOfSource(sourceId: string): { id: string; login: string } | null {
    const id = this.sourceLinks()[sourceId];
    const a = id ? this.stored().find((x) => x.id === id) : undefined;
    return a ? { id: a.id, login: a.login } : null;
  }
  private account(id: string): StoredAccount {
    const a = this.stored().find((x) => x.id === id);
    if (!a) throw new HarborError('NOT_FOUND', 'unknown GitHub account', { nextAction: 'Pick an account from the list, or add one.' });
    return a;
  }
  private locked(): HarborError {
    return new HarborError('MACHINE_KEY_LOCKED', 'Harbor restarted since your last login, so it cannot reach your GitHub sign-ins', { nextAction: 'Type your password to unlock this machine\'s key (log in again, or run harbor account unlock).' });
  }
  /** The account's user token, for one call (throws MACHINE_KEY_LOCKED before the first login after a restart). */
  token(accountId: string): string {
    const a = this.account(accountId);
    const mk = this.deps.machineKey.take();
    if (!mk) throw this.locked();
    try {
      const b = unwrapSecretForMachine(a.token, mk);
      try {
        return b.toString('utf8');
      } finally {
        b.fill(0);
      }
    } finally {
      zeroMachineKey(mk);
    }
  }
  private wrap(token: string): MachineWrappedKey {
    const mk = this.deps.machineKey.take();
    if (!mk) throw this.locked();
    try {
      return wrapSecretForMachine(Buffer.from(token, 'utf8'), mk);
    } finally {
      zeroMachineKey(mk);
    }
  }
  private dto(a: StoredAccount): GithubAccountDto {
    const links = this.sourceLinks();
    const used = this.deps.packageSourceIds().filter((s) => links[s.id] === a.id).map((s) => s.packageId);
    return { id: a.id, login: a.login, addedAt: a.addedAt, usedBy: [...new Set(used)].sort() };
  }
  private enabled(): GithubSettings {
    if (!this.deps.app) throw new HarborError('INVALID_STATE', 'GitHub sign-in is turned off on this Harbor', { nextAction: 'Set github.clientId in /etc/harbor/harbor.json (or remove "github": null), then restart Harbor.' });
    return this.deps.app;
  }

  list(): GithubAccountsDto {
    return { items: this.stored().map((a) => this.dto(a)), installUrl: this.deps.app ? installUrl(this.deps.app.appSlug) : null };
  }

  remove(id: string): void {
    const a = this.account(id);
    const used = this.dto(a).usedBy;
    if (used.length) throw new HarborError('INVALID_STATE', `${a.login} is still used by ${used.join(', ')}`, { nextAction: 'Forget those repositories first (App Store → Your repositories), or move them to another account.' });
    this.save(this.stored().filter((x) => x.id !== id));
    this.deps.log.info('github account removed', { login: a.login });
  }

  // ---- device sign-in: the console shows the code; GitHub is asked at most once per interval, when someone looks
  async startSignIn(): Promise<GithubSignInDto> {
    const app = this.enabled();
    // before a code is shown: a locked key could not keep the token the person is about to grant
    if (!this.deps.machineKey.unlocked) throw this.locked();
    this.prune();
    if (this.flows.size >= MAX_FLOWS) throw new HarborError('RATE_LIMITED', 'too many GitHub sign-ins are waiting', { nextAction: 'Finish or wait out the open ones (15 minutes), then try again.' });
    const d = await this.deps.api.startDevice(app.clientId);
    const now = this.deps.clock.now().getTime();
    const flow: Flow = { id: this.deps.ids.uuid(), deviceCode: d.deviceCode, userCode: d.userCode, verificationUri: d.verificationUri, expiresAt: now + d.expiresInSeconds * 1000, intervalSeconds: d.intervalSeconds, nextPollAt: now + d.intervalSeconds * 1000, state: 'pending', accountId: null, error: null, polling: null };
    this.flows.set(flow.id, flow);
    return this.flowDto(flow);
  }

  async signIn(flowId: string): Promise<GithubSignInDto> {
    const flow = this.flows.get(flowId);
    if (!flow) throw new HarborError('NOT_FOUND', 'this GitHub sign-in is over', { nextAction: 'Start the sign-in again.' });
    const now = this.deps.clock.now().getTime();
    if (flow.state === 'pending' && now >= flow.expiresAt) flow.state = 'expired';
    if (flow.state === 'pending' && now >= flow.nextPollAt) {
      // one request at a time per flow, however many tabs ask
      flow.polling ??= this.poll(flow).finally(() => (flow.polling = null));
      await flow.polling;
    }
    return this.flowDto(flow);
  }

  cancelSignIn(flowId: string): void {
    this.flows.delete(flowId);
  }

  private async poll(flow: Flow): Promise<void> {
    const app = this.enabled();
    const now = () => this.deps.clock.now().getTime();
    try {
      const r = await this.deps.api.pollDevice(app.clientId, flow.deviceCode);
      switch (r.kind) {
        case 'pending':
          flow.nextPollAt = now() + flow.intervalSeconds * 1000;
          return;
        case 'slow-down':
          flow.intervalSeconds = r.intervalSeconds;
          flow.nextPollAt = now() + r.intervalSeconds * 1000;
          return;
        case 'expired':
          flow.state = 'expired';
          return;
        case 'denied':
          flow.state = 'denied';
          return;
        case 'token': {
          const user = await this.deps.api.user(r.token);
          flow.accountId = this.keep(user.id, user.login, r.token);
          flow.state = 'done';
          return;
        }
        default:
          assertNever(r, 'device poll answer');
      }
    } catch (e) {
      // a dropped connection is not the end of a sign-in: ask again one interval later (the code stays valid)
      if (e instanceof HarborError && e.message.startsWith(UNREACHABLE)) {
        flow.nextPollAt = now() + flow.intervalSeconds * 1000;
        this.deps.log.warn(`github sign-in: ${e.message}; asking again`);
        return;
      }
      flow.state = 'failed';
      flow.error = e instanceof HarborError ? e.message : 'GitHub sign-in failed';
      this.deps.log.warn(`github sign-in failed: ${flow.error}`);
    }
  }

  private keep(githubId: number, login: string, token: string): string {
    const list = this.stored();
    const wrapped = this.wrap(token);
    const same = list.find((a) => a.githubId === githubId);
    if (same) {
      same.login = login;
      same.token = wrapped;
      this.save(list);
      this.deps.log.info('github account signed in again', { login });
      return same.id;
    }
    const a: StoredAccount = { id: this.deps.ids.uuid(), githubId, login, addedAt: rfc3339(this.deps.clock.now()), token: wrapped };
    this.save([...list, a]);
    this.deps.log.info('github account added', { login });
    return a.id;
  }

  private flowDto(f: Flow): GithubSignInDto {
    const a = f.accountId ? this.stored().find((x) => x.id === f.accountId) : undefined;
    return { id: f.id, state: f.state, userCode: f.userCode, verificationUri: f.verificationUri, expiresAt: rfc3339(new Date(f.expiresAt)), intervalSeconds: f.intervalSeconds, account: a ? this.dto(a) : null, error: f.error };
  }
  private prune(): void {
    const now = this.deps.clock.now().getTime();
    for (const [id, f] of this.flows) if (now > f.expiresAt + 10 * 60_000 || (f.state !== 'pending' && now > f.nextPollAt + 10 * 60_000)) this.flows.delete(id);
  }

  // ---- what an account can read
  private async withToken<T>(accountId: string, fn: (token: string) => Promise<T>): Promise<T> {
    const a = this.account(accountId);
    try {
      return await fn(this.token(accountId));
    } catch (e) {
      if (e instanceof HarborError && e.code === 'SOURCE_REFUSED') throw signedOut(a.login);
      throw e;
    }
  }

  async repositories(accountId: string): Promise<GithubRepoDto[]> {
    return this.withToken(accountId, async (token) => {
      const out = new Map<string, GithubRepoDto>();
      for (const inst of await this.deps.api.installations(token)) {
        for (const r of await this.deps.api.installationRepos(token, inst.id)) out.set(r.fullName, { fullName: r.fullName, owner: r.fullName.split('/')[0]!, private: r.private, defaultBranch: r.defaultBranch, url: repoCloneUrl(r.fullName) });
      }
      return [...out.values()].sort((a, b) => a.fullName.localeCompare(b.fullName, undefined, { sensitivity: 'base' }));
    });
  }

  async branches(accountId: string, fullName: string): Promise<string[]> {
    validateRepoFullName(fullName);
    return this.withToken(accountId, (token) => this.deps.api.branches(token, fullName));
  }

  /** Step 4: the folders of the branch that hold a Harbor app, each with its manifest read (or why not). */
  async check(accountId: string, fullName: string, branch: string): Promise<GithubCheckDto> {
    validateRepoFullName(fullName);
    if (!/^[A-Za-z0-9][A-Za-z0-9._/-]{0,120}$/.test(branch)) throw new HarborError('INVALID_REQUEST', `invalid branch name ${branch.slice(0, 130)}`);
    return this.withToken(accountId, async (token) => {
      const tree = await this.deps.api.tree(token, fullName, branch);
      const paths = new Set(tree.entries.filter((e) => e.type === 'blob').map((e) => e.path));
      const apps: GithubFoundAppDto[] = [];
      for (const folder of harborFolders(tree.entries).slice(0, MAX_FOLDERS)) {
        const base = folder ? `${folder}/harbor` : 'harbor';
        const found: GithubFoundAppDto = { folder, id: null, name: null, version: null, problem: null };
        try {
          const bytes = await this.deps.api.file(token, fullName, `${base}/manifest.yaml`, branch);
          if (!bytes) throw new HarborError('INVALID_PACKAGE', `${base}/manifest.yaml could not be read`);
          const m = validateManifestShape(parseRestrictedYaml(bytes, 'manifest.yaml'));
          found.id = m.metadata.id;
          found.name = m.metadata.name;
          found.version = m.release.version ?? null;
          if (!paths.has(`${base}/compose.yaml`)) found.problem = `${base}/ has no compose.yaml`;
        } catch (e) {
          if (e instanceof HarborError && e.code === 'SOURCE_REFUSED') throw e;
          found.problem = e instanceof HarborError ? e.message : 'the manifest could not be read';
        }
        apps.push(found);
      }
      return { apps, truncated: tree.truncated };
    });
  }
}
