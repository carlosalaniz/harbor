// Addresses beyond this machine: domains, publishing, the main address, Tailscale.
import type { Command } from 'commander';
import { resolveInstance } from '../args.js';
import type { CliDeps } from '../context.js';
import { confirm, readStdinAll } from '../prompt.js';
import { table } from '../text.js';
import type { DomainDto, DomainsDto, ExposureDto, TailnetAllDto, UiExposureDto } from '../../contracts/api.js';
import { HarborError } from '../../errors.js';

const exposuresTable = (items: ExposureDto[], ui: UiExposureDto | null) =>
  table([
    ['INSTANCE', 'ENDPOINT', 'VIA', 'URL', 'PROTECTION', 'STATE', 'PRIMARY', 'NOTE'],
    ...(ui ? [['(harbor ui)', '-', ui.via, ui.url, '-', ui.state, '-', ui.note ?? '']] : []),
    ...items.map((e) => [e.instanceName, e.endpointId, e.via, e.url, e.protection, e.state, e.isPrimary ? 'yes' : '', e.note ?? '']),
  ]);

// Decision 177: "Give every app a Tailscale address" (Who can open my apps → Tailscale, from the terminal).
function everyAppText(p: TailnetAllDto): string {
  const head = p.status === 'off' ? 'Every app on Tailscale: OFF (apps are published one by one). Turn on with: harbor tailscale every-app on' : p.status === 'waiting' ? `Every app on Tailscale: ON, waiting: ${p.reason}.\nNext: ${p.nextAction}` : 'Every app on Tailscale: ON';
  const rows = p.apps.map((a) => [a.name, a.state, a.url ?? a.note ?? '']);
  return rows.length ? `${head}\n${table([['APP', 'STATE', 'ADDRESS / NOTE'], ...rows])}` : head;
}

