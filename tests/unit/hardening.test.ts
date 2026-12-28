// Issue #50: every container gets a log size limit and a process limit; no-new-privileges is on where the package was
// tested with it. The rendered keys are what Docker gets; what they do in a real container is a live check.
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import type { Manifest } from '../../src/contracts/types.js';
import { FakeDocker } from '../../src/docker/fake.js';
import { validateComposeSource } from '../../src/packages/compose-source.js';
import { validateManifestReferences, validateManifestShape } from '../../src/packages/manifest.js';
import { validatePackageFolder } from '../../src/packages/validate-folder.js';
import { gateService } from '../../src/planner/gate.js';
import { hardeningFromRendered, LOG_OPTIONS, PROCESS_LIMIT } from '../../src/planner/hardening.js';
import { identityFor } from '../../src/planner/identity.js';
import { renderCompose, type RenderInput } from '../../src/planner/render.js';
import { BROWSER_SANDBOX_PROFILE } from '../../src/planner/seccomp.js';
import { HarborError } from '../../src/errors.js';
import { parseRestrictedYaml } from '../../src/packages/yaml.js';
import { MINIMAL_COMPOSE, MINIMAL_MANIFEST } from './helpers.js';

const y = (s: string) => parseRestrictedYaml(Buffer.from(s), 'test.yaml');
function expectCode(fn: () => unknown, code: string, re: RegExp) {
  try {
    fn();
  } catch (e) {
    expect(HarborError.is(e) && e.code).toBe(code);
    expect((e as Error).message).toMatch(re);
    return;
  }
  throw new Error('expected rejection');
}

const base = (change: Partial<Manifest> = {}): Manifest => validateManifestShape({ ...(y(MINIMAL_MANIFEST) as Manifest), ...change });
const release = (minHarbor?: string): Manifest['release'] => ({ revision: '1', ...(minHarbor ? { minHarbor } : {}) });
const compose = validateComposeSource(y(MINIMAL_COMPOSE));
const LOGGING = { driver: 'json-file', options: { 'max-size': '10m', 'max-file': '3' } };
const NNP = 'no-new-privileges:true';

function services(manifest: Manifest, more: Partial<RenderInput> = {}) {
  const identity = identityFor('inst', '11111111-1111-4111-8111-111111111111');
  const out = renderCompose({ manifest, compose, identity, endpoints: [{ id: 'web', service: 'web', containerPort: 80, hostPort: 18080 }], secretValues: null, ...more });
  return (parseYaml(out.yaml) as { services: Record<string, Record<string, unknown>> }).services;
}
const web = (manifest: Manifest, more: Partial<RenderInput> = {}) => services(manifest, more)['web']!;

describe('issue #50: logs', () => {
  it('every service keeps at most 3 files of 10 MB', () => {
    expect(LOG_OPTIONS).toEqual(LOGGING.options);
    expect(web(base())['logging']).toEqual(LOGGING);
    expect(web(base(), { logDriver: 'json-file' })['logging']).toEqual(LOGGING);
    expect(web(base(), { logDriver: null })['logging']).toEqual(LOGGING);
  });
  it('another log driver of the machine is left alone: journald refuses max-size and the app would not start', () => {
    for (const logDriver of ['journald', 'local', 'syslog', 'none', 'grafana/loki-docker-driver:latest']) expect(web(base(), { logDriver })).not.toHaveProperty('logging');
  });
  it('the fake engine reports json-file unless a test says otherwise', async () => {
    const fake = new FakeDocker();
    expect((await fake.info()).logDriver).toBe('json-file');
    fake.behaviour.logDriver = 'journald';
    expect((await fake.info()).logDriver).toBe('journald');
  });
});

describe('issue #50: processes', () => {
  it('every service has a limit; a package can name its own', () => {
    expect(web(base())['pids_limit']).toBe(PROCESS_LIMIT);
    expect(web(base({ hardening: { web: { processLimit: 20000 } } }))['pids_limit']).toBe(20000);
  });
  it('a privileged service has none (it may run a whole system), unless its package names one', () => {
    const permissions: Manifest['permissions'] = { web: ['privileged', 'binder'] };
    expect(web(base({ permissions }))).not.toHaveProperty('pids_limit');
    expect(web(base({ permissions, hardening: { web: { processLimit: 500 } } }))['pids_limit']).toBe(500);
  });
});

