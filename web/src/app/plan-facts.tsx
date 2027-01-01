import { portReach } from '../../../src/contracts/port-text';
import type { ReactNode } from 'react';
import type { PlanDto } from '../../../src/contracts/api';
import { endpointUrlHere } from './components';
import { gpuReviewText } from './gpu-text';
import { reachText } from './reach-text';
import { InfoRow } from './rows';
import { settingText } from './setting-draft';

const ABOUT_DATA = new Set<PlanDto['kind']>(['install', 'reinstall', 'remove', 'purge', 'restore', 'move', 'seal']);

// What a review says about a change, one row per fact, in the words of the install page. Every kind of plan draws the same
// rows; a kind without a fact has no row for it.
export function Facts({ plan, children }: { plan: PlanDto; children?: ReactNode }) {
  const first = plan.endpoints[0];
  const u = plan.update;
  const reach = first && plan.kind === 'install' ? reachText({ home: Boolean(first.urls.lan || first.urls.lanSecure), tailscale: Boolean(plan.onTailnet), internet: plan.exposure?.via === 'public' }) : null;
  const rows = [
    reach && first && <InfoRow key="reach" label="Who can open it" sub={<span className="url">{endpointUrlHere(first)}</span>} value={reach} />,
    plan.location && <InfoRow key="place" label="Where it lives" sub="Encrypted" value={plan.location.onDrive ? 'Your drive' : 'This machine'} />,
    !plan.location && plan.kind === 'install' && <InfoRow key="plain" label="Not encrypted" warn sub="Its data is in plain Docker volumes" />,
    ...plan.ports.map((x) => <InfoRow key={`port-${x.id}`} label={`Port ${x.hostPort}, on every network`} sub={`${x.protocol.toUpperCase()} · ${x.purpose}. ${portReach(x)}.`} />),
    // only where the data is what the change is about; an update names what it adds in a row below
    ...(ABOUT_DATA.has(plan.kind) ? plan.storage : []).map((s) => (
      <InfoRow
        key={`data-${s.id}`}
        label={s.purpose || s.id}
        sub={
          s.mode === 'external' ? (
            <>
              Your folder <code className="path">{s.hostPath}</code>
              {s.readOnly ? ' · the app can only read it' : ''} · not encrypted
            </>
          ) : s.mode === 'home' ? (
            'Encrypted with the app'
          ) : s.state === 'existing' && plan.kind !== 'purge' ? (
            'Kept from before'
          ) : undefined
        }
      />
    )),
    ...plan.links
      .filter((l) => l.change !== 'keep')
      .map((l) => (
        <InfoRow
          key={`link-${l.id}`}
          label={l.change === 'clear' ? `No longer linked: ${l.id}` : l.provider ? `Talks privately to ${l.provider.name}` : `${l.purpose}: not linked yet`}
          sub={
            l.change === 'clear' ? undefined : l.provider ? (
              <>
                {l.purpose} · at <code>{l.provider.url}</code>, on a network only these two join
              </>
            ) : (
              'Optional'
            )
          }
        />
      )),
    // decision 180: what a configure plan changes, and what an update resets or drops
    ...(plan.settings ?? [])
      .filter((x) => !x.ask)
      .map((x) => (
        <InfoRow
          key={`setting-${x.id}`}
          label={x.label}
          sub={
            x.change === 'dropped'
              ? `No longer part of this release${x.previous !== null ? `. Your value ${settingText(x, x.previous)} is dropped` : ''}`
              : x.change === 'reset'
                ? `Back to the default. This release no longer allows ${x.previous !== null ? settingText(x, x.previous) : 'your value'}`
                : x.previous !== null
                  ? `It was ${settingText(x, x.previous)}`
                  : undefined
          }
          value={x.change === 'dropped' ? undefined : x.change === 'reset' ? settingText(x, x.default) : `${settingText(x, x.value)}${x.value === x.default ? ' (default)' : ''}`}
        />
      )),
    // decision 179: already allowed (an update): say what the app gets on this machine now
    plan.gpu && !plan.permissions.some((x) => x.permission === 'gpu') && <InfoRow key="gpu" label="Graphics card" sub={gpuReviewText(plan.gpu, false)} />,
    u && u.newStorage.length > 0 && <InfoRow key="new-storage" label="New storage" sub={u.newStorage.join(', ')} />,
    u && u.newEndpoints.length > 0 && <InfoRow key="new-endpoints" label={u.newEndpoints.length === 1 ? 'A new address' : 'New addresses'} sub={u.newEndpoints.join(', ')} />,
    u && u.newSecrets.length > 0 && <InfoRow key="new-secrets" label={u.newSecrets.length === 1 ? 'A new secret' : `${u.newSecrets.length} new secrets`} sub={u.newSecrets.join(', ')} />,
    // not a link: nothing answers there until this plan is approved and has run
    plan.exposure && (
      <InfoRow
        key="exposure"
        label="Address"
        sub={
          <>
            <span className="url">{plan.exposure.url}</span> (once you approve)
            {plan.exposure.protection === 'basic' ? ', behind a generated password' : ''}
            {plan.exposure.makePrimary ? '. It becomes the address the app uses for itself' : ''}
          </>
        }
        value={plan.exposure.via === 'tailnet' ? 'Tailscale' : plan.exposure.via === 'proxy' ? 'Your own proxy' : 'The internet'}
      />
    ),
  ].filter(Boolean);
  if (!rows.length && !children) return null;
  return (
    <ul className="rows">
      {children}
      {rows}
    </ul>
  );
}
