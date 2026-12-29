// `harbor spaces …` (decision 202): named groups of apps; a shared network is an explicit opt-in.
import type { Command } from 'commander';
import { resolveInstance } from '../args.js';
import type { ApiClient } from '../client.js';
import type { CliDeps } from '../context.js';
import { confirm } from '../prompt.js';
import type { SpaceDto, SpaceEffectDto, SpacesDto } from '../../contracts/api.js';
import { HarborError } from '../../errors.js';
import { SHARED_WARNING } from '../../planner/spaces.js';

const INTERNET = { direct: 'direct', vpn: 'through the VPN', offline: 'offline' } as const;
const TAILSCALE = { on: 'its apps open with Tailscale', off: 'its apps are kept off Tailscale' } as const;

function spacesText(items: SpaceDto[]): string {
  if (!items.length) return 'No spaces. Make one: harbor spaces create <name> --app <app>';
  return items
    .map((s) => {
      const head = `${s.name} (${s.id})${s.shared ? `  shared network ${s.network}` : ''}`;
      const decides = [...(s.internet ? [`  internet: ${INTERNET[s.internet]} (the space decides)`] : []), ...(s.tailnet ? [`  Tailscale: ${TAILSCALE[s.tailnet]} (the space decides)`] : [])];
      const apps = s.apps.length ? s.apps.map((a) => `  ${a.name}${s.shared && a.addresses.length ? `  ${a.addresses.map((x) => x.address).join('  ')}` : ''}`) : ['  (no apps)'];
      return [head, ...decides, ...apps, ...s.conflicts.map((c) => `  left out: ${c}`)].join('\n');
    })
    .join('\n\n');
}
// What a change does to the apps, one line each.
export function effectText(e: SpaceEffectDto): string {
  const lines = e.apps.map((a) => {
    const what = [
      ...(a.internet ? [`internet ${INTERNET[a.internet.from]} -> ${INTERNET[a.internet.to]}`] : []),
      ...(a.tailnet ? [a.tailnet.from === a.tailnet.to ? 'its Tailscale addresses change' : a.tailnet.to ? 'gets a Tailscale address' : 'loses its Tailscale address'] : []),
      ...(a.network ? [a.network.to ? 'joins the shared network' : 'leaves the shared network'] : []),
    ];
    return `  ${a.name}: ${what.join(', ')}${a.restarts ? ' (restarts for a few seconds)' : ''}`;
  });
  return [...lines, ...e.cannotFollow.map((c) => `  ${c.name} does not follow${c.internet ? `, it stays ${INTERNET[c.internet]}` : ''}: ${c.reason}. ${c.nextAction}`), ...e.warnings].join('\n');
}
async function resolveSpace(api: ApiClient, ref: string): Promise<SpaceDto> {
  const { items } = await api.get<SpacesDto>('/v1/spaces');
  const s = items.find((x) => x.id === ref) ?? items.find((x) => x.name.toLowerCase() === ref.toLowerCase());
  if (!s) throw new HarborError('NOT_FOUND', `no space called ${ref}`, { nextAction: 'List them: harbor spaces' });
  return s;
}

