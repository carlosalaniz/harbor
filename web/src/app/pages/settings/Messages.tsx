import { useEffect, useState, type FormEvent } from 'react';
import type { NotificationChannelDto } from '../../../../../src/contracts/api';
import { api } from '../../../api';
import { Dialog } from '../../components';
import { GoRow, RowGroup } from '../../rows';
import { CHANNEL_NAME, SEVERITY, channelTo } from '../../settings-text';
import { SubPage } from '../../SubPage';
import { Say, errText, type PageHead, type Said } from './parts';

type Channel = NotificationChannelDto;
const MAX = 5; // the daemon takes no more
const NEW: { label: string; sub?: string; channel: Channel }[] = [
  { label: 'Add email…', channel: { kind: 'email', smtp: { host: '', port: 587, secure: false }, from: '', to: '' } },
  { label: 'Add ntfy…', sub: 'A free app for your phone', channel: { kind: 'ntfy', server: 'https://ntfy.sh', topic: '' } },
  { label: 'Add a webhook…', sub: 'For another program', channel: { kind: 'webhook', url: '' } },
];

// Where else Harbor sends its notifications: email, ntfy, webhook. Secrets are write-only.
export function Notifications({ head }: { head: PageHead }) {
  const [channels, setChannels] = useState<Channel[] | null>(null);
  const [open, setOpen] = useState<{ at: number | null; channel: Channel } | null>(null);
  const [tested, setTested] = useState<{ ok: boolean }[] | null>(null); // the answers of the last test, in the order of the list
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState<Said>(null);
  useEffect(() => {
    api.notificationChannels().then((r) => setChannels(r.channels), (e) => setSaid({ tone: 'bad', text: errText(e) }));
  }, []);
  const store = async (next: Channel[], text: string) => {
    setChannels((await api.setNotificationChannels(next)).channels);
    setTested(null);
    setOpen(null);
    setSaid({ tone: 'ok', text });
  };
  const test = async () => {
    setBusy(true);
    setSaid(null);
    try {
      const { results } = await api.testNotificationChannels();
      const failed = results.filter((x) => !x.ok);
      setTested(results);
      setSaid(failed.length ? { tone: 'bad', text: `The test did not arrive everywhere. ${failed.map((f) => `${CHANNEL_NAME[f.kind as Channel['kind']] ?? f.kind}: ${f.error ?? 'unknown error'}`).join('. ')}` } : { tone: 'ok', text: `Test sent to ${results.length === 1 ? '1 place' : `${results.length} places`}. Look if it arrived.` });
    } catch (e) {
      setSaid({ tone: 'bad', text: errText(e) });
    } finally {
      setBusy(false);
    }
  };
  const full = (channels?.length ?? 0) >= MAX;
  return (
    <SubPage {...head} lead="Harbor always shows them under Notifications. It can also send them.">
      <Say said={said} />
      {channels && (
        <RowGroup title="Harbor also sends to" level={2}>
          {channels.map((ch, at) => {
            const t = tested?.[at];
            return (
              <GoRow
                key={at}
                label={CHANNEL_NAME[ch.kind]}
                sub={`${channelTo(ch)} · ${SEVERITY[ch.minSeverity ?? 'info'].toLowerCase()}`}
                {...(t ? { dot: t.ok ? ('ok' as const) : ('bad' as const), value: t.ok ? 'Test sent' : 'Test failed', warn: !t.ok } : {})}
                onGo={() => (setSaid(null), setOpen({ at, channel: ch }))}
              />
            );
          })}
          {NEW.map((n) => (
            <GoRow key={n.label} label={n.label} sub={full ? `Harbor sends to ${MAX} places at most` : n.sub} disabled={full} onGo={() => (setSaid(null), setOpen({ at: null, channel: n.channel }))} />
          ))}
        </RowGroup>
      )}
      {channels && channels.length > 0 && (
        <div className="row">
          <button className="btn" disabled={busy} onClick={() => void test()}>
            {busy ? 'Sending…' : 'Send a test'}
          </button>
        </div>
      )}
      {channels && open && (
        <ChannelDialog
          first={open.channel}
          isNew={open.at === null}
          onClose={() => setOpen(null)}
          onSave={(ch) => store(open.at === null ? [...channels, ch] : channels.map((x, i) => (i === open.at ? ch : x)), `${CHANNEL_NAME[ch.kind]} is saved. Send a test to see if it arrives.`)}
          onRemove={() => store(channels.filter((_, i) => i !== open.at), `Harbor does not send to ${channelTo(open.channel)} any more.`)}
        />
      )}
    </SubPage>
  );
}

