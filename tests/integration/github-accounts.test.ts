import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AddSourceResult, GithubAccountsDto, GithubCheckDto, GithubRepoDto, GithubSignInDto, PackageSourceDto } from '../../src/contracts/api.js';
import { FakeGithubApi } from '../../src/github/client.js';
import { matchCode } from '../../src/github/seal.js';
import { FakeRelay } from '../../src/github/relay-client.js';
import { gitAuthHeader } from '../../src/packages/git.js';
import { ADMIN, startHarness, type Harness } from './harness.js';

// Decision 226: GitHub accounts. Sign in with the Harbor GitHub App (device flow), pick a repository and a branch,
// check its harbor/ folder, add it; the source reads through the account's token.
const github = new FakeGithubApi();
const relay = new FakeRelay();
let h: Harness;
beforeAll(async () => {
  h = await startHarness({ overrides: { github, githubRelay: relay } });
});
afterAll(async () => h.close());

const TOKEN = 'ghu_FIXTURE_octo_0001';
const RENEWED = 'ghu_FIXTURE_octo_0002';
const OTHER = 'ghu_FIXTURE_mona_0001';
const REPO_URL = 'https://github.com/octo/notes';
const MANIFEST = `apiVersion: harbor/v1alpha1
kind: Application
metadata:
  id: octo-notes
  name: Octo Notes
  description: Notes from a GitHub account
release:
  revision: "1"
  version: "0.2.0"
deployment:
  compose: compose.yaml
  multiInstance: true
  services:
    web: application
endpoints:
  web:
    service: web
    containerPort: 3000
    scheme: http
    exposure: direct
    browserContext: ordinary
health:
  endpoint: web
  path: /
  expectedStatus: [200]
  timeoutSeconds: 5
  deadlineSeconds: 30
ui:
  primaryEndpoint: web
presentation:
  tagline: Notes
  category: developer
`;
const files: Record<string, string> = { 'harbor/manifest.yaml': MANIFEST, 'harbor/compose.yaml': 'services:\n  web:\n    build:\n      context: ../app\n', 'app/Dockerfile': 'FROM scratch\n', 'tools/harbor/manifest.yaml': 'not: [a manifest\n' };
const sources = async () => (await h.api.expect<{ items: PackageSourceDto[] }>(200, 'GET', '/v1/package-sources')).items;
const accounts = async () => h.api.expect<GithubAccountsDto>(200, 'GET', '/v1/github/accounts');
const allFiles = (dir: string): string[] =>
  readdirSync(dir).flatMap((n) => {
    const p = path.join(dir, n);
    const st = statSync(p);
    return st.isDirectory() ? allFiles(p) : st.isFile() ? [p] : [];
  });

// one device sign-in to the end: start, look once too early (pending), wait an interval, look again
async function signIn(token: string, pendingPolls = 1): Promise<GithubSignInDto> {
  github.next = { token, pendingPolls };
  const start = await h.api.expect<GithubSignInDto>(201, 'POST', '/v1/github/sign-in', { method: 'device' });
  expect(start.state).toBe('pending');
  expect(start.userCode).toMatch(/^ABCD-\d+$/);
  expect(start.verificationUri).toBe('https://github.com/login/device');
  let r = start;
  for (let i = 0; i < pendingPolls + 2 && r.state === 'pending'; i++) {
    h.clock.advance(start.intervalSeconds * 1000);
    r = await h.api.expect<GithubSignInDto>(200, 'GET', `/v1/github/sign-in/${start.id}`);
  }
  return r;
}

