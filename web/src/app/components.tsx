import { createContext, useContext, useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { appUrlFrom, type EndpointUrls } from './app-url';
import { copiesOf, copyName } from './copies';
import type { FolderListingDto, HostStorageDto, InstanceSummary, OperationDto } from '../../../src/contracts/api';
import { api } from '../api';
import { FormatDriveDialog } from './FormatDriveDialog';
import { fmtBytes, fmtTime, monogram, plainStatus, updateLine } from './format';
import { from12, minuteChoices, to12, uses12h, withHour24, withMinute } from './time-text';
import { bringsOwnTile, PLATE_PX } from './icon-plate';

export { copiesOf, copyName };

const plates = new Map<string, boolean>(); // by address: an icon is looked at once
// Does this loaded icon need the white plate? When the browser does not let us look, yes.
function needsPlate(img: HTMLImageElement, src: string): boolean {
  const before = plates.get(src);
  if (before !== undefined) return before;
  let needs = true;
  try {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = PLATE_PX;
    const at = canvas.getContext('2d', { willReadFrequently: true });
    if (at) {
      at.drawImage(img, 0, 0, PLATE_PX, PLATE_PX);
      needs = !bringsOwnTile(at.getImageData(0, 0, PLATE_PX, PLATE_PX).data, PLATE_PX);
    }
  } catch {
    // a picture of another site, or no canvas
  }
  plates.set(src, needs);
  return needs;
}

export type CustomIcon = InstanceSummary['customIcon'];
export function AppIcon({ packageId, icon, name, size = 44, custom = null }: { packageId: string; icon: string | null; name: string; size?: number; custom?: CustomIcon }) {
  const cls = size >= 64 ? 'appicon large' : size <= 28 ? 'appicon small' : 'appicon';
  // a picture that fails to load (asset gone, icon file missing) falls back to the monogram instead of a broken image
  const [broken, setBroken] = useState<string | null>(null);
  const [plate, setPlate] = useState<{ src: string; needs: boolean } | null>(null);
  const src = custom?.kind === 'image' ? custom.url : icon ? `/v1/catalog/${packageId}/asset/${icon}` : null;
  if (custom?.kind === 'glyph')
    return (
      <span className={`${cls} monogram glyph-icon`} aria-hidden="true" style={{ background: custom.color }}>
        {custom.glyph}
      </span>
    );
  if (src && broken !== src) {
    const needs = plates.get(src) ?? (plate?.src === src ? plate.needs : undefined);
    const look = needs === undefined ? '' : needs ? 'on-plate' : 'own-tile';
    return <img className={`${cls} ${look}`} src={src} alt="" width={size} height={size} draggable={false} onLoad={(e) => setPlate({ src, needs: needsPlate(e.currentTarget, src) })} onError={() => setBroken(src)} />;
  }
  return (
    <span className={`${cls} monogram`} aria-hidden="true">
      {monogram(name)}
    </span>
  );
}
// The icon of an installed app, honouring its customisation.
export function InstanceIcon({ inst, size = 44 }: { inst: InstanceSummary; size?: number }) {
  return <AppIcon packageId={inst.packageId} icon={inst.icon} name={inst.packageName} size={size} custom={inst.customIcon} />;
}
// What the launcher calls an app: the custom name, else the package name (plus the instance name when it differs).
// Decision 170: with `all` given and more than one copy of the same app, every copy carries its own name.
export function appLabel(inst: InstanceSummary, all?: InstanceSummary[]): string {
  if (!inst.displayName && copyName(inst, all ?? [])) return `${inst.packageName} · ${inst.name}`;
  return inst.displayName ?? (inst.name === inst.packageId ? inst.packageName : `${inst.packageName} · ${inst.name}`);
}
export function Pill({ tone, children }: { tone: 'ok' | 'warn' | 'bad' | 'muted' | 'busy' | 'info'; children: ReactNode }) {
  return <span className={`pill tone-${tone}`}>{children}</span>;
}

export function StatusPill({ inst }: { inst: InstanceSummary }) {
  const s = plainStatus(inst);
  return (
    <Pill tone={s.tone}>
      <span className="dot" aria-hidden="true" />
      {s.label}
    </Pill>
  );
}

// Decision 358: inside the app window a dialog is a page of that window: a way back instead of a cross, its name, its
// content. The same component is a window everywhere else. Its own children are windows again (a password question, the
// folder picker), so only the first one becomes a page.
export const InPage = createContext<string | null>(null); // what the way back leads to
interface DialogProps {
  title: string;
  icon?: ReactNode; // before the name
  lead?: ReactNode; // one quiet line under the name
  children: ReactNode;
  onClose: () => void;
  wide?: boolean;
  bare?: string | null;
  onOutside?: () => void; // bare only: a click outside; closes when left out
}
export function Dialog(props: DialogProps) {
  const back = useContext(InPage);
  if (back === null || (props.bare ?? null) !== null) return <DialogWindow {...props} />;
  return (
    <InPage.Provider value={null}>
      <WindowPage title={props.title} icon={props.icon} lead={props.lead} back={back} onBack={props.onClose}>
        {props.children}
      </WindowPage>
    </InPage.Provider>
  );
}
// The keyboard follows: opening a page puts the focus on its name.
function WindowPage({ title, icon, lead, back, onBack, children }: { title: string; icon?: ReactNode; lead?: ReactNode; back: string; onBack: () => void; children: ReactNode }) {
  const h = useRef<HTMLHeadingElement>(null);
  useEffect(() => h.current?.focus({ preventScroll: true }), []);
  const name = (
    <h2 ref={h} tabIndex={-1}>
      {title}
    </h2>
  );
  return (
    <div className="window-page">
      <button type="button" className="sub-back" onClick={onBack}>
        <span aria-hidden="true">‹ </span>
        <span className="visually-hidden">Back to </span>
        {back}
      </button>
      {icon || lead ? (
        <header className="window-title">
          {icon}
          <div>
            {name}
            {lead && <p className="muted">{lead}</p>}
          </div>
        </header>
      ) : (
        name
      )}
      {children}
    </div>
  );
}

// `bare` drops the heading row and closes on a click outside (the search box); the title is then only spoken.
function DialogWindow({ title, icon, lead, children, onClose, wide = false, bare = null, onOutside = onClose }: DialogProps) {
  const ref = useRef<HTMLDialogElement>(null);
  const [opener] = useState(() => document.activeElement as HTMLElement | null);
  const headingId = useId(); // dialogs can nest (install page → folder picker); each needs its own label
  // StrictMode-safe: the cleanup closes the element, but that close() must not
  // re-fire onClose (in dev StrictMode the mount → unmount → remount cycle
  // would otherwise call onClose during cleanup and instantly unmount the
  // dialog, so every dialog button looks like it "does nothing").
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    // No close() in the cleanup: in dev StrictMode the mount → unmount →
    // remount cycle would close the freshly re-shown dialog (the cleanup's
    // close event lands after the second showModal and instantly unmounts
    // it, so every dialog button looks like it "does nothing"). Removing an
    // open <dialog> from the DOM exits the top layer cleanly, so no
    // cleanup close is needed; Escape still fires a native close event.
    if (!el.open) {
      try {
        el.showModal();
      } catch {
        /* already open (StrictMode remount) */
      }
    }
    const handleClose = () => onCloseRef.current();
    el.addEventListener('close', handleClose);
    return () => {
      el.removeEventListener('close', handleClose);
      // Removing an open <dialog> leaves the focus nowhere: give it back to what opened it (#61).
      if (!el.isConnected && document.activeElement === document.body && opener?.isConnected) opener.focus({ preventScroll: true });
    };
  }, [opener]);
  if (bare !== null)
    return (
      <dialog
        ref={ref}
        className={`dialog ${bare}`}
        aria-label={title}
        onMouseDown={(e) => {
          // outside the panel, and not on the scrollbar of a dialog that scrolls
          const box = e.currentTarget.getBoundingClientRect();
          const onScrollbar = e.clientX < box.right && e.clientX >= box.left + e.currentTarget.clientLeft + e.currentTarget.clientWidth;
          if (e.target !== e.currentTarget || onScrollbar) return;
          e.preventDefault(); // the browser would take the focus away from where it goes back to
          onOutside();
        }}
      >
        {children}
      </dialog>
    );
  return (
    <dialog ref={ref} className={`dialog ${wide ? 'wide' : ''}`} aria-labelledby={headingId}>
      <div className="dialog-head">
        {icon || lead ? (
          <div className="window-title">
            {icon}
            <div>
              <h2 id={headingId}>{title}</h2>
              {lead && <p className="muted">{lead}</p>}
            </div>
          </div>
        ) : (
          <h2 id={headingId}>{title}</h2>
        )}
        <button className="btn ghost icon" onClick={onClose} aria-label="Close dialog">
          ×
        </button>
      </div>
      {children}
    </dialog>
  );
}

