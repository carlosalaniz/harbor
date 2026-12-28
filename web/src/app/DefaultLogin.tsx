import { Copy, Pill } from './components';

// Apps that ship with a fixed first login (documented by the upstream project). Shown with a copy button and
// the one thing that matters: change it right after signing in, because every copy of the app starts the same.
export function DefaultLogin({ creds }: { creds: { username: string; password: string; note: string | null } }) {
  return (
    <div className="default-login" role="note">
      <div className="row between wrap">
        <strong>Default login</strong>
        <Pill tone="warn">change it after the first sign-in</Pill>
      </div>
      <dl className="kv">
        <dt>Username</dt>
        <dd>
          <code>{creds.username}</code> <Copy text={creds.username} />
        </dd>
        <dt>Password</dt>
        <dd>
          <code>{creds.password}</code> <Copy text={creds.password} />
        </dd>
      </dl>
      <p className="muted small">{creds.note ?? 'This login is the same for everyone who installs this app; anyone who reaches it can use it until you change it.'}</p>
    </div>
  );
}
