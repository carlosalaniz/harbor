import type { CatalogItemDto, InstanceSummary } from '../../../../src/contracts/api';
import { linkCandidates } from '../app-links';
import { appLabel } from '../components';

// Decision 126: the installed app that satisfies each link of the package.
export function LinksStep({ item, instances, linkSel, linkPick, setLinkPick }: { item: CatalogItemDto; instances: InstanceSummary[]; linkSel: (l: CatalogItemDto['links'][number]) => string; linkPick: Record<string, string>; setLinkPick: (pick: Record<string, string>) => void }) {
  return (
    <fieldset className="storage-choices">
      <legend>Talks privately to</legend>
      <p className="muted small">Only these two apps are connected; everything else stays separate.</p>
      {item.links.map((l) => {
        const cands = linkCandidates(l, instances);
        return (
          <label key={l.id} className="small">
            <span>
              {l.purpose}
              {l.optional ? <span className="muted"> · optional</span> : null}
            </span>
            {cands.length ? (
              <select value={linkSel(l)} onChange={(e) => setLinkPick({ ...linkPick, [l.id]: e.target.value })} aria-label={`Provider for ${l.id}`}>
                {l.optional && <option value="">None for now</option>}
                {cands.map((i) => (
                  <option key={i.id} value={i.id}>
                    {appLabel(i)} ({i.name})
                  </option>
                ))}
              </select>
            ) : (
              <span className={l.optional ? 'muted small' : 'warn small'} role={l.optional ? undefined : 'alert'}>
                {l.optional ? "Nothing to link to yet; you can link it later in the app's settings." : `Install ${l.packages ? l.packages.join(' or ') : 'the app it talks to'} first.`}
              </span>
            )}
          </label>
        );
      })}
    </fieldset>
  );
}
