import type { ExposureDto, InstanceSummary, SystemDto } from '../../../src/contracts/api';

// ?apps=many: a home that has been in use for a while (21 apps, LAN with https), for the page Who can open my apps.
export const manyApps = (): boolean => typeof window !== 'undefined' && new URLSearchParams(window.location.search).get('apps') === 'many';

type Own = NonNullable<InstanceSummary['access']>['ownLogin'];
type Net = 'tailnet' | 'public' | 'proxy';
interface Seed {
  id: string;
  name: string;
  own: Own;
  password?: true;
  stopped?: true;
  at?: { via: Net; host?: string; main?: true; basic?: true; bad?: string; pending?: true }[];
}
const TS = 'harbor.example.ts.net';
const tail = { via: 'tailnet' as const };
const APPS: Seed[] = [
  { id: 'nextcloud', name: 'Nextcloud', own: 'account', at: [tail, { via: 'public', host: 'cloud.example.com', main: true }, { via: 'public', host: 'files.example.com' }] },
  { id: 'immich', name: 'Immich', own: 'first-visitor', at: [tail, { via: 'public', host: 'photos.example.org', bad: 'not reachable: getaddrinfo ENOTFOUND photos.example.org' }] },
  { id: 'vaultwarden', name: 'Vaultwarden', own: 'account', at: [tail] },
  { id: 'jellyfin', name: 'Jellyfin', own: 'first-visitor', at: [tail, { via: 'public', host: 'movies.example.com' }] },
  { id: 'paperless-ngx', name: 'Paperless-ngx', own: 'account', at: [tail] },
  { id: 'excalidraw', name: 'Excalidraw', own: 'none', at: [{ via: 'public', host: 'draw.example.com', basic: true }] },
  { id: 'bentopdf', name: 'BentoPDF', own: 'none', password: true, at: [tail] },
  { id: 'n8n', name: 'n8n', own: 'first-visitor', at: [tail, { via: 'proxy', host: 'automations.example.net' }] },
  { id: 'memos', name: 'Memos', own: 'first-visitor' },
  { id: 'freshrss', name: 'FreshRSS', own: 'account', at: [tail] },
  { id: 'actual', name: 'Actual Budget', own: 'account', at: [tail] },
  { id: 'homarr', name: 'Homarr', own: 'account' },
  { id: 'ollama', name: 'Ollama', own: 'none', password: true },
  { id: 'open-webui', name: 'Open WebUI', own: 'first-visitor', at: [tail] },
  { id: 'uptime-kuma', name: 'Uptime Kuma', own: 'first-visitor', at: [{ via: 'public', host: 'status.example.com', pending: true }] },
  { id: 'stirling-pdf', name: 'Stirling PDF', own: 'optional' },
  { id: 'gitea', name: 'Gitea', own: 'account', at: [tail, { via: 'public', host: 'git.example.com' }] },
  { id: 'syncthing', name: 'Syncthing', own: 'optional', password: true },
  { id: 'audiobookshelf', name: 'Audiobookshelf', own: 'account', stopped: true },
  { id: 'mealie', name: 'Mealie', own: 'account', at: [tail] },
  { id: 'my-notes', name: 'My notes', own: 'unknown', at: [{ via: 'public', host: 'notes.example.com' }] },
];

export function manyInstances(like: InstanceSummary): InstanceSummary[] {
  return APPS.map((a, n) => {
    const port = 18080 + n;
    return {
      ...like,
      id: `inst-${a.id}`,
      name: a.id,
      packageId: a.id,
      packageName: a.name,
      displayName: null,
      customIcon: null,
      desired: a.stopped ? 'stopped' : 'running',
      runtime: a.stopped ? 'stopped' : 'running',
      readiness: a.stopped ? 'unknown' : 'healthy',
      endpoints: [{ id: 'web', containerPort: 80, hostPort: port, browserUrl: `http://localhost:${port}`, urls: { loopback: `http://localhost:${port}`, lan: `http://harbor.local:${port}`, lanSecure: `https://harbor.local:${port + 20000}` }, primary: 'loopback' }],
      login: { on: Boolean(a.password), locked: null, hasPassword: Boolean(a.password), endpoints: ['web'], open: [], ownLogin: a.own === 'account' || a.own === 'first-visitor' },
      access: { ownLogin: a.own, askByDefault: a.own === 'none', keepPrivate: false },
    };
  });
}

export function manyExposures(): ExposureDto[] {
  return APPS.flatMap((a, n) =>
    (a.at ?? []).map((x, i) => {
      const port = x.host ? 443 : 18999 - n;
      const hostname = x.host ?? TS;
      return { id: `exp-${a.id}-${i}`, instanceId: `inst-${a.id}`, instanceName: a.id, endpointId: 'web', via: x.via, url: `https://${hostname}${x.host ? '' : `:${port}`}/`, hostname, port, protection: x.basic ? ('basic' as const) : ('none' as const), state: x.bad ? ('degraded' as const) : x.pending ? ('pending' as const) : ('active' as const), observedAt: new Date(Date.now() - 5 * 60_000).toISOString(), note: x.bad ?? null, isPrimary: Boolean(x.main) };
    }),
  );
}

export function manySystem(s: SystemDto): SystemDto {
  return { ...s, lan: { enabled: true, url: 'http://harbor.local' }, network: { https: { ...s.network.https, enabled: true, url: 'https://harbor.local/' } } };
}
