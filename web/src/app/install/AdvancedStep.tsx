import type { ReactNode } from 'react';
import type { CatalogItemDto } from '../../../../src/contracts/api';
import { testedText } from '../access-text';
import { categoryLabel } from '../format';

interface Props {
  item: CatalogItemDto;
  copyMode: boolean; // the name is asked at the top then
  name: string;
  setName: (name: string) => void;
  nameError: string | null;
  nameBlocked: boolean;
  customPass: boolean;
  setCustomPass: (on: boolean) => void;
  passphrase: string;
  setPassphrase: (passphrase: string) => void;
  showPass: boolean;
  setShowPass: (show: boolean) => void;
  genPassphrase: () => void;
  ownFolderChoices: ReactNode; // null when the page asks for the folders up front, or there are none
  storedAt: string;
  installed: number;
  onRemovePackage: (() => void) | undefined;
}

// Everything that can wait: name, own passphrase, own folders, versions.
export function AdvancedStep({ item, copyMode, name, setName, nameError, nameBlocked, customPass, setCustomPass, passphrase, setPassphrase, showPass, setShowPass, genPassphrase, ownFolderChoices, storedAt, installed, onRemovePackage }: Props) {
  return (
    <details className="advanced">
      <summary>More options: name, passphrase, {ownFolderChoices ? 'folders, ' : ''}technical details</summary>
      <div className="advanced-body">
        {!copyMode && (
          <label className="small">
            Instance name (optional)
            <input value={name} onChange={(e) => setName(e.target.value)} pattern="[a-z][a-z0-9-]{0,62}" placeholder={item.id} aria-label={`Instance name for ${item.name}`} aria-invalid={nameBlocked} />
            {nameError && (
              <span className="error small" role="alert">
                {nameError}
              </span>
            )}
          </label>
        )}
        {!customPass ? (
          <p className="muted small">
            <button className="btn ghost" type="button" onClick={() => setCustomPass(true)}>
              Use my own passphrase instead…
            </button>
          </p>
        ) : (
          <label className="small">
            Encryption passphrase (8+ characters). Write it down: losing it loses the data. Only needed to open {item.name} where your Harbor recovery key is not available, for example on a drive you hand
            to someone else.
            <span className="row">
              <input value={passphrase} onChange={(e) => setPassphrase(e.target.value)} type={showPass ? 'text' : 'password'} autoComplete="new-password" aria-label="Encryption passphrase for this app" placeholder="correct horse battery staple" />
              <button className="btn ghost" type="button" onClick={() => setShowPass(!showPass)} aria-label={showPass ? 'Hide passphrase' : 'Show passphrase'}>
                {showPass ? 'Hide' : 'Show'}
              </button>
              <button className="btn ghost" type="button" onClick={genPassphrase} aria-label="Generate a recovery key">
                Generate
              </button>
            </span>
          </label>
        )}
        {ownFolderChoices}
        <dl className="tech">
          <dt>Stored at</dt>
          <dd>
            <code className="path">{storedAt}</code>
          </dd>
          <dt>Data</dt>
          <dd>{item.storage ? `${item.storage} data volume${item.storage > 1 ? 's' : ''}, kept when you remove the app` : 'No data of its own'}</dd>
          <dt>Version</dt>
          <dd>
            {[
              item.version ? `Version ${item.version.replace(/^v(?=\d)/, '')}` : null,
              `Harbor package revision ${item.revision}`,
              testedText(item),
            ]
              .filter(Boolean)
              .join(' · ')}
          </dd>
          <dt>About</dt>
          <dd>
            {categoryLabel(item.presentation.category)}
            {item.presentation.developer ? ` · by ${item.presentation.developer}` : ''}
          </dd>
          {item.presentation.releaseNotes && (
            <>
              <dt>Release notes</dt>
              <dd>{item.presentation.releaseNotes}</dd>
            </>
          )}
        </dl>
        {item.origin === 'local' && onRemovePackage && (
          <p className="muted small">
            This package was uploaded to this Harbor.{' '}
            {installed > 0 ? (
              'Uninstall its apps completely before removing it.'
            ) : (
              <button className="btn ghost danger" onClick={onRemovePackage} aria-label={`Remove package ${item.name}`}>
                Remove package
              </button>
            )}
          </p>
        )}
      </div>
    </details>
  );
}
