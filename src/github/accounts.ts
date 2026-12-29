import { HarborError } from '../errors.js';
import { assertNever } from '../assert-never.js';
import type { GithubAccountDto, GithubAccountsDto, GithubCheckDto, GithubFoundAppDto, GithubRepoDto, GithubSignInDto } from '../contracts/api.js';
import type { Logger } from '../lifecycle/context.js';
import type { MachineKeyHolder } from '../auth/machine-holder.js';
import type { Repo } from '../state/repo.js';
import type { Clock, Ids } from '../util.js';
import { rfc3339 } from '../util.js';
import { zeroMachineKey } from '../auth/machine-key.js';
import { credentialLost } from '../packages/git.js';
import { unwrapSecretForMachine, wrapSecretForMachine, type MachineWrappedKey } from '../storage/app-home.js';
import { parseRestrictedYaml } from '../packages/yaml.js';
import { validateManifestShape } from '../packages/manifest.js';
import { randomBytes } from 'node:crypto';
import { b64url, matchCode, newSealKeys, openSealed } from './seal.js';
import type { GithubRelay } from './relay-client.js';
import { GITHUB_WEB, UNREACHABLE, harborFolders, installUrl, repoCloneUrl, signedOut, validateRepoFullName, type GithubApi } from './client.js';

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
type SealKey = Awaited<ReturnType<typeof newSealKeys>>['privateKey'];
interface Flow {
  id: string;
  // device: a code typed at github.com/login/device; relay: GitHub's web sign-in finished at getharbor.app
  via: { method: 'device'; deviceCode: string } | { method: 'relay'; relayId: string; privateKey: SealKey };
  userCode: string | null;
  verificationUri: string | null;
  authorizeUrl: string | null;
  matchCode: string | null;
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
  // decision 226: the sign-in relay (https://getharbor.app); null = sign in with a code only
  relayUrl: string | null;
}

const ACCOUNTS = 'github.accounts';
const SOURCE_ACCOUNTS = 'sources.accounts';
const MAX_FLOWS = 8;
const MAX_FOLDERS = 10;

export class GithubAccounts {
  private flows = new Map<string, Flow>();
  constructor(
    private readonly deps: { repo: Repo; clock: Clock; ids: Ids; log: Logger; machineKey: MachineKeyHolder; api: GithubApi; relay?: GithubRelay | null; app: GithubSettings | null; packageSourceIds: () => { id: string; packageId: string }[] },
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
      let b: Buffer;
      try {
        b = unwrapSecretForMachine(a.token, mk);
      } catch {
        throw credentialLost(`the GitHub sign-in of ${a.login}`, `Sign in to ${a.login} again: App Store → Your own apps → Add an app → GitHub → Add account.`);
      }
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
    if (used.length) throw new HarborError('INVALID_STATE', `${a.login} is still used by ${used.join(', ')}`, { nextAction: 'Give those repositories another sign-in first, or stop following them (App Store → Your own apps).' });
    this.save(this.stored().filter((x) => x.id !== id));
    this.deps.log.info('github account removed', { login: a.login });
  }

  // ---- device sign-in: the console shows the code; GitHub is asked at most once per interval, when someone looks
  // method relay (the default when a relay is set): GitHub's own sign-in page, finished at the relay, which seals the
  // token to a key pair made here for this one sign-in. method device: a code typed at github.com/login/device.
  async startSignIn(method?: 'relay' | 'device', returnTo: string | null = null): Promise<GithubSignInDto> {
    const app = this.enabled();
    // before anything is shown: a locked key could not keep the token the person is about to grant
    if (!this.deps.machineKey.unlocked) throw this.locked();
    this.prune();
    if (this.flows.size >= MAX_FLOWS) throw new HarborError('RATE_LIMITED', 'too many GitHub sign-ins are waiting', { nextAction: 'Finish or wait out the open ones (15 minutes), then try again.' });
    const useRelay = (method ?? (app.relayUrl && this.deps.relay ? 'relay' : 'device')) === 'relay';
    const now = this.deps.clock.now().getTime();
    let flow: Flow;
    if (useRelay) {
      if (!app.relayUrl || !this.deps.relay) throw new HarborError('INVALID_STATE', 'this Harbor has no GitHub sign-in relay', { nextAction: 'Sign in with a code instead.' });
      const relayId = b64url(randomBytes(24));
      const keys = await newSealKeys();
      const { showsCode } = await this.deps.relay.open(relayId, keys.publicKey, returnTo, true);
      const authorizeUrl = `${GITHUB_WEB}/login/oauth/authorize?${new URLSearchParams({ client_id: app.clientId, redirect_uri: `${app.relayUrl}/github/callback`, state: relayId }).toString()}`;
      flow = { id: this.deps.ids.uuid(), via: { method: 'relay', relayId, privateKey: keys.privateKey }, userCode: null, verificationUri: null, authorizeUrl, matchCode: showsCode ? await matchCode(relayId, keys.publicKey) : null, expiresAt: now + 15 * 60_000, intervalSeconds: 2, nextPollAt: now + 2000, state: 'pending', accountId: null, error: null, polling: null };
    } else {
      const d = await this.deps.api.startDevice(app.clientId);
      flow = { id: this.deps.ids.uuid(), via: { method: 'device', deviceCode: d.deviceCode }, userCode: d.userCode, verificationUri: d.verificationUri, authorizeUrl: null, matchCode: null, expiresAt: now + d.expiresInSeconds * 1000, intervalSeconds: d.intervalSeconds, nextPollAt: now + d.intervalSeconds * 1000, state: 'pending', accountId: null, error: null, polling: null };
    }
    this.flows.set(flow.id, flow);
    return this.flowDto(flow);
  }

