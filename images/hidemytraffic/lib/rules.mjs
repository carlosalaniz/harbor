// Which path a destination takes. PURE: no I/O.
//   vpn    hop 1 only (the active WireGuard tunnel)
//   tor    hop 1 then Tor (always over the VPN, never alone)
//   block  refused here
//   direct the clear net, only while the kill switch is off
import { isIP } from 'node:net';

export const ACTIONS = ['vpn', 'tor', 'block', 'direct'];
export const MAX_RULES = 200;

export class RuleError extends Error {}

/** Lowercase, no trailing dot, IPv6 brackets removed. Returns '' for nothing usable. */
export function normalizeHost(host) {
  if (typeof host !== 'string') return '';
  let h = host.trim().toLowerCase();
  if (h.startsWith('[') && h.endsWith(']')) h = h.slice(1, -1);
  if (h.endsWith('.')) h = h.slice(0, -1);
  return h;
}

const LABEL = /^[a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9_])?$/;

export function isHostname(h) {
  if (!h || h.length > 253) return false;
  if (isIP(h)) return true;
  return h.split('.').every((l) => LABEL.test(l));
}

/** A pattern: "example.com" (that host only), "*.example.com" (subdomains and the host itself), "*" (everything). */
export function validPattern(p) {
  if (p === '*') return true;
  const h = p.startsWith('*.') ? p.slice(2) : p;
  return isHostname(h);
}

export function matches(pattern, host) {
  if (pattern === '*') return true;
  if (pattern.startsWith('*.')) {
    const base = pattern.slice(2);
    return host === base || host.endsWith(`.${base}`);
  }
  return host === pattern;
}

/** Checks and cleans a rule list from the UI. Throws RuleError with a sentence the UI can show. */
export function validateRules(input, { killSwitch }) {
  if (!input || typeof input !== 'object') throw new RuleError('Rules must be an object');
  const { rules, defaultAction } = input;
  if (!Array.isArray(rules)) throw new RuleError('rules must be a list');
  if (rules.length > MAX_RULES) throw new RuleError(`At most ${MAX_RULES} rules`);
  const check = (action, where) => {
    if (!ACTIONS.includes(action)) throw new RuleError(`${where}: unknown action "${action}"`);
    if (action === 'direct' && killSwitch) {
      throw new RuleError(`${where}: "direct" needs the kill switch off (an app setting in Harbor)`);
    }
  };
  check(defaultAction, 'Default');
  const out = rules.map((r, i) => {
    const pattern = normalizeHost(r?.pattern ?? '');
    if (!validPattern(pattern)) throw new RuleError(`Rule ${i + 1}: "${r?.pattern ?? ''}" is not a host or *.domain`);
    check(r.action, `Rule ${i + 1}`);
    return { pattern, action: r.action };
  });
  return { rules: out, defaultAction };
}

/**
 * The action for one host: the first matching rule, else the default.
 * .onion names always go through Tor. A stored "direct" turns into "block" if the kill switch is
 * on now (the setting changed after the rule was saved): the kill switch always wins.
 */
export function decide(config, rawHost, { killSwitch }) {
  const host = normalizeHost(rawHost);
  if (!isHostname(host)) return { action: 'block', reason: 'bad host' };
  let action = config.defaultAction;
  let rule = null;
  for (const r of config.rules) {
    if (matches(r.pattern, host)) {
      action = r.action;
      rule = r.pattern;
      break;
    }
  }
  if (host.endsWith('.onion') && action !== 'block') action = 'tor';
  if (action === 'direct' && killSwitch) return { action: 'block', rule, reason: 'kill switch' };
  return { action, rule };
}
