// Who can open my apps → Internet → Who may come in (Access Guard, decision 207): everybody, or only the addresses on the
// list; all others are dropped before a connection opens. The list, who was turned away (packet counts, tags, where they
// are), what always gets in and, with an IP lookup app installed (decision 209), an online check.
import { useCallback, useEffect, useState } from 'react';
import type { AccessGuardDto, BlockedAddressDto, GuardEntryDto, GuardLookupDto } from '../../../../src/contracts/api';
import { ApiError, api } from '../../api';
import { Dialog, Pill } from '../components';
import { Technical } from '../help';
import { ChoiceRows, GoRow, InfoRow, RowGroup } from '../rows';
import { SubPage } from '../SubPage';
import type { WayPage } from './WaysIn';

const errText = (e: unknown) => (e instanceof ApiError ? `${e.message}${e.nextAction ? `. ${e.nextAction}` : ''}` : e instanceof Error ? e.message : String(e));
const ago = (iso: string): string => {
  const s = Math.max(0, (Date.now() - Date.parse(iso)) / 1000);
  if (s < 90) return 'just now';
  if (s < 5400) return `${Math.round(s / 60)} min ago`;
  if (s < 36 * 3600) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} days ago`;
};
const until = (iso: string): string => {
  const s = (Date.parse(iso) - Date.now()) / 1000;
  if (s <= 0) return 'expired';
  if (s < 5400) return `${Math.max(1, Math.round(s / 60))} min left`;
  if (s < 48 * 3600) return `${Math.round(s / 3600)} h left`;
  return `${Math.round(s / 86400)} days left`;
};
const EXPIRY: { label: string; hours: number | null }[] = [
  { label: 'Never', hours: null },
  { label: '24 hours', hours: 24 },
  { label: '7 days', hours: 168 },
  { label: '30 days', hours: 720 },
];
const splitTags = (s: string) =>
  s
    .split(',')
    .map((t) => t.trim())
    .filter(Boolean);

const LEAD = 'For apps on the internet. Your home and your Tailscale devices always get in.';
const packets = (n: number) => `${n.toLocaleString()} ${n === 1 ? 'packet' : 'packets'}`;

export function Guard({ page }: { page: WayPage }) {
  const [g, setG] = useState<AccessGuardDto | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmOn, setConfirmOn] = useState(false);
  const [adding, setAdding] = useState<{ address: string; tags: string } | null>(null);
  const [editing, setEditing] = useState<GuardEntryDto | null>(null);
  const [tagging, setTagging] = useState<BlockedAddressDto | null>(null);
  const [lookups, setLookups] = useState<Lookups>({});
  const [all, setAll] = useState(false);
  const load = useCallback(async () => {
    try {
      setG(await api.accessGuard());
      setError(null);
    } catch (e) {
      setError(errText(e));
    }
  }, []);
  useEffect(() => {
    void load();
    const t = setInterval(() => void load(), 30_000);
    return () => clearInterval(t);
  }, [load]);
  const act = async (fn: () => Promise<AccessGuardDto>) => {
    setBusy(true);
    setError(null);
    try {
      setG(await fn());
    } catch (e) {
      setError(errText(e));
      void load();
    } finally {
      setBusy(false);
    }
  };
  const lookup = async (address: string, online: boolean) => {
    setLookups((l) => ({ ...l, [address]: 'busy' }));
    try {
      const r = await api.guardLookup(address, online);
      setLookups((l) => ({ ...l, [address]: r }));
    } catch (e) {
      setLookups((l) => ({ ...l, [address]: { error: errText(e) } }));
    }
  };

  if (!g) {
    return (
      <SubPage {...page} lead={LEAD}>
        {error ? (
          <p className="error" role="alert">
            {error}
          </p>
        ) : (
          <p className="muted">Loading…</p>
        )}
      </SubPage>
    );
  }
  const dropped = g.blocked.filter((b) => b.packets > 0 || b.tags.length);
  // the first few that are still outside, the last one first; the window behind “See all” has every one
  const lately = [...dropped].filter((b) => b.packets > 0 && !b.allowed).sort((a, b) => b.lastSeen.localeCompare(a.lastSeen)).slice(0, 3);
  const allow = (b: BlockedAddressDto) => setAdding({ address: b.address, tags: b.tags.join(', ') });
  return (
    <SubPage {...page} lead={LEAD}>
      <div>
        <ChoiceRows
          legend="Who may come in"
          name="who-may-come-in"
          value={g.enabled ? 'list' : 'all'}
          disabled={busy || !g.available}
          choices={[
            { id: 'all', label: 'Everybody', sub: 'Anybody who knows the address of an app' },
            { id: 'list', label: 'Only the addresses on my list', sub: 'All others get no answer at all' },
          ]}
          onChange={(v) => (v === 'list' ? setConfirmOn(true) : void act(() => api.setAccessGuard(false)))}
        />
        {!g.available && (
          <p className="rows-note warn" role="alert">
            {g.reason}
          </p>
        )}
        {g.state === 'failed' && (
          <p className="rows-note error" role="alert">
            Harbor could not load the list: {g.message}. What was in force before stays in force.
          </p>
        )}
        {error && (
          <p className="rows-note error" role="alert">
            {error}
          </p>
        )}
        <p className="rows-note muted">{g.publicApps.length ? `On the internet now: ${g.publicApps.map((p) => p.hostname).join(', ')}` : 'No app has an address on the internet yet. Your choice counts as soon as one has.'}</p>
      </div>

      <div>
        <RowGroup title="My list" level={2}>
          {g.entries.map((e) => (
            <GoRow
              key={e.id}
              label={e.label ?? e.address}
              sub={[e.label ? e.address : null, e.expiresAt && !e.expired ? until(e.expiresAt) : null, ...e.tags].filter(Boolean).join(' · ')}
              value={e.expired ? 'Expired' : undefined}
              warn={e.expired}
              onGo={() => setEditing(e)}
            />
          ))}
          {g.entries.length === 0 && <InfoRow label="Nobody yet" warn={g.enabled} sub={g.enabled ? 'Every visitor from the internet is turned away.' : 'Add the addresses you connect from (your home, your office) before you choose “Only the addresses on my list”.'} />}
          <GoRow label="Add an address…" onGo={() => setAdding({ address: '', tags: '' })} />
        </RowGroup>
        <p className="rows-note muted">On a phone? Use Tailscale: the address of a mobile connection changes too often for a list.</p>
      </div>

      <RowGroup title="Turned away" level={2}>
        {lately.map((b) => (
          <InfoRow key={b.address} label={b.address} sub={[packets(b.packets), `last ${ago(b.lastSeen)}`, ...b.tags].join(' · ')}>
            <button className="btn small" onClick={() => allow(b)} aria-label={`Allow ${b.address}…`}>
              Allow…
            </button>
          </InfoRow>
        ))}
        {lately.length === 0 && <InfoRow label="Nobody" sub={g.enabled ? 'Harbor reads the counts every 10 minutes.' : 'Nobody is turned away while everybody may come in.'} />}
        <GoRow label="See all" sub="Counts, tags, and where an address is" value={g.totals.addresses > 0 ? g.totals.addresses.toLocaleString() : undefined} onGo={() => setAll(true)} />
      </RowGroup>

      <Technical label="Who always gets in">
        <p className="small">Your own network, the networks of Docker, your Tailscale devices and this machine itself, so a wrong list never locks you out. Harbor itself is never on the internet.</p>
        <p className="small">
          <code>{g.exempt.join(' · ')}</code>
        </p>
        {g.own.length > 0 && (
          <p className="small">
            The public address{g.own.length === 1 ? '' : 'es'} of this machine: <code>{g.own.join(', ')}</code> <span className="muted">(where your domains point; some routers send home traffic back in through it)</span>
          </p>
        )}
      </Technical>

      {all && (
        <Dialog title="Turned away" wide onClose={() => setAll(false)}>
          {error && (
            <p className="error small" role="alert">
              {error}
            </p>
          )}
          <TurnedAway g={g} dropped={dropped} busy={busy} lookups={lookups} onLookup={(a, online) => void lookup(a, online)} onCheck={() => void act(() => api.checkAccessGuard())} onTag={setTagging} onAllow={allow} />
        </Dialog>
      )}
      {confirmOn && (
        <Dialog title="Only the addresses on my list?" onClose={() => setConfirmOn(false)}>
          <p>
            {g.entries.length
              ? `Only the ${g.entries.length === 1 ? 'one address' : `${g.entries.length} addresses`} on your list, your home and your Tailscale devices will open ${g.publicApps.length ? g.publicApps.map((p) => p.hostname).join(', ') : 'your apps on the internet'}. All others get no answer from now on.`
              : 'Your list is empty: nobody on the internet will open your apps. Your home and your Tailscale devices still do.'}
          </p>
          <p className="warn small">That includes you on mobile data or on the Wi-Fi of others, unless you use Tailscale there.</p>
          <div className="row end">
            <button className="btn" onClick={() => setConfirmOn(false)}>
              Cancel
            </button>
            <button
              className="btn primary"
              onClick={() => {
                setConfirmOn(false);
                void act(() => api.setAccessGuard(true));
              }}
            >
              Only my list
            </button>
          </div>
        </Dialog>
      )}
      {adding && (
        <AddDialog
          initial={adding}
          onClose={() => setAdding(null)}
          onSave={async (body) => {
            setG(await api.addGuardEntry(body));
            setAdding(null);
          }}
        />
      )}
      {editing && (
        <EditDialog
          entry={editing}
          onClose={() => setEditing(null)}
          onSave={async (patch) => {
            setG(await api.updateGuardEntry(editing.id, patch));
            setEditing(null);
          }}
          onRemove={async () => {
            setG(await api.removeGuardEntry(editing.id));
            setEditing(null);
          }}
        />
      )}
      {tagging && (
        <TagDialog
          item={tagging}
          onClose={() => setTagging(null)}
          onSave={async (tags) => {
            setG(await api.tagGuardAddress(tagging.address, tags));
            setTagging(null);
          }}
        />
      )}
    </SubPage>
  );
}

type Lookups = Record<string, GuardLookupDto | 'busy' | { error: string }>;

// Every address that was turned away: how often, where it is, a tag, and letting it in.
function TurnedAway({ g, dropped, busy, lookups, onLookup, onCheck, onTag, onAllow }: { g: AccessGuardDto; dropped: BlockedAddressDto[]; busy: boolean; lookups: Lookups; onLookup: (address: string, online: boolean) => void; onCheck: () => void; onTag: (b: BlockedAddressDto) => void; onAllow: (b: BlockedAddressDto) => void }) {
  const [showAll, setShowAll] = useState(false);
  const onlineApp = g.lookupApps.find((a) => a.running);
  const shown = showAll ? dropped : dropped.slice(0, 25);
  return (
    <>
      <div className="row between guard-head">
        <p className="muted small">
          {dropped.length === 0
            ? g.enabled
              ? 'Nobody was turned away yet. Harbor reads the counts every 10 minutes.'
              : 'Nobody is turned away while everybody may come in.'
            : `${packets(g.totals.packets)} from ${g.totals.addresses.toLocaleString()} ${g.totals.addresses === 1 ? 'address' : 'addresses'}, ${g.totals.addresses24h.toLocaleString()} of them in the last 24 hours. One try counts about 2 or 3 packets.`}
        </p>
        <button className="btn small" disabled={busy || !g.enabled} onClick={onCheck}>
          Check now
        </button>
      </div>
      <ul className="plain guard-list">
        {shown.map((b) => {
          const l = lookups[b.address];
          const geo = l && l !== 'busy' && 'geo' in l ? l.geo : b.geo;
          const online = l && l !== 'busy' && 'online' in l ? l.online : b.online;
          return (
            <li key={b.address} className="guard-row">
              <div className="guard-main">
                <code>{b.address}</code>
                <strong className="guard-count">{b.packets.toLocaleString()}</strong>
                <span className="muted small">{b.packets ? `last ${ago(b.lastSeen)}` : 'not dropped yet'}</span>
                {b.allowed && <Pill tone="ok">allowed now</Pill>}
                {b.tags.map((t) => (
                  <span key={t} className="guard-tag">
                    {t}
                  </span>
                ))}
              </div>
              <div className="guard-where small">
                {l === 'busy' ? (
                  <span className="muted">Looking up…</span>
                ) : l && 'error' in l ? (
                  <span className="error">{l.error}</span>
                ) : geo ? (
                  <span>
                    {geo.countryName ?? geo.country ?? 'Unknown country'}
                    {geo.org ? ` · ${geo.org}` : ''}
                    {geo.asn ? <span className="muted"> ({geo.asn})</span> : null}
                  </span>
                ) : null}
                {online && (
                  <ul className="plain guard-online">
                    {online.results.map((r, i) => (
                      <li key={i}>
                        <span className="muted">{r.source}:</span>{' '}
                        {r.ok
                          ? [
                              [r.city, r.region, r.country].filter(Boolean).join(', '),
                              r.abuseScore !== undefined ? `abuse score ${r.abuseScore}%${r.reports !== undefined ? ` (${r.reports} reports)` : ''}` : '',
                              r.usage ?? '',
                              r.flags?.length ? r.flags.join(', ') : '',
                            ]
                              .filter(Boolean)
                              .join(' · ') || 'nothing known'
                          : `failed (${r.error ?? 'unknown'})`}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
              <div className="row wrap">
                {!geo && (
                  <button className="btn ghost small" disabled={l === 'busy'} onClick={() => onLookup(b.address, false)} aria-label={`Look up ${b.address}`}>
                    Look up
                  </button>
                )}
                {onlineApp && (
                  <button className="btn ghost small" disabled={l === 'busy'} onClick={() => onLookup(b.address, true)} aria-label={`Ask online about ${b.address}, with ${onlineApp.name}`}>
                    Ask online
                  </button>
                )}
                <button className="btn ghost small" onClick={() => onTag(b)} aria-label={`Tag ${b.address}`}>
                  Tag
                </button>
                {!b.allowed && (
                  <button className="btn ghost small" onClick={() => onAllow(b)} aria-label={`Allow ${b.address}`}>
                    Allow…
                  </button>
                )}
              </div>
            </li>
          );
        })}
      </ul>
      {dropped.length > shown.length && (
        <button className="btn ghost small" onClick={() => setShowAll(true)}>
          Show all {dropped.length}
        </button>
      )}
      <p className="muted small">
        Locations come from a database on this machine (downloaded the first time you look one up, refreshed monthly); the address itself never leaves it.{' '}
        <a href={g.geo.attribution.url} target="_blank" rel="noreferrer">
          {g.geo.attribution.text}
        </a>
        .{' '}
        {onlineApp
          ? `Ask online sends the address to the services ${onlineApp.name} uses, through your VPN.`
          : g.lookupApps.length
            ? `${g.lookupApps[0]!.name} is installed but not running: start it to ask online.`
            : 'For abuse reports and more detail, install IP Lookup from the App Store (it goes through your VPN).'}
      </p>
    </>
  );
}

function AddDialog({ initial, onClose, onSave }: { initial: { address: string; tags: string }; onClose: () => void; onSave: (b: { address: string; label?: string; tags?: string[]; expiresAt?: string }) => Promise<void> }) {
  const [address, setAddress] = useState(initial.address);
  const [label, setLabel] = useState('');
  const [tags, setTags] = useState(initial.tags);
  const [hours, setHours] = useState<string>('never');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <Dialog title="Add an address" onClose={onClose}>
      <form
        className="stack"
        onSubmit={(e) => {
          e.preventDefault();
          setBusy(true);
          setError(null);
          const h = hours === 'never' ? null : Number(hours);
          onSave({ address: address.trim(), ...(label.trim() ? { label: label.trim() } : {}), ...(splitTags(tags).length ? { tags: splitTags(tags) } : {}), ...(h ? { expiresAt: new Date(Date.now() + h * 3600_000).toISOString() } : {}) })
            .catch((err: unknown) => setError(errText(err)))
            .finally(() => setBusy(false));
        }}
      >
        <label className="small">
          Address or range
          <input value={address} onChange={(e) => setAddress(e.target.value)} placeholder="203.0.113.7 or 2001:db8:4a::/64" spellCheck={false} autoComplete="off" aria-label="Address or range" required />
        </label>
        <p className="muted small">One address, or a range for a connection whose address changes within it. Home IPv6 usually needs its /64.</p>
        <label className="small">
          Name (optional)
          <input value={label} onChange={(e) => setLabel(e.target.value)} maxLength={64} placeholder="Home fibre" aria-label="Name" />
        </label>
        <label className="small">
          Tags (optional, comma separated)
          <input value={tags} onChange={(e) => setTags(e.target.value)} placeholder="home, family" aria-label="Tags" />
        </label>
        <label className="small">
          Expires
          <select value={hours} onChange={(e) => setHours(e.target.value)} aria-label="Expires">
            {EXPIRY.map((x) => (
              <option key={x.label} value={x.hours === null ? 'never' : String(x.hours)}>
                {x.label}
              </option>
            ))}
          </select>
        </label>
        {error && (
          <p className="error small" role="alert">
            {error}
          </p>
        )}
        <div className="row end">
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="btn primary" disabled={busy || !address.trim()} aria-busy={busy}>
            {busy ? 'Adding…' : 'Add'}
          </button>
        </div>
      </form>
    </Dialog>
  );
}

function EditDialog({ entry, onClose, onSave, onRemove }: { entry: GuardEntryDto; onClose: () => void; onRemove: () => Promise<void>; onSave: (p: { label?: string | null; tags?: string[]; expiresAt?: string | null }) => Promise<void> }) {
  const [label, setLabel] = useState(entry.label ?? '');
  const [tags, setTags] = useState(entry.tags.join(', '));
  const [hours, setHours] = useState<string>('keep');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <Dialog title={entry.label ?? entry.address} onClose={onClose}>
      <form
        className="stack"
        onSubmit={(e) => {
          e.preventDefault();
          setBusy(true);
          setError(null);
          onSave({ label: label.trim() || null, tags: splitTags(tags), ...(hours === 'keep' ? {} : { expiresAt: hours === 'never' ? null : new Date(Date.now() + Number(hours) * 3600_000).toISOString() }) })
            .catch((err: unknown) => setError(errText(err)))
            .finally(() => setBusy(false));
        }}
      >
        {entry.label && <p className="muted">{entry.address}</p>}
        <label className="small">
          Name
          <input value={label} onChange={(e) => setLabel(e.target.value)} maxLength={64} aria-label="Name" />
        </label>
        <label className="small">
          Tags (comma separated)
          <input value={tags} onChange={(e) => setTags(e.target.value)} aria-label="Tags" />
        </label>
        <label className="small">
          Expires
          <select value={hours} onChange={(e) => setHours(e.target.value)} aria-label="Expires">
            <option value="keep">{entry.expiresAt ? `As it is (${until(entry.expiresAt)})` : 'As it is (never)'}</option>
            {EXPIRY.map((x) => (
              <option key={x.label} value={x.hours === null ? 'never' : String(x.hours)}>
                {x.hours === null ? 'Never' : `In ${x.label}`}
              </option>
            ))}
          </select>
        </label>
        {error && (
          <p className="error small" role="alert">
            {error}
          </p>
        )}
        <div className="address-do">
          <button
            type="button"
            className="btn danger"
            disabled={busy}
            onClick={() => {
              setBusy(true);
              setError(null);
              onRemove()
                .catch((err: unknown) => setError(errText(err)))
                .finally(() => setBusy(false));
            }}
          >
            Remove from my list
          </button>
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="btn primary" disabled={busy} aria-busy={busy}>
            Save
          </button>
        </div>
      </form>
    </Dialog>
  );
}

function TagDialog({ item, onClose, onSave }: { item: BlockedAddressDto; onClose: () => void; onSave: (tags: string[]) => Promise<void> }) {
  const [tags, setTags] = useState(item.tags.join(', '));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <Dialog title={`Tag ${item.address}`} onClose={onClose}>
      <form
        className="stack"
        onSubmit={(e) => {
          e.preventDefault();
          setBusy(true);
          setError(null);
          onSave(splitTags(tags))
            .catch((err: unknown) => setError(errText(err)))
            .finally(() => setBusy(false));
        }}
      >
        <label className="small">
          Tags (comma separated)
          <input value={tags} onChange={(e) => setTags(e.target.value)} placeholder="scanner" aria-label="Tags" autoFocus />
        </label>
        <p className="muted small">A tagged address is kept past 30 days and never notified about. Leave empty to remove its tags.</p>
        {error && (
          <p className="error small" role="alert">
            {error}
          </p>
        )}
        <div className="row end">
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="btn primary" disabled={busy} aria-busy={busy}>
            Save tags
          </button>
        </div>
      </form>
    </Dialog>
  );
}
