import type { Dispatch, SetStateAction } from 'react';
import type { AddressOptionsDto, CatalogItemDto, HostStorageDto, InstallCandidateDto, InstanceSummary } from '../../../../src/contracts/api';
import { letHarborWrite } from '../../../../src/storage/let-harbor-write';
import { testedText } from '../access-text';
import { linkCandidates } from '../app-links';
import { Dialog, appLabel } from '../components';
import { INTERNET_CHOICES, type InternetMode } from '../internet-text';
import { PackageNotes } from '../ReadmeView';
import { ChoiceRows, InfoRow, RowGroup, SwitchRow } from '../rows';
import { SecretFields, askedSecrets } from '../secret-fields';
import { typeLabel } from '../store-filter';
import { needsFormatForApps, type ChosenLocation } from './location';
import { fmtDeviceSize, fmtGB, freeBytes } from './sizes';

// The pages behind the rows of the install page. A choice counts at once; the way back is the only button they need.
interface PageProps {
  item: CatalogItemDto;
  onBack: () => void;
}
export type Claim = CatalogItemDto['claims'][number];
type Device = HostStorageDto['devices'][number];

const lower = (s: string) => s.charAt(0).toLowerCase() + s.slice(1);

export const deviceOf = (cd: InstallCandidateDto, devices: Device[]) => devices.find((d) => d.mountpoint && (cd.dir === `${d.mountpoint}/harbor-apps` || cd.dir.startsWith(`${d.mountpoint}/`))) ?? null;
export const driveName = (cd: InstallCandidateDto, devices: Device[]) => deviceOf(cd, devices)?.label ?? cd.label.replace(/ \(.*\)$/, '').replace(/^Drive "(.*)"$/, '$1');
const free = (cd: InstallCandidateDto | null) => {
  const n = cd ? freeBytes(cd) : null;
  return n !== null ? `${fmtGB(n)} free` : '';
};

