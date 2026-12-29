import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { DomainsDto, ExposureDto, InstanceSummary, PlatformToolDto } from '../../../src/contracts/api';
import { ApiError, api } from '../api';
import { openAppText, ownLoginText } from './access-text';
import { homeUrlOf } from './app-rows';
import { Dialog, InPage } from './components';
import { DnsCheck } from './DnsCheck';
import { isHostname, suggestedDomain } from './domain-text';
import { addressProblem, shortUrl } from './reach-text';
import { GoRow, InfoRow } from './rows';
import type { Action } from './store';
import { PageWindow } from './window';

// Decision 198: Add an address (the domain, the DNS record to make, a live check), your own proxy, and the list of an
// app's addresses. Each is a page of a window with one way back: to the app, or to the domain it was opened from.
// Tailscale lives on the app's own switch and in Who can open my apps → Tailscale.
export type PublishMode = 'domain' | 'proxy' | 'manage';

interface PublishWizardProps {
  inst: InstanceSummary;
  name: string;
  exposures: ExposureDto[];
  tools: PlatformToolDto[];
  mode?: PublishMode;
  hostname?: string; // the domain it was opened from
  back?: string; // where the way back leads; the app's page Who can open it when left out
  onBack: () => void;
  onClose: () => void;
  onStart: (a: Action) => void;
}

export function PublishWizard({ inst, name, exposures, tools, mode: startMode = 'domain', hostname: startHost = '', back, onBack, onClose, onStart }: PublishWizardProps) {
  const [mode, setMode] = useState<PublishMode>(startMode);
  // a page opened from another page of this window leads back there
  const goBack = () => (mode === startMode ? onBack() : setMode(startMode));
  const page =
    mode === 'manage' ? (
      <Addresses inst={inst} name={name} exposures={exposures} onBack={goBack} onAdd={() => setMode('domain')} onStart={onStart} />
    ) : mode === 'proxy' ? (
      <OwnProxy inst={inst} name={name} has={exposures.some((e) => e.via === 'proxy')} onBack={goBack} onStart={onStart} />
    ) : (
      <AddAddress inst={inst} name={name} startHost={startHost} named={back !== undefined} proxy={tools.find((t) => t.id === 'proxy')} onBack={goBack} onProxy={() => setMode('proxy')} onStart={onStart} />
    );
  return (
    <PageWindow title={back ?? `Who can open ${name}`} page={mode} small onBack={goBack} onClose={onClose} list={null}>
      {mode === startMode ? page : <InPage.Provider value={startMode === 'manage' ? `Addresses of ${name}` : 'Add an address'}>{page}</InPage.Provider>}
    </PageWindow>
  );
}

const unexpose = (inst: InstanceSummary, e: ExposureDto): Action => ({ kind: 'unexpose', instance: inst, via: e.via, ...(e.via === 'public' ? { hostname: e.hostname } : {}) });

function Addresses({ inst, name, exposures, onBack, onAdd, onStart }: { inst: InstanceSummary; name: string; exposures: ExposureDto[]; onBack: () => void; onAdd: () => void; onStart: (a: Action) => void }) {
  const primary = inst.endpoints.find((e) => e.id === inst.primaryEndpoint) ?? inst.endpoints[0];
  const line = (e: ExposureDto) => {
    const p = addressProblem(e);
    const kind = e.via === 'tailnet' ? 'Tailscale' : e.via === 'public' ? 'Internet' : 'Your own proxy';
    const state = e.state === 'pending' ? 'Being set up' : e.state === 'removing' ? 'Being removed' : null;
    return { warn: Boolean(p), sub: [kind, e.isPrimary ? 'Main address' : null, e.protection === 'basic' ? 'asks for a login (basic auth)' : null, state, p ? `${p.what}. ${p.todo}` : e.note].filter(Boolean).join(' · ') };
  };
  return (
    <Dialog title={`Addresses of ${name}`} onClose={onBack}>
      <p className="window-lead muted">The app uses its main address in the links it makes, in mails for example.</p>
      <ul className="rows">
        {exposures.map((e) => (
          <InfoRow
            key={e.id}
            label={
              <a href={e.url} target="_blank" rel="noopener noreferrer" title={e.url}>
                {shortUrl(e.url)}
              </a>
            }
            {...line(e)}
          >
            {!e.isPrimary && e.state === 'active' && e.via !== 'proxy' && (
              <button className="btn small" onClick={() => onStart({ kind: 'reconfigure', instance: inst, primary: e.via as 'tailnet' | 'public', ...(e.via === 'public' ? { hostname: e.hostname } : {}) })} aria-label={`Make main: ${shortUrl(e.url)}`}>
                Make main
              </button>
            )}
            <button className="btn small danger" onClick={() => onStart(unexpose(inst, e))} aria-label={`Remove the address ${shortUrl(e.url)}`}>
              Remove the address…
            </button>
          </InfoRow>
        ))}
        {primary && primary.primary !== 'loopback' && (
          <InfoRow label={shortUrl(homeUrlOf(primary, location) ?? primary.urls.loopback)} sub="At home">
            <button className="btn small" onClick={() => onStart({ kind: 'reconfigure', instance: inst, primary: 'loopback' })} aria-label="Make main: the home address">
              Make main
            </button>
          </InfoRow>
        )}
        <GoRow label="Add an address…" sub="A domain of yours" onGo={onAdd} />
      </ul>
    </Dialog>
  );
}

