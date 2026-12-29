import { Fragment, useState } from 'react';
import type { PlatformToolDto } from '../../../../src/contracts/api';
import { api, ApiError } from '../../api';
import { Dialog } from '../components';
import { fmtTime } from '../format';
import type { Console } from '../store';
import { Technical } from '../help';
import { isRunning, opTitle, whoOf } from '../queue';
import { GoRow, InfoRow, RowGroup } from '../rows';
import { toolFacts, toolRow, toolStatus } from '../tool-text';
import { PageWindow } from '../window';

// decision 183: what runs now and how much waits ("Updating Immich… · 2 waiting")
function queueLine(c: Console): string {
  const active = c.queue.active;
  if (!active.length) return 'nothing running or waiting';
  const running = active.find(isRunning);
  const waiting = active.filter((o) => !isRunning(o)).length;
  const name = (id: string, fallback: string) => whoOf(c.data.instances.find((i) => i.id === id), fallback);
  return [running ? opTitle(running, name(running.instanceId, running.instanceName)) : '', waiting ? `${waiting} waiting` : ''].filter(Boolean).join(' · ');
}

const ADVANCED_ACK_KEY = 'harbor.advanced-tools-ack';
function readAdvancedAck(): boolean {
  try {
    return localStorage.getItem(ADVANCED_ACK_KEY) === '1';
  } catch {
    return false;
  }
}

const BLURB: Record<string, string> = {
  cockpit: 'Operating-system console (services, logs, updates). Log in with an OS account.',
  portainer: 'Docker console with full Docker authority. Has its own admin account.',
};

// The tools behind Harbor, part of Settings → Machine and updates (until 0.58 a page of its own, Platform)
export function Tools({ c }: { c: Console }) {
  const { data } = c;
  const [open, setOpen] = useState(false);
  const docker = data.system?.docker;
  const tool = (id: string) => data.tools.find((t) => t.id === id);
  const [tailscale, proxy] = [tool('tailscale'), tool('proxy')];
  const extra = [tool('cockpit'), tool('portainer')].filter((t): t is PlatformToolDto => Boolean(t));
  const set = extra.filter((t) => t.installationState !== 'not_installed');
  const trouble = extra.map((t) => (t.install?.state === 'failed' ? { value: 'Did not install', warn: true } : toolRow(t))).find((r) => r.warn);
  const experts = trouble ?? (set.length ? { value: set.length === extra.length ? toolRow(set[0]!).value : `${set[0]!.name.split(' ')[0]}: ${toolRow(set[0]!).value.toLowerCase()}`, warn: false } : { value: 'Not set up', warn: false });
  return (
    <>
      <RowGroup level={2} title="Tools behind Harbor">
        <InfoRow label="Docker" warn={docker?.available === false} sub={docker?.available === false ? 'Your apps cannot start or stop until it answers' : 'Runs your apps'} value={!docker ? '…' : docker.available ? 'Works' : <span className="warn">Not answering</span>} />
        {tailscale && <GoRow label="Tailscale" id="tailscale" href="#/publishing/tailscale" {...toolRow(tailscale)} />}
        {proxy && <GoRow label="Internet addresses" id="proxy" href="#/publishing/internet" {...toolRow(proxy)} />}
        {extra.length > 0 && <GoRow label="Cockpit and Portainer" id="experts" sub="System pages for experts" value={experts.value} warn={experts.warn} onGo={() => setOpen(true)} />}
      </RowGroup>
      {data.system && (
        <Technical>
          <dl className="kv">
            <dt>Docker version</dt>
            <dd>{data.system.docker.version ?? '—'}</dd>
            {data.system.docker.error && (
              <>
                <dt>Docker said</dt>
                <dd>{data.system.docker.error}</dd>
              </>
            )}
            <dt>Checked</dt>
            <dd>{fmtTime(data.system.docker.observedAt)}</dd>
            <dt>Queue</dt>
            <dd>{queueLine(c)}</dd>
            <dt>Profile</dt>
            <dd>{data.system.profile}</dd>
            <dt>Installation</dt>
            <dd>
              <code>{data.system.installationId}</code>
            </dd>
          </dl>
          {[tailscale, proxy].map((t) => t && <ToolFacts key={t.id} t={t} title={t.name} />)}
        </Technical>
      )}
      {open && <Experts tools={extra} onClose={() => setOpen(false)} />}
    </>
  );
}

