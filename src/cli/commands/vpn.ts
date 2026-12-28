// `harbor vpn …`: the apps' VPN (decision 184).
import type { Command } from 'commander';
import { readUserFile } from '../args.js';
import type { CliDeps } from '../context.js';
import { confirm, readStdinAll } from '../prompt.js';
import { table } from '../text.js';
import type { VpnDto } from '../../contracts/api.js';
import { HarborError } from '../../errors.js';

function vpnText(v: VpnDto): string {
  if (!v.available) return `VPN: not available here. ${v.reason ?? ''}`.trim();
  const lines: string[] = [];
  if (!v.tunnel) lines.push('VPN: not set up. Add one with: harbor vpn set <wireguard.conf>');
  else {
    const state = v.status.state === 'connected' ? `connected${v.status.latestHandshakeAt ? ` (last handshake ${v.status.latestHandshakeAt})` : ''}` : v.status.state === 'connecting' ? 'connecting' : 'NOT connected: apps that go through it have no internet';
    lines.push(`VPN${v.tunnel.name ? ` ${v.tunnel.name}` : ''}: ${state}`);
    lines.push(`  server ${v.tunnel.endpoint}  address ${v.tunnel.addresses.join(', ')}  DNS ${v.tunnel.dns.join(', ')}${v.tunnel.dnsFallback ? ' (the file named none: Quad9, through the tunnel)' : ''}`);
  }
  lines.push(`Every app through the VPN: ${v.allApps ? 'ON' : 'off'}`);
  if (v.rules.state === 'failed') lines.push(`Rules: FAILED to load: ${v.rules.message ?? ''}`);
  lines.push(v.apps.length ? table([['APP', 'INTERNET'], ...v.apps.map((a) => [a.name, a.mode === 'vpn' ? 'through the VPN' : 'offline'])]) : 'Every app goes direct.');
  return lines.join('\n');
}

export function registerVpn(program: Command, { globals, client, out }: CliDeps): void {
  const vpnCmd = program.command('vpn').description('the apps\' VPN (WireGuard): status, set it from your provider\'s file, every app through it, remove it');
  vpnCmd.action(async () => {
    const v = await client().get<VpnDto>('/v1/vpn');
    out(v, () => vpnText(v));
  });
  vpnCmd
    .command('status')
    .description('whether the VPN is connected, its server, and which apps go through it or are offline')
    .option('--check', 'ask the tunnel now instead of the answer from the last few seconds', false)
    .action(async (opts: { check: boolean }) => {
      const api = client();
      const v = opts.check ? await api.post<VpnDto>('/v1/vpn/check', {}) : await api.get<VpnDto>('/v1/vpn');
      out(v, () => vpnText(v));
    });
  vpnCmd
    .command('set <file>')
    .description('set (or replace) the VPN from a WireGuard configuration file (- reads stdin); the private key stays on this machine, readable by root only')
    .option('--name <name>', 'a name to show, e.g. "Mullvad Stockholm"')
    .action(async (file: string, opts: { name?: string }) => {
      const config = file === '-' ? await readStdinAll() : readUserFile(file).toString('utf8');
      const v = await client().post<VpnDto>('/v1/vpn', { config, ...(opts.name ? { name: opts.name } : {}) }, {}, 'PUT');
      out(v, () => vpnText(v));
    });
  vpnCmd
    .command('every-app [on|off]')
    .description('send every app through the VPN (apps set to direct go through it; offline apps stay offline)')
    .action(async (state: string | undefined) => {
      const api = client();
      if (state === undefined) {
        const v = await api.get<VpnDto>('/v1/vpn');
        out(v, () => `Every app through the VPN: ${v.allApps ? 'ON' : 'off'}`);
        return;
      }
      if (state !== 'on' && state !== 'off') throw new HarborError('INVALID_REQUEST', 'expected "on" or "off"');
      const v = await api.post<VpnDto>('/v1/vpn/all-apps', { enabled: state === 'on' }, {}, 'PUT');
      out(v, () => (state === 'on' && !v.tunnel ? 'Every app goes through the VPN, but none is set up: they have no internet until you add one (harbor vpn set <file>).\n' : '') + vpnText(v));
    });
  vpnCmd
    .command('remove')
    .description('remove the VPN; apps that go through it have no internet until one is set again or they are switched to direct')
    .option('--yes', 'remove without the question', false)
    .action(async (opts: { yes: boolean }) => {
      const api = client();
      const before = await api.get<VpnDto>('/v1/vpn');
      const users = before.apps.filter((a) => a.mode === 'vpn').map((a) => a.name);
      if (users.length && !globals().json) process.stderr.write(`These apps go through the VPN and will have no internet: ${users.join(', ')}\n`);
      if (!opts.yes && !(await confirm('Remove the VPN?'))) throw new HarborError('INVALID_REQUEST', 'not removed', { nextAction: 'Re-run with --yes to remove it non-interactively.' });
      await api.delete('/v1/vpn');
      const v = await api.get<VpnDto>('/v1/vpn');
      out(v, () => vpnText(v));
    });
}
