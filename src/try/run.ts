// `harbor packages try <folder>` (issue #75): runs the app of a package folder on the author's own Docker, on this computer's
// own address only, until Ctrl+C. Everything it makes is removed at the end, also after an error; what a crashed try left
// behind is removed by the next one (src/try/cleanup.ts).
import { randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { browserUrlFor } from '../config.js';
import type { Manifest } from '../contracts/types.js';
import { loopbackPortFree } from '../docker/ports.js';
import { HarborError } from '../errors.js';
import { notReady } from '../lifecycle/plain-errors.js';
import { waitReady } from '../lifecycle/readiness.js';
import type { PackageFolder } from '../packages/validate-folder.js';
import { allocateEndpoints, type PortRange } from '../planner/ports.js';
import type { HostCapacity } from '../planner/resources.js';
import type { EndpointAllocation } from '../state/repo.js';
import { sleep, systemClock } from '../util.js';
import { holdRun, runDir } from './alive.js';
import { removeFiles, removeLeftovers, removeRun, tryLabels } from './cleanup.js';
import type { Docker, DockerAnswer } from './docker.js';
import { differences, PLATFORM, refuseWhatNeedsHarbor, renderTry, tryProject, trySecrets } from './plan.js';

const PORTS: PortRange = { from: 19080, to: 19179 }; // beside the ports a Harbor gives its apps
const START_SECONDS = 175; // what Harbor gives `docker compose up` (startTimeoutMs)
const TRANSLATED = 3; // times slower, for an ARM computer that runs x86-64 programs

export interface TryOptions {
  secrets: Record<string, string>;
  once: boolean; // stop after the health check
  tryCommand: string; // "harbor packages try my-app", for the next step in a message
  addCommand: string;
}

export interface TryResult {
  id: string;
  name: string;
  address: string;
  addresses: { id: string; url: string }[];
  logins: { label: string; value: string }[];
  notes: string[];
}

export interface TryDeps {
  docker: Docker;
  say(line: string): void; // progress
  ready(result: TryResult): void;
  onStop(stop: () => void): () => void; // Ctrl+C and the like; returns how to stop listening
  ports?: PortRange;
}

class Stopped extends Error {}

/** Returns the exit code: 0, or 130 when it was stopped before the app answered. */
export async function tryPackage(pkg: PackageFolder, o: TryOptions, d: TryDeps): Promise<number> {
  const { manifest } = pkg;
  refuseWhatNeedsHarbor(manifest, o.addCommand);
  const made = () => randomBytes(32).toString('hex');
  const secretValues = trySecrets(manifest, o.secrets, made, o.tryCommand);
  const engine = await checkDocker(d.docker);

  const stop = new AbortController();
  const off = d.onStop(() => {
    d.say(stop.signal.aborted ? 'Still removing it. One moment.' : 'Stopping.');
    stop.abort();
  });
  const run = randomBytes(4).toString('hex');
  let release: (() => Promise<void>) | undefined;
  let answered = false;
  try {
    release = await holdRun(run);
    const old = await removeLeftovers(d.docker);
    if (old.removed.length) d.say('Removed what an earlier try left behind.');
    for (const l of old.left) d.say(`An earlier try left something behind that Docker does not remove: ${l.things.join(', ')} (${l.why ?? 'no reason given'})`);
    const app = new Try(pkg, run, secretValues, manifest.provisionedCredentials ? { username: manifest.provisionedCredentials.username ?? 'admin', password: made() } : null, engine, d, stop.signal);
    try {
      d.ready(await app.start());
      answered = true;
      if (!o.once) await app.follow();
    } finally {
      d.say('Removing everything this try made …');
      const left = await removeRun(d.docker, run);
      if (left.things.length) d.say(`Not removed: ${left.things.join(', ')}. ${left.why ?? ''}\nThe next try removes it.`);
      else d.say('Removed. The images it downloaded stay on this computer.');
    }
  } catch (e) {
    if (!(e instanceof Stopped)) throw e;
  } finally {
    removeFiles(run);
    await release?.();
    off();
  }
  return answered ? 0 : 130;
}

interface Engine {
  host: HostCapacity;
  translated: boolean; // not an x86-64 processor
  logDriver: string | null; // null = Docker did not say
}

/** Docker runs, on this computer, with Compose. A plain sentence with the next step when not. */
async function checkDocker(docker: Docker): Promise<Engine> {
  const ask = async (...args: string[]) => {
    const a = await docker.ask(args, { timeoutMs: 30_000 });
    if (a.missing) throw new HarborError('DOCKER_UNAVAILABLE', 'Docker is not installed on this computer, and a try needs it', { nextAction: 'Install Docker Desktop (https://docs.docker.com/get-started/get-docker/), or on Linux Docker Engine with its Compose plugin. Start it, then run this again.' });
    return a;
  };
  const where = (await ask('context', 'inspect', '--format', '{{.Endpoints.docker.Host}}')).out.trim();
  if (where && !/^(unix|npipe):|^(tcp|https?):\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/.test(where)) {
    throw new HarborError('INVALID_REQUEST', `your docker command works on another computer (${where}); a try runs on this one only`, { nextAction: 'Switch to the Docker of this computer (docker context use default; unset DOCKER_HOST), then run this again.' });
  }
  const answer = await ask('info', '--format', '{{json .}}');
  const info = parseInfo(answer.out);
  const problem = [answer.err, ...(info?.ServerErrors ?? [])].join('\n').trim();
  if (answer.code !== 0 || !info?.OSType) {
    if (/permission denied/i.test(problem)) throw new HarborError('DOCKER_UNAVAILABLE', 'Docker runs, but you may not use it with this user', { nextAction: 'On Linux: sudo usermod -aG docker "$USER", log out and in again, then run this again.' });
    throw new HarborError('DOCKER_UNAVAILABLE', 'Docker is installed, but it does not answer', { ...(problem ? { details: [problem.split('\n').at(-1)!] } : {}), nextAction: 'Start Docker (open Docker Desktop, or on Linux: sudo systemctl start docker), then run this again.' });
  }
  if (info.OSType !== 'linux') throw new HarborError('DOCKER_UNAVAILABLE', 'Docker runs Windows containers now, and Harbor apps are Linux containers', { nextAction: 'Choose "Switch to Linux containers" in the menu of Docker Desktop, then run this again.' });
  if ((await ask('compose', 'version', '--short')).code !== 0) throw new HarborError('DOCKER_UNAVAILABLE', 'Docker is there, but its Compose plugin is not', { nextAction: 'Install the plugin (https://docs.docker.com/compose/install/), then run this again.' });
  return {
    host: { cpus: info.NCPU || Infinity, memoryMiB: info.MemTotal ? Math.floor(info.MemTotal / 1024 / 1024) : Infinity },
    translated: !/^(x86_64|amd64)$/.test(info.Architecture ?? ''),
    logDriver: info.LoggingDriver || null,
  };
}

interface DockerInfo {
  OSType?: string;
  Architecture?: string;
  NCPU?: number;
  MemTotal?: number;
  LoggingDriver?: string;
  ServerErrors?: string[] | null;
}
function parseInfo(text: string): DockerInfo | null {
  try {
    return JSON.parse(text) as DockerInfo;
  } catch {
    return null;
  }
}

/** One run, from the images to the log. */
class Try {
  private readonly manifest: Manifest;
  private readonly name: string;
  private readonly labels: Record<string, string>;
  private readonly slower: number;
  private compose: string[] = [];

  constructor(
    private readonly pkg: PackageFolder,
    private readonly run: string,
    private readonly secretValues: Record<string, string>,
    private readonly provisioned: { username: string; password: string } | null,
    private readonly engine: Engine,
    private readonly d: TryDeps,
    private readonly signal: AbortSignal,
  ) {
    this.manifest = pkg.manifest;
    this.name = pkg.name;
    this.labels = tryLabels(run, pkg.id);
    this.slower = engine.translated ? TRANSLATED : 1;
  }

  async start(): Promise<TryResult> {
    const { d, manifest, name } = this;
    if (this.engine.translated) d.say('This computer does not have an x86-64 processor, and Harbor machines do. Docker translates the app while it runs: it is slower here than on a Harbor machine.');
    const builtImages = await this.images();
    const endpoints = allocateEndpoints(manifest, d.ports ?? PORTS, await this.busyPorts());
    const r = renderTry({ manifest, compose: this.pkg.compose, run: this.run, endpoints, secretValues: this.secretValues, provisioned: this.provisioned, builtImages, host: this.engine.host, logDriver: this.engine.logDriver, labels: this.labels });
    const dir = runDir(this.run);
    mkdirSync(dir, { mode: 0o700 });
    const file = path.join(dir, 'compose.yaml');
    writeFileSync(file, r.file, { mode: 0o600 });
    this.compose = ['compose', '--project-directory', dir, '--project-name', r.project, '--file', file];

    d.say(`Starting ${name} …`);
    for (const volume of r.volumes) {
      const a = await this.ask(['volume', 'create', ...this.labelFlags(), volume]);
      if (a.code !== 0) throw new HarborError('OPERATION_FAILED', `Docker could not make the storage ${volume}: ${a.err.trim()}`, { nextAction: 'Do what the message says, then run this again.' });
    }
    const up = await this.show([...this.compose, 'up', '--detach', '--no-build', '--pull', 'never', '--wait', '--wait-timeout', String(START_SECONDS * this.slower)]);
    if (up.code !== 0) await this.failed(`${name} did not start`);
    await this.waitForAnswer(endpoints);
    await this.afterStart(endpoints, r.network);
    return this.result(endpoints);
  }

  /** Shows the log until the person stops it. Returns only by throwing: Stopped, or the app ended by itself. */
  async follow(): Promise<never> {
    this.d.say('Its log follows. Ctrl+C stops the try and removes everything it made.');
    for (let tail = '20'; ; tail = '0') {
      await this.show([...this.compose, 'logs', '--follow', '--tail', tail]);
      const up = await this.ask([...this.compose, 'ps', '--status', 'running', '--quiet']);
      if (up.code !== 0 || !up.out.trim()) throw new HarborError('OPERATION_FAILED', `${this.name} stopped by itself`, { nextAction: 'Its log above says why. Correct the package or the image, then try again.' });
      await sleep(1000); // the log ended but the app runs: a container started again
    }
  }

  private async images(): Promise<Record<string, string>> {
    const built: Record<string, string> = {};
    const seen = new Set<string>();
    for (const [service, def] of Object.entries(this.pkg.compose.services)) {
      if (def.build) {
        const context = path.resolve(this.pkg.dir, def.build.context);
        const tag = `${tryProject(this.run, this.pkg.id)}/${service}`;
        this.d.say(`Building ${service} …`);
        const a = await this.show(['build', '--platform', PLATFORM, ...this.labelFlags(), '--file', path.join(context, def.build.dockerfile ?? 'Dockerfile'), '--tag', tag, context]);
        if (a.code !== 0) throw new HarborError('OPERATION_FAILED', `the image of ${service} could not be built`, { nextAction: 'Docker says why above. Correct the Dockerfile, then try again.' });
        built[service] = tag;
      } else if (def.image && !seen.has(def.image)) {
        seen.add(def.image);
        await this.image(service, def.image);
      }
    }
    return built;
  }

  // The copy on this computer is used when it is of the right kind: a try also works before the image is pushed.
  private async image(service: string, image: string): Promise<void> {
    const kind = async (...more: string[]) => (await this.ask(['image', 'inspect', ...more, '--format', '{{.Os}}/{{.Architecture}}', image])).out.trim();
    // Asked twice: for a tag that covers several kinds of processor, Docker says which it has only when asked for that one;
    // a Docker before 28 does not know --platform here.
    const ours = await kind('--platform', PLATFORM);
    const here = ours === PLATFORM ? ours : (await kind()).replace(/^\/$/, '');
    if (here === PLATFORM) return this.d.say(`${service}: ${image} is on this computer already.`);
    this.d.say(`${service}: downloading ${image} …`);
    if ((await this.show(['pull', '--platform', PLATFORM, image])).code === 0) return;
    const build = `docker build --platform ${PLATFORM}`;
    if (here) throw new HarborError('OPERATION_FAILED', `the copy of ${image} on this computer is for ${here}, and Docker found none for ${PLATFORM} to download; Harbor machines need that one`, { nextAction: `Is it your own image? Build it with ${build}, then try again.` });
    throw new HarborError('OPERATION_FAILED', `Docker could not download ${image} for ${PLATFORM}`, { nextAction: `Docker says why above. Check the name and the tag; the image must be public and exist for ${PLATFORM}. An image that is not pushed yet: build it here with ${build}.` });
  }

  private async busyPorts(): Promise<Set<number>> {
    const { from, to } = this.d.ports ?? PORTS;
    const busy = new Set<number>();
    let missing = Object.keys(this.manifest.endpoints).length;
    for (let p = from; p <= to && missing > 0; p++) {
      if (await loopbackPortFree(p)) missing--;
      else busy.add(p);
    }
    if (missing > 0) throw new HarborError('PORT_CONFLICT', `the ports ${from} to ${to} of this computer are in use`, { nextAction: 'Stop another program or another try, then run this again.' });
    return busy;
  }

  private async waitForAnswer(endpoints: EndpointAllocation[]): Promise<void> {
    const health = { ...this.manifest.health, deadlineSeconds: this.manifest.health.deadlineSeconds * this.slower };
    const { hostPort } = endpoints.find((e) => e.id === health.endpoint)!;
    this.d.say(`Waiting until ${health.path} answers (at most ${health.deadlineSeconds} s) …`);
    const r = await waitReady({ ...health, hostPort }, systemClock, undefined, () => this.signal.aborted);
    if (this.signal.aborted) throw new Stopped();
    if (!r.ok) await this.failed(notReady(this.name, health, r.last), 'READINESS_TIMEOUT');
  }

  // The package's own command after a start (hooks.afterStart), with what Harbor gives it. Like there, a failure is told and
  // the app stays up.
  private async afterStart(endpoints: EndpointAllocation[], network: string): Promise<void> {
    const hook = this.manifest.hooks?.afterStart;
    if (!hook) return;
    const gateways = await this.ask(['network', 'inspect', '--format', '{{range .IPAM.Config}}{{.Gateway}} {{end}}', network]);
    const env = { HARBOR_ADDRESSES: loopbackAddresses(endpoints).join(' '), HARBOR_PROXIES: gateways.out.trim(), HARBOR_URL: this.address(endpoints) };
    this.d.say(`Running the after-start command in ${hook.service} …`);
    const a = await this.show([...this.compose, 'exec', '-T', ...(hook.user ? ['--user', hook.user] : []), ...Object.entries(env).flatMap(([k, v]) => ['--env', `${k}=${v}`]), hook.service, ...hook.command], (hook.timeoutSeconds ?? 120) * 1000 * this.slower);
    if (a.code !== 0) this.d.say(a.code === null ? 'The after-start command took too long. The app runs, but Harbor would report this.' : `The after-start command failed (exit ${a.code}). The app runs, but Harbor would report this.`);
  }

  private result(endpoints: EndpointAllocation[]): TryResult {
    const { manifest } = this;
    const { provisionedCredentials: made, defaultCredentials: known } = manifest;
    return {
      id: this.pkg.id,
      name: this.name,
      address: this.address(endpoints),
      addresses: endpoints.map((e) => ({ id: e.id, url: browserUrlFor(e.hostPort) })),
      logins: [
        ...(made && this.provisioned ? [{ label: 'User name', value: this.provisioned.username }, { label: made.label ?? 'Password', value: this.provisioned.password }] : []),
        ...(known ? [{ label: 'User name', value: known.username }, { label: 'Password', value: known.password }] : []),
        ...(manifest.secrets ?? []).filter((s) => s.showOnce !== undefined).map((s) => ({ label: s.showOnce!, value: this.secretValues[s.id]! })),
      ],
      notes: differences(manifest),
    };
  }

  private address(endpoints: EndpointAllocation[]): string {
    return browserUrlFor(endpoints.find((e) => e.id === this.manifest.ui.primaryEndpoint)!.hostPort);
  }

  private async failed(message: string, code: 'OPERATION_FAILED' | 'READINESS_TIMEOUT' = 'OPERATION_FAILED'): Promise<never> {
    this.d.say('The last lines of its log:');
    await this.show([...this.compose, 'logs', '--tail', '40']);
    throw new HarborError(code, message, { nextAction: `The log above says why.${this.engine.translated ? ' "exec format error" there means that this Docker cannot translate x86-64 programs: turn that on in its settings (Docker Desktop: Rosetta or QEMU).' : ''} Correct the package or the image, then try again.` });
  }

  private readonly labelFlags = (): string[] => Object.entries(this.labels).flatMap(([k, v]) => ['--label', `${k}=${v}`]);

  private ask(args: string[]): Promise<DockerAnswer> {
    return this.goingOn(this.d.docker.ask(args, { signal: this.signal, timeoutMs: 60_000 }));
  }
  private show(args: string[], timeoutMs?: number): Promise<DockerAnswer> {
    return this.goingOn(this.d.docker.show(args, { signal: this.signal, ...(timeoutMs === undefined ? {} : { timeoutMs }) }));
  }
  private async goingOn(answer: Promise<DockerAnswer>): Promise<DockerAnswer> {
    const a = await answer;
    if (this.signal.aborted) throw new Stopped();
    return a;
  }
}

/** What Harbor's appAuthorities says for an app that only answers on its own machine. */
export const loopbackAddresses = (endpoints: EndpointAllocation[]): string[] => endpoints.flatMap((e) => [`localhost:${e.hostPort}`, `127.0.0.1:${e.hostPort}`]).sort();