export function registerSpaces(program: Command, { globals, client, out }: CliDeps): void {
  async function confirmShare(yes: boolean): Promise<void> {
    if (!globals().json) process.stderr.write(`${SHARED_WARNING}\n`);
    if (!yes && !(await confirm('Share one network between the apps of this space?'))) throw new HarborError('INVALID_REQUEST', 'not shared', { nextAction: 'Re-run with --yes to share it non-interactively.' });
  }

  // Say what the change does first; ask when it opens an app up or restarts one. Returns the confirmations it carries.
  async function agree(api: ApiClient, change: Record<string, unknown>, yes: boolean, question: string): Promise<Record<string, true>> {
    const e = await api.post<SpaceEffectDto>('/v1/spaces/preview', change);
    const text = effectText(e);
    const matters = e.apps.some((a) => a.restarts || a.internet || a.tailnet) || e.cannotFollow.length > 0;
    if (text && matters && !globals().json) process.stderr.write(`${text}\n`);
    const opens = e.confirm.filter((c) => c !== 'confirmShared');
    if ((opens.length || e.apps.some((a) => a.restarts)) && !yes && !(await confirm(question))) throw new HarborError('INVALID_REQUEST', 'nothing was changed', { nextAction: 'Re-run with --yes to do it non-interactively.' });
    return Object.fromEntries(opens.map((c) => [c, true]));
  }

  const spacesCmd = program.command('spaces').description('spaces: named groups of apps, optionally on one shared private network');
  spacesCmd.action(async () => {
    const { items } = await client().get<SpacesDto>('/v1/spaces');
    out(items, () => spacesText(items));
  });
  spacesCmd
    .command('create <name>')
    .description('make a space (apps named with --app leave any other space)')
    .option('--app <app...>', 'apps to put in it', [])
    .option('--yes', 'do it without the question (asked only when an app leaves a space that decided for it)', false)
    .action(async (name: string, opts: { app: string[]; yes: boolean }) => {
      const api = client();
      const apps = await Promise.all(opts.app.map(async (a) => (await resolveInstance(api, a)).id));
      const s = await api.post<SpaceDto>('/v1/spaces', { name, apps, ...(await agree(api, { name, apps }, opts.yes, 'Make this space?')) });
      out(s, () => spacesText([s]));
    });
  for (const [verb, help] of [
    ['add', 'put apps in a space (they leave any other space)'],
    ['remove', 'take apps out of a space (they stay installed)'],
  ] as const) {
    spacesCmd
      .command(`${verb} <space> <apps...>`)
      .description(help)
      .option('--yes', "do it without the question (asked when an app's connection changes)", false)
      .action(async (ref: string, refs: string[], opts: { yes: boolean }) => {
        const api = client();
        const s = await resolveSpace(api, ref);
        const ids = await Promise.all(refs.map(async (a) => (await resolveInstance(api, a)).id));
        const cur = s.apps.map((a) => a.instanceId);
        const apps = verb === 'add' ? [...cur, ...ids.filter((i) => !cur.includes(i))] : cur.filter((i) => !ids.includes(i));
        const next = await api.post<SpaceDto>(`/v1/spaces/${s.id}`, { apps, ...(await agree(api, { id: s.id, apps }, opts.yes, 'Go on?')) }, {}, 'PATCH');
        out(next, () => spacesText([next]));
      });
  }
  spacesCmd
    .command('rename <space> <name>')
    .description('rename a space')
    .action(async (ref: string, name: string) => {
      const api = client();
      const s = await resolveSpace(api, ref);
      const next = await api.post<SpaceDto>(`/v1/spaces/${s.id}`, { name }, {}, 'PATCH');
      out(next, () => spacesText([next]));
    });
  spacesCmd
    .command('share <space>')
    .description('put every service of the space\'s apps on one private network (insecure by design: databases included)')
    .option('--yes', 'share without the question', false)
    .action(async (ref: string, opts: { yes: boolean }) => {
      const api = client();
      const s = await resolveSpace(api, ref);
      if (!s.shared) await confirmShare(opts.yes);
      const next = await api.post<SpaceDto>(`/v1/spaces/${s.id}`, { shared: true, confirmShared: true }, {}, 'PATCH');
      out(next, () => spacesText([next]));
    });
  spacesCmd
    .command('unshare <space>')
    .description('take the space\'s apps off their shared network (the network is deleted)')
    .action(async (ref: string) => {
      const api = client();
      const s = await resolveSpace(api, ref);
      const next = await api.post<SpaceDto>(`/v1/spaces/${s.id}`, { shared: false }, {}, 'PATCH');
      out(next, () => spacesText([next]));
    });
  for (const [verb, field, values, help] of [
    ['internet', 'internet', ['each', 'direct', 'vpn', 'offline'], 'how every app of the space reaches the internet, now and later: each (each app chooses), direct, vpn or offline'],
    ['tailscale', 'tailnet', ['each', 'on', 'off'], 'open every app of the space with Tailscale, now and later: each (each app chooses), on or off'],
  ] as const) {
    spacesCmd
      .command(`${verb} <space> <${values.join('|')}>`)
      .description(help)
      .option('--yes', 'do it without the question', false)
      .action(async (ref: string, value: string, opts: { yes: boolean }) => {
        if (!(values as readonly string[]).includes(value)) throw new HarborError('INVALID_REQUEST', `expected ${values.join(', ')}`);
        const api = client();
        const s = await resolveSpace(api, ref);
        const change = { [field]: value === 'each' ? null : value };
        const next = await api.post<SpaceDto>(`/v1/spaces/${s.id}`, { ...change, ...(await agree(api, { id: s.id, ...change }, opts.yes, 'Go on?')) }, {}, 'PATCH');
        out(next, () => spacesText([next]));
      });
  }
  spacesCmd
    .command('delete <space>')
    .description('delete a space; its apps stay installed')
    .option('--yes', "do it without the question (asked when an app's connection changes)", false)
    .action(async (ref: string, opts: { yes: boolean }) => {
      const api = client();
      const s = await resolveSpace(api, ref);
      const confirms = Object.keys(await agree(api, { id: s.id, remove: true }, opts.yes, `Delete the space ${s.name}?`)).map((c) => `${c}=true`);
      await api.delete(`/v1/spaces/${s.id}${confirms.length ? `?${confirms.join('&')}` : ''}`);
      const { items } = await api.get<SpacesDto>('/v1/spaces');
      out(items, () => spacesText(items));
    });
}
