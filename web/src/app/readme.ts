// A package's README is text a stranger wrote (CAT-5). This reads a small part of Markdown into plain data that
// ReadmeView.tsx draws with React text nodes: no HTML (a tag stays visible as text), no pictures (their description is
// shown), no scripts, and only https links. Everything it does not know stays plain text. Pure.
export type Inline = { t: 'text' | 'code' | 'strong' | 'em'; text: string } | { t: 'link'; text: string; href: string };
export type Block =
  | { t: 'heading'; level: number; inline: Inline[] }
  | { t: 'p'; inline: Inline[] }
  | { t: 'list'; ordered: boolean; items: { depth: number; inline: Inline[] }[] }
  | { t: 'code'; text: string }
  | { t: 'table'; rows: Inline[][][] };

// Every repeat is bounded, so no text can make the browser hang on it
const INLINE = /`([^`\n]{1,400})`|\*\*([^*\n]{1,400})\*\*|\*([^*\s][^*\n]{0,300})\*|!\[([^\]\n]{0,300})\]\([^)\s]{0,500}\)|\[([^\]\n]{1,300})\]\((https:\/\/[^\s)]{1,500})\)|\[([^\]\n]{1,300})\]\([^)\s]{0,500}\)|(https:\/\/[^\s<>()"'`*]{1,500})/g;

export function parseInline(text: string): Inline[] {
  const out: Inline[] = [];
  const plain = (s: string) => {
    if (s) out.push({ t: 'text', text: s });
  };
  let at = 0;
  for (const m of text.matchAll(INLINE)) {
    plain(text.slice(at, m.index));
    at = m.index + m[0].length;
    if (m[1] !== undefined) out.push({ t: 'code', text: m[1] });
    else if (m[2] !== undefined) out.push({ t: 'strong', text: m[2].replace(/`/g, '') });
    else if (m[3] !== undefined) out.push({ t: 'em', text: m[3] });
    else if (m[4] !== undefined) plain(m[4]);
    else if (m[6] !== undefined) out.push({ t: 'link', text: m[5]!, href: m[6] });
    else if (m[7] !== undefined) plain(m[7]);
    else {
      const url = m[8]!.replace(/[.,;:!?]+$/, '');
      out.push({ t: 'link', text: url, href: url });
      plain(m[8]!.slice(url.length));
    }
  }
  plain(text.slice(at));
  return out;
}

const ITEM = /^( {0,12})([-*+]|\d{1,3}[.)]) +(.*)$/;
const cells = (line: string): string[] => line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());

export function parseReadme(text: string): Block[] {
  const lines = text.split('\n');
  const out: Block[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (!line.trim()) {
      i++;
      continue;
    }
    const fence = /^ {0,3}(```|~~~)/.exec(line)?.[1];
    if (fence) {
      const body: string[] = [];
      for (i++; i < lines.length && !lines[i]!.trimStart().startsWith(fence); i++) body.push(lines[i]!);
      i++;
      out.push({ t: 'code', text: body.join('\n') });
      continue;
    }
    const h = /^(#{1,6}) +(.*)$/.exec(line);
    if (h) {
      // the page already shows the app's name: the README's own title is not repeated
      if (!(h[1]!.length === 1 && out.length === 0)) out.push({ t: 'heading', level: h[1]!.length, inline: parseInline(h[2]!) });
      i++;
      continue;
    }
    if (line.trimStart().startsWith('|') && /^\s*\|[\s:|-]+$/.test(lines[i + 1] ?? '')) {
      const rows = [cells(line).map(parseInline)];
      for (i += 2; i < lines.length && lines[i]!.trimStart().startsWith('|'); i++) rows.push(cells(lines[i]!).map(parseInline));
      out.push({ t: 'table', rows });
      continue;
    }
    const first = ITEM.exec(line);
    if (first) {
      const items: { depth: number; text: string }[] = [];
      for (; i < lines.length; i++) {
        const m = ITEM.exec(lines[i]!);
        if (m) items.push({ depth: m[1]!.length >= 2 ? 1 : 0, text: m[3]! });
        else if (/^\s+\S/.test(lines[i]!) && items.length) items.at(-1)!.text += ` ${lines[i]!.trim()}`; // a wrapped line
        else break;
      }
      out.push({ t: 'list', ordered: /\d/.test(first[2]!), items: items.map((x) => ({ depth: x.depth, inline: parseInline(x.text) })) });
      continue;
    }
    const para: string[] = [];
    for (; i < lines.length && lines[i]!.trim() && !/^(#{1,6} | {0,3}(```|~~~))/.test(lines[i]!) && !ITEM.test(lines[i]!); i++) para.push(lines[i]!.trim().replace(/^> ?/, ''));
    out.push({ t: 'p', inline: parseInline(para.join(' ')) });
  }
  return out;
}
