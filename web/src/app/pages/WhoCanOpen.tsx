import { useEffect, useMemo, useState, type ReactNode } from 'react';
import type { AccessGuardDto, EndpointDto, InstanceSummary } from '../../../../src/contracts/api';
import { api } from '../../api';
import { appUrlFrom } from '../app-url';
import { Copy, InstanceIcon, appLabel } from '../components';
import { fmtAgo } from '../format';
import { GuideLink } from '../help';
import { UNKNOWN_LOGIN, countText, findRows, homeCard, internetCard, reachText, sortRows, tailscaleCard, whoRow, type AddressLine, type WayCard, type WhoRow } from '../reach-text';
import type { Console } from '../store';
import { toolStatus } from '../tool-text';

// The one page about who can open what (until 0.58 it was two pages): the three ways in,
// then every app in one table, problems first. It changes nothing itself: a row's button opens that app's page on its
// Access tab. The words and the search are in ../reach-text.ts.

// where this browser finds the app on the home network
function homeUrl(ep: EndpointDto | undefined): string | null {
  const urls = ep?.urls;
  if (!urls || !(urls.lan || urls.lanSecure)) return null;
  const here = appUrlFrom(urls, 'loopback', location);
  return here === urls.tailnet || here === urls.public || here === urls.proxy || here === urls.loopback ? (urls.lanSecure ?? urls.lan ?? null) : here;
}

export function WhoCanOpen({ c, onChange }: { c: Console; onChange: (i: InstanceSummary) => void }) {
  const { system, uiExposure, exposures, tools, instances } = c.data;
  const [guard, setGuard] = useState<AccessGuardDto | null>(null);
  const [offer, setOffer] = useState(0); // decision 197: apps an older Harbor may put on Tailscale, asked once
  const [q, setQ] = useState('');
  useEffect(() => {
    api.accessGuard().then(setGuard, () => setGuard(null));
    api.tailnetAll().then(
      (p) => setOffer(p.offer ? p.apps.filter((a) => a.url === null && a.state !== 'excluded').length : 0),
      () => setOffer(0),
    );
  }, []);
  const lan = system?.lan.enabled ?? false;
  const rows = useMemo(
    () =>
      sortRows(
        instances
          .filter((i) => i.installState !== 'retained')
          .map((i) => whoRow(i, appLabel(i, instances), homeUrl(i.endpoints.find((e) => e.id === i.primaryEndpoint) ?? i.endpoints[0]), exposures, lan)),
      ),
    [instances, exposures, lan],
  );
  if (!system) return <p className="muted">Loading…</p>;
  const shown = findRows(rows, q);
  const byId = new Map(instances.map((i) => [i.id, i]));
  const ts = tools.find((t) => t.id === 'tailscale');
  const tsStatus = ts ? toolStatus(ts) : null;
  const tsCard = ts?.installationState === 'installed' && tsStatus?.tone === 'ok' ? tailscaleCard(rows.filter((r) => r.tailscale.length).length) : { open: false, text: tsStatus ? `${tsStatus.label}. ${tsStatus.text}` : 'Not checked yet.' };
  const allowed = guard?.enabled && guard.state === 'on' ? guard.entries.filter((e) => !e.expired).length : null;

  return (
    <section className="card who" aria-labelledby="who-h">
      <h1 id="who-h" className="page-h">
        Who can open my apps
      </h1>
      <ul className="who-ways" aria-label="Ways in">
        <Way title="At home" href="#/publishing/home" card={homeCard(lan, system.network.https.enabled)} />
        <Way title="Tailscale" href="#/publishing/tailscale" card={tsCard}>
          {offer > 0 && <a href="#/publishing/tailscale">{offer === 1 ? 'Add your other app…' : `Add your ${offer} other apps…`}</a>}
        </Way>
        <Way title="Internet" href="#/publishing/internet" card={internetCard(rows.reduce((n, r) => n + r.internet.length, 0), allowed)}>
          <a href="#/publishing/allowed">Allowed addresses</a>
        </Way>
      </ul>
      {rows.length === 0 ? (
        <p className="muted">
          No apps yet. <a href="#/store">Open the App Store</a>
        </p>
      ) : (
        <>
          <div className="who-find">
            <input className="search" type="search" placeholder="Find an app or an address" aria-label="Find an app or an address" value={q} onChange={(e) => setQ(e.target.value)} />
            <span className="muted small" role="status">
              {countText(shown.length, rows)}
            </span>
          </div>
          {shown.length === 0 ? (
            <p className="muted who-none">
              No app and no address matches “{q.trim()}”.{' '}
              <button className="btn small" onClick={() => setQ('')}>
                Show all apps
              </button>
            </p>
          ) : (
            // the roles are written out because phones draw the rows as cards, and a table that is not drawn as one loses them
            <table className="who-table" role="table" aria-labelledby="who-h">
              <thead role="rowgroup">
                <tr role="row">
                  {['App', 'Home', 'Tailscale', 'Internet', 'Asks for'].map((h) => (
                    <th key={h} scope="col" role="columnheader">
                      {h}
                    </th>
                  ))}
                  <th scope="col" role="columnheader">
                    <span className="visually-hidden">Change it</span>
                  </th>
                </tr>
              </thead>
              <tbody role="rowgroup">
                {shown.map((r) => (
                  <Row key={r.id} r={r} inst={byId.get(r.id)!} onChange={onChange} />
                ))}
              </tbody>
            </table>
          )}
          {shown.some((r) => !r.asks.known) && <p className="muted small">{UNKNOWN_LOGIN}</p>}
        </>
      )}
      <p className="muted small">
        Harbor itself: {reachText({ home: lan, tailscale: Boolean(uiExposure), internet: false })}. It always asks for your Harbor password, and it is never on the internet. <a href="#/publishing/tailscale">{uiExposure ? 'Harbor on Tailscale' : 'Put Harbor on Tailscale'}</a>
      </p>
      <p className="small who-guide">
        <GuideLink topic="publishing" version={system.version}>
          All the ways to reach an app
        </GuideLink>
      </p>
    </section>
  );
}

