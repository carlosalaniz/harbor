// The documents a release carries: what the person who runs Harbor reads without internet, at the same paths as in the
// repository, so the links between them work. A link to anything else in the repository goes to GitHub, at this version.
import { cpSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export const RELEASE_DOCS = ['README.md', 'CHANGELOG.md', 'SECURITY.md', 'docs/OPERATOR_GUIDE.md', 'docs/FAQ.md', 'docs/PRIVACY.md', 'docs/DEVELOPER_PACKAGES.md', 'docs/openapi.json'];
const SHIPPED = [...RELEASE_DOCS, 'LICENSE']; // scripts/package.mjs copies the licence itself
const REPO = 'carlosalaniz/harbor';

export function copyReleaseDocs(root, stage, version) {
  for (const doc of RELEASE_DOCS) {
    const to = path.join(stage, doc);
    mkdirSync(path.dirname(to), { recursive: true });
    if (doc.endsWith('.md')) writeFileSync(to, withReleaseLinks(readFileSync(path.join(root, doc), 'utf8'), doc, { root, version }));
    else cpSync(path.join(root, doc), to);
  }
}

// ](target) and [name]: target
function withReleaseLinks(text, doc, { root, version }) {
  const link = (image, target) => {
    const [file, hash] = target.split('#');
    if (!file || /^[a-z][a-z0-9+.-]*:/i.test(target)) return target; // this document, or another site
    const rel = path.posix.normalize(path.posix.join(path.posix.dirname(doc), decodeURIComponent(file)));
    if (rel.startsWith('..') || !existsSync(path.join(root, rel))) return target;
    if (SHIPPED.includes(rel)) return target;
    const at = encodeURI(rel);
    if (image) return `https://raw.githubusercontent.com/${REPO}/v${version}/${at}`;
    return `https://github.com/${REPO}/${statSync(path.join(root, rel)).isDirectory() ? 'tree' : 'blob'}/v${version}/${at}${hash ? `#${hash}` : ''}`;
  };
  return text
    .replace(/(!?)(\[[^\]]*\]\()([^)\s]+)/g, (_, bang, before, target) => `${bang}${before}${link(bang === '!', target)}`)
    .replace(/^(\[[^\]]+\]: +)(\S+)/gm, (_, before, target) => `${before}${link(false, target)}`);
}
