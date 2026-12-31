// Who can open my apps → At home: the switches of the home network, and how each device trusts the certificate
// (decision 109). Harbor itself follows from this browser whether the certificate is trusted: it opens the https
// address and sees if the browser accepts it, so the operator knows if this device is done.
import { useCallback, useEffect, useState } from 'react';
import type { NetworkHttpsDto } from '../../../../src/contracts/api';
import { assertNever } from '../../../../src/assert-never';
import { ApiError, api } from '../../api';
import { Command } from '../Command';
import { Copy, Dialog } from '../components';
import { Technical } from '../help';
import { shortUrl } from '../reach-text';
import { GoRow, InfoRow, RowGroup, SwitchRow, type Dot } from '../rows';
import type { Console } from '../store';
import { SubPage } from '../SubPage';
import { DEVICES, deviceOf, type DeviceId } from '../trust-text';
import type { WayPage } from './WaysIn';

type Trust = 'checking' | 'trusted' | 'untrusted' | 'unreachable' | 'unknown';

function trustLabel(t: Trust): { dot: Dot; text: string } {
  switch (t) {
    case 'trusted':
      return { dot: 'ok', text: 'This browser trusts the certificate' };
    case 'untrusted':
      return { dot: 'warn', text: 'This browser does not trust the certificate yet' };
    case 'checking':
      return { dot: 'off', text: 'Checking this browser…' };
    case 'unreachable':
      return { dot: 'off', text: 'This browser could not reach it' };
    case 'unknown':
      return { dot: 'off', text: 'Harbor could not check this browser' };
    default:
      return assertNever(t, 'trust state');
  }
}

// The page itself is https, or opened on this machine (the API allows both; see decision 167).
function pageIsSecure(): boolean {
  if (typeof location === 'undefined') return false;
  return location.protocol === 'https:' || ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname);
}

// Decision 167: running apps whose network binding follows the HTTPS-only setting only after a restart. Read from
// the server's answer every time the card loads, not only right after a switch.
function rebindNote(st: NetworkHttpsDto | null): string | null {
  const names = st?.rebindToApply ?? [];
  if (!st || !names.length) return null;
  const list = names.join(', ');
  const one = names.length === 1;
  if (st.httpsOnly) return `Restart ${list} to finish the switch (open the app, then Restart). Until then ${one ? 'it still answers' : 'they still answer'} on plain http on your network.`;
  if (st.enabled) return `${list} ${one ? 'opens' : 'open'} only at ${one ? 'its' : 'their'} https address until restarted.`;
  return `${list} ${one ? 'is' : 'are'} off your network until restarted.`;
}

