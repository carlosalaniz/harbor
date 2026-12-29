import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { AppBackupsDto, CatalogItemDto, ExposureDto, InstanceDetail, InstanceSummary, OperationDto, StorageUsageDto, TailnetAllDto } from '../../../../src/contracts/api';
import { assertNever } from '../../../../src/assert-never';
import { api } from '../../api';
import { appRows, homeUrlOf, type AppPage, type AppRow, type AppRows } from '../app-rows';
import { Dialog, InPage, InstanceIcon, StatusPill, appLabel, openUrl } from '../components';
import { CustomizeDialog, DefaultLogin, InternetDialog, ResourcesDialog, UnlockForm } from '../dialogs';
import { updateLine } from '../format';
import { gpuAppText } from '../gpu-text';
import { AppBackupsPage } from '../pages/Backups';
import { appActionGates, appQueueLine } from '../queue';
import { shortUrl } from '../reach-text';
import { RecoveryButtons } from '../Recovery';
import { GoRow, InfoRow, RowGroup, SwitchRow } from '../rows';
import { SettingsDialog } from '../settings-fields';
import { spaceOf } from '../space-move';
import type { Action, Console } from '../store';
import { UpdateWait, updateWaits } from '../update-backup';
import { OpenPage, pageOf } from './OpenPage';
import { EncryptedPage, LinksPage, PasswordsPage, RemovePage, SpacePage, StoredPage, TechnicalPage, UpdatesPage } from './pages';

// Decision 358: the settings of one app, in one window. It opens on a list that says how everything stands now; a row
// opens a page in the same window, with one way back. The window keeps its size and its place. A change still goes
// through plan and review: this file only arranges them.

// "Done, hide this" on the setup card: a per-browser convenience (UI state, never a secret)
const SETUP_DONE_KEY = 'harbor.setupDone';
function setupHidden(id: string): boolean {
  try {
    return (JSON.parse(localStorage.getItem(SETUP_DONE_KEY) ?? '[]') as string[]).includes(id);
  } catch {
    return false;
  }
}
function hideSetup(id: string): void {
  try {
    const all = JSON.parse(localStorage.getItem(SETUP_DONE_KEY) ?? '[]') as string[];
    localStorage.setItem(SETUP_DONE_KEY, JSON.stringify([...new Set([...all, id])]));
  } catch {
    /* private window: it just comes back next time */
  }
}

const PLAN_PAGES = { options: 'Options', limits: 'CPU and memory', wayout: 'Way out to the internet' };

export interface AppWindowProps {
  c: Console;
  inst: InstanceSummary;
  startPage: AppPage | null;
  exposures: ExposureDto[]; // of this app
  onClose: () => void;
  onAction: (a: Action) => void;
  onPublish: (mode: 'domain' | 'proxy' | 'manage') => void;
}

