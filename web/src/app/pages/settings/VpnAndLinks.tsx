import { useEffect, useState } from 'react';
import type { LinkDto } from '../../../../../src/contracts/api';
import { api } from '../../../api';
import { Pill } from '../../components';
import { Vpn } from '../Vpn';
import type { Console } from '../../store';

export function VpnAndLinks({ c }: { c: Console }) {
  return (
    <>
      <Vpn c={c} />
      <InternalNetworks />
    </>
  );
}

// Decision 126: every app link on this machine. Each link is its own Harbor-owned network joining only
// the app that asked for it and the one service of the app it talks to; databases never join.
function InternalNetworks() {
  const [items, setItems] = useState<LinkDto[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    api.links().then(setItems, (e: Error) => setError(e.message));
  }, []);
  return (
    <section className="card" aria-labelledby="links-h">
      <h2 id="links-h">Internal networks</h2>
      <p className="muted small">
        Apps are isolated from each other. When an app needs another one (an assistant that reads your documents app, say), Harbor gives the two a private network of their own: only the app that asked and the one
        service it talks to join it, under a fixed name. Nothing else on this machine can use it, and it has no route to the internet.
      </p>
      {error && <p className="error">{error}</p>}
      {items && items.length === 0 && <p className="muted">No app links yet. Apps that need another app ask for it when you install them.</p>}
      {items && items.length > 0 && (
        <ul className="addresses">
          {items.map((l) => (
            <li key={`${l.consumer.instanceId}-${l.id}`}>
              <Pill tone={l.state === 'active' ? 'ok' : l.optional ? 'muted' : 'warn'}>{l.state === 'active' ? 'linked' : l.state === 'dormant' ? 'paused' : 'needs a provider'}</Pill> <strong>{l.consumer.name}</strong> →{' '}
              {l.provider ? <strong>{l.provider.name}</strong> : <span className="muted">no provider</span>} <span className="muted small">· {l.purpose}</span>
              <br />
              <span className="muted small">
                network <code>{l.network}</code>
                {l.url ? (
                  <>
                    {' '}
                    · reached as <code>{l.url}</code>
                  </>
                ) : null}
                {l.note ? ` · ${l.note}` : ''}
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
