import { GuideLink, Technical } from '../help';
import { APP_REPORT_URL, ASK_URL, GUIDE, OFFLINE_GUIDE, REPORT_URL, guideUrl, type GuideTopic } from '../guide';
import { Copy } from '../components';
import type { Console } from '../store';

const TOPICS: [GuideTopic, string][] = [
  ['apps', 'Install, update and remove apps'],
  ['publishing', 'Reach your apps from outside'],
  ['domains', 'Put an app on the internet'],
  ['drives', 'USB drives and external disks'],
  ['backups', 'Back up and restore'],
  ['recovery', 'If this machine dies'],
  ['password', 'You forgot your password'],
  ['own', 'Add your own app'],
];

// Settings → Help and guide (#62): the one place for the guide and for asking.
export function Help({ c }: { c: Console }) {
  const version = c.data.system?.version;
  return (
    <>
      <section className="card" aria-labelledby="help-guide-h">
        <h2 id="help-guide-h">The guide</h2>
        <p className="muted small">Everything Harbor does, step by step{version ? `, for your version (${version})` : ''}. It opens on GitHub in a new tab.</p>
        <p>
          <a className="btn primary" href={guideUrl(null, version)} target="_blank" rel="noopener noreferrer">
            Open the guide <span aria-hidden="true">↗</span>
          </a>
        </p>
        <ul className="plain help-topics">
          {TOPICS.map(([topic, label]) => (
            <li key={topic} title={GUIDE[topic]}>
              <GuideLink topic={topic} version={version}>
                {label}
              </GuideLink>
            </li>
          ))}
        </ul>
        <p className="small">
          No internet?{' '}
          <a href={OFFLINE_GUIDE} target="_blank" rel="noopener noreferrer">
            Read the same guide from this machine
          </a>{' '}
          <span className="muted">(plain text)</span>
        </p>
      </section>
      <section className="card" aria-labelledby="help-fix-h">
        <h2 id="help-fix-h">Something is not working</h2>
        <ol className="steps">
          <li>
            Look at the <a href="#/settings/troubleshoot">Logs</a>: the logs of Harbor and of each app say what went wrong.
          </li>
          <li>
            Find the message in the guide:{' '}
            <GuideLink topic="troubleshooting" version={version}>
              Troubleshooting
            </GuideLink>
          </li>
          <li>Still stuck? Ask below.</li>
        </ol>
      </section>
      <section className="card" aria-labelledby="help-ask-h">
        <h2 id="help-ask-h">Ask for help</h2>
        <p className="muted small">Questions and problems are answered in public on GitHub, and you need a free GitHub account. Harbor sends nothing by itself: you choose what to write.</p>
        <div className="row wrap">
          <a className="btn" href={ASK_URL} target="_blank" rel="noopener noreferrer">
            Ask a question <span aria-hidden="true">↗</span>
          </a>
          <a className="btn" href={REPORT_URL} target="_blank" rel="noopener noreferrer">
            Report a problem with Harbor <span aria-hidden="true">↗</span>
          </a>
          <a className="btn" href={APP_REPORT_URL} target="_blank" rel="noopener noreferrer">
            Report a problem with an app <span aria-hidden="true">↗</span>
          </a>
        </div>
        <Technical label="What to send with a problem">
          <p className="small">On the machine, run this command and paste what it prints. It hides names, addresses, folders and secrets. Read it before you paste it.</p>
          <div className="cmd">
            <pre className="code wrap">harbor diagnostics</pre>
            <Copy text="harbor diagnostics" />
          </div>
        </Technical>
      </section>
    </>
  );
}