export function Empty({ title, hint, action }: { title: string; hint?: string; action?: ReactNode }) {
  return (
    <div className="empty">
      <p className="empty-title">{title}</p>
      {hint && <p className="muted">{hint}</p>}
      {action}
    </div>
  );
}

// An installed copy with a newer revision waiting.
export function outdatedCopy(copies: InstanceSummary[]): InstanceSummary | null {
  return copies.find((i) => i.updateAvailable && i.installState === 'installed') ?? null;
}

// "Open" for an installed copy: its address in a new tab when it is running, else its page in Harbor
// (where Start, Unlock or Repair live), so the button never does nothing.
// One copy's update, from the Store card or the app's Store page (the same review as the app page's Update).
export function UpdateButton({ inst, copies, onUpdate }: { inst: InstanceSummary; copies: InstanceSummary[]; onUpdate: (i: InstanceSummary) => void }) {
  // the copy's name only when several copies wait for an update (the review names the copy either way)
  const label = copies.filter((c) => c.updateAvailable && c.installState === 'installed').length > 1 ? `Update ${inst.displayName ?? inst.name}` : 'Update';
  return (
    <button className="btn primary" onClick={() => onUpdate(inst)} aria-label={`Update ${inst.name}`} title={updateLine(inst, inst.updateAvailable!)}>
      {label}
    </button>
  );
}

