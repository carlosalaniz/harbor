import { useEffect, useState } from 'react';
import type { FoundAppDto, HostStorageDto, StorageUsageDto } from '../../../../../src/contracts/api';
import { api } from '../../../api';
import { FormatDriveDialog } from '../../FormatDriveDialog';
import { FolderPicker, Pill } from '../../components';
import { fmtBytes } from '../../format';

function FoundApps() {
  const [apps, setApps] = useState<FoundAppDto[] | null>(null);
  const [storage, setStorage] = useState<HostStorageDto | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [adopting, setAdopting] = useState<string | null>(null);
  const [pass, setPass] = useState('');
  const [name, setName] = useState('');
  // decision 163/179: an app whose package asks for permissions gets its own explicit yes, as at install
  const [accepted, setAccepted] = useState(false);
  const [busyDevice, setBusyDevice] = useState<string | null>(null);
  useEffect(() => {
    api.foundApps().then(setApps, (e: Error) => setError(e.message));
    api.hostStorage().then(setStorage, () => undefined);
    // An unmounted drive hides its apps (the scan only sees mounts): poll
    // gently so a freshly mounted drive's apps appear without a reload.
    const t = setInterval(() => {
      api.foundApps().then(setApps, () => undefined);
      api.hostStorage().then(setStorage, () => undefined);
    }, 5000);
    return () => clearInterval(t);
  }, []);
  const mount = (dev: string) => {
    setError(null);
    if (busyDevice) return;
    setBusyDevice(dev);
    api.mountDevice(dev).then(
      () => {
        let tries = 0;
        const t = setInterval(() => {
          tries += 1;
          api.deviceStatus(dev).then(
            (st) => {
              if (st.state === 'mounted' || st.state === 'failed' || tries >= 20) {
                clearInterval(t);
                setBusyDevice(null);
                if (st.state === 'failed') setError(st.message);
                api.foundApps().then(setApps, (e: Error) => setError(e.message));
                api.hostStorage().then(setStorage, () => undefined);
              }
            },
            (e: Error) => {
              clearInterval(t);
              setBusyDevice(null);
              setError(e.message);
            },
          );
        }, 1500);
      },
      (e: Error) => {
        setBusyDevice(null);
        setError(e.message);
      },
    );
  };
  if (error) return <p className="error">{error}</p>;
  if (apps === null) return <p className="muted small">Looking for apps on your drives…</p>;
  const fresh = apps.filter((a) => !a.adopted);
  const unmounted = (storage?.devices ?? []).filter((d) => !d.mounted || !d.mountpoint);
  if (fresh.length === 0 && unmounted.length === 0) return <p className="muted small">No apps waiting. Plug in a drive that holds an encrypted app and it appears here.</p>;
  return (
    <ul className="plain">
      {unmounted.map((d) => (
        <li key={`unmounted-${d.device}`} className="row between wrap">
          <span>
            <strong>{d.label ?? d.name}</strong> <span className="muted small">· {d.size}{d.fsType ? ` · ${d.fsType}` : ''} · {needsFormat(d.fsType) ? 'needs formatting as ext4 before it can hold apps — see Disks above' : 'plugged in but not mounted — its apps (if any) are hidden until it is mounted'}</span>
          </span>
          {!needsFormat(d.fsType) && (
          <button
            className="btn small"
            disabled={busyDevice !== null}
            onClick={() => mount(d.name)}
            aria-label={busyDevice === d.name ? `Mounting ${d.label ?? d.name}` : `Mount to see its apps: ${d.label ?? d.name}`}
            aria-busy={busyDevice === d.name}
          >
            {busyDevice === d.name ? (
              <>
                <span className="spin" aria-hidden="true" /> Mounting…
              </>
            ) : (
              'Mount to see its apps'
            )}
          </button>
          )}
        </li>
      ))}
      {fresh.map((a) => (
        <li key={a.home} className="row between wrap">
          <span>
            <strong>{a.displayName}</strong> <span className="muted small">· {a.drive} · {a.home}</span>
            {a.error && <span className="error"> · {a.error}</span>}
          </span>
          {adopting === a.home ? (
            <div className="row wrap">
              {a.permissions?.length ? (
                <fieldset className="permissions">
                  <legend>This app asks to</legend>
                  <ul className="plain">
                    {a.permissions.map((x) => (
                      <li key={`${x.service}-${x.permission}`}>
                        {x.label} <span className="muted small">· {x.service}</span>
                      </li>
                    ))}
                  </ul>
                  {a.permissions.some((x) => x.permission === 'gpu') && <p className="small muted">It uses the graphics card this machine offers (Settings → Machine and updates), or the CPU when there is none.</p>}
                  <label className="row small">
                    <input type="checkbox" checked={accepted} onChange={(e) => setAccepted(e.target.checked)} /> Allow {a.displayName} to do this
                  </label>
                </fieldset>
              ) : null}
              <input value={pass} onChange={(e) => setPass(e.target.value)} type="password" autoComplete="off" placeholder="App passphrase" aria-label={`Passphrase for ${a.displayName}`} />
              <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Name (optional)" aria-label={`Name for adopted ${a.displayName}`} />
              <button
                className="btn small primary"
                disabled={!pass || (Boolean(a.permissions?.length) && !accepted)}
                title={a.permissions?.length && !accepted ? 'Allow the permissions first' : undefined}
                onClick={() => {
                  setError(null);
                  void api
                    .adoptFoundApp(a.home, pass, name.trim() || undefined, Boolean(a.permissions?.length) && accepted)
                    .then(() => api.foundApps().then(setApps, (e: Error) => setError(e.message)))
                    .catch((e: Error) => setError(e.message))
                    .finally(() => {
                      setAdopting(null);
                      setPass('');
                      setName('');
                      setAccepted(false);
                    });
                }}
              >
                Adopt
              </button>
              <button className="btn small ghost" onClick={() => setAdopting(null)}>
                Cancel
              </button>
            </div>
          ) : (
            <button className="btn small" onClick={() => (setAccepted(false), setAdopting(a.home))} aria-label={`Adopt ${a.displayName}`}>
              Adopt…
            </button>
          )}
        </li>
      ))}
    </ul>
  );
}

