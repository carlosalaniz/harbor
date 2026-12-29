// Run on the machine itself, mostly as root, without the API: bootstrap, uninstall, setup code, state and administrator.
import type { Command } from 'commander';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readSetupCode } from '../../auth/setup.js';
import type { CliDeps } from '../context.js';
import { LOCAL_CONFIG, loadLocalConfig } from '../local-config.js';
import { confirm, promptHidden, promptVisible, readStdinAll } from '../prompt.js';
import { loadConfig } from '../../config.js';
import { HarborError } from '../../errors.js';
import { enrollAdministrator, initState } from '../../maintenance.js';
import { PRODUCT } from '../../naming.js';

export function registerMachine(program: Command, { out }: CliDeps): void {
  // ---------------- bootstrap (root, Linux host)

  program
    .command('bootstrap')
    .description('install or update Harbor on this host (Ubuntu 24.04/26.04 or Debian 12/13, x86-64, systemd; run as root from the extracted release)')
    .option('--yes', 'approve all previewed steps non-interactively', false)
    .option('--force', 'install on a Debian/Ubuntu derivative that is not a tested configuration (never overrides root/x86-64/systemd or an unknown distro)', false)
    .option('--with-tools', 'also set up Cockpit and Portainer (each separately approved)', false)
    .option('--install-docker', 'approve installing Docker Engine + Compose from download.docker.com if absent', false)
    .option('--port <n>', 'management port (default 18000; only for a fresh installation)', (v) => Number(v), PRODUCT.defaults.managementPort)
    .option('--admin-username <name>', 'administrator username for a fresh installation (default admin)')
    .option('--password-stdin', 'read the administrator password from stdin (protected pipe only)')
    .option('--bind-cockpit <url>', 'record an existing Cockpit at this loopback URL instead of installing it')
    .option('--bind-portainer <url>', 'record an existing Portainer at this loopback URL instead of installing it')
    .option('--with-tailscale', 'set up Tailscale for private-cloud (tailnet) exposure (separately approved)', false)
    .option('--tailscale-authkey-stdin', 'read a Tailscale auth key from stdin to log the node in non-interactively (protected pipe only; combine with --password-stdin: first line password, second line auth key)')
    .option('--with-public-proxy', 'set up Caddy for public HTTPS exposure (separately approved)', false)
    .option('--release-dir <dir>', 'extracted release directory (default: the one containing this CLI)')
    .option('--setup-in-browser', 'do not ask for an administrator here; print a setup code and finish in the browser wizard', false)
    .option('--lan', 'LAN mode (home network): console on port 80 and app ports on every interface, mDNS name <hostname>.local', false)
    .option('--lan-auto', 'first install only: turn LAN mode on when this machine is clearly on a home network, else leave it off', false)
    .option('--lan-force', 'allow --lan where Harbor is not sure this is a home network (cloud server: everything faces the internet)', false)
    .option('--lan-port <n>', 'LAN mode: the console port on your network (default 80), when another program keeps port 80', (v) => Number(v))
    .option('--hostname <name>', 'set the machine hostname (the mDNS name becomes <name>.local)')
    .action(async (opts: { yes: boolean; force: boolean; withTools: boolean; installDocker: boolean; port: number; adminUsername?: string; passwordStdin?: boolean; bindCockpit?: string; bindPortainer?: string; withTailscale: boolean; tailscaleAuthkeyStdin?: boolean; withPublicProxy: boolean; releaseDir?: string; setupInBrowser: boolean; lan: boolean; lanAuto: boolean; lanForce: boolean; lanPort?: number; hostname?: string }) => {
      const { bootstrap, accessInstructions } = await import('../../bootstrap/bootstrap.js');
      const { finishLines } = await import('../../bootstrap/finish.js');
      const releaseDir = opts.releaseDir ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
      const log = (m: string) => process.stderr.write(`[bootstrap] ${m}\n`);
      const confirmStep = async (question: string, preview: string[]) => {
        process.stderr.write(`\n${question}\n${preview.map((p) => `  - ${p}`).join('\n')}\n`);
        if (opts.yes) {
          process.stderr.write('  (approved with --yes)\n');
          return true;
        }
        return confirm('Proceed?');
      };
      let passwordProvider: (() => Promise<string>) | null = null;
      let tailscaleAuthKey: string | null = null;
      if (opts.passwordStdin || opts.tailscaleAuthkeyStdin) {
        // stdin lines: [password] [tailscale auth key] — only the requested ones are read.
        const lines = (await readStdinAll()).split('\n');
        const pw = opts.passwordStdin ? (lines.shift() ?? '') : null;
        if (pw !== null) passwordProvider = async () => pw;
        if (opts.tailscaleAuthkeyStdin) tailscaleAuthKey = (lines.shift() ?? '').trim() || null;
      }
      else if (process.stdin.isTTY && !opts.setupInBrowser) {
        // Only prompt for a password on a fresh installation: a re-run that only
        // adds a tool must never touch the existing administrator.
        const { existsSync: exists } = await import('node:fs');
        if (!exists(`${PRODUCT.paths.var}/harbor.db`)) {
          passwordProvider = async () => {
            const p1 = await promptHidden('Administrator password (min 8 chars): ');
            const p2 = await promptHidden('Repeat password: ');
            if (p1 !== p2) throw new HarborError('INVALID_REQUEST', 'passwords do not match');
            return p1;
          };
        }
      }
      const result = await bootstrap({
        releaseDir,
        yes: opts.yes,
        force: opts.force,
        withTools: opts.withTools,
        installDocker: opts.installDocker,
        port: opts.port,
        adminUsername: opts.adminUsername ?? null,
        passwordProvider,
        bindCockpit: opts.bindCockpit ?? null,
        bindPortainer: opts.bindPortainer ?? null,
        withTailscale: opts.withTailscale,
        tailscaleAuthKey,
        withPublicProxy: opts.withPublicProxy,
        setupInBrowser: opts.setupInBrowser,
        lan: opts.lan,
        lanAuto: opts.lanAuto,
        lanForce: opts.lanForce,
        lanPort: opts.lanPort ?? null,
        viaInstaller: process.env['HARBOR_INSTALLER'] === '1',
        onReady: (lines) => process.stderr.write(lines.join('\n') + '\n'),
        hostname: opts.hostname ?? null,
        log,
        confirm: confirmStep,
      });
      const toolPorts = result.tools.map((t) => (t.browserUrl ? Number(new URL(t.browserUrl).port || (t.browserUrl.startsWith('https') ? 443 : 80)) : 0)).filter(Boolean);
      const summary = {
        managementUrl: result.managementUrl,
        lanUrl: result.lanUrl,
        lanIpUrls: result.lanIpUrls,
        setupCode: result.setupCode,
        installationId: result.installationId,
        adminCreated: result.adminCreated,
        versions: result.versions,
        notes: result.notes,
        tools: result.tools.map((t) => ({ id: t.id, mode: t.mode, browserUrl: t.browserUrl, installationState: t.installationState, note: t.note })),
      };
      out(summary, () => finishLines(result, accessInstructions(Number(new URL(result.managementUrl).port), toolPorts, [PRODUCT.defaults.appPortRange.from, PRODUCT.defaults.appPortRange.from + 1, PRODUCT.defaults.appPortRange.from + 2])).join('\n'));
    });

  // ---------------- local maintenance (direct state access, no HTTP)

  program
    .command('uninstall')
    .description('remove Harbor and its apps from this machine (run as root). Names the apps and what is deleted, then asks you to type a word; --keep-data keeps the data of your apps')
    .option('--yes', 'do not ask (for scripts): deletes the data of your apps unless --keep-data is there too', false)
    .option('--keep-data', 'keep the data of your apps (their volumes and folders) and the settings and keys of Harbor, for a later install', false)
    .action(async (opts: { yes: boolean; keepData: boolean }) => {
      const { uninstall } = await import('../../bootstrap/uninstall.js');
      const { wordMatches } = await import('../../bootstrap/uninstall-plan.js');
      const log = (m: string) => process.stderr.write(`[uninstall] ${m}\n`);
      const confirmStep = async (question: string, preview: string[], word: string) => {
        process.stderr.write(`\n${question}\n${preview.map((p) => `  - ${p}`).join('\n')}\n`);
        if (opts.yes) {
          process.stderr.write('  (approved with --yes)\n');
          return true;
        }
        return process.stdin.isTTY && wordMatches(await promptVisible(`Type ${word} to go on, or press Enter to stop: `), word);
      };
      const result = await uninstall({ yes: opts.yes, keepData: opts.keepData, log, confirm: confirmStep });
      out(result, () =>
        [`Harbor removed from this machine.`, ...result.removed.map((r) => `  - removed ${r}`), ...result.kept.map((k) => `  - kept ${k}`), 'Your own folders were left alone.', ...(result.left.length ? ['Still on this machine:', ...result.left.map((l) => `  - ${l}`)] : [])].join('\n'),
      );
    });

  program
    .command('setup-code')
    .description('print the setup code for the browser wizard (root, on the machine; only while no administrator exists)')
    .option('--config <file>', 'daemon config JSON', LOCAL_CONFIG)
    .action((opts: { config: string }) => {
      const cfg = loadLocalConfig(opts.config);
      const code = readSetupCode(cfg.stateDir);
      if (!code) throw new HarborError('INVALID_STATE', 'no setup code on this machine (the administrator already exists, or bootstrap ran without --setup-in-browser)');
      out({ setupCode: code }, () => `Setup code: ${code}`);
    });

  program
    .command('init')
    .description('explicitly initialize a fresh state directory for the given config (never overwrites)')
    .requiredOption('--config <file>', 'daemon config JSON')
    .action((opts: { config: string }) => {
      const cfg = loadConfig(opts.config);
      const r = initState(cfg);
      out({ initialized: true, installationId: r.installationId, stateDir: cfg.stateDir }, () => `Initialized state at ${cfg.stateDir} (installation ${r.installationId}).`);
    });

  program
    .command('enroll')
    .description('enroll (or with --reset, replace) the single local administrator; requires the daemon to be stopped for --reset')
    .option('--config <file>', 'daemon config JSON', LOCAL_CONFIG)
    .option('--username <name>', 'the administrator name')
    .option('--password-stdin', 'read the password from stdin (protected pipe only)')
    .option('--reset', 'replace existing credentials and revoke all sessions', false)
    .option('--i-understand-data-loss', 'required with --reset: encrypted apps and backups wait until you type your 12 recovery words once', false)
    .action(async (opts: { config: string; username?: string; passwordStdin?: boolean; reset: boolean; iUnderstandDataLoss?: boolean }) => {
      const cfg = loadConfig(opts.config);
      if (opts.reset && !opts.iUnderstandDataLoss) {
        throw new HarborError('INVALID_REQUEST', 'enroll --reset destroys the key your old password protected: encrypted apps and backups wait until you type your 12 recovery words once after the next login', {
          nextAction: 'Export a recovery file first (`harbor recovery export --config <file> --file <out>`), then re-run with --i-understand-data-loss.',
        });
      }
      const username = opts.username ?? (await promptVisible('Administrator username: '));
      let password: string;
      if (opts.passwordStdin) password = await readStdinAll();
      else {
        password = await promptHidden('Password (min 8 chars): ');
        const again = await promptHidden('Repeat password: ');
        if (password !== again) throw new HarborError('INVALID_REQUEST', 'passwords do not match');
      }
      const r = await enrollAdministrator(cfg, username, password, { reset: opts.reset });
      out({ username, created: r.created, revokedSessions: r.revokedSessions, revokedTokens: r.revokedTokens }, () => {
        const base = `${r.created ? 'Enrolled' : 'Reset'} administrator ${username}${r.revokedSessions ? ` (revoked ${r.revokedSessions} session(s))` : ''}.${r.revokedTokens ? ` ${r.revokedTokens} token(s) of scripts and AI agents revoked.` : ''}`;
        return r.sealedDestroyed ? `${base}\nNext: start Harbor, log in, and type your 12 recovery words once (Settings → Account → Recovery key, or: harbor recovery reconnect). They open your encrypted apps and your backups again; until then those stay locked. An app with its own passphrase still opens with that passphrase.` : base;
      });
    });
}
