import { useCallback, useEffect, useState } from 'react';
import type { HostStorageDto, SystemMetricsDto } from '../../../../src/contracts/api';
import { api } from '../../api';
import { machineFacts, type Fact } from '../home-text';

// The disks of this machine for Home, asked once for all of its parts (the panel and the line about a drive). What the
// server said last is kept while the console is open, so that the panel has its size at once on the way back to Home.
let lastStorage: HostStorageDto | null = null;
export function useHostStorage(): { storage: HostStorageDto | null; reload: () => void } {
  const [storage, setStorage] = useState(lastStorage);
  const reload = useCallback(() => {
    api.hostStorage().then(
      (s) => setStorage((lastStorage = s)),
      () => {},
    );
  }, []);
  useEffect(() => {
    reload();
    const t = setInterval(reload, 10_000);
    return () => clearInterval(t);
  }, [reload]);
  return { storage, reload };
}

function FactCell({ f }: { f: Fact }) {
  return (
    <li>
      <a className={`fact tone-${f.tone}`} href={f.href}>
        <span className="fact-name">
          <span>{f.name}</span>
          {f.note && <b> · {f.note}</b>}
        </span>{' '}
        <span className="fact-value">
          <b>{f.value}</b>
          {f.of && ` ${f.of}`}
        </span>
        <span className="fact-bar" aria-hidden="true">
          <span style={{ width: `${f.used}%` }} />
        </span>
      </a>
    </li>
  );
}

// Decision 366. On a phone the arrow folds the panel to the greeting. Not saved on purpose: a reload brings the numbers back.
let foldedHere = false;

/** The greeting, and under it how the machine is: processor, memory and every disk. */
export function MachinePanel({ hello, line, metrics, dockerAvailable, storage }: { hello: string; line: string | null; metrics: SystemMetricsDto | null; dockerAvailable: boolean | null; storage: HostStorageDto | null }) {
  const [folded, setFolded] = useState(foldedHere);
  const { offline, facts, more } = machineFacts(metrics, dockerAvailable, storage);
  return (
    <div className={`home-panel ${folded ? 'folded' : ''}`}>
      <button className="btn ghost home-fold" aria-expanded={!folded} aria-controls="home-facts" aria-label="Processor, memory and disks" onClick={() => setFolded((foldedHere = !folded))}>
        <span aria-hidden="true" />
      </button>
      <h1>{hello}</h1>
      {line && <p className="muted">{line}</p>}
      {offline && (
        <p className="home-offline">
          <a href="#/settings/overview">
            <span className="dot tone-bad" aria-hidden="true" /> Docker is offline. Apps cannot run until it is back.
          </a>
        </p>
      )}
      <ul className="home-facts" id="home-facts" aria-label="This machine">
        {facts.map((f) => (
          <FactCell key={f.key} f={f} />
        ))}
        {more > 0 && (
          <li>
            <a className="fact-more" href="#/settings/storage">
              {more === 1 ? '1 more disk' : `${more} more disks`} ›
            </a>
          </li>
        )}
      </ul>
    </div>
  );
}
