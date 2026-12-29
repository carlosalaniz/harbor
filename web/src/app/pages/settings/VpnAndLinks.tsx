import { useEffect, useState } from 'react';
import type { LinkDto } from '../../../../../src/contracts/api';
import { api } from '../../../api';
import { Dialog, InstanceIcon, appLabel } from '../../components';
import { GoRow, InfoRow, RowGroup } from '../../rows';
import { linkRow } from '../../settings-text';
import type { Console } from '../../store';
import { SubPage } from '../../SubPage';
import { Vpn } from '../Vpn';
import { Say, errText, type PageHead } from './parts';

export function VpnAndLinks({ c, head }: { c: Console; head: PageHead }) {
  return (
    <SubPage {...head}>
      <Vpn c={c} />
      <PrivateLinks c={c} />
    </SubPage>
  );
}

// Decision 126: every app link on this machine. Each link is its own Harbor-owned network joining only
// the app that asked for it and the one service of the app it talks to; databases never join.
function PrivateLinks({ c }: { c: Console }) {
  const [items, setItems] = useState<LinkDto[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<LinkDto | null>(null);
  useEffect(() => {
    api.links().then(setItems, (e) => setError(errText(e)));
  }, []);
  const { instances } = c.data;
  const app = (id: string) => instances.find((i) => i.id === id);
  const name = (id: string, fallback: string) => {
    const inst = app(id);
    return inst ? appLabel(inst, instances) : fallback;
  };
  return (
    <>
      {error && <Say said={{ tone: 'bad', text: error }} />}
      {items && (
        <RowGroup title="Private links between two apps" level={2}>
          {items.length === 0 && <InfoRow label="No links yet" sub="An app that needs another app asks for it when you install it." />}
          {items.map((l) => {
            const inst = app(l.consumer.instanceId);
            return <GoRow key={`${l.consumer.instanceId}-${l.id}`} {...linkRow(l, name)} {...(inst ? { icon: <InstanceIcon inst={inst} size={34} /> } : {})} onGo={() => setOpen(l)} />;
          })}
        </RowGroup>
      )}
      {open && (
        <Dialog title={linkRow(open, name).label} onClose={() => setOpen(null)}>
          <p>Apps are isolated from each other. A link gives two apps a private network of their own: only the app that asked and the one part of the other app it talks to are in it, and it has no way to the internet.</p>
          <dl className="kv">
            <dt>What for</dt>
            <dd>{open.purpose}</dd>
            <dt>State</dt>
            <dd>{open.state === 'active' ? 'Linked' : open.state === 'dormant' ? 'Paused' : 'Needs an app'}</dd>
            {open.url && (
              <>
                <dt>Address in it</dt>
                <dd>
                  <code>{open.url}</code>
                </dd>
              </>
            )}
            <dt>Network</dt>
            <dd>
              <code>{open.network}</code>
            </dd>
          </dl>
          {open.note && <p className="muted small">{open.note}</p>}
          <p className="muted small">To change it: the settings of {name(open.consumer.instanceId, open.consumer.name)} → Works with.</p>
          <div className="row end">
            {app(open.consumer.instanceId) && (
              <a className="btn" href={`#/app/${open.consumer.instanceId}`}>
                Open its settings
              </a>
            )}
            <button className="btn primary" onClick={() => setOpen(null)}>
              Close
            </button>
          </div>
        </Dialog>
      )}
    </>
  );
}
