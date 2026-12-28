// `harbor sources …` and `harbor github …`: apps that come from a git repository.
import type { Command } from 'commander';
import type { CliDeps } from '../context.js';
import { promptHidden, readStdinAll } from '../prompt.js';
import { table } from '../text.js';
import type { AddSourceResult, GithubAccountDto, GithubAccountsDto, GithubCheckDto, GithubRepoDto, GithubSignInDto, PackageSourceDto } from '../../contracts/api.js';
import { HarborError } from '../../errors.js';
import { PRODUCT } from '../../naming.js';

// Decision 211: an access token comes from stdin only (never argv: shell history, process lists). One line, trimmed.
async function readTokenStdin(): Promise<string> {
  if (process.stdin.isTTY) {
    const t = (await promptHidden('Access token: ')).trim();
    if (!t) throw new HarborError('INVALID_REQUEST', 'no token was given; nothing was done');
    return t;
  }
  const t = (await readStdinAll()).trim();
  if (!t) throw new HarborError('INVALID_REQUEST', 'stdin was empty; nothing was done', { nextAction: 'Pipe the token in: harbor sources add <url> --token-stdin < token.txt' });
  return t;
}

export function registerSources(program: Command, { globals, client, out }: CliDeps): void {
  // GitHub accounts (decision 226): sign in with the Harbor GitHub App, list what it can read.
  async function githubAccount(login: string): Promise<GithubAccountDto> {
    const { items } = await client().get<GithubAccountsDto>('/v1/github/accounts');
    const a = items.find((x) => x.login.toLowerCase() === login.toLowerCase());
    if (!a) throw new HarborError('NOT_FOUND', `no GitHub account ${login} is signed in`, { nextAction: `Sign in with: ${PRODUCT.cliName} github sign-in` });
    return a;
  }

  // Git app sources (decision 80): point Harbor at a repository, pin to a branch, optionally redeploy on commit.
  const sourcesCmd = program.command('sources').description('git app sources: add a repository, check for commits, toggle redeploy-on-commit');
  sourcesCmd.action(async () => {
    const { items } = await client().get<{ items: PackageSourceDto[] }>('/v1/package-sources');
    out(items, () =>
      items.length
        ? table([
            ['APP', 'REPOSITORY', 'BRANCH', 'COMMIT', 'SIGN-IN', 'REDEPLOY', 'STATE'],
            ...items.map((s) => [s.packageId, s.url.replace(/^https:\/\//, ''), s.ref + (s.subpath ? ` (${s.subpath})` : ''), s.pinnedCommit?.slice(0, 12) ?? '-', s.account ? `github ${s.account.login}` : s.hasToken ? 'token' : '-', s.autoRedeploy ? 'on commit' : 'manual', s.note ? `⚠ ${s.note}` : s.updateAvailable ? 'new commit seen' : 'up to date']),
          ])
        : 'No git sources. Add one with: harbor sources add https://github.com/you/your-app',
    );
  });
  sourcesCmd
    .command('add <url>')
    .description('fetch the repository, import its harbor/ folder as a package (services may build from source)')
    .option('--branch <ref>', 'branch to follow', 'main')
    .option('--path <subpath>', 'folder inside the repository that holds the app')
    .option('--auto-redeploy', 'deploy new commits automatically (failed deployments roll back)', false)
    .option('--token-stdin', 'private repository: read an access token from stdin (GitHub: a fine-grained token for this repository, Contents: read-only)', false)
    .option('--github <login>', 'read the repository through this signed-in GitHub account (harbor github sign-in)')
    .action(async (url: string, opts: { branch: string; path?: string; autoRedeploy: boolean; tokenStdin: boolean; github?: string }) => {
      if (opts.github && opts.tokenStdin) throw new HarborError('INVALID_REQUEST', 'use --github or --token-stdin, not both');
      const accountId = opts.github ? (await githubAccount(opts.github)).id : undefined;
      const token = opts.tokenStdin ? await readTokenStdin() : undefined;
      const r = await client().post<AddSourceResult>('/v1/package-sources', { url, ref: opts.branch, ...(opts.path ? { subpath: opts.path } : {}), autoRedeploy: opts.autoRedeploy, ...(token ? { token } : {}), ...(accountId ? { accountId } : {}) });
      out(r, () =>
        [
          `${r.import.item.name} (${r.import.item.id}) revision ${r.import.item.revision} imported from ${r.source.url}@${r.source.pinnedCommit?.slice(0, 12)}.`,
          ...r.import.pinned.map((p) => `  pinned ${p.service}: ${p.from} -> ${p.to}`),
          ...r.import.notes.map((n) => `  note: ${n}`),
          r.source.autoRedeploy ? '  new commits deploy automatically (a failed deployment rolls back).' : `  new commits only notify; redeploy with: harbor update <instance> after a check.`,
          `Install with: harbor install ${r.import.item.id}`,
        ].join('\n'),
      );
    });
  sourcesCmd
    .command('check <app-id>')
    .description('fetch the branch head now; a newer commit becomes an update for installed apps')
    .action(async (appId: string) => {
      const { items } = await client().get<{ items: PackageSourceDto[] }>('/v1/package-sources');
      const s = items.find((x) => x.packageId === appId);
      if (!s) throw new HarborError('NOT_FOUND', `no source for app ${appId}`);
      const r = await client().post<PackageSourceDto>(`/v1/package-sources/${s.id}/check`, {});
      out(r, () => (r.note ? `Checked: ${r.note}` : r.pinnedCommit === s.pinnedCommit ? `Up to date at ${r.pinnedCommit?.slice(0, 12)}.` : `Imported commit ${r.pinnedCommit?.slice(0, 12)} as a new revision; installed apps now show an update.`));
    });
  sourcesCmd
    .command('redeploy <app-id> <on|off>')
    .description('toggle redeploy-on-commit for the source of this app')
    .action(async (appId: string, mode: string) => {
      if (mode !== 'on' && mode !== 'off') throw new HarborError('INVALID_REQUEST', 'use on or off');
      const { items } = await client().get<{ items: PackageSourceDto[] }>('/v1/package-sources');
      const s = items.find((x) => x.packageId === appId);
      if (!s) throw new HarborError('NOT_FOUND', `no source for app ${appId}`);
      const r = await client().post<PackageSourceDto>(`/v1/package-sources/${s.id}/auto-redeploy`, { enabled: mode === 'on' }, {}, 'PUT');
      out(r, () => `Redeploy-on-commit is ${r.autoRedeploy ? 'on' : 'off'} for ${appId}.`);
    });
  // Decision 222: follow another branch without forgetting the source (its token and redeploy switch stay).
  sourcesCmd
    .command('branch <app-id> <branch>')
    .description('follow another branch of the same repository; the access token and redeploy switch stay')
    .action(async (appId: string, branch: string) => {
      const { items } = await client().get<{ items: PackageSourceDto[] }>('/v1/package-sources');
      const s = items.find((x) => x.packageId === appId);
      if (!s) throw new HarborError('NOT_FOUND', `no source for app ${appId}`);
      const r = await client().post<PackageSourceDto>(`/v1/package-sources/${s.id}/ref`, { ref: branch }, {}, 'PUT');
      out(r, () => (r.ref === s.ref ? `${appId} already follows ${r.ref}.` : r.pinnedCommit === s.pinnedCommit ? `${appId} now follows ${r.ref}, at the same commit ${r.pinnedCommit?.slice(0, 12)}.` : `${appId} now follows ${r.ref}; commit ${r.pinnedCommit?.slice(0, 12)} was imported as a new revision, so installed apps show an update.`));
    });
  // Decision 211: replace an expired/rotated token (tried against the branch before it is stored) or remove it.
  sourcesCmd
    .command('token <app-id>')
    .description('replace (--token-stdin) or remove (--clear) the access token of a private repository source')
    .option('--token-stdin', 'read the new access token from stdin', false)
    .option('--clear', 'remove the stored token (later checks go without one)', false)
    .action(async (appId: string, opts: { tokenStdin: boolean; clear: boolean }) => {
      if (opts.tokenStdin === opts.clear) throw new HarborError('INVALID_REQUEST', 'use exactly one of --token-stdin or --clear', { nextAction: `For example: ${PRODUCT.cliName} sources token ${appId} --token-stdin < token.txt` });
      const { items } = await client().get<{ items: PackageSourceDto[] }>('/v1/package-sources');
      const s = items.find((x) => x.packageId === appId);
      if (!s) throw new HarborError('NOT_FOUND', `no source for app ${appId}`);
      if (opts.clear) {
        await client().delete(`/v1/package-sources/${s.id}/token`);
        return out({ packageId: appId, hasToken: false }, () => `Removed the access token of ${appId}; later checks go without one.`);
      }
      const r = await client().post<PackageSourceDto>(`/v1/package-sources/${s.id}/token`, { token: await readTokenStdin() }, {}, 'PUT');
      out(r, () => `The repository accepted the new token; ${appId} is checked with it from now on.`);
    });
  // Decision 226: read a source through a signed-in GitHub account (its own token goes), or stop.
  sourcesCmd
    .command('account <app-id> [login]')
    .description('read the source through a signed-in GitHub account (its own access token is removed), or --clear')
    .option('--clear', 'stop reading it through a GitHub account', false)
    .action(async (appId: string, login: string | undefined, opts: { clear: boolean }) => {
      if (Boolean(login) === opts.clear) throw new HarborError('INVALID_REQUEST', 'give a GitHub login or --clear', { nextAction: `For example: ${PRODUCT.cliName} sources account ${appId} octocat` });
      const { items } = await client().get<{ items: PackageSourceDto[] }>('/v1/package-sources');
      const s = items.find((x) => x.packageId === appId);
      if (!s) throw new HarborError('NOT_FOUND', `no source for app ${appId}`);
      const accountId = login ? (await githubAccount(login)).id : null;
      const r = await client().post<PackageSourceDto>(`/v1/package-sources/${s.id}/account`, { accountId }, {}, 'PUT');
      out(r, () => (r.account ? `${appId} is read through the GitHub account ${r.account.login} from now on.` : `${appId} is no longer read through a GitHub account.`));
    });
  sourcesCmd
    .command('remove <app-id>')
    .description('forget the repository link and its access token (the package and installed apps stay)')
    .action(async (appId: string) => {
      const { items } = await client().get<{ items: PackageSourceDto[] }>('/v1/package-sources');
      const s = items.find((x) => x.packageId === appId);
      if (!s) throw new HarborError('NOT_FOUND', `no source for app ${appId}`);
      await client().delete(`/v1/package-sources/${s.id}`);
      out({ removed: appId }, () => `Removed the source of ${appId}${s.hasToken ? ' and its access token' : ''}; the package and installed apps stay.`);
    });

  const githubCmd = program.command('github').description('GitHub accounts: sign in, list repositories and branches, check a branch for a Harbor app');
  githubCmd.action(async () => {
    const r = await client().get<GithubAccountsDto>('/v1/github/accounts');
    out(r, () =>
      [
        r.items.length ? table([['ACCOUNT', 'ADDED', 'USED BY'], ...r.items.map((a) => [a.login, a.addedAt.slice(0, 10), a.usedBy.join(', ') || '-'])]) : `No GitHub accounts. Add one with: ${PRODUCT.cliName} github sign-in`,
        ...(r.installUrl ? [`Give the Harbor app more repositories at ${r.installUrl}`] : []),
      ].join('\n'),
    );
  });
  githubCmd
    .command('sign-in')
    .description('sign in to a GitHub account: open the address Harbor prints (or, with --code, type a code at github.com/login/device)')
    .option('--code', 'sign in with a code typed at github.com/login/device instead of the getharbor.app relay', false)
    .action(async (opts: { code: boolean }) => {
      const api = client();
      let r = await api.post<GithubSignInDto>('/v1/github/sign-in', opts.code ? { method: 'device' } : {});
      if (!globals().json)
        process.stdout.write(
          `${r.method === 'relay' ? `Open this address, approve Harbor App Manager, then press Connect:\n  ${r.authorizeUrl}${r.matchCode ? `\nBefore Connect, check that the page shows this code: ${r.matchCode}` : ''}` : `Open ${r.verificationUri} and type the code ${r.userCode}`}\nWaiting for GitHub (Ctrl-C to stop)…\n`,
        );
      while (r.state === 'pending') {
        await new Promise((res) => setTimeout(res, Math.max(1, r.intervalSeconds) * 1000));
        r = await api.get<GithubSignInDto>(`/v1/github/sign-in/${r.id}`);
      }
      if (r.state !== 'done') throw new HarborError('OPERATION_FAILED', r.state === 'denied' ? 'the sign-in was cancelled on GitHub' : r.state === 'expired' ? 'the code expired before it was typed' : (r.error ?? 'the GitHub sign-in failed'), { nextAction: `Start again: ${PRODUCT.cliName} github sign-in` });
      out(r, () => `Signed in to GitHub as ${r.account!.login}.`);
    });
  githubCmd
    .command('repos <login>')
    .description('the repositories this account gave the Harbor GitHub App')
    .action(async (login: string) => {
      const a = await githubAccount(login);
      const { items } = await client().get<{ items: GithubRepoDto[] }>(`/v1/github/accounts/${a.id}/repositories`);
      out(items, () => (items.length ? table([['REPOSITORY', 'VISIBILITY', 'DEFAULT BRANCH', 'HARBOR APP'], ...items.map((x) => [x.fullName, x.private ? 'private' : 'public', x.defaultBranch, x.harborApp === null ? '?' : x.harborApp ? 'yes' : '-'])]) : `${a.login} gave the Harbor app no repositories yet.`));
    });
  githubCmd
    .command('branches <login> <owner/name>')
    .description('the branches of one repository')
    .action(async (login: string, repo: string) => {
      const a = await githubAccount(login);
      const { items } = await client().get<{ items: string[] }>(`/v1/github/accounts/${a.id}/branches?repo=${encodeURIComponent(repo)}`);
      out(items, () => items.join('\n'));
    });
  githubCmd
    .command('check <login> <owner/name>')
    .description('whether a branch holds a Harbor app (every harbor/ folder, manifest read; nothing is imported)')
    .option('--branch <ref>', 'branch to look at', 'main')
    .action(async (login: string, repo: string, opts: { branch: string }) => {
      const a = await githubAccount(login);
      const r = await client().get<GithubCheckDto>(`/v1/github/accounts/${a.id}/check?repo=${encodeURIComponent(repo)}&branch=${encodeURIComponent(opts.branch)}`);
      out(r, () =>
        r.apps.length
          ? table([['FOLDER', 'APP', 'VERSION', 'STATE'], ...r.apps.map((x) => [x.folder || '(root)', x.name ? `${x.name} (${x.id})` : '-', x.version ?? '-', x.problem ?? 'ready'])])
          : `${repo}@${opts.branch} has no harbor/ folder.${r.truncated ? ' (GitHub cut the file list short.)' : ''}`,
      );
    });
  githubCmd
    .command('remove <login>')
    .description('forget a GitHub account (refused while a source uses it); revoke the app on GitHub to end it there')
    .action(async (login: string) => {
      const a = await githubAccount(login);
      await client().delete(`/v1/github/accounts/${a.id}`);
      out({ removed: a.login }, () => `Forgot ${a.login}. To end the sign-in on GitHub too: Settings → Applications → Harbor App Manager → Revoke.`);
    });
}