// Where it lives: this machine or a drive, and what is encrypted.
export function PlacePage({ item, onBack, place, setPlace, driveDir, setDriveDir, location, candidates, dataCandidate, devices, busyDevice, deviceError, mount, setFormatTarget, encrypted, customPass }: PageProps & {
  place: 'local' | 'external';
  setPlace: (place: 'local' | 'external') => void;
  driveDir: string | null;
  setDriveDir: (dir: string) => void;
  location: ChosenLocation;
  candidates: InstallCandidateDto[] | null;
  dataCandidate: InstallCandidateDto | null;
  devices: Device[];
  busyDevice: string | null;
  deviceError: string | null;
  mount: (name: string) => void;
  setFormatTarget: (d: Device) => void;
  encrypted: string; // the same line as on the install page
  customPass: boolean;
}) {
  const { driveCandidate, formattedDrive, locationDrive, unmountedDrive, locationNeedsFormat, locationNeedsMount } = location;
  const drives = (candidates ?? []).filter((cd) => !cd.label.startsWith('Harbor data folder'));
  const ready = drives.filter((cd) => cd.eligible);
  // a plugged-in drive that is not mounted has no candidate yet (candidates come from mounts)
  const unmounted = devices.filter((d) => !d.mounted || !d.mountpoint);
  const alone = candidates !== null && drives.length === 0 && !formattedDrive;
  const choices = [
    { id: 'local', label: 'This machine', sub: [free(dataCandidate), alone ? 'The only place right now' : ''].filter(Boolean).join('. ') },
    ...ready.map((cd) => ({ id: cd.dir, label: driveName(cd, devices), sub: free(cd) })),
    ...(formattedDrive && !driveCandidate ? [{ id: 'formatted', label: formattedDrive.label ?? formattedDrive.name, sub: fmtDeviceSize(formattedDrive.size) }] : []),
  ];
  const doing = (d: Device, verb: 'Format' | 'Mount', run: () => void) => {
    const name = d.label ?? d.name;
    const busy = busyDevice === d.name;
    const doingIt = verb === 'Format' ? 'Formatting…' : 'Mounting…';
    return (
      <button type="button" className={`btn small ${verb === 'Format' ? 'danger' : ''}`} disabled={busyDevice !== null} aria-busy={busy} onClick={run} aria-label={busy ? `${doingIt} ${name}` : verb === 'Format' ? `Format… ${name} as ext4` : `Mount ${name}`}>
        {busy ? (
          <>
            <span className="spin" aria-hidden="true" /> {doingIt}
          </>
        ) : verb === 'Format' ? (
          'Format…'
        ) : (
          'Mount'
        )}
      </button>
    );
  };
  const format = (d: Device) => doing(d, 'Format', () => setFormatTarget(d));
  const chosen = locationDrive ?? unmountedDrive;
  return (
    <Dialog title="Where it lives" lead={item.presentation.sizeHint ? `Space it needs: ${lower(item.presentation.sizeHint)}` : undefined} onClose={onBack}>
      <ChoiceRows
        legend={`Where to keep ${item.name}`}
        name="install-place"
        value={place === 'local' ? 'local' : formattedDrive && !driveCandidate ? 'formatted' : driveDir}
        choices={choices}
        onChange={(id) => {
          setPlace(id === 'local' ? 'local' : 'external');
          if (id !== 'local' && id !== 'formatted') setDriveDir(id);
        }}
      />
      {candidates === null && <p className="muted small">Looking at your disks…</p>}
      {alone && unmounted.length === 0 && <p className="muted small">No other drive found. Plug one in to see it here.</p>}
      {place === 'external' && locationNeedsFormat && (
        <p className="warn small" role="alert">
          The drive you chose{chosen?.fsType ? ` is ${chosen.fsType}` : ''}: apps need ext4 (or btrfs, xfs, zfs, apfs). Formatting erases everything on it.{chosen ? '' : ' Format it as ext4 in Settings → Disks to use it.'}
        </p>
      )}
      {place === 'external' && !locationNeedsFormat && locationNeedsMount && chosen && (
        <p className="warn small" role="alert">
          {chosen.label ?? chosen.name} is plugged in but not mounted. Mount it, or choose another place.
        </p>
      )}
      {deviceError && (
        <p className="error small" role="alert">
          {deviceError}
        </p>
      )}
      {(drives.length > ready.length || unmounted.length > 0) && (
        <RowGroup title="Not ready for apps">
          {drives
            .filter((cd) => !cd.eligible)
            .map((cd) => {
              const drive = deviceOf(cd, devices);
              // a good drive that belongs to somebody else: never offer to erase it
              const erase = needsFormatForApps(cd.fsType);
              return (
                <InfoRow
                  key={cd.dir}
                  label={driveName(cd, devices)}
                  sub={
                    <>
                      {[free(cd), cd.reason].filter(Boolean).join(' · ')}
                      {!erase ? (
                        <>
                          . To allow it, run this on the machine: <code>{letHarborWrite(cd.dir)}</code>
                        </>
                      ) : drive ? null : (
                        '. Format it as ext4 in Settings → Disks to use it.'
                      )}
                    </>
                  }
                >
                  {erase && drive ? format(drive) : null}
                </InfoRow>
              );
            })}
          {unmounted.map((d) => {
            // a drive on the wrong filesystem can never hold an app, mounted or not: offer Format, not Mount
            const wrong = needsFormatForApps(d.fsType);
            return (
              <InfoRow key={d.device} label={d.label ?? d.name} sub={`${fmtDeviceSize(d.size)} · ${wrong ? `uses ${d.fsType}, which cannot hold apps. Format it as ext4 to use it.` : 'plugged in, but not mounted.'}`}>
                {wrong ? format(d) : doing(d, 'Mount', () => mount(d.name))}
              </InfoRow>
            );
          })}
        </RowGroup>
      )}
      <RowGroup title="Its data">
        <InfoRow label={encrypted} sub={`After this machine restarts, ${item.name} stays locked until you ${customPass ? 'type its passphrase' : 'log in to Harbor'}.`} />
        {place === 'external' && <InfoRow label="Keep the drive connected" sub={`Unplug the drive and ${item.name} pauses until it is back.`} />}
      </RowGroup>
      <details className="window-details">
        <summary>How the encryption works</summary>
        <p className="muted small">
          Harbor keeps the app's database and files encrypted on the disk: a stolen drive cannot be read without the key. While the app is unlocked, an administrator of this machine can read them. Not encrypted: the passwords Harbor makes for the app, its settings file and its logs, which stay on this machine's own disk. Your Harbor recovery key opens the app on another machine
          {customPass ? ', and so does your passphrase' : ''}.
        </p>
      </details>
    </Dialog>
  );
}