export function AppWindow({ c, inst, startPage, exposures, onClose, onAction, onPublish }: AppWindowProps) {
  const instances = c.data.instances;
  const catalog: CatalogItemDto[] = c.data.catalog;
  const ops: OperationDto[] = c.queue.active.filter((o) => o.instanceId === inst.id);
  const [page, setPage] = useState<AppPage | null>(startPage);
  const [detail, setDetail] = useState<InstanceDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tailnet, setTailnet] = useState<TailnetAllDto | null>(null);
  const [backups, setBackups] = useState<AppBackupsDto | null>(null);
  const [usage, setUsage] = useState<StorageUsageDto | null>(null);
  const [autoUpdate, setAutoUpdate] = useState(inst.autoUpdate);
  useEffect(() => setAutoUpdate(inst.autoUpdate), [inst.autoUpdate]);
  const [hidden, setHidden] = useState(inst.hiddenFromHome);
  useEffect(() => setHidden(inst.hiddenFromHome), [inst.hiddenFromHome]);
  const panel = useRef<HTMLDivElement>(null);
  const cameFrom = useRef<string | null>(null); // the row a page was opened from: the focus goes back there

  const reload = () => api.instance(inst.id).then(setDetail, (e: Error) => setError(e.message));
  useEffect(() => {
    let live = true;
    const load = () => api.instance(inst.id).then((d) => live && setDetail(d), (e: Error) => live && setError(e.message));
    void load();
    const t = setInterval(() => void load(), 5000);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, [inst.id]);
  useEffect(() => {
    let live = true;
    api.tailnetAll().then((p) => live && setTailnet(p), () => undefined);
    api.storageUsage().then((u) => live && setUsage(u), () => undefined);
    return () => {
      live = false;
    };
  }, [inst.id]);
  // the Backups page changes it, so the list asks again when it is back
  const onList = page === null;
  useEffect(() => {
    if (!onList) return;
    let live = true;
    api.appBackups(inst.id).then((b) => live && setBackups(b), () => undefined);
    return () => {
      live = false;
    };
  }, [inst.id, onList]);

  const changed = (i: InstanceSummary) => c.patchData((d) => ({ ...d, instances: d.instances.map((x) => (x.id === i.id ? i : x)) }));
  const name = appLabel(inst, instances);
  const need = detail?.needsDrive ?? inst.needsDrive;
  const home = detail ? detail.home : inst.home;
  const locked = home?.state === 'locked';
  const retained = inst.installState === 'retained';
  const busy = inst.installState !== 'installed';
  const gate = appActionGates(inst, ops);
  const primary = inst.endpoints.find((e) => e.id === inst.primaryEndpoint) ?? inst.endpoints[0];
  const canOpen = !busy && inst.runtime === 'running' && !need && !locked;
  const usedBytes = usage?.apps.find((a) => a.instanceId === inst.id)?.totalBytes ?? null;
  const linked = [...inst.links.flatMap((l) => (l.provider ? [l.provider.name] : [])), ...inst.linkedBy.map((b) => b.name)];
  const groups = appRows({
    inst: { ...inst, home },
    name,
    addresses: exposures,
    homeUrl: homeUrlOf(primary, location),
    tailnet,
    backups,
    usedBytes,
    gpu: detail?.gpu ? gpuAppText(detail.gpu) : null,
    autoUpdate,
    space: spaceOf(c.data.spaces, inst.id)?.name ?? null,
    linked: [...new Set(linked)],
    canRemove: gate.remove || gate.purge,
  });

  const go = (to: AppPage, from: string | null) => {
    cameFrom.current = from;
    setPage(to);
  };
  const back = () => setPage(null);
  // A page starts at its top; the list comes back where it was, on the row that was opened.
  const seen = useRef(page);
  useLayoutEffect(() => {
    if (seen.current === page) return;
    seen.current = page;
    if (page !== null) return void panel.current?.scrollTo({ top: 0 });
    const row = cameFrom.current ? panel.current?.querySelector<HTMLElement>(`[data-row="${cameFrom.current}"]`) : null;
    (row ?? panel.current?.querySelector<HTMLElement>('h2'))?.focus();
  }, [page]);

  const setOnTailnet = (on: boolean) => {
    if (!tailnet) return;
    if (!on && exposures.some((e) => e.via === 'tailnet')) return onAction({ kind: 'unexpose', instance: inst, via: 'tailnet' });
    if (on && !tailnet.enabled) return onAction({ kind: 'expose', instance: inst, via: 'tailnet', hostname: '', protection: 'none', makePrimary: false });
    void api.setTailnetAllIncluded(inst.id, on).then(setTailnet, (e: Error) => setError(e.message));
  };
  const review = (change: Omit<Extract<Action, { kind: 'configure' }>, 'kind' | 'instance'>) => onAction({ kind: 'configure', instance: inst, ...change });

  const pageBody = () => {
    // these three answer with a plan, which needs an app that is installed
    if (busy && (page === 'options' || page === 'limits' || page === 'wayout'))
      return (
        <Dialog title={PLAN_PAGES[page]} onClose={back}>
          <p>Not right now: {name} is not completely installed. Come back when it is.</p>
        </Dialog>
      );
    switch (page) {
      case null:
        return null;
      case 'open':
        return <OpenPage inst={inst} name={name} exposures={exposures} tailnet={tailnet} busy={busy} onBack={back} onClose={onClose} onAction={onAction} onPublish={onPublish} onTailnet={setOnTailnet} />;
      case 'backups':
        return <AppBackupsPage inst={inst} onBack={back} onAction={onAction} />;
      case 'encrypted':
        return <EncryptedPage inst={inst} home={home} busy={busy} onBack={back} onAction={onAction} onChanged={changed} onHome={(h) => setDetail((d) => (d ? { ...d, home: h } : d))} />;
      case 'stored':
        return <StoredPage detail={detail} usedBytes={usedBytes} onBack={back} />;
      case 'options':
        return <SettingsDialog inst={inst} title={PLAN_PAGES.options} onClose={back} onReview={(settings) => review({ settings })} />;
      case 'passwords':
        return <PasswordsPage inst={inst} name={name} busy={busy} onBack={back} onAction={onAction} />;
      case 'updates':
        return (
          <UpdatesPage
            inst={inst}
            busy={busy}
            canUpdate={gate.update}
            autoUpdate={autoUpdate}
            onAuto={(on) => {
              setAutoUpdate(on); // optimistic; the poll corrects on failure
              void api.setAutoUpdate(inst.id, on).catch(() => setAutoUpdate(!on));
            }}
            onBack={back}
            onAction={onAction}
            onReload={() => void c.refresh()}
          />
        );
      case 'limits':
        return inst.limits && <ResourcesDialog inst={inst} limits={inst.limits} title={PLAN_PAGES.limits} onClose={back} onReview={(resources) => review({ resources })} />;
      case 'wayout':
        return <InternetDialog inst={inst} title={PLAN_PAGES.wayout} onClose={back} onReview={(internet) => review({ internet })} />;
      case 'links':
        return <LinksPage inst={inst} instances={instances} catalog={catalog} onBack={back} onAction={onAction} />;
      case 'name':
        return <CustomizeDialog inst={inst} title="Name and icon" onClose={back} onSaved={(i) => (changed(i), void c.refresh())} />;
      case 'space':
        return <SpacePage c={c} inst={inst} name={name} onBack={back} />;
      case 'technical':
        return <TechnicalPage inst={inst} detail={detail} onBack={back} />;
      case 'remove':
        return <RemovePage inst={inst} name={name} canKeep={gate.remove} canPurge={gate.purge} usedBytes={usedBytes} addresses={exposures.map((e) => shortUrl(e.url))} onBack={back} onAction={onAction} />;
      default:
        return assertNever(page, 'app page');
    }
  };

  const row = (r: AppRow) => {
    if (r.id === 'shown')
      return (
        <SwitchRow
          key={r.id}
          label={r.label}
          name={`Show on Home: ${inst.name}`}
          checked={!hidden}
          onChange={(on) => {
            setHidden(!on);
            void api.setInstanceAppearance(inst.id, { hidden: !on }).then(changed, (e: Error) => (setHidden(on), setError(e.message)));
          }}
        />
      );
    if (!r.page) return <InfoRow key={r.id} label={r.label} sub={r.sub} />;
    return <GoRow key={r.id} id={r.id} label={r.label} sub={r.sub} value={r.value} warn={r.warn} danger={r.danger} onGo={() => go(r.page!, r.id)} />;
  };
  const column = (side: AppRows['side']) => (
    <div>
      {groups
        .filter((g) => g.side === side)
        .map((g) => (
          <RowGroup key={g.id} title={g.label}>
            {g.rows.map(row)}
          </RowGroup>
        ))}
    </div>
  );

  const head = (
    <header className="app-window-head">
      <InstanceIcon inst={inst} size={64} />
      <div className="app-window-name">
        <h2 tabIndex={-1}>{name}</h2>
        {!retained && (
          <p>
            <StatusPill inst={inst} /> <span className="muted small">{inst.version ? `version ${inst.version.replace(/^v(?=\d)/, '')}` : `revision ${inst.revision}`}</span>
          </p>
        )}
        {ops.length > 0 && (
          <p className="muted small" role="status" aria-label={`Queue for ${inst.name}`}>
            {appQueueLine(ops)}
          </p>
        )}
      </div>
      {!retained && (
        <div className="row wrap app-window-do">
          {canOpen && primary && !inst.apiOnly && (
            <a className="btn primary" href={openUrl(inst) ?? primary.urls.loopback} target="_blank" rel="noopener noreferrer" aria-label={`Open ${inst.name}`}>
              Open
            </a>
          )}
          {gate.start && !need && (
            <button className="btn" onClick={() => onAction({ kind: 'start', instance: inst })} aria-label={`Start ${inst.name}`}>
              Start
            </button>
          )}
          {gate.restart && (
            <button className="btn" onClick={() => onAction({ kind: 'restart', instance: inst })} aria-label={`Restart ${inst.name}`} title="Restart with the current addresses, for example after changing network settings">
              Restart
            </button>
          )}
          {gate.stop && (
            <button className="btn" onClick={() => onAction({ kind: 'stop', instance: inst })} aria-label={`Stop ${inst.name}`}>
              Stop
            </button>
          )}
        </div>
      )}
    </header>
  );

  return (
    <Dialog title={name} bare="app-window" onClose={onClose} onOutside={() => onList && onClose()}>
      <div
        className="app-window-panel"
        ref={panel}
        onKeyDown={(e) => {
          // Esc goes one step back; only on the list it closes the window. A window on top of this one keeps its own Esc.
          if (e.key !== 'Escape' || onList || (e.target as Element).closest('dialog') !== panel.current?.closest('dialog')) return;
          e.preventDefault();
          back();
        }}
      >
        <button className="btn ghost icon app-window-close" onClick={onClose} aria-label="Close dialog">
          ×
        </button>
        {!onList ? (
          <InPage.Provider value={name}>
            {error && <p className="error">{error}</p>}
            {pageBody()}
          </InPage.Provider>
        ) : (
          <>
            {head}
            {retained ? (
              <>
                <p className="muted">{inst.recovery ? 'Removed before its install finished. Try again goes on with what is there.' : 'Removed, with its data kept. Put it back and it is exactly as it was.'}</p>
                <div className="row wrap">
                  <RecoveryButtons inst={inst} onAction={onAction} />
                  {inst.hasRetainedData && !inst.recovery && (
                    <button className="btn primary" onClick={() => onAction({ kind: 'reinstall', instance: inst })} aria-label={`Reinstall ${inst.name}`}>
                      Reinstall
                    </button>
                  )}
                  {gate.purge && (
                    <button className="btn danger" data-row="remove" onClick={() => go('remove', 'remove')} aria-label={`Delete data of ${inst.name}`}>
                      Delete data…
                    </button>
                  )}
                </div>
                {error && <p className="error">{error}</p>}
              </>
            ) : (
              <>
                <Blockers inst={inst} name={name} detail={detail} canUpdate={gate.update} onAction={onAction} onReload={() => void reload()} onRefresh={() => void c.refresh()} onError={setError} />
                {error && <p className="error">{error}</p>}
                {detail && <SetupCard inst={inst} detail={detail} />}
                <div className="set-columns">
                  {column('left')}
                  {column('right')}
                </div>
              </>
            )}
          </>
        )}
      </div>
    </Dialog>
  );
}