export function OpenCopy({ inst, name, onManage, primary = true }: { inst: InstanceSummary; name: string; onManage: (i: InstanceSummary) => void; primary?: boolean }) {
  const url = openUrl(inst);
  if (url && inst.installState === 'installed' && inst.runtime === 'running')
    return (
      <a className={`btn ${primary ? 'primary' : ''}`} href={url} target="_blank" rel="noopener noreferrer" aria-label={`Open ${name}`}>
        Open
      </a>
    );
  return (
    <button className={`btn ${primary ? 'primary' : ''}`} onClick={() => onManage(inst)} aria-label={`Open ${name}`} title={`${appLabel(inst)} is not running; its page shows why`}>
      Open
    </button>
  );
}

export function EventList({ events, max = 8 }: { events: OperationDto['events']; max?: number }) {
  return (
    <ol className="events">
      {events.slice(-max).map((e) => (
        <li key={e.cursor}>
          <span className="muted small">{fmtTime(e.at)}</span> <code>{e.phase}</code> {e.message}
        </li>
      ))}
    </ol>
  );
}

// Puts a text on the clipboard; false when the browser refused. navigator.clipboard needs a secure context: on
// http://harbor.local the selection trick does it, inside the open dialog, because the page behind it takes no selection.
export async function copyText(text: string): Promise<boolean> {
  if (navigator.clipboard && window.isSecureContext)
    return navigator.clipboard.writeText(text).then(
      () => true,
      () => false,
    );
  const from = document.activeElement as HTMLElement | null;
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.setAttribute('readonly', '');
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  (from?.closest('dialog[open]') ?? document.body).appendChild(ta);
  ta.focus({ preventScroll: true });
  ta.select();
  try {
    return document.execCommand('copy');
  } finally {
    ta.remove();
    from?.focus({ preventScroll: true });
  }
}
// `word`: a button that says Copy. `what` names a text that is secret or long, so that it does not stand in the button's name.
export function Copy({ text, what, word }: { text: string; what?: string; word?: boolean }) {
  return (
    <button
      type="button"
      className={word ? 'btn small' : 'btn ghost icon'}
      aria-label={`Copy ${what ?? text}`}
      title="Copy"
      onClick={() => void copyText(text)}
    >
      {word ? 'Copy' : '⧉'}
    </button>
  );
}