// Who can open it, right after the install (decisions 116, 186).
export function ReachPage({ item, onBack, onClose, addr, mainChoices, mainSel, setMainPick, reach, urls, offerTailnet, alsoTailnet, tailnetPolicyOn, setTailnetPick }: PageProps & {
  onClose: () => void; // a link to another page of Harbor leaves the window
  addr: AddressOptionsDto | null;
  mainChoices: { id: string; label: string; sub: string; ok: boolean }[];
  mainSel: string | null;
  setMainPick: (id: string) => void;
  reach: string;
  urls: string;
  offerTailnet: boolean;
  alsoTailnet: boolean;
  tailnetPolicyOn: boolean;
  setTailnetPick: (on: boolean) => void;
}) {
  return (
    <Dialog title="Who can open it" onClose={onBack}>
      <ul className="rows">
        <InfoRow label={reach} sub={urls || undefined} />
        {offerTailnet && addr?.tailnet && <SwitchRow label="Also on Tailscale" sub={`Your own devices, from anywhere${tailnetPolicyOn && !alsoTailnet ? '. Kept off, although every other app gets an address' : ''}`} name="Also on Tailscale" checked={alsoTailnet} onChange={setTailnetPick} />}
        {addr && !addr.tailnet && (
          <InfoRow label="Tailscale is not connected" sub="With it, your own devices open your apps from anywhere.">
            <a className="btn small" href="#/publishing/tailscale" onClick={onClose}>
              Connect…
            </a>
          </InfoRow>
        )}
      </ul>
      {mainChoices.length > 0 && (
        <>
          <h3 className="rows-title">Main address</h3>
          <ChoiceRows legend="Main address" name="main-address" value={mainSel} choices={mainChoices.map((m) => ({ id: m.id, label: m.label, sub: `${m.sub}${m.ok ? '' : ' · needs https'}`, disabled: !m.ok }))} onChange={setMainPick} />
          <p className="muted small">{item.name} puts this address in the links it sends. Tailscale or a domain also opens it there.</p>
        </>
      )}
      <p className="muted small">{item.access?.keepPrivate ? `The makers of this package say to keep ${item.name} off the internet, so Harbor gives it no public address.` : 'You can add an address on the internet after the install, in the settings of the app.'}</p>
    </Dialog>
  );
}

// Decision 184: what the app may open on the internet itself.
export function WayOutPage({ item, onBack, value, byDefault, onPick }: PageProps & { value: InternetMode; byDefault: InternetMode; onPick: (m: InternetMode) => void }) {
  return (
    <Dialog title="Way out to the internet" lead={`What ${item.name} may open itself. People open it the same way in every case.`} onClose={onBack}>
      {item.requireVpn && <p className="notice small">{item.name} only goes on the internet through your VPN, so Direct is not offered.</p>}
      <ChoiceRows
        legend="Way out to the internet"
        name="internet-access"
        value={value}
        choices={INTERNET_CHOICES.filter((m) => !(item.requireVpn && m.mode === 'direct')).map((m) => ({ id: m.mode, label: m.label, sub: `${m.hint}${m.mode === byDefault && byDefault !== 'direct' ? ` This is what ${item.name} asks for.` : ''}` }))}
        onChange={onPick}
      />
    </Dialog>
  );
}

// A folder of the operator's own instead of a place inside the app: not encrypted, and Harbor never touches it.
export function FolderRow({ c, folders, setPicking }: { c: Claim; folders: Record<string, string>; setPicking: (claimId: string) => void }) {
  const path = folders[c.id];
  return (
    <InfoRow label={c.purpose} sub={path ? <code className="path">{path}</code> : `${c.external!.hint}${c.external!.readOnly ? ' The app can only read it.' : ''}`}>
      <button className="btn small" type="button" onClick={() => setPicking(c.id)} aria-label={`${path ? 'Change' : 'Choose'} folder… for ${c.purpose}`}>
        {path ? 'Change' : 'Choose'} folder…
      </button>
    </InfoRow>
  );
}
export interface OwnFoldersProps {
  claims: Claim[];
  folders: Record<string, string>;
  setFolders: Dispatch<SetStateAction<Record<string, string>>>;
  setPicking: (claimId: string) => void;
}
export function OwnFolders({ claims, folders, setFolders, setPicking }: OwnFoldersProps) {
  return claims.map((c) => {
    const label = `Keep ${lower(c.purpose)} in a folder of my own`;
    return (
      <ul key={c.id} className="rows own-folder">
        <SwitchRow
          label={label}
          sub={`Not encrypted${c.external!.readOnly ? ' · the app can only read it' : ''}`}
          name={`${label} (not encrypted)`}
          checked={c.id in folders}
          onChange={(on) => setFolders((f) => (on ? { ...f, [c.id]: f[c.id] ?? '' } : Object.fromEntries(Object.entries(f).filter(([id]) => id !== c.id))))}
        />
        {c.id in folders && <FolderRow c={c} folders={folders} setPicking={setPicking} />}
      </ul>
    );
  });
}
export function FilesPage({ item, onBack, own }: PageProps & { own: OwnFoldersProps }) {
  return (
    <Dialog title="Where are your files?" lead={`Already have them in a folder or on a drive? Choose it here. Otherwise ${item.name} keeps its files with the app.`} onClose={onBack}>
      <OwnFolders {...own} />
    </Dialog>
  );
}

