import type { CatalogItemDto } from '../../../../src/contracts/api';
import { GlobeIcon } from '../icons';
import { INTERNET_CHOICES, internetHint, internetLabel, type InternetMode } from '../internet-text';
import type { Changing } from './InstallWizard';

// Decision 184: what the app may open on the internet itself.
export function InternetStep({ item, sectionId, internetDefault, internetPick, setInternetPick, changing, setChanging }: { item: CatalogItemDto; sectionId: string; internetDefault: InternetMode; internetPick: InternetMode; setInternetPick: (mode: InternetMode) => void; changing: Changing; setChanging: (changing: Changing) => void }) {
  return (
    <>
      <div className="choice">
        <span className="choice-icon">
          <GlobeIcon />
        </span>
        <div className="choice-text">
          <p className="choice-main">
            <strong>Internet: {internetLabel(internetPick)}</strong>
            {internetPick === internetDefault && internetDefault !== 'direct' ? <span className="muted small"> · what {item.name} asks for</span> : null}
          </p>
          <p className="muted small">{internetHint(internetPick)}</p>
        </div>
        <button className="btn ghost small" type="button" aria-expanded={changing.internet} aria-controls={`${sectionId}-internet`} aria-label={`${changing.internet ? 'Done: change' : 'Change'} how ${item.name} reaches the internet`} onClick={() => setChanging({ ...changing, internet: !changing.internet })}>
          {changing.internet ? 'Done' : 'Change'}
        </button>
      </div>
      {changing.internet && (
        <fieldset className="storage-choices" id={`${sectionId}-internet`}>
          <legend>Internet access</legend>
          <p className="muted small">People reach {item.name} the same way in every case; this only decides what it may open itself.</p>
          {item.requireVpn && <p className="notice small">{item.name} only goes on the internet through your VPN, so Direct is not offered.</p>}
          {INTERNET_CHOICES.filter((m) => !(item.requireVpn && m.mode === 'direct')).map((m) => (
            <label key={m.mode} className="check">
              <input type="radio" name="internet-access" checked={internetPick === m.mode} onChange={() => setInternetPick(m.mode)} /> {m.label}
              {m.mode === internetDefault && internetDefault !== 'direct' ? <span className="muted small"> (its default)</span> : null}
            </label>
          ))}
        </fieldset>
      )}
    </>
  );
}