// Folder picker: disks and the Harbor data folder as starting points, subfolder navigation, and a
// "new folder" affordance wherever the Harbor service account may create one. Paths can still be typed.
export function FolderPicker({ title, hint, initial, onPick, onClose }: { title: string; hint?: string; initial?: string | null; onPick: (path: string) => void; onClose: () => void }) {
  const [storage, setStorage] = useState<HostStorageDto | null>(null);
  const [listing, setListing] = useState<FolderListingDto | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [newName, setNewName] = useState('');
  const [typed, setTyped] = useState(initial ?? '');
  const [busyDevice, setBusyDevice] = useState<string | null>(null);
  const [formatTarget, setFormatTarget] = useState<HostStorageDto['devices'][number] | null>(null);
  const open = (p: string) => {
    setError(null);
    api.folders(p).then(setListing, (e: Error) => setError(e.message));
  };
  // A mount is a root oneshot that takes seconds: poll the per-device status
  // until it settles, then reload Places so the row flips by itself.
  // The busy flag is already set by mount() so the button locks instantly
  // on click (no double-submit while the POST is in flight).
  const watchDevice = (name: string) => {
    let tries = 0;
    const t = setInterval(() => {
      tries += 1;
      api.deviceStatus(name).then(
        (st) => {
          if (st.state === 'mounted' || st.state === 'unmounted' || st.state === 'failed' || tries >= 20) {
            clearInterval(t);
            setBusyDevice(null);
            if (st.state === 'failed') setError(st.message);
            api.hostStorage().then(setStorage, (e: Error) => setError(e.message));
          }
        },
        (e: Error) => {
          clearInterval(t);
          setBusyDevice(null);
          setError(e.message);
        },
      );
    }, 1500);
  };
  const watchFormat = (name: string) => {
    let tries = 0;
    const t = setInterval(() => {
      tries += 1;
      api.formatStatus(name).then(
        (st) => {
          if (st.state === 'formatted' || st.state === 'failed' || tries >= 120) {
            clearInterval(t);
            setBusyDevice(null);
            if (st.state === 'failed') setError(st.message);
            api.hostStorage().then(setStorage, (e: Error) => setError(e.message));
          }
        },
        (e: Error) => {
          clearInterval(t);
          setBusyDevice(null);
          setError(e.message);
        },
      );
    }, 2000);
  };
  const mount = (name: string) => {
    setError(null);
    if (busyDevice) return;
    setBusyDevice(name);
    api.mountDevice(name).then(
      () => watchDevice(name),
      (e: Error) => {
        setBusyDevice(null);
        setError(e.message);
      },
    );
  };
  const unmount = (name: string) => {
    setError(null);
    if (busyDevice) return;
    setBusyDevice(name);
    api.unmountDevice(name).then(
      () => watchDevice(name),
      (e: Error) => {
        setBusyDevice(null);
        setError(e.message);
      },
    );
  };
  const format = (name: string) => {
    setError(null);
    if (busyDevice) return;
    setBusyDevice(name);
    setFormatTarget(null);
    api.formatDevice(name).then(
      () => watchFormat(name),
      (e: Error) => {
        setBusyDevice(null);
        setError(e.message);
      },
    );
  };
  // Filesystems Harbor trusts for whole encrypted apps. Anything else (vfat,
  // exfat, ntfs, …) can still hold plain folders, but needs a format before
  // it can hold an app — so the picker offers Format right where it matters.
  const needsFormatForApps = (fsType: string | null): boolean => {
    if (!fsType) return false;
    return !['ext4', 'ext3', 'ext2', 'xfs', 'btrfs', 'zfs', 'f2fs', 'apfs', 'hfs'].includes(fsType.toLowerCase());
  };
  useEffect(() => {
    api.hostStorage().then(
      (s) => {
        setStorage(s);
        open(initial || (s.dataFolder.exists ? s.dataFolder.path : '/'));
      },
      (e: Error) => setError(e.message),
    );
    // Removable media can appear or vanish while the picker is open: re-read
    // the device list every 5s and drop the selection if its mountpoint is gone.
    const t = setInterval(() => {
      api.hostStorage().then(
        (s) => {
          setStorage(s);
          setListing((cur) => {
            if (!cur) return cur;
            // Still there if it is a known mount, a known device mountpoint,
            // the data folder, the root, or a subfolder of any of those (for
            // example /mnt/usb20fd/immich inside the mounted drive — the old
            // exact-match check kicked the user back to /srv/harbor here).
            const roots = [...s.mounts.map((m) => m.mountpoint), ...s.devices.flatMap((d) => (d.mountpoint ? [d.mountpoint] : [])), s.dataFolder.path, '/'];
            const stillThere = roots.some((r) => cur.path === r || (r !== '/' && cur.path.startsWith(r + '/')));
            if (!stillThere) {
              setError('That folder is no longer available (the drive was removed).');
              open(s.dataFolder.exists ? s.dataFolder.path : '/');
              return cur;
            }
            return cur;
          });
        },
        (e: Error) => setError(e.message),
      );
    }, 5000);
    return () => clearInterval(t);
  }, [initial]);
  const create = () => {
    if (!listing || !newName.trim()) return;
    api.createFolder(listing.path, newName.trim()).then(
      () => {
        setNewName('');
        open(listing.path);
      },
      (e: Error) => setError(e.message),
    );
  };
  return (
    <Dialog title={title} onClose={onClose} wide>
      {hint && <p className="muted small">{hint}</p>}
      <div className="picker">
        <aside className="picker-side">
          <h3 className="minor">Places</h3>
          <ul className="plain">
            {storage?.dataFolder && (
              <li>
                <button className="btn ghost place" onClick={() => open(storage.dataFolder.path)}>
                  <span aria-hidden="true">⌂</span> Harbor data folder
                  <span className="muted small">{storage.dataFolder.path}</span>
                </button>
              </li>
            )}
            {storage?.mounts.map((m) => (
              <li key={m.mountpoint}>
                <button className="btn ghost place" onClick={() => open(m.mountpoint)}>
                  <span aria-hidden="true">▣</span> {m.label}
                  <span className="muted small">
                    {m.mountpoint}
                    {m.totalBytes !== null && m.usedBytes !== null ? ` · ${fmtBytes(m.totalBytes - m.usedBytes)} free` : ''}
                  </span>
                </button>
              </li>
            ))}
            {(storage?.devices.length ?? 0) > 0 && (
              <li aria-hidden="true">
                <h4 className="muted small">Removable</h4>
              </li>
            )}
            {storage?.devices.map((d) => (
              <li key={d.device}>
                {d.mounted && d.mountpoint ? (
                  <span className="place-row">
                    <button className="btn ghost place" onClick={() => open(d.mountpoint!)}>
                      <span aria-hidden="true">▢</span> {d.label ?? d.name}
                      <span className="muted small">
                        {d.mountpoint} · {d.size}
                        {d.fsType ? ` · ${d.fsType}` : ''}
                        {needsFormatForApps(d.fsType) && ' · needs formatting for apps'}
                      </span>
                    </button>
                    <span className="row">
                      <button
                        className="btn small ghost"
                        disabled={busyDevice !== null}
                        onClick={() => unmount(d.name)}
                        aria-label={busyDevice === d.name ? `Ejecting ${d.label ?? d.name}` : `Eject ${d.label ?? d.name}`}
                        aria-busy={busyDevice === d.name}
                      >
                        {busyDevice === d.name ? (
                          <>
                            <span className="spin" aria-hidden="true" /> Ejecting…
                          </>
                        ) : (
                          'Eject'
                        )}
                      </button>
                      {needsFormatForApps(d.fsType) && (
                        <button
                          className="btn small danger"
                          disabled={busyDevice !== null}
                          onClick={() => setFormatTarget(d)}
                          aria-label={`Format ${d.label ?? d.name} as ext4`}
                        >
                          Format…
                        </button>
                      )}
                    </span>
                  </span>
                ) : (
                  <span className="place-row">
                    <span className="btn ghost place" aria-disabled="true" title="Inserted but not mounted">
                      <span aria-hidden="true">▢</span> {d.label ?? d.name}
                      <span className="muted small">
                        {d.size}
                        {d.fsType ? ` · ${d.fsType}` : ''} · not mounted
                        {needsFormatForApps(d.fsType) && ' · needs formatting for apps'}
                      </span>
                    </span>
                    {needsFormatForApps(d.fsType) ? (
                      <button
                        className="btn small danger"
                        disabled={busyDevice !== null}
                        onClick={() => setFormatTarget(d)}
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
                    ) : (
                      <button
                        className="btn small"
                        disabled={busyDevice !== null}
                        onClick={() => mount(d.name)}
                        aria-label={busyDevice === d.name ? `Mounting ${d.label ?? d.name}` : `Mount ${d.label ?? d.name}`}
                        aria-busy={busyDevice === d.name}
                      >
                        {busyDevice === d.name ? (
                          <>
                            <span className="spin" aria-hidden="true" /> Mounting…
                          </>
                        ) : (
                          'Mount'
                        )}
                      </button>
                    )}
                  </span>
                )}
              </li>
            ))}
          </ul>
        </aside>
        <div className="picker-main">
          {listing && (
            <>
              <div className="row between wrap">
                <div className="row">
                  {listing.parent !== null && (
                    <button className="btn ghost icon" onClick={() => open(listing.parent!)} aria-label="Up one folder">
                      ↑
                    </button>
                  )}
                  <code className="path">{listing.path}</code>
                </div>
                {!listing.writable && listing.path !== '/' && <Pill tone="warn">Harbor cannot create folders here</Pill>}
              </div>
              <ul className="plain folders" aria-label="Folders">
                {listing.entries
                  .filter((e) => e.name !== 'System Volume Information' || listing.entries.length === 1)
                  .map((e) => (
                    <li key={e.path}>
                      <button className="btn ghost folder" onClick={() => open(e.path)} aria-label={`Open folder ${e.name}`}>
                        <span aria-hidden="true">📁</span> {e.name}
                      </button>
                    </li>
                  ))}
                {listing.entries.length === 0 && <li className="muted small">Empty — create a folder below, or pick this one.</li>}
              </ul>
              {listing.writable && (
                <div className="row wrap new-folder">
                  <input value={newName} onChange={(e) => setNewName(e.target.value)} placeholder="New folder name" aria-label="New folder name" />
                  <button className="btn" onClick={create} disabled={!newName.trim()}>
                    Create folder here
                  </button>
                </div>
              )}
            </>
          )}
          {error && (
            <p className="error small" role="alert">
              {error}
            </p>
          )}
          <details>
            <summary className="muted small">Type a path instead</summary>
            <div className="row wrap">
              <input value={typed} onChange={(e) => setTyped(e.target.value)} placeholder="/mnt/photos" aria-label="Folder path" />
              <button className="btn" onClick={() => typed.trim() && onPick(typed.trim())}>
                Use this path
              </button>
            </div>
          </details>
        </div>
      </div>
      <div className="row end">
        <button className="btn" onClick={onClose}>
          Cancel
        </button>
        <button className="btn primary" disabled={!listing || listing.path === '/'} onClick={() => listing && onPick(listing.path)}>
          Use this folder
        </button>
      </div>
      {formatTarget && (
        <FormatDriveDialog d={formatTarget} onClose={() => setFormatTarget(null)} onFormat={() => format(formatTarget.name)} />
      )}
    </Dialog>
  );
}

