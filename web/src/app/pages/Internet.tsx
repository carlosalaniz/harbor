import { useCallback, useEffect, useState } from 'react';
import type { AccessGuardDto, DomainDto, DomainsDto, ExposureDto, InstanceSummary } from '../../../../src/contracts/api';
import { ApiError, api } from '../../api';
import { Command } from '../Command';
import { Copy, Dialog, InstanceIcon, appLabel } from '../components';
import { DnsCheck } from '../DnsCheck';
import { certificateText, domainLine, isHostname } from '../domain-text';
import { fmtAgo, plainStatus } from '../format';
import { Technical } from '../help';
import { PublishWizard } from '../PublishWizard';
import { GoRow, InfoRow, RowGroup } from '../rows';
import type { Console } from '../store';
import { SubPage } from '../SubPage';
import { toolFacts, toolStatus } from '../tool-text';
import type { WayPage } from './WaysIn';

const errText = (e: unknown) => (e instanceof ApiError ? `${e.message}. ${e.nextAction ?? ''}`.trim() : String(e));

interface Row {
  domain: DomainDto;
  address: ExposureDto | null;
  inst: InstanceSummary | null;
}

// Who can open my apps → Internet: the domains you own, each with its app and how it stands, what they must point to,
// and who may come in. A domain opens its own window; giving it to an app goes through plan and review.
export function Internet({ c, page }: { c: Console; page: WayPage }) {
  const { tools, exposures, instances } = c.data;
  const px = tools.find((t) => t.id === 'proxy');
  const [d, setD] = useState<DomainsDto | null>(null);
  const [guard, setGuard] = useState<AccessGuardDto | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [open, setOpen] = useState<string | null>(null);
  const [giving, setGiving] = useState<{ inst: InstanceSummary; hostname: string } | null>(null);
  const load = useCallback(() => api.domains().then(setD, (e: unknown) => setMsg(errText(e))), []);
  useEffect(() => {
    void load();
    api.accessGuard().then(setGuard, () => setGuard(null));
  }, [load]);

  // an address made with the command line may use a domain that is not in the list: it belongs here all the same
  const outside = exposures.filter((e) => e.via === 'public');
  const listed = d?.items ?? [];
  const domains: DomainDto[] = [...listed, ...outside.filter((e) => !listed.some((x) => x.hostname === e.hostname)).map((e) => ({ hostname: e.hostname, dns: { state: 'unknown' as const, addresses: [], checkedAt: null, note: null }, usedBy: null }))];
  const rows: Row[] = domains.map((domain) => {
    const address = outside.find((e) => e.hostname === domain.hostname) ?? null;
    return { domain, address, inst: address ? (instances.find((i) => i.id === address.instanceId) ?? null) : null };
  });
  const lineOf = (r: Row) => {
    const s = r.inst ? plainStatus(r.inst) : null;
    return domainLine(r.domain.dns.state, r.address, s && s.tone !== 'ok' && s.tone !== 'busy' ? s.label : null);
  };
  // what needs you comes first
  const inOrder = [...rows].sort((a, b) => Number(lineOf(b).dot === 'warn') - Number(lineOf(a).dot === 'warn'));
  const shown = rows.find((r) => r.domain.hostname === open) ?? null;
  const missing = !px || px.installationState === 'not_installed';
  const status = px ? toolStatus(px) : null;
  const facts = px ? toolFacts(px.facts) : [];
  return (
    <SubPage
      {...page}
      lead="Anybody who knows the address. Harbor gets the https certificates itself."
      action={
        <button className="btn primary" onClick={() => setAdding(true)}>
          Add a domain
        </button>
      }
    >
      {(missing || (status && status.tone !== 'ok')) && (
        <div>
          <ul className="rows">
            <InfoRow dot={missing ? 'off' : status!.tone === 'bad' ? 'bad' : 'warn'} label={missing ? 'Not set up yet' : status!.label} sub={missing ? 'The part of Harbor that answers on the internet takes one command on the machine, once. Then come back here.' : status!.text} />
          </ul>
          {missing && (
            <Technical label="Show the command">
              <Command text="sudo /opt/harbor/bin/harbor bootstrap --yes --with-public-proxy" />
            </Technical>
          )}
        </div>
      )}
      {msg && (
        <p className="rows-note error" role="alert">
          {msg}
        </p>
      )}
      <RowGroup title="Your domains" level={2}>
        {inOrder.map((r) => {
          const l = lineOf(r);
          return <GoRow key={r.domain.hostname} id={r.domain.hostname} dot={l.dot} label={r.domain.hostname} sub={r.inst ? appLabel(r.inst, instances) : 'No app yet'} value={l.text} warn={l.dot === 'warn'} onGo={() => setOpen(r.domain.hostname)} />;
        })}
        {rows.length === 0 && <InfoRow label={d ? 'No domains yet' : 'Loading…'} sub={d ? 'Add a domain that you own, then choose the app that opens there.' : undefined} />}
      </RowGroup>
      <RowGroup title="Your domains must point to" level={2}>
        {d?.publicIp.v4 && (
          <InfoRow label={d.publicIp.v4} sub="This machine. Forward ports 80 and 443 on your router.">
            <Copy text={d.publicIp.v4} word />
          </InfoRow>
        )}
        {d?.publicIp.v6 && (
          <InfoRow label={d.publicIp.v6} sub={d.publicIp.v4 ? 'This machine over IPv6, for a record of type AAAA. You can leave it out.' : 'This machine, for a record of type AAAA. Let ports 80 and 443 through your router.'}>
            <Copy text={d.publicIp.v6} word />
          </InfoRow>
        )}
        {(!d || (!d.publicIp.v4 && !d.publicIp.v6)) && <InfoRow label={d ? 'Harbor could not find the public address of this machine' : 'Looking for the address of this machine…'} sub={d ? `${d.publicIp.error ? `${d.publicIp.error}. ` : ''}Look for it in your router or ask your provider.` : undefined} warn />}
      </RowGroup>
      <RowGroup title="Visitors" level={2}>
        <GoRow href="#/publishing/allowed" label="Who may come in" sub="Everybody, or only the internet addresses on your list" value={guard ? (guard.state === 'failed' ? 'Not applied' : guard.enabled ? 'My list' : 'Everybody') : undefined} warn={guard?.state === 'failed'} />
      </RowGroup>
      {px && !missing && (px.note || facts.length > 0) && (
        <Technical>
          <p className="muted small">{[px.note, ...facts.map(([k, v]) => `${k}: ${v}`)].filter(Boolean).join(' ')}</p>
        </Technical>
      )}

      {adding && (
        <AddDomain
          onClose={() => setAdding(false)}
          onAdded={async (hostname) => {
            await load();
            setAdding(false);
            setOpen(hostname);
          }}
          known={domains.map((x) => x.hostname)}
        />
      )}
      {shown && !giving && (
        <DomainWindow
          c={c}
          row={shown}
          line={lineOf(shown)}
          publicIp={d?.publicIp ?? null}
          onClose={() => setOpen(null)}
          onCheck={async () => {
            if (listed.some((x) => x.hostname === shown.domain.hostname)) await api.checkDomain(shown.domain.hostname);
            else await api.addDomain(shown.domain.hostname);
            await load();
          }}
          onForget={async () => {
            await api.forgetDomain(shown.domain.hostname);
            setOpen(null);
            await load();
          }}
          onGive={(inst) => setGiving({ inst, hostname: shown.domain.hostname })}
        />
      )}
      {giving && (
        <PublishWizard
          inst={giving.inst}
          name={appLabel(giving.inst, instances)}
          exposures={exposures.filter((e) => e.instanceId === giving.inst.id)}
          tools={tools}
          hostname={giving.hostname}
          back={giving.hostname}
          onBack={() => (setGiving(null), void load())}
          onClose={() => (setGiving(null), setOpen(null), void load())}
          onStart={(a) => {
            setGiving(null);
            setOpen(null);
            void c.start(a);
          }}
        />
      )}
    </SubPage>
  );
}

