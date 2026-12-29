import { isIP, isIPv6 } from 'node:net';

// #65: takes private details out of text that a person will paste in public (`harbor diagnostics`). PURE.
// Two nets: the values this Harbor knows (its user, apps, domains, folders …) and patterns for what it does not know
// (addresses, repositories, paths, keys). The same value always gets the same label ([app-1], [ip-2]), so a reader can
// still follow one thing through the log. When in doubt it masks: a masked file name costs a question, a leak stays.

export type PrivateKind = 'user' | 'host' | 'domain' | 'app' | 'own-app' | 'repository' | 'folder' | 'name' | 'installation';
export interface PrivateValue {
  kind: PrivateKind;
  value: string;
}

// Services Harbor itself talks to: the host says what failed and nothing about the person. What follows it is masked.
const PUBLIC_HOSTS = new Set([
  'github.com', 'api.github.com', 'raw.githubusercontent.com', 'objects.githubusercontent.com', 'release-assets.githubusercontent.com', 'getharbor.app',
  'docker.io', 'index.docker.io', 'registry-1.docker.io', 'auth.docker.io', 'hub.docker.com', 'download.docker.com', 'ghcr.io', 'quay.io', 'lscr.io', 'codeberg.org', 'gcr.io', 'mcr.microsoft.com', 'gitlab.com', 'bitbucket.org',
  'pkgs.tailscale.com', 'login.tailscale.com', 'controlplane.tailscale.com', 'log.tailscale.com', 'dl.cloudsmith.io', 'acme-v02.api.letsencrypt.org', 'acme.zerossl.com',
  'api.wikimedia.org', 'upload.wikimedia.org', 'thumb.wikimedia.org', 'www.bing.com', 'www.reddit.com', 'oauth.reddit.com', 'api4.ipify.org', 'api6.ipify.org', 'download.db-ip.com', 'ntfy.sh',
  'harbor.local', // the installer's default name for every machine
]);
const HARBOR_REPO = /^https:\/\/(?:github\.com|api\.github\.com\/repos|raw\.githubusercontent\.com)\/carlosalaniz\/harbor(?:-apps)?(?=[/?#.]|$)/i;
// words that are the same on every Harbor: masking them would say nothing and make the log unreadable
const COMMON = new Set(['harbor', 'admin', 'root', 'localhost', 'ubuntu', 'debian', 'main', 'master', 'docker']);
// last parts that mean "a file or a unit", not a domain
const FILE_ENDINGS = new Set(
  'yaml yml json jsonc js mjs cjs ts tsx css html svg png jpg jpeg webp gif txt log db sqlite service socket timer mount automount target slice scope path sock pid lock conf cfg ini env key pem crt cer csr sig pub gpg asc list sources rules toml xml csv bak tmp old new img iso bin so gz tgz tar bz xz zst deb nft bz2 state meta'.split(' '),
);
const SYSTEM_PATH = /^\/(?:etc|usr|bin|sbin|lib|lib64|run|proc|sys|boot|opt\/harbor|var\/lib\/(?:harbor|docker|containerd)|var\/run|var\/log|v1|healthz|dev(?!\/disk\/by-))(?:\/|$)/;
const PATH_ROOTS = ['/srv/harbor', '/srv', '/mnt', '/media', '/home', '/Users', '/root', '/var', '/opt', '/tmp', '/dev/disk', '~'];

const SECRET_NAME = String.raw`[\w.-]*(?:password|passwd|passphrase|secret|token|api[-_]?key|access[-_]?key|auth[-_]?key|private[-_]?key|recovery[-_]?key|credentials?|cookie|setup[-_]?code)[\w-]*`;
const SECRET_KEY_RE = new RegExp(`^${SECRET_NAME}$`, 'i');
const SECRET_PAIR_RE = new RegExp(String.raw`((["']?)${SECRET_NAME}\2\s*[:=]\s*)("(?:[^"\\]|\\.)*"|'[^']*'|[^\s,;&}\]]+)`, 'gi');

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// Labels travel through the later steps as one private-use character each, so no step can touch a label again.
const SLOT_BASE = 0xf0000;
const SLOTS = '\\u{F0000}-\\u{FFFFD}';
const SLOT_RE = new RegExp(`[${SLOTS}]`, 'gu');

export class Redactor {
  private readonly labels = new Map<string, string>();
  private readonly counts = new Map<string, number>();
  private readonly slots: string[] = [];
  private readonly slotOf = new Map<string, string>();
  // folders, repositories and domains contain dots and slashes: they go before the patterns that cut at those
  private readonly early: { re: RegExp; to: (tail: string) => string }[] = [];
  private readonly late: { re: RegExp; label: string }[] = [];

  constructor(known: PrivateValue[]) {
    const seen = new Set<string>();
    const values = known
      .map((k) => ({ kind: k.kind, value: k.value.trim() }))
      .filter((k) => [...k.value].length >= 2 && !COMMON.has(k.value.toLowerCase()) && !PUBLIC_HOSTS.has(k.value.toLowerCase()))
      .sort((a, b) => b.value.length - a.value.length);
    for (const { kind, value } of values) {
      if (seen.has(value.toLowerCase())) continue;
      seen.add(value.toLowerCase());
      if (kind === 'folder' && value.startsWith('/')) {
        if (value === '/' || SYSTEM_PATH.test(value)) continue;
        const label = this.maskPath(value);
        this.early.push({ re: new RegExp(`(?<![\\p{L}\\p{N}])${esc(value)}(/[^\\s"'\`<>|,;:()\\[\\]{}]*)?(?![\\p{L}\\p{N}])`, 'giu'), to: (tail) => (tail ? `${label}${this.slot('/…')}` : label) });
        continue;
      }
      const label = this.label(kind, value);
      // as typed, in a URL, and with any separators: "Attic box" is also attic-box (a host name) and attic\x2dbox (a systemd unit)
      const words = value.split(/[^\p{L}\p{N}]+/u).filter(Boolean).map(esc);
      const forms = new Set([esc(value), esc(encodeURIComponent(value)), ...(words.length > 1 ? [words.join('(?:%20|\\\\x2d|[^\\p{L}\\p{N}]){1,3}')] : [])]);
      const re = new RegExp(`(?<![\\p{L}\\p{N}])(?:${[...forms].join('|')})(?![\\p{L}\\p{N}])`, 'giu');
      if (kind === 'domain' || kind === 'repository') this.early.push({ re, to: () => label });
      else this.late.push({ re, label });
    }
  }

  // Every string of a value; a field whose name says "password" and the like is masked whole. `plain`: field names with
  // a fixed vocabulary (states, times) that pass as they are.
  value<T>(v: T, plain: ReadonlySet<string> = new Set()): T {
    const walk = (x: unknown, key: string | null): unknown => {
      if (key !== null && plain.has(key)) return x;
      if (key !== null && SECRET_KEY_RE.test(key) && x !== null && typeof x !== 'boolean' && typeof x !== 'object') return '[secret]';
      if (typeof x === 'string') return this.text(x);
      if (Array.isArray(x)) return x.map((e) => walk(e, null));
      if (x && typeof x === 'object') return Object.fromEntries(Object.entries(x).map(([k, e]) => [this.text(k), walk(e, k)]));
      return x;
    };
    return walk(v, null) as T;
  }

  // One log line. Harbor's own lines are JSON (after the journal's prefix): read as JSON, so an escaped quote or letter
  // inside a name cannot hide it.
  line(l: string): string {
    const at = l.indexOf('{');
    if (at >= 0) {
      try {
        const doc = JSON.parse(l.slice(at)) as unknown;
        return this.text(l.slice(0, at)) + JSON.stringify(this.value(doc));
      } catch {
        /* not JSON: as text */
      }
    }
    return this.text(l);
  }

  text(input: string): string {
    let s = input.replace(SLOT_RE, '');
    const secret = this.slot('[secret]');
    // ---- secrets first, so nothing below can leave half of one
    s = s.replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, secret);
    s = s.replace(/(authorization["']?\s*[:=]\s*["']?)[^\n"']+/gi, `$1${secret}`);
    s = s.replace(/\b(bearer|basic)\s+[A-Za-z0-9+/._~=-]{6,}/gi, `$1 ${secret}`);
    s = s.replace(SECRET_PAIR_RE, (m, head: string, _q, v: string) => (/^["']?(?:true|false|null|undefined)["']?$/.test(v) ? m : head + secret));
    s = s.replace(/\beyJ[\w-]+\.[\w-]+(?:\.[\w-]*)?/g, secret);
    s = s.replace(/\b(?:gh[pousr]_|github_pat_|glpat-|xox[abpr]-|sk-|tskey-|hf_|tok-|AKIA)[A-Za-z0-9_-]{6,}/g, secret);
    s = s.replace(/(?<![A-Za-z0-9+/])[A-Za-z0-9+/]{43}=/g, secret); // a WireGuard key, 32 random bytes in base64
    s = s.replace(/(?<![\w-])[A-Za-z0-9_-]{24,}={0,2}(?![\w-])/g, (m) => (/[a-z]/.test(m) && /[A-Z]/.test(m) && /\d/.test(m) ? secret : m));
    s = s.replace(/(?<!sha256:)(?<![0-9A-Za-z])[0-9a-f]{32,}(?![0-9A-Za-z])/gi, this.slot('[long-code]'));
    // ---- addresses with a scheme, repositories, mail
    s = s.replace(/[a-z][a-z0-9+.-]{1,20}:\/\/[^\s"'<>`{}|\\^]+/gi, (m) => this.maskUrl(m));
    s = s.replace(/(?<![\w@./-])(?:[\w-]+\.)+[a-z]{2,}(?::\d+)?\/[^\s"'<>`{}|\\^]+/gi, (m) => {
      const host = m.slice(0, m.indexOf('/'));
      return FILE_ENDINGS.has(host.split('.').at(-1)!.toLowerCase()) ? m : `${this.maskHost(host)}/${this.slot('[path]')}`;
    });
    s = s.replace(/\b[\w.+-]+@[\w.-]+:[\w./~-]*[\w/~-]/g, (m) => (m.includes('@sha256:') || m.startsWith('harbor-') ? m : this.label('repository', m)));
    s = s.replace(/[^\s@"'<>()[\],;:=]+@[^\s@"'<>()[\],;:=]*[\p{L}\p{N}]/gu, (m) => {
      const domain = m.slice(m.indexOf('@') + 1);
      if (m.startsWith('harbor-') || domain.startsWith('sha256') || /^\d[\d.]*$/.test(domain) || FILE_ENDINGS.has(domain.split('.').at(-1)!.toLowerCase())) return m;
      return this.label('email', m);
    });
    s = s.replace(/(?<![\w./@-])(?:[\w.-]+(?::\d+)?\/)+[\w.-]+(?::\w[\w.-]*(?:@sha256:[0-9a-f]{64})?|@sha256:[0-9a-f]{64})/g, (m) => this.label('image', m));
    // ---- numbers of machines
    s = s.replace(/(?<![\w:-])(?:[0-9a-f]{2}[:-]){5}[0-9a-f]{2}(?![\w:-])/gi, (m) => this.label('mac', m));
    s = s.replace(/(?<![\w:.])(?:[0-9a-f]{0,4}:){2,7}(?:(?:\d{1,3}\.){3}\d{1,3}|[0-9a-f]{0,4})(?:%[\w.-]+)?(?![\w:])/gi, (m) => (isIPv6(m) ? this.maskIp(m) : m));
    s = s.replace(/(?<![0-9A-Za-z.])(?:\d{1,3}\.){3}\d{1,3}(?![0-9A-Za-z]|\.\d)/g, (m) => (isIP(m) ? this.maskIp(m) : m));
    // ---- what this Harbor knows, then any other path and domain
    for (const k of this.early) s = s.replace(k.re, (_m, tail: unknown) => k.to(typeof tail === 'string' ? tail : ''));
    s = s.replace(/(["'`])(~?\/(?:(?!\1)[^\n])*)\1/g, (_m, q: string, p: string) => `${q}${this.maskPath(p)}${q}`);
    s = s.replace(new RegExp(`(?<![\\w./~${SLOTS}])~?/(?!/)[^\\s"'\`<>|,;:=()\\[\\]{}${SLOTS}]+`, 'gu'), (m) => {
      const end = /[.!?]+$/.exec(m)?.[0] ?? '';
      return this.maskPath(end ? m.slice(0, -end.length) : m) + end;
    });
    s = s.replace(/(?<![\p{L}\p{N}_.-])(?:[\p{L}\p{N}_](?:[\p{L}\p{N}_-]*[\p{L}\p{N}_])?\.)+\p{L}[\p{L}\p{N}-]*[\p{L}\p{N}](?![\p{L}\p{N}_-])/gu, (m) => {
      const last = m.split('.').at(-1)!;
      // a file, a class or method name in an error, or one of Harbor's own Docker labels
      if (FILE_ENDINGS.has(last.toLowerCase()) || /[a-z][A-Z]/.test(last) || m.startsWith('io.harbor.')) return m;
      return this.maskHost(m);
    });
    s = s.replace(/(?<![0-9A-Za-z])\d{1,3}(?:-\d{1,3}){3}(?![0-9A-Za-z-])/g, (m) => (isIP(m.replace(/-/g, '.')) ? this.maskIp(m.replace(/-/g, '.')) : m));
    for (const k of this.late) s = s.replace(k.re, k.label);
    return s.replace(SLOT_RE, (c) => this.slots[c.codePointAt(0)! - SLOT_BASE] ?? '');
  }

  private slot(text: string): string {
    let c = this.slotOf.get(text);
    if (c === undefined) {
      c = String.fromCodePoint(SLOT_BASE + this.slots.length);
      this.slots.push(text);
      this.slotOf.set(text, c);
    }
    return c;
  }
  private label(kind: string, value: string): string {
    const key = `${kind} ${value.toLowerCase()}`;
    let c = this.labels.get(key);
    if (c === undefined) {
      const n = (this.counts.get(kind) ?? 0) + 1;
      this.counts.set(kind, n);
      c = this.slot(`[${kind}-${n}]`);
      this.labels.set(key, c);
    }
    return c;
  }

  private maskIp(ip: string): string {
    const bare = ip.toLowerCase().replace(/^::ffff:(?=\d+\.)/, '');
    return /^127\./.test(bare) || ['0.0.0.0', '::', '::1'].includes(bare) ? ip : this.label('ip', bare);
  }
  // host or host:port
  private maskHost(hostPort: string): string {
    const m = /^(\[[^\]]*\]|[^:]*)(:\d+)?$/.exec(hostPort);
    const host = (m?.[1] ?? hostPort).replace(/^\[|\]$/g, '').toLowerCase().replace(/\.$/, '');
    const port = m?.[2] ?? '';
    if (isIP(host)) {
      const ip = this.maskIp(host);
      return (ip === host && host.includes(':') ? `[${host}]` : ip) + port;
    }
    return (host === 'localhost' || PUBLIC_HOSTS.has(host) ? host : this.label('domain', host)) + port;
  }
  private maskUrl(raw: string): string {
    const end = /[.,;:!?)\]]+$/.exec(raw)?.[0] ?? '';
    const url = end ? raw.slice(0, -end.length) : raw;
    if (HARBOR_REPO.test(url)) return url.replace(/[?#].*$/, '') + end;
    const m = /^([a-z][a-z0-9+.-]*:\/\/)(?:[^/?#]*@)?([^/?#]*)(.*)$/i.exec(url);
    if (!m) return this.slot('[address]') + end;
    const rest = m[3]!;
    return `${m[1]!.toLowerCase()}${this.maskHost(m[2]!)}${rest === '' || rest === '/' ? rest : `/${this.slot('[path]')}`}${end}`;
  }
  private maskPath(p: string): string {
    const clean = p.replace(/(?<=.)\/+$/, '');
    if (clean === '/' || clean === '~' || SYSTEM_PATH.test(clean) || PATH_ROOTS.includes(clean)) return p;
    const root = PATH_ROOTS.find((r) => clean.startsWith(`${r}/`));
    return `${root ?? ''}/${this.label('folder', clean)}`;
  }
}
