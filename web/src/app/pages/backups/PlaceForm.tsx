import { useState, type FormEvent } from 'react';
import type { BackupTargetDto, BackupTargetPackageDto, BackupsOverviewDto } from '../../../../../src/contracts/api';
import { ApiError, api } from '../../../api';
import { BackupFolderPicker, FolderField } from '../../backup-folder';
import { Dialog } from '../../components';
import { GoRow } from '../../rows';
import { errText, relayNote } from './shared';

// Decision 227: an app that holds backups is offered once; after that it is a place like any other. A beta comes last.
const offered = (o: BackupsOverviewDto) => o.packages.filter((p) => !p.app || !o.targets.some((t) => t.packageId === p.id)).sort((a, b) => Number(a.status === 'beta') - Number(b.status === 'beta'));
const firstSentence = (s: string) => s.split(/\.\s/)[0]!.replace(/\.$/, '');

export function PlaceTypes({ o, onBack, onPick }: { o: BackupsOverviewDto; onBack: () => void; onPick: (packageId: string) => void }) {
  return (
    <Dialog title="Where should backups go?" onClose={onBack}>
      <ul className="rows">
        {offered(o).map((p) => {
          const stopped = p.app && !p.app.running;
          return <GoRow key={p.id} id={p.id} label={p.name} sub={stopped ? `Start ${p.name} first` : firstSentence(p.description)} value={p.app ? 'App' : p.status === 'beta' ? 'Still a beta' : undefined} disabled={Boolean(stopped)} onGo={() => onPick(p.id)} />;
        })}
      </ul>
    </Dialog>
  );
}

// The form of a place, new or existing. Its fields come from the package of the place.
export function PlaceForm({ pkg, existing, onBack, onDone }: { pkg: BackupTargetPackageDto; existing?: BackupTargetDto; onBack: () => void; onDone: (r: { target: BackupTargetDto; recoveryKey: string | null }) => void }) {
  const [name, setName] = useState(existing?.name ?? pkg.name);
  const [values, setValues] = useState<Record<string, string>>(existing?.values ?? {});
  const [picking, setPicking] = useState<string | null>(null); // the folder field being browsed for
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Decision 169: an SFTP server Harbor has not seen before answers with its key fingerprint; the operator
  // compares it with the server's own and trusts it explicitly (nothing is pinned on first contact).
  const [unconfirmed, setUnconfirmed] = useState<{ fingerprint: string; message: string; nextAction: string } | null>(null);
  const save = async (override: Record<string, string> = {}) => {
    setBusy(true);
    setError(null);
    setUnconfirmed(null);
    try {
      const clean = Object.fromEntries(Object.entries({ ...values, ...override }).filter(([, v]) => v !== ''));
      if (existing) onDone({ target: await api.updateBackupTarget(existing.id, { name, values: clean }), recoveryKey: null });
      else onDone(await api.addBackupTarget(pkg.id, name || pkg.name, clean));
    } catch (err) {
      if (err instanceof ApiError && err.code === 'HOST_KEY_UNCONFIRMED' && err.details[0]) setUnconfirmed({ fingerprint: err.details[0], message: err.message, nextAction: err.nextAction });
      else setError(errText(err));
      setBusy(false);
    }
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    void save();
  };
  const trustKey = (fingerprint: string) => {
    setValues({ ...values, hostKey: fingerprint });
    void save({ hostKey: fingerprint });
  };
  return (
    <Dialog title={existing ? `Change ${existing.name}` : pkg.name} onClose={onBack}>
      <form onSubmit={submit} className="stack">
        <p className="muted small">{pkg.description}</p>
        {pkg.app?.delivery === 'relay' && <p className="muted small">{relayNote(pkg.name)}</p>}
        <label>
          Name <input value={name} onChange={(e) => setName(e.target.value)} placeholder={pkg.name} maxLength={64} />
        </label>
        {pkg.fields.map((f) =>
          f.type === 'folder' ? (
            <FolderField key={f.id} field={f} value={values[f.id] ?? ''} onChange={(v) => setValues((cur) => ({ ...cur, [f.id]: v }))} onBrowse={() => setPicking(f.id)} />
          ) : (
            <label key={f.id}>
              {f.label}
              {f.required ? '' : ' (optional)'}
              {f.type === 'textarea' ? (
                <textarea value={values[f.id] ?? ''} onChange={(e) => setValues({ ...values, [f.id]: e.target.value })} rows={3} spellCheck={false} />
              ) : f.type === 'secret' && pkg.id === 'sftp' && f.id === 'privateKey' ? (
                <textarea value={values[f.id] ?? ''} onChange={(e) => setValues({ ...values, [f.id]: e.target.value })} rows={4} spellCheck={false} placeholder={existing ? '•••• (unchanged)' : '-----BEGIN OPENSSH PRIVATE KEY-----'} />
              ) : (
                <input
                  type={f.type === 'secret' ? 'password' : f.type === 'number' ? 'number' : 'text'}
                  value={values[f.id] ?? ''}
                  onChange={(e) => setValues({ ...values, [f.id]: e.target.value })}
                  placeholder={f.default ?? ''}
                  autoComplete="off"
                  required={f.required && !(existing && f.type === 'secret')}
                />
              )}
              {f.hint && <span className="muted small">{f.hint}</span>}
            </label>
          ),
        )}
        <p className="muted small">Harbor tests the place before it saves anything. Your data is encrypted on this machine first: the place only ever stores pieces it cannot read.</p>
        {unconfirmed && (
          <div className="notice small stack" role="alert">
            <p>
              <strong>Check the server key.</strong> {unconfirmed.message}.
            </p>
            <p>
              <code className="path">{unconfirmed.fingerprint}</code>
            </p>
            <p className="muted">{unconfirmed.nextAction} Trust it only if the two match.</p>
            <div className="row end">
              <button type="button" className="btn primary" disabled={busy} onClick={() => trustKey(unconfirmed.fingerprint)}>
                Trust this key
              </button>
            </div>
          </div>
        )}
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
        <div className="row end">
          <button type="submit" className="btn primary" disabled={busy}>
            {busy ? 'Testing…' : existing ? 'Test and save' : 'Test and add'}
          </button>
        </div>
      </form>
      {picking && <BackupFolderPicker value={values[picking] ?? ''} onClose={() => setPicking(null)} onPick={(v) => (setValues((cur) => ({ ...cur, [picking]: v })), setPicking(null))} />}
    </Dialog>
  );
}
