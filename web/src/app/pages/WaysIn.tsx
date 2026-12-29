import { useEffect, useState } from 'react';
import type { DomainsDto, PlatformToolDto } from '../../../../src/contracts/api';
import { ApiError, api } from '../../api';
import { Copy, Pill } from '../components';
import type { GuideTopic } from '../guide';
import { Technical } from '../help';
import type { AccessId } from '../places';
import type { Console } from '../store';
import { SubPage } from '../SubPage';
import { EveryAppOnTailscale } from '../TailnetApps';
import { toolFacts, toolStatus } from '../tool-text';
import { Guard } from './Guard';
import { Network } from './Network';

// The pages under Who can open my apps (decision 357; until 0.58 they were four sections of Settings): one per way in,
// and the list of addresses that may come in from the internet.
const GUIDE: Record<AccessId, [GuideTopic, string]> = {
  home: ['settings', 'Secure addresses and certificates'],
  tailscale: ['tailscale', 'Your apps on Tailscale'],
  internet: ['domains', 'Publishing on the internet, step by step'],
  allowed: ['guard', 'How the list works'],
};

export function WaysIn({ c, section, title }: { c: Console; section: AccessId; title: string }) {
  return (
    <SubPage key={section} title={title} back={['#/publishing', 'Who can open my apps']} guide={GUIDE[section]} version={c.data.system?.version}>
      {section === 'home' && <Network c={c} />}
      {section === 'tailscale' && <RemoteAccess c={c} />}
      {section === 'internet' && <PublicAddresses c={c} />}
      {section === 'allowed' && <Guard />}
    </SubPage>
  );
}