function AddDomain({ known, onClose, onAdded }: { known: string[]; onClose: () => void; onAdded: (hostname: string) => Promise<void> }) {
  const [host, setHost] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <Dialog title="Add a domain" onClose={onClose}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          setBusy(true);
          setError(null);
          // a domain that is here already opens its window again
          (known.includes(host) ? Promise.resolve() : api.addDomain(host))
            .then(() => onAdded(host))
            .catch((x: unknown) => {
              setError(errText(x));
              setBusy(false);
            });
        }}
      >
        <p className="muted">A domain that you own, or a name under it. Harbor looks where it points, then you choose the app that opens there.</p>
        <label className="address-field">
          Domain
          <input value={host} onChange={(e) => setHost(e.target.value.trim().toLowerCase())} placeholder="photos.example.org" autoComplete="off" autoCapitalize="none" spellCheck={false} autoFocus />
        </label>
        {error && (
          <p className="error small" role="alert">
            {error}
          </p>
        )}
        <div className="address-do">
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="btn primary" disabled={busy || !isHostname(host)} aria-busy={busy}>
            {busy ? 'Checking…' : 'Add and check'}
          </button>
        </div>
      </form>
    </Dialog>
  );
}

function DomainWindow({ c, row, line, publicIp, onClose, onCheck, onForget, onGive }: { c: Console; row: Row; line: ReturnType<typeof domainLine>; publicIp: DomainsDto['publicIp'] | null; onClose: () => void; onCheck: () => Promise<void>; onForget: () => Promise<void>; onGive: (inst: InstanceSummary) => void }) {
  const { instances } = c.data;
  const { domain, address, inst } = row;
  const { dns, hostname } = domain;
  // only an app that runs can get an address
  const apps = instances.filter((i) => i.installState === 'installed' && i.runtime === 'running' && !i.needsDrive && i.home?.state !== 'locked' && i.endpoints.length > 0);
  const [pick, setPick] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };
  const chosen = apps.find((i) => i.id === pick);
  return (
    <Dialog title={hostname} onClose={onClose}>
      <div className="domain-window">
        <ul className="rows">
          <InfoRow dot={line.dot} label={line.text} sub={line.todo || undefined}>
            {address && (
              <a className="btn small" href={address.url} target="_blank" rel="noopener noreferrer">
                Open ↗
              </a>
            )}
          </InfoRow>
          {inst && (
            <InfoRow icon={<InstanceIcon inst={inst} size={34} />} label={appLabel(inst, instances)} sub={line.text === 'Works' ? 'Opens at this address' : 'The app of this address'}>
              <a className="btn small" href={`#/app/${inst.id}`} aria-label={`App settings of ${appLabel(inst, instances)}`}>
                App settings
              </a>
            </InfoRow>
          )}
          <InfoRow label="Points to" sub={[dns.addresses.length ? dns.addresses.join(', ') : 'No address found', dns.checkedAt ? `checked ${fmtAgo(dns.checkedAt)}` : 'not checked yet'].join(' · ')} />
          <InfoRow label="Certificate" sub={certificateText(address)} />
        </ul>
        {line.text !== 'Works' && <DnsCheck hostname={hostname} dns={dns.checkedAt ? dns : null} publicIp={publicIp} checking={busy} onCheck={() => void run(onCheck)} />}
        {!address && (
          <section aria-label="The app that opens here">
            <label className="address-field">
              The app that opens here
              <select value={pick} onChange={(e) => setPick(e.target.value)}>
                <option value="">{apps.length ? 'Choose an app' : 'No app runs now'}</option>
                {apps.map((i) => (
                  <option key={i.id} value={i.id}>
                    {appLabel(i, instances)}
                  </option>
                ))}
              </select>
            </label>
          </section>
        )}
        {error && (
          <p className="error small" role="alert">
            {error}
          </p>
        )}
        <div className="address-do">
          {address && inst ? (
            <button className="btn danger" disabled={busy} onClick={() => (onClose(), void c.start({ kind: 'unexpose', instance: inst, via: 'public', hostname }))}>
              Remove the address…
            </button>
          ) : (
            <button className="btn danger" disabled={busy || address !== null} onClick={() => void run(onForget)}>
              Remove the domain
            </button>
          )}
          {line.text === 'Works' && (
            <button className="btn" disabled={busy} onClick={() => void run(onCheck)}>
              {busy ? 'Checking…' : 'Check now'}
            </button>
          )}
          {!address && (
            <button className="btn primary" disabled={busy || !chosen} onClick={() => chosen && onGive(chosen)}>
              Add an address…
            </button>
          )}
        </div>
      </div>
    </Dialog>
  );
}
