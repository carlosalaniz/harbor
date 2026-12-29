import type { CatalogItemDto, InstanceSummary, PackageSourceDto } from '../../../src/contracts/api';

// App Store → Your own apps, "From a repository". Preview switches:
//   (none)          no repository yet
//   ?repos=many     eleven invented apps, two GitHub ones still on a pasted token, a GitHub account signed in
//   ?repos=signin   the same with no GitHub account
export function mockReposMode(): 'many' | 'signin' | null {
  const m = typeof window !== 'undefined' ? new URLSearchParams(window.location.search).get('repos') : null;
  return m === 'many' || m === 'signin' ? m : null;
}

type Kind = 'ok' | 'new' | 'broken' | 'refused' | 'not-installed';
const REPOS: { id: string; name: string; url: string; ref?: string; subpath?: string; auth: 'account' | 'token' | 'none'; auto?: boolean; kind?: Kind; min: number }[] = [
  { id: 'tide-table', name: 'Tide Table', url: 'https://github.com/example/tide-table', auth: 'account', min: 4 },
  { id: 'seed-library', name: 'Seed Library', url: 'https://github.com/example/seed-library', auth: 'account', auto: true, min: 4 },
  { id: 'choir-notes', name: 'Choir Notes', url: 'https://github.com/example/choir-notes', auth: 'token', min: 4 },
  { id: 'bike-log', name: 'Bike Log', url: 'https://github.com/example/bike-log', ref: 'release/2.x', auth: 'account', kind: 'new', min: 5 },
  { id: 'recipe-box', name: 'Recipe Box', url: 'https://github.com/example-kitchen/recipe-box-next', auth: 'token', auto: true, min: 5 },
  { id: 'recipe-box-admin', name: 'Recipe Box Admin', url: 'https://github.com/example-kitchen/recipe-box-next', subpath: 'tools/admin', auth: 'account', kind: 'not-installed', min: 5 },
  { id: 'star-map', name: 'Star Map', url: 'https://github.com/example/star-map', ref: 'next', auth: 'account', kind: 'broken', min: 6 },
  { id: 'garden-watch', name: 'Garden Watch', url: 'https://git.example.org/home/garden-watch', auth: 'token', min: 6 },
  { id: 'paper-route', name: 'Paper Route', url: 'https://github.com/example/paper-route', auth: 'none', min: 7 },
  { id: 'kite-club', name: 'Kite Club', url: 'https://github.com/example-kites/club', auth: 'account', auto: true, kind: 'refused', min: 7 },
  { id: 'map-room', name: 'Map Room', url: 'https://github.com/example/map-room', auth: 'account', min: 8 },
];
export const MOCK_LOGIN = 'example';

export function mockSources(): PackageSourceDto[] {
  const mode = mockReposMode();
  if (!mode) return [];
  return REPOS.map((r, i) => {
    const commit = (n: number) => ((i + 3) * 7_919_317 * n).toString(16).padStart(8, 'a').repeat(5).slice(0, 40);
    const auth = mode === 'signin' && r.auth === 'account' ? 'token' : r.auth;
    return {
      id: `src-${r.id}`,
      kind: 'git',
      url: r.url,
      ref: r.ref ?? 'main',
      subpath: r.subpath ?? null,
      packageId: r.id,
      pinnedCommit: commit(1),
      lastSeenCommit: r.kind === 'broken' ? commit(2) : commit(1),
      autoRedeploy: r.auto ?? false,
      createdAt: '2026-12-01T10:00:00Z',
      checkedAt: new Date(Date.now() - r.min * 60_000).toISOString(),
      note: r.kind === 'broken' ? `commit ${commit(2).slice(0, 12)} was not imported: harbor/manifest.yaml, line 7: release.revision is missing` : r.kind === 'refused' && auth === 'account' ? `GitHub refused the sign-in of ${MOCK_LOGIN} for this repository` : null,
      updateAvailable: r.kind === 'broken',
      hasToken: auth === 'token',
      account: auth === 'account' ? { id: 'gh-example', login: MOCK_LOGIN } : null,
    };
  });
}

export function mockRepoApps(like: CatalogItemDto): CatalogItemDto[] {
  if (!mockReposMode()) return [];
  return REPOS.map((r) => ({ ...like, id: r.id, name: r.name, description: `${r.name}, an app of your own`, origin: 'local', presentation: { ...like.presentation, tagline: `${r.name}, an app of your own`, category: 'developer', icon: null } }));
}

export function mockRepoInstances(like: InstanceSummary): InstanceSummary[] {
  if (!mockReposMode()) return [];
  return REPOS.filter((r) => r.kind !== 'not-installed').map((r) => ({ ...like, id: `inst-${r.id}`, installState: 'installed', runtime: 'running', readiness: 'healthy', recovery: null, name: r.id, packageId: r.id, packageName: r.name, displayName: null, updateAvailable: r.kind === 'new' ? { revision: '2', version: '1.1', releaseNotes: null } : null }));
}
