import { guideUrl } from '../../guide';
import { Technical } from '../../help';
import { GoRow, InfoRow, RowGroup } from '../../rows';
import type { Console } from '../../store';
import { SubPage } from '../../SubPage';
import type { PageHead } from './parts';

const SOURCE = 'https://github.com/carlosalaniz/harbor';

// Also the last group of Help and guide.
export function AboutRows({ c }: { c: Console }) {
  const version = c.data.system?.version;
  return (
    <>
      <InfoRow label="Version" value={version ?? '—'} />
      <GoRow label="Licence" sub="Free software. Each app has its own licence." value="AGPL-3.0-or-later" href={`${SOURCE}/blob/main/LICENSE`} out />
      <GoRow label="Source code" sub="github.com/carlosalaniz/harbor" href={SOURCE} out />
      <GoRow label="What Harbor protects, and what not" href={guideUrl('limits', version)} out />
    </>
  );
}

export function About({ c, head }: { c: Console; head: PageHead }) {
  const { system } = c.data;
  return (
    <SubPage {...head}>
      <ul className="rows">
        <AboutRows c={c} />
      </ul>
      <p className="muted small rows-note">The Harbor service account has Docker (root-equivalent) authority. This console does not protect against anyone with root or Docker access on this machine.</p>
      <Technical>
        <dl className="kv">
          <dt>Installation</dt>
          <dd>
            <code>{system?.installationId ?? '—'}</code>
          </dd>
          <dt>Profile</dt>
          <dd>{system?.profile ?? '—'}</dd>
        </dl>
      </Technical>
    </SubPage>
  );
}

export function AboutGroup({ c }: { c: Console }) {
  return (
    <RowGroup title="About Harbor" level={2}>
      <AboutRows c={c} />
    </RowGroup>
  );
}
