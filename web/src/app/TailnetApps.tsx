import { useCallback, useEffect, useState, type ReactNode } from 'react';
import type { PlanDto, TailnetAllDto } from '../../../src/contracts/api';
import { ApiError, api, newIdempotencyKey } from '../api';
import { Dialog, InstanceIcon, appLabel } from './components';
import { shortUrl } from './reach-text';
import { InfoRow, SwitchRow } from './rows';
import type { Console } from './store';

type AppOnTailscale = TailnetAllDto['apps'][number];
const WAITS: Record<AppOnTailscale['state'], string> = { published: 'On Tailscale', pending: 'Gets its address next', waiting: 'Gets its address later', failed: 'Has no address yet', excluded: 'You keep it off' };

// Decision 177: “Every app, new ones too” is opt-in; turning it on is reviewed in a dialog that lists the apps, turning
// it off takes no address away. Below it one switch per app (decision 186). `children` are the rows that stand before
// it: the connection and Harbor itself. connected: before that there is nothing to choose, except to take away.
export function EveryAppOnTailscale({ c, connected, children }: { c: Console; connected: boolean; children: ReactNode }) {
  const [p, setP] = useState<TailnetAllDto | null>(null);
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  // Decision 186: the switches change nothing yet. pick = the rows the operator changed (instance id -> wants an address); Review makes
  // one ordinary expose/unexpose plan per change, the dialog lists them, Apply approves them all (each its own
  // operation in the tray, run in turn by the queue).
  const [pick, setPick] = useState<Record<string, boolean>>({});
  const [bulk, setBulk] = useState<{ plans: { plan: PlanDto; name: string; on: boolean }[]; errors: string[] } | null>(null);
  const load = useCallback(() => api.tailnetAll().then(setP, () => setP(null)), []);
  useEffect(() => {
    void load();
    const t = setInterval(() => void load(), 5000);
    return () => clearInterval(t);
  }, [load]);
  const set = async (fn: () => Promise<TailnetAllDto>) => {
    setBusy(true);
    setMsg(null);
    try {
      setP(await fn());
      await c.refresh();
    } catch (e) {
      setMsg(e instanceof ApiError ? `${e.message}. ${e.nextAction}` : String(e));
    } finally {
      setBusy(false);
    }
  };
  if (!p) return <ul className="rows">{children}</ul>;
  const offerCount = p.apps.filter((a) => a.url === null && a.state !== 'excluded').length;
  const toGet = p.apps.filter((a) => a.state !== 'published' && a.state !== 'excluded');
  const keptOff = p.apps.filter((a) => a.state === 'excluded');
  const nameOf = (a: AppOnTailscale) => {
    const inst = c.data.instances.find((i) => i.id === a.instanceId);
    return inst ? appLabel(inst, c.data.instances) : a.name;
  };
  const has = (a: AppOnTailscale) => a.url !== null;
  const wants = (a: AppOnTailscale) => pick[a.instanceId] ?? has(a);
  const changes = p.apps.filter((a) => wants(a) !== has(a));
  const canPublish = !p.reason;
  const selectAll = (on: boolean) => setPick(Object.fromEntries(p.apps.filter((a) => !a.space && on !== has(a) && (canPublish || !on)).map((a) => [a.instanceId, on])));
  const review = async () => {
    setBusy(true);
    setMsg(null);
    const plans: { plan: PlanDto; name: string; on: boolean }[] = [];
    // one line per reason, naming the apps it stopped (no free port left reads once, not once per app)
    const refused = new Map<string, string[]>();
    for (const a of changes) {
      const on = wants(a);
      try {
        plans.push({ plan: await api.plan({ kind: on ? 'expose' : 'unexpose', instanceId: a.instanceId, via: 'tailnet' }), name: nameOf(a), on });
      } catch (e) {
        const why = e instanceof ApiError ? `${e.message}. ${e.nextAction ?? ''}`.trim() : String(e);
        refused.set(why, [...(refused.get(why) ?? []), nameOf(a)]);
      }
    }
    setBulk({ plans, errors: [...refused].map(([why, names]) => `${names.join(', ')}: ${why}`) });
    setBusy(false);
  };
  const apply = async () => {
    if (!bulk) return;
    setBusy(true);
    const errors: string[] = [];
    for (const x of bulk.plans) {
      try {
        c.accepted((await api.submit(x.plan.id, newIdempotencyKey())).operation);
        // ticked by hand: no longer "kept off" either, so the app page's On Tailscale switch agrees with this list
        if (x.on && p?.except.includes(x.plan.instanceId)) await api.setTailnetAllIncluded(x.plan.instanceId, true);
      } catch (e) {
        errors.push(`${x.name}: ${e instanceof ApiError ? e.message : String(e)}`);
      }
    }
    setBulk(null);
    setPick({});
    setBusy(false);
    if (errors.length) setMsg(`Not changed: ${errors.join('; ')}`);
    void load();
  };
  const choose = p.apps.length > 0 && (canPublish || p.apps.some(has));
  const line = (a: AppOnTailscale) => {
    if (wants(a) !== has(a)) return wants(a) ? 'Gets an address' : 'Loses its address';
    const space = a.space ? `The space ${a.space.name} decides this for all its apps.` : null;
    if (a.url)
      return (
        <>
          <a href={a.url} target="_blank" rel="noopener noreferrer">
            {shortUrl(a.url)}
          </a>
          {space && ` · ${space}`}
        </>
      );
    if (p.enabled || p.asked.includes(a.instanceId)) return [WAITS[a.state], a.note, space].filter(Boolean).join(' · ');
    return space ?? undefined;
  };
  return (
    <>
      <div>
        <ul className="rows">
          {children}
          {(connected || p.enabled) && (
            <SwitchRow
              label="Every app, new ones too"
              sub={p.enabled ? 'Turning this off keeps every address it gave.' : 'Off: you choose the apps here'}
              name="Every app, new ones too"
              checked={p.enabled}
              disabled={busy}
              onChange={(on) => {
                if (!on) void set(() => api.setTailnetAll(false));
                else if (p.reason) setMsg(`Every app cannot get a Tailscale address yet: ${p.reason}. ${p.nextAction ?? ''}`);
                else setConfirm(true);
              }}
            />
          )}
        </ul>
        {p.status === 'waiting' && (
          <p className="rows-note warn" role="status">
            Waiting: {p.reason}. {p.nextAction}
          </p>
        )}
        {msg && (
          <p className="rows-note error" role="alert">
            {msg}
          </p>
        )}
      </div>
      {p.offer && (
        // decision 197: an existing Harbor is asked once; a new one starts this way
        <section className="offer-card" aria-label="Put your apps on Tailscale">
          <div>
            <strong>
              Put your {offerCount} other app{offerCount === 1 ? '' : 's'} on Tailscale?
            </strong>
            <p className="muted small">Asked once. Harbor never adds them without asking.</p>
          </div>
          <span className="row">
            <button className="btn small" disabled={busy} onClick={() => void set(() => api.dismissTailnetOffer())}>
              Not now
            </button>
            <button className="btn small primary" disabled={busy} onClick={() => setConfirm(true)}>
              Review {offerCount} app{offerCount === 1 ? '' : 's'}…
            </button>
          </span>
        </section>
      )}
      {choose && (
        <section aria-labelledby="ra-apps-h">
          <div className="rows-head">
            <h2 id="ra-apps-h" className="rows-title">
              Apps
            </h2>
            <span>
              <button className="btn ghost small" disabled={busy || !canPublish} onClick={() => selectAll(true)}>
                Select all
              </button>
              <button className="btn ghost small" disabled={busy} onClick={() => selectAll(false)}>
                Select none
              </button>
            </span>
          </div>
          <ul className="rows" aria-label="Apps on Tailscale">
            {p.apps.map((a) => {
              const inst = c.data.instances.find((i) => i.id === a.instanceId);
              return (
                <SwitchRow
                  key={a.instanceId}
                  {...(inst ? { icon: <InstanceIcon inst={inst} size={34} /> } : {})}
                  label={nameOf(a)}
                  sub={line(a)}
                  name={`${nameOf(a)} on Tailscale`}
                  checked={wants(a)}
                  disabled={busy || Boolean(a.space) || (!has(a) && !canPublish)}
                  onChange={(on) => setPick({ ...pick, [a.instanceId]: on })}
                />
              );
            })}
          </ul>
          {p.apps.some((a) => a.state === 'failed' && !a.url) && (
            <ul className="rows rows-more">
              {p.apps
                .filter((a) => a.state === 'failed' && !a.url)
                .map((a) => (
                  <InfoRow key={a.instanceId} dot="bad" label={`${nameOf(a)} did not get its address`} sub={a.note}>
                    <button className="btn small" disabled={busy} onClick={() => void set(() => api.setTailnetAllIncluded(a.instanceId, true))} aria-label={`Try again: the Tailscale address of ${nameOf(a)}`}>
                      Try again
                    </button>
                  </InfoRow>
                ))}
            </ul>
          )}
          {changes.length > 0 && (
            // nothing changes before the review: the switches only say what the person wants
            <div className="rows-review" role="group" aria-label="Your changes">
              <button className="btn primary" disabled={busy} onClick={() => void review()}>
                Review {changes.length} change{changes.length === 1 ? '' : 's'}
              </button>
              <button className="btn" disabled={busy} onClick={() => setPick({})}>
                Undo
              </button>
            </div>
          )}
        </section>
      )}
      {bulk && (
        <Dialog title="Change Tailscale addresses?" onClose={() => setBulk(null)}>
          {bulk.plans.some((x) => x.on) && (
            <>
              <p>These apps get an address on Tailscale: any device in your Tailscale network can open them.</p>
              <ul aria-label="Apps that get a Tailscale address">
                {bulk.plans
                  .filter((x) => x.on)
                  .map((x) => (
                    <li key={x.plan.id}>
                      {x.name} <span className="muted small url">· {x.plan.exposure?.url ?? 'Tailscale'}</span>
                    </li>
                  ))}
              </ul>
            </>
          )}
          {bulk.plans.some((x) => !x.on) && (
            <>
              <p>These apps lose their Tailscale address. “Every app, new ones too” leaves them off from then on:</p>
              <ul aria-label="Apps that lose their Tailscale address">
                {bulk.plans
                  .filter((x) => !x.on)
                  .map((x) => (
                    <li key={x.plan.id}>
                      {x.name}
                      {x.plan.warnings.length ? <span className="muted small"> · {x.plan.warnings.join(' ')}</span> : null}
                    </li>
                  ))}
              </ul>
            </>
          )}
          {bulk.errors.length > 0 && (
            <div className="warn small" role="alert">
              <p>Cannot change:</p>
              <ul>
                {bulk.errors.map((x) => (
                  <li key={x}>{x}</li>
                ))}
              </ul>
            </div>
          )}
          <p className="muted small">They run one after another, and the queue shows each one.</p>
          <div className="row end">
            <button className="btn" onClick={() => setBulk(null)}>
              Cancel
            </button>
            <button className="btn primary" disabled={busy || bulk.plans.length === 0} onClick={() => void apply()}>
              Apply {bulk.plans.length} change{bulk.plans.length === 1 ? '' : 's'}
            </button>
          </div>
        </Dialog>
      )}
      {confirm && (
        <Dialog title="Give every app a Tailscale address?" onClose={() => setConfirm(false)}>
          <p>Every app gets an address on Tailscale: any device in your Tailscale network can open it.</p>
          {toGet.length > 0 ? (
            <>
              <p className="muted small">These apps get one, one at a time, and the queue shows each one:</p>
              <ul aria-label="Apps that get a Tailscale address">
                {toGet.map((a) => (
                  <li key={a.instanceId}>
                    {nameOf(a)}
                    {a.state === 'waiting' && a.note ? <span className="muted small"> · {a.note}</span> : null}
                  </li>
                ))}
              </ul>
            </>
          ) : (
            <p className="muted small">Every app already has one.</p>
          )}
          {keptOff.length > 0 && (
            <p className="muted small">
              Kept off (you removed their address, or switched them off in the app's settings): {keptOff.map((a) => nameOf(a)).join(', ')}. Switch one back on there to include it.
            </p>
          )}
          <p className="muted small">New installs get theirs once they run, before you have created their account: create it right away. Their main address does not change. Turning this off later never removes an address.</p>
          <p className="muted small">They share the one Tailscale name of your machine, one port each. Harbor keeps each app's login cookies to itself.</p>
          <div className="row end">
            <button className="btn" onClick={() => setConfirm(false)}>
              Cancel
            </button>
            <button
              className="btn primary"
              disabled={busy}
              onClick={() => {
                setConfirm(false);
                void set(() => api.setTailnetAll(true));
              }}
            >
              Give every app an address
            </button>
          </div>
        </Dialog>
      )}
    </>
  );
}

