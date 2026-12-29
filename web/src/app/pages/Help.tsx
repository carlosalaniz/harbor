import { Copy } from '../components';
import { APP_REPORT_URL, ASK_URL, OFFLINE_GUIDE, REPORT_URL, guideUrl, type GuideTopic } from '../guide';
import { Technical } from '../help';
import { GoRow, RowGroup } from '../rows';
import type { Console } from '../store';
import { SubPage } from '../SubPage';
import { AboutGroup } from './settings/About';
import type { PageHead } from './settings/parts';

const TOPICS: [GuideTopic, string][] = [
  ['apps', 'Install, update and remove apps'],
  ['publishing', 'Open your apps from outside'],
  ['domains', 'Put an app on the internet'],
  ['backups', 'Back up and restore'],
  ['drives', 'USB drives and external disks'],
  ['recovery', 'If this machine dies'],
  ['password', 'You forgot your password'],
  ['own', 'Add your own app'],
];

// Settings → Help and guide (#62): the one place for the guide and for asking.
export function Help({ c, head }: { c: Console; head: PageHead }) {
  const version = c.data.system?.version;
  return (
    <SubPage {...head}>
      <RowGroup title="The guide" level={2}>
        {TOPICS.map(([topic, label]) => (
          <GoRow key={topic} label={label} href={guideUrl(topic, version)} out />
        ))}
        <GoRow label="The whole guide" sub={version ? `For your version, ${version}. It opens on GitHub.` : 'It opens on GitHub'} href={guideUrl(null, version)} out />
        <GoRow label="The guide on this machine" sub="The same text, without internet" href={OFFLINE_GUIDE} out />
      </RowGroup>
      <RowGroup title="Something does not work" level={2}>
        <GoRow label="Look at the logs" sub="Harbor and each app say there what went wrong" href="#/settings/troubleshoot" />
        <GoRow label="What each message means" sub="In the guide" href={guideUrl('troubleshooting', version)} out />
        <GoRow label="Ask a question" sub="In public on GitHub, with a free account. Harbor sends nothing by itself." href={ASK_URL} out />
        <GoRow label="Report a problem with Harbor" href={REPORT_URL} out />
        <GoRow label="Report a problem with an app" href={APP_REPORT_URL} out />
      </RowGroup>
      <Technical label="What to send with a problem">
        <p className="small">On the machine, run this command and paste what it prints. It hides names, addresses, folders and secrets. Read it before you paste it.</p>
        <div className="cmd">
          <pre className="code wrap">harbor diagnostics</pre>
          <Copy text="harbor diagnostics" />
        </div>
      </Technical>
      <AboutGroup c={c} />
    </SubPage>
  );
}