describe('GitHub accounts (decision 226)', () => {
  let accountId: string;
  let source: PackageSourceDto;

  it('lists no accounts and the app install address', async () => {
    const a = await accounts();
    expect(a.items).toEqual([]);
    expect(a.installUrl).toBe('https://github.com/apps/harbor-app-manager/installations/new');
  });

  it('a device sign-in waits for GitHub without asking it more than once per interval, then adds the account', async () => {
    github.addAccount({ token: TOKEN, user: { id: 101, login: 'octo' }, installations: [{ id: 7, owner: 'octo', repos: [{ fullName: 'octo/notes', private: true, defaultBranch: 'main' }, { fullName: 'octo/site', private: false, defaultBranch: 'trunk' }] }] });
    github.setFiles('octo/notes', 'main', files);
    github.setFiles('octo/notes', 'next', { 'README.md': 'nothing here\n' });
    github.setFiles('octo/site', 'trunk', { 'index.html': '<p>hi</p>\n' });
    github.next = { token: TOKEN, pendingPolls: 1 };
    const start = await h.api.expect<GithubSignInDto>(201, 'POST', '/v1/github/sign-in', { method: 'device' });
    const before = github.calls.filter((c) => c === 'pollDevice').length;
    // asked again right away: no request to GitHub (the interval has not passed)
    expect((await h.api.expect<GithubSignInDto>(200, 'GET', `/v1/github/sign-in/${start.id}`)).state).toBe('pending');
    expect(github.calls.filter((c) => c === 'pollDevice').length).toBe(before);
    h.clock.advance(start.intervalSeconds * 1000);
    expect((await h.api.expect<GithubSignInDto>(200, 'GET', `/v1/github/sign-in/${start.id}`)).state).toBe('pending');
    h.clock.advance(start.intervalSeconds * 1000);
    const done = await h.api.expect<GithubSignInDto>(200, 'GET', `/v1/github/sign-in/${start.id}`);
    expect(done.state).toBe('done');
    expect(done.account?.login).toBe('octo');
    accountId = done.account!.id;
    expect(JSON.stringify(done)).not.toContain(TOKEN);
    expect((await accounts()).items.map((a) => a.login)).toEqual(['octo']);
  });

  it('a denied or expired sign-in says so and adds nothing', async () => {
    github.next = { token: OTHER, pendingPolls: 0, outcome: 'denied' };
    const s = await h.api.expect<GithubSignInDto>(201, 'POST', '/v1/github/sign-in', { method: 'device' });
    h.clock.advance(s.intervalSeconds * 1000);
    expect((await h.api.expect<GithubSignInDto>(200, 'GET', `/v1/github/sign-in/${s.id}`)).state).toBe('denied');
    github.next = { token: OTHER, pendingPolls: 0, outcome: 'expired' };
    const t = await h.api.expect<GithubSignInDto>(201, 'POST', '/v1/github/sign-in', { method: 'device' });
    h.clock.advance(t.intervalSeconds * 1000);
    expect((await h.api.expect<GithubSignInDto>(200, 'GET', `/v1/github/sign-in/${t.id}`)).state).toBe('expired');
    await h.api.expect(204, 'DELETE', `/v1/github/sign-in/${t.id}`);
    await h.api.expectError(404, 'NOT_FOUND', 'GET', `/v1/github/sign-in/${t.id}`);
    expect((await accounts()).items).toHaveLength(1);
  });

  it('lists the repositories the app was given, and their branches', async () => {
    const repos = (await h.api.expect<{ items: GithubRepoDto[] }>(200, 'GET', `/v1/github/accounts/${accountId}/repositories`)).items;
    expect(repos).toEqual([
      { fullName: 'octo/notes', owner: 'octo', private: true, defaultBranch: 'main', url: REPO_URL, harborApp: true },
      { fullName: 'octo/site', owner: 'octo', private: false, defaultBranch: 'trunk', url: 'https://github.com/octo/site', harborApp: false },
    ]);
    // the harbor/ question failing never hides a repository
    github.harborAppsDown = true;
    const plain = (await h.api.expect<{ items: GithubRepoDto[] }>(200, 'GET', `/v1/github/accounts/${accountId}/repositories`)).items;
    expect(plain.map((r) => r.harborApp)).toEqual([null, null]);
    github.harborAppsDown = false;
    const branches = (await h.api.expect<{ items: string[] }>(200, 'GET', `/v1/github/accounts/${accountId}/branches?repo=octo/notes`)).items;
    expect(branches.sort()).toEqual(['main', 'next']);
    await h.api.expectError(422, 'INVALID_REQUEST', 'GET', `/v1/github/accounts/${accountId}/branches?repo=../etc`);
  });

  it('the check finds every harbor/ folder of the branch and reads its manifest, without importing anything', async () => {
    const c = await h.api.expect<GithubCheckDto>(200, 'GET', `/v1/github/accounts/${accountId}/check?repo=octo/notes&branch=main`);
    expect(c.truncated).toBe(false);
    expect(c.apps[0]).toEqual({ folder: '', id: 'octo-notes', name: 'Octo Notes', version: '0.2.0', problem: null });
    expect(c.apps[1]!.folder).toBe('tools');
    expect(c.apps[1]!.problem).toBeTruthy();
    expect((await h.api.expect<GithubCheckDto>(200, 'GET', `/v1/github/accounts/${accountId}/check?repo=octo/notes&branch=next`)).apps).toEqual([]);
    expect(await sources()).toEqual([]);
  });

  it('adds the repository through the account: git carried the account token, the source names the account', async () => {
    h.git.setRepo(REPO_URL, 'main', [{ commit: 'c'.repeat(40), committerDateUnix: 1_760_200_000, files }], { token: TOKEN });
    await h.api.expectError(422, 'INVALID_REQUEST', 'POST', '/v1/package-sources', { url: REPO_URL, accountId, token: 'tok-FIXTURE-both-0001' });
    await h.api.expectError(422, 'INVALID_REQUEST', 'POST', '/v1/package-sources', { url: 'https://gitlab.com/octo/notes', accountId });
    const r = await h.api.expect<AddSourceResult>(201, 'POST', '/v1/package-sources', { url: REPO_URL, ref: 'main', accountId, autoRedeploy: true });
    source = r.source;
    expect(r.import.item.id).toBe('octo-notes');
    expect(source.account).toEqual({ id: accountId, login: 'octo' });
    expect(source.hasToken).toBe(false);
    expect(h.git.authSeen.at(-1)).toEqual({ url: REPO_URL, header: gitAuthHeader(TOKEN) });
    expect(JSON.stringify(r)).not.toContain(TOKEN);
    expect((await accounts()).items[0]!.usedBy).toEqual(['octo-notes']);
  });

  it('an account in use cannot be removed', async () => {
    const e = await h.api.expectError(409, 'INVALID_STATE', 'DELETE', `/v1/github/accounts/${accountId}`);
    expect(e.error.message).toMatch(/octo-notes/);
  });

  it('a revoked sign-in is a named refusal on the source; signing in again to the same user repairs it in place', async () => {
    github.revoke(TOKEN);
    h.git.setToken(REPO_URL, RENEWED);
    const e = await h.api.expectError(422, 'SOURCE_REFUSED', 'POST', `/v1/package-sources/${source.id}/check`, {});
    expect(e.error.message).toBe('GitHub refused the sign-in of octo for this repository');
    expect(e.error.nextAction).toMatch(/Sign in to octo again/);
    expect((await sources())[0]!.note).toBe(e.error.message);
    await h.api.expectError(422, 'SOURCE_REFUSED', 'GET', `/v1/github/accounts/${accountId}/repositories`);
    github.addAccount({ token: RENEWED, user: { id: 101, login: 'octo' }, installations: [{ id: 7, owner: 'octo', repos: [{ fullName: 'octo/notes', private: true, defaultBranch: 'main' }] }] });
    const again = await signIn(RENEWED);
    expect(again.state).toBe('done');
    expect(again.account!.id).toBe(accountId);
    expect((await accounts()).items).toHaveLength(1);
    const checked = await h.api.expect<PackageSourceDto>(200, 'POST', `/v1/package-sources/${source.id}/check`, {});
    expect(checked.note).toBeNull();
    expect(h.git.authSeen.at(-1)).toEqual({ url: REPO_URL, header: gitAuthHeader(RENEWED) });
  });

  it('a source with its own token moves to an account (the token goes), and back off it', async () => {
    const other = 'https://github.com/octo/tools';
    const own = 'tok-FIXTURE-octo-tools-0001';
    h.git.setRepo(other, 'main', [{ commit: 'd'.repeat(40), committerDateUnix: 1_760_200_000, files: { ...files, 'harbor/manifest.yaml': MANIFEST.replace('id: octo-notes', 'id: octo-tools').replace('name: Octo Notes', 'name: Octo Tools') } }], { token: own });
    const added = (await h.api.expect<AddSourceResult>(201, 'POST', '/v1/package-sources', { url: other, token: own })).source;
    expect(added.hasToken).toBe(true);
    // the account cannot read it yet: refused, nothing changes
    await h.api.expectError(422, 'SOURCE_REFUSED', 'PUT', `/v1/package-sources/${added.id}/account`, { accountId });
    expect((await sources()).find((s) => s.id === added.id)).toMatchObject({ hasToken: true, account: null });
    h.git.setToken(other, RENEWED);
    const moved = await h.api.expect<PackageSourceDto>(200, 'PUT', `/v1/package-sources/${added.id}/account`, { accountId });
    expect(moved).toMatchObject({ hasToken: false, account: { id: accountId, login: 'octo' } });
    const off = await h.api.expect<PackageSourceDto>(200, 'PUT', `/v1/package-sources/${added.id}/account`, { accountId: null });
    expect(off.account).toBeNull();
    await h.api.expect(204, 'DELETE', `/v1/package-sources/${added.id}`);
  });

  it('the relay sign-in (the default): the GitHub page, the token sealed to this Harbor and collected once', async () => {
    const s = await h.api.expect<GithubSignInDto>(201, 'POST', '/v1/github/sign-in', {});
    expect(s.method).toBe('relay');
    expect(s.userCode).toBeNull();
    const url = new URL(s.authorizeUrl!);
    expect(url.origin + url.pathname).toBe('https://github.com/login/oauth/authorize');
    expect(url.searchParams.get('client_id')).toBe('Iv23liMOvswbWxiayVy2');
    expect(url.searchParams.get('redirect_uri')).toBe('https://getharbor.app/github/callback');
    const relayId = url.searchParams.get('state')!;
    expect(relay.opened).toContain(relayId);
    // the code to compare at the relay's page belongs to this one session
    expect(s.matchCode).toBe(await matchCode(relayId, (await relay.store.get(relayId))!.publicKey));
    expect((await relay.store.get(relayId))?.showsCode).toBe(true);
    // the relay holds only the public key, never anything of the session's private half
    expect((await relay.store.get(relayId))?.state).toBe('pending');
    h.clock.advance(3000);
    expect((await h.api.expect<GithubSignInDto>(200, 'GET', `/v1/github/sign-in/${s.id}`)).state).toBe('pending');
    // the person finishes on GitHub and presses Connect at the relay
    await relay.approve(relayId, RENEWED);
    h.clock.advance(3000);
    const done = await h.api.expect<GithubSignInDto>(200, 'GET', `/v1/github/sign-in/${s.id}`);
    expect(done.state).toBe('done');
    expect(done.account?.login).toBe('octo');
    expect(await relay.store.get(relayId)).toBeNull();
  });

  it('the relay learns the address the browser uses, for sign-in and for the install page', async () => {
    const origin = new URL(h.baseUrl).origin;
    const s = await h.api.expect<GithubSignInDto>(201, 'POST', '/v1/github/sign-in', {}, { origin });
    expect((await relay.store.get(new URL(s.authorizeUrl!).searchParams.get('state')!))?.returnTo).toBe(origin);
    const link = new URL((await h.api.expect<{ url: string }>(200, 'POST', '/v1/github/install-link', {}, { origin })).url);
    expect(link.pathname).toBe('/apps/harbor-app-manager/installations/new');
    expect((await relay.store.get(link.searchParams.get('state')!))?.returnTo).toBe(origin);
    // no browser, or no relay: the plain page
    expect((await h.api.expect<{ url: string }>(200, 'POST', '/v1/github/install-link', {})).url).not.toContain('state=');
    relay.down = true;
    expect((await h.api.expect<{ url: string }>(200, 'POST', '/v1/github/install-link', {}, { origin })).url).not.toContain('state=');
    relay.down = false;
  });

  it('a relay that is down is refused before anything opens; a code still works', async () => {
    relay.down = true;
    const e = await h.api.expectError(500, 'OPERATION_FAILED', 'POST', '/v1/github/sign-in', {});
    expect(e.error.nextAction).toMatch(/code instead/);
    relay.down = false;
    github.next = { token: RENEWED, pendingPolls: 0 };
    expect((await h.api.expect<GithubSignInDto>(201, 'POST', '/v1/github/sign-in', { method: 'device' }))).toMatchObject({ method: 'device', matchCode: null });
  });

  it('a refusal at the relay reaches the sign-in', async () => {
    const s = await h.api.expect<GithubSignInDto>(201, 'POST', '/v1/github/sign-in', {});
    await relay.deny(new URL(s.authorizeUrl!).searchParams.get('state')!, 'The code passed is incorrect or expired.');
    h.clock.advance(3000);
    const r = await h.api.expect<GithubSignInDto>(200, 'GET', `/v1/github/sign-in/${s.id}`);
    expect(r).toMatchObject({ state: 'failed', error: 'The code passed is incorrect or expired.' });
  });

  it('a second GitHub user is a second account', async () => {
    github.addAccount({ token: OTHER, user: { id: 202, login: 'mona' }, installations: [] });
    const r = await signIn(OTHER, 0);
    expect(r.account?.login).toBe('mona');
    expect((await accounts()).items.map((a) => a.login).sort()).toEqual(['mona', 'octo']);
    expect((await h.api.expect<{ items: GithubRepoDto[] }>(200, 'GET', `/v1/github/accounts/${r.account!.id}/repositories`)).items).toEqual([]);
    await h.api.expect(204, 'DELETE', `/v1/github/accounts/${r.account!.id}`);
    expect((await accounts()).items.map((a) => a.login)).toEqual(['octo']);
  });

  it('after a restart the accounts wait for a login; the tokens are never in clear on disk', async () => {
    await h.restart({ login: false });
    await h.api.expectError(409, 'MACHINE_KEY_LOCKED', 'GET', `/v1/github/accounts/${accountId}/repositories`);
    await h.api.expectError(409, 'MACHINE_KEY_LOCKED', 'POST', '/v1/github/sign-in', { method: 'device' });
    expect((await accounts()).items.map((a) => a.login)).toEqual(['octo']);
    for (const f of allFiles(h.stateDir)) {
      const text = readFileSync(f).toString('latin1');
      for (const t of [TOKEN, RENEWED, OTHER]) expect(text, f).not.toContain(t);
    }
    await h.api.expect(200, 'POST', '/v1/account/unlock', { password: ADMIN.password });
    expect((await h.api.expect<{ items: GithubRepoDto[] }>(200, 'GET', `/v1/github/accounts/${accountId}/repositories`)).items).toHaveLength(1);
  });

  it('forgetting the source frees the account', async () => {
    await h.api.expect(204, 'DELETE', `/v1/package-sources/${source.id}`);
    expect((await accounts()).items[0]!.usedBy).toEqual([]);
    await h.api.expect(204, 'DELETE', `/v1/github/accounts/${accountId}`);
    expect((await accounts()).items).toEqual([]);
  });
});
