import { describe, expect, it } from 'vitest';
import { FakeFetcher, json } from '../../src/appearance/fetcher.js';
import { GithubHttpApi, harborAppsQuery, harborFolders, parseDeviceCode, parseDevicePoll, parseInstallations, parseRepos, parseTree, repoFullNameOf, validateRepoFullName } from '../../src/github/client.js';
import { HarborError } from '../../src/errors.js';

// Decision 226: GitHub's answers → values, and what the real client sends.
describe('github client', () => {
  it('reads a device code and refuses a verification address that is not github.com', () => {
    expect(parseDeviceCode({ device_code: 'd', user_code: 'ABCD-1234', verification_uri: 'https://github.com/login/device', expires_in: 899, interval: 5 })).toEqual({ deviceCode: 'd', userCode: 'ABCD-1234', verificationUri: 'https://github.com/login/device', expiresInSeconds: 899, intervalSeconds: 5 });
    expect(() => parseDeviceCode({ device_code: 'd', user_code: 'X', verification_uri: 'https://evil.example/login' })).toThrow(HarborError);
    expect(() => parseDeviceCode({ error: 'device_flow_disabled' })).toThrow(/does not allow device sign-in/);
  });

  it('reads every device poll answer', () => {
    expect(parseDevicePoll({ access_token: 'ghu_FIXTURE', token_type: 'bearer' })).toEqual({ kind: 'token', token: 'ghu_FIXTURE' });
    expect(parseDevicePoll({ error: 'authorization_pending' })).toEqual({ kind: 'pending' });
    expect(parseDevicePoll({ error: 'slow_down', interval: 10 })).toEqual({ kind: 'slow-down', intervalSeconds: 10 });
    expect(parseDevicePoll({ error: 'expired_token' })).toEqual({ kind: 'expired' });
    expect(parseDevicePoll({ error: 'access_denied' })).toEqual({ kind: 'denied' });
    expect(() => parseDevicePoll({ error: 'incorrect_device_code' })).toThrow(/refused the sign-in/);
  });

  it('reads installations, repositories and trees, skipping malformed entries', () => {
    expect(parseInstallations({ installations: [{ id: 1, account: { login: 'octo', type: 'User' } }, { id: 2, account: { login: 'acme', type: 'Organization' } }, { id: 'x' }] })).toEqual([
      { id: 1, owner: 'octo', ownerType: 'User' },
      { id: 2, owner: 'acme', ownerType: 'Organization' },
    ]);
    expect(parseRepos({ repositories: [{ full_name: 'octo/notes', private: true, default_branch: 'dev' }, { full_name: 'no slash' }] })).toEqual([{ fullName: 'octo/notes', private: true, defaultBranch: 'dev' }]);
    expect(parseTree({ tree: [{ path: 'a', type: 'tree' }, { path: 'a/b', type: 'blob' }, { path: 's', type: 'commit' }], truncated: true })).toEqual({ entries: [{ path: 'a', type: 'tree' }, { path: 'a/b', type: 'blob' }], truncated: true });
  });

  it('finds harbor/ folders, root first', () => {
    const blob = (path: string) => ({ path, type: 'blob' as const });
    expect(harborFolders([blob('apps/b/harbor/manifest.yaml'), blob('harbor/manifest.yaml'), blob('apps/a/harbor/manifest.yaml'), blob('xharbor/manifest.yaml'), blob('harbor/compose.yaml'), { path: 'z/harbor/manifest.yaml', type: 'tree' }])).toEqual(['', 'apps/a', 'apps/b']);
  });

  it('accepts owner/name only, and maps clone URLs back', () => {
    expect(() => validateRepoFullName('octo/notes')).not.toThrow();
    for (const bad of ['octo', '../x', 'octo/..', 'octo/.git', 'a/b/c', 'octo/no tes']) expect(() => validateRepoFullName(bad), bad).toThrow(HarborError);
    expect(repoFullNameOf('https://github.com/octo/notes')).toBe('octo/notes');
    expect(repoFullNameOf('https://github.com/octo/notes.git')).toBe('octo/notes');
    expect(repoFullNameOf('https://gitlab.com/octo/notes')).toBeNull();
  });

  it('asks for every harbor/ folder in one question; a repository GitHub does not answer for stays unknown', async () => {
    const f = new FakeFetcher();
    f.on('https://api.github.com/graphql', json({ data: { r0: { object: { __typename: 'Blob' } }, r1: { object: null }, r2: null }, errors: [{ type: 'NOT_FOUND' }] }));
    const got = await new GithubHttpApi(f).harborApps('ghu_FIXTURE_1', ['octo/notes', 'octo/site', 'octo/gone', 'octo/.github']);
    expect([...got]).toEqual([['octo/notes', true], ['octo/site', false]]);
    expect(f.requests).toHaveLength(1);
    expect(f.requests[0]!.method).toBe('POST');
    expect(f.requests[0]!.headers['authorization']).toBe('Bearer ghu_FIXTURE_1');
    expect(harborAppsQuery(['octo/notes'])).toBe('query{r0:repository(owner:"octo",name:"notes"){object(expression:"HEAD:harbor/manifest.yaml"){__typename}}}');
    expect(() => harborAppsQuery(['octo/a"b'])).toThrow(HarborError);
    f.requests.length = 0;
    await new GithubHttpApi(f).harborApps('ghu_FIXTURE_1', Array.from({ length: 101 }, (_, i) => `octo/r${i}`));
    expect(f.requests).toHaveLength(5);
  });

  it('sends the token only as a bearer header to api.github.com, and a 401 is a signed-out refusal', async () => {
    const f = new FakeFetcher();
    f.on('https://api.github.com/user/installations', json({ installations: [{ id: 3, account: { login: 'octo', type: 'User' } }] }));
    f.on('https://api.github.com/user', json({ message: 'Bad credentials' }, 401));
    f.on('https://github.com/login/device/code', json({ device_code: 'd', user_code: 'ABCD-0001', verification_uri: 'https://github.com/login/device', expires_in: 900, interval: 5 }));
    const api = new GithubHttpApi(f);
    expect(await api.installations('ghu_FIXTURE_1')).toEqual([{ id: 3, owner: 'octo', ownerType: 'User' }]);
    expect(f.requests[0]!.url).toBe('https://api.github.com/user/installations?per_page=100&page=1');
    expect(f.requests[0]!.headers['authorization']).toBe('Bearer ghu_FIXTURE_1');
    await expect(api.user('ghu_FIXTURE_1')).rejects.toMatchObject({ code: 'SOURCE_REFUSED' });
    await api.startDevice('Iv23-FIXTURE');
    const dev = f.requests.at(-1)!;
    expect(dev.method).toBe('POST');
    expect(dev.headers['authorization']).toBeUndefined();
  });
});