function ToolFacts({ t, title }: { t: PlatformToolDto; title?: string }) {
  return (
    <>
      {title && <h3 className="minor">{title}</h3>}
      {t.note && <p className="small note">{t.note}</p>}
      <dl className="kv">
        {toolFacts(t.facts).map(([k, v]) => (
          <Fragment key={k}>
            <dt>{k}</dt>
            <dd>{v}</dd>
          </Fragment>
        ))}
        {t.mode !== 'absent' && (
          <>
            <dt>Set up by</dt>
            <dd>{t.mode === 'managed' ? 'Harbor' : 'You'}</dd>
          </>
        )}
        <dt>Checked</dt>
        <dd>{fmtTime(t.observedAt)}</dd>
      </dl>
    </>
  );
}

function Experts({ tools, onClose }: { tools: PlatformToolDto[]; onClose: () => void }) {
  const [advanced, setAdvanced] = useState<boolean>(() => readAdvancedAck());
  const ack = () => {
    try {
      localStorage.setItem(ADVANCED_ACK_KEY, '1');
    } catch {
      /* per-browser convenience only; the page still works */
    }
    setAdvanced(true);
  };
  return (
    <PageWindow title="Machine and updates" small page="experts" onBack={onClose} onClose={onClose} list={null}>
      <Dialog title="Cockpit and Portainer" onClose={onClose}>
        <p className="window-lead muted">System pages for experts. They show everything on this machine, and can change it. You do not need them to use Harbor.</p>
        {advanced ? (
          tools.map((t) => <Tool key={t.id} t={t} />)
        ) : (
          <button className="btn" onClick={ack}>
            Show them
          </button>
        )}
      </Dialog>
    </PageWindow>
  );
}

function Tool({ t }: { t: PlatformToolDto }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirm, setConfirm] = useState(false);
  const short = t.name.split(' ')[0]!;
  const installing = t.install && (t.install.state === 'requested' || t.install.state === 'installing');
  const installable = (t.mode === 'absent' || t.installationState === 'not_installed') && !installing;
  const st = toolStatus(t);
  const row = toolRow(t);
  const install = async () => {
    setBusy(true);
    setError(null);
    try {
      await api.installTool(t.id);
    } catch (e) {
      setError(e instanceof ApiError ? `${e.message}. ${e.nextAction}` : String(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className={`expert-tool ${t.id}`} aria-label={t.name}>
      <h3 className="rows-title">{t.name}</h3>
      <ul className="rows">
        <InfoRow label={installing ? 'Installing…' : row.value} dot={installing ? 'off' : st.tone === 'muted' ? 'off' : st.tone} sub={[BLURB[t.id], installing ? '' : st.text].filter(Boolean).join(' ')}>
          {installable && (
            <button className="btn small primary" onClick={() => setConfirm(true)} disabled={busy} aria-label={`Set up ${t.name}`}>
              {busy ? 'Starting…' : `Set up ${short}`}
            </button>
          )}
          {t.browserUrl && t.installationState !== 'not_installed' && (
            <a className="btn small" href={t.browserUrl} target="_blank" rel="noopener noreferrer">
              Open {short} ↗
            </a>
          )}
        </InfoRow>
      </ul>
      {installing && t.install && (
        <p className="small" role="status">
          {t.install.message}
        </p>
      )}
      {t.install?.state === 'failed' && (
        <p className="error small" role="alert">
          Install failed: {t.install.message}
        </p>
      )}
      {error && (
        <p className="error small" role="alert">
          {error}
        </p>
      )}
      <Technical>
        <ToolFacts t={t} />
      </Technical>
      {confirm && (
        <Dialog title={`Set up ${t.name}?`} onClose={() => setConfirm(false)}>
          <p>
            {t.id === 'portainer'
              ? 'Portainer gets full Docker authority (root-equivalent): it can start, stop and delete any container and volume on this machine. Only continue if you understand that.'
              : 'Cockpit is an operating-system console: it can manage services, logs and updates with an OS account. Only continue if you understand that.'}
          </p>
          <div className="row end">
            <button className="btn" onClick={() => setConfirm(false)}>
              Cancel
            </button>
            <button
              className="btn primary"
              onClick={() => {
                setConfirm(false);
                void install();
              }}
            >
              I understand, set it up
            </button>
          </div>
        </Dialog>
      )}
    </section>
  );
}
