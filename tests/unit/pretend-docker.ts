// A pretend `docker` program for `harbor packages try` (issue #75), behind the fake spawn of fake-transport.ts: it records every
// command and keeps the containers, networks, volumes and images a real one would have. A started app answers on its port over
// real loopback HTTP. It shows what is asked of Docker, never that a real Docker does it.
import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { fakeSpawn, type ChildScript } from './fake-transport.js';

interface Thing {
  kind: 'container' | 'network' | 'volume' | 'image';
  name: string;
  labels: Record<string, string>;
}
export interface TryService {
  image: string;
  platform: string;
  labels: Record<string, string>;
  environment?: Record<string, string>;
  ports?: { published: string; host_ip: string }[];
  [key: string]: unknown;
}
export interface TryModel {
  name: string;
  services: Record<string, TryService>;
  networks: { default: { name: string; labels: Record<string, string> } };
  volumes?: Record<string, { name: string; external: boolean }>;
}

export class PretendDocker {
  things: Thing[] = [];
  images = new Map<string, string>(); // on this computer: name → kind of processor
  registry = new Map<string, string>([['nginx:1.28-alpine', 'linux/amd64']]);
  info: Record<string, unknown> | null = { OSType: 'linux', Architecture: 'x86_64', NCPU: 8, MemTotal: 16 * 1024 ** 3 };
  multi = false; // the images on this computer came under a tag for several kinds of processor
  oldDocker = false; // `docker image inspect` without --platform (before Docker 28)
  host = 'unix:///var/run/docker.sock';
  status = 200;
  model: TryModel | null = null; // the last Compose file it got
  /** Answers instead of the pretend Docker, for a failure. */
  instead: (args: string) => ChildScript | undefined = () => undefined;
  /** Runs before a command is answered. */
  before: (args: string) => void = () => undefined;
  private servers: Server[] = [];
  private readonly fake = fakeSpawn((_file, args) => this.answer(args));
  readonly spawn = this.fake.spawn;

  get calls() {
    return this.fake.calls;
  }
  /** What was asked, one line per command. */
  said(): string[] {
    return this.calls.map((c) => c.args.join(' '));
  }
  names(): string[] {
    return this.things.map((t) => t.name).sort();
  }
  async close(): Promise<void> {
    for (const s of this.servers.splice(0)) await new Promise((done) => (s.closeAllConnections(), s.close(done)));
  }

  private answer(args: string[]): ChildScript {
    const line = args.join(' ');
    this.before(line);
    const other = this.instead(line);
    if (other) return other;
    const sub = args[0] === 'compose' && args.includes('--file') ? args[args.indexOf('--file') + 2]! : null;
    if (sub) return this.compose(sub, args);
    if (line.startsWith('context inspect')) return { stdout: `${this.host}\n` };
    if (args[0] === 'info') return this.info ? { stdout: JSON.stringify(this.info) } : { code: 1, stderr: 'Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?\n' };
    if (line === 'compose version --short') return { stdout: '2.40.0\n' };
    if (line.startsWith('image inspect')) {
      // as Docker 29 answers: a tag for several kinds of processor has no kind of its own, until one is asked for
      const kind = this.images.get(args.at(-1)!);
      if (!kind) return { code: 1, stderr: 'No such image\n' };
      if (args.includes('--platform') && this.oldDocker) return { code: 125, stderr: 'unknown flag: --platform\n' };
      if (args.includes('--platform')) return { stdout: `${kind === args[args.indexOf('--platform') + 1] ? kind : '/'}\n` };
      return { stdout: `${this.multi ? '/' : kind}\n` };
    }
    if (args[0] === 'pull') {
      if (this.registry.get(args.at(-1)!) !== 'linux/amd64') return { code: 1 };
      this.images.set(args.at(-1)!, 'linux/amd64');
      return {};
    }
    if (args[0] === 'build') return this.make('image', args[args.indexOf('--tag') + 1]!, args);
    if (line.startsWith('volume create')) return this.make('volume', args.at(-1)!, args);
    if (line.startsWith('network inspect')) return { stdout: '172.30.0.1 \n' };
    const kind = args[0] === 'ps' || args[0] === 'rm' ? 'container' : (args[0] as Thing['kind']);
    if (args[0] === 'ps' || args[1] === 'ls') {
      const [key, value] = args[args.indexOf('--filter') + 1]!.replace(/^label=/, '').split('=') as [string, string];
      return { stdout: this.things.filter((t) => t.kind === kind && t.labels[key] === value).map((t) => `${t.name}\n`).join('') };
    }
    if (args[0] === 'rm' || args[1] === 'rm') {
      this.things = this.things.filter((t) => t.kind !== kind || !args.includes(t.name));
      return {};
    }
    throw new Error(`the pretend docker does not know: ${line}`);
  }

  private make(kind: Thing['kind'], name: string, args: string[]): ChildScript {
    const labels = args.flatMap((a, i) => (args[i - 1] === '--label' ? [a.split('=') as [string, string]] : []));
    this.things.push({ kind, name, labels: Object.fromEntries(labels) });
    return {};
  }

  private compose(sub: string, args: string[]): ChildScript {
    if (sub === 'up') {
      const model = (this.model = JSON.parse(readFileSync(args[args.indexOf('--file') + 1]!, 'utf8')) as TryModel);
      this.things.push({ kind: 'network', name: model.networks.default.name, labels: model.networks.default.labels });
      for (const [service, def] of Object.entries(model.services)) {
        this.things.push({ kind: 'container', name: `${model.name}-${service}-1`, labels: def.labels });
        for (const p of def.ports ?? []) this.servers.push(createServer((_q, a) => void a.writeHead(this.status).end('hello')).listen(Number(p.published), p.host_ip));
      }
      return {};
    }
    if (sub === 'logs' && args.includes('--follow')) return { hang: true };
    if (sub === 'ps') return { stdout: 'abc\n' };
    return {};
  }
}
