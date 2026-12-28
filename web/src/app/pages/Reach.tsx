import { useEffect, useState } from 'react';
import type { AccessGuardDto, InstanceSummary } from '../../../../src/contracts/api';
import { api } from '../../api';
import { InstanceIcon, Pill, appLabel, endpointUrlHere } from '../components';
import { appReach, closedText, loginText, reachText, reachWidth } from '../reach-text';
import type { Console } from '../store';
import { toolStatus } from '../tool-text';

const short = (url: string) => url.replace(/^https?:\/\//, '').replace(/\/$/, '');

// Settings → Who can reach my apps (#62): every app and every way in, read from what the console already has. It
// changes nothing itself; each line leads to the page that does.
export function Reach({ c, onOpenApp }: { c: Console; onOpenApp: (i: InstanceSummary) => void }) {
  const { system, uiExposure, exposures, tools } = c.data;
  const [guard, setGuard] = useState<AccessGuardDto | null>(null);
  useEffect(() => {
    api.accessGuard().then(setGuard, () => setGuard(null));
  }, []);
  if (!system) return <p className="muted">Loading…</p>;
  const lan = system.lan.enabled;
  const ts = tools.find((t) => t.id === 'tailscale');
  const tsStatus = ts ? toolStatus(ts) : null;
  const apps = c.data.instances
    .filter((i) => i.installState !== 'retained')
    .map((inst) => {
      const mine = exposures.filter((e) => e.instanceId === inst.id);
      return { inst, reach: appReach(inst, mine, lan), mine };
    })
    .sort((a, b) => reachWidth(b.reach) - reachWidth(a.reach));
  const onInternet = apps.filter((a) => a.reach.internet).length;
  const onTailscale = apps.filter((a) => a.reach.tailscale).length;
  const count = (n: number) => (n === 0 ? 'No app' : n === 1 ? '1 app' : `${n} apps`);
  const listOn = guard?.enabled && guard.state === 'on';
  const allowed = guard?.entries.filter((e) => !e.expired).length ?? 0;

  return (
    <>
      <section className="card" aria-labelledby="ways-h">
        <h2 id="ways-h">Ways in</h2>
        <dl className="kv ways">
          <dt>Your home network</dt>
          <dd>
            <Pill tone={lan ? 'ok' : 'muted'}>{lan ? 'Open' : 'Closed'}</Pill> <span>{lan ? 'Any device on your network can reach your apps.' : 'Your apps answer only on this machine and at the addresses below.'}</span>{' '}
            <a href="#/settings/network">Network</a>
          </dd>
          <dt>Tailscale</dt>
          <dd>
            <Pill tone={tsStatus?.tone ?? 'muted'}>{tsStatus?.label ?? 'Not checked yet'}</Pill> <span>{ts?.installationState === 'installed' ? `${count(onTailscale)}, for devices in your Tailscale network.` : (tsStatus?.text ?? '')}</span>{' '}
            <a href="#/settings/remote">Remote access</a>
          </dd>
          <dt>The internet</dt>
          <dd>
            <Pill tone={onInternet ? 'info' : 'muted'}>{onInternet ? count(onInternet) : 'Closed'}</Pill>{' '}
            <span>{onInternet ? (listOn ? `Only the ${allowed} ${allowed === 1 ? 'address' : 'addresses'} you allowed.` : 'Anyone who knows the address.') : 'No app has an address on the internet.'}</span> <a href="#/publishing">Publishing</a>
            {onInternet > 0 && (
              <>
                {' · '}
                <a href="#/settings/guard">Allowed addresses</a>
              </>
            )}
          </dd>
        </dl>
      </section>
      <section className="card" aria-labelledby="reach-h">
        <h2 id="reach-h">Harbor and your apps</h2>
        <ul className="plain reach-list">
          <li className="reach-row">
            <span className="reach-app">
              <strong>Harbor</strong> <span className="muted small">this console</span>
            </span>
            <span className="reach-what">
              <span className="reach-who">{reachText({ home: lan, tailscale: Boolean(uiExposure), internet: false })}</span>
              <span className="small">Always asks for your Harbor password. Harbor never puts itself on the internet.</span>
            </span>
            <a className="btn small" href="#/settings/account">
              Account
            </a>
          </li>
          {apps.map(({ inst, reach, mine }) => (
            <AppRow key={inst.id} inst={inst} all={c.data.instances} onOpen={() => onOpenApp(inst)} who={reachText(reach)} login={loginText(inst.login, reach)} urls={addressesOf(inst, mine.map((e) => e.url))} />
          ))}
        </ul>
        {apps.length === 0 && <p className="muted">No apps yet.</p>}
      </section>
    </>
  );
}

function addressesOf(inst: InstanceSummary, published: string[]): string[] {
  const main = inst.endpoints.find((e) => e.id === inst.primaryEndpoint) ?? inst.endpoints[0];
  return [...new Set([...(main ? [endpointUrlHere(main)] : []), ...inst.endpoints.flatMap((e) => [e.urls.tailnet, e.urls.public, e.urls.proxy]).filter((u): u is string => Boolean(u)), ...published])];
}

function AppRow({ inst, all, onOpen, who, login, urls }: { inst: InstanceSummary; all: InstanceSummary[]; onOpen: () => void; who: string; login: { text: string; ask: boolean }; urls: string[] }) {
  const closed = closedText(inst);
  const name = appLabel(inst, all);
  return (
    <li className="reach-row">
      <span className="reach-app">
        <InstanceIcon inst={inst} size={28} /> <strong>{name}</strong>
      </span>
      <span className="reach-what">
        <span className="reach-who">{who}</span>
        {closed && <span className="small muted">{closed}</span>}
        <span className={`small ${login.ask ? 'warn' : ''}`}>{login.text}</span>
        {inst.ports.length > 0 && <span className="small">Port {inst.ports.map((p) => p.hostPort).join(', ')} is open on every network of this machine.</span>}
        <span className="small reach-urls">
          {urls.map((u) => (
            <a key={u} href={u} target="_blank" rel="noopener noreferrer">
              {short(u)}
            </a>
          ))}
        </span>
      </span>
      <button className="btn small" onClick={onOpen} aria-label={`Change ${name}: open its page`}>
        Change
      </button>
    </li>
  );
}