// What blocks the app, worst first, above the rows.
function Blockers({ inst, name, detail, canUpdate, onAction, onReload, onRefresh, onError }: { inst: InstanceSummary; name: string; detail: InstanceDetail | null; canUpdate: boolean; onAction: (a: Action) => void; onReload: () => void; onRefresh: () => void; onError: (m: string | null) => void }) {
  const [adopting, setAdopting] = useState(false);
  const [adoptMsg, setAdoptMsg] = useState<string | null>(null);
  const need = detail?.needsDrive ?? inst.needsDrive;
  const home = detail ? detail.home : inst.home;
  const wholeAppAway = Boolean(need && need.path === home?.path); // its encrypted home, not a folder of the operator's
  const running = inst.runtime === 'running' || inst.runtime === 'starting';
  const upd = inst.updateAvailable;
  const problem = detail?.lastError ? { title: inst.recovery ? 'It did not finish' : detail.lastError.code, text: `${detail.lastError.message} Next: ${detail.lastError.nextAction}` } : inst.recovery && !need ? { title: 'It did not finish', text: inst.recovery.message } : null;
  return (
    <>
      {problem && (
        <div className="update-banner needs-drive" role="alert">
          <div>
            <strong>{problem.title}</strong>
            <p className="muted small">{problem.text}</p>
          </div>
          {!need && <RecoveryButtons inst={inst} onAction={onAction} />}
        </div>
      )}
      {need && (
        <div className="update-banner needs-drive" role="alert">
          <div>
            <strong>Needs its drive</strong>
            {wholeAppAway ? (
              <p className="muted small">
                Everything {name} saves is in <code className="path">{need.path}</code>, but {need.detail} Connect the drive again. If it is broken, restore {name} from a backup.
              </p>
            ) : (
              <p className="muted small">
                <code className="path">{need.path}</code> ({need.purpose}) is not the folder this app was using: {need.detail} Re-insert the drive or restore the folder with its marker at the same path, then start the app.
              </p>
            )}
          </div>
          {!wholeAppAway && (
            <button
              className="btn"
              disabled={adopting || running}
              onClick={() => {
                setAdopting(true);
                setAdoptMsg(null);
                void api
                  .adoptDrive(inst.id, need.purpose)
                  .then(() => setAdoptMsg('Folder accepted as the new home. You can start the app now.'))
                  .catch((e: Error) => setAdoptMsg(e.message))
                  .finally(() => setAdopting(false));
              }}
              aria-label={`Use this folder instead, as the new home for ${inst.name}`}
              title={running ? 'Stop the app first' : 'Stamp the current folder with a new identity and use it from now on'}
            >
              {adopting ? 'Accepting…' : 'Use this folder instead'}
            </button>
          )}
          {adoptMsg && (
            <p className="small" role="status">
              {adoptMsg}
            </p>
          )}
        </div>
      )}
      {home?.state === 'locked' && (
        <div className="update-banner needs-drive" role="status">
          <div>
            <strong>Locked</strong>
            <p className="muted small">
              This app lives sealed at <code className="path">{home.path}</code>
              {home.sealed ? ': its files are ciphertext on the disk right now — nothing on this machine can read them, Docker included.' : '.'}{' '}
              {home.defaultKey && home.silentUnlock
                ? 'Log in again to unlock it silently.'
                : home.defaultKey
                  ? 'The Harbor password was reset. Type your 12 Harbor recovery words here, or in Settings → Recovery key for all apps at once.'
                  : home.silentUnlock
                    ? 'Its passphrase is your Harbor password: logging in again unlocks it, or type the passphrase (or the 12-word recovery key) below. A reboot locks it again.'
                    : 'Type the app passphrase (or the 12-word recovery key) to unlock it for this boot. A reboot locks it again.'}
            </p>
          </div>
          {!(home.defaultKey && home.silentUnlock) && (
            <UnlockForm
              inst={inst}
              onUnlocked={() => {
                onError(null);
                onReload();
              }}
              onError={onError}
            />
          )}
        </div>
      )}
      {upd && (
        <div className="update-banner" role="status">
          <div>
            <strong>Update available</strong> <span className="muted small">
              {updateLine(inst, upd)}
              {upd.releaseNotes ? ` · ${upd.releaseNotes}` : ''}
            </span>
            <UpdateWait inst={inst} onChanged={onRefresh} />
          </div>
          {!updateWaits(inst) && (
            <button className="btn primary" disabled={!canUpdate} onClick={() => onAction({ kind: 'update', instance: inst })} aria-label={`Update ${inst.name}`}>
              Update
            </button>
          )}
        </div>
      )}
    </>
  );
}

