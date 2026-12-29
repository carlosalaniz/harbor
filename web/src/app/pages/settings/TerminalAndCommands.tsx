import { useState } from 'react';
import { lazyPage } from '../../lazy-page';
import { Copy, InstanceIcon, appLabel } from '../../components';
import type { Console } from '../../store';

// xterm.js is a third of the console: it loads with the first terminal
const Terminal = lazyPage(() => import('../../Terminal').then((m) => m.Terminal));

export function Access({ c }: { c: Console }) {
  const port = c.data.system ? new URL(c.data.system.managementOrigin).port : '18000';
  const apps = c.data.instances.filter((i) => i.installState !== 'retained');
  const appPorts = [...new Set(apps.flatMap((i) => i.endpoints.map((e) => e.hostPort)))].sort((a, b) => a - b);
  const fwd = (ports: number[]) => ports.map((p) => `-L ${p}:127.0.0.1:${p}`).join(' ');
  const consoleLine = `ssh ${fwd([Number(port)])} <user>@<this-machine>`;
  const everything = `ssh ${fwd([Number(port), ...appPorts, 9090, 9443])} <user>@<this-machine>`;
  const [showTerminal, setShowTerminal] = useState(false);
  return (
    <>
      <section className="card" aria-labelledby="term-h">
        <div className="row between wrap">
          <div>
            <h2 id="term-h">Terminal</h2>
            <p className="muted small">A shell on this machine, right here. It runs as Harbor's own service account (it can use <code>docker</code> and the <code>harbor</code> command; it cannot change the system). Closes after 30 minutes of inactivity.</p>
          </div>
          {!showTerminal && (
            <button className="btn primary" onClick={() => setShowTerminal(true)}>
              Open terminal
            </button>
          )}
        </div>
        {showTerminal && <Terminal />}
      </section>
      <section className="card" aria-labelledby="access-h">
        <h2 id="access-h">SSH port forwarding</h2>
        <p className="muted small">Without Tailscale, Harbor and its apps answer only on this machine. From another computer, forward the same port numbers over SSH and open <code>http://localhost:{port}</code>. Keep the port numbers identical on both sides: Harbor rejects other addresses.</p>
        <h3 className="minor">Just the console</h3>
        <div className="cmd">
          <pre className="code wrap">{consoleLine}</pre>
          <Copy text={consoleLine} />
        </div>
        <h3 className="minor">Console, every app, Cockpit and Portainer</h3>
        <div className="cmd">
          <pre className="code wrap">{everything}</pre>
          <Copy text={everything} />
        </div>
        {apps.length > 0 && (
          <ul className="plain ports">
            {apps.map((i) => (
              <li key={i.id} className="row wrap">
                <InstanceIcon inst={i} size={28} />
                <span>
                  <strong>{appLabel(i)}</strong> <span className="muted small">{i.endpoints.map((e) => `port ${e.hostPort}`).join(', ')}</span>
                </span>
              </li>
            ))}
          </ul>
        )}
        <p className="muted small">Replace <code>&lt;user&gt;@&lt;this-machine&gt;</code> with your SSH login. If a local port is busy on your computer, free it first.</p>
      </section>
      <section className="card" aria-labelledby="cli-h">
        <h2 id="cli-h">Command line</h2>
        <p className="muted small">Everything the console does is also a command on the machine (or in the terminal above):</p>
        <ul className="cli-list">
          {[
            ['harbor list', 'apps, state, addresses, updates'],
            ['harbor install immich --storage library=/srv/harbor/Photos', 'install with your own folder'],
            ['harbor update <app>', 'update to the newest package revision'],
            ['harbor expose <app> --via tailnet', 'publish on your tailnet'],
            ['harbor packages add my-app.zip', 'upload your own app'],
            ['harbor wallpaper set --on --source wikimedia', 'rotating wallpapers'],
            ['harbor logs <app>', 'container logs'],
          ].map(([cmd, what]) => (
            <li key={cmd}>
              <code>{cmd}</code> <span className="muted small">{what}</span>
            </li>
          ))}
        </ul>
        <p className="muted small">The full list: <code>harbor --help</code>, and the operator guide in the repository.</p>
      </section>
    </>
  );
}
