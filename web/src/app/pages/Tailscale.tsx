import { useState } from 'react';
import { ApiError, api } from '../../api';
import { Command } from '../Command';
import { Dialog } from '../components';
import { cameOverTailscale } from '../domain-text';
import { Technical } from '../help';
import { InfoRow, SwitchRow } from '../rows';
import type { Console } from '../store';
import { SubPage } from '../SubPage';
import { EveryAppOnTailscale } from '../TailnetApps';
import { toolStatus } from '../tool-text';
import type { WayPage } from './WaysIn';

// Who can open my apps → Tailscale: connect this machine, open Harbor itself, and which apps open there.
export function Tailscale({ c, page }: { c: Console; page: WayPage }) {
  const ts = c.data.tools.find((t) => t.id === 'tailscale');
  const [key, setKey] = useState('');
  const [loginUrl, setLoginUrl] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [ask, setAsk] = useState<'disconnect' | 'harbor-off' | null>(null);
  const facts = (ts?.facts ?? {}) as Record<string, unknown>;
  const missing = !ts || ts.installationState === 'not_installed';
  const loggedIn = !missing && (ts.installationState === 'installed' || Boolean(facts['dnsName']));
  const status = ts ? toolStatus(ts) : null;
  const needsHttps = facts['httpsEnabled'] === false;
  const ui = c.data.uiExposure;
  // this very page came over Tailscale: turning it off there closes the page the person is looking at
  const throughTailscale = cameOverTailscale(location.hostname, typeof facts['dnsName'] === 'string' ? facts['dnsName'] : null);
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
  const well = status?.tone === 'ok';
  return (
    <SubPage {...page} lead="Your own devices open your apps from anywhere. No ports on your router.">
      <EveryAppOnTailscale c={c} connected={loggedIn}>
        {missing ? (
          <InfoRow dot="off" label="Not set up" sub="Tailscale is not on this machine yet. It takes one command on the machine, once. Then come back here." />
        ) : !loggedIn ? (
          <InfoRow dot="off" label="Not connected" sub={loginUrl ? 'Approve this machine on the page of Tailscale, then come back. It shows up here within a few seconds.' : 'Log in with your Tailscale account and approve this machine.'}>
            {loginUrl && (
              <a className="btn small primary" href={loginUrl} target="_blank" rel="noopener noreferrer">
                Open the approval page ↗
              </a>
            )}
            <button className={`btn small ${loginUrl ? '' : 'primary'}`} disabled={busy} onClick={() => void run(async () => setLoginUrl((await api.tailscaleLogin()).loginUrl))}>
              Log in with Tailscale
            </button>
          </InfoRow>
        ) : (
          <>
            <InfoRow dot={well ? 'ok' : status?.tone === 'bad' ? 'bad' : 'warn'} label={well ? 'Connected' : (status?.label ?? 'Connected')} sub={String(facts['dnsName'] ?? '')} value={facts['tailnet'] ? String(facts['tailnet']) : undefined} />
            {needsHttps && (
              <InfoRow warn label="Turn on https in your Tailscale account" sub="Open the admin console, then DNS: turn on MagicDNS and click Enable HTTPS. Without it Harbor cannot give out addresses.">
                <a className="btn small" href={String(facts['adminConsole'] ?? 'https://login.tailscale.com/admin/dns')} target="_blank" rel="noopener noreferrer">
                  Admin console ↗
                </a>
              </InfoRow>
            )}
            <SwitchRow
              label="Open Harbor itself with Tailscale"
              sub={
                ui ? (
                  <a href={ui.url} target="_blank" rel="noopener noreferrer">
                    {ui.url}
                  </a>
                ) : undefined
              }
              name="Open Harbor itself with Tailscale"
              checked={Boolean(ui)}
              disabled={busy || (!ui && needsHttps)}
              onChange={(on) => (on ? void run(async () => void (await api.exposeUi())) : throughTailscale ? setAsk('harbor-off') : void run(() => api.unexposeUi()))}
            />
          </>
        )}
      </EveryAppOnTailscale>
      {msg && (
        <p className="rows-note error" role="alert">
          {msg}
        </p>
      )}
      {missing && (
        <Technical label="Show the command">
          <Command text="sudo /opt/harbor/bin/harbor bootstrap --yes --with-tailscale" />
        </Technical>
      )}
      {!missing && !loggedIn && (
        <Technical label="I have an auth key instead">
          <div className="row wrap">
            <input type="password" value={key} onChange={(e) => setKey(e.target.value)} placeholder="Paste the auth key" aria-label="Tailscale auth key" autoComplete="off" />
            <button className="btn" disabled={busy || !key.trim()} onClick={() => void run(async () => (await api.tailscaleLogin(key.trim()), setKey('')))}>
              Connect with key
            </button>
          </div>
          <p className="muted small">Make one in the Tailscale admin console under Settings, Keys. Harbor uses it once and never stores it.</p>
        </Technical>
      )}
      {loggedIn && (
        <>
          <ul className="rows">
            <li>
              <button type="button" className="set-row danger" disabled={busy} onClick={() => setAsk('disconnect')}>
                <span className="set-name">Disconnect from Tailscale…</span>
              </button>
            </li>
          </ul>
          <Technical>
            <dl className="kv small">
              <dt>Tailscale addresses</dt>
              <dd>{String(facts['tailscaleIps'] ?? '—')}</dd>
              <dt>Node key expires</dt>
              <dd>{facts['keyExpiry'] ? new Date(String(facts['keyExpiry'])).toLocaleDateString() : 'never / unknown'}</dd>
              <dt>Auth key</dt>
              <dd className="muted">Used once at login and never stored by Harbor or Tailscale. For another machine, make a new one in the admin console.</dd>
              <dt>Admin console</dt>
              <dd>
                <a href={String(facts['adminConsole'] ?? 'https://login.tailscale.com/admin/machines')} target="_blank" rel="noopener noreferrer">
                  login.tailscale.com/admin ↗
                </a>
              </dd>
            </dl>
          </Technical>
        </>
      )}
      {ask && (
        <Dialog title={ask === 'disconnect' ? 'Disconnect from Tailscale?' : 'Close Harbor on Tailscale?'} onClose={() => setAsk(null)}>
          <p>{ask === 'disconnect' ? 'This machine leaves your Tailscale network, and every Tailscale address of Harbor and your apps goes away. The apps keep running, and open at home as before.' : 'Harbor itself no longer opens with Tailscale. Your apps keep their addresses there.'}</p>
          {throughTailscale && <p className="warn">You are using Tailscale to see this page now. It stops answering, and you can only turn this on again from your home network or on the machine itself.</p>}
          <div className="row end">
            <button className="btn" onClick={() => setAsk(null)}>
              Cancel
            </button>
            <button
              className="btn danger"
              onClick={() => {
                const what = ask;
                setAsk(null);
                setLoginUrl(null);
                void run(() => (what === 'disconnect' ? api.tailscaleLogout() : api.unexposeUi()));
              }}
            >
              {ask === 'disconnect' ? 'Disconnect' : 'Close it'}
            </button>
          </div>
        </Dialog>
      )}
    </SubPage>
  );
}
