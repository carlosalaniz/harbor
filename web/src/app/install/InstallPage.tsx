import type { CatalogItemDto } from '../../../../src/contracts/api';
import { AppIcon, Dialog } from '../components';
import type { copiesOf } from '../copies';
import { GoRow, InfoRow, RowGroup, SwitchRow } from '../rows';
import { SecretFields, askedSecrets } from '../secret-fields';
import { permissionFact } from './app-facts';
import { FolderRow, type Claim } from './pages';

// Installing an app: every row is right as it is, except what only a person can answer, which stands on top and asks.
export function InstallPage({ item, copy, asks, folders, setPicking, secrets, setSecrets, missingLinks, addressMissing, place, encrypted, reach, password, internet, files, more, next, needs, onOpen, onClose, onBack, onInstall }: {
  item: CatalogItemDto;
  copy: { copies: ReturnType<typeof copiesOf>; name: string; setName: (name: string) => void; error: string | null } | null; // a second copy
  asks: { folders: Claim[] };
  folders: Record<string, string>;
  setPicking: (claimId: string) => void;
  secrets: Record<string, string>;
  setSecrets: (v: Record<string, string>) => void;
  missingLinks: CatalogItemDto['links'];
  addressMissing: boolean; // it needs https and there is none
  place: { value: string; warn: boolean };
  encrypted: string;
  reach: string;
  password: { state: 'none' | 'required' | 'choice'; on: boolean; set: (on: boolean) => void; sub: string; open: string | null };
  internet: { label: string; asked: boolean }; // asked: the package wants it, and nobody chose another way
  files: string | null; // null: the app is not about files of your own
  more: string; // what waits behind More options
  next: string;
  needs: string[]; // why Install is off
  onOpen: (page: 'place' | 'reach' | 'internet' | 'files' | 'more') => void;
  onClose: () => void; // a link to another page of Harbor leaves the window
  onBack: () => void;
  onInstall: () => void;
}) {
  const permission = permissionFact(item);
  const required = askedSecrets(item, false);
  const asking = asks.folders.length > 0 || missingLinks.length > 0 || permission !== null;
  return (
    <Dialog title={`Install ${item.name}`} icon={<AppIcon packageId={item.id} icon={item.presentation.icon} name={item.name} size={52} />} lead={asking || required.length || copy ? 'Answer what it asks. The rest is good as it is.' : 'Good as it is. Change only what you want.'} onClose={onBack}>
      {copy && (
        <div className="copy-notice" role="note" aria-label="Another copy">
          <p>
            <strong>{copy.copies.active.length === 1 ? `You already have ${item.name}.` : `You already have ${copy.copies.active.length} copies of ${item.name}.`}</strong>{' '}
            {copy.copies.active.length === 1 ? 'This installs a separate copy with its own data, address and login. The first one is not touched.' : 'This installs another separate copy with its own data, address and login. The others are not touched.'}
          </p>
          <label className="small">
            Name for this copy
            <input value={copy.name} onChange={(e) => copy.setName(e.target.value)} required aria-invalid={copy.error !== null} autoComplete="off" spellCheck={false} />
          </label>
          {copy.error && copy.name.trim() !== '' ? (
            <p className="error small" role="alert">
              {copy.error}
            </p>
          ) : (
            <p className="muted small">It shows under the icon on Home, so you can tell the copies apart.</p>
          )}
        </div>
      )}
      {addressMissing && (
        <div className="store-ask">
          <p className="warn" role="alert">
            {item.name} needs HTTPS: browsers block what it needs on a plain http:// address. Set up secure addresses on this machine, or connect Tailscale. Then come back and install it.
          </p>
          <p className="row wrap">
            <a className="btn small" href="#/publishing/home" onClick={onClose}>
              Set up secure addresses
            </a>
            <a className="btn small" href="#/publishing/tailscale" onClick={onClose}>
              Connect Tailscale
            </a>
          </p>
        </div>
      )}
      {asking && (
        <RowGroup title="It needs this from you">
          {asks.folders.map((c) => (
            <FolderRow key={c.id} c={c} folders={folders} setPicking={setPicking} />
          ))}
          {missingLinks.map((l) => (
            <InfoRow key={l.id} label={l.purpose} warn sub={`Install ${l.packages ? l.packages.join(' or ') : 'the app it talks to'} first`} />
          ))}
          {permission && <InfoRow label={permission.label} sub={permission.sub} {...(permission.warn ? { warn: true } : {})} />}
        </RowGroup>
      )}
      <SecretFields asked={required} values={secrets} onChange={setSecrets} />
      <ul className="rows">
        <GoRow id="place" label="Where it lives" sub={encrypted} value={place.value} warn={place.warn} onGo={() => onOpen('place')} />
        <GoRow id="reach" label="Who can open it" value={addressMissing ? 'Needs a secure address' : reach} warn={addressMissing} onGo={() => onOpen('reach')} />
        {password.state === 'choice' && <SwitchRow label="Ask for a Harbor password first" sub={password.sub} name="Ask for a Harbor password first" checked={password.on} onChange={password.set} />}
        {password.state === 'required' && <InfoRow label="Harbor asks for a password first" sub="This app requires it. Harbor makes one and shows it after the install." value="Always" />}
        <GoRow id="internet" label="Way out to the internet" sub={internet.asked ? `This is what ${item.name} asks for` : undefined} value={internet.label} onGo={() => onOpen('internet')} />
        {files !== null && <GoRow id="files" label="Where are your files?" value={files} onGo={() => onOpen('files')} />}
      </ul>
      {password.open && (
        <p className="warn store-warn" role="alert">
          {password.open}
        </p>
      )}
      <ul className="rows">
        <GoRow id="more" label="More options" sub={more} onGo={() => onOpen('more')} />
      </ul>
      <p className="muted small store-next">{next}</p>
      {needs.length > 0 && (
        <ul className="store-needs" role="status" aria-label="Before you can install it">
          {needs.map((n) => (
            <li key={n}>{n}</li>
          ))}
        </ul>
      )}
      <div className="store-end">
        <button type="button" className="btn" onClick={onBack}>
          Cancel
        </button>
        <button type="button" className="btn primary" disabled={needs.length > 0} onClick={onInstall} aria-label={`Install ${item.name} now`}>
          Install
        </button>
      </div>
    </Dialog>
  );
}
