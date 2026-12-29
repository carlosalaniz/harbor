// `harbor notifications …`: what Harbor has to tell you, and where else it sends it (the console's bell and
// Settings → Messages to your phone).
import type { Command } from 'commander';
import { readUserFile } from '../args.js';
import type { CliDeps } from '../context.js';
import { promptHidden, readStdinAll } from '../prompt.js';
import { table } from '../text.js';
import type { NotificationChannelDto, NotificationsDto } from '../../contracts/api.js';
import { HarborError } from '../../errors.js';

type Channels = { channels: NotificationChannelDto[] };
type Severity = NonNullable<NotificationChannelDto['minSeverity']>;
interface AddOptions {
  server: string;
  smtp?: string;
  tls: boolean;
  user?: string;
  from?: string;
  secretStdin: boolean;
  secretFile?: string;
  severity: string;
}

function notificationsText(n: NotificationsDto): string {
  if (!n.items.length) return 'No notifications.';
  return n.items.map((x) => `${x.read ? ' ' : '*'} ${x.createdAt}  ${x.severity.toUpperCase()}  ${x.title}\n    ${x.body}\n    id ${x.id}`).join('\n');
}

const sendsTo = (c: NotificationChannelDto): string => (c.kind === 'ntfy' ? `${c.server} topic ${c.topic}` : c.kind === 'webhook' ? c.url : `${c.to} (from ${c.from}, through ${c.smtp.host}:${c.smtp.port})`);
const hasSecret = (c: NotificationChannelDto): boolean => Boolean(c.kind === 'ntfy' ? c.token : c.kind === 'webhook' ? c.secret : c.smtp.pass);

function channelsText({ channels }: Channels): string {
  if (!channels.length) return 'Notifications stay in Harbor. Send them somewhere too: harbor notifications channels add --help';
  return table([['NO', 'KIND', 'SENDS TO', 'FROM SEVERITY', 'SECRET'], ...channels.map((c, i) => [String(i + 1), c.kind, sendsTo(c), c.minSeverity ?? 'info', hasSecret(c) ? 'set' : '-'])]);
}

function newChannel(kind: string, to: string, o: AddOptions, secret: string | undefined): NotificationChannelDto {
  if (!['info', 'warning', 'error'].includes(o.severity)) throw new HarborError('INVALID_REQUEST', `--severity expects info, warning or error, got ${o.severity}`);
  const minSeverity = o.severity as Severity;
  if (kind === 'ntfy') return { kind, server: o.server, topic: to, ...(secret ? { token: secret } : {}), minSeverity };
  if (kind === 'webhook') return { kind, url: to, ...(secret ? { secret } : {}), minSeverity };
  if (kind !== 'email') throw new HarborError('INVALID_REQUEST', `expected ntfy, webhook or email, got ${kind}`);
  const [, host, port] = /^(.+):([0-9]+)$/.exec(o.smtp ?? '') ?? [];
  if (!host || !port || !o.from) throw new HarborError('INVALID_REQUEST', 'email needs --smtp <host:port> and --from <address>');
  return { kind, smtp: { host, port: Number(port), secure: o.tls, ...(o.user ? { user: o.user } : {}), ...(secret ? { pass: secret } : {}) }, from: o.from, to, minSeverity };
}

