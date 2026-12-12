/* global setInterval, clearInterval, clearTimeout */
// The network supervisor: kill switch (nft), one WireGuard tunnel per provider (kernel or wireguard-go),
// side by side, and one Tor per tunnel. It runs as root inside the app's own network namespace only.
//
// Routing, without changing the container's default route, per provider:
//   ip rule  from <tunnel address> lookup <table>
//   ip route default dev hmt-<provider> table <table>
// Everything this app sends on purpose is bound to a tunnel address (the dialer, the DNS resolver, each
// Tor's OutboundBindAddress), so it can only leave through that tunnel. Replies to people who connected
// to the app keep using eth0.
import { spawn as nodeSpawn, execFile } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import dns from 'node:dns';
import net from 'node:net';
import path from 'node:path';
import { parseWgConf, toSetconf } from './wgconf.mjs';
import { nftRuleset, nftAllowApi, torrc, TUNNEL, PROVIDERS } from './netplan.mjs';

function defaultExec(cmd, args, { input } = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile(cmd, args, { timeout: 20000 }, (err, stdout, stderr) => {
      if (err) reject(new Error(`${cmd} ${args.join(' ')}: ${(stderr || err.message).trim().split('\n')[0]}`));
      else resolve(stdout);
    });
    if (input !== undefined) child.stdin.end(input);
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const STALE_HANDSHAKE_S = 180;

class Tunnel {
  constructor(provider) {
    this.provider = provider;
    this.spec = TUNNEL[provider];
    this.state = 'off'; // off | connecting | up | error
    this.error = null;
    this.conf = null;
    this.endpoint = null; // { ip, port }
    this.impl = null;
    this.wgGo = null;
    this.resolver = null;
    this.server = null; // display info { id, city, country }
    this.upSince = null;
    this.tor = { proc: null, state: 'off', progress: 0, wanted: false, restarts: 0 };
    this.queue = Promise.resolve();
    this.lastHandshake = null;
  }
}

export class Network {
  constructor({ killSwitch, dataDir, runDir, exec = defaultExec, spawn = nodeSpawn, log = console.log, torEnabled = true, lookup = dns.promises.lookup }) {
    this.killSwitch = killSwitch;
    this.dataDir = dataDir;
    this.runDir = runDir;
    this.exec = exec;
    this.spawn = spawn;
    this.log = log;
    this.torEnabled = torEnabled;
    this.lookup = lookup;
    this.tunnels = Object.fromEntries(PROVIDERS.map((p) => [p, new Tunnel(p)]));
    this.firewall = 'not loaded';
    this.fwQueue = Promise.resolve();
  }

  /** Loads the kill switch before anything else runs. Throws if it cannot: the app must not start open. */
  async init() {
    mkdirSync(this.runDir, { recursive: true, mode: 0o700 });
    await this.reloadFirewall();
    // failover needs a fresh view of each tunnel's last handshake
    this.timer = setInterval(() => this.refreshHandshakes().catch(() => {}), 15000);
    this.timer.unref();
  }

  reloadFirewall() {
    const run = this.fwQueue.then(async () => {
      const endpoints = Object.values(this.tunnels).map((t) => t.endpoint).filter(Boolean);
      await this.exec('nft', ['-f', '-'], { input: nftRuleset({ killSwitch: this.killSwitch, endpoints }) });
      this.firewall = this.killSwitch ? 'kill switch on' : 'kill switch off';
    });
    this.fwQueue = run.catch(() => {});
    return run;
  }

  /** Opens HTTPS to a provider API host for a short time and returns a socket to it (direct, not tunnelled). */
  async connectApi(host, port) {
    const addrs = net.isIP(host) ? [{ address: host, family: net.isIP(host) }] : await this.lookup(host, { all: true, family: 4 });
    const ips = addrs.map((a) => a.address);
    if (!ips.length) throw new Error(`cannot resolve ${host}`);
    const rule = nftAllowApi(ips, 180);
    if (rule) await this.exec('nft', ['-f', '-'], { input: rule });
    return await new Promise((resolve, reject) => {
      const sock = net.connect({ host: ips[0], port, family: 4 });
      const t = setTimeout(() => {
        sock.destroy();
        reject(new Error(`${host} did not answer`));
      }, 15000);
      sock.once('connect', () => {
        clearTimeout(t);
        resolve(sock);
      });
      sock.once('error', (err) => {
        clearTimeout(t);
        reject(new Error(`${host}: ${err.code ?? err.message}`));
      });
    });
  }

  /** Brings one provider's tunnel up with a parsed config (or wg-quick text). Serialised per provider. */
  up(provider, conf, server = null) {
    const t = this.tunnels[provider];
    const run = t.queue.then(() => this.#up(t, conf, server));
    t.queue = run.catch(() => {});
    return run;
  }

  down(provider) {
    const t = this.tunnels[provider];
    const run = t.queue.then(async () => {
      await this.#teardown(t);
      t.state = 'off';
      t.error = null;
      await this.reloadFirewall();
    });
    t.queue = run.catch(() => {});
    return run;
  }

  async #up(t, confIn, server) {
    await this.#teardown(t);
    t.state = 'connecting';
    t.error = null;
    try {
      const conf = typeof confIn === 'string' ? parseWgConf(confIn) : confIn;
      for (const other of Object.values(this.tunnels)) {
        if (other !== t && other.conf?.ipv4 === conf.ipv4) throw new Error(`${conf.ipv4} is already used by the ${other.provider} tunnel`);
      }
      const { host, port } = conf.peer.endpoint;
      const ip = net.isIP(host) ? host : (await this.lookup(host, { family: 4 })).address;
      t.endpoint = { ip, port };
      await this.reloadFirewall();
      await this.#createLink(t);
      const iface = t.spec.iface;
      const file = path.join(this.runDir, `${iface}.conf`);
      writeFileSync(file, toSetconf(conf, ip), { mode: 0o600 });
      await this.exec('wg', ['setconf', iface, file]);
      for (const a of conf.addresses.filter((x) => x.family === 4)) {
        await this.exec('ip', ['-4', 'address', 'add', `${a.address}/${a.prefix}`, 'dev', iface]);
      }
      await this.exec('ip', ['link', 'set', 'mtu', String(conf.mtu), 'up', 'dev', iface]);
      await this.exec('ip', ['-4', 'route', 'replace', 'default', 'dev', iface, 'table', String(t.spec.table)]);
      await this.exec('ip', ['-4', 'rule', 'add', 'from', conf.ipv4, 'lookup', String(t.spec.table), 'priority', String(t.spec.priority)]);
      const servers = conf.dns.filter((d) => net.isIP(d) === 4);
      const resolver = new dns.promises.Resolver({ timeout: 5000, tries: 2 });
      resolver.setLocalAddress(conf.ipv4);
      resolver.setServers(servers.length ? servers : ['1.1.1.1']);
      t.resolver = resolver;
      t.conf = conf;
      t.server = server;
      t.state = 'up';
      t.upSince = Date.now();
      this.log(`${t.provider}: ${iface} up, endpoint ${ip}:${port}, address ${conf.ipv4}`);
      if (this.torEnabled) this.#startTor(t);
    } catch (err) {
      await this.#teardown(t).catch(() => {});
      await this.reloadFirewall().catch(() => {});
      t.state = 'error';
      t.error = err.message;
      this.log(`${t.provider}: ${err.message}`);
      throw err;
    }
  }

  async #createLink(t) {
    const iface = t.spec.iface;
    try {
      await this.exec('ip', ['link', 'add', 'dev', iface, 'type', 'wireguard']);
      t.impl = 'kernel';
      return;
    } catch (err) {
      this.log(`${t.provider}: kernel WireGuard unavailable (${err.message}); using wireguard-go`);
    }
    const proc = this.spawn('wireguard-go', [iface], { env: { ...process.env, WG_PROCESS_FOREGROUND: '1' }, stdio: 'ignore' });
    t.wgGo = proc;
    proc.on('exit', () => {
      if (t.wgGo === proc) t.wgGo = null;
    });
    for (let i = 0; i < 50; i++) {
      try {
        await this.exec('ip', ['link', 'show', 'dev', iface]);
        t.impl = 'wireguard-go';
        return;
      } catch {
        await sleep(100);
      }
    }
    throw new Error('wireguard-go did not create the interface (is /dev/net/tun there?)');
  }

  async #teardown(t) {
    this.#stopTor(t);
    const addr = t.conf?.ipv4;
    t.conf = null;
    t.resolver = null;
    t.endpoint = null;
    t.upSince = null;
    t.lastHandshake = null;
    if (addr) await this.exec('ip', ['-4', 'rule', 'del', 'from', addr, 'lookup', String(t.spec.table)]).catch(() => {});
    await this.exec('ip', ['link', 'del', 'dev', t.spec.iface]).catch(() => {});
    if (t.wgGo) {
      t.wgGo.kill('SIGTERM');
      t.wgGo = null;
    }
  }

  #startTor(t) {
    const tor = t.tor;
    tor.wanted = true;
    const dataDir = path.join(this.dataDir, `tor-${t.provider}`);
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const rc = path.join(this.runDir, `torrc-${t.provider}`);
    writeFileSync(rc, torrc({ bindAddress: t.conf.ipv4, dataDir, socksPort: t.spec.socks }), { mode: 0o644 });
    this.exec('chown', ['-R', 'tor:tor', dataDir])
      .catch((err) => this.log(`tor: ${err.message}`))
      .then(() => {
        if (!tor.wanted || tor.proc) return;
        const proc = this.spawn('tor', ['-f', rc], { stdio: ['ignore', 'pipe', 'pipe'] });
        tor.proc = proc;
        tor.state = 'starting';
        tor.progress = 0;
        let rest = '';
        proc.stdout.on('data', (chunk) => {
          rest += chunk.toString();
          const lines = rest.split('\n');
          rest = lines.pop();
          for (const line of lines) {
            const m = /Bootstrapped (\d+)%/.exec(line);
            if (m) {
              tor.progress = Number(m[1]);
              if (tor.progress === 100) {
                tor.state = 'ready';
                tor.restarts = 0;
                this.log(`${t.provider}: tor ready`);
              }
            }
            if (/\[(warn|err)\]/.test(line)) this.log(`${t.provider}: tor: ${line.replace(/^.*?\[(warn|err)\] /, '')}`);
          }
        });
        proc.stderr.on('data', () => {});
        proc.on('exit', (code) => {
          if (tor.proc !== proc) return;
          tor.proc = null;
          tor.state = 'off';
          if (!tor.wanted) return;
          tor.restarts++;
          tor.state = 'error';
          this.log(`${t.provider}: tor exited (${code}); restarting`);
          setTimeout(() => {
            if (tor.wanted && !tor.proc && t.state === 'up') this.#startTor(t);
          }, Math.min(30000, 1000 * 2 ** Math.min(tor.restarts, 5))).unref();
        });
      });
  }

  #stopTor(t) {
    const tor = t.tor;
    tor.wanted = false;
    if (tor.proc) tor.proc.kill('SIGTERM');
    tor.proc = null;
    tor.state = 'off';
    tor.progress = 0;
  }

  async refreshHandshakes() {
    for (const t of Object.values(this.tunnels)) {
      if (t.state !== 'up') continue;
      try {
        const out = await this.exec('wg', ['show', t.spec.iface, 'latest-handshakes']);
        const ts = Number(out.trim().split(/\s+/)[1] ?? 0);
        t.lastHandshake = ts ? ts * 1000 : null;
      } catch {
        t.lastHandshake = null;
      }
    }
  }

  /**
   * Usable for traffic: up, and either a handshake in the last 3 minutes or still within the first
   * 30 seconds (no handshake happens before the first packet).
   */
  healthy(provider) {
    const t = this.tunnels[provider];
    if (!t || t.state !== 'up') return false;
    if (t.lastHandshake && Date.now() - t.lastHandshake < STALE_HANDSHAKE_S * 1000) return true;
    return Date.now() - (t.upSince ?? 0) < 30000;
  }

  tunnelAddress(provider) {
    return this.tunnels[provider]?.conf?.ipv4 ?? null;
  }

  torReady(provider) {
    return this.tunnels[provider]?.tor.state === 'ready';
  }

  socksPort(provider) {
    return TUNNEL[provider].socks;
  }

  resolve4(provider, host) {
    const r = this.tunnels[provider]?.resolver;
    if (!r) return Promise.reject(new Error('tunnel down'));
    return r.resolve4(host);
  }

  anyUp() {
    return PROVIDERS.some((p) => this.healthy(p));
  }

  async status() {
    await this.refreshHandshakes();
    const tunnels = {};
    for (const [p, t] of Object.entries(this.tunnels)) {
      tunnels[p] = {
        state: t.state,
        healthy: this.healthy(p),
        error: t.error,
        implementation: t.state === 'up' ? t.impl : null,
        address: t.conf?.ipv4 ?? null,
        endpoint: t.endpoint ? `${t.endpoint.ip}:${t.endpoint.port}` : null,
        server: t.server,
        handshakeAgeSec: t.lastHandshake ? Math.round((Date.now() - t.lastHandshake) / 1000) : null,
        upSince: t.upSince,
        tor: { state: t.tor.state, progress: t.tor.progress },
      };
    }
    return { killSwitch: this.killSwitch, firewall: this.firewall, tunnels };
  }

  async shutdown() {
    clearInterval(this.timer);
    for (const t of Object.values(this.tunnels)) {
      this.#stopTor(t);
      if (t.wgGo) t.wgGo.kill('SIGTERM');
    }
  }
}