const needsFormat = (fsType: string | null): boolean => !!fsType && !['ext4', 'ext3', 'ext2', 'xfs', 'btrfs', 'zfs', 'f2fs', 'apfs', 'hfs'].includes(fsType.toLowerCase());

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
    <button className="btn small danger" disabled={busy} onClick={() => (setMore(false), setConfirm(true))} aria-label={formatting ? `Formatting ${name}` : `Format ${name} as ext4`} aria-busy={formatting}>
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

export function Storage() {
  const [s, setS] = useState<HostStorageDto | null>(null);
  const [usage, setUsage] = useState<StorageUsageDto | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [browsing, setBrowsing] = useState(false);
  const [busyDevice, setBusyDevice] = useState<string | null>(null);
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
    api.formatDevice(name).then(
      () => watchFormat(name),
      (e: Error) => {
        setBusyDevice(null);
        setError(e.message);
      },
    );
  };
  return (
    <>
      <section className="card" aria-labelledby="page-h">
        <p className="muted small">Where your apps keep big data. Point an app at a folder on any disk when you install it.</p>
        {error && <p className="error">{error}</p>}
        {s?.storagePolicy && (
          <div className="stack" role="group" aria-label="Removable-drive behaviour">
            <label className="row">
              <input
                type="checkbox"
                checked={s.storagePolicy.autoMount}
                onChange={(e) => {
                  const next = { autoMount: e.target.checked };
                  setS((cur) => (cur ? { ...cur, storagePolicy: { ...cur.storagePolicy, ...next } } : cur));
                  void api.setStoragePolicy(next).then(
                    (p) => setS((cur) => (cur ? { ...cur, storagePolicy: p } : cur)),
                    (err: Error) => setError(err.message),
                  );
                }}
              />
              <span className="muted small">Mount drives automatically when plugged in</span>
            </label>
            <label className="row">
              <input
                type="checkbox"
                checked={s.storagePolicy.autoStart}
                onChange={(e) => {
                  const next = { autoStart: e.target.checked };
                  setS((cur) => (cur ? { ...cur, storagePolicy: { ...cur.storagePolicy, ...next } } : cur));
                  void api.setStoragePolicy(next).then(
                    (p) => setS((cur) => (cur ? { ...cur, storagePolicy: p } : cur)),
                    (err: Error) => setError(err.message),
                  );
                }}
              />
              <span className="muted small">Start apps again when their drive comes back</span>
            </label>
          </div>
        )}
        <ul className="plain disks">
          {s?.mounts.map((m) => {
            const pct = m.totalBytes && m.usedBytes !== null ? Math.round((m.usedBytes / m.totalBytes) * 100) : null;
            return (
              <li key={m.mountpoint} className="disk">
                <div className="row between wrap">
                  <strong>{m.label}</strong>
                  <span className="muted small">
                    {m.mountpoint} · {m.fsType}
                    {m.writable ? '' : ' · Harbor cannot create folders here'}
                  </span>
                </div>
                {pct !== null && (
                  <>
                    <div className="bar" aria-hidden="true">
                      <span className={pct > 90 ? 'hot' : pct > 75 ? 'warm' : ''} style={{ width: `${pct}%` }} />
                    </div>
                    <span className="muted small">
                      {fmtBytes(m.totalBytes! - m.usedBytes!)} free of {fmtBytes(m.totalBytes!)}
                    </span>
                  </>
                )}
              </li>
            );
          })}
          {s && s.mounts.length === 0 && s.devices.length === 0 && <li className="muted small">No disks detected.</li>}
          {s && s.devices.length > 0 && (
            <li className="muted small" aria-hidden="true">
              Removable
            </li>
          )}
          {s?.devices.map((d) => (
            <li key={d.device} className="disk">
              <div className="row between wrap">
                <strong>{d.label ?? d.name}</strong>
                <span className="muted small">
                  {d.mounted && d.mountpoint ? `${d.mountpoint} · ` : 'Not mounted · '}
                  {d.size}
                  {d.fsType ? ` · ${d.fsType}` : ''}
                  {d.fsType && !['ext4', 'ext3', 'ext2', 'xfs', 'btrfs', 'zfs', 'f2fs'].includes(d.fsType.toLowerCase()) && (
                    <> · needs formatting as ext4 before it can hold apps</>
                  )}
                </span>
              </div>
              {d.attention === 'foreign' && (
                <p className="warn small">Mounted by your desktop at {d.mountpoint}, where Harbor cannot write, so apps cannot use it.</p>
              )}
              <div className="row wrap">
                {d.attention === 'foreign' && (
                  <button className="btn small primary" disabled={busyDevice !== null} onClick={() => takeover(d.name)} aria-label={busyDevice === d.name ? `Taking over ${d.label ?? d.name}` : `Let Harbor manage ${d.label ?? d.name}`} aria-busy={busyDevice === d.name}>
                    {busyDevice === d.name ? (
                      <>
                        <span className="spin" aria-hidden="true" /> Taking over…
                      </>
                    ) : (
                      `Let Harbor manage ${d.label ?? d.name}`
                    )}
                  </button>
                )}
                {d.mounted && d.mountpoint ? (
                  <button
                    className="btn small"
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
                ) : d.fsType && !['ext4', 'ext3', 'ext2', 'xfs', 'btrfs', 'zfs', 'f2fs'].includes(d.fsType.toLowerCase()) ? (
                  // A wrong-filesystem drive can never hold an app even once
                  // mounted: Mount would only dead-end, so offer Format first.
                  <span className="muted small">This drive is {d.fsType}, which can&apos;t hold apps — format it as ext4 first.</span>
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
                <FormatDriveButton d={d} busy={busyDevice !== null} formatting={busyDevice === d.name} onFormat={() => format(d.name)} />
                {busyDevice === d.name && <span className="muted small" role="status">Working…</span>}
              </div>
            </li>
          ))}
        </ul>
      </section>
      <section className="card" aria-labelledby="found-h">
        <h2 id="found-h">Found apps</h2>
        <FoundApps />
      </section>
      <section className="card" aria-labelledby="df-h">
        <h2 id="df-h">Harbor data folder</h2>
        {s && (
          <p>
            <code className="path">{s.dataFolder.path}</code>{' '}
            {s.dataFolder.exists ? (s.dataFolder.writable ? <Pill tone="ok">ready</Pill> : <Pill tone="warn">exists, Harbor cannot write</Pill>) : <Pill tone="muted">created on first use</Pill>}
          </p>
        )}
        <p className="muted small">Harbor can create folders here (for example “Photos” for Immich). Elsewhere, folders must already exist. Harbor never deletes folders.</p>
        <button className="btn" onClick={() => setBrowsing(true)}>
          Browse and create folders…
        </button>
        {browsing && <FolderPicker title="Folders" hint="Browse your disks. Create folders inside the Harbor data folder or anywhere the harbor account may write." onClose={() => setBrowsing(false)} onPick={() => setBrowsing(false)} />}
      </section>
      <section className="card" aria-labelledby="appspace-h">
        <h2 id="appspace-h">Space used by apps</h2>
        {!usage && <p className="muted small">Sizes are unavailable right now (Docker may be busy or down).</p>}
        {usage && usage.apps.length === 0 && <p className="muted small">No app keeps data in managed volumes yet.</p>}
        <ul className="plain">
          {usage?.apps.map((a) => (
            <li key={a.instanceId} className="row between wrap">
              <span>{a.name}</span>
              <span className="muted small" title={a.volumes.map((v) => `${v.id}: ${fmtBytes(v.sizeBytes)}`).join(' · ')}>
                {fmtBytes(a.totalBytes)}
                {a.volumes.length > 1 ? ` in ${a.volumes.length} volumes` : ''}
              </span>
            </li>
          ))}
        </ul>
        {usage && usage.unownedBytes > 0 && <p className="muted small">Other Docker volumes not managed by Harbor use {fmtBytes(usage.unownedBytes)}.</p>}
      </section>
      <section className="card" aria-labelledby="inuse-h">
        <h2 id="inuse-h">Folders used by apps</h2>
        {s && s.inUse.length === 0 && <p className="muted small">No app uses a folder of yours yet; they all keep data in managed volumes.</p>}
        <ul className="plain">
          {s?.inUse.map((f) => (
            <li key={`${f.instanceId}-${f.path}`} className="row between wrap">
              <span>
                <code className="path">{f.path}</code> <span className="muted small">{f.readOnly ? 'read-only' : 'read-write'}</span>
              </span>
              <span className="muted small">
                {f.instanceName} · {f.purpose}
              </span>
            </li>
          ))}
        </ul>
      </section>
    </>
  );
}
