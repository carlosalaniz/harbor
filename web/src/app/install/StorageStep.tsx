import type { CatalogItemDto, HostStorageDto, InstallCandidateDto } from '../../../../src/contracts/api';
import { letHarborWrite } from '../../../../src/storage/let-harbor-write';
import { DriveIcon } from '../icons';
import type { Changing } from './InstallWizard';
import { needsFormatForApps, type ChosenLocation } from './location';
import { FolderChoice, type Claim } from './OwnFolders';
import { fmtDeviceSize, fmtGB, freeBytes } from './sizes';

interface Props {
  item: CatalogItemDto;
  sectionId: string;
  // the choice, and what it comes down to (location.ts)
  place: 'local' | 'external';
  setPlace: (place: 'local' | 'external') => void;
  driveDir: string | null;
  setDriveDir: (dir: string) => void;
  location: ChosenLocation;
  candidates: InstallCandidateDto[] | null;
  dataCandidate: InstallCandidateDto | null;
  // the drives, and mounting or formatting one
  devices: HostStorageDto['devices'];
  busyDevice: string | null;
  deviceError: string | null;
  mount: (name: string) => void;
  setFormatTarget: (d: HostStorageDto['devices'][number]) => void;
  // the operator's own folders
  external: Claim[];
  folders: Record<string, string>;
  setPicking: (claimId: string) => void;
  customPass: boolean;
  howOpen: boolean;
  setHowOpen: (open: boolean) => void;
  changing: Changing;
  setChanging: (changing: Changing) => void;
}

