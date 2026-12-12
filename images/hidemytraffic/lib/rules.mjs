// Which path a destination takes. PURE: no I/O.
//   mullvad, proton            that VPN only
//   mullvad+tor, proton+tor    that VPN, then Tor (Tor never runs alone)
//   vpn, tor                   any connected VPN (Mullvad first), without or with Tor
//   block                      refused here
//   direct                     the clear net, only while the kill switch is off
// Both VPNs run side by side; with failover on, a site whose VPN is down moves to the other one.
import { isIP } from 'node:net';

export const VPNS = ['mullvad', 'proton'];
export const ACTIONS = ['mullvad', 'proton', 'mullvad+tor', 'proton+tor', 'vpn', 'tor', 'block', 'direct'];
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
  if (host.endsWith('.onion') && action !== 'block') action = withTor(action);
  if (action === 'direct' && killSwitch) return { action: 'block', rule, reason: 'kill switch' };
  return { action, rule };
}

function withTor(action) {
  if (action === 'vpn' || action === 'direct' || action === 'tor') return 'tor';
  return action.endsWith('+tor') ? action : `${action}+tor`;
}

/**
 * The tunnel for an action right now: { provider, tor } or { block } / { direct } / { error }.
 * healthy(provider) says whether that VPN can carry traffic.
 */
export function routeFor(action, { healthy, failover }) {
  if (action === 'block') return { block: true };
  if (action === 'direct') return { direct: true };
  const tor = action === 'tor' || action.endsWith('+tor');
  const wanted = action === 'tor' ? 'vpn' : action.replace(/\+tor$/, ''); // 'vpn'/'tor' (0.1.0 rules): any VPN
  const order = VPNS.includes(wanted) ? [wanted, ...(failover ? VPNS.filter((v) => v !== wanted) : [])] : VPNS;
  for (const provider of order) if (healthy(provider)) return { provider, tor, failedOver: provider !== wanted && VPNS.includes(wanted) };
  return { error: VPNS.includes(wanted) && !failover ? `${wanted === 'mullvad' ? 'Mullvad' : 'Proton VPN'} is not connected (failover is off)` : 'no VPN is connected' };
}