describe('issue #50: no-new-privileges', () => {
  it('is on for a package whose author tested it on 0.58.0 or newer, and off for the others', () => {
    for (const v of [undefined, '0.28.2', '0.57.9']) expect(web(base({ release: release(v) })), String(v)).not.toHaveProperty('security_opt');
    for (const v of ['0.58.0', '0.58.1', '0.100.0', '1.0.0']) expect(web(base({ release: release(v) }))['security_opt'], v).toEqual([NNP]);
  });
  it('the package can switch it off, or on', () => {
    expect(web(base({ release: release('0.58.0'), hardening: { web: { noNewPrivileges: false } } }))).not.toHaveProperty('security_opt');
    expect(web(base({ hardening: { web: { noNewPrivileges: true } } }))['security_opt']).toEqual([NNP]);
    // naming only the process limit does not change the rest
    expect(web(base({ release: release('0.58.0'), hardening: { web: { processLimit: 100 } } }))['security_opt']).toEqual([NNP]);
  });
  it('stays off for a privileged service unless its package asks for it', () => {
    const permissions: Manifest['permissions'] = { web: ['privileged'] };
    expect(web(base({ release: release('0.58.0'), permissions }))).toMatchObject({ privileged: true });
    expect(web(base({ release: release('0.58.0'), permissions }))).not.toHaveProperty('security_opt');
    expect(web(base({ release: release('0.58.0'), permissions, hardening: { web: { noNewPrivileges: true } } }))['security_opt']).toEqual([NNP]);
  });
  it('every other permission keeps what it had, next to it', () => {
    const permissions: Manifest['permissions'] = { web: ['net-admin', 'tun', 'ip-forwarding', 'browser-sandbox', 'kvm'] };
    const before = web(base({ permissions }));
    const after = web(base({ release: release('0.58.0'), permissions }));
    expect(before['security_opt']).toEqual([`seccomp=${BROWSER_SANDBOX_PROFILE}`]);
    expect(after).toEqual({ ...before, security_opt: [`seccomp=${BROWSER_SANDBOX_PROFILE}`, NNP] });
    expect(after).toMatchObject({ cap_add: ['NET_ADMIN'], devices: ['/dev/net/tun:/dev/net/tun', '/dev/kvm:/dev/kvm'] });
  });
});

describe('issue #50: Harbor’s own login, and a file rewritten while the app runs', () => {
  const gates: RenderInput['gates'] = [{ endpointId: 'web', service: 'web', containerPort: 80, cookieName: 'c', passwordHash: 'h', cookieKey: 'FIXTURE', healthPath: null }];
  it('the login in front of an app has all three, also in front of an older package', () => {
    const s = services(base(), { gates });
    expect(s[gateService('web')]).toMatchObject({ logging: LOGGING, pids_limit: PROCESS_LIMIT, security_opt: [NNP] });
    expect(s['web']).not.toHaveProperty('security_opt');
    expect(services(base(), { gates, logDriver: 'journald' })[gateService('web')]).not.toHaveProperty('logging');
  });
  it('keeps what the containers were made with: nothing before 0.58.0, the same afterwards', () => {
    const manifest = base({ release: release('0.58.0'), permissions: { web: ['browser-sandbox'] } });
    const now = services(manifest, { gates });
    const old = structuredClone(now);
    for (const s of Object.values(old)) {
      delete s['logging'];
      delete s['pids_limit'];
      delete s['security_opt'];
    }
    old['web']!['security_opt'] = [`seccomp=${BROWSER_SANDBOX_PROFILE}`];
    expect(services(manifest, { gates, keepHardening: hardeningFromRendered({ services: old }) })).toEqual(old);
    expect(services(manifest, { gates, logDriver: 'journald', keepHardening: hardeningFromRendered({ services: now }) })).toEqual(now);
  });
  it('a file that cannot be read keeps nothing: the services get today’s limits', () => {
    expect(hardeningFromRendered(null)).toEqual({});
    expect(web(base(), { keepHardening: hardeningFromRendered(null) })['pids_limit']).toBe(PROCESS_LIMIT);
  });
});

describe('issue #50: the package format', () => {
  it('takes only known fields and sensible numbers, for services that exist', () => {
    for (const bad of [{}, { web: {} }, { web: { noNewPrivileges: 'no' } }, { web: { processLimit: 10 } }, { web: { processLimit: 100000 } }, { web: { capDrop: ['ALL'] } }]) {
      expectCode(() => base({ hardening: bad as unknown as NonNullable<Manifest['hardening']> }), 'INVALID_PACKAGE', /hardening/);
    }
    expectCode(() => validateManifestReferences(base({ hardening: { db: { noNewPrivileges: false } } }), compose), 'INVALID_PACKAGE', /hardening references unknown service db/);
  });
  it('the Compose keys stay refused and say where to go', () => {
    for (const line of ['security_opt: ["no-new-privileges:true"]', 'pids_limit: 100', 'logging: {driver: none}']) {
      expectCode(() => validateComposeSource(y(`services:\n  web:\n    image: nginx:1.27-alpine\n    ${line}\n`)), 'UNSUPPORTED_CAPABILITY', /Harbor/);
    }
  });
  it('validate tells the author which services run with it', () => {
    const notes = (extra: string, minHarbor = '') => {
      const dir = mkdtempSync(path.join(tmpdir(), 'harbor-hardening-'));
      writeFileSync(path.join(dir, 'manifest.yaml'), MINIMAL_MANIFEST.replace(/(\n {2}revision: .*)/, `$1${minHarbor && `\n  minHarbor: "${minHarbor}"`}`) + extra);
      writeFileSync(path.join(dir, 'compose.yaml'), MINIMAL_COMPOSE);
      return validatePackageFolder(dir).notes.join('\n');
    };
    expect(notes('', '0.58.0')).toMatch(/web: runs with no-new-privileges, so sudo/);
    expect(notes('')).toMatch(/web: runs without no-new-privileges, because release\.minHarbor/);
    const off = notes('hardening:\n  web:\n    noNewPrivileges: false\n', '0.58.0');
    expect(off).not.toMatch(/no-new-privileges|hardening/);
    expect(notes('hardening:\n  web:\n    noNewPrivileges: false\n')).toMatch(/hardening needs release\.minHarbor "0\.58\.0"/);
  });
});