export function registerPublishing(program: Command, { globals, client, out, approveAndApply, createPlan }: CliDeps): void {
  const domainsCmd = program.command('domains').description('public domains for publishing: register, check DNS, forget');
  domainsCmd.action(async () => {
    const d = await client().get<DomainsDto>('/v1/domains');
    out(d, () => [`This machine's public address: ${d.publicIp.v4 ?? '?'}${d.publicIp.v6 ? ` / ${d.publicIp.v6}` : ''}${d.publicIp.error ? ` (${d.publicIp.error})` : ''}`, table([['DOMAIN', 'DNS', 'RESOLVES TO', 'USED BY', 'CHECKED'], ...d.items.map((i) => [i.hostname, i.dns.state.replace('_', ' '), i.dns.addresses.join(', ') || '-', i.usedBy ? `${i.usedBy.instanceName} (${i.usedBy.exposureState})` : '-', i.dns.checkedAt ?? '-'])])].join('\n'));
  });
  domainsCmd
    .command('add <hostname>')
    .description('register a domain you own and check that it points at this machine')
    .action(async (hostname: string) => {
      const d = await client().post<DomainDto>('/v1/domains', { hostname });
      out(d, () => `${d.hostname}: ${d.dns.state.replace('_', ' ')}${d.dns.note ? ` — ${d.dns.note}` : ''}`);
    });
  domainsCmd
    .command('check <hostname>')
    .description('re-check a registered domain')
    .action(async (hostname: string) => {
      const d = await client().post<DomainDto>(`/v1/domains/${hostname}/check`, {});
      out(d, () => `${d.hostname}: ${d.dns.state.replace('_', ' ')}${d.dns.note ? ` — ${d.dns.note}` : ''}`);
    });
  domainsCmd
    .command('forget <hostname>')
    .description('forget a registered domain (refused while an app is published at it)')
    .action(async (hostname: string) => {
      await client().delete(`/v1/domains/${hostname}`);
      out({ hostname, forgotten: true }, () => `${hostname} forgotten.`);
    });

  program
    .command('exposures')
    .description('list published addresses (tailnet/public) and the UI exposure')
    .action(async () => {
      const r = await client().get<{ items: ExposureDto[]; ui: UiExposureDto | null }>('/v1/exposures');
      out(r, () => (r.items.length || r.ui ? exposuresTable(r.items, r.ui) : 'No exposures. Everything is loopback-only.'));
    });

  program
    .command('expose [instance]')
    .description('publish an instance endpoint: --via tailnet (same port on your tailnet), --via public --host <fqdn> (Caddy, Let\'s Encrypt) or --via proxy --host <fqdn> --proxy-from <ip> (your own reverse proxy); --ui exposes the Harbor UI on the tailnet')
    .requiredOption('--via <tailnet|public|proxy>', 'tailnet (your Tailscale devices), public (the internet) or proxy (your own reverse proxy)')
    .option('--proxy-from <ip>', 'via proxy: the LAN address your reverse proxy connects from')
    .option('--endpoint <id>', 'endpoint id (default: the package primary endpoint)')
    .option('--host <fqdn>', 'public hostname (public/proxy); run again with another --host to add a second public name')
    .option('--protect <none|basic>', 'basic-auth protection (public only; default basic for an app that does not always ask for its own login)')
    .option('--primary', 'make this the primary address (re-renders apps that embed their base URL)', false)
    .option('--ui', 'expose the Harbor UI itself on the tailnet (never public)', false)
    .option('--credentials-file <path>', 'write the one-time basic-auth login to this new file (0600) instead of the terminal')
    .option('--yes', 'approve without prompting', false)
    .option('--no-wait', 'return after submission')
    .action(async (ref: string | undefined, opts: { via: string; endpoint?: string; host?: string; protect?: string; proxyFrom?: string; primary: boolean; ui: boolean; credentialsFile?: string; yes: boolean; wait: boolean }) => {
      const api = client();
      if (opts.ui) {
        if (opts.via !== 'tailnet') throw new HarborError('INVALID_REQUEST', 'the Harbor UI can only be exposed on the tailnet');
        const ui = await api.post<UiExposureDto>('/v1/ui-exposure', { via: 'tailnet' }, {}, 'PUT');
        out(ui, () => `Harbor UI exposed on the tailnet: ${ui.url}\nLog in from a device on your tailnet; tailnet ACLs govern access.`);
        return;
      }
      const plan = await createPlan(api, 'expose', ref, undefined, { via: opts.via, ...(opts.endpoint ? { endpointId: opts.endpoint } : {}), ...(opts.host ? { hostname: opts.host } : {}), ...(opts.protect ? { protection: opts.protect } : {}), ...(opts.proxyFrom ? { proxyFrom: opts.proxyFrom } : {}), ...(opts.primary ? { makePrimary: true } : {}) });
      await approveAndApply(api, plan, { yes: opts.yes, wait: opts.wait, ...(opts.credentialsFile ? { credentialsFile: opts.credentialsFile } : {}) });
    });

  program
    .command('unexpose [instance]')
    .description('withdraw a published address (--via tailnet|public|proxy; --host picks one of several public names); --ui withdraws the Harbor UI tailnet exposure')
    .requiredOption('--via <tailnet|public|proxy>', 'tailnet (your Tailscale devices), public (the internet) or proxy (your own reverse proxy)')
    .option('--endpoint <id>', 'endpoint id (default: the package primary endpoint)')
    .option('--host <fqdn>', 'the public hostname to withdraw (required when the app has several)')
    .option('--ui', 'withdraw the Harbor UI exposure', false)
    .option('--yes', 'approve without prompting', false)
    .option('--no-wait', 'return after submission')
    .action(async (ref: string | undefined, opts: { via: string; endpoint?: string; host?: string; ui: boolean; yes: boolean; wait: boolean }) => {
      const api = client();
      if (opts.ui) {
        await api.delete('/v1/ui-exposure');
        out({ uiExposed: false }, () => 'Harbor UI tailnet exposure withdrawn.');
        return;
      }
      const plan = await createPlan(api, 'unexpose', ref, undefined, { via: opts.via, ...(opts.endpoint ? { endpointId: opts.endpoint } : {}), ...(opts.host ? { hostname: opts.host } : {}) });
      await approveAndApply(api, plan, { yes: opts.yes, wait: opts.wait });
    });

  program
    .command('primary <instance> <loopback|tailnet|public>')
    .description('choose which address an app treats as its base URL (re-renders and recreates containers if the package embeds it); public --host <fqdn> picks one of several public names')
    .option('--host <fqdn>', 'public only: the public hostname to make the main one (default: the first published)')
    .option('--yes', 'approve without prompting', false)
    .option('--no-wait', 'return after submission')
    .action(async (ref: string, primary: string, opts: { host?: string; yes: boolean; wait: boolean }) => {
      const api = client();
      const plan = await createPlan(api, 'reconfigure', ref, undefined, { primary, ...(opts.host ? { hostname: opts.host } : {}) });
      await approveAndApply(api, plan, { yes: opts.yes, wait: opts.wait });
    });

  const tailscaleCmd = program.command('tailscale').description('remote access: log this host into or out of your tailnet');
  tailscaleCmd
    .command('login')
    .description('log in with an auth key from stdin (--authkey-stdin) or print a login URL to open in a browser')
    .option('--authkey-stdin', 'read a tailnet auth key from stdin', false)
    .action(async (opts: { authkeyStdin: boolean }) => {
      const api = client();
      const authKey = opts.authkeyStdin ? (await readStdinAll()).trim() : null;
      const r = await api.post<{ loginUrl: string | null; status: string }>('/v1/platform-tools/tailscale/login', authKey ? { authKey } : {});
      out(r, () => (r.loginUrl ? `Open this URL in a browser to approve the host, then run \`harbor tools\`: ${r.loginUrl}` : 'Logged in. Run `harbor tools` to see the node name.'));
    });
  tailscaleCmd
    .command('logout')
    .description('log this host out of the tailnet')
    .action(async () => {
      await client().post('/v1/platform-tools/tailscale/logout', {});
      out({ loggedOut: true }, () => 'Logged out of the tailnet.');
    });

  tailscaleCmd
    .command('every-app [on|off]')
    .description('show (no argument) or turn on/off "every app gets a Tailscale address"; with --app <app>, on/off is that app\'s own "On Tailscale" switch')
    .option('--app <app>', 'one app\'s switch: off = keep it off the tailnet (an address it has stays until you withdraw it), on = let Harbor publish it again')
    .option('--yes', 'turn it on without the question (the apps that get an address are still listed)', false)
    .action(async (state: string | undefined, opts: { app?: string; yes: boolean }) => {
      if (state !== undefined && state !== 'on' && state !== 'off') throw new HarborError('INVALID_REQUEST', 'expected "on" or "off"');
      const api = client();
      if (opts.app) {
        if (state === undefined) throw new HarborError('INVALID_REQUEST', 'say on (Harbor may give it an address) or off (keep it off the tailnet)', { nextAction: `harbor tailscale every-app --app ${opts.app} off` });
        const inst = await resolveInstance(api, opts.app);
        const p = await api.post<TailnetAllDto>(`/v1/instances/${inst.id}/tailnet-all`, { included: state === 'on' }, {}, 'PUT');
        out(p, () => (state === 'off' ? `${inst.name} stays off the tailnet.${inst.endpoints.some((e) => e.urls.tailnet) ? ` It keeps its current address until you withdraw it: harbor unexpose ${inst.name} --via tailnet` : ''}` : `${inst.name} is on Tailscale again: it gets its address at the next check${p.enabled ? '' : ' once every-app is on'}.`) + '\n' + everyAppText(p));
        return;
      }
      if (state === undefined) {
        const p = await api.get<TailnetAllDto>('/v1/exposures/tailnet-all');
        out(p, () => everyAppText(p));
        return;
      }
      if (state === 'on') {
        // the console's review, in the terminal: what gets an address, then a yes (--yes skips the question only)
        const before = await api.get<TailnetAllDto>('/v1/exposures/tailnet-all');
        if (!before.enabled) {
          const toGet = before.apps.filter((a) => a.state !== 'published' && a.state !== 'excluded').map((a) => a.name);
          const keptOff = before.apps.filter((a) => a.state === 'excluded').map((a) => a.name);
          const review = [
            'Every app gets an address on your tailnet: any device on your tailnet can reach it.',
            toGet.length ? `These apps get one, one at a time: ${toGet.join(', ')}.` : 'Every app already has one.',
            ...(keptOff.length ? [`Kept off: ${keptOff.join(', ')} (harbor tailscale every-app --app <app> on includes one).`] : []),
            'New installs get theirs once they run, before you have created their account: create it right away.',
            "They share this machine's one tailnet name, so your browser shares their cookies between them.",
            'Turning this off later never withdraws an address.',
          ];
          if (!globals().json) process.stderr.write(review.join('\n') + '\n');
          if (!opts.yes && !(await confirm('Give every app a Tailscale address?'))) throw new HarborError('INVALID_REQUEST', 'not turned on', { nextAction: 'Re-run with --yes to turn it on non-interactively.' });
        }
      }
      const p = await api.post<TailnetAllDto>('/v1/exposures/tailnet-all', { enabled: state === 'on' }, {}, 'PUT');
      out(p, () => (state === 'on' ? 'Every app on Tailscale is on. Harbor publishes them one at a time.\n' : 'Turned off. Apps keep the addresses they have; withdraw one with: harbor unexpose <app> --via tailnet\n') + everyAppText(p));
    });
}
