import type { Console } from '../../store';

export function About({ c }: { c: Console }) {
  return (
    <section className="card" aria-labelledby="page-h">
      <dl className="kv">
        <dt>Version</dt>
        <dd>{c.data.system?.version ?? '—'}</dd>
        <dt>Profile</dt>
        <dd>{c.data.system?.profile ?? '—'}</dd>
        <dt>Installation</dt>
        <dd>
          <code>{c.data.system?.installationId ?? '—'}</code>
        </dd>
        <dt>Trust boundary</dt>
        <dd>The Harbor service account has Docker (root-equivalent) authority. The console is not a sandbox against anyone with root or Docker access on this host.</dd>
        <dt>Source</dt>
        <dd>
          <a href="https://github.com/carlosalaniz/harbor" target="_blank" rel="noopener noreferrer">
            github.com/carlosalaniz/harbor
          </a>
        </dd>
        <dt>Licence</dt>
        <dd>
          Free software under the{' '}
          <a href="https://github.com/carlosalaniz/harbor/blob/main/LICENSE" target="_blank" rel="noopener noreferrer">
            AGPL-3.0-or-later
          </a>
          . Each app has its own licence.
        </dd>
      </dl>
    </section>
  );
}
