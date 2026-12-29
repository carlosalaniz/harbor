import { useEffect, useState } from 'react';
import type { DomainsDto, ExposureDto, InstanceSummary, PlatformToolDto } from '../../../src/contracts/api';
import { ApiError, api } from '../api';
import { Copy, Dialog, Pill } from './components';
import { openAppText, ownLoginText } from './access-text';
import type { Action } from './store';

// Decision 198: Add a domain (one dialog: the name, the DNS record to create, a live check), your own proxy, and the
// list of an app's addresses. Tailscale lives on the app's own switch and in Who can open my apps → Tailscale.
export type PublishMode = 'domain' | 'proxy' | 'manage';
const HOST_RE = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/;
function suggestedDomain(items: DomainsDto['items'], name: string): string {
  const parent = [...items].reverse().map((d) => d.hostname.split('.')).find((p) => p.length >= 3 && !(p.length === 3 && p[1]!.length <= 3))?.slice(1).join('.');
  return parent ? `${name}.${parent}` : '';
}
export function PublishWizard({ inst, exposures, tools, mode: startMode = 'domain', onClose, onStart }: { inst: InstanceSummary; exposures: ExposureDto[]; tools: PlatformToolDto[]; mode?: PublishMode; onClose: () => void; onStart: (a: Action) => void }) {
  const [mode, setMode] = useState<PublishMode>(startMode);
  const [proxyFrom, setProxyFrom] = useState('');
  const [hostname, setHostname] = useState('');
  const [domains, setDomains] = useState<DomainsDto | null>(null);
  const [checking, setChecking] = useState(false);
  const [dnsError, setDnsError] = useState<string | null>(null);
  const [makePrimary, setMakePrimary] = useState(false);
  const login = inst.login;
  const canAsk = Boolean(login && login.locked === null && !login.on);
  const [askPassword, setAskPassword] = useState(Boolean(login && !login.ownLogin));
  const keepPrivate = inst.access?.keepPrivate === true;
  const openText = login?.on || (canAsk && askPassword) ? null : openAppText(inst.name, inst.access);
  useEffect(() => {
    api.domains().then(
      (d) => {
        setDomains(d);
        setHostname((h) => h || (startMode === 'domain' ? suggestedDomain(d.items, inst.name) : ''));
      },
      () => setDomains(null),
    );
  }, [inst.id, inst.name, startMode]);
  const px = tools.find((t) => t.id === 'proxy');
  const primary = inst.endpoints.find((e) => e.id === inst.primaryEndpoint) ?? inst.endpoints[0];
  const known = domains?.items.find((d) => d.hostname === hostname) ?? null;
  const validHost = HOST_RE.test(hostname);
  const proxyReady = px?.installationState === 'installed';
  const has = exposures.some((e) => e.via === 'proxy');
  const taken = known?.usedBy && known.usedBy.instanceId !== inst.id ? known.usedBy.instanceName : null;
  const check = async () => {
    if (!validHost) return;
    setChecking(true);
    setDnsError(null);
    try {
      if (known) await api.checkDomain(hostname);
      else await api.addDomain(hostname);
      setDomains(await api.domains());
    } catch (e) {
      setDnsError(e instanceof ApiError ? `${e.message}. ${e.nextAction ?? ''}`.trim() : String(e));
    } finally {
      setChecking(false);
    }
  };
  const recordValue = domains?.publicIp.v4 ?? domains?.publicIp.v6 ?? null;
  const recordType = domains?.publicIp.v4 ? 'A' : 'AAAA';
  // the same question for a domain and for your own proxy: both can be on the internet
  const passwordChoice = (
    <>
      {login && login.on && <p className="muted small">The internet gets this app's one password first{login.locked === 'required' ? ' (always on)' : ''}.</p>}
      {canAsk && (
        <label className="check">
          <input type="checkbox" checked={askPassword} onChange={(e) => setAskPassword(e.target.checked)} aria-label="Ask for a password first" /> Ask for a password first
          <span className="muted small block">
            {ownLoginText(inst.name, inst.access)} {login!.hasPassword ? 'Uses the password it already has.' : 'Harbor makes one and shows it once.'} {inst.name} restarts once.
          </span>
        </label>
      )}
      {openText && (
        <p className="warn small" role="alert">
          {openText}
        </p>
      )}
      {inst.access?.ownLogin === 'first-visitor' && !login?.on && !askPassword && <p className="warn small">Whoever opens {inst.name} first becomes its owner. Create your account in it before you publish it.</p>}
      {keepPrivate && (
        <p className="warn small" role="alert">
          The makers of this package say to keep {inst.name} off the internet. Harbor does not give it a public address; use Tailscale to reach it from elsewhere.
        </p>
      )}
    </>
  );
  const title = mode === 'manage' ? `Addresses of ${inst.name}` : mode === 'proxy' ? `Use your own proxy for ${inst.name}` : `Add a domain to ${inst.name}`;
  return (
    <Dialog title={title} onClose={onClose}>
      {mode === 'manage' && (
        <>
          <ul className="plain">
            {exposures.map((e) => (
              <li key={e.id} className="row between">
                <span>
                  <Pill tone="info">{e.via === 'tailnet' ? 'Tailscale' : e.via === 'public' ? 'Domain' : 'Your proxy'}</Pill>{' '}
                  <a href={e.url} target="_blank" rel="noopener noreferrer">
                    {e.url}
                  </a>{' '}
                  {e.state !== 'active' && <Pill tone={e.state === 'degraded' ? 'warn' : 'busy'}>{e.state}</Pill>}
                  {e.isPrimary && <span className="muted small"> main</span>}
                  {e.protection === 'basic' && <span className="muted small"> · basic auth</span>}
                  {e.note && <span className="muted small"> · {e.note}</span>}
                </span>
                <span className="row">
                  {!e.isPrimary && e.state === 'active' && e.via !== 'proxy' && (
                    <button className="btn ghost" onClick={() => onStart({ kind: 'reconfigure', instance: inst, primary: e.via as 'tailnet' | 'public', ...(e.via === 'public' ? { hostname: e.hostname } : {}) })} aria-label={`Make main: ${e.via === 'public' ? e.hostname : `the ${e.via} address`}`}>
                      Make main
                    </button>
                  )}
                  <button className="btn danger" onClick={() => onStart({ kind: 'unexpose', instance: inst, via: e.via, ...(e.via === 'public' ? { hostname: e.hostname } : {}) })} aria-label={e.via === 'public' ? `Withdraw ${e.hostname}` : `Withdraw ${e.via} address`}>
                    Withdraw
                  </button>
                </span>
              </li>
            ))}
            {primary && primary.primary !== 'loopback' && (
              <li className="row between">
                <span>
                  <Pill tone="muted">Home</Pill> {primary.urls.loopback}
                </span>
                <button className="btn ghost" onClick={() => onStart({ kind: 'reconfigure', instance: inst, primary: 'loopback' })} aria-label="Make main: the home address">
                  Make main
                </button>
              </li>
            )}
          </ul>
          <div className="row end">
            <button className="btn" onClick={onClose}>
              Close
            </button>
            <button
              className="btn primary"
              onClick={() => {
                setMode('domain');
                setHostname(suggestedDomain(domains?.items ?? [], inst.name));
              }}
            >
              Add a domain…
            </button>
          </div>
        </>
      )}
      {mode === 'domain' && (
        <>
          {!proxyReady && <p className="warn">{px?.note ?? 'The public proxy is not set up.'}</p>}
          <label className="small">
            Domain
            <input value={hostname} onChange={(e) => setHostname(e.target.value.trim().toLowerCase())} onBlur={() => void (validHost && !known ? check() : undefined)} placeholder="app.example.com" aria-label="Domain" autoComplete="off" spellCheck={false} />
          </label>
          {taken && (
            <p className="warn small" role="alert">
              {taken} already uses this domain.
            </p>
          )}
          {validHost && !taken && (
            <section className="dns-card" aria-label="DNS check" role="status">
              {known?.dns.state === 'points_here' ? (
                <>
                  <strong className="ok-text">Points to this machine</strong>
                  <p className="muted small">Harbor gets the HTTPS certificate on its own.</p>
                </>
              ) : (
                <>
                  <strong className="warn">{known?.dns.state === 'points_elsewhere' ? 'Points somewhere else' : known?.dns.state === 'no_record' ? 'Not pointing here yet' : 'Not checked yet'}</strong>
                  {recordValue ? (
                    <>
                      <p className="small">Add this record where you manage the domain. If this machine is behind a router, also forward ports 80 and 443 to it.</p>
                      <table className="dns-record">
                        <thead>
                          <tr>
                            <th scope="col">Type</th>
                            <th scope="col">Name</th>
                            <th scope="col">Value</th>
                          </tr>
                        </thead>
                        <tbody>
                          <tr>
                            <td>{recordType}</td>
                            <td>{hostname}</td>
                            <td>
                              {recordValue} <Copy text={recordValue} />
                            </td>
                          </tr>
                        </tbody>
                      </table>
                    </>
                  ) : (
                    <p className="warn small">Harbor could not detect this machine's public address{domains?.publicIp.error ? ` (${domains.publicIp.error})` : ''}. Find it in your router or from your provider.</p>
                  )}
                </>
              )}
              <div className="row">
                <button className="btn small" type="button" disabled={checking} onClick={() => void check()}>
                  {checking ? 'Checking…' : known ? 'Check again' : 'Check'}
                </button>
              </div>
            </section>
          )}
          {dnsError && (
            <p className="error small" role="alert">
              {dnsError}
            </p>
          )}
          {passwordChoice}
          <label className="check">
            <input type="checkbox" checked={makePrimary} onChange={(e) => setMakePrimary(e.target.checked)} aria-label="Make this the main address" /> Make this the main address
            <span className="muted small block">Links the app sends will use it.</span>
          </label>
          <div className="row between wrap">
            <button className="btn ghost" onClick={() => setMode('proxy')}>
              Use my own proxy instead
            </button>
            <span className="row">
              <button className="btn" onClick={onClose}>
                Cancel
              </button>
              <button className="btn primary" disabled={!proxyReady || !validHost || Boolean(taken) || keepPrivate} onClick={() => onStart({ kind: 'expose', instance: inst, via: 'public', hostname, protection: 'none', makePrimary, ...(canAsk && askPassword ? { login: true } : {}) })}>
                Review…
              </button>
            </span>
          </div>
        </>
      )}
      {mode === 'proxy' && (
        <>
          <label className="small">
            Hostname your proxy serves
            <input value={hostname} onChange={(e) => setHostname(e.target.value.trim().toLowerCase())} placeholder="cloud.example.com" aria-label="Hostname your proxy serves" />
          </label>
          <label className="small">
            Your proxy&apos;s LAN address (the machine it runs on)
            <input value={proxyFrom} onChange={(e) => setProxyFrom(e.target.value.trim())} placeholder="192.168.0.20" aria-label="Your proxy's LAN address" />
          </label>
          <p className="muted small">
            Your proxy keeps the certificate and forwards to this machine on port {primary?.hostPort ?? '…'} (turn WebSockets on). Harbor tells the app about the hostname and trusts forwarded headers only from that address.
          </p>
          {passwordChoice}
          <div className="row end">
            <button className="btn" onClick={onClose}>
              Cancel
            </button>
            <button className="btn primary" disabled={has || !hostname || !proxyFrom || keepPrivate} onClick={() => onStart({ kind: 'expose', instance: inst, via: 'proxy', hostname, protection: 'none', makePrimary: false, proxyFrom, ...(canAsk && askPassword ? { login: true } : {}) })}>
              {has ? 'Already on your proxy' : 'Review…'}
            </button>
          </div>
        </>
      )}
    </Dialog>
  );
}