// The same question for a domain and for your own proxy: both can be on the internet.
function usePasswordChoice(inst: InstanceSummary, name: string) {
  const login = inst.login;
  const canAsk = Boolean(login && login.locked === null && !login.on);
  const [ask, setAsk] = useState(Boolean(login && !login.ownLogin));
  const keepPrivate = inst.access?.keepPrivate === true;
  const openText = login?.on || (canAsk && ask) ? null : openAppText(name, inst.access);
  const choice = (
    <>
      {login?.on && <p className="muted small">Visitors type the password of this app first{login.locked === 'required' ? ' (always on)' : ''}.</p>}
      {canAsk && (
        <label className="check">
          <input type="checkbox" checked={ask} onChange={(e) => setAsk(e.target.checked)} aria-label="Ask for a password first" />
          <span>
            Ask for a password first
            <span className="muted small block">
              {ownLoginText(name, inst.access)} {login!.hasPassword ? 'Uses the password it already has.' : 'Harbor makes one and shows it once.'} {name} restarts once.
            </span>
          </span>
        </label>
      )}
      {openText && (
        <p className="warn small" role="alert">
          {openText}
        </p>
      )}
      {inst.access?.ownLogin === 'first-visitor' && !login?.on && !ask && <p className="warn small">Whoever opens {name} first becomes its owner. Create your account in it before you add the address.</p>}
      {keepPrivate && (
        <p className="warn small" role="alert">
          The makers of this package say to keep {name} off the internet. Harbor does not give it an address there; use Tailscale to reach it from elsewhere.
        </p>
      )}
    </>
  );
  return { choice, keepPrivate, login: canAsk && ask ? { login: true as const } : {} };
}