function SetupCard({ inst, detail }: { inst: InstanceSummary; detail: InstanceDetail }) {
  const [open, setOpen] = useState(false);
  const [done, setDone] = useState(() => setupHidden(inst.id));
  const { setup } = detail;
  return (
    <>
      {setup && !done && (
        <section className="setup-card" aria-label="Finish setup">
          <h3 className="minor">Finish setup inside the app</h3>
          <p className={`small${open ? '' : ' clamp-2'}`}>{setup.instructions}</p>
          <div className="row wrap">
            {/* Same address rule as the Open button: the server's browserUrl is loopback, unreachable from a LAN browser. */}
            <a className="btn small" href={openUrl(inst, inst.endpoints.find((e) => e.id === setup.endpointId)) ?? setup.browserUrl} target="_blank" rel="noopener noreferrer">
              Open {pageOf(setup.endpointId, setup.endpointId === inst.primaryEndpoint).toLowerCase()}
            </a>
            <button className="btn small ghost" onClick={() => setOpen(!open)}>
              {open ? 'Fewer steps' : 'Show all steps'}
            </button>
            <button
              className="btn small ghost push-end"
              onClick={() => {
                hideSetup(inst.id);
                setDone(true);
              }}
              aria-label={`Done, hide this: the setup steps of ${inst.name}`}
            >
              Done, hide this
            </button>
          </div>
          <p className="muted small">Harbor did not create any account in this application; a green status only means it answers HTTP.</p>
        </section>
      )}
      {detail.defaultCredentials && <DefaultLogin creds={detail.defaultCredentials} />}
    </>
  );
}
