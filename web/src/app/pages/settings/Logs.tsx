import { useCallback, useEffect, useState } from 'react';
import { api } from '../../../api';
import { appLabel, copyText } from '../../components';
import { Technical } from '../../help';
import type { Console } from '../../store';
import { SubPage } from '../../SubPage';
import { Say, errText, type PageHead } from './parts';

const LINES = [100, 300, 1000];

// A row that is one of several: the value at its end is the browser's own list.
function SelectRow({ label, value, options, onChange }: { label: string; value: string; options: [value: string, text: string][]; onChange: (v: string) => void }) {
  return (
    <li>
      <label className="set-row select-row">
        <span className="set-name">{label}</span>
        <select value={value} onChange={(e) => onChange(e.target.value)} aria-label={label}>
          {options.map(([v, text]) => (
            <option key={v} value={v}>
              {text}
            </option>
          ))}
        </select>
        <span className="chevron" aria-hidden="true">
          ›
        </span>
      </label>
    </li>
  );
}

// Logs: Harbor's own log and each app's container logs, copyable.
export function Troubleshoot({ c, head }: { c: Console; head: PageHead }) {
  const apps = c.data.instances.filter((i) => i.installState !== 'retained');
  const [target, setTarget] = useState('harbor');
  const [lines, setLines] = useState(300);
  const [log, setLog] = useState<{ text: string; source: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState<boolean | null>(null);
  const load = useCallback(async () => {
    setBusy(true);
    setError(null);
    setCopied(null);
    try {
      if (target === 'harbor') {
        const r = await api.harborLogs(lines);
        setLog({ text: r.lines.join('\n'), source: r.source === 'journal' ? 'systemd journal' : 'daemon memory (since the last start)' });
      } else {
        const r = await api.instanceLogs(target, lines);
        setLog({ text: r.containers.map((k) => `== ${k.service} (${k.name})\n${k.lines.join('\n') || '(no output)'}`).join('\n\n') || 'No containers recorded for this app.', source: 'docker logs' });
      }
    } catch (e) {
      setLog(null); // never the lines of another app under this name
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  }, [target, lines]);
  useEffect(() => void load(), [load]);
  const { system, metrics } = c.data;
  return (
    <SubPage
      {...head}
      lead="Why something did not work. There are no passwords in these lines."
      action={
        <div className="row">
          <button className="btn small" onClick={() => void load()} disabled={busy}>
            {busy ? 'Loading…' : 'Refresh'}
          </button>
          <button className="btn small" disabled={!log?.text} onClick={() => void copyText(log?.text ?? '').then(setCopied)}>
            Copy
          </button>
        </div>
      }
    >
      <ul className="rows logs-page">
        <SelectRow label="From" value={target} options={[['harbor', 'Harbor itself'], ...apps.map((i): [string, string] => [i.id, appLabel(i, apps)])]} onChange={setTarget} />
        <SelectRow label="How many lines" value={String(lines)} options={LINES.map((n) => [String(n), `Last ${n}`])} onChange={(v) => setLines(Number(v))} />
      </ul>
      {error && <Say said={{ tone: 'bad', text: error }} />}
      <p className="visually-hidden" role="status">
        {copied === true ? 'Copied' : ''}
      </p>
      {copied === false && <Say said={{ tone: 'bad', text: 'This browser did not let Harbor copy. Mark the lines and copy them yourself.' }} />}
      <pre className="code logbox" role="region" aria-label="Log output" tabIndex={0}>
        {log ? log.text || '(nothing yet)' : ''}
      </pre>
      <Technical>
        <dl className="kv">
          <dt>These lines are from</dt>
          <dd>{log?.source ?? '—'}</dd>
          <dt>Docker</dt>
          <dd>{system?.docker.available ? `online · ${system.docker.version ?? ''}` : `offline${system?.docker.error ? ` · ${system.docker.error}` : ''}`}</dd>
          <dt>Containers</dt>
          <dd>{metrics ? `${metrics.docker.containersRunning} of ${metrics.docker.containersTotal} running` : '—'}</dd>
          <dt>Harbor</dt>
          <dd>
            {system?.version ?? '—'} · installation <code>{system?.installationId.slice(0, 8) ?? '—'}</code>
          </dd>
        </dl>
      </Technical>
    </SubPage>
  );
}
