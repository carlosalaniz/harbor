import { useEffect, useState } from 'react';
import type { CatalogItemDto, InstanceSummary, PackageSourceDto } from '../../../../src/contracts/api';
import { api } from '../../api';
import { AppIcon, UpdateButton, copiesOf, outdatedCopy } from '../components';
import { fmtVersion } from '../format';
import type { Console } from '../store';
import { Repositories } from './Repos';

// App Store → Your own apps: what the operator added, from a repository or from a zip file.
export function OwnApps({ c, onOpen, onManage, onAdd }: { c: Console; onOpen: (item: CatalogItemDto) => void; onManage: (i: InstanceSummary) => void; onAdd: () => void }) {
  const [sources, setSources] = useState<PackageSourceDto[] | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const load = () =>
    api.packageSources().then(
      (r) => {
        setSources(r);
        setFailed(null);
      },
      (e: unknown) => setFailed(e instanceof Error ? e.message : String(e)),
    );
  useEffect(() => {
    const t = setInterval(() => void load(), 30_000);
    return () => clearInterval(t);
  }, []);
  // an app added in the window refreshes the catalog: its row shows at once, not on the next poll
  useEffect(() => {
    void load();
  }, [c.data.catalog]);
  const zips = sources ? c.data.catalog.filter((i) => i.origin === 'local' && !sources.some((s) => s.packageId === i.id)) : [];
  return (
    <section className="own-apps" aria-labelledby="own-h">
      <a className="sub-back" href="#/store">
        <span aria-hidden="true">‹ </span>
        App Store
      </a>
      <div className="row between wrap">
        <div>
          <h1 id="own-h" className="page-h">
            Your own apps
          </h1>
          <p className="muted">A new commit becomes an update. If it does not start, Harbor goes back to the old one.</p>
        </div>
        <button className="btn primary" onClick={onAdd}>
          Add an app
        </button>
      </div>
      <Repositories c={c} sources={sources} failed={failed} reload={load} onOpen={onOpen} onManage={onManage} />
      {zips.length > 0 && (
        <section aria-labelledby="zips-h" className="own-zips">
          <h2 id="zips-h">From a zip file</h2>
          <ul className="plain card">
            {zips.map((i) => {
              const copies = copiesOf(i.id, c.data.instances).active;
              const outdated = outdatedCopy(copies);
              return (
                <li key={i.id} className="row between">
                  <button className="btn ghost own-zip" onClick={() => onOpen(i)}>
                    <AppIcon packageId={i.id} icon={i.presentation.icon} name={i.name} size={40} />
                    <span>
                      <strong>{i.name}</strong>
                      <span className="muted small">{[i.version ? fmtVersion(i.version) : `Revision ${i.revision}`, copies.length ? 'installed' : 'not installed'].join(' · ')}</span>
                    </span>
                  </button>
                  {outdated && <UpdateButton inst={outdated} copies={copies} onUpdate={(inst) => void c.start({ kind: 'update', instance: inst })} />}
                </li>
              );
            })}
          </ul>
        </section>
      )}
    </section>
  );
}
