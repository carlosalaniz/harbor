import { Fragment, useEffect, useState } from 'react';
import { api } from '../api';
import { parseReadme, type Inline } from './readme';

function Text({ inline }: { inline: Inline[] }) {
  return inline.map((x, i) =>
    x.t === 'code' ? (
      <code key={i}>{x.text}</code>
    ) : x.t === 'strong' ? (
      <strong key={i}>{x.text}</strong>
    ) : x.t === 'em' ? (
      <em key={i}>{x.text}</em>
    ) : x.t === 'link' ? (
      <a key={i} href={x.href} title={x.href} target="_blank" rel="noopener noreferrer nofollow">
        {x.text}
      </a>
    ) : (
      <Fragment key={i}>{x.text}</Fragment>
    ),
  );
}

// The notes in a package's README (logins, limits, how to start), as text. Short ones are open; nothing shows when the
// package cannot be read.
export function PackageNotes({ id, name }: { id: string; name: string }) {
  const [text, setText] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    api.packageReadme(id).then(
      (r) => live && setText(r.text),
      () => live && setText(null),
    );
    return () => {
      live = false;
    };
  }, [id]);
  if (!text?.trim()) return null;
  return (
    <details className="advanced" open={text.length <= 1500}>
      <summary>Notes about {name}: logins, limits and first start</summary>
      <div className="advanced-body small">
        {parseReadme(text).map((b, i) => {
          if (b.t === 'heading') return b.level <= 2 ? <h3 key={i} className="minor"><Text inline={b.inline} /></h3> : <h4 key={i}><Text inline={b.inline} /></h4>;
          if (b.t === 'code') return <pre key={i} className="path"><code>{b.text}</code></pre>;
          if (b.t === 'table')
            return (
              <table key={i} className="dns-record">
                <thead><tr>{b.rows[0]!.map((c, j) => <th key={j} scope="col"><Text inline={c} /></th>)}</tr></thead>
                <tbody>{b.rows.slice(1).map((r, k) => <tr key={k}>{r.map((c, j) => <td key={j}><Text inline={c} /></td>)}</tr>)}</tbody>
              </table>
            );
          if (b.t === 'list') {
            const items = b.items.map((x, j) => <li key={j} style={x.depth ? { marginLeft: '1.25rem' } : undefined}><Text inline={x.inline} /></li>);
            return b.ordered ? <ol key={i}>{items}</ol> : <ul key={i}>{items}</ul>;
          }
          return <p key={i}><Text inline={b.inline} /></p>;
        })}
      </div>
    </details>
  );
}
