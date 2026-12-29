import { useState } from 'react';
import { lazyPage } from '../../lazy-page';
import { Copy, appLabel } from '../../components';
import { Technical } from '../../help';
import { InfoRow } from '../../rows';
import type { Console } from '../../store';
import { SubPage } from '../../SubPage';
import type { PageHead } from './parts';

// xterm.js is a third of the console: it loads with the first terminal
const Terminal = lazyPage(() => import('../../Terminal').then((m) => m.Terminal));

const COMMANDS: [string, string][] = [
  ['harbor list', 'apps, state, addresses, updates'],
  ['harbor install immich', 'install an app'],
  ['harbor install immich --storage library=/srv/harbor/Photos', 'install it with your own folder'],
  ['harbor update immich', 'update to the newest version'],
  ['harbor expose immich --via tailnet', 'open it on your Tailscale network'],
  ['harbor packages add my-app.zip', 'add your own app'],
  ['harbor wallpaper set --on --source wikimedia', 'a new picture every day'],
  ['harbor logs immich', 'what the app wrote down'],
  ['harbor --help', 'every command'],
];

function Line({ text }: { text: string }) {
  return (
    <div className="cmd">
      <pre className="code wrap">{text}</pre>
      <Copy text={text} />
    </div>
  );
}

export function Access({ c, head }: { c: Console; head: PageHead }) {
  const port = c.data.system ? new URL(c.data.system.managementOrigin).port : '18000';
  const apps = c.data.instances.filter((i) => i.installState !== 'retained');
  const appPorts = [...new Set(apps.flatMap((i) => i.endpoints.map((e) => e.hostPort)))].sort((a, b) => a - b);
  const ssh = (ports: number[]) => `ssh ${ports.map((p) => `-L ${p}:127.0.0.1:${p}`).join(' ')} user@this-machine`;
  const [showTerminal, setShowTerminal] = useState(false);
  return (
    <SubPage {...head}>
      <div>
        <ul className="rows">
          <InfoRow label="Terminal in the browser" sub="It closes after 30 minutes without use">
            <button className="btn small" onClick={() => setShowTerminal(!showTerminal)} aria-label={showTerminal ? 'Close the terminal' : 'Open terminal'} aria-expanded={showTerminal}>
              {showTerminal ? 'Close' : 'Open'}
            </button>
          </InfoRow>
        </ul>
        {showTerminal && <Terminal />}
        <p className="muted small rows-note">
          A shell on this machine. It runs as Harbor&apos;s own account: it can use <code>docker</code> and the <code>harbor</code> command, but not <code>sudo</code>.
        </p>
      </div>
      <section aria-labelledby="access-h">
        <h2 id="access-h" className="rows-title">
          From another computer, without Tailscale
        </h2>
        <Line text={ssh([Number(port)])} />
        <p className="muted small rows-note">
          Write your own login for this machine in place of <code>user@this-machine</code>, and leave the window open. Then open <code>http://localhost:{port}</code> on that computer.
        </p>
        <Technical label="The apps too, and the port numbers">
          <div>
            <p className="small">Harbor, every app, Cockpit and Portainer in one line:</p>
            <Line text={ssh([Number(port), ...appPorts, 9090, 9443])} />
            {apps.length > 0 && (
              <dl className="kv">
                {apps.map((i) => (
                  <div key={i.id} className="kv-pair">
                    <dt>{appLabel(i, apps)}</dt>
                    <dd>{i.endpoints.map((e) => `port ${e.hostPort}`).join(', ')}</dd>
                  </div>
                ))}
              </dl>
            )}
            <p className="muted small">Keep the port numbers the same on both sides: Harbor refuses other addresses. If a port is busy on your computer, free it first.</p>
          </div>
        </Technical>
      </section>
      <section aria-labelledby="cli-h">
        <h2 id="cli-h" className="rows-title">
          Everything on these pages is also a command
        </h2>
        <ul className="command-list">
          {COMMANDS.map(([cmd, what]) => (
            <li key={cmd}>
              <code>{cmd}</code>
              <span className="muted small">{what}</span>
            </li>
          ))}
        </ul>
        <p className="muted small rows-note">Type them in the terminal above, or on the machine itself.</p>
      </section>
    </SubPage>
  );
}