// Everything that can wait.
export function MorePage({ item, onBack, name, passphrase, links, own, secrets, storedAt }: PageProps & {
  name: { value: string; set: (name: string) => void; error: string | null } | null; // null: asked on the install page
  passphrase: { on: boolean; setOn: (on: boolean) => void; value: string; set: (value: string) => void; shown: boolean; setShown: (shown: boolean) => void; make: () => void };
  links: { instances: InstanceSummary[]; pick: (l: CatalogItemDto['links'][number]) => string; set: (linkId: string, instanceId: string) => void };
  own: OwnFoldersProps | null;
  secrets: { values: Record<string, string>; set: (v: Record<string, string>) => void }; // the ones it can do without
  storedAt: string;
}) {
  return (
    <Dialog title="More options" onClose={onBack}>
      {name && (
        <label className="window-field">
          Its name in Harbor
          <input value={name.value} onChange={(e) => name.set(e.target.value)} placeholder={item.id} aria-label={`Its name in Harbor: ${item.name}`} aria-invalid={name.error !== null} autoComplete="off" spellCheck={false} />
          {name.error ? (
            <span className="error small" role="alert">
              {name.error}
            </span>
          ) : (
            <span className="muted small">Only needed for commands and folders. Leave it empty and Harbor picks one.</span>
          )}
        </label>
      )}
      {item.links.length > 0 && (
        <RowGroup title="Talks privately to">
          {item.links.map((l) => {
            const cands = linkCandidates(l, links.instances);
            return (
              <InfoRow key={l.id} label={`${l.purpose}${l.optional ? ' (optional)' : ''}`} warn={!cands.length && !l.optional} sub={cands.length ? 'Only these two apps are connected' : l.optional ? 'Nothing to link to yet. You can do it later, in the settings of the app.' : `Install ${l.packages ? l.packages.join(' or ') : 'the app it talks to'} first`}>
                {cands.length > 0 && (
                  <select value={links.pick(l)} onChange={(e) => links.set(l.id, e.target.value)} aria-label={`Provider for ${l.id}`}>
                    {l.optional && <option value="">None for now</option>}
                    {cands.map((i) => (
                      <option key={i.id} value={i.id}>
                        {appLabel(i)} ({i.name})
                      </option>
                    ))}
                  </select>
                )}
              </InfoRow>
            );
          })}
        </RowGroup>
      )}
      {own && (
        <>
          <h3 className="rows-title">Folders of your own</h3>
          <OwnFolders {...own} />
        </>
      )}
      <SecretFields asked={askedSecrets(item, true)} values={secrets.values} onChange={secrets.set} />
      <h3 className="rows-title">Encryption</h3>
      <ul className="rows">
        <SwitchRow label="Use my own passphrase" sub="Only needed to open the app where your Harbor recovery key is not at hand, for example on a drive you give to somebody" name="Use my own passphrase" checked={passphrase.on} onChange={passphrase.setOn} />
      </ul>
      {passphrase.on && (
        <div className="window-field">
          <label htmlFor="install-passphrase">Passphrase, 8 characters or more. Write it down: losing it loses the data.</label>
          <span className="row wrap">
            <input id="install-passphrase" value={passphrase.value} onChange={(e) => passphrase.set(e.target.value)} type={passphrase.shown ? 'text' : 'password'} autoComplete="new-password" aria-label="Encryption passphrase for this app" />
            <button className="btn" type="button" onClick={() => passphrase.setShown(!passphrase.shown)} aria-label={passphrase.shown ? 'Hide passphrase' : 'Show passphrase'}>
              {passphrase.shown ? 'Hide' : 'Show'}
            </button>
            <button className="btn" type="button" onClick={passphrase.make} aria-label="Generate a passphrase">
              Generate
            </button>
          </span>
        </div>
      )}
      <h3 className="rows-title">Technical details</h3>
      <dl className="tech">
        <dt>Stored at</dt>
        <dd>
          <code className="path">{storedAt}</code>
        </dd>
        <dt>Data</dt>
        <dd>{item.storage ? `${item.storage} data volume${item.storage > 1 ? 's' : ''}, kept when you remove the app` : 'No data of its own'}</dd>
        <dt>Version</dt>
        <dd>{[item.version ? `Version ${item.version.replace(/^v(?=\d)/, '')}` : null, `Harbor package revision ${item.revision}`, testedText(item)].filter(Boolean).join(' · ')}</dd>
        <dt>Type</dt>
        <dd>{typeLabel(item.presentation.type)}</dd>
      </dl>
    </Dialog>
  );
}

export function NotesPage({ item, onBack, text }: PageProps & { text: string }) {
  return (
    <Dialog title={`Notes about ${item.name}`} lead="From its package: logins, limits and the first start" onClose={onBack}>
      <div className="package-notes" role="region" aria-label={`Notes about ${item.name}`}>
        <PackageNotes text={text} />
      </div>
    </Dialog>
  );
}
