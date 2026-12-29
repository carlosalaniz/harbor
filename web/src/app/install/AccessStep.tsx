import type { ReactNode } from 'react';
import type { AddressOptionsDto, CatalogItemDto } from '../../../../src/contracts/api';
import { openAppText, ownLoginText } from '../access-text';
import { LockIcon, PeopleIcon } from '../icons';
import { reachText } from '../reach-text';
import type { Changing } from './InstallWizard';

interface Props {
  item: CatalogItemDto;
  sectionId: string;
  // the main address (decision 116)
  addr: AddressOptionsDto | null;
  mainChoices: { id: string; label: string; ok: boolean }[];
  mainSel: string | null;
  setMainPick: (id: string) => void;
  mainBlocked: boolean;
  // Also on Tailscale (decision 186)
  offerTailnet: boolean;
  alsoTailnet: boolean;
  tailnetPolicyOn: boolean;
  setTailnetPick: (on: boolean) => void;
  // Harbor's password in front (decision 195)
  askPassword: boolean;
  setAskPassword: (ask: boolean) => void;
  hasPassword: boolean;
  changing: Changing;
  setChanging: (changing: Changing) => void;
  onClose: () => void; // a link to Settings leaves the install page
  children: ReactNode; // the internet choice, in the same section
}

// Who can reach it: the addresses it opens at, and the password in front of it.
export function AccessStep({ item, sectionId, addr, mainChoices, mainSel, setMainPick, mainBlocked, offerTailnet, alsoTailnet, tailnetPolicyOn, setTailnetPick, askPassword, setAskPassword, hasPassword, changing, setChanging, onClose, children }: Props) {
  const onTs = Boolean(addr?.tailnet) && (mainSel === 'tailnet' || alsoTailnet);
  const reach = reachText({ home: addr !== null && addr.local.kind !== 'loopback', tailscale: onTs, internet: Boolean(mainSel?.startsWith('public:')) });
  const reachLine = [addr && addr.local.kind !== 'loopback' ? `${addr.local.kind}://${addr.local.host}` : null, onTs && addr?.tailnet ? `https://${addr.tailnet.hostname}` : null, mainSel?.startsWith('public:') ? `https://${mainSel.slice('public:'.length)}` : null].filter(Boolean).join(' · ');
  // nothing asks for a password: said before the install, not after (CAT-4)
  const openText = hasPassword ? null : openAppText(item.name, item.access);
  return (
    <section className="install-section" aria-labelledby={`${sectionId}-access`}>
      <h3 className="section-kicker" id={`${sectionId}-access`}>
        Who can reach it
      </h3>
      <div className="choice">
        <span className="choice-icon">
          <PeopleIcon />
        </span>
        <div className="choice-text">
          <p className="choice-main">
            <strong>{reach}</strong>
          </p>
          {reachLine ? <p className="muted small url">{reachLine}</p> : null}
          {addr && !addr.tailnet ? (
            <p className="muted small">
              Tailscale is not connected. <a href="#/publishing/tailscale" onClick={onClose}>Connect it</a> to reach your apps from anywhere.
            </p>
          ) : null}
        </div>
        {(mainChoices.length > 1 || offerTailnet) && (
          <button className="btn ghost small" type="button" aria-expanded={changing.access} aria-controls={`${sectionId}-main`} aria-label={`${changing.access ? 'Done: change' : 'Change'} who can reach ${item.name}`} onClick={() => setChanging({ ...changing, access: !changing.access })}>
            {changing.access ? 'Done' : 'Change'}
          </button>
        )}
      </div>
      {mainBlocked && (
        <>
          <p className="warn small" role="alert">
            {item.name} needs HTTPS: browsers block what it needs on a plain http:// address. Set up secure addresses on this machine, or connect Tailscale. Then come back and install it.
          </p>
          <p className="row wrap">
            <a className="btn small" href="#/publishing/home" onClick={onClose}>
              Set up secure addresses
            </a>
            <a className="btn small ghost" href="#/publishing/tailscale" onClick={onClose}>
              Connect Tailscale
            </a>
          </p>
        </>
      )}
      {changing.access && (
        <fieldset className="storage-choices" id={`${sectionId}-main`}>
          <legend>Opens first at</legend>
          <p className="muted small">The address {item.name} puts in links it sends. Tailscale or a domain also shares it there.</p>
          {mainChoices.map((m) => (
            <label key={m.id} className="check url" title={m.ok ? undefined : 'Needs HTTPS'}>
              <input type="radio" name="main-address" checked={mainSel === m.id} disabled={!m.ok} onChange={() => setMainPick(m.id)} /> {m.label}
              {!m.ok && <span className="muted small"> — needs HTTPS</span>}
            </label>
          ))}
        </fieldset>
      )}
      {changing.access && offerTailnet && addr?.tailnet && (
        <label className="check small">
          <input type="checkbox" checked={alsoTailnet} onChange={(e) => setTailnetPick(e.target.checked)} aria-label="Also on Tailscale" /> Also on Tailscale — your tailnet devices get their own address
          {tailnetPolicyOn && !alsoTailnet ? <span className="muted"> · kept off although every app gets one</span> : null}
        </label>
      )}
      {item.login && item.login.locked !== 'never' && (
        <div className="choice">
          <span className="choice-icon">
            <LockIcon />
          </span>
          <div className="choice-text">
            {item.login.locked === 'required' ? (
              <>
                <p className="choice-main">
                  <strong>One password for the whole app</strong>
                </p>
                <p className="muted small">This app requires it. Harbor makes one and shows it after install.</p>
              </>
            ) : (
              <label className="check">
                <input type="checkbox" checked={askPassword} onChange={(e) => setAskPassword(e.target.checked)} aria-label="Ask for a password first" /> <strong>Ask for a password first</strong>
                <span className="muted small block">{ownLoginText(item.name, item.access)} Harbor makes one password for the whole app and shows it after install.</span>
              </label>
            )}
          </div>
        </div>
      )}
      {openText && (
        <p className="warn small" role="alert">
          {openText}
        </p>
      )}
      {item.access?.keepPrivate && <p className="muted small">The makers of this package say to keep {item.name} off the internet, so Harbor gives it no public address.</p>}
      {children}
    </section>
  );
}