// The address to open an app at, from where this page was opened: the tailnet/public address when it is
// primary, else the LAN address with the scheme and host the browser used for the console (app-url.ts).
export function openUrl(inst: InstanceSummary, endpoint = inst.endpoints.find((e) => e.id === inst.primaryEndpoint) ?? inst.endpoints[0]): string | null {
  if (!endpoint || inst.apiOnly) return null; // decision 141: an API has addresses, not a page to open
  return endpointUrlHere(endpoint);
}

// The same choice for one endpoint (also used by the install review, decision 157, before an instance exists).
export function endpointUrlHere(endpoint: InstanceSummary['endpoints'][number]): string {
  return appUrlFrom(endpoint.urls as EndpointUrls, endpoint.primary, location);
}

// A 12-word card shown exactly once: at install (the app's own words), at
// first-run setup and on rotation (the Harbor recovery key). The "Done"
// button stays disabled until the operator confirms they wrote it down,
// because Harbor genuinely cannot show it again.
// harbor = these are the Harbor recovery key's words: Done confirms them, and only then Harbor stops showing them.
export function RecoveryCard({ words, note, title, onDismiss, harbor = false, onConfirmed }: { words: string; note: string | null; title?: string; onDismiss: () => void; harbor?: boolean; onConfirmed?: () => void }) {
  const [copied, setCopied] = useState(false);
  const [acked, setAcked] = useState(false);
  const done = () => {
    onDismiss();
    // when this fails the words just stay unconfirmed: Home goes on reminding and can show them again
    if (harbor) void api.confirmRecoveryKey(words).then(onConfirmed, () => undefined);
  };
  return (
    <div className="recovery-card" role="alert">
      <p>
        <strong>{title ?? 'Write down these 12 words.'}</strong> {note ?? 'They unlock this app if the passphrase is forgotten.'} {harbor ? 'After you press Done, Harbor does not show them again.' : 'Harbor never shows them again.'}
      </p>
      <p className="recovery-words">
        <code>{words}</code>{' '}
        <button
          className="btn ghost small"
          type="button"
          onClick={() => {
            void navigator.clipboard?.writeText(words).then(
              () => setCopied(true),
              () => setCopied(false),
            );
          }}
          aria-label="Copy recovery key"
        >
          {copied ? 'Copied' : 'Copy'}
        </button>
      </p>
      <label className="row small">
        <input type="checkbox" checked={acked} onChange={(e) => setAcked(e.target.checked)} /> I wrote down the recovery key
      </label>
      <div className="row end">
        <button className="btn primary small" type="button" disabled={!acked} onClick={done} aria-label="Done, dismiss recovery key" title={acked ? undefined : 'Confirm you wrote it down first'}>
          Done
        </button>
      </div>
    </div>
  );
}