function RemoteAccess({ c }: { c: Console }) {
  const ts = c.data.tools.find((t) => t.id === 'tailscale');
  const [key, setKey] = useState('');
  const [loginUrl, setLoginUrl] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const facts = (ts?.facts ?? {}) as Record<string, unknown>;
  const loggedIn = ts?.installationState === 'installed' || Boolean(facts['dnsName']);
  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setMsg(null);
    try {
      await fn();
      await c.refresh();
    } catch (e) {
      setMsg(e instanceof ApiError ? `${e.message}. ${e.nextAction}` : String(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <section className="card" aria-labelledby="ra-h">
        <h2 id="ra-h">Remote access with Tailscale</h2>
        <p className="muted small">Tailscale connects your devices in a private network (a tailnet). Once this machine is in it, you can open Harbor and your apps from your phone or laptop anywhere, with HTTPS, without opening ports on your router.</p>
        <StatusRow tool={ts} />
        {ts?.installationState === 'not_installed' || !ts ? (
          <div className="stack">
            <p>Tailscale is not installed on this machine yet. It takes one command on the machine, once. Then come back here.</p>
            <Technical label="Show the command">
              <Command text="sudo /opt/harbor/bin/harbor bootstrap --yes --with-tailscale" />
            </Technical>
          </div>
        ) : !loggedIn ? (
          <div className="stack">
            <h3>Connect this machine to your tailnet</h3>
            <p className="muted small">Easiest: click the button, approve the machine in the page that opens (log in with your Tailscale account), then come back. It shows up here within a few seconds.</p>
            <div className="row wrap">
              <button className="btn primary" disabled={busy} onClick={() => void run(async () => setLoginUrl((await api.tailscaleLogin()).loginUrl))}>
                Log in with Tailscale
              </button>
              {loginUrl && (
                <a className="btn" href={loginUrl} target="_blank" rel="noopener noreferrer">
                  Open the approval page ↗
                </a>
              )}
            </div>
            <details>
              <summary className="muted small">I have an auth key instead</summary>
              <div className="row wrap">
                <input type="password" value={key} onChange={(e) => setKey(e.target.value)} placeholder="Paste the auth key" aria-label="Tailscale auth key" />
                <button className="btn" disabled={busy || !key.trim()} onClick={() => void run(async () => (await api.tailscaleLogin(key.trim()), setKey('')))}>
                  Connect with key
                </button>
              </div>
              <p className="muted small">Create one in the Tailscale admin console under Settings, Keys. It is used once and never stored.</p>
            </details>
          </div>
        ) : (
          <div className="stack">
            <p>
              This machine is <strong>{String(facts['dnsName'] ?? 'connected')}</strong>
              {facts['tailnet'] ? ` on tailnet ${String(facts['tailnet'])}` : ''}.
            </p>
            <Technical>
            <dl className="kv">
              <dt>Tailnet addresses</dt>
              <dd>{String(facts['tailscaleIps'] ?? '—')}</dd>
              <dt>Node key expires</dt>
              <dd>{facts['keyExpiry'] ? new Date(String(facts['keyExpiry'])).toLocaleDateString() : 'never / unknown'}</dd>
              <dt>Auth key</dt>
              <dd className="muted">Used once at login and never stored by Harbor or Tailscale; create a new one in the admin console if you need another machine.</dd>
              <dt>Admin console</dt>
              <dd>
                <a href={String(facts['adminConsole'] ?? 'https://login.tailscale.com/admin/machines')} target="_blank" rel="noopener noreferrer">
                  login.tailscale.com/admin ↗
                </a>
              </dd>
            </dl>
            </Technical>
            {facts['httpsEnabled'] === false && (
              <p className="warn">
                One more step in the Tailscale admin console: under <strong>DNS</strong>, turn on <strong>MagicDNS</strong> and click <strong>Enable HTTPS</strong>. Harbor needs it for the padlock on tailnet addresses.
              </p>
            )}
            <h3>Harbor on your tailnet</h3>
            {c.data.uiExposure ? (
              <p>
                Open Harbor from any device on your tailnet at{' '}
                <a href={c.data.uiExposure.url} target="_blank" rel="noopener noreferrer">
                  {c.data.uiExposure.url}
                </a>
                .{' '}
                <button className="btn ghost" disabled={busy} onClick={() => void run(() => api.unexposeUi())}>
                  Turn off
                </button>
              </p>
            ) : (
              <button className="btn primary" disabled={busy || facts['httpsEnabled'] === false} onClick={() => void run(async () => void (await api.exposeUi()))}>
                Expose Harbor UI on tailnet
              </button>
            )}
            <p className="muted small">Your apps have addresses of their own: choose them below. Harbor itself is never published on the public internet.</p>
            <details>
              <summary className="muted small">Disconnect</summary>
              <p className="muted small">Logs this machine out of the tailnet and withdraws all tailnet addresses. Apps keep running locally.</p>
              <button className="btn danger" disabled={busy} onClick={() => void run(() => api.tailscaleLogout())}>
                Log out of the tailnet
              </button>
            </details>
          </div>
        )}
        {msg && (
          <p className="error" role="alert">
            {msg}
          </p>
        )}
      </section>
      <section className="card" aria-label="Your apps on Tailscale">
        <EveryAppOnTailscale c={c} />
      </section>
    </>
  );
}

function PublicAddresses({ c }: { c: Console }) {
  const px = c.data.tools.find((t) => t.id === 'proxy');
  const [d, setD] = useState<DomainsDto | null>(null);
  const [host, setHost] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const load = () => api.domains().then(setD, (e: Error) => setMsg(e.message));
  useEffect(() => {
    void load();
  }, []);
  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setMsg(null);
    try {
      await fn();
      await load();
    } catch (e) {
      setMsg(e instanceof ApiError ? `${e.message}. ${e.nextAction}` : String(e));
    } finally {
      setBusy(false);
    }
  };
  const installed = px && px.installationState !== 'not_installed';
  const stateLabel = (s: string) => ({ points_here: 'Points here', points_elsewhere: 'Points elsewhere', no_record: 'No DNS record yet', unknown: 'Not checked' })[s] ?? s;
  const stateTone = (s: string): 'ok' | 'warn' | 'muted' => (s === 'points_here' ? 'ok' : s === 'unknown' ? 'muted' : 'warn');
  return (
    <>
      <section className="card" aria-labelledby="pub-h">
        <h2 id="pub-h">Publish an app on the internet</h2>
        <p className="muted small">Three steps, all from here: point a domain you own at this machine, let Harbor confirm it, then choose the app. The HTTPS certificate is issued by Let's Encrypt automatically the moment the app is published, and renewed for you.</p>
        <StatusRow tool={px} />
        {!installed && (
          <div className="stack">
            <p>The part that answers on the internet is not installed yet. It takes one command on the machine, once. Then come back here.</p>
            <Technical label="Show the command">
              <Command text="sudo /opt/harbor/bin/harbor bootstrap --yes --with-public-proxy" />
            </Technical>
          </div>
        )}
      </section>
      <section className="card" aria-labelledby="ip-h">
        <h2 id="ip-h">
          <span className="step">1</span> This machine's public address
        </h2>
        {d ? (
          d.publicIp.v4 || d.publicIp.v6 ? (
            <p>
              Create an <strong>A record</strong> {d.publicIp.v6 ? 'and/or an AAAA record ' : ''}for your domain pointing at <code>{d.publicIp.v4 ?? d.publicIp.v6}</code>
              {d.publicIp.v4 && d.publicIp.v6 ? <> / <code>{d.publicIp.v6}</code></> : null}. If this machine is behind a home router, forward ports <strong>80</strong> and <strong>443</strong> to it.
            </p>
          ) : (
            <p className="warn">Harbor could not detect the public address ({d.publicIp.error ?? 'unknown'}). Find it in your router or from your provider, then continue below.</p>
          )
        ) : (
          <p className="muted">Detecting…</p>
        )}
      </section>
      <section className="card" aria-labelledby="dom-h">
        <h2 id="dom-h">
          <span className="step">2</span> Your domains
        </h2>
        <form
          className="row wrap"
          onSubmit={(e) => {
            e.preventDefault();
            if (host.trim()) void run(async () => (await api.addDomain(host.trim()), setHost('')));
          }}
        >
          <input value={host} onChange={(e) => setHost(e.target.value)} placeholder="photos.example.com" aria-label="Domain name" />
          <button className="btn primary" type="submit" disabled={busy || !host.trim()}>
            Add and check
          </button>
        </form>
        {msg && (
          <p className="error small" role="alert">
            {msg}
          </p>
        )}
        <ul className="plain domains">
          {d?.items.map((dom) => (
            <li key={dom.hostname} className="domain">
              <div className="row between wrap">
                <span className="row wrap">
                  <strong>{dom.hostname}</strong>
                  <Pill tone={stateTone(dom.dns.state)}>
                    <span className="dot" aria-hidden="true" />
                    {stateLabel(dom.dns.state)}
                  </Pill>
                  {dom.usedBy && (
                    <Pill tone={dom.usedBy.exposureState === 'active' ? 'ok' : 'busy'}>
                      {dom.usedBy.instanceName} · {dom.usedBy.exposureState === 'active' ? 'live with HTTPS' : dom.usedBy.exposureState}
                    </Pill>
                  )}
                </span>
                <span className="row">
                  <button className="btn ghost" disabled={busy} onClick={() => void run(() => api.checkDomain(dom.hostname))} aria-label={`Re-check ${dom.hostname}`}>
                    Re-check
                  </button>
                  {!dom.usedBy && (
                    <button className="btn ghost danger" disabled={busy} onClick={() => void run(() => api.forgetDomain(dom.hostname))} aria-label={`Forget ${dom.hostname}`}>
                      Forget
                    </button>
                  )}
                </span>
              </div>
              <p className="muted small">
                {dom.dns.addresses.length ? `Resolves to ${dom.dns.addresses.join(', ')}` : 'No address yet'}
                {dom.dns.checkedAt ? ` · checked ${new Date(dom.dns.checkedAt).toLocaleTimeString()}` : ''}
                {dom.dns.note ? ` · ${dom.dns.note}` : ''}
              </p>
            </li>
          ))}
          {d && d.items.length === 0 && <li className="muted small">No domains yet. Add the first one above.</li>}
        </ul>
      </section>
      <section className="card" aria-labelledby="pubapp-h">
        <h2 id="pubapp-h">
          <span className="step">3</span> Publish the app
        </h2>
        <p className="muted small">
          Once a domain says <em>Points here</em>, open the app's settings from <a href="#/publishing">Who can open my apps</a> → <em>Change</em>, then <em>Add an address…</em> → <em>A domain of yours…</em>. Harbor offers a password in front of an app without a login of its own. The address says <em>Being set up</em> for a minute while it gets its certificate.
        </p>
      </section>
    </>
  );
}

// Plain status first; what the machine reported waits behind a click (#62).
function StatusRow({ tool }: { tool: PlatformToolDto | undefined }) {
  if (!tool) return null;
  const st = toolStatus(tool);
  const facts = toolFacts(tool.facts);
  return (
    <>
      <p className="row wrap status-row">
        <Pill tone={st.tone}>
          <span className="dot" aria-hidden="true" />
          {st.label}
        </Pill>
        <span className="muted small">{st.text}</span>
      </p>
      {tool.id === 'proxy' && (tool.note || facts.length > 0) && (
        <Technical>
          <p className="muted small">{[tool.note, ...facts.map(([k, v]) => `${k}: ${v}`)].filter(Boolean).join(' ')}</p>
        </Technical>
      )}
    </>
  );
}
function Command({ text }: { text: string }) {
  return (
    <div className="cmd">
      <pre className="code wrap">{text}</pre>
      <Copy text={text} />
    </div>
  );
}
