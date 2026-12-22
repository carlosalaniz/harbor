// IDrive's Linux client is a text menu. This turns what it printed into one question the page can show.
// PURE: no I/O. Known prompts get a proper form; anything else is shown word for word (kind "other"), so a
// prompt IDrive adds later never blocks the sign-in.

// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b[()][A-Za-z0-9]|\x1b[=>]|\r/g;

export function clean(text) {
  return String(text).replace(ANSI, '').replace(/\u0007/g, '');
}

// "      1) Login using IDrive credentials" → { key: '1', label: 'Login using IDrive credentials' }
export function menuOptions(block) {
  const out = [];
  for (const line of block.split('\n')) {
    const m = /^\s*(\d{1,2})\)\s+(.+?)\s*$/.exec(line);
    if (m) out.push({ key: m[1], label: m[2] });
  }
  return out;
}

// The last screenful: from the last blank-line-separated block that holds the prompt.
function tail(text, lines = 40) {
  const all = clean(text).split('\n');
  return all.slice(-lines).join('\n');
}

const RULES = [
  { kind: 'error', re: /Failed to authenticate user[^\n]*|Username or Password not found[^\n]*|Entered verification code is invalid\.?|Incorrect verification code\.?|Your verification code has expired!?|Invalid encryption key[^\n]*|Your maximum attempts reached[^\n]*|Maximum attempts reached[^\n]*/i },
  { kind: 'username', re: /Enter your IDrive username\s*:\s*$/i },
  { kind: 'password', re: /Enter your IDrive password\s*:\s*$/i },
  { kind: 'trust', re: /Do you want to trust this device \(y\/n\)\??\s*$/i },
  { kind: 'code', re: /(Enter (the )?verification code|Enter one-time code|Enter code)\s*:?\s*$/i },
  { kind: 'key', re: /(private|encryption) (encryption )?key[^\n]*:\s*$/i },
  { kind: 'yesno', re: /\(y\/n\)\??\s*:?\s*$/i },
  { kind: 'menu', re: /Enter the 'S\.No\.'[^\n]*:\s*$|Enter your choice\s*:\s*$/i },
  { kind: 'back', re: /Enter 'p' to go to previous menu or 'e' to exit\s*:\s*$/i },
];

// What the client is waiting for, or null while it is still printing. `text` = everything since the last answer.
export function classify(text) {
  const t = tail(text);
  const trimmed = t.replace(/\s+$/, '');
  if (!trimmed) return null;
  const lastLine = trimmed.split('\n').at(-1);
  const errors = [];
  for (const m of t.matchAll(new RegExp(RULES[0].re, 'gi'))) errors.push(m[0].trim());
  for (const r of RULES.slice(1)) {
    if (r.re.test(trimmed)) {
      const q = { kind: r.kind, prompt: lastLine.trim(), errors };
      if (r.kind === 'menu') {
        q.options = menuOptions(t);
        const title = /\[\s*([^\]]+?)\s*\]/.exec(t.split('\n').filter((l) => /\[[^\]]+\]/.test(l)).at(-1) ?? '');
        q.title = title ? title[1] : null;
        q.heading = t.split('\n').reverse().find((l) => /:\s*$/.test(l) && !/\d\)/.test(l) && l !== lastLine)?.trim() ?? null;
      }
      if (r.kind === 'code') q.totp = /Authenticator app/i.test(t);
      if (r.kind === 'back' && !errors.length) q.context = t.split('\n').slice(-8, -1).join('\n').trim();
      return q;
    }
  }
  // A line ending in ':' or '?' is a question we do not know: show it as IDrive wrote it.
  if (/[:?]\s*$/.test(lastLine)) return { kind: 'other', prompt: lastLine.trim(), context: t.split('\n').slice(-8).join('\n').trim(), errors };
  return null;
}

// The account the client says it is signed in as ("IDrive username: someone@x.com   Storage used: 1.2 GB of 5 TB").
export function header(text) {
  const t = clean(text);
  const user = [...t.matchAll(/IDrive username:\s*(\S+)/g)].at(-1)?.[1] ?? null;
  const storage = [...t.matchAll(/Storage used:\s*([^\n]+?)\s{2,}|Storage used:\s*([^\n]+)$/gm)].at(-1);
  const used = storage ? (storage[1] ?? storage[2] ?? '').trim() : null;
  return { user: user && user !== 'No' ? user : null, storage: used && used !== '--' ? used : null };
}

// Pick the menu entry whose label matches, so the app never depends on IDrive's numbering.
export function pick(options, re) {
  return options.find((o) => re.test(o.label))?.key ?? null;
}

// What the client reported, without its menus, prompts and standing warnings: the sign-in's results only.
const NOISE = [
  /^\s*\d{1,2}\)\s/, // menu entries
  /^\s*\[[^\]]+\]\s*$/, // [ Main menu ]
  /^\s*[A-Za-z /&-]{2,40}:\s*$/, // section labels ("Backup options:")
  /Enter (the 'S\.No\.'|'p' to go|your IDrive|your encryption|the verification|one-time|code)/i,
  /^\s*(IDrive username|Warning\(s\)|\* |Go to Others option|Version|Developed by|=+|-+)/i,
  /press_keys_to_close|Opening file to edit|Provide the name of any available editor|Unable to find any text editor/i,
  /Choose a method to authenticate|Relaunch the terminal|Select Edit backup set option/i,
];
export function results(lines) {
  const out = [];
  for (const raw of lines) {
    const l = raw.trim();
    if (!l || NOISE.some((re) => re.test(l))) continue;
    if (/^\S+$/.test(l) && !/[.!]$/.test(l)) continue; // an echoed answer (a choice, the email)
    if (out.at(-1) !== l) out.push(l);
  }
  return out;
}

// The [SUMMARY:] block of an IDrive job log.
export function summary(text) {
  const n = (re) => Number(re.exec(text)?.[1] ?? NaN);
  return { considered: n(/Files considered for backup\s*:\s*(\d+)/), sent: n(/Files backed up now\s*:\s*(\d+)/), present: n(/Files already present in your account\s*:\s*(\d+)/), failed: n(/Files failed to backup\s*:\s*(\d+)/) };
}