function AddAddress({ inst, name, startHost, named, proxy, onBack, onProxy, onStart }: { inst: InstanceSummary; name: string; startHost: string; named: boolean; proxy: PlatformToolDto | undefined; onBack: () => void; onProxy: () => void; onStart: (a: Action) => void }) {
  const [hostname, setHostname] = useState(startHost);
  const [proposal, setProposal] = useState('');
  const field = useRef<HTMLInputElement>(null);
  const [domains, setDomains] = useState<DomainsDto | null>(null);
  const [checking, setChecking] = useState(false);
  const [dnsError, setDnsError] = useState<string | null>(null);
  const [makePrimary, setMakePrimary] = useState(false);
  const password = usePasswordChoice(inst, name);
  useEffect(() => {
    api.domains().then(
      (d) => {
        setDomains(d);
        const next = suggestedDomain(d.items.map((x) => x.hostname), inst.name);
        setProposal(next);
        setHostname((h) => h || next);
      },
      () => setDomains(null),
    );
  }, [inst.id, inst.name]);
  // it can arrive when the person is already in the field: selected, so what they type replaces it and is not added to it
  useLayoutEffect(() => {
    const el = field.current;
    if (el && proposal && el === document.activeElement && el.value === proposal) el.select();
  }, [proposal]);
  const known = domains?.items.find((d) => d.hostname === hostname) ?? null;
  const valid = isHostname(hostname);
  const ready = proxy?.installationState === 'installed';
  const taken = known?.usedBy && known.usedBy.instanceId !== inst.id ? known.usedBy.instanceName : null;
  const check = async () => {
    if (!valid) return;
    setChecking(true);
    setDnsError(null);
    try {
      // the list can be older than Harbor's own: look again before adding
      const has = known ?? (await api.domains()).items.find((d) => d.hostname === hostname);
      if (has) await api.checkDomain(hostname);
      else await api.addDomain(hostname);
      setDomains(await api.domains());
    } catch (e) {
      setDnsError(e instanceof ApiError ? `${e.message}. ${e.nextAction ?? ''}`.trim() : String(e));
    } finally {
      setChecking(false);
    }
  };
  return (
    <Dialog title="Add an address" onClose={onBack}>
      <p className="window-lead muted">{named ? `For ${name}. ` : ''}You need a domain that you own.</p>
      {!ready && <p className="warn small">{proxy?.note ?? 'The part that answers on the internet is not set up yet.'} Who can open my apps → Internet says how.</p>}
      <label className="address-field">
        Domain
        <input ref={field} value={hostname} onChange={(e) => setHostname(e.target.value.trim().toLowerCase())} onBlur={() => void (valid && !known ? check() : undefined)} placeholder="photos.example.org" autoComplete="off" autoCapitalize="none" spellCheck={false} />
      </label>
      {taken && (
        <p className="warn small" role="alert">
          {taken} already uses this domain.
        </p>
      )}
      {valid && !taken && <DnsCheck hostname={hostname} dns={known?.dns ?? null} publicIp={domains?.publicIp ?? null} checking={checking} onCheck={() => void check()} />}
      {dnsError && (
        <p className="error small" role="alert">
          {dnsError}
        </p>
      )}
      <div className="address-choices">
        {password.choice}
        <label className="check">
          <input type="checkbox" checked={makePrimary} onChange={(e) => setMakePrimary(e.target.checked)} aria-label="Make this the main address" />
          <span>
            Make this the main address
            <span className="muted small block">Links the app sends will use it.</span>
          </span>
        </label>
      </div>
      <div className="address-do">
        <button className="btn ghost" onClick={onProxy}>
          Use my own proxy instead
        </button>
        <button className="btn" onClick={onBack}>
          Cancel
        </button>
        <button className="btn primary" disabled={!ready || !valid || Boolean(taken) || password.keepPrivate} onClick={() => onStart({ kind: 'expose', instance: inst, via: 'public', hostname, protection: 'none', makePrimary, ...password.login })}>
          Add the address…
        </button>
      </div>
    </Dialog>
  );
}

function OwnProxy({ inst, name, has, onBack, onStart }: { inst: InstanceSummary; name: string; has: boolean; onBack: () => void; onStart: (a: Action) => void }) {
  const [hostname, setHostname] = useState('');
  const [proxyFrom, setProxyFrom] = useState('');
  const password = usePasswordChoice(inst, name);
  const primary = inst.endpoints.find((e) => e.id === inst.primaryEndpoint) ?? inst.endpoints[0];
  return (
    <Dialog title="Use your own proxy" onClose={onBack}>
      <p className="window-lead muted">nginx, Traefik or Caddy that you run yourself, for {name}.</p>
      <label className="address-field">
        Domain that your proxy answers for
        <input value={hostname} onChange={(e) => setHostname(e.target.value.trim().toLowerCase())} placeholder="cloud.example.org" autoComplete="off" autoCapitalize="none" spellCheck={false} />
      </label>
      <label className="address-field">
        Address of your proxy at home
        <input value={proxyFrom} onChange={(e) => setProxyFrom(e.target.value.trim())} placeholder="192.168.0.20" autoComplete="off" spellCheck={false} />
      </label>
      <p className="muted small">
        Your proxy keeps the certificate and sends visitors to this machine on port {primary?.hostPort ?? '…'}, with WebSockets on. Harbor tells the app about the domain and trusts only that one address to say who the visitor is.
      </p>
      <div className="address-choices">{password.choice}</div>
      <div className="address-do">
        <button className="btn" onClick={onBack}>
          Cancel
        </button>
        <button className="btn primary" disabled={has || !hostname || !proxyFrom || password.keepPrivate} onClick={() => onStart({ kind: 'expose', instance: inst, via: 'proxy', hostname, protection: 'none', makePrimary: false, proxyFrom, ...password.login })}>
          {has ? 'Already on your proxy' : 'Add the address…'}
        </button>
      </div>
    </Dialog>
  );
}