// A time of day: hour, minute and, where the browser's locale reads 12-hour time, AM/PM (decision 232). value and
// onChange use "HH:MM" (24-hour), as the API does.
export function TimePicker({ value, onChange, label, disabled = false }: { value: string; onChange: (v: string) => void; label: string; disabled?: boolean }) {
  const twelve = uses12h();
  const c = to12(value);
  const minute = Number(value.split(':')[1] ?? 0);
  const pad = (n: number) => String(n).padStart(2, '0');
  return (
    <span className="row time-picker" role="group" aria-label={label}>
      {twelve ? (
        <select value={c.hour} disabled={disabled} onChange={(e) => onChange(from12({ ...c, hour: Number(e.target.value) }))} aria-label={`${label}: hour`}>
          {Array.from({ length: 12 }, (_, i) => i + 1).map((h) => (
            <option key={h} value={h}>
              {h}
            </option>
          ))}
        </select>
      ) : (
        <select value={Number(value.split(':')[0])} disabled={disabled} onChange={(e) => onChange(withHour24(value, Number(e.target.value)))} aria-label={`${label}: hour`}>
          {Array.from({ length: 24 }, (_, h) => (
            <option key={h} value={h}>
              {pad(h)}
            </option>
          ))}
        </select>
      )}
      <span aria-hidden="true">:</span>
      <select value={minute} disabled={disabled} onChange={(e) => onChange(withMinute(value, Number(e.target.value)))} aria-label={`${label}: minute`}>
        {minuteChoices(minute).map((m) => (
          <option key={m} value={m}>
            {pad(m)}
          </option>
        ))}
      </select>
      {twelve && (
        <span role="radiogroup" aria-label={`${label}: AM or PM`} className="seg">
          {(['AM', 'PM'] as const).map((x) => (
            <button key={x} type="button" role="radio" disabled={disabled} aria-checked={c.pm === (x === 'PM')} className={`seg-btn ${c.pm === (x === 'PM') ? 'active' : ''}`} onClick={() => onChange(from12({ ...c, pm: x === 'PM' }))}>
              {x}
            </button>
          ))}
        </span>
      )}
    </span>
  );
}
