import { describe, expect, it } from 'vitest';
import type { GithubAccountDto, InstanceSummary, PackageSourceDto } from '../../src/contracts/api.js';
import { accountsFor, bannerText, checkedText, commitLine, repoName, repoState, searchRepos, signInText, tokenSources } from '../../web/src/app/repos-text.js';

const NOW = Date.parse('2026-12-29T12:00:00Z');
const source = (extra: Partial<PackageSourceDto> = {}): PackageSourceDto => ({
  id: 's1', kind: 'git', url: 'https://github.com/example/notes', ref: 'main', subpath: null, packageId: 'notes', pinnedCommit: 'a1b2c3d4e5f6', lastSeenCommit: 'a1b2c3d4e5f6', autoRedeploy: false,
  createdAt: '2026-12-01T00:00:00Z', checkedAt: '2026-12-29T11:55:00Z', note: null, updateAvailable: false, hasToken: false, account: null, ...extra,
});
const copy = (updateAvailable: InstanceSummary['updateAvailable'] = null) => ({ id: 'i1', updateAvailable }) as InstanceSummary;
const account = (login: string): GithubAccountDto => ({ id: `gh-${login}`, login, addedAt: '2026-12-01T00:00:00Z', usedBy: [] });
const linked = { id: 'gh-octo', login: 'octo' };

describe('what the page of your repositories says', () => {
  it.each([
    ['https://github.com/example/notes', 'example/notes'],
    ['https://github.com/example/notes.git', 'example/notes'],
    ['https://git.example.org/team/notes/', 'git.example.org/team/notes'],
    ['https://github.com.example.org/a/b', 'github.com.example.org/a/b'],
  ])('%s is %s', (url, name) => {
    expect(repoName(url)).toBe(name);
  });

  it('says how Harbor signs in, and never more than that a token is there', () => {
    expect(signInText(source({ account: linked }))).toBe('GitHub sign-in (octo)');
    expect(signInText(source({ hasToken: true }))).toBe('Pasted token');
    expect(signInText(source())).toBe('No sign-in');
  });

  it('puts the state in words, the problem first', () => {
    expect(repoState(source(), [copy()], NOW)).toEqual({ tone: 'ok', label: 'Up to date', detail: null });
    expect(repoState(source(), [], NOW).label).toBe('Not installed');
    const update = copy({ revision: '2', version: null, releaseNotes: null });
    expect(repoState(source(), [copy(), update], NOW)).toMatchObject({ tone: 'warn', label: 'A new commit' });
    // seen on the branch, not fetched yet
    expect(repoState(source({ updateAvailable: true }), [copy()], NOW)).toMatchObject({ label: 'A new commit', detail: 'Harbor gets it at the next check.' });
    expect(repoState(source({ note: 'the repository refused the token' }), [update], NOW)).toEqual({ tone: 'bad', label: 'Harbor cannot read it', detail: 'The repository refused the token' });
    expect(repoState(source({ note: 'commit a1b2c3d4e5f6 was not imported: no manifest', updateAvailable: true }), [copy()], NOW)).toEqual({ tone: 'bad', label: 'The new commit does not work', detail: 'no manifest' });
  });

  it('does not say "up to date" when no check worked for a day', () => {
    expect(repoState(source({ checkedAt: '2026-12-26T12:00:00Z' }), [copy()], NOW)).toEqual({ tone: 'warn', label: 'Not checked lately', detail: 'The last check that worked was 3 days ago.' });
    expect(repoState(source({ checkedAt: null }), [copy()], NOW).label).toBe('Up to date'); // just added
  });

  it('keeps the commit id small, and tells what a check found', () => {
    expect(commitLine(source(), NOW)).toBe('Commit a1b2c3d · checked 5 min ago');
    expect(commitLine(source({ pinnedCommit: null, checkedAt: null }), NOW)).toBe('');
    expect(checkedText('Notes', source(), source())).toBe('Notes: no new commit.');
    expect(checkedText('Notes', source(), source({ pinnedCommit: 'ffff' }))).toBe('Notes: a new commit arrived.');
    expect(checkedText('Notes', source(), source({ note: 'commit ffff was not imported' }))).toBeNull();
  });

  it('offers to switch only GitHub repositories that still use a token', () => {
    const token = source({ id: 'token', hasToken: true });
    const all = [token, source({ id: 'other-host', hasToken: true, url: 'https://git.example.org/a/b' }), source({ id: 'account', account: linked }), source({ id: 'public' })];
    expect(tokenSources(all)).toEqual([token]);
  });

  it('tries the account that owns the repository first', () => {
    const [a, b] = [account('octo'), account('Example')];
    expect(accountsFor('https://github.com/example/notes', [a, b])).toEqual([b, a]);
    expect(accountsFor('https://github.com/somebody/notes', [a, b])).toEqual([a, b]);
  });

  it('counts in the words of the banner', () => {
    const octo = [account('octo')];
    expect(bannerText(1, octo)).toEqual({ title: '1 app still uses a pasted token.', text: 'Read it with your GitHub sign-in (octo) instead. No token to renew.', button: 'Switch it' });
    expect(bannerText(2, octo).button).toBe('Switch both');
    expect(bannerText(5, octo)).toMatchObject({ title: '5 apps still use a pasted token.', button: 'Switch all 5' });
    expect(bannerText(2, [])).toMatchObject({ text: 'Sign in to GitHub once and Harbor reads them with that. No token to renew.', button: 'Sign in with GitHub' });
  });

  it('finds a row by name, repository, branch, folder or sign-in', () => {
    const rows = [
      { name: 'Notes', source: source({ hasToken: true }) },
      { name: 'Admin', source: source({ url: 'https://github.com/example/site', packageId: 'admin', ref: 'next', subpath: 'tools/admin', account: linked }) },
    ];
    const names = (q: string) => searchRepos(rows, q).map((r) => r.name);
    expect(names('')).toEqual(['Notes', 'Admin']);
    expect(names('SITE next')).toEqual(['Admin']);
    expect(names('tools')).toEqual(['Admin']);
    expect(names('token')).toEqual(['Notes']);
    expect(names('notes next')).toEqual([]);
  });
});
