import type { GithubAccountDto, InstanceSummary, PackageSourceDto } from '../../../src/contracts/api.js';
import { fmtAgo } from './format.js';

// What the page of your repositories says (FRICTION #4 and #5). Pure: it only turns what the API knows into words.

/** "owner/name" of a github.com repository, "host/path" of any other one. */
export function repoName(url: string): string {
  const plain = url.replace(/^https:\/\//i, '').replace(/\/$/, '').replace(/\.git$/, '');
  return isGithub(url) ? plain.slice('github.com/'.length) : plain;
}
export const isGithub = (url: string): boolean => /^https:\/\/github\.com\//i.test(url);

export function signInText(s: PackageSourceDto): string {
  return s.account ? `GitHub sign-in (${s.account.login})` : s.hasToken ? 'Pasted token' : 'No sign-in';
}

export interface RepoState {
  tone: 'ok' | 'warn' | 'bad' | 'muted';
  label: string;
  detail: string | null;
}
const DAY = 86_400_000;

// The API knows whether a newer commit exists, never how many. A commit Harbor has fetched is an update of the
// installed app; one it has only seen (`updateAvailable` of the source) is fetched at the next check.
export function repoState(s: PackageSourceDto, copies: InstanceSummary[], now = Date.now()): RepoState {
  if (s.note) {
    // "commit 1234 was not imported: why" (a broken commit), or why the repository cannot be read
    const broken = /^commit \S+ was not imported: (.*)$/s.exec(s.note);
    return { tone: 'bad', label: broken ? 'The new commit does not work' : 'Harbor cannot read it', detail: broken ? broken[1]! : s.note.charAt(0).toUpperCase() + s.note.slice(1) };
  }
  if (copies.some((i) => i.updateAvailable)) return { tone: 'warn', label: 'A new commit', detail: null };
  if (s.updateAvailable) return { tone: 'warn', label: 'A new commit', detail: 'Harbor gets it at the next check.' };
  // checks run every few minutes; an old one means they fail without a reason of the repository's own
  if (s.checkedAt && now - new Date(s.checkedAt).getTime() > DAY) return { tone: 'warn', label: 'Not checked lately', detail: `The last check that worked was ${fmtAgo(s.checkedAt, now)}.` };
  if (!copies.length) return { tone: 'muted', label: 'Not installed', detail: null };
  return { tone: 'ok', label: 'Up to date', detail: null };
}

/** The small line: the commit Harbor has, and when it last looked. */
export function commitLine(s: PackageSourceDto, now = Date.now()): string {
  return [s.pinnedCommit ? `Commit ${s.pinnedCommit.slice(0, 7)}` : '', s.checkedAt ? `checked ${fmtAgo(s.checkedAt, now)}` : ''].filter(Boolean).join(' · ');
}

/** What "Check for a new commit" found; null = the row itself says what is wrong. */
export function checkedText(name: string, before: PackageSourceDto, after: PackageSourceDto): string | null {
  if (after.note) return null;
  return after.pinnedCommit !== before.pinnedCommit ? `${name}: a new commit arrived.` : `${name}: no new commit.`;
}

/** Apps read with a pasted token that a GitHub sign-in could read instead. */
export function tokenSources(sources: PackageSourceDto[]): PackageSourceDto[] {
  return sources.filter((s) => s.hasToken && !s.account && isGithub(s.url));
}

/** The accounts to try for a repository, the one that owns it first. */
export function accountsFor(url: string, accounts: GithubAccountDto[]): GithubAccountDto[] {
  const owner = repoName(url).split('/')[0]!.toLowerCase();
  const own = (a: GithubAccountDto) => a.login.toLowerCase() === owner;
  return [...accounts.filter(own), ...accounts.filter((a) => !own(a))];
}

export function bannerText(tokens: number, accounts: GithubAccountDto[]): { title: string; text: string; button: string } {
  const one = tokens === 1;
  const title = one ? '1 app still uses a pasted token.' : `${tokens} apps still use a pasted token.`;
  const it = one ? 'it' : 'them';
  if (!accounts.length) return { title, text: `Sign in to GitHub once and Harbor reads ${it} with that. No token to renew.`, button: 'Sign in with GitHub' };
  return {
    title,
    text: `Read ${it} with your GitHub sign-in (${accounts.map((a) => a.login).join(', ')}) instead. No token to renew.`,
    button: one ? 'Switch it' : tokens === 2 ? 'Switch both' : `Switch all ${tokens}`,
  };
}

/** The search box of the list: every word must be in the app's name, its repository, branch, folder or sign-in. */
export function searchRepos<T extends { name: string; source: PackageSourceDto }>(rows: T[], q: string): T[] {
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  return rows.filter(({ name, source: s }) => {
    const text = `${name} ${s.packageId} ${repoName(s.url)} ${s.ref} ${s.subpath ?? ''} ${signInText(s)}`.toLowerCase();
    return words.every((w) => text.includes(w));
  });
}
export const SEARCH_FROM = 8;
