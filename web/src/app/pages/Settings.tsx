import { useEffect, useRef, useState } from 'react';
import type { GuideTopic } from '../guide';
import { GROUPS, SECTIONS, type SectionId } from '../places';
import { rowValues, type SettingsFacts } from '../settings-values';
import { SubPage, listShown } from '../SubPage';
import type { InstanceSummary } from '../../../../src/contracts/api';
import { api } from '../../api';
import { Help } from './Help';
import { BackupsPage } from './backups/BackupsPage';
import { Tokens } from '../Tokens';
import type { AppPage } from '../app-rows';
import type { Console } from '../store';
import { readTheme } from '../theme';
import { Machine } from './settings/Machine';
import { RecoveryKey } from './settings/Recovery';
import { Account } from './settings/Account';
import { VpnAndLinks } from './settings/VpnAndLinks';
import { Notifications } from './settings/Messages';
import { Storage } from './settings/Disks';
import { Appearance } from './settings/Look';
import { Access } from './settings/TerminalAndCommands';
import { DeveloperMode } from './settings/DeveloperMode';
import { Troubleshoot } from './settings/Logs';
import { About } from './settings/About';
import type { PageHead } from './settings/parts';

// One guide link under each page where people get stuck
const SECTION_GUIDE: Partial<Record<SectionId, [GuideTopic, string]>> = {
  overview: ['update', 'How updates work'],
  account: ['password', 'If you forgot your password'],
  recovery: ['recovery', 'If this machine dies'],
  vpn: ['vpn', 'VPN and offline apps'],
  storage: ['drives', 'Removable drives'],
  backups: ['backups', 'Backups and restoring'],
  access: ['access', 'Other ways to open Harbor'],
  troubleshoot: ['troubleshooting', 'What each message means'],
};

// Settings is one list of rows (decision 357), the same on a phone and on a wide screen; each row opens its own page
// with a way back. Names, groups and search words: ../places.ts; the grey words at the end: ../settings-values.ts.
export function Settings({ c, section, onApp }: { c: Console; section?: string; onApp: (i: InstanceSummary, page: AppPage) => void }) {
  const place = SECTIONS.find((s) => s.id === section);
  if (!place || place.id === 'developer') return <SettingsList c={c} at={place?.id ?? null} />;
  const head: PageHead = { title: place.label, back: ['#/settings', 'Settings'], guide: SECTION_GUIDE[place.id], version: c.data.system?.version };
  // these draw their own SubPage: they have a line under the name, or a button beside it
  if (section === 'backups') return <BackupsPage c={c} onApp={onApp} {...head} />;
  if (section === 'account') return <Account head={head} />;
  if (section === 'recovery') return <RecoveryKey head={head} />;
  if (section === 'notifications') return <Notifications head={head} />;
  if (section === 'vpn') return <VpnAndLinks c={c} head={head} />;
  if (section === 'scripts') return <Tokens head={head} />;
  if (section === 'access') return <Access c={c} head={head} />;
  if (section === 'troubleshoot') return <Troubleshoot c={c} head={head} />;
  if (section === 'help') return <Help c={c} head={head} />;
  if (section === 'about') return <About c={c} head={head} />;
  return (
    <SubPage key={place.id} {...head}>
      {section === 'appearance' && <Appearance c={c} />}
      {section === 'storage' && <Storage c={c} />}
      {section === 'overview' && <Machine c={c} />}
    </SubPage>
  );
}

// the row opened last: coming back puts the focus there again
let cameFrom: SectionId | null = null;

function SettingsList({ c, at }: { c: Console; at: SectionId | null }) {
  const [asked, setAsked] = useState<Pick<SettingsFacts, 'name' | 'backups' | 'channels' | 'vpn' | 'tokens'>>({ name: null, backups: null, channels: null, vpn: null, tokens: null });
  useEffect(() => {
    let left = false;
    // each answer fills its own row; one that fails leaves its row without the grey word
    const fill = <T,>(ask: Promise<T>, take: (x: T) => Partial<typeof asked>) => void ask.then((x) => !left && setAsked((a) => ({ ...a, ...take(x) })), () => undefined);
    fill(api.security(), (x) => ({ name: x.displayName?.trim() ? x.displayName : x.username }));
    fill(api.backups(), (backups) => ({ backups }));
    fill(api.notificationChannels(), (x) => ({ channels: x.channels }));
    fill(api.vpn(), (vpn) => ({ vpn }));
    fill(api.tokens(), (x) => ({ tokens: x.length }));
    return () => {
      left = true;
    };
  }, []);
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => {
    listShown();
    window.scrollTo({ top: 0 });
    const row = at ?? cameFrom;
    cameFrom = null;
    if (row && (at || document.activeElement === null || document.activeElement === document.body)) list.current?.querySelector<HTMLElement>(`[data-row="${row}"]`)?.focus();
  }, [at]);
  const { system, metrics } = c.data;
  const values = rowValues({ ...asked, theme: readTheme(), version: system?.version ?? null, update: system?.update ?? null, disk: metrics?.disk ?? null });
  const column = (side: 'left' | 'right') => (
    <div>
      {GROUPS.filter((g) => g.side === side).map((g) => (
        <section key={g.id} aria-labelledby={`set-${g.id}`}>
          <h2 id={`set-${g.id}`} className="rows-title">
            {g.label}
          </h2>
          <ul className="rows">
            {SECTIONS.filter((s) => s.group === g.id).map((s) =>
              s.id === 'developer' ? (
                <DeveloperMode key={s.id} c={c} label={s.label} />
              ) : (
                <li key={s.id}>
                  <a className="set-row" href={`#/settings/${s.id}`} data-row={s.id} onClick={() => (cameFrom = s.id)}>
                    <span className="set-name">
                      {s.label}
                      {s.sub && <span className="muted">{s.sub}</span>}
                    </span>
                    {values[s.id] && <span className={`set-value ${values[s.id]!.warn ? 'warn' : ''}`}>{values[s.id]!.text}</span>}
                    <span className="chevron" aria-hidden="true">
                      ›
                    </span>
                  </a>
                </li>
              ),
            )}
          </ul>
        </section>
      ))}
    </div>
  );
  return (
    <div className="set-list" ref={list}>
      <h1>Settings</h1>
      <div className="set-columns">
        {column('left')}
        {column('right')}
      </div>
    </div>
  );
}