  // GitHub's page to install the app or choose repositories. With a relay, the link carries a session that knows this
  // Harbor's address, so GitHub's return ends here; without one (or with it down) it is the plain page.
  async installLink(returnTo: string | null): Promise<{ url: string }> {
    const app = this.enabled();
    const plain = installUrl(app.appSlug);
    if (!returnTo || !app.relayUrl || !this.deps.relay) return { url: plain };
    const id = b64url(randomBytes(24));
    try {
      await this.deps.relay.open(id, (await newSealKeys()).publicKey, returnTo, false);
    } catch (e) {
      this.deps.log.warn(`github install link: ${(e as Error).message}; using the plain one`);
      return { url: plain };
    }
    return { url: `${plain}?state=${id}` };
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
    if (flow.via.method === 'relay') return this.pollRelay(flow, flow.via);
    try {
      const r = await this.deps.api.pollDevice(app.clientId, flow.via.deviceCode);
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

  private async pollRelay(flow: Flow, via: { relayId: string; privateKey: SealKey }): Promise<void> {
    const now = () => this.deps.clock.now().getTime();
    try {
      const r = await this.deps.relay!.collect(via.relayId);
      switch (r.state) {
        case 'pending':
          flow.nextPollAt = now() + flow.intervalSeconds * 1000;
          return;
        case 'gone':
          flow.state = 'expired';
          return;
        case 'failed':
          flow.state = 'failed';
          flow.error = r.error;
          return;
        case 'done': {
          const opened = (await openSealed(via.privateKey, via.relayId, r.sealed)) as { token?: unknown };
          if (typeof opened.token !== 'string' || !opened.token) throw new HarborError('OPERATION_FAILED', 'the relay answered without a token');
          const user = await this.deps.api.user(opened.token);
          flow.accountId = this.keep(user.id, user.login, opened.token);
          flow.state = 'done';
          return;
        }
        default:
          assertNever(r, 'relay answer');
      }
    } catch (e) {
      // the relay or GitHub briefly out of reach: ask again (the session lives 15 minutes)
      if (e instanceof HarborError && (e.message.startsWith(UNREACHABLE) || e.message.startsWith('Harbor\'s GitHub sign-in relay could not be reached'))) {
        flow.nextPollAt = now() + flow.intervalSeconds * 1000;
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
    return { id: f.id, method: f.via.method, state: f.state, userCode: f.userCode, verificationUri: f.verificationUri, authorizeUrl: f.authorizeUrl, matchCode: f.matchCode, expiresAt: rfc3339(new Date(f.expiresAt)), intervalSeconds: f.intervalSeconds, account: a ? this.dto(a) : null, error: f.error };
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
        for (const r of await this.deps.api.installationRepos(token, inst.id)) out.set(r.fullName, { fullName: r.fullName, owner: r.fullName.split('/')[0]!, private: r.private, defaultBranch: r.defaultBranch, url: repoCloneUrl(r.fullName), harborApp: null });
      }
      if (out.size) {
        try {
          for (const [name, yes] of await this.deps.api.harborApps(token, [...out.keys()])) out.get(name)!.harborApp = yes;
        } catch (e) {
          // the filter is a help, not a gate: without it the whole list still works
          if (e instanceof HarborError && e.code === 'SOURCE_REFUSED') throw e;
          this.deps.log.warn(`github: could not look for harbor/ folders: ${e instanceof Error ? e.message : String(e)}`);
        }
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
