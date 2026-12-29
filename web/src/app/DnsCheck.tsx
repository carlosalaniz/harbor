import type { DomainDto, DomainsDto } from '../../../src/contracts/api';
import { Copy } from './components';
import { recordName } from './domain-text';
import { InfoRow, RowGroup } from './rows';

// The record a domain needs, and whether it is there: in Add an address and on a domain's own window (Internet).
// `dns` null: Harbor has not looked this name up yet.
export function DnsCheck({ hostname, dns, publicIp, checking, onCheck }: { hostname: string; dns: DomainDto['dns'] | null; publicIp: DomainsDto['publicIp'] | null; checking: boolean; onCheck: () => void }) {
  const here = dns?.state === 'points_here';
  const value = publicIp?.v4 ?? publicIp?.v6 ?? null;
  const record = recordName(hostname);
  const says =
    dns?.state === 'points_here'
      ? 'The domain points here. Harbor gets the https certificate itself.'
      : dns?.state === 'no_record'
        ? 'The domain does not point here yet. A change can take some minutes.'
        : dns?.state === 'points_elsewhere'
          ? `The domain points somewhere else${dns.addresses.length ? `: ${dns.addresses.join(', ')}` : ''}. A change can take some minutes.`
          : dns
            ? 'Harbor could not look this domain up.'
            : 'Harbor has not checked this domain yet.';
  return (
    <>
      {!here &&
        (value ? (
          <RowGroup title="Add this where you bought the domain">
            <InfoRow label="Type" value={publicIp?.v4 ? 'A' : 'AAAA'} />
            <InfoRow label="Name" sub={record.other ? `Some providers want all of it: ${record.other}` : 'Some providers want only the part before the domain you bought'} value={record.name} />
            <InfoRow label="Value" value={value}>
              <Copy text={value} word />
            </InfoRow>
          </RowGroup>
        ) : (
          publicIp && <p className="warn small">Harbor could not find the public address of this machine{publicIp.error ? ` (${publicIp.error})` : ''}. Look for it in your router or ask your provider, and make a record of type A with it.</p>
        ))}
      <section className={`dns-box ${here ? 'ok' : ''}`} role="status" aria-label="DNS check">
        <span>
          {says}
          {dns?.note && dns.state !== 'no_record' && <span className="small block">{dns.note}</span>}
        </span>
        <button className="btn small" type="button" disabled={checking} onClick={onCheck}>
          {checking ? 'Checking…' : 'Check now'}
        </button>
      </section>
      {!here && <p className="muted small">Behind a home router? Forward ports 80 and 443 to this machine. Harbor gets the https certificate itself.</p>}
    </>
  );
}
