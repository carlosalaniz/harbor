// Who can reach an app, in the words of the install page. The install page and the review say the same thing (#60).
export interface Reach {
  home: boolean; // devices on the home network
  tailscale: boolean;
  internet: boolean; // one of the operator's domains
}

export function reachText(r: Reach): string {
  const base = r.home ? 'Your home network' : 'This machine';
  if (r.internet) return r.tailscale ? `${base}, Tailscale and the internet` : `${base} and the internet`;
  if (r.tailscale) return `${base} and Tailscale`;
  return r.home ? base : 'Only you, on this machine';
}

// ---- Settings → Who can reach my apps (#62): what one app's addresses mean, in the same words.
interface AppShape {
  installState: string;
  runtime: string;
  endpoints: { urls: { lan?: string; lanSecure?: string; tailnet?: string; public?: string; proxy?: string } }[];
  ports: unknown[]; // fixed ports, open on every network of this machine (a VPN server)
  login?: { on: boolean; ownLogin: boolean; open: string[] };
}
interface AddressShape {
  via: 'tailnet' | 'public' | 'proxy';
  state: string;
}

export function appReach(app: AppShape, addresses: AddressShape[], lanOn: boolean): Reach {
  const any = (key: 'lan' | 'lanSecure' | 'tailnet' | 'public' | 'proxy') => app.endpoints.some((e) => Boolean(e.urls[key]));
  return {
    home: any('lan') || any('lanSecure') || (lanOn && app.ports.length > 0),
    tailscale: any('tailnet') || addresses.some((a) => a.via === 'tailnet'),
    internet: any('public') || any('proxy') || addresses.some((a) => a.via !== 'tailnet'),
  };
}

// Widest first: what the internet can open is what a person looks for.
export const reachWidth = (r: Reach): number => (r.internet ? 4 : 0) + (r.tailscale ? 2 : 0) + (r.home ? 1 : 0);

// What stands between a visitor and the app. ask = nothing Harbor knows of, and others can reach it.
export function loginText(login: AppShape['login'], r: Reach): { text: string; ask: boolean } {
  if (login?.on) return { text: login.open.length ? `Harbor asks for this app's password first (not at ${login.open.join(', ')}).` : "Harbor asks for this app's password first.", ask: false };
  if (login?.ownLogin) return { text: 'The app asks for its own login.', ask: false };
  return { text: 'No password from Harbor. Anyone who reaches it can open it, unless the app has a login of its own.', ask: reachWidth(r) > 0 };
}

// Null when the app answers now.
export function closedText(app: Pick<AppShape, 'installState' | 'runtime'>): string | null {
  if (app.installState === 'installing') return 'Installing: nobody can open it yet.';
  if (app.installState !== 'installed') return 'It needs your attention. Its addresses may not work.';
  if (app.runtime === 'running') return null;
  return 'Not running now: nobody can open it until it starts.';
}
