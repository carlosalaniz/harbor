// Settings → VPN and private links (decision 184): the apps' WireGuard tunnel. Add it from the provider's file (pasted or uploaded),
// see whether it is connected, send every app through it, replace or remove it. The file goes up once; nothing secret
// comes back. Each app's own choice (Direct, Through the VPN, Offline) lives in its window.
import { useCallback, useEffect, useState } from 'react';
import type { VpnDto } from '../../../../src/contracts/api';
import { api } from '../../api';
import { Dialog } from '../components';
import { vpnStatusText } from '../internet-text';
import { GoRow, InfoRow, RowGroup, SwitchRow } from '../rows';
import { VPN_STATE, everyAppLine } from '../settings-text';
import type { Console } from '../store';
import { Say, errText } from './settings/parts';

export function Vpn({ c }: { c: Console }) {
  const [v, setV] = useState<VpnDto | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [details, setDetails] = useState(false);
  const [adding, setAdding] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [confirmAll, setConfirmAll] = useState(false);
  const load = useCallback(async (check = false) => {
    try {
      setV(check ? await api.checkVpn() : await api.vpn());
      setError(null);
    } catch (e) {
      setError(errText(e));
    }
  }, []);
  useEffect(() => {
    void load();
    const t = setInterval(() => void load(), 15_000);
    return () => clearInterval(t);
  }, [load]);
  const act = async (fn: () => Promise<VpnDto>) => {
    setBusy(true);
    setError(null);
    try {
      setV(await fn());
      void c.refresh();
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };
  const problem = error && <Say said={{ tone: 'bad', text: error }} />;
  if (!v)
    return (
      problem || (
        <RowGroup title="VPN: how apps go out" level={2}>
          <InfoRow label="Loading…" />
        </RowGroup>
      )
    );
  const state = VPN_STATE[v.status.state];
  const viaVpn = v.apps.filter((a) => a.mode === 'vpn');
  const offline = v.apps.filter((a) => a.mode === 'offline');
  return (
    <>
      <RowGroup title="VPN: how apps go out" level={2}>
        {v.tunnel ? (
          <GoRow label={v.tunnel.name ?? 'VPN'} sub="From a WireGuard file" dot={state.dot} value={state.text} warn={v.status.state === 'down'} onGo={() => setDetails(true)} />
        ) : (
          v.available && <GoRow label="Add VPN…" sub={!v.tunnelAvailable && v.reason ? v.reason : 'With the WireGuard file of your VPN provider'} disabled={!v.tunnelAvailable || busy} onGo={() => setAdding(true)} />
        )}
        {!v.available && <InfoRow label="No VPN on this machine" dot="warn" warn sub={v.reason} />}
        {v.available && <SwitchRow label="Send every app through the VPN" sub={everyAppLine(v)} name="Send every app through the VPN" checked={v.allApps} disabled={busy} onChange={(on) => (on ? setConfirmAll(true) : void act(() => api.setVpnAllApps(false)))} />}
        {viaVpn.length > 0 && <InfoRow label="Through the VPN" sub={viaVpn.map((a) => a.name).join(', ')} />}
        {offline.length > 0 && <InfoRow label="Without internet" sub={offline.map((a) => a.name).join(', ')} />}
      </RowGroup>
      {v.rules.state === 'failed' && (
        <p className="error" role="alert">
          Harbor could not load its rules for VPN and offline apps: {v.rules.message}. Apps that need them do not start until they load.
        </p>
      )}
      {!details && problem}
      <p className="muted small rows-note">
        If the VPN is down, these apps have no internet. They never go direct. To change one app: its settings → Way out to the internet.
      </p>
      {details && v.tunnel && (
        <Dialog title={v.tunnel.name ?? 'VPN'} onClose={() => setDetails(false)}>
          <dl className="kv">
            <dt>State</dt>
            <dd className={v.status.state === 'down' ? 'warn' : ''} role="status">
              {vpnStatusText(v.status)}
            </dd>
            <dt>Server</dt>
            <dd>
              <code>{v.tunnel.endpoint}</code>
            </dd>
            <dt>Tunnel address</dt>
            <dd>
              <code>{v.tunnel.addresses.join(', ')}</code>
            </dd>
            <dt>DNS</dt>
            <dd>
              <code>{v.tunnel.dns.join(', ')}</code>
              <span className="muted small block">{v.tunnel.dnsFallback ? 'Your file named none, so Harbor uses Quad9, through the tunnel' : 'The lookups of your apps go here, through the tunnel'}</span>
            </dd>
          </dl>
          <p className="muted small">People still reach your apps the usual ways. Harbor itself (updates, remote access) keeps going direct.</p>
          {problem}
          <div className="row wrap end">
            <button className="btn danger" disabled={busy} onClick={() => setRemoving(true)}>
              Remove…
            </button>
            <button className="btn" disabled={busy || !v.tunnelAvailable} onClick={() => setAdding(true)}>
              Replace…
            </button>
            <button className="btn" disabled={busy} onClick={() => void act(() => api.checkVpn())}>
              {busy ? 'Checking…' : 'Check now'}
            </button>
          </div>
        </Dialog>
      )}
      {adding && (
        <AddVpnDialog
          replacing={Boolean(v.tunnel)}
          onClose={() => setAdding(false)}
          onSave={async (config, name) => {
            setV(await api.setVpn(config, name));
            setAdding(false);
            void c.refresh();
          }}
        />
      )}
      {removing && (
        <Dialog title="Remove the VPN?" onClose={() => setRemoving(false)}>
          <p>{viaVpn.length ? `${viaVpn.map((a) => a.name).join(', ')} ${viaVpn.length === 1 ? 'goes' : 'go'} through the VPN and will have no internet until you add one again or switch ${viaVpn.length === 1 ? 'it' : 'them'} to Direct.` : 'No app goes through it right now.'}</p>
          <div className="row end">
            <button className="btn" onClick={() => setRemoving(false)}>
              Cancel
            </button>
            <button
              className="btn danger"
              onClick={() => {
                setRemoving(false);
                void act(async () => {
                  const left = await api.removeVpn();
                  setDetails(false);
                  return left;
                });
              }}
            >
              Remove VPN
            </button>
          </div>
        </Dialog>
      )}
      {confirmAll && (
        <Dialog title="Send every app through the VPN?" onClose={() => setConfirmAll(false)}>
          <p>Every app that goes direct now goes through the VPN instead. The firewall changes right away; each running app that changes then restarts in turn (a few seconds) so its lookups follow too.</p>
          {!v.tunnel && <p className="warn small">No VPN is set up yet: until you add one, these apps have no internet.</p>}
          <div className="row end">
            <button className="btn" onClick={() => setConfirmAll(false)}>
              Cancel
            </button>
            <button
              className="btn primary"
              onClick={() => {
                setConfirmAll(false);
                void act(() => api.setVpnAllApps(true));
              }}
            >
              Send every app through it
            </button>
          </div>
        </Dialog>
      )}
    </>
  );
}

function AddVpnDialog({ replacing, onClose, onSave }: { replacing: boolean; onClose: () => void; onSave: (config: string, name?: string) => Promise<void> }) {
  const [config, setConfig] = useState('');
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pickFile = async (f: File | undefined) => {
    if (!f) return;
    if (f.size > 16 * 1024) {
      setError('That file is too large for a WireGuard configuration.');
      return;
    }
    setConfig(await f.text());
    if (!name.trim()) setName(f.name.replace(/\.conf$/i, ''));
  };
  return (
    <Dialog title={replacing ? 'Replace the VPN' : 'Add a VPN'} onClose={onClose}>
      <form
        className="stack"
        onSubmit={(e) => {
          e.preventDefault();
          setBusy(true);
          setError(null);
          onSave(config, name.trim() || undefined)
            .catch((err: unknown) => setError(errText(err)))
            .finally(() => setBusy(false));
        }}
      >
        <p className="muted small">Paste the WireGuard configuration from your VPN provider, or choose the .conf file (Mullvad, Proton VPN, IVPN, AirVPN and most others offer one; pick a single server and “all traffic”). Its private key stays on this machine, readable by root only; Harbor never shows it again.</p>
        <label className="small">
          WireGuard configuration
          <textarea className="code" rows={10} value={config} onChange={(e) => setConfig(e.target.value)} spellCheck={false} autoComplete="off" placeholder={'[Interface]\nPrivateKey = …\nAddress = …\nDNS = …\n\n[Peer]\nPublicKey = …\nAllowedIPs = 0.0.0.0/0\nEndpoint = …'} aria-label="WireGuard configuration" />
        </label>
        <label className="small">
          Or a file
          <input type="file" accept=".conf,text/plain" onChange={(e) => void pickFile(e.target.files?.[0])} aria-label="WireGuard configuration file" />
        </label>
        <label className="small">
          Name (optional)
          <input value={name} onChange={(e) => setName(e.target.value)} maxLength={64} placeholder="Mullvad Stockholm" aria-label="VPN name" />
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
          <button type="submit" className="btn primary" disabled={busy || !config.trim()} aria-busy={busy}>
            {busy ? 'Connecting…' : replacing ? 'Replace' : 'Add VPN'}
          </button>
        </div>
      </form>
    </Dialog>
  );
}
