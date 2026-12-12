// The network supervisor: kill switch (nft), the WireGuard tunnel (kernel or wireguard-go) and Tor.
// It runs as root inside the app's own network namespace and never touches the host.
//
// Routing, without changing the container's default route:
//   ip rule  from <tunnel address> lookup 51820
//   ip route default dev wg0 table 51820
// Everything this app sends on purpose is bound to the tunnel address (the dialer, the DNS resolver,
// Tor's OutboundBindAddress), so it can only leave through wg0. Replies to people who connected to
// the app (the console, the router, the proxy) keep using eth0 as before.
import { spawn as nodeSpawn, execFile } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import dns from 'node:dns';
import net from 'node:net';
import path from 'node:path';
import { parseWgConf, toSetconf } from './wgconf.mjs';
import { nftRuleset, torrc, WG_IF, ROUTE_TABLE } from './netplan.mjs';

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

export class Network {
  constructor({ killSwitch, dataDir, runDir, exec = defaultExec, spawn = nodeSpawn, log = console.log, torEnabled = true }) {
    this.killSwitch = killSwitch;
    this.dataDir = dataDir;
    this.runDir = runDir;
    this.exec = exec;
    this.spawn = spawn;
    this.log = log;
    this.torEnabled = torEnabled;
    this.state = 'off'; // off | connecting | up | error
    this.error = null;
    this.conf = null;
    this.endpointIp = null;
    this.wgGo = null;
    this.tor = { proc: null, state: 'off', progress: 0, wanted: false, restarts: 0 };
    this.resolver = null;
    this.queue = Promise.resolve();
    this.firewall = 'not loaded';
  }

  /** Loads the kill switch before anything else runs. Throws if it cannot: the app must not start open. */
  async init() {
    mkdirSync(this.runDir, { recursive: true, mode: 0o700 });
    await this.loadFirewall(null);
  }

  async loadFirewall(endpoint) {
    await this.exec('nft', ['-f', '-'], { input: nftRuleset({ killSwitch: this.killSwitch, endpoint }) });
    this.firewall = this.killSwitch ? 'kill switch on' : 'kill switch off';
  }

  /** Serialised: a new config waits for the previous one to finish. text null = disconnect. */
  apply(text) {
    const run = this.queue.then(() => this.#apply(text));
    this.queue = run.catch(() => {});
    return run;
  }

  async #apply(text) {
    await this.#teardown();
    if (!text) {
      this.state = 'off';
      this.error = null;
      return;
    }
    this.state = 'connecting';
    this.error = null;
    try {
      const conf = parseWgConf(text);
      const { host, port } = conf.peer.endpoint;
      const ip = net.isIP(host) ? host : (await dns.promises.lookup(host, { family: 4 })).address;
      await this.loadFirewall({ ip, port });
      await this.#createLink();
      const file = path.join(this.runDir, `${WG_IF}.conf`);
      writeFileSync(file, toSetconf(conf, ip), { mode: 0o600 });
      await this.exec('wg', ['setconf', WG_IF, file]);
      for (const a of conf.addresses.filter((x) => x.family === 4)) {
        await this.exec('ip', ['-4', 'address', 'add', `${a.address}/${a.prefix}`, 'dev', WG_IF]);
      }
      await this.exec('ip', ['link', 'set', 'mtu', String(conf.mtu), 'up', 'dev', WG_IF]);
      await this.exec('ip', ['-4', 'route', 'replace', 'default', 'dev', WG_IF, 'table', String(ROUTE_TABLE)]);
      await this.exec('ip', ['-4', 'rule', 'add', 'from', conf.ipv4, 'lookup', String(ROUTE_TABLE), 'priority', '100']);
      const resolver = new dns.promises.Resolver({ timeout: 5000, tries: 2 });
      resolver.setLocalAddress(conf.ipv4);
      resolver.setServers(conf.dns.filter((d) => net.isIP(d) === 4).length ? conf.dns.filter((d) => net.isIP(d) === 4) : ['1.1.1.1']);
      this.resolver = resolver;
      this.conf = conf;
      this.endpointIp = ip;
      this.state = 'up';
      this.log(`vpn: ${WG_IF} up, endpoint ${ip}:${port}, address ${conf.ipv4}`);
      if (this.torEnabled) this.#startTor();
    } catch (err) {
      this.state = 'error';
      this.error = err.message;
      this.log(`vpn: ${err.message}`);
      await this.#teardown().catch(() => {});
      this.state = 'error';
      throw err;
    }
  }

