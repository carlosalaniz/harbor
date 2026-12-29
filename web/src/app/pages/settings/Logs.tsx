import { useCallback, useEffect, useState } from 'react';
import type { InstanceLogsDto, LogsDto } from '../../../../../src/contracts/api';
import { api } from '../../../api';
import { Copy, appLabel } from '../../components';
import type { Console } from '../../store';

// Logs: Harbor's own log and each app's container logs, copyable.
export function Troubleshoot({ c }: { c: Console }) {
  const apps = c.data.instances.filter((i) => i.installState !== 'retained');
  const [target, setTarget] = useState<string>('harbor');
  const [lines, setLines] = useState(300);
  const [text, setText] = useState<string>('');
  const [source, setSource] = useState<string>('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(async () => {
    setBusy(true);
    setError(null);
    try {
      if (target === 'harbor') {
        const r: LogsDto = await api.harborLogs(lines);
        setText(r.lines.join('\n'));
        setSource(r.source === 'journal' ? 'systemd journal' : 'daemon memory (since the last start)');
      } else {
        const r: InstanceLogsDto = await api.instanceLogs(target, lines);
        setText(r.containers.map((k) => `== ${k.service} (${k.name})\n${k.lines.join('\n') || '(no output)'}`).join('\n\n') || 'No containers recorded for this app.');
        setSource('docker logs');
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }, [target, lines]);
  useEffect(() => {
    void load();
  }, [load]);
  return (
    <>
      <section className="card" aria-labelledby="page-h">
        <div className="row between wrap">
          <div>
            <p className="muted small">When something misbehaves, this is where it says why. Copy and share when asking for help; the lines contain no passwords.</p>
          </div>
          <div className="row wrap">
            <select value={target} onChange={(e) => setTarget(e.target.value)} aria-label="Log source">
              <option value="harbor">Harbor itself</option>
              {apps.map((i) => (
                <option key={i.id} value={i.id}>
                  {appLabel(i)}
                </option>
              ))}
            </select>
            <select value={lines} onChange={(e) => setLines(Number(e.target.value))} aria-label="How many lines">
              <option value={100}>last 100</option>
              <option value={300}>last 300</option>
              <option value={1000}>last 1000</option>
            </select>
            <button className="btn" onClick={() => void load()} disabled={busy}>
              {busy ? 'Loading…' : 'Refresh'}
            </button>
            <Copy text={text} />
          </div>
        </div>
        {error && (
          <p className="error small" role="alert">
            {error}
          </p>
        )}
        <pre className="code logbox" role="region" aria-label="Log output" tabIndex={0}>
          {text || (busy ? '' : '(nothing yet)')}
        </pre>
        <p className="muted small">Source: {source || '—'}</p>
      </section>
      <section className="card" aria-labelledby="engine-h">
        <h2 id="engine-h">Apps engine</h2>
        <dl className="kv">
          <dt>Docker</dt>
          <dd>{c.data.system?.docker.available ? `online · ${c.data.system.docker.version ?? ''}` : `offline${c.data.system?.docker.error ? ` · ${c.data.system.docker.error}` : ''}`}</dd>
          <dt>Containers</dt>
          <dd>{c.data.metrics ? `${c.data.metrics.docker.containersRunning} of ${c.data.metrics.docker.containersTotal} running` : '—'}</dd>
          <dt>Harbor</dt>
          <dd>
            {c.data.system?.version ?? '—'} · installation <code>{c.data.system?.installationId.slice(0, 8) ?? '—'}</code>
          </dd>
        </dl>
      </section>
    </>
  );
}
