import { useCallback, useEffect, useState } from 'react';
import type { HostStorageDto } from '../../../../src/contracts/api';
import { api } from '../../api';
import { Dialog } from '../components';
import { HomeNotice } from '../HomeNotice';

// Decision 122: drives that need the operator — mounted by the desktop where Harbor cannot write, or
// plugged in but not mounted. One quick fix per drive, a dismiss (until the condition changes) and a
// link to Settings → Storage. Self-polling: the console store does not carry host storage.
export function DrivesNotice() {
  const [devices, setDevices] = useState<HostStorageDto['devices']>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [all, setAll] = useState(false);
  const load = useCallback(() => {
    api.hostStorage().then(
      (s) => setDevices(s.devices),
      () => {},
    );
  }, []);
  useEffect(() => {
    load();
    const t = setInterval(load, 10_000);
    return () => clearInterval(t);
  }, [load]);
  const shown = devices.filter((d) => d.attention && !d.dismissed);
  if (!shown.length) return null;
  const fix = (d: HostStorageDto['devices'][number]) => {
    setBusy(d.name);
    setError(null);
    (d.attention === 'foreign' ? api.takeoverDevice(d.name) : api.mountDevice(d.name)).then(
      () => {
        let tries = 0;
        const t = setInterval(() => {
          tries += 1;
          api.deviceStatus(d.name).then(
            (st) => {
              if (st.state === 'mounted' || st.state === 'failed' || tries >= 20) {
                clearInterval(t);
                setBusy(null);
                if (st.state === 'failed') setError(st.message);
                load();
              }
            },
            () => {
              clearInterval(t);
              setBusy(null);
            },
          );
        }, 1500);
      },
      (e: Error) => {
        setBusy(null);
        setError(e.message);
      },
    );
  };
  type Drive = (typeof shown)[number];
  const nameOf = (d: Drive) => d.label ?? d.name;
  const say = (d: Drive) => (
    <>
      <strong>{nameOf(d)}</strong> — {d.attention === 'foreign' ? `mounted by your desktop at ${d.mountpoint}, where apps cannot use it` : 'plugged in but not mounted'}
    </>
  );
  const answers = (d: Drive) => {
    const does = d.attention === 'foreign' ? `Let Harbor manage ${nameOf(d)}` : `Mount ${nameOf(d)}`;
    return (
      <>
        <button className="btn primary small" disabled={busy !== null} onClick={() => fix(d)} aria-busy={busy === d.name} aria-label={does}>
          {busy === d.name ? (
            <>
              <span className="spin" aria-hidden="true" /> {d.attention === 'foreign' ? 'Taking over…' : 'Mounting…'}
            </>
          ) : d.attention === 'foreign' ? (
            does
          ) : (
            'Mount'
          )}
        </button>
        <button className="btn ghost small" disabled={busy !== null} onClick={() => void api.dismissDevice(d.name).then(load)} aria-label={`Dismiss the notice about ${nameOf(d)}`} title="Hide until this changes">
          ×
        </button>
      </>
    );
  };
  const manage = (
    <a className="small" href="#/settings/storage">
      Manage drives
    </a>
  );
  const problem = error && (
    <p className="error small" role="alert">
      {error}
    </p>
  );
  const one = shown.length === 1 ? shown[0]! : null;
  const title = one ? 'A drive needs attention' : `${shown.length} drives need attention`;
  return (
    <>
      <HomeNotice
        title={title}
        actions={
          <>
            {manage}
            {one ? (
              answers(one)
            ) : (
              <button className="btn primary small" onClick={() => setAll(true)}>
                Show them
              </button>
            )}
          </>
        }
      >
        <p className="small">{one ? say(one) : shown.map(nameOf).join(', ')}</p>
        {!all && problem}
      </HomeNotice>
      {all && (
        <Dialog title={title} onClose={() => setAll(false)}>
          {problem}
          <ul className="plain need-list">
            {shown.map((d) => (
              <li key={d.name} className="row between wrap">
                <span>{say(d)}</span>
                <span className="row">{answers(d)}</span>
              </li>
            ))}
          </ul>
        </Dialog>
      )}
    </>
  );
}
