import { Fragment, useEffect, useState } from 'react';
import type { FoundAppDto, HostStorageDto, StorageUsageDto } from '../../../../../src/contracts/api';
import { api } from '../../../api';
import { AppIcon, Dialog, FolderPicker, InstanceIcon, appLabel } from '../../components';
import { diskRows, needsFormat, type DiskRow } from '../../disk-text';
import { FormatDriveDialog } from '../../FormatDriveDialog';
import { fmtBytes } from '../../format';
import { Technical } from '../../help';
import { GoRow, InfoRow, RowGroup, SwitchRow } from '../../rows';
import type { Console } from '../../store';

const FEW = 5; // apps on screen before "Show all"

// "On Photos": the name the disk has in the list above it; the folder itself is in its window.
const foundOn = (a: FoundAppDto, disks: DiskRow[]) => `On ${disks.find((r) => r.path === a.drive)?.name ?? a.drive}`;

// Apps on a drive that came from another Harbor (or from this one before a reinstall).
function FoundApps({ c, disks }: { c: Console; disks: DiskRow[] }) {
  const [apps, setApps] = useState<FoundAppDto[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [using, setUsing] = useState<FoundAppDto | null>(null);
  const load = () => api.foundApps().then((x) => (setApps(x), setError(null)), (e: Error) => setError(e.message));
  useEffect(() => {
    void load();
    // An unmounted drive hides its apps (the scan only sees mounts): poll
    // gently so a freshly mounted drive's apps appear without a reload.
    const t = setInterval(() => void load(), 5000);
    return () => clearInterval(t);
  }, []);
  const fresh = (apps ?? []).filter((a) => !a.adopted);
  return (
    <>
      <RowGroup level={2} title="Found on a drive">
        {error ? (
          <InfoRow label="Harbor could not look" sub={error} warn />
        ) : fresh.length === 0 ? (
          <InfoRow label={apps === null ? 'Looking on your drives…' : 'No apps found'} sub={apps === null ? undefined : 'Plug in a drive that holds an encrypted app and it appears here.'} />
        ) : (
          fresh.map((a) => (
            <InfoRow
              key={a.home}
              label={a.displayName}
              icon={<AppIcon packageId={a.packageId} icon={c.data.catalog.find((x) => x.id === a.packageId)?.presentation.icon ?? null} name={a.displayName} size={34} />}
              warn={Boolean(a.error)}
              sub={a.error ?? foundOn(a, disks)}
            >
              <button className="btn small" onClick={() => setUsing(a)} aria-label={`Use it here… ${a.displayName}`}>
                Use it here…
              </button>
            </InfoRow>
          ))
        )}
      </RowGroup>
      {using && <UseHereDialog a={using} onClose={() => setUsing(null)} onDone={() => (setUsing(null), void load(), void c.refresh())} />}
    </>
  );
}

function UseHereDialog({ a, onClose, onDone }: { a: FoundAppDto; onClose: () => void; onDone: () => void }) {
  const [pass, setPass] = useState('');
  const [name, setName] = useState('');
  // decision 163/179: an app whose package asks for permissions gets its own explicit yes, as at install
  const [accepted, setAccepted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const asks = a.permissions ?? [];
  return (
    <Dialog title={`Use ${a.displayName} here?`} onClose={onClose}>
      <form
        className="stack"
        onSubmit={(e) => {
          e.preventDefault();
          setBusy(true);
          setError(null);
          api.adoptFoundApp(a.home, pass, name.trim() || undefined, asks.length > 0 && accepted).then(onDone, (err: Error) => (setError(err.message), setBusy(false)));
        }}
      >
        <p>Harbor installs it on this machine, with the data that is on the drive. It is encrypted, so Harbor needs its passphrase or the 12 recovery words.</p>
        <p className="muted small path">{a.home}</p>
        {asks.length > 0 && (
          <fieldset className="permissions">
            <legend>This app asks to</legend>
            <ul className="plain">
              {asks.map((x) => (
                <li key={`${x.service}-${x.permission}`}>
                  {x.label} <span className="muted small">· {x.service}</span>
                </li>
              ))}
            </ul>
            {asks.some((x) => x.permission === 'gpu') && <p className="small muted">It uses the graphics card this machine offers (Settings → Machine and updates), or the CPU when there is none.</p>}
            <label className="row small">
              <input type="checkbox" checked={accepted} onChange={(e) => setAccepted(e.target.checked)} /> Allow {a.displayName} to do this
            </label>
          </fieldset>
        )}
        <label>
          App passphrase
          <input value={pass} onChange={(e) => setPass(e.target.value)} type="password" autoComplete="off" aria-label={`App passphrase for ${a.displayName}`} />
        </label>
        <label>
          Name (optional)
          <input value={name} onChange={(e) => setName(e.target.value)} aria-label={`Name (optional) for ${a.displayName}`} />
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
          <button type="submit" className="btn primary" disabled={busy || !pass || (asks.length > 0 && !accepted)} title={asks.length > 0 && !accepted ? 'Allow the permissions first' : undefined}>
            {busy ? 'Opening it…' : 'Use it here'}
          </button>
        </div>
      </form>
    </Dialog>
  );
}

// Format a removable drive as ext4 so it can hold encrypted apps. Two-step:
// "Format…" opens the confirm dialog (names the drive, states the wipe, asks
// for the drive's label); the dialog's Format button runs the root oneshot.
function FormatDriveButton({ d, busy, formatting, onFormat }: { d: HostStorageDto['devices'][number]; busy: boolean; formatting: boolean; onFormat: () => void }) {
  const [confirm, setConfirm] = useState(false);
  const [more, setMore] = useState(false);
  const name = d.label ?? d.name;
  // A drive that already holds apps has no reason to be erased: Format moves behind More (#60).
  const usable = Boolean(d.fsType) && !needsFormat(d.fsType);
  const button = (
    <button className="btn small danger" disabled={busy} onClick={() => (setMore(false), setConfirm(true))} aria-label={formatting ? `Formatting… ${name}` : `Format ${name} as ext4`} aria-busy={formatting}>
      {formatting ? (
        <>
          <span className="spin" aria-hidden="true" /> Formatting…
        </>
      ) : (
        'Format…'
      )}
    </button>
  );
  return (
    <>
      {usable && !formatting ? (
        <div className="menu-wrap">
          <button className="btn small ghost" disabled={busy} aria-expanded={more} onClick={() => setMore(!more)} aria-label={`More for ${name}`}>
            More…
          </button>
          {more && (
            <div className="menu-pop from-left" role="group" aria-label={`More for ${name}`}>
              {button}
            </div>
          )}
        </div>
      ) : (
        button
      )}
      {confirm && (
        <FormatDriveDialog
          d={d}
          onClose={() => setConfirm(false)}
          onFormat={() => {
            setConfirm(false);
            onFormat();
          }}
        />
      )}
    </>
  );
}

const Spin = ({ children }: { children: string }) => (
  <>
    <span className="spin" aria-hidden="true" /> {children}
  </>
);

type Doing = 'mount' | 'unmount' | 'takeover' | 'format';
interface DriveActions {
  busyDevice: string | null;
  doing: Doing;
  mount: (name: string) => void;
  unmount: (name: string) => void;
  takeover: (name: string) => void;
  format: (name: string) => void;
}
function Disk({ r, a }: { r: DiskRow; a: DriveActions }) {
  const d = r.drive;
  const is = (what: Doing) => d !== null && a.busyDevice === d.name && a.doing === what;
  const locked = a.busyDevice !== null;
  return (
    <li className="disk">
      <div className="set-row">
        <span className={`row-dot ${r.dot}`} aria-hidden="true" />
        <span className="set-name">
          {r.name}
          <span className={r.dot === 'bad' || d?.attention === 'foreign' ? 'warn' : 'muted'}>{r.sub}</span>
          {r.path && <span className="muted path">{r.path}</span>}
        </span>
        {d && (
          <span className="row-do">
            {d.attention === 'foreign' && (
              <button className="btn small primary" disabled={locked} onClick={() => a.takeover(d.name)} aria-label={is('takeover') ? `Taking over… ${r.name}` : `Let Harbor manage ${r.name}`} aria-busy={is('takeover')}>
                {is('takeover') ? <Spin>Taking over…</Spin> : `Let Harbor manage ${r.name}`}
              </button>
            )}
            {d.mounted && d.mountpoint ? (
              <button className="btn small" disabled={locked} onClick={() => a.unmount(d.name)} aria-label={is('unmount') ? `Ejecting… ${r.name}` : `Eject ${r.name}`} aria-busy={is('unmount')}>
                {is('unmount') ? <Spin>Ejecting…</Spin> : 'Eject'}
              </button>
            ) : (
              // a drive with the wrong file system can never hold an app even once mounted: only Format is offered
              !needsFormat(d.fsType) && (
                <button className="btn small" disabled={locked} onClick={() => a.mount(d.name)} aria-label={is('mount') ? `Mounting… ${r.name}` : `Mount ${r.name}`} aria-busy={is('mount')}>
                  {is('mount') ? <Spin>Mounting…</Spin> : 'Mount'}
                </button>
              )
            )}
            <FormatDriveButton d={d} busy={locked} formatting={is('format')} onFormat={() => a.format(d.name)} />
          </span>
        )}
      </div>
      {r.used !== null && (
        <div className="bar" aria-hidden="true">
          <span className={r.used > 90 ? 'hot' : r.used > 75 ? 'warm' : ''} style={{ width: `${r.used}%` }} />
        </div>
      )}
    </li>
  );
}

export function Storage({ c }: { c: Console }) {
  const [s, setS] = useState<HostStorageDto | null>(null);
  const [usage, setUsage] = useState<StorageUsageDto | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [browsing, setBrowsing] = useState<string | null>(null); // the folder the browser opens at
  const [allApps, setAllApps] = useState(false);
  const [busyDevice, setBusyDevice] = useState<string | null>(null);
  const [doing, setDoing] = useState<Doing>('mount');
  const load = () => api.hostStorage().then(setS, (e: Error) => setError(e.message));
  useEffect(() => {
    void load();
    api.storageUsage().then(setUsage, () => setUsage(null)); // best-effort: Docker may be down
    // Physical pull feels real-time: re-read the device list every 2s so an
    // inserted or yanked drive appears/disappears without a manual reload.
    const t = setInterval(() => {
      api.hostStorage().then(setS, () => undefined);
    }, 2000);
    return () => clearInterval(t);
  }, []);
  // A mount/unmount/format is a root oneshot that takes seconds (format: up to
  // minutes on a big drive): poll the per-device status until it settles, then
  // reload the list so the row flips by itself. The busy flag is already set
  // by mount()/unmount()/format() so the button locks instantly on click
  // (no double-submit while the POST is in flight).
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
            void load();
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
            void load();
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
    setDoing('mount');
    api.mountDevice(name).then(
      () => watchDevice(name),
      (e: Error) => {
        setBusyDevice(null);
        setError(e.message);
      },
    );
  };
  // Decision 122: a drive a desktop mounted where Harbor cannot write is taken over (remounted the Harbor way).
  const takeover = (name: string) => {
    setError(null);
    if (busyDevice) return;
    setBusyDevice(name);
    setDoing('takeover');
    api.takeoverDevice(name).then(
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
    setDoing('unmount');
    api.unmountDevice(name).then(
      () => watchDevice(name),
      (e: Error) => {
        setBusyDevice(null);
        setError(e.message);
      },
    );
  };
  const policy = (next: Partial<HostStorageDto['storagePolicy']>) => {
    setS((cur) => (cur ? { ...cur, storagePolicy: { ...cur.storagePolicy, ...next } } : cur));
    void api.setStoragePolicy(next).then(
      (p) => setS((cur) => (cur ? { ...cur, storagePolicy: p } : cur)),
      (err: Error) => setError(err.message),
    );
  };
  const format = (name: string) => {
    setError(null);
    if (busyDevice) return;
    setBusyDevice(name);
    setDoing('format');
    api.formatDevice(name).then(
      () => watchFormat(name),
      (e: Error) => {
        setBusyDevice(null);
        setError(e.message);
      },
    );
  };
  const rows = s ? diskRows(s) : [];
  const used = [...(usage?.apps ?? [])].sort((x, y) => y.totalBytes - x.totalBytes);
  const shown = allApps || used.length <= FEW + 1 ? used : used.slice(0, FEW);
  const folder = s?.dataFolder;
  return (
    <div className="set-groups">
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      <ul className="rows disks" aria-label="Disks">
        {!s && <InfoRow label="Looking at your disks…" />}
        {s && rows.length === 0 && <InfoRow label="No disks detected" />}
        {rows.map((r) => (
          <Disk key={r.key} r={r} a={{ busyDevice, doing, mount, unmount, takeover, format }} />
        ))}
      </ul>
      {rows.length > 0 && (
        <Technical>
          <dl className="kv">
            {rows.map((r) => (
              <Fragment key={r.key}>
                <dt>{r.name}</dt>
                <dd>{r.tech}</dd>
              </Fragment>
            ))}
          </dl>
        </Technical>
      )}
      {s?.storagePolicy && (
        <RowGroup level={2} title="When you plug in a drive">
          <SwitchRow label="Make it ready to use" name="Make it ready to use: mount drives when they are plugged in" checked={s.storagePolicy.autoMount} onChange={(on) => policy({ autoMount: on })} />
          <SwitchRow label="Start its apps again" name="Start its apps again when their drive comes back" checked={s.storagePolicy.autoStart} onChange={(on) => policy({ autoStart: on })} />
        </RowGroup>
      )}
      <FoundApps c={c} disks={rows} />
      <RowGroup level={2} title="Space used by apps">
        {!usage && <InfoRow label="Not known right now" sub="Docker may be busy, or down." />}
        {usage && used.length === 0 && <InfoRow label="Nothing yet" sub="No app keeps data here yet." />}
        {shown.map((a) => {
          const inst = c.data.instances.find((i) => i.id === a.instanceId);
          return <InfoRow key={a.instanceId} label={inst ? appLabel(inst, c.data.instances) : a.name} {...(inst ? { icon: <InstanceIcon inst={inst} size={34} /> } : {})} sub={allApps && a.volumes.length > 1 ? a.volumes.map((v) => `${v.id} ${fmtBytes(v.sizeBytes)}`).join(' · ') : undefined} value={fmtBytes(a.totalBytes)} />;
        })}
        {!allApps && used.length > 0 && <GoRow label={shown.length < used.length ? `Show all ${used.length}` : 'Show the parts of each app'} onGo={() => setAllApps(true)} />}
        {usage && usage.unownedBytes > 0 && <InfoRow label="Other Docker volumes" sub="Not made by Harbor" value={fmtBytes(usage.unownedBytes)} />}
      </RowGroup>
      <RowGroup level={2} title="Folders of your own">
        {s?.inUse.map((f) => (
          <GoRow key={`${f.instanceId}-${f.path}`} label={f.path} sub={`${f.instanceName} ${f.readOnly ? 'only reads here' : 'reads and writes here'} · ${f.purpose}`} onGo={() => setBrowsing(f.path)} />
        ))}
        {folder && <GoRow label="Harbor data folder" sub={`${folder.path} · ${!folder.exists ? 'made on first use' : folder.writable ? 'Harbor can make folders here' : 'Harbor cannot write here'}`} warn={folder.exists && !folder.writable} value={folder.exists && !folder.writable ? 'Look at it' : undefined} onGo={() => setBrowsing(folder.exists ? folder.path : '')} />}
        <GoRow label="Browse and make folders…" onGo={() => setBrowsing('')} />
      </RowGroup>
      <p className="muted small set-foot">You can point an app at a folder of your own when you install it. Harbor never deletes a folder of yours.</p>
      {browsing !== null && <FolderPicker title="Folders" hint="Browse your disks. Create folders inside the Harbor data folder or anywhere the harbor account may write." initial={browsing || null} onClose={() => setBrowsing(null)} onPick={() => setBrowsing(null)} />}
    </div>
  );
}