// Its name opens its page (decision 357), so a direction like “Who can open my apps → Tailscale” finds it here.
function Way({ title, href, card, children }: { title: string; href: string; card: WayCard; children?: ReactNode }) {
  return (
    <li className="who-way">
      <h2>
        <span className={`who-dot ${card.open ? 'on' : ''}`} aria-hidden="true" />
        <a href={href}>
          {title} <span aria-hidden="true">›</span>
        </a>
      </h2>
      <p className="muted small">{card.text}</p>
      {children && <p className="small who-links">{children}</p>}
    </li>
  );
}

const Tick = () => (
  <svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="m3.5 8.5 3 3 6-7" />
  </svg>
);
function No({ say }: { say: string }) {
  return (
    <span className="muted">
      <span aria-hidden="true">–</span>
      <span className="visually-hidden">{say}</span>
    </span>
  );
}
function Yes({ url, say }: { url: string | null; say: string }) {
  if (!url)
    return (
      <span className="who-yes">
        <Tick />
        <span className="visually-hidden">{say}</span>
      </span>
    );
  return (
    <a className="who-yes" href={url} target="_blank" rel="noopener noreferrer" title={url}>
      <Tick />
      <span className="visually-hidden">{say}: open it</span>
    </a>
  );
}
function Trouble({ a }: { a: AddressLine }) {
  if (a.waiting) return <span className="muted small block">{a.waiting}</span>;
  if (!a.problem) return null;
  return (
    <span className="small block">
      <span className="warn">{a.problem}</span>
      {a.checkedAt && <span className="muted"> · checked {fmtAgo(a.checkedAt)}</span>}
    </span>
  );
}

function Row({ r, inst, onChange }: { r: WhoRow; inst: InstanceSummary; onChange: (i: InstanceSummary) => void }) {
  return (
    <tr role="row" data-instance={r.id}>
      <th scope="row" role="rowheader" className="who-app">
        <span className="who-name">
          <InstanceIcon inst={inst} size={28} />
          <span>
            <strong>{r.name}</strong>
            {r.other && <span className="muted small block">{r.other}</span>}
            {r.status && <span className={`small block ${r.problem ? 'warn' : 'muted'}`}>{r.status}</span>}
            {r.ports.length > 0 && <span className="muted small block">Port {r.ports.join(', ')} is open on every network of this machine</span>}
          </span>
        </span>
      </th>
      <td role="cell" data-label="Home">
        {r.home.open ? <Yes url={r.home.url} say={`${r.name} at home`} /> : <No say="No" />}
      </td>
      <td role="cell" data-label="Tailscale">
        <span className="who-cell">
          {r.tailscale.length === 0 && <No say="No" />}
          {r.tailscale.map((a) => (
            <span key={a.id} className="block">
              <Yes url={a.url} say={`${r.name} on Tailscale`} />
              <Trouble a={a} />
            </span>
          ))}
        </span>
      </td>
      <td role="cell" data-label="Internet">
        <span className="who-cell">
          {r.internet.length === 0 && <No say="No" />}
          {r.internet.map((a) => (
            <span key={a.id} className="block">
              <span className="who-link">
                <a href={a.url} target="_blank" rel="noopener noreferrer">
                  {a.short}
                </a>
                <Copy text={a.url} />
              </span>
              {a.marks.length > 0 && <span className="muted small block">{a.marks.join(' · ')}</span>}
              <Trouble a={a} />
            </span>
          ))}
        </span>
      </td>
      <td role="cell" data-label="Asks for" className={r.exposed ? 'warn' : 'muted'}>
        {r.asks.text}
      </td>
      <td role="cell" className="who-act">
        <button className={`btn small ${r.problem ? 'primary' : ''}`} onClick={() => onChange(inst)} aria-label={`${r.problem ? 'Fix' : 'Change'} ${r.name}: open its Access page`}>
          {r.problem ? 'Fix' : 'Change'}
        </button>
      </td>
    </tr>
  );
}
