// CAT-3/14: what a package says about its own login, and what Harbor does when it says nothing.
import { describe, expect, it } from 'vitest';
import type { Manifest, OwnLogin } from '../../src/contracts/types.js';
import { validateManifestShape } from '../../src/packages/manifest.js';
import { parseRestrictedYaml } from '../../src/packages/yaml.js';
import { beforePublishing, openWarning, packageAccessOf, updateLogin } from '../../src/planner/access.js';
import { MINIMAL_MANIFEST } from './helpers.js';

const parse = (yaml: string): Manifest => validateManifestShape(parseRestrictedYaml(Buffer.from(yaml), 'manifest.yaml')) as Manifest;
const m = (own: OwnLogin | null, extra = '', login?: 'required' | 'never'): Manifest => parse((login ? MINIMAL_MANIFEST.replace('browserContext: secure', `browserContext: secure\n    login: ${login}`) : MINIMAL_MANIFEST) + (own ? `access:\n  ownLogin: ${own}\n` : '') + extra);
const SETUP = 'setup:\n  endpoint: web\n  instructions: Create the owner account.\n';
const DEFAULTS = 'defaultCredentials:\n  username: admin\n  password: admin\n';

describe('the manifest fields', () => {
  it('are optional, closed and typed', () => {
    expect(m(null).access).toBeUndefined();
    expect(parse(`${MINIMAL_MANIFEST}access:\n  keepPrivate: true\n`).access).toEqual({ keepPrivate: true });
    for (const bad of ['access:\n  ownLogin: maybe\n', 'access:\n  other: 1\n', 'access: {}\n']) expect(() => parse(MINIMAL_MANIFEST + bad), bad).toThrow();
  });
});

describe("Harbor's password by default", () => {
  it('goes in front of every app that does not always ask itself, and of every package that does not say', () => {
    const ask = (x: Manifest) => packageAccessOf(x).askByDefault;
    expect(ask(m(null))).toBe(true);
    expect(ask(m('none'))).toBe(true);
    expect(ask(m('optional'))).toBe(true);
    expect(ask(m('account'))).toBe(false);
    expect(ask(m('first-visitor'))).toBe(false);
  });
  it('first-run steps and a default login are not evidence of a login', () => {
    expect(packageAccessOf(m(null, SETUP))).toEqual({ ownLogin: 'unknown', askByDefault: true, keepPrivate: false });
    expect(packageAccessOf(m(null, DEFAULTS)).askByDefault).toBe(true);
  });
  it('the package may still require it or rule it out', () => {
    expect(packageAccessOf(m('account', '', 'required')).askByDefault).toBe(true);
    expect(packageAccessOf(m(null, '', 'never')).askByDefault).toBe(false);
  });
});

describe('the words', () => {
  it('an open app is named as open, and an app with its own login is not', () => {
    expect(openWarning(m('none'), 'Draw')).toBe('Draw has no login of its own. Without a password in front, anyone who can reach its address can use it.');
    expect(openWarning(m('optional'), 'Draw')).toMatch(/off until you turn it on/);
    expect(openWarning(m(null, SETUP), 'Draw', 'draw.example.com')).toMatch(/does not say whether.*anyone who can reach draw.example.com can use it/);
    expect(openWarning(m('account'), 'Draw')).toBeNull();
    expect(openWarning(m('first-visitor'), 'Draw')).toBeNull();
  });
  it('before publishing: create your account first, change a known default login', () => {
    expect(beforePublishing(m('first-visitor'), 'Draw').join()).toMatch(/opens Draw first becomes its owner/);
    expect(beforePublishing(m('account', DEFAULTS), 'Draw').join()).toMatch(/default login that anyone can look up/);
    expect(beforePublishing(m('account'), 'Draw')).toEqual([]);
  });
});

describe('an update and the password', () => {
  it('a release that starts to say something changes nothing for an installed app', () => {
    for (const own of ['none', 'optional', 'account'] as const) expect(updateLogin(m(null), m(own), {}, 'draw')).toEqual({ choices: null, changes: [], needsReview: false });
    expect(updateLogin(m(null), m('account'), { web: true }, 'draw')).toEqual({ choices: null, changes: [], needsReview: false });
  });
  it('a release that no longer requires it keeps it up', () => {
    const r = updateLogin(m('none', '', 'required'), m('account'), {}, 'draw');
    expect(r).toMatchObject({ choices: { web: true }, needsReview: false });
    expect(r.changes.join()).toMatch(/Keep asking for draw's password/);
  });
  it('a release that puts it up or takes it away needs a person', () => {
    expect(updateLogin(m('none'), m('none', '', 'required'), {}, 'draw')).toMatchObject({ choices: null, needsReview: true });
    expect(updateLogin(m('none'), m('none', '', 'never'), { web: true }, 'draw')).toMatchObject({ choices: null, needsReview: true });
  });
});