export function registerNotifications(program: Command, { client, out }: CliDeps): void {
  const cmd = program
    .command('notifications')
    .description('what Harbor has to tell you, newest first (* = not read yet)')
    .option('--unread', 'only the ones not read yet', false)
    .action(async (opts: { unread: boolean }) => {
      const n = await client().get<NotificationsDto>(`/v1/notifications${opts.unread ? '?unread=true' : ''}`);
      out(n, () => notificationsText(n));
    });
  cmd
    .command('read <id|all>')
    .description('mark one notification, or all of them, as read')
    .action(async (id: string) => {
      const n = await client().post<NotificationsDto>(id === 'all' ? '/v1/notifications/read-all' : `/v1/notifications/${encodeURIComponent(id)}/read`, {});
      out(n, () => `${id === 'all' ? 'All marked' : 'Marked'} as read; ${n.unread} not read yet.`);
    });
  cmd
    .command('dismiss <id|all>')
    .description('delete one notification, or all of them; a problem that is still there comes back')
    .action(async (id: string) => {
      const api = client();
      await api.delete(id === 'all' ? '/v1/notifications' : `/v1/notifications/${encodeURIComponent(id)}`);
      const n = await api.get<NotificationsDto>('/v1/notifications');
      out(n, () => `Dismissed; ${n.items.length} left.`);
    });

  const channels = cmd.command('channels').description('where Harbor also sends its notifications (ntfy, a webhook or email); passwords are never shown');
  channels.action(async () => {
    const c = await client().get<Channels>('/v1/notifications/channels');
    out(c, () => channelsText(c));
  });
  channels
    .command('add <ntfy|webhook|email> <topic|address>')
    .description('add one: ntfy <topic>, webhook <https address>, or email <to address> --smtp <host:port> --from <address>')
    .option('--server <address>', 'ntfy: the server', 'https://ntfy.sh')
    .option('--smtp <host:port>', 'email: the mail server, e.g. smtp.example.com:587')
    .option('--tls', 'email: the mail server expects TLS from the first byte (usually port 465)', false)
    .option('--user <name>', 'email: the login of the mail server')
    .option('--from <address>', 'email: the sender')
    .option('--secret-stdin', 'read the ntfy access token, the webhook signing secret or the mail password from stdin (a hidden prompt on a terminal)', false)
    .option('--secret-file <file>', 'the same, from a file')
    .option('--severity <info|warning|error>', 'send only this severity and worse', 'info')
    .action(async (kind: string, to: string, opts: AddOptions) => {
      if (opts.secretStdin && opts.secretFile) throw new HarborError('INVALID_REQUEST', 'use --secret-stdin or --secret-file, not both');
      newChannel(kind, to, opts, undefined); // a wrong option is said before the secret is asked for
      const secret = opts.secretFile ? readUserFile(opts.secretFile).toString('utf8').trim() : opts.secretStdin ? (process.stdin.isTTY ? await promptHidden('Token, secret or mail password: ') : await readStdinAll()).trim() : undefined;
      if (secret === '') throw new HarborError('INVALID_REQUEST', 'the secret is empty; nothing was added');
      const api = client();
      const now = await api.get<Channels>('/v1/notifications/channels');
      const c = await api.post<Channels>('/v1/notifications/channels', { channels: [...now.channels, newChannel(kind, to, opts, secret)] }, {}, 'PUT');
      out(c, () => `${channelsText(c)}\nTry it with: harbor notifications channels test`);
    });
  channels
    .command('remove <number>')
    .description('stop sending to one (its number is in the list: harbor notifications channels)')
    .action(async (number: string) => {
      const api = client();
      const now = await api.get<Channels>('/v1/notifications/channels');
      const at = /^[1-9][0-9]*$/.test(number) ? Number(number) - 1 : -1;
      if (!now.channels[at]) throw new HarborError('NOT_FOUND', `there is no channel number ${number}`, { nextAction: 'List them: harbor notifications channels' });
      const c = await api.post<Channels>('/v1/notifications/channels', { channels: now.channels.filter((_, i) => i !== at) }, {}, 'PUT');
      out(c, () => channelsText(c));
    });
  channels
    .command('test')
    .description('send a test notification to every channel (exit 1 when one did not take it)')
    .action(async () => {
      const r = await client().post<{ results: { kind: string; ok: boolean; error: string | null }[] }>('/v1/notifications/channels/test', {});
      if (r.results.some((x) => !x.ok)) process.exitCode = 1;
      out(r, () => (r.results.length ? r.results.map((x) => `${x.kind}: ${x.ok ? 'sent' : `failed: ${x.error ?? 'no reason was given'}`}`).join('\n') : 'There is no channel to test.'));
    });
}