export function Network({ c, page }: { c: Console; page: WayPage }) {
  const [st, setSt] = useState<NetworkHttpsDto | null>(c.data.system?.network.https ?? null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [trust, setTrust] = useState<Trust>('unknown');
  const [device, setDevice] = useState<DeviceId | null>(null);
  const [confirmOff, setConfirmOff] = useState(false);
  const [confirmCa, setConfirmCa] = useState(false);
  const [restartNote, setRestartNote] = useState<string | null>(null);
  const lanOn = c.data.system?.lan.enabled ?? false;
  const lanUrl = c.data.system?.lan.url ?? null;
  const here = deviceOf(navigator.userAgent, navigator.maxTouchPoints);

  const load = useCallback(() => api.networkHttps().then(setSt, () => setSt(null)), []);
  useEffect(() => {
    void load();
  }, [load]);
  // Keep the card honest while polling: the system DTO carries the same shape.
  useEffect(() => {
    const sys = c.data.system?.network.https;
    if (sys) setSt(sys);
  }, [c.data.system]);

  // The trust probe runs when the card is on: fetch the secure console URL
  // and see if THIS browser completes the handshake. From the plain-HTTP
  // console this is allowed (https fetch from an http page); from an https
  // page it is same-origin. Either way a TypeError means "untrusted".
  useEffect(() => {
    if (!st?.enabled || !st.url) {
      setTrust('unknown');
      return;
    }
    let live = true;
    setTrust('checking');
    void api
      .probeHttpsTrust(st.url)
      .then((r) => {
        if (live) setTrust(r);
      })
      .catch(() => {
        if (live) setTrust('unknown');
      });
    return () => {
      live = false;
    };
  }, [st?.enabled, st?.url]);

  const toggle = async (on: boolean) => {
    setBusy(true);
    setMsg(null);
    try {
      const next = await api.setNetworkHttps(on);
      setSt(next);
      // Decision 116: apps that keep their own address pick up the change on Restart.
      setRestartNote(next.restartToApply?.length ? `Restart ${next.restartToApply.join(', ')} so ${next.restartToApply.length === 1 ? 'it uses' : 'they use'} the new address (open the app, then Restart).` : null);
      await c.refresh();
    } catch (e) {
      setMsg(e instanceof ApiError ? `${e.message}. ${e.nextAction}` : String(e));
    } finally {
      setBusy(false);
    }
  };

  // Decision 167: the API refuses to turn HTTPS only on from a plain-http page (it would lock this browser out).
  const setHttpsOnly = async (on: boolean) => {
    setBusy(true);
    setMsg(null);
    try {
      const next = await api.setNetworkHttps(true, on);
      setSt(next);
      await c.refresh();
    } catch (e) {
      setMsg(e instanceof ApiError ? `${e.message}. ${e.nextAction}` : String(e));
    } finally {
      setBusy(false);
    }
  };

  const replaceCa = async () => {
    setBusy(true);
    setMsg(null);
    try {
      setSt(await api.replaceLanCa());
      setDevice(here);
    } catch (e) {
      setMsg(e instanceof ApiError ? `${e.message}. ${e.nextAction}` : String(e));
    } finally {
      setBusy(false);
    }
  };

  const t = trustLabel(trust);
  const on = st?.enabled ?? false;
  const breaks = st?.breaksWhenOff ?? [];
  const one = breaks.length === 1;
  return (
    <SubPage {...page} lead="Every phone, tablet and computer in your home network.">
      <div>
        <ul className="rows">
          <InfoRow label="Open Harbor and the apps at home" sub={lanOn ? (lanUrl ? shortUrl(lanUrl) : 'Every device in your home network') : 'Other devices in your home cannot open Harbor yet'} value={lanOn ? 'On' : 'Off'} />
          <SwitchRow
            label="Secure addresses (https)"
            sub="Harbor makes the certificate itself. Nothing leaves your home."
            name="Secure addresses (https)"
            checked={on}
            disabled={busy || (!on && !lanOn)}
            onChange={(want) => (!want && breaks.length ? setConfirmOff(true) : void toggle(want))}
          />
          {on && st?.url && (
            <InfoRow
              label={
                <a href={st.url} target="_blank" rel="noopener noreferrer">
                  {st.url}
                </a>
              }
              sub={t.text}
              dot={t.dot}
            >
              <Copy text={st.url} />
              {trust === 'untrusted' && here ? (
                <button className="btn small primary" onClick={() => setDevice(here)}>
                  Trust it on this device…
                </button>
              ) : (
                trust !== 'checking' && (
                  <button className="btn small" onClick={() => st.url && void api.probeHttpsTrust(st.url).then(setTrust, () => setTrust('unknown'))}>
                    Check again
                  </button>
                )
              )}
            </InfoRow>
          )}
          {on && st && (
            <SwitchRow
              label="HTTPS only"
              sub={
                <>
                  Plain http addresses stop answering. A device without the certificate can only download it. Apps change when they restart.
                  {!st.httpsOnly && !pageIsSecure() && ` Open this page at ${st.url ?? 'its https address'} to turn it on.`}
                </>
              }
              name="HTTPS only"
              checked={st.httpsOnly}
              disabled={busy || (!st.httpsOnly && !pageIsSecure())}
              onChange={(want) => void setHttpsOnly(want)}
            />
          )}
        </ul>
        {!lanOn && !on && (
          <div className="rows-note">
            <p>Turning it on takes one command on the machine, once. Secure addresses come after that.</p>
            <Technical label="Show the command">
              <Command text="sudo /opt/harbor/bin/harbor bootstrap --yes --lan" />
            </Technical>
          </div>
        )}
        {restartNote && <p className="rows-note warn">{restartNote}</p>}
        {rebindNote(st) && <p className="rows-note warn">{rebindNote(st)}</p>}
        {!on && lanUrl && <p className="rows-note muted">Without them, Harbor opens at {lanUrl} and each app at an http address of its own.</p>}
        {msg && (
          <p className="rows-note error" role="alert">
            {msg}
          </p>
        )}
      </div>

      {on && st?.caLimited === false && (
        <ul className="rows">
          <InfoRow label="Replace the certificate" sub="An older Harbor made it, and it could vouch for any website, not only this machine. Replace it, then trust the new one on each device." warn dot="warn">
            <button className="btn small" disabled={busy} onClick={() => setConfirmCa(true)}>
              Replace…
            </button>
          </InfoRow>
        </ul>
      )}

      {on && (
        <div>
          <RowGroup title="So a device shows no warning" level={2}>
            {DEVICES.map((d) => (
              <GoRow key={d.id} label={d.label} value={d.id === here ? 'This device' : undefined} onGo={() => setDevice(d.id)} />
            ))}
          </RowGroup>
          <p className="rows-note muted">You do this once on each device.</p>
        </div>
      )}

      <Technical>
        <dl className="kv small">
          {st?.fingerprint && (
            <>
              <dt>Certificate</dt>
              <dd>
                <code className="secret">{st.fingerprint}</code> <Copy text={st.fingerprint} />
                {st.expiresAt && <span className="muted"> · valid until {new Date(st.expiresAt).toLocaleDateString()}</span>}
              </dd>
            </>
          )}
          {on && st && st.hosts.length > 0 && (
            <>
              <dt>Names it covers</dt>
              <dd>{st.hosts.join(', ')}</dd>
            </>
          )}
          <dt>Firewall</dt>
          <dd>If this machine runs ufw, Harbor opens its own ports for your home network. Another firewall must let your home network in: port 80 for Harbor and 18080 to 18999 for apps; with secure addresses also 443 and 38080 to 38999.</dd>
        </dl>
      </Technical>

      {confirmOff && (
        <Dialog title="Turn off secure addresses?" onClose={() => setConfirmOff(false)}>
          <p>
            {breaks.join(', ')} {one ? 'needs' : 'need'} https and {one ? 'has' : 'have'} no other secure address, so {one ? 'it' : 'they'} will stop working on your network. An address on Tailscale or the internet keeps {one ? 'it' : 'them'} working.
          </p>
          <div className="row end">
            <button className="btn" onClick={() => setConfirmOff(false)}>
              Cancel
            </button>
            <button
              className="btn danger"
              onClick={() => {
                setConfirmOff(false);
                void toggle(false);
              }}
            >
              Turn off anyway
            </button>
          </div>
        </Dialog>
      )}
      {confirmCa && (
        <Dialog title="Replace the certificate?" onClose={() => setConfirmCa(false)}>
          <p>Harbor makes a new certificate that only covers this machine and your home network. Every device that trusts the old one shows a warning until you trust the new one there.</p>
          <div className="row end">
            <button className="btn" onClick={() => setConfirmCa(false)}>
              Cancel
            </button>
            <button
              className="btn primary"
              onClick={() => {
                setConfirmCa(false);
                void replaceCa();
              }}
            >
              Replace certificate
            </button>
          </div>
        </Dialog>
      )}
      {device && st && <TrustDevice id={device} state={st} onClose={() => setDevice(null)} />}
    </SubPage>
  );
}

// One kind of device: the certificate (served openly over plain http) and the steps. An iPhone needs two stages on
// purpose: install the profile, then turn on full trust. Firefox ignores the list of the system everywhere.
function TrustDevice({ id, state, onClose }: { id: DeviceId; state: NetworkHttpsDto; onClose: () => void }) {
  const d = DEVICES.find((x) => x.id === id)!;
  return (
    <Dialog title={d.label} onClose={onClose}>
      <p className="muted">After these steps the device opens Harbor and every app with no warning.</p>
      <p>
        <a className="btn primary" href="/v1/network/https/ca.crt" download="harbor-local-ca.crt">
          Download certificate
        </a>
      </p>
      <ol className="trust-steps">
        {d.steps(state.url ?? 'its https address').map((s) => (
          <li key={s}>{s}</li>
        ))}
      </ol>
      <p className="muted small">Firefox keeps its own list on every device: Settings → Privacy &amp; Security → Certificates → View Certificates → Authorities → Import. Tick “Trust this CA to identify websites”, then start Firefox again.</p>
      {state.fingerprint && (
        <Technical label="Check that it is the right certificate">
          <p className="small">
            Compare this fingerprint with the one the device shows before you trust it: <code className="secret">{state.fingerprint}</code> <Copy text={state.fingerprint} />
          </p>
        </Technical>
      )}
    </Dialog>
  );
}