  async #createLink() {
    try {
      await this.exec('ip', ['link', 'add', 'dev', WG_IF, 'type', 'wireguard']);
      this.impl = 'kernel';
      return;
    } catch (err) {
      this.log(`vpn: kernel WireGuard unavailable (${err.message}); using wireguard-go`);
    }
    const proc = this.spawn('wireguard-go', [WG_IF], { env: { ...process.env, WG_PROCESS_FOREGROUND: '1' }, stdio: 'ignore' });
    this.wgGo = proc;
    proc.on('exit', () => {
      if (this.wgGo === proc) this.wgGo = null;
    });
    for (let i = 0; i < 50; i++) {
      try {
        await this.exec('ip', ['link', 'show', 'dev', WG_IF]);
        this.impl = 'wireguard-go';
        return;
      } catch {
        await sleep(100);
      }
    }
    throw new Error('wireguard-go did not create the interface (is /dev/net/tun there?)');
  }

  async #teardown() {
    this.#stopTor();
    const addr = this.conf?.ipv4;
    this.conf = null;
    this.resolver = null;
    this.endpointIp = null;
    if (addr) await this.exec('ip', ['-4', 'rule', 'del', 'from', addr, 'lookup', String(ROUTE_TABLE)]).catch(() => {});
    await this.exec('ip', ['link', 'del', 'dev', WG_IF]).catch(() => {});
    if (this.wgGo) {
      this.wgGo.kill('SIGTERM');
      this.wgGo = null;
    }
    await this.loadFirewall(null);
  }

  #startTor() {
    const t = this.tor;
    t.wanted = true;
    const dataDir = path.join(this.dataDir, 'tor');
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const rc = path.join(this.runDir, 'torrc');
    writeFileSync(rc, torrc({ bindAddress: this.conf.ipv4, dataDir }), { mode: 0o644 });
    this.exec('chown', ['-R', 'tor:tor', dataDir])
      .catch((err) => this.log(`tor: ${err.message}`))
      .then(() => {
        if (!t.wanted || t.proc) return;
        const proc = this.spawn('tor', ['-f', rc], { stdio: ['ignore', 'pipe', 'pipe'] });
        t.proc = proc;
        t.state = 'starting';
        t.progress = 0;
        let rest = '';
        proc.stdout.on('data', (chunk) => {
          rest += chunk.toString();
          const lines = rest.split('\n');
          rest = lines.pop();
          for (const line of lines) {
            const m = /Bootstrapped (\d+)%/.exec(line);
            if (m) {
              t.progress = Number(m[1]);
              if (t.progress === 100) {
                t.state = 'ready';
                t.restarts = 0;
                this.log('tor: ready');
              }
            }
            if (/\[(warn|err)\]/.test(line)) this.log(`tor: ${line.replace(/^.*?\[(warn|err)\] /, '')}`);
          }
        });
        proc.stderr.on('data', () => {});
        proc.on('exit', (code) => {
          if (t.proc !== proc) return;
          t.proc = null;
          t.state = 'off';
          if (!t.wanted) return;
          t.restarts++;
          t.state = 'error';
          this.log(`tor: exited (${code}); restarting`);
          setTimeout(() => {
            if (t.wanted && !t.proc && this.state === 'up') this.#startTor();
          }, Math.min(30000, 1000 * 2 ** Math.min(t.restarts, 5))).unref();
        });
      });
  }

  #stopTor() {
    const t = this.tor;
    t.wanted = false;
    if (t.proc) t.proc.kill('SIGTERM');
    t.proc = null;
    t.state = 'off';
    t.progress = 0;
  }

  async handshakeAge() {
    if (this.state !== 'up') return null;
    try {
      const out = await this.exec('wg', ['show', WG_IF, 'latest-handshakes']);
      const ts = Number(out.trim().split(/\s+/)[1] ?? 0);
      return ts ? Math.max(0, Math.round(Date.now() / 1000 - ts)) : null;
    } catch {
      return null;
    }
  }

  vpnUp() {
    return this.state === 'up';
  }

  tunnelAddress() {
    return this.conf?.ipv4 ?? null;
  }

  torReady() {
    return this.tor.state === 'ready';
  }

  resolve4(host) {
    if (!this.resolver) return Promise.reject(new Error('vpn down'));
    return this.resolver.resolve4(host);
  }

  async status() {
    return {
      killSwitch: this.killSwitch,
      firewall: this.firewall,
      vpn: {
        state: this.state,
        error: this.error,
        implementation: this.state === 'up' ? this.impl : null,
        address: this.conf?.ipv4 ?? null,
        endpoint: this.conf ? `${this.endpointIp}:${this.conf.peer.endpoint.port}` : null,
        handshakeAgeSec: await this.handshakeAge(),
      },
      tor: { state: this.tor.state, progress: this.tor.progress },
    };
  }

  async shutdown() {
    this.#stopTor();
    if (this.wgGo) this.wgGo.kill('SIGTERM');
  }
}
