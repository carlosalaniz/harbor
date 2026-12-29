import { useEffect, useRef, useState, type ComponentProps } from 'react';
import type { BackupsOverviewDto, InstanceSummary } from '../../../../../src/contracts/api';
import { api } from '../../../api';
import type { AppPage } from '../../app-rows';
import { BACKUP_PHASES, appNote, appState, backupsLead, browserTimeZone, cadenceText, keepText, placeState, plural, policyIn, runTotal, sortBackupApps } from '../../backup-text';
import { Dialog, InPage, InstanceIcon, RecoveryCard, appLabel } from '../../components';
import { fmtBytes } from '../../format';
import { GoRow, InfoRow, RowGroup, SwitchRow } from '../../rows';
import type { Console } from '../../store';
import { SubPage } from '../../SubPage';
import { PageWindow } from '../../window';
import { PlaceForm, PlaceTypes } from './PlaceForm';
import { PlacePage, RemovePlace, RestoreFromPlace } from './PlacePages';
import { HowFarBack, HowOften, LastRuns } from './SchedulePages';
import { errText } from './shared';

// Settings → Backups (decisions 149–154, 228): the places, the schedule and every app, as rows. A place and a part of
// the schedule open in a window over the page; an app opens its own window, on its Backups page. Everything here calls
// the daemon; a restore goes through the usual review.
type View = { page: 'add' } | { page: 'new'; type: string } | { page: 'place' | 'change' | 'restore' | 'remove'; id: string } | { page: 'often' | 'far' | 'runs' };
const FEW = 6; // apps on screen before "Show all"