// Where it lives: this machine or a drive, what is encrypted, and the folders the app cannot do without.
export function StorageStep({ item, sectionId, place, setPlace, driveDir, setDriveDir, location, candidates, dataCandidate, devices, busyDevice, deviceError, mount, setFormatTarget, external, folders, setPicking, customPass, howOpen, setHowOpen, changing, setChanging }: Props) {
  const { driveCandidate, unmountedDrive, locationDrive, formattedDrive, locationNeedsFormat, locationNeedsMount, locationFormatDrive } = location;
  // An inserted-but-unmounted drive has no candidate row yet (candidates come
  // from mounts): surface it here so the wizard never dead-ends with "no
  // eligible drive". A mounted-but-wrong-filesystem drive already has a
  // disabled row with a Format hint — the button below makes it one click.
  const unmounted = devices.filter((d) => !d.mounted || !d.mountpoint);
  const drives = (candidates ?? []).filter((cd) => !cd.label.startsWith('Harbor data folder'));
  const deviceFor = (cd: InstallCandidateDto) => devices.find((d) => d.mountpoint && (cd.dir === `${d.mountpoint}/harbor-apps` || cd.dir.startsWith(`${d.mountpoint}/`))) ?? null;
  const driveName = (cd: InstallCandidateDto) => deviceFor(cd)?.label ?? cd.label.replace(/ \(.*\)$/, '').replace(/^Drive "(.*)"$/, '$1');
  const free = (cd: InstallCandidateDto | null) => {
    const n = cd ? freeBytes(cd) : null;
    return n !== null ? ` · ${fmtGB(n)} free` : '';
  };
  const storeName = place === 'local' ? 'This machine' : driveCandidate ? driveName(driveCandidate) : formattedDrive ? (formattedDrive.label ?? formattedDrive.name) : 'No drive chosen yet';
  const storeFree = place === 'local' ? free(dataCandidate) : free(driveCandidate);
  const requiredFolders = external.filter((c) => c.external!.required);
  const ownFolders = external.filter((c) => (folders[c.id] ?? '').trim());
  // decision 157: the headline names what is NOT encrypted as soon as an own folder is ticked
  const plainParts = external.filter((c) => c.id in folders || c.external!.required).map((c) => c.purpose.charAt(0).toLowerCase() + c.purpose.slice(1));
  const singlePlace = candidates !== null && drives.length === 0 && !formattedDrive;
  const formatButton = (d: HostStorageDto['devices'][number]) => (
    <button
      type="button"
      className="btn small danger"
      disabled={busyDevice !== null}
      onClick={(e) => {
        e.preventDefault();
        setFormatTarget(d);
      }}
      aria-label={busyDevice === d.name ? `Formatting ${d.label ?? d.name}` : `Format ${d.label ?? d.name} as ext4`}
      aria-busy={busyDevice === d.name}
    >
      {busyDevice === d.name ? (
        <>
          <span className="spin" aria-hidden="true" /> Formatting…
        </>
      ) : (
        'Format…'
      )}
    </button>
  );
  const mountButton = (d: HostStorageDto['devices'][number]) => (
    <button type="button" className="btn small" disabled={busyDevice !== null} onClick={() => mount(d.name)} aria-label={busyDevice === d.name ? `Mounting ${d.label ?? d.name}` : `Mount ${d.label ?? d.name}`} aria-busy={busyDevice === d.name}>
      {busyDevice === d.name ? (
        <>
          <span className="spin" aria-hidden="true" /> Mounting…
        </>
      ) : (
        'Mount'
      )}
    </button>
  );
  const folderChoice = (c: Claim) => <FolderChoice c={c} folders={folders} setPicking={setPicking} />;
  return (
    <section className="install-section" aria-labelledby={`${sectionId}-storage`}>
      <h3 className="section-kicker" id={`${sectionId}-storage`}>
        Where it lives
      </h3>
      <div className="choice">
        <span className="choice-icon">
          <DriveIcon />
        </span>
        <div className="choice-text">
          <p className="choice-main">
            <strong>{storeName}</strong>
            {storeFree}
          </p>
          {item.presentation.sizeHint && <p className="muted small">Needs {item.presentation.sizeHint.charAt(0).toLowerCase() + item.presentation.sizeHint.slice(1)}</p>}
          <p className="muted small">
            {plainParts.length ? `Encrypted, except ${plainParts.join(' and ')} (your folder)` : customPass ? 'Encrypted with your own passphrase' : 'Encrypted, unlocks when you sign in'}{' '}
            <button className="btn ghost small" type="button" aria-expanded={howOpen} onClick={() => setHowOpen(!howOpen)}>
              <span>
                How<span className="visually-hidden"> the encryption works</span>?
              </span>
            </button>
          </p>
          <p className="muted small">After this machine restarts, {item.name} stays locked until you {customPass ? 'type its passphrase' : 'log in to Harbor'}.</p>
          {place === 'external' && <p className="muted small">Unplug the drive and {item.name} pauses until it is back.</p>}
          {howOpen && (
            <p className="muted small">
              Harbor keeps the app's database and files encrypted on the disk: a stolen drive cannot be read without the key. While the app is unlocked, an administrator of this machine can read them. Not
              encrypted: the passwords Harbor makes for the app, its settings file and its logs, which stay on this machine's own disk. Your Harbor recovery key opens the app on another machine
              {customPass ? ', and so does your passphrase' : ''}.
            </p>
          )}
        </div>
        <button className="btn ghost small" type="button" aria-expanded={changing.storage} aria-controls={`${sectionId}-where`} aria-label={`${changing.storage ? 'Done: change' : 'Change'} where ${item.name} is stored`} onClick={() => setChanging({ ...changing, storage: !changing.storage })}>
          {changing.storage ? 'Done' : 'Change'}
        </button>
      </div>
      {ownFolders.map((c) => (
        <p key={c.id} className="muted small">
          {c.purpose}: your folder <code>{folders[c.id]}</code> (not encrypted)
        </p>
      ))}
      {requiredFolders.map((c) => (
        <div key={c.id} className="claim">
          <p className="claim-title">
            <strong>{c.purpose}</strong>
            {c.external!.readOnly && <span className="muted small"> · read-only</span>}
            <span className="warn small"> · {item.name} needs a folder for this</span>
          </p>
          {folderChoice(c)}
        </div>
      ))}
      {place === 'external' && locationNeedsFormat && (
        <div className="folder-choice">
          <p className="warn small" role="alert">
            This drive{locationFormatDrive?.fsType ? ` is ${locationFormatDrive.fsType}` : ''} — apps need ext4 (or btrfs, xfs, zfs, apfs). Formatting erases everything on it.
          </p>
          {locationFormatDrive ? formatButton(locationFormatDrive) : <span className="muted small">Format the drive as ext4 in Settings → Storage to use it.</span>}
        </div>
      )}
      {place === 'external' && !locationNeedsFormat && locationNeedsMount && (locationDrive ?? unmountedDrive) && (
        <div className="folder-choice">
          <p className="warn small" role="alert">
            {(locationDrive ?? unmountedDrive)!.label ?? (locationDrive ?? unmountedDrive)!.name} is plugged in but not mounted — mount it before installing, or pick another drive.
          </p>
          {mountButton((locationDrive ?? unmountedDrive)!)}
        </div>
      )}
      {deviceError && (
        <p className="error small" role="alert">
          {deviceError}
        </p>
      )}
      {changing.storage && (
        <fieldset className="storage-choices" id={`${sectionId}-where`}>
          <legend>Where to keep {item.name}</legend>
          {singlePlace ? (
            // one place only: plain text, not a one-option radio group (decision 157)
            <p className="check">This machine{free(dataCandidate)} · the only place right now</p>
          ) : (
            <label className="check">
              <input type="radio" name="loc" checked={place === 'local'} onChange={() => setPlace('local')} /> This machine{free(dataCandidate)}
            </label>
          )}
          {drives.map((cd) => {
            const drive = deviceFor(cd);
            return (
              <label key={cd.dir} className="check" title={cd.eligible ? undefined : (cd.reason ?? 'not available')}>
                <input
                  type="radio"
                  name="loc"
                  checked={place === 'external' && driveDir === cd.dir}
                  disabled={!cd.eligible}
                  onChange={() => {
                    setPlace('external');
                    setDriveDir(cd.dir);
                  }}
                />{' '}
                {driveName(cd)}
                {free(cd)}
                {!cd.eligible && (
                  <span className="muted small">
                    {' '}
                    · {cd.reason}{' '}
                    {!needsFormatForApps(cd.fsType) ? (
                      // a good drive that belongs to somebody else: never offer to erase it
                      <>
                        . To allow it, run this on the machine: <code>{letHarborWrite(cd.dir)}</code>
                      </>
                    ) : drive ? (
                      formatButton(drive)
                    ) : (
                      <span className="muted small">(format the drive as ext4 in Settings → Storage to use it)</span>
                    )}
                  </span>
                )}
              </label>
            );
          })}
          {formattedDrive && !driveCandidate && (
            <label className="check">
              <input type="radio" name="loc" checked={place === 'external'} onChange={() => setPlace('external')} /> {formattedDrive.label ?? formattedDrive.name} · {fmtDeviceSize(formattedDrive.size)}
            </label>
          )}
          {candidates === null && <p className="muted small">Checking drives…</p>}
          {candidates !== null && drives.length === 0 && unmounted.length === 0 && !formattedDrive && <p className="muted small">No external drive found. Plug one in to see it here.</p>}
          {unmounted.map((d) => {
            // A drive on the wrong filesystem can never hold an app even once mounted: offer Format, not Mount.
            const wrongFs = needsFormatForApps(d.fsType);
            return (
              <p key={d.device} className="muted small">
                {wrongFs ? `${d.label ?? d.name} (${fmtDeviceSize(d.size)}) uses ${d.fsType}, which cannot hold apps. Format it as ext4 to use it.` : `${d.label ?? d.name} (${fmtDeviceSize(d.size)}) is plugged in. Mount it to use it.`} {wrongFs ? formatButton(d) : mountButton(d)}
              </p>
            );
          })}
        </fieldset>
      )}
    </section>
  );
}