function ChannelDialog({ first, isNew, onClose, onSave, onRemove }: { first: Channel; isNew: boolean; onClose: () => void; onSave: (ch: Channel) => Promise<void>; onRemove: () => Promise<void> }) {
  const [ch, setCh] = useState(first);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async (what: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await what(); // closes this window
    } catch (e) {
      setError(errText(e));
      setBusy(false);
    }
  };
  return (
    <Dialog title={isNew ? (ch.kind === 'webhook' ? 'Add a webhook' : `Add ${ch.kind}`) : CHANNEL_NAME[ch.kind]} onClose={onClose}>
      <form className="stack" onSubmit={(e: FormEvent) => (e.preventDefault(), void run(() => onSave(ch)))}>
        <ChannelFields ch={ch} onChange={setCh} />
        <label>
          What to send
          <select value={ch.minSeverity ?? 'info'} onChange={(e) => setCh({ ...ch, minSeverity: e.target.value as keyof typeof SEVERITY })}>
            {(Object.keys(SEVERITY) as (keyof typeof SEVERITY)[]).map((s) => (
              <option key={s} value={s}>
                {SEVERITY[s]}
              </option>
            ))}
          </select>
        </label>
        {error && <Say said={{ tone: 'bad', text: error }} />}
        <div className="row wrap end">
          {!isNew && (
            <button className="btn danger" type="button" disabled={busy} onClick={() => void run(onRemove)}>
              Remove
            </button>
          )}
          <button className="btn" type="button" onClick={onClose}>
            Cancel
          </button>
          <button className="btn primary" type="submit" disabled={busy}>
            {busy ? 'Saving…' : 'Save'}
          </button>
        </div>
      </form>
    </Dialog>
  );
}

function ChannelFields({ ch, onChange }: { ch: Channel; onChange: (ch: Channel) => void }) {
  if (ch.kind === 'ntfy')
    return (
      <>
        <p className="muted small">
          Install the{' '}
          <a href="https://ntfy.sh" target="_blank" rel="noopener noreferrer">
            ntfy app
          </a>{' '}
          on your phone and follow a topic there. Type the same topic here. Choose one that is hard to guess: who knows it can read your messages.
        </p>
        <label>
          Topic
          <input value={ch.topic} onChange={(e) => onChange({ ...ch, topic: e.target.value })} placeholder="my-harbor-7f3k" required autoComplete="off" />
        </label>
        <label>
          Server
          <input value={ch.server} onChange={(e) => onChange({ ...ch, server: e.target.value })} placeholder="https://ntfy.sh" required autoComplete="off" />
        </label>
        <label>
          Access token (optional)
          <input type="password" autoComplete="off" value={ch.token ?? ''} onChange={(e) => onChange({ ...ch, token: e.target.value })} />
        </label>
      </>
    );
  if (ch.kind === 'webhook')
    return (
      <>
        <p className="muted small">Harbor sends each message to this address, for a program of yours to read.</p>
        <label>
          Address
          <input value={ch.url} onChange={(e) => onChange({ ...ch, url: e.target.value })} placeholder="https://…" required autoComplete="off" />
        </label>
        <label>
          Signing secret (optional)
          <input type="password" autoComplete="off" value={ch.secret ?? ''} onChange={(e) => onChange({ ...ch, secret: e.target.value })} />
        </label>
      </>
    );
  const smtp = (o: Partial<typeof ch.smtp>) => onChange({ ...ch, smtp: { ...ch.smtp, ...o } });
  return (
    <>
      <label>
        To
        <input value={ch.to} onChange={(e) => onChange({ ...ch, to: e.target.value })} placeholder="you@example.org" required />
      </label>
      <label>
        From
        <input value={ch.from} onChange={(e) => onChange({ ...ch, from: e.target.value })} placeholder="harbor@example.org" required />
      </label>
      <label>
        Mail server (SMTP)
        <input value={ch.smtp.host} onChange={(e) => smtp({ host: e.target.value })} placeholder="smtp.example.org" required autoComplete="off" />
      </label>
      <label>
        Port
        <input type="number" min={1} max={65535} value={ch.smtp.port} onChange={(e) => smtp({ port: Number(e.target.value) })} required />
      </label>
      <label className="check">
        <input type="checkbox" checked={ch.smtp.secure} onChange={(e) => smtp({ secure: e.target.checked })} /> TLS from the start (port 465)
      </label>
      <label>
        User (optional)
        <input value={ch.smtp.user ?? ''} onChange={(e) => smtp({ user: e.target.value })} autoComplete="off" />
      </label>
      <label>
        Password (optional)
        <input type="password" autoComplete="off" value={ch.smtp.pass ?? ''} onChange={(e) => smtp({ pass: e.target.value })} />
      </label>
    </>
  );
}