export function BackupsPage({ c, onApp, ...head }: { c: Console; onApp: (i: InstanceSummary, page: AppPage) => void } & Pick<ComponentProps<typeof SubPage>, 'title' | 'back' | 'guide' | 'version'>) {
  const [o, setO] = useState<BackupsOverviewDto | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [view, setView] = useState<View | null>(null);
  const [card, setCard] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [all, setAll] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [optimistic, setOptimistic] = useState<boolean | null>(null); // the switch follows the click; the daemon settles it
  // the apps of the run in progress (finished ones leave `activity`, but still count toward its total)
  const job = useRef<Set<string>>(new Set());
  const load = () =>
    api.backups().then(
      (x) => {
        const live = x.activity.filter((a) => BACKUP_PHASES.has(a.phase));
        if (!live.length) job.current.clear();
        for (const a of live) job.current.add(a.instanceId);
        setO(x);
      },
      (e) => setError(errText(e)),
    );
  useEffect(() => {
    void load();
    const t = setInterval(() => void load(), 3000);
    return () => clearInterval(t);
  }, []);
  const go = (v: View | null) => {
    setMsg(null);
    setError(null);
    setView(v);
  };
  const act = async (id: string, fn: () => Promise<unknown>, done?: string) => {
    setBusy(id);
    setError(null);
    setMsg(null);
    try {
      await fn();
      if (done) setMsg(done);
    } catch (e) {
      setError(errText(e));
    } finally {
      await load();
      setBusy(null);
      setOptimistic(null);
    }
  };
  const finish = (text: string) => {
    go(null);
    setMsg(text);
    void load();
  };
  const say = (
    <>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {msg && (
        <p className="notice small" role="status">
          {msg}
        </p>
      )}
    </>
  );
  if (!o)
    return (
      <SubPage {...head}>
        {error ? say : <p className="muted">Loading…</p>}
      </SubPage>
    );

  const ready = o.targets.filter((t) => t.repo === 'ready');
  const live = new Map(o.activity.filter((a) => BACKUP_PHASES.has(a.phase)).map((a) => [a.instanceId, a]));
  const eligible = o.apps.filter((a) => a.eligible);
  const on = eligible.filter((a) => a.policy.enabled);
  const running = live.size > 0;
  const jobApps = o.apps.filter((a) => job.current.has(a.instanceId) || live.has(a.instanceId));
  const total = runTotal(jobApps.map((a) => ({ bytes: a.lastRun?.totalBytes ?? null, activity: live.get(a.instanceId) })));
  const lead = backupsLead(o);
  const policy = policyIn(o.policy, browserTimeZone());
  const everyOn = eligible.length > 0 && on.length === eligible.length;
  const canTurnOn = ready.length > 0 || eligible.every((a) => a.policy.targets.length > 0);
  const sorted = sortBackupApps(o.apps);
  const shown = all || sorted.length <= FEW + 1 ? sorted : sorted.slice(0, FEW);
  const target = view && 'id' in view ? o.targets.find((t) => t.id === view.id) : undefined;

  const runAll = () =>
    act('all', async () => {
      for (const a of on) if (!live.has(a.instanceId)) await api.backupNow(a.instanceId);
    });
  const everyApp = (enabled: boolean) => {
    setOptimistic(enabled);
    return act(
      'every',
      async () => {
        for (const a of eligible) if (a.policy.enabled !== enabled) await api.setAppBackups(a.instanceId, enabled ? { enabled: true, targets: a.policy.targets.length ? a.policy.targets : ready.map((t) => t.id) } : { enabled: false });
      },
      enabled ? 'Every app that can be backed up is on.' : 'No app is backed up from now on. What is stored already stays.',
    );
  };
  const placeDone = (r: { target: { name: string; repo: string }; recoveryKey: string | null }) => {
    finish(r.target.repo === 'foreign' ? `${r.target.name} holds another Harbor's backups. Open that place and type that Harbor's recovery key.` : `${r.target.name} is ready.`);
    if (r.recoveryKey) setCard(r.recoveryKey);
  };

  const page = () => {
    if (!view) return null;
    if (view.page === 'add') return <PlaceTypes o={o} onBack={() => go(null)} onPick={(type) => go({ page: 'new', type })} />;
    if (view.page === 'new') {
      const pkg = o.packages.find((p) => p.id === view.type);
      return pkg ? (
        <InPage.Provider value="All kinds of places">
          <PlaceForm pkg={pkg} onBack={() => go({ page: 'add' })} onDone={placeDone} />
        </InPage.Provider>
      ) : null;
    }
    if (view.page === 'often') return <HowOften policy={o.policy} onBack={() => go(null)} onSaved={() => finish('Saved.')} />;
    if (view.page === 'far') return <HowFarBack policy={o.policy} onBack={() => go(null)} onSaved={() => finish('Saved.')} />;
    if (view.page === 'runs') return <LastRuns instances={c.data.instances} runs={o.recent} policy={o.policy} onBack={() => go(null)} />;
    if (!target) return <Dialog title="This place is gone" onClose={() => go(null)}><p>Somebody removed it.</p></Dialog>;
    if (view.page === 'place')
      return (
        <PlacePage
          t={target}
          busy={busy === target.id}
          say={say}
          onBack={() => go(null)}
          onTest={() => void act(target.id, () => api.testBackupTarget(target.id), `${target.name} tested.`)}
          onUnlock={() => void act(target.id, () => api.unlockBackupTarget(target.id), `${target.name} is not locked.`)}
          onOpened={() => void load()}
          onGo={(p) => go({ page: p, id: target.id })}
        />
      );
    const toPlace = () => go({ page: 'place', id: target.id });
    const pkg = o.packages.find((p) => p.id === target.packageId);
    return (
      <InPage.Provider value={target.name}>
        {view.page === 'restore' ? (
          <RestoreFromPlace target={target} instances={c.data.instances} onBack={toPlace} onAction={(a) => (go(null), void c.start(a))} />
        ) : view.page === 'remove' ? (
          <RemovePlace target={target} onBack={toPlace} onRemoved={finish} />
        ) : pkg ? (
          <PlaceForm pkg={pkg} existing={target} onBack={toPlace} onDone={placeDone} />
        ) : (
          <Dialog title={`Change ${target.name}`} onClose={toPlace}>
            <p>The app behind this place is not installed any more. Remove the place, or install the app again.</p>
          </Dialog>
        )}
      </InPage.Provider>
    );
  };
  const backFrom = () => go(view?.page === 'new' ? { page: 'add' } : target && view?.page !== 'place' ? { page: 'place', id: target.id } : null);

  return (
    <SubPage
      {...head}
      lead={<span className={lead.warn ? 'warn' : ''}>{lead.text}</span>}
      {...(on.length > 0 && !running
        ? {
            action: (
              <button className="btn primary" disabled={busy === 'all' || !o.available} onClick={() => void runAll()}>
                Back up now
              </button>
            ),
          }
        : {})}
    >
      {card && <RecoveryCard harbor words={card} title="Your Harbor recovery key" note="Write these 12 words down and keep them away from this machine. They open every app this Harbor encrypts, and every backup it makes, on any machine." onDismiss={() => setCard(null)} />}
      {!view && (error || msg) && <div>{say}</div>}
      {!o.available && <p className="error small">{o.reason}</p>}
      {running && (
        <div className="bk-total">
          <div className="bk-bar" role="progressbar" aria-label="All backups" aria-valuemin={0} aria-valuemax={100} aria-valuenow={total.percent}>
            <span style={{ width: `${total.percent}%` }} />
          </div>
          <span className="small muted">
            {total.percent}% · {fmtBytes(total.doneBytes)} of {fmtBytes(total.totalBytes)} · {jobApps.filter((a) => !live.has(a.instanceId)).length} of {plural(jobApps.length, 'app')}
          </span>
        </div>
      )}
      <div className="set-groups">
        <RowGroup level={2} title="Where they go">
          {o.targets.map((t) => {
            const s = placeState(t);
            return <GoRow key={t.id} id={`place-${t.id}`} label={t.name} dot={s.dot} sub={t.note ?? (t.packageName !== t.name ? t.packageName : undefined)} value={s.text} warn={s.warn} onGo={() => go({ page: 'place', id: t.id })} />;
          })}
          <GoRow label="Add a place…" id="add" disabled={!o.available} onGo={() => go({ page: 'add' })} />
        </RowGroup>
        <RowGroup level={2} title="When">
          <GoRow label="How often" id="often" value={cadenceText(policy)} onGo={() => go({ page: 'often' })} />
          <GoRow label="How far back you can go" id="far" value={keepText(policy.retention)} onGo={() => go({ page: 'far' })} />
          <GoRow label="What ran lately" id="runs" onGo={() => go({ page: 'runs' })} />
        </RowGroup>
        <RowGroup level={2} title="Apps">
          {o.apps.length === 0 ? (
            <InfoRow label="No apps yet" sub="An app you install shows here." />
          ) : (
            <SwitchRow
              label="Back up every app"
              sub={!canTurnOn ? 'Add a place first' : 'The apps you have now. A new app starts without backups.'}
              name="Back up every app"
              checked={optimistic ?? everyOn}
              disabled={busy === 'every' || eligible.length === 0 || (!everyOn && !canTurnOn)}
              onChange={(want) => (want ? void everyApp(true) : setStopping(true))}
            />
          )}
          {shown.map((a) => {
            const s = appState(a, live.get(a.instanceId), o.policy.paused);
            const inst = c.data.instances.find((i) => i.id === a.instanceId);
            const row = { label: inst ? appLabel(inst, c.data.instances) : a.name, sub: appNote(a), value: s.text };
            return inst ? <GoRow key={a.instanceId} {...row} id={`app-${a.instanceId}`} warn={s.warn} icon={<InstanceIcon inst={inst} size={34} />} onGo={() => onApp(inst, 'backups')} /> : <InfoRow key={a.instanceId} {...row} />;
          })}
          {shown.length < sorted.length && <GoRow label={`Show all ${sorted.length}`} onGo={() => setAll(true)} />}
        </RowGroup>
        <p className="muted small set-foot">
          Harbor locks the backups before they leave. Your <a href="#/settings/recovery">recovery key</a> opens them on any machine. To go back to an earlier day, open the app here. If the app is not on this machine, open the place that has its backups.
        </p>
        {view && (
          <PageWindow title="Backups" small page={JSON.stringify(view)} onBack={backFrom} onClose={() => go(null)} list={null}>
            {page()}
          </PageWindow>
        )}
      </div>
      {stopping && (
        <Dialog title="Stop backing up every app?" onClose={() => setStopping(false)}>
          <p>Harbor makes no more backups of {plural(on.length, 'app')}. The backups you have stay, and you can still go back to them.</p>
          <div className="row end">
            <button className="btn" onClick={() => setStopping(false)}>
              Cancel
            </button>
            <button className="btn danger" onClick={() => (setStopping(false), void everyApp(false))}>
              Stop backing up
            </button>
          </div>
        </Dialog>
      )}
    </SubPage>
  );
}
