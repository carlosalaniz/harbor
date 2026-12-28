import type { Dispatch, ReactNode, SetStateAction } from 'react';
import type { CatalogItemDto } from '../../../../src/contracts/api';

export type Claim = CatalogItemDto['claims'][number];

export function FolderChoice({ c, folders, setPicking }: { c: Claim; folders: Record<string, string>; setPicking: (claimId: string) => void }) {
  return (
    <div className="folder-choice">
      <button className="btn" onClick={() => setPicking(c.id)} aria-label={`${folders[c.id] ? 'Change' : 'Choose'} folder for ${c.purpose}`}>
        {folders[c.id] ? 'Change folder…' : 'Choose folder…'}
      </button>
      {folders[c.id] ? <code className="path">{folders[c.id]}</code> : <span className="muted small">{c.external!.hint}</span>}
      <input className="visually-hidden" readOnly value={folders[c.id] ?? ''} aria-label={`Folder for ${c.purpose}`} tabIndex={-1} />
    </div>
  );
}

export function OwnFolderChoices({ optionalFolders, folders, setFolders, setPicking }: { optionalFolders: Claim[]; folders: Record<string, string>; setFolders: Dispatch<SetStateAction<Record<string, string>>>; setPicking: (claimId: string) => void }) {
  return optionalFolders.map((c) => (
    <div key={c.id} className="claim">
      <label className="check">
        <input type="checkbox" checked={c.id in folders} onChange={(e) => (e.target.checked ? setFolders((f) => ({ ...f, [c.id]: f[c.id] ?? '' })) : setFolders(({ [c.id]: _drop, ...rest }) => rest))} /> Keep{' '}
        {c.purpose.charAt(0).toLowerCase() + c.purpose.slice(1)} in a folder of my own (not encrypted)
        {c.external!.readOnly && <span className="muted small"> · read-only</span>}
      </label>
      {c.id in folders && <FolderChoice c={c} folders={folders} setPicking={setPicking} />}
    </div>
  ));
}

export function FilesStep({ item, sectionId, ownFolderChoices }: { item: CatalogItemDto; sectionId: string; ownFolderChoices: ReactNode }) {
  return (
    <section className="install-section" aria-labelledby={`${sectionId}-files`}>
      <h3 className="section-kicker" id={`${sectionId}-files`}>
        Where are your files?
      </h3>
      <p className="muted small">Already have them in a folder or on a drive? Choose it here. Otherwise {item.name} keeps its files with the app.</p>
      {ownFolderChoices}
    </section>
  );
}
