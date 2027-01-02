import { useEffect, useRef, useState } from 'react';
import { expectRestart } from '../../connection';
import { takeHarborUpdateRequest } from '../../harbor-update';
import type { SelfUpdateStatusDto, SystemHostDto } from '../../../../../src/contracts/api';
import { ApiError, api, isNoAnswer } from '../../../api';
import { Dialog } from '../../components';
import { Tools } from '../Tools';
import { fmtBytes, fmtUptime } from '../../format';
import { gpuMachineText, gpuProblem } from '../../gpu-text';
import { Technical } from '../../help';
import { GoRow, InfoRow, RowGroup, SwitchRow, type Dot } from '../../rows';
import { whenText } from '../../settings-values';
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
          if (s.applying && updateLine(s.applying, s.current).running) expectRestart('update');
          else if (!s.waiting) {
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
  const apply = async (anyway = false) => {
    setConfirm(false);
    setBusy(true);
    setMsg(null);
    try {
      const s = await api.selfUpdateApply(anyway);
      setSt(s);
      if (!s.waiting) expectRestart('update');
      setWatching(true);
      void c.refresh(); // the other pages know at once that it runs, or waits
    } catch (e) {
      setMsg(e instanceof ApiError ? `${e.message}. ${e.nextAction}` : String(e));
    } finally {
      setBusy(false);
    }
  };
  const notAfterAll = async () => {
    setBusy(true);
    setMsg(null);
    try {
      setSt(await api.selfUpdateCancel());
      void c.refresh();
    } catch (e) {
      setMsg(e instanceof ApiError ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  if (!st) return null;
  const waiting = st.waiting ?? null;
  const line = st.applying && !waiting ? updateLine(st.applying, st.current) : null;
  const running = line?.running ?? false;
  const update = st.available && st.latest ? st.latest : null;
  const tone: Dot = running || (!update && !st.error && !st.pending && st.checkedAt) ? 'ok' : update || st.error ? 'warn' : 'off';
  return (
    <>
      <InfoRow
        label={`Harbor ${st.current}`}
        dot={tone}
        warn={Boolean(st.error) && !update}
        sub={
          update
            ? `Version ${update.version} is available${update.publishedAt ? ` · released ${new Date(update.publishedAt).toLocaleDateString()}` : ''}`
            : st.pending
              ? `${st.pending}.`
              : st.error
                ? `Could not check for updates: ${st.error}`
                : st.checkedAt
                  ? `Up to date · checked ${whenText(st.checkedAt)}`
                  : 'Not checked yet'
        }
      >
        <button className="btn small" onClick={() => void check()} disabled={busy || running}>
          Check now
        </button>
        {update && !running && !waiting && (
          <button className="btn small primary" onClick={() => setConfirm(true)} disabled={busy}>
            Update Harbor to {update.version}
          </button>
        )}
      </InfoRow>
      {(update?.notes || line || msg || waiting) && (
        <li className="row-more">
          {update?.notes && (
            <details>
              <summary className="muted small">What is new in {update.version}</summary>
              <pre className="code wrap notes">{update.notes}</pre>
              {update.url && (
                <a className="small" href={update.url} target="_blank" rel="noopener noreferrer">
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
          {waiting && (
            <>
              <p className="small" role="status">
                Harbor {waiting.version} waits: {waiting.behind}. It installs by itself when that is done.
              </p>
              <div className="row wrap">
                <button className="btn small" disabled={busy} onClick={() => void notAfterAll()}>
                  Do not update
                </button>
                <button className="btn small danger" disabled={busy} onClick={() => void apply(true)} title="Cuts short what it waits for">
                  Update anyway
                </button>
              </div>
            </>
          )}
        </li>
      )}
      {confirm && !running && !waiting && st.latest && (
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
    </>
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
    <SwitchRow
      label="Update new apps by itself"
      sub="You can change it for each app. If a new version fails, Harbor starts the old one again."
      name="Update new apps by itself"
      checked={on}
      onChange={(want) => {
        setOn(want);
        void api.setUpdatesPolicy(want).catch(() => setOn(!want));
      }}
    />
  );
}

// "3.0 of 8.0 GiB": the unit once when both have the same
function usedOf(used: number, total: number): string {
  const [n, unit] = fmtBytes(used).split(' ');
  return `${fmtBytes(total).endsWith(` ${unit}`) ? n : `${n} ${unit}`} of ${fmtBytes(total)}`;
}

// One number of the machine. The bar repeats it; a word says so when it is high.
function Meter({ name, value, used, href, warm = 75, hot = 90, words = ['High', 'Almost full'] }: { name: string; value: string; used: number | null; href?: string; warm?: number; hot?: number; words?: [string, string] }) {
  const level = used === null || used <= warm ? '' : used > hot ? 'hot' : 'warm';
  const inside = (
    <>
      <span className="meter-name">
        {name}
        {level && <span className="warn"> · {level === 'hot' ? words[1] : words[0]}</span>}
      </span>{' '}
      <span className="meter-now">{value}</span>
      <span className="bar" aria-hidden="true">
        <span className={level} style={{ width: `${used ?? 0}%` }} />
      </span>
    </>
  );
  return <li>{href ? <a href={href}>{inside}</a> : <div>{inside}</div>}</li>;
}

// Machine and updates (until 0.58 two places: Overview and Platform): how it does, updates, what it is, the tools
// behind Harbor, and the power buttons.
export function Machine({ c }: { c: Console }) {
  const m = c.data.metrics;
  const [host, setHost] = useState<SystemHostDto | null>(null);
  const [confirm, setConfirm] = useState<'reboot' | 'poweroff' | null>(null);
  const [powerMsg, setPowerMsg] = useState<string | null>(null);
  const [powerCuts, setPowerCuts] = useState<'reboot' | 'poweroff' | null>(null); // refused because an app is being changed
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
  const [nameError, setNameError] = useState<string | null>(null);
  const saveName = async () => {
    try {
      const sys = await api.setDeviceName(draft.trim() || null);
      c.patchData((d) => ({ ...d, system: sys }));
      setEditing(false);
    } catch (e) {
      setNameError(e instanceof ApiError ? `${e.message}. ${e.nextAction}` : String(e));
    }
  };
  const temp = m?.temperatureC ?? null;
  const os = host ? `${host.os} · ${host.arch}` : m ? `${m.host.os} · ${m.host.arch}` : '—';
  const cpuModel = host?.cpuModel ?? m?.host.cpuModel;
  const gpu = host?.gpu ? gpuMachineText(host.gpu) : null;
  const gpuTrouble = Boolean(host?.gpu && gpuProblem(host.gpu));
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
  const cpu = m ? pct(m.cpu.load1, m.cpu.cores) : null;
  const memory = m ? pct(m.memory.usedBytes, m.memory.totalBytes) : null;
  const disk = m?.disk ? pct(m.disk.usedBytes, m.disk.totalBytes) : null;
  return (
    <div className="set-groups">
      <ul className="meters" aria-label="How the machine is doing">
        <Meter name="Processor" value={cpu === null ? '—' : `${cpu}%`} used={cpu} words={['Busy', 'Very busy']} />
        <Meter name="Memory" value={m ? usedOf(m.memory.usedBytes, m.memory.totalBytes) : '—'} used={memory} />
        <Meter name="Storage" value={m?.disk ? `${fmtBytes(m.disk.totalBytes - m.disk.usedBytes)} free` : '—'} used={disk} href="#/settings/storage" />
        <Meter name="Temperature" value={temp === null ? 'Not known' : `${Math.round(temp)} °C`} used={temp === null ? null : Math.min(100, Math.max(0, Math.round(temp)))} warm={70} hot={85} words={['Warm', 'Hot']} />
      </ul>
      {m && (
        <Technical label="Details of these numbers">
          <dl className="kv" aria-label="Live usage">
            <dt>Processor</dt>
            <dd>
              {m.cpu.cores} cores · load {m.cpu.load1.toFixed(2)} / {m.cpu.load5.toFixed(2)} / {m.cpu.load15.toFixed(2)} (1 / 5 / 15 min)
            </dd>
            <dt>Memory</dt>
            <dd>
              {fmtBytes(m.memory.usedBytes)} used of {fmtBytes(m.memory.totalBytes)} ({memory}%)
            </dd>
            <dt>Storage</dt>
            <dd>{m.disk ? `${fmtBytes(m.disk.usedBytes)} used of ${fmtBytes(m.disk.totalBytes)} on ${m.disk.path}` : 'unknown'}</dd>
            <dt>Apps engine</dt>
            <dd>{m.docker.available ? `Docker ${m.docker.version ?? ''} · ${m.docker.containersRunning} of ${m.docker.containersTotal} containers running` : 'Docker is not reachable'}</dd>
            <dt>Sampled</dt>
            <dd>{new Date(m.sampledAt).toLocaleTimeString()}</dd>
          </dl>
        </Technical>
      )}
      <RowGroup level={2} title="Updates">
        <HarborUpdate c={c} />
        <AutoUpdateDefault />
      </RowGroup>
      <RowGroup level={2} title="This machine">
        <GoRow
          label="Name"
          id="name"
          value={name}
          onGo={() => {
            setDraft(c.data.system?.deviceName ?? '');
            setNameError(null);
            setEditing(true);
          }}
        />
        {c.data.system?.deviceName && <InfoRow label="Hostname" value={hostname} />}
        <InfoRow label="System" value={os} />
        {cpuModel && <InfoRow label="Processor" value={cpuModel} />}
        {/* decision 179: what apps that ask for the graphics card get here */}
        {gpu && (gpuTrouble ? <InfoRow label="Graphics card" sub={gpu} warn /> : <InfoRow label="Graphics card" value={gpu} />)}
        <InfoRow label="On for" value={m ? fmtUptime(m.uptimeSeconds) : '—'} />
      </RowGroup>
      <Tools c={c} />
      <section className="machine-power" aria-label="Power">
        <div className="row wrap">
          <button className="btn" onClick={() => setConfirm('reboot')} disabled={host ? !host.power.available : false}>
            Restart…
          </button>
          <button className="btn" onClick={() => setConfirm('poweroff')} disabled={host ? !host.power.available : false}>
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
      {editing && (
        <Dialog title="Name of this machine" onClose={() => setEditing(false)}>
          <form
            className="stack"
            onSubmit={(e) => {
              e.preventDefault();
              void saveName();
            }}
          >
            <label>
              Name
              <input value={draft} onChange={(e) => setDraft(e.target.value)} maxLength={40} placeholder={hostname} autoFocus />
              <span className="muted small">Harbor shows it in the browser tab and in the codes of your two-factor app. Empty: the hostname, {hostname}.</span>
            </label>
            {nameError && (
              <p className="error small" role="alert">
                {nameError}
              </p>
            )}
            <div className="row end">
              <button className="btn" type="button" onClick={() => setEditing(false)}>
                Cancel
              </button>
              <button className="btn primary" type="submit">
                Save
              </button>
            </div>
          </form>
        </Dialog>
      )}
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
    </div>
  );
}
