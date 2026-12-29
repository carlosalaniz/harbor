import { useState } from 'react';
import type { ExposureDto, InstanceSummary, TailnetAllDto } from '../../../../src/contracts/api';
import { homeUrlOf, onTailscale } from '../app-rows';
import { Copy, Dialog } from '../components';
import { RevealLoginDialog } from '../dialogs';
import { addressProblem, asksFor, shortUrl } from '../reach-text';
import { GoRow, InfoRow, RowGroup, SwitchRow } from '../rows';
import type { Action } from '../store';

export const pageOf = (id: string, primary: boolean) => (primary ? 'Main page' : `${id.charAt(0).toUpperCase()}${id.slice(1).replace(/-/g, ' ')} page`);

function Address({ url }: { url: string }) {
  return (
    <a href={url} target="_blank" rel="noopener noreferrer" title={url}>
      {shortUrl(url)}
    </a>
  );
}

// "Who can open it": the ways in, one group each, in the order from near to far, then what stands in front of the app.
export function OpenPage({ inst, name, exposures, tailnet, busy, onBack, onClose, onAction, onPublish, onTailnet }: { inst: InstanceSummary; name: string; exposures: ExposureDto[]; tailnet: TailnetAllDto | null; busy: boolean; onBack: () => void; onClose: () => void; onAction: (a: Action) => void; onPublish: (mode: 'domain' | 'proxy' | 'manage') => void; onTailnet: (on: boolean) => void }) {
  const [reveal, setReveal] = useState(false);
  const login = inst.login;
  const several = inst.endpoints.length > 1;
  const canOpen = inst.installState === 'installed' && inst.runtime === 'running' && !inst.needsDrive && inst.home?.state !== 'locked';
  const onTs = exposures.filter((e) => e.via === 'tailnet');
  const outside = exposures.filter((e) => e.via !== 'tailnet');
  const space = tailnet?.apps.find((a) => a.instanceId === inst.id)?.space ?? null;
  const tsReady = onTs.length > 0 || (tailnet !== null && !tailnet.reason);
  const primary = inst.endpoints.find((e) => e.id === inst.primaryEndpoint) ?? inst.endpoints[0];
  const mainUrl = primary?.urls[primary.primary];
  const asks = asksFor(inst);
  const marks = (e: ExposureDto) => {
    const p = addressProblem(e);
    if (p) return { warn: true, sub: `${p.what}. ${p.todo}` };
    if (e.state !== 'active') return { sub: e.state === 'pending' ? 'Being set up' : 'Being removed' };
    const guard = login?.on ? 'asks for the password' : e.protection === 'basic' ? 'asks for a login' : asks.asks ? 'asks for its own login' : 'anybody who knows it';
    return { sub: [several ? pageOf(e.endpointId, e.endpointId === inst.primaryEndpoint) : null, e.via === 'proxy' ? 'Your own proxy' : null, e.isPrimary ? 'Main address' : null, guard].filter(Boolean).join(' · ') };
  };
  return (
    <Dialog title={`Who can open ${name}`} onClose={onBack}>
      {inst.endpoints.length > 0 && (
        <>
          <RowGroup title="At home">
            {inst.endpoints.map((ep) => {
              const home = homeUrlOf(ep, location);
              const url = home ?? ep.urls.loopback;
              const who = home ? `Every device in your home${home.startsWith('https:') ? ', with https' : ''}` : 'Only this machine';
              return (
                url && (
                  <InfoRow key={ep.id} label={<Address url={url} />} sub={several ? `${pageOf(ep.id, ep.id === inst.primaryEndpoint)} · ${who}` : who}>
                    <Copy text={url} />
                  </InfoRow>
                )
              );
            })}
          </RowGroup>

          <RowGroup title="Tailscale">
            {!tsReady ? (
              <InfoRow label="Not connected" sub="Open your apps from anywhere, only on your own devices.">
                <a className="btn small" href="#/publishing/tailscale" onClick={onClose}>
                  Connect…
                </a>
              </InfoRow>
            ) : space ? (
              <InfoRow label={space.tailnet === 'on' ? 'Your own devices, from anywhere' : 'Not on Tailscale'} sub={`The space ${space.name} decides this for all its apps.`} />
            ) : (
              <SwitchRow label="Your own devices, from anywhere" sub={onTs.length ? 'On' : onTailscale(inst.id, onTs, tailnet) ? 'Harbor is making its address' : 'Off'} name={`${inst.name} on Tailscale`} checked={onTailscale(inst.id, onTs, tailnet)} disabled={busy || tailnet === null} onChange={onTailnet} />
            )}
            {onTs.map((e) => (
              <InfoRow key={e.id} label={<Address url={e.url} />} {...marks(e)}>
                <Copy text={e.url} />
              </InfoRow>
            ))}
          </RowGroup>

          <RowGroup title="Internet">
            {outside.map((e) => (
              <InfoRow key={e.id} label={<Address url={e.url} />} {...marks(e)}>
                <Copy text={e.url} />
                <button className="btn small" onClick={() => onPublish('manage')} aria-label={`Change ${shortUrl(e.url)}`}>
                  Change
                </button>
              </InfoRow>
            ))}
            <GoRow label={outside.length ? 'Add an address…' : 'Give it an address…'} sub={canOpen ? 'A domain of yours' : 'Start the app first'} disabled={!canOpen} onGo={() => onPublish('domain')} />
            <GoRow label="Use your own proxy…" sub={canOpen ? 'nginx, Traefik or Caddy that you run yourself' : 'Start the app first'} disabled={!canOpen} onGo={() => onPublish('proxy')} />
          </RowGroup>

          {exposures.length > 0 && mainUrl && (
            <RowGroup title="Main address">
              <GoRow label={shortUrl(mainUrl)} sub="The links the app itself makes use this one. Click to choose another" onGo={() => onPublish('manage')} />
            </RowGroup>
          )}
        </>
      )}

      {login && (
        <RowGroup title="In front of the app">
          {login.locked === 'never' ? (
            <InfoRow label="No password from Harbor" sub="Not possible for this app: its own apps and sync clients need to reach it directly." />
          ) : (
            <SwitchRow
              label="Ask for a Harbor password first"
              sub={
                login.on
                  ? `${login.locked === 'required' ? 'This app always uses it. ' : ''}Asked at every address. It is a password for this app only.${login.open.length ? ` ${login.open.join(', ')} stays open for its own clients.` : ''}`
                  : login.ownLogin
                    ? `${name} has its own login, so you do not need it.`
                    : 'Anyone who reaches the app can open it.'
              }
              name={`Ask for a password at ${name}`}
              checked={login.on}
              disabled={busy || login.locked !== null}
              onChange={(on) => onAction({ kind: 'configure', instance: inst, login: on ? { on: true, ...(login.hasPassword ? {} : { password: true as const }) } : { on: false } })}
            />
          )}
          {login.hasPassword && (
            <InfoRow label="The password">
              <button className="btn small" onClick={() => setReveal(true)} aria-label={`Show the password of ${name}`}>
                Show…
              </button>
              <button className="btn small" disabled={busy} onClick={() => onAction({ kind: 'configure', instance: inst, login: { password: true } })} aria-label={`Change the password of ${name}`}>
                Change…
              </button>
            </InfoRow>
          )}
        </RowGroup>
      )}

      {(inst.announce ?? []).length > 0 && (
        <RowGroup title="Found by devices at home">
          {inst.announce!.map((a) => {
            const on = a.state === 'announced' || a.state === 'starting';
            const why = on ? `Devices nearby find it without an address${login?.on && login.endpoints.includes(a.endpointId) ? ' (they need its password)' : ''}` : (a.reason ?? '');
            return <InfoRow key={a.endpointId} label={a.state === 'announced' ? `Announced as ${a.name}` : a.state === 'starting' ? 'Announcing…' : 'Not announced'} sub={[why, a.type].filter(Boolean).join(' · ')} />;
          })}
        </RowGroup>
      )}

      {inst.ports.length > 0 && (
        <RowGroup title="Open ports">
          {inst.ports.map((x) => (
            <InfoRow key={x.id} label={`${x.protocol.toUpperCase()} ${x.hostPort}`} sub={`${x.purpose} · open on every network of this machine; to reach it from outside, forward ${x.protocol.toUpperCase()} ${x.hostPort} on your router to this machine`} />
          ))}
        </RowGroup>
      )}
      {reveal && <RevealLoginDialog inst={inst} title={name} onClose={() => setReveal(false)} />}
    </Dialog>
  );
}
