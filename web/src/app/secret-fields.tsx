import { useState } from 'react';
import type { CatalogItemDto } from '../../../src/contracts/api';

export interface AskedSecret {
  id: string;
  prompt: string | null;
  ask: 'required' | 'optional' | null;
  minLength: number | null;
  maxLength: number | null;
}

// what an app's package asks a person for, before there is a plan
export const askedSecrets = (item: CatalogItemDto, optional: boolean): AskedSecret[] => item.operatorSecrets.filter((s) => s.optional === optional).map((s) => ({ ...s, ask: s.optional ? 'optional' : 'required' }));

// decision 194: 24 characters from the browser's CSPRNG (getRandomValues works on plain-http LAN pages too)
function generatedPassword(): string {
  const abc = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  return Array.from(bytes, (b) => abc[b % abc.length]).join('');
}

// Operator-provided secrets (decision 125): one password-style field per value the install page or the review asks for.
export function SecretFields({ asked, values, onChange }: { asked: AskedSecret[]; values: Record<string, string>; onChange: (v: Record<string, string>) => void }) {
  const [shown, setShown] = useState<Record<string, boolean>>({});
  if (!asked.length) return null;
  return (
    <fieldset className="storage-choices">
      <legend>{asked.every((s) => s.ask === 'optional') ? 'Values you can give this app' : asked.length === 1 ? 'A value this app needs from you' : 'Values this app needs from you'}</legend>
      {asked.map((s) => (
        <label key={s.id} className="small">
          <span>
            {s.prompt ?? s.id}
            {s.ask === 'optional' ? <span className="muted"> · optional</span> : null}
            {s.minLength ? <span className="muted"> · at least {s.minLength} characters</span> : null}
          </span>
          <span className="row">
            <input
              type={shown[s.id] ? 'text' : 'password'}
              value={values[s.id] ?? ''}
              onChange={(e) => onChange({ ...values, [s.id]: e.target.value })}
              autoComplete="off"
              spellCheck={false}
              aria-label={`Value for ${s.id}`}
              maxLength={s.maxLength ?? 4096}
            />
            <button className="btn ghost" type="button" onClick={() => setShown({ ...shown, [s.id]: !shown[s.id] })} aria-label={shown[s.id] ? `Hide ${s.id}` : `Show ${s.id}`}>
              {shown[s.id] ? 'Hide' : 'Show'}
            </button>
            {s.id === 'harbor.login' && (
              // decision 194: a strong one, shown so it can be copied before approving
              <button
                className="btn ghost"
                type="button"
                onClick={() => {
                  onChange({ ...values, [s.id]: generatedPassword() });
                  setShown({ ...shown, [s.id]: true });
                }}
              >
                Generate
              </button>
            )}
          </span>
        </label>
      ))}
      <p className="muted small">
        {asked.some((s) => s.id === 'harbor.passphrase') && 'Harbor does not keep the encryption passphrase: write it down. '}
        {asked.every((s) => s.id === 'harbor.passphrase') ? null : asked.every((s) => s.id === 'harbor.login') ? "Kept on this machine as a secret of the app; the app's settings show it again after you type your Harbor password." : 'Kept on this machine as a secret of the app (like the ones Harbor generates); never shown again, never in logs.'}
      </p>
    </fieldset>
  );
}
