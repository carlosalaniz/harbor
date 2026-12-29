import { useEffect, useRef, useState } from 'react';
import { expectRestart } from '../../connection';
import { takeHarborUpdateRequest } from '../../harbor-update';
import { type SectionId } from '../../places';
import type { SelfUpdateStatusDto, SystemHostDto } from '../../../../../src/contracts/api';
import { ApiError, api, isNoAnswer } from '../../../api';
import { Dialog, Pill } from '../../components';
import { Tools } from '../Tools';
import { PencilIcon } from '../../icons';
import { fmtBytes, fmtUptime } from '../../format';
import { gpuMachineText } from '../../gpu-text';
import type { Console } from '../../store';
import { updateLine } from '../../self-update-text.js';

// Harbor updating itself: newest GitHub release, one button, progress that survives the daemon's restart.
// It leads its page, right after the numbers of the machine.
/** Harbor refused because an app is in the middle of a change (REL-8): the person may still go ahead. */
const cutsAnApp = (e: unknown): boolean => e instanceof ApiError && e.code === 'BUSY' && !!e.operationId;

function HarborUpdate({ c }: { c: Console }) {
  const initial = c.data.system?.update ?? null;
  const [st, setSt] = useState<SelfUpdateStatusDto | null>(initial);
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);
  useEffect(() => {
    const take = () => {
      if (takeHarborUpdateRequest()) setConfirm(true);
    };
    take();
    window.addEventListener('harbor:update-now', take);
    return () => window.removeEventListener('harbor:update-now', take);
  }, []);
  const [msg, setMsg] = useState<string | null>(null);
  const [watching, setWatching] = useState(false);
  useEffect(() => {
    if (!watching) setSt(c.data.system?.update ?? null);
  }, [c.data.system, watching]);
  // while an update runs the daemon restarts: poll gently and forgive errors until it is back
  useEffect(() => {
    if (!watching) return;
    const t = setInterval(() => {
      api
        .selfUpdate()
        .then((s) => {
          setSt(s);
          if (s.applying && !updateLine(s.applying, s.current).running) {
            setWatching(false);
            void c.refresh();
          }
        })
        .catch(() => undefined);
    }, 3000);
    return () => clearInterval(t);
  }, [watching, c]);
  const check = async () => {
    setBusy(true);
    setMsg(null);
    try {
      setSt(await api.selfUpdateCheck());
    } catch (e) {
      setMsg(e instanceof ApiError ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  const [cuts, setCuts] = useState(false); // refused because an app is being changed: offer to go ahead
  const apply = async (anyway = false) => {
    setConfirm(false);
    setBusy(true);
    setMsg(null);
    setCuts(false);
    try {
      setSt(await api.selfUpdateApply(anyway));
      expectRestart('update');
      setWatching(true);
    } catch (e) {
      setCuts(cutsAnApp(e));
      setMsg(e instanceof ApiError ? `${e.message}. ${e.nextAction}` : String(e));
    } finally {
      setBusy(false);
    }
  };
  if (!st) return null;
  const line = st.applying ? updateLine(st.applying, st.current) : null;
  const running = line?.running ?? false;
  return (
    <section className={`card harbor-update ${st.available ? 'attention-soft' : ''}`} aria-labelledby="hu-h">
      <div className="row between wrap">
        <div>
          <h2 id="hu-h">Harbor {st.current}</h2>
          <p className="muted small">
            {st.available && st.latest
              ? `Version ${st.latest.version} is available${st.latest.publishedAt ? ` (released ${new Date(st.latest.publishedAt).toLocaleDateString()})` : ''}.`
              : st.pending
                ? `${st.pending}.`
                : st.error
                  ? `Could not check for updates: ${st.error}`
                  : st.checkedAt
                    ? `Up to date · checked ${new Date(st.checkedAt).toLocaleTimeString()}`
                    : 'Not checked yet.'}
          </p>
        </div>
        <div className="row wrap">
          <button className="btn" onClick={() => void check()} disabled={busy || Boolean(running)}>
            Check now
          </button>
          {st.available && !running && (
            <button className="btn primary" onClick={() => setConfirm(true)} disabled={busy}>
              Update Harbor to {st.latest?.version}
            </button>
          )}
        </div>
      </div>
      {st.available && st.latest?.notes && (
        <details>
          <summary className="muted small">What is new in {st.latest.version}</summary>
          <pre className="code wrap notes">{st.latest.notes}</pre>
          {st.latest.url && (
            <a className="small" href={st.latest.url} target="_blank" rel="noopener noreferrer">
              Release page ↗
            </a>
          )}
        </details>
      )}
      {line && (
        <div className={`small ${line.tone}`} role="status">
          {line.running ? <progress aria-label="update progress" /> : null}
          {line.text}
          {line.details ? (
            <details>
              <summary>What the machine said</summary>
              <p className="muted">{line.details}</p>
            </details>
          ) : null}
        </div>
      )}
      {msg && (
        <p className="error small" role="alert">
          {msg}
        </p>
      )}
      {cuts && (
        <button className="btn danger" disabled={busy} onClick={() => void apply(true)}>
          Update anyway
        </button>
      )}
      {confirm && st.latest && (
        <Dialog title={`Update Harbor to ${st.latest.version}?`} onClose={() => setConfirm(false)}>
          <p>Harbor downloads the release from GitHub, verifies its checksum, installs it and restarts. Your apps keep running; the console is unavailable for about a minute. The database is migrated automatically.</p>
          <div className="row end">
            <button className="btn" onClick={() => setConfirm(false)}>
              Cancel
            </button>
            <button className="btn primary" onClick={() => void apply()}>
              Update now
            </button>
          </div>
        </Dialog>
      )}
    </section>
  );
}

// Global default for app auto-updates (decision 78): applies to newly installed apps; per-app toggles win.
function AutoUpdateDefault() {
  const [on, setOn] = useState<boolean | null>(null);
  useEffect(() => {
    api.updatesPolicy().then((p) => setOn(p.autoDefault), () => setOn(null));
  }, []);
  if (on === null) return null;
  return (
    <label className="row auto-upd">
      <input
        type="checkbox"
        checked={on}
        onChange={(e) => {
          setOn(e.target.checked);
          void api.setUpdatesPolicy(e.target.checked).catch(() => setOn(!e.target.checked));
        }}
      />
      <span className="muted small">Turn on automatic updates for newly installed apps (each app can be changed on its page; if a new version fails, Harbor starts the old one again)</span>
    </label>
  );
}

// "3.0 of 8.0 GiB": the unit once when both have the same
function usedOf(used: number, total: number): string {
  const [n, unit] = fmtBytes(used).split(' ');
  return `${fmtBytes(total).endsWith(` ${unit}`) ? n : `${n} ${unit}`} of ${fmtBytes(total)}`;
}

// Machine and updates (until 0.58 two places: Overview and Platform): how it does, updates, what it is, the tools
// behind Harbor, and the power buttons.
export function Machine({ c, go }: { c: Console; go: (s: SectionId) => void }) {
  const m = c.data.metrics;
  const [host, setHost] = useState<SystemHostDto | null>(null);
  const [confirm, setConfirm] = useState<'reboot' | 'poweroff' | null>(null);
  const [powerMsg, setPowerMsg] = useState<string | null>(null);
  const [powerCuts, setPowerCuts] = useState<'reboot' | 'poweroff' | null>(null); // refused because an app is being changed
  const [live, setLive] = useState(false);
  const wasDown = useRef(false);
  useEffect(() => {
    if (wasDown.current && !c.down) setPowerMsg(null); // it is back
    wasDown.current = c.down;
  }, [c.down]);
  useEffect(() => {
    api.systemHost().then(setHost, () => setHost(null));
  }, []);
  const pct = (used: number, total: number) => (total ? Math.min(100, Math.round((used / total) * 100)) : 0);
  const hostname = host?.hostname ?? m?.host.hostname ?? 'this machine';
  const name = c.data.system?.deviceName ?? hostname;
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const saveName = async () => {
    const sys = await api.setDeviceName(draft.trim() || null).catch(() => null);
    if (sys) c.patchData((d) => ({ ...d, system: sys }));
    setEditing(false);
  };
  const temp = m?.temperatureC ?? null;
  const tempTone = temp === null ? 'muted' : temp < 70 ? 'ok' : temp < 85 ? 'warn' : 'bad';
  const doPower = async (a: 'reboot' | 'poweroff', anyway = false) => {
    setConfirm(null);
    setPowerCuts(null);
    try {
      expectRestart(a); // before the answer: the machine can be gone first
      await api.power(a, anyway);
      setPowerMsg(a === 'reboot' ? 'Restarting… this page will reconnect when Harbor is back (usually under a minute).' : 'Shutting down. Turn the machine back on to use Harbor again.');
    } catch (e) {
      if (isNoAnswer(e)) return; // it went down: the line at the top says so
      expectRestart(null);
      setPowerCuts(cutsAnApp(e) ? a : null);
      setPowerMsg(e instanceof ApiError ? `${e.message}. ${e.nextAction}` : String(e));
    }
  };
  return (
    <>
      <div className="vitals">
        <button className="card vital" onClick={() => setLive((v) => !v)} aria-expanded={live}>
          <span className="meter-label">Processor</span>{' '}
          <span className="meter-value">{m ? `${pct(m.cpu.load1, m.cpu.cores)}%` : '—'}</span>
          <span className="bar" aria-hidden="true">
            <span className={m && pct(m.cpu.load1, m.cpu.cores) > 90 ? 'hot' : ''} style={{ width: `${m ? pct(m.cpu.load1, m.cpu.cores) : 0}%` }} />
          </span>
          <span className="muted small">{live ? 'Hide details' : 'Details'}</span>
        </button>
        <div className="card vital">
          <span className="meter-label">Memory</span>
          <span className="meter-value">
            {m ? usedOf(m.memory.usedBytes, m.memory.totalBytes) : '—'}
          </span>
          <span className="bar" aria-hidden="true">
            <span className={m && pct(m.memory.usedBytes, m.memory.totalBytes) > 90 ? 'hot' : ''} style={{ width: `${m ? pct(m.memory.usedBytes, m.memory.totalBytes) : 0}%` }} />
          </span>
        </div>
        <button className="card vital" onClick={() => go('storage')}>
          <span className="meter-label">Storage</span>{' '}
          <span className="meter-value">
            {m?.disk ? `${fmtBytes(m.disk.totalBytes - m.disk.usedBytes)} free` : '—'}
          </span>
          <span className="bar" aria-hidden="true">
            <span className={m?.disk && pct(m.disk.usedBytes, m.disk.totalBytes) > 90 ? 'hot' : ''} style={{ width: `${m?.disk ? pct(m.disk.usedBytes, m.disk.totalBytes) : 0}%` }} />
          </span>
        </button>
        <div className="card vital">
          <span className="meter-label">Temperature</span>
          <span className="meter-value">{temp === null ? 'n/a' : `${Math.round(temp)}°C`}</span>
          <span className="row">
            <Pill tone={tempTone}>
              <span className="dot" aria-hidden="true" />
              {temp === null ? 'Not reported' : temp < 70 ? 'Optimal' : temp < 85 ? 'Warm' : 'Hot'}
            </Pill>
          </span>
        </div>
      </div>
      {live && m && (
        <section className="card" aria-label="Live usage">
          <dl className="kv">
            <dt>Processor</dt>
            <dd>
              {m.cpu.cores} cores · load {m.cpu.load1.toFixed(2)} / {m.cpu.load5.toFixed(2)} / {m.cpu.load15.toFixed(2)} (1 / 5 / 15 min)
            </dd>
            <dt>Memory</dt>
            <dd>
              {fmtBytes(m.memory.usedBytes)} used of {fmtBytes(m.memory.totalBytes)} ({pct(m.memory.usedBytes, m.memory.totalBytes)}%)
            </dd>
            <dt>Storage</dt>
            <dd>{m.disk ? `${fmtBytes(m.disk.usedBytes)} used of ${fmtBytes(m.disk.totalBytes)} on ${m.disk.path}` : 'unknown'}</dd>
            <dt>Apps engine</dt>
            <dd>{m.docker.available ? `Docker ${m.docker.version ?? ''} · ${m.docker.containersRunning} of ${m.docker.containersTotal} containers running` : 'Docker is not reachable'}</dd>
            <dt>Sampled</dt>
            <dd>{new Date(m.sampledAt).toLocaleTimeString()}</dd>
          </dl>
        </section>
      )}
      <HarborUpdate c={c} />
      <section className="card" aria-labelledby="au-h">
        <h2 id="au-h">App updates</h2>
        <AutoUpdateDefault />
      </section>
      <section className="card" aria-labelledby="dev-h">
        <h2 id="dev-h">This machine</h2>
        <dl className="kv">
          <dt>Name</dt>
          <dd>
            {editing ? (
              <form
                className="row wrap"
                onSubmit={(e) => {
                  e.preventDefault();
                  void saveName();
                }}
              >
                <input value={draft} onChange={(e) => setDraft(e.target.value)} maxLength={40} placeholder={hostname} aria-label="Device name" autoFocus />
                <button className="btn primary" type="submit">
                  Save
                </button>
                <button className="btn ghost" type="button" onClick={() => setEditing(false)}>
                  Cancel
                </button>
              </form>
            ) : (
              <>
                {name}{' '}
                <button
                  className="btn ghost icon rename"
                  onClick={() => {
                    setDraft(c.data.system?.deviceName ?? '');
                    setEditing(true);
                  }}
                  aria-label="Rename this machine"
                  title="Rename"
                >
                  <PencilIcon />
                </button>
              </>
            )}
          </dd>
          {c.data.system?.deviceName && (
            <>
              <dt>Hostname</dt>
              <dd>{hostname}</dd>
            </>
          )}
          <dt>Running on</dt>
          <dd>
            {host ? `${host.os} · ${host.arch}` : m ? `${m.host.os} · ${m.host.arch}` : '—'}
            {(host?.cpuModel ?? m?.host.cpuModel) ? <span className="muted"> · {host?.cpuModel ?? m?.host.cpuModel}</span> : null}
          </dd>
          {host?.gpu && (
            // decision 179: what apps that ask for the graphics card get here
            <>
              <dt>Graphics card</dt>
              <dd>
                {gpuMachineText(host.gpu)}
              </dd>
            </>
          )}
          <dt>Up for</dt>
          <dd>{m ? fmtUptime(m.uptimeSeconds) : '—'}</dd>
        </dl>
      </section>
      <Tools c={c} />
      <section className="machine-power" aria-label="Power">
        <div className="row wrap">
          <button className="btn" onClick={() => setConfirm('reboot')} disabled={host ? !host.power.available : false}>
            Restart…
          </button>
          <button className="btn danger" onClick={() => setConfirm('poweroff')} disabled={host ? !host.power.available : false}>
            Shut down…
          </button>
        </div>
        {host && !host.power.available && <p className="muted small">{host.power.note ?? 'Harbor cannot restart this machine from here.'}</p>}
        {powerMsg && (
          <p className="notice small" role="status">
            {powerMsg}
          </p>
        )}
        {powerCuts && (
          <button className="btn danger" onClick={() => void doPower(powerCuts, true)}>
            {powerCuts === 'reboot' ? 'Restart anyway' : 'Shut down anyway'}
          </button>
        )}
      </section>
      {confirm && (
        <Dialog title={confirm === 'reboot' ? 'Restart this machine?' : 'Shut down this machine?'} onClose={() => setConfirm(null)}>
          <p>{confirm === 'reboot' ? 'Apps stop while the machine restarts. Your encrypted apps stay locked until you log in to Harbor again. This page reconnects when Harbor is up.' : 'Everything stops. You will need to turn the machine on again yourself (its power button, or your provider’s console) before Harbor is back. Your encrypted apps stay locked until you log in to Harbor again.'}</p>
          <div className="row end">
            <button className="btn" onClick={() => setConfirm(null)}>
              Cancel
            </button>
            <button className={`btn ${confirm === 'reboot' ? 'primary' : 'danger'}`} onClick={() => void doPower(confirm)}>
              {confirm === 'reboot' ? 'Restart now' : 'Shut down now'}
            </button>
          </div>
        </Dialog>
      )}
    </>
  );
}
