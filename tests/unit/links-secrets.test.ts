import { describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import { validateManifestReferences, validateManifestShape } from '../../src/packages/manifest.js';
import { validateComposeSource } from '../../src/packages/compose-source.js';
import { parseRestrictedYaml } from '../../src/packages/yaml.js';
import { identityFor } from '../../src/planner/identity.js';
import { renderCompose } from '../../src/planner/render.js';
import { linkAlias, linkAliasesDrift, linkExtraNames, linkNetworkLabels, linkNetworkName, linkValue } from '../../src/planner/links.js';
import { containerInfoFromInspect } from '../../src/docker/dockerode-adapter.js';
import { checkSubmittedSecrets, operatorValueProblem, plannedSecrets } from '../../src/planner/secrets.js';
import { HarborError } from '../../src/errors.js';
import { LABELS } from '../../src/naming.js';
import { DIGEST_A, DIGEST_B, MINIMAL_COMPOSE, MINIMAL_MANIFEST } from './helpers.js';

const y = (s: string) => parseRestrictedYaml(Buffer.from(s), 'x');
const COMPOSE = `services:
  web:
    image: example/demo@${DIGEST_A}
  worker:
    image: example/worker@${DIGEST_B}
`;
const withServices = MINIMAL_MANIFEST.replace('    web: application\n', '    web: application\n    worker: infrastructure\n');
const full = (extra: string) => {
  const manifest = validateManifestShape(y(withServices + extra));
  const compose = validateComposeSource(y(COMPOSE));
  validateManifestReferences(manifest, compose);
  return { manifest, compose };
};
function rejects(fn: () => unknown, re: RegExp) {
  try {
    fn();
  } catch (e) {
    expect(HarborError.is(e)).toBe(true);
    expect(`${(e as Error).message} ${(e as HarborError).details.join(' ')}`).toMatch(re);
    return;
  }
  throw new Error('expected rejection');
}

const OPERATOR = `secrets:
  - id: api-token
    source: operator
    prompt: Access token from the other app's settings
    minLength: 8
    retention: retain
    bindings:
      - {service: web, environment: API_TOKEN}
  - id: smtp-pass
    source: operator
    prompt: SMTP password (leave empty to send no mail)
    optional: true
    retention: retain
    bindings:
      - {service: web, environment: SMTP_PASSWORD}
  - id: session-key
    bytes: 32
    encoding: hex
    retention: retain
    bindings:
      - {service: web, environment: SESSION_KEY}
`;
const LINKS = `links:
  - id: docs
    purpose: The documents app this gateway reads
    provider: {packages: [docsapp], endpoint: web}
    bindings:
      - {service: web, environment: DOCS_BASE_URL}
      - {service: web, environment: DOCS_HOST, format: host}
`;

describe('manifest: operator-provided secrets (decision 125)', () => {
  it('accepts source operator with a prompt next to generated secrets', () => {
    const { manifest } = full(OPERATOR);
    expect(manifest.secrets?.map((s) => s.source ?? 'generated')).toEqual(['operator', 'operator', 'generated']);
  });
  it('needs a prompt and refuses bytes/encoding on operator secrets', () => {
    rejects(() => full(`secrets:\n  - {id: t, source: operator, retention: retain, bindings: [{service: web, environment: T}]}\n`), /needs a prompt/);
    rejects(() => full(`secrets:\n  - {id: t, source: operator, prompt: Token, bytes: 32, encoding: hex, retention: retain, bindings: [{service: web, environment: T}]}\n`), /bytes and encoding apply to generated/);
  });
  it('keeps generated secrets strict: bytes/encoding required, no prompt', () => {
    rejects(() => full(`secrets:\n  - {id: t, retention: retain, bindings: [{service: web, environment: T}]}\n`), /needs bytes: 32 and encoding: hex/);
    rejects(() => full(`secrets:\n  - {id: t, bytes: 32, encoding: hex, prompt: Hi, retention: retain, bindings: [{service: web, environment: T}]}\n`), /apply to source: operator only/);
  });
  it('refuses minLength > maxLength', () => {
    rejects(() => full(`secrets:\n  - {id: t, source: operator, prompt: Token, minLength: 9, maxLength: 4, retention: retain, bindings: [{service: web, environment: T}]}\n`), /minLength is larger/);
  });
});

describe('manifest: links (decision 126)', () => {
  it('accepts a link with bindings and a provider hint', () => {
    const { manifest } = full(LINKS);
    expect(manifest.links?.[0]?.id).toBe('docs');
  });
  it('refuses duplicate ids, unknown services, env clashes and long ids', () => {
    rejects(() => full(LINKS + `  - id: docs\n    purpose: Again\n    bindings: [{service: web, environment: OTHER}]\n`), /link id docs is duplicated/);
    rejects(() => full(`links:\n  - {id: docs, purpose: P, bindings: [{service: nope, environment: X}]}\n`), /unknown service nope/);
    rejects(() => full(LINKS + `configuration:\n  - {service: web, environment: DOCS_BASE_URL, endpoint: web}\n`), /both target web.DOCS_BASE_URL/);
    rejects(() => full(`links:\n  - {id: ${'a'.repeat(31)}, purpose: P, bindings: [{service: web, environment: X}]}\n`), /links\[0\]\.id has a character or a form/);
    rejects(() => full(`links:\n  - {id: docs, purpose: P, bindings: [{service: web, environment: X, format: origin}]}\n`), /format must be one of: url, authority, host, port/);
  });
});

describe('planner: links', () => {
  const consumer = identityFor('0a0a0a0a-0000-4000-8000-000000000001', '11111111-1111-4111-8111-111111111111');
  const provider = identityFor('0a0a0a0a-0000-4000-8000-000000000001', '22222222-2222-4222-8222-222222222222');
  const endpoints = [{ id: 'web', service: 'web', containerPort: 80, hostPort: 18080 }];
  it('names networks per consumer + link and aliases per link', () => {
    expect(linkNetworkName(consumer, 'docs')).toBe(`${consumer.project}_link_docs`);
    expect(linkAlias('docs')).toBe('docs-link');
    expect(linkValue('docs-link', 3010)).toBe('http://docs-link:3010');
    expect(linkValue('docs-link', 3010, 'authority')).toBe('docs-link:3010');
    expect(linkValue('docs-link', 3010, 'host')).toBe('docs-link');
    expect(linkValue('docs-link', 3010, 'port')).toBe('3010');
    const labels = linkNetworkLabels(consumer, 'docs', provider.instanceId);
    expect(labels[LABELS.instance]).toBe(consumer.instanceId);
    expect(labels[LABELS.kind]).toBe('link');
    expect(labels[LABELS.link]).toBe('docs');
    expect(labels[LABELS.provider]).toBe(provider.instanceId);
  });
  // Decision 171: Compose would give every service it attaches its own service name as a name on the link
  // network (a consumer service called `db` would answer the provider's own `db` lookups whenever the
  // provider's db is down). So link networks never appear in a Compose file; the runner attaches them.
  it('consumer: bound services get the address, but the link network stays out of the Compose file', () => {
    const { manifest, compose } = full(LINKS);
    const net = linkNetworkName(consumer, 'docs');
    const r = renderCompose({ manifest, compose, identity: consumer, endpoints, secretValues: null, consumerLinks: [{ id: 'docs', alias: 'docs-link', containerPort: 3010 }] });
    const doc = parseYaml(r.yaml);
    expect(doc.services.web.networks).toEqual(['default']);
    expect(doc.services.worker.networks).toEqual(['default']);
    expect(doc.services.web.environment.DOCS_BASE_URL).toBe('http://docs-link:3010');
    expect(doc.services.web.environment.DOCS_HOST).toBe('docs-link');
    expect(Object.keys(doc.networks)).toEqual(['default']);
    expect(r.yaml).not.toContain(net);
    expect(r.generatedEnv['web']).toContain('DOCS_BASE_URL');
  });
  it('consumer without a provider: no network, no variable', () => {
    const { manifest, compose } = full(LINKS);
    const doc = parseYaml(renderCompose({ manifest, compose, identity: consumer, endpoints, secretValues: null }).yaml);
    expect(doc.services.web.networks).toEqual(['default']);
    expect(doc.services.web.environment?.DOCS_BASE_URL).toBeUndefined();
    expect(Object.keys(doc.networks)).toEqual(['default']);
  });
  it('provider: its Compose file is the same with or without links (the runner attaches the endpoint service)', () => {
    const manifest = validateManifestShape(y(withServices));
    const compose = validateComposeSource(y(COMPOSE));
    const doc = parseYaml(renderCompose({ manifest, compose, identity: provider, endpoints, secretValues: null }).yaml);
    expect(doc.services.web.networks).toEqual(['default']);
    expect(doc.services.worker.networks).toEqual(['default']);
    expect(Object.keys(doc.networks)).toEqual(['default']);
  });
  it('alias drift: only the names Harbor gives count; Docker\'s own container name and short id are fine', () => {
    const c = { id: 'db1f00c0ffee' + '0'.repeat(52), name: 'hb_abc-db-1' };
    // what the runner makes: consumer services answer to nothing, the provider endpoint to `<id>-link`
    expect(linkAliasesDrift([], [], c)).toBe(false);
    expect(linkAliasesDrift(['docs-link'], ['docs-link'], { ...c, name: 'hb_def-web-1' })).toBe(false);
    // Docker < 25 lists the short id among the aliases; Compose lists the container name
    expect(linkAliasesDrift([c.id.slice(0, 12), c.name], [], c)).toBe(false);
    // what Compose made before 0.32.0: the service name too, which can shadow a name of the other app
    expect(linkAliasesDrift([c.name, 'db'], [], c)).toBe(true);
    expect(linkAliasesDrift(['hb_def-web-1', 'web', 'docs-link'], ['docs-link'], { ...c, name: 'hb_def-web-1' })).toBe(true);
    // a short alias that happens to be a prefix of the id is still a name somebody chose
    expect(linkAliasesDrift(['db'], [], c)).toBe(true);
    // the wanted alias missing is drift as well
    expect(linkAliasesDrift([], ['docs-link'], c)).toBe(true);
  });
  it('the names a re-attach drops leave out Docker\'s own (container name, short id)', () => {
    const c = { id: 'db1f00c0ffee' + '0'.repeat(52), name: 'hb_abc-db-1' };
    expect(linkExtraNames([c.id.slice(0, 12), c.name, 'db', 'docs-link'], ['docs-link'], c)).toEqual(['db']);
    expect(linkExtraNames([c.id.slice(0, 12), c.name], [], c)).toEqual([]);
  });
  it('inspect: aliases are keyed by network name, also for a container never started (Docker leaves its NetworkID empty)', () => {
    const inspect = (status: string, nid: string) =>
      ({
        Id: 'c'.repeat(64),
        Name: '/hb_abc-db-1',
        Config: { Image: 'x', Labels: {} },
        Created: '2026-10-12T00:00:00Z',
        State: { Status: status, StartedAt: '0001-01-01T00:00:00Z' },
        NetworkSettings: { Ports: {}, Networks: { hb_abc_link_docs: { NetworkID: nid, Aliases: ['hb_abc-db-1', 'db'] }, hb_abc_default: { NetworkID: nid, Aliases: null } } },
      }) as never;
    // checked on Docker 29.2.1: `docker create` + `network connect` lists the network with NetworkID ""
    const created = containerInfoFromInspect(inspect('created', ''));
    expect(created.networkAliases).toEqual({ hb_abc_link_docs: ['hb_abc-db-1', 'db'], hb_abc_default: [] });
    expect(containerInfoFromInspect(inspect('running', 'n'.repeat(64))).networkAliases?.['hb_abc_link_docs']).toEqual(['hb_abc-db-1', 'db']);
  });
});

describe('planner: operator secrets', () => {
  const { manifest, compose } = full(OPERATOR);
  const identity = identityFor('0a0a0a0a-0000-4000-8000-000000000001', '11111111-1111-4111-8111-111111111111');
  const endpoints = [{ id: 'web', service: 'web', containerPort: 80, hostPort: 18080 }];
  it('plans ask for operator values only, with their prompt and limits', () => {
    const planned = plannedSecrets(manifest);
    expect(planned).toEqual([
      { id: 'api-token', source: 'operator', prompt: "Access token from the other app's settings", optional: false, maxLength: 4096, minLength: 8, ask: 'required' },
      { id: 'smtp-pass', source: 'operator', prompt: 'SMTP password (leave empty to send no mail)', optional: true, maxLength: 4096, ask: 'optional' },
      { id: 'session-key' },
    ]);
    // update: existing ones are kept (no ask)
    expect(plannedSecrets(manifest, new Set(['api-token', 'smtp-pass', 'session-key'])).some((s) => s.ask)).toBe(false);
  });
  it('checks a submission without echoing the value', () => {
    const planned = plannedSecrets(manifest);
    expect(checkSubmittedSecrets(planned, { 'api-token': 'tok-FIXTURE-123' })).toEqual({ store: { 'api-token': 'tok-FIXTURE-123' }, clear: [] });
    rejects(() => checkSubmittedSecrets(planned, {}), /is needed \(secret api-token\)/);
    rejects(() => checkSubmittedSecrets(planned, { 'api-token': 'short' }), /at least 8 characters/);
    rejects(() => checkSubmittedSecrets(planned, { 'api-token': 'two\nlines-FIXTURE' }), /single line/);
    rejects(() => checkSubmittedSecrets(planned, { 'api-token': 'tok-FIXTURE-123', 'session-key': 'x' }), /does not ask for a value for secret session-key/);
    try {
      checkSubmittedSecrets(planned, { 'api-token': 'sh0rt' });
    } catch (e) {
      expect(JSON.stringify((e as HarborError).toBody())).not.toContain('sh0rt');
    }
    expect(operatorValueProblem({ id: 'x', maxLength: 3 }, 'abcd')).toMatch(/at most 3/);
    // an optional one may be cleared with an empty value
    expect(checkSubmittedSecrets(planned, { 'api-token': 'tok-FIXTURE-123', 'smtp-pass': '' }).clear).toEqual(['smtp-pass']);
  });
  it('renders operator values like generated ones and leaves an unset optional variable out', () => {
    const doc = parseYaml(renderCompose({ manifest, compose, identity, endpoints, secretValues: { 'api-token': 'tok-FIXTURE-$1', 'session-key': 'a'.repeat(64) } }).yaml);
    expect(doc.services.web.environment.API_TOKEN).toBe('tok-FIXTURE-$$1'); // Compose-escaped
    expect(doc.services.web.environment.SESSION_KEY).toBe('a'.repeat(64));
    expect(doc.services.web.environment.SMTP_PASSWORD).toBeUndefined();
    // the prospective model (plan time) only has placeholders
    expect(parseYaml(renderCompose({ manifest, compose, identity, endpoints, secretValues: null }).yaml).services.web.environment.API_TOKEN).toBe('<<secret:api-token>>');
  });
});

describe('planner: healthcheck disable (decision 162)', () => {
  it('renders `disable: true` as is, so Compose switches off the image check', () => {
    const manifest = validateManifestShape(y(MINIMAL_MANIFEST));
    const compose = validateComposeSource(y(`${MINIMAL_COMPOSE}    healthcheck: {disable: true}\n`));
    validateManifestReferences(manifest, compose);
    const id = identityFor('0a0a0a0a-0000-4000-8000-000000000001', '33333333-3333-4333-8333-333333333333');
    const doc = parseYaml(renderCompose({ manifest, compose, identity: id, endpoints: [{ id: 'web', service: 'web', containerPort: 80, hostPort: 18080 }], secretValues: null }).yaml);
    expect(doc.services.web.healthcheck).toEqual({ disable: true });
  });
});

describe('planner: fixed UDP ports and permissions (decision 163)', () => {
  it('publishes the UDP port on every interface and renders only the fixed permission set', () => {
    const m = MINIMAL_MANIFEST.replace('multiInstance: true', 'multiInstance: false') + 'ports:\n  vpn:\n    service: web\n    containerPort: 51820\n    hostPort: 51820\n    protocol: udp\n    purpose: WireGuard tunnels\npermissions:\n  web: [net-admin, tun, ip-forwarding]\n';
    const manifest = validateManifestShape(y(m));
    const compose = validateComposeSource(y(MINIMAL_COMPOSE));
    validateManifestReferences(manifest, compose);
    const id = identityFor('0a0a0a0a-0000-4000-8000-000000000001', '44444444-4444-4444-8444-444444444444');
    const doc = parseYaml(renderCompose({ manifest, compose, identity: id, endpoints: [{ id: 'web', service: 'web', containerPort: 80, hostPort: 18080 }], secretValues: null }).yaml);
    expect(doc.services.web.ports).toEqual([
      { target: 80, published: '18080', host_ip: '127.0.0.1', protocol: 'tcp', mode: 'host' },
      { target: 51820, published: '51820', host_ip: '0.0.0.0', protocol: 'udp', mode: 'host' },
    ]);
    expect(doc.services.web.cap_add).toEqual(['NET_ADMIN']);
    expect(doc.services.web.devices).toEqual(['/dev/net/tun:/dev/net/tun']);
    expect(doc.services.web.sysctls).toEqual({ 'net.ipv4.ip_forward': '1', 'net.ipv4.conf.all.src_valid_mark': '1', 'net.ipv6.conf.all.disable_ipv6': '0', 'net.ipv6.conf.all.forwarding': '1', 'net.ipv6.conf.default.forwarding': '1' });
  });
});
