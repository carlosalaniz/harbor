// node --test images/hidemytraffic/test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseWgConf, toSetconf, summary, ConfError } from './lib/wgconf.mjs';
import { decide, routeFor, validateRules, RuleError, normalizeHost } from './lib/rules.mjs';
import { nftRuleset, nftAllowApi, torrc } from './lib/netplan.mjs';
import { validateRoutes, resolveRoute, upstreamRequestHeaders, RouteError } from './lib/routes.mjs';
import { socksRequest, socksReplyLength, socksHandshake, createDialer, DialError } from './lib/dial.mjs';
import { Network } from './lib/net.mjs';
import { Store, migrate } from './lib/store.mjs';
import { Vpns } from './lib/vpn.mjs';
import { bcryptHash } from './lib/bcrypt.mjs';
import { srpProofs, expandHash, toBigLE, fromBigLE, modPow, hashPassword, modulusFromSigned } from './lib/srp.mjs';
import { normalizeMullvadRelays, normalizeProtonLogicals, pickAuto, normalizeAccount, ProviderError } from './lib/providers.mjs';
import { protonKeys, wgKeypair, x25519FromPrivate } from './lib/keys.mjs';
import { createApp, proxyAuthOk, splitHostPort, envFlag } from './server.mjs';

const PRIV = 'FIXTUREFIXTUREFIXTUREFIXTUREFIXTUREFIXTURE0=';
const PUB = 'fixturefixturefixturefixturefixturefixtureA=';
const PROTON = `[Interface]
# Key for harbor-test
# Bouncing = 1
PrivateKey = ${PRIV}
Address = 10.2.0.2/32
DNS = 10.2.0.1

[Peer]
# NL-FREE#1
PublicKey = ${PUB}
AllowedIPs = 0.0.0.0/0, ::/0
Endpoint = 198.51.100.7:51820
`;
const MULLVAD = `[Interface]
PrivateKey = ${PRIV}
Address = 10.64.1.2/32,fc00:bbbb:bbbb:bb01::1:102/128
DNS = 10.64.0.1

[Peer]
PublicKey = ${PUB}
AllowedIPs = 0.0.0.0/0,::0/0
Endpoint = se-got-wg-001.relays.example:51820
`;

// ---------- wgconf ----------
test('parses Proton and Mullvad files', () => {
  const p = parseWgConf(PROTON);
  assert.equal(p.ipv4, '10.2.0.2');
  assert.deepEqual(p.dns, ['10.2.0.1']);
  assert.deepEqual(p.peer.endpoint, { host: '198.51.100.7', port: 51820 });
  assert.equal(p.mtu, 1420);
  const m = parseWgConf(MULLVAD);
  assert.equal(m.ipv4, '10.64.1.2');
  assert.equal(m.addresses.length, 2);
  assert.equal(m.peer.endpoint.host, 'se-got-wg-001.relays.example');
});

test('refuses shell hooks, split tunnels and bad keys', () => {
  assert.throws(() => parseWgConf(PROTON.replace('DNS = 10.2.0.1', 'PostUp = curl evil')), ConfError);
  assert.throws(() => parseWgConf(PROTON.replace('0.0.0.0/0, ::/0', '10.0.0.0/8')), /full tunnel/);
  assert.throws(() => parseWgConf(PROTON.replace(PRIV, 'short')), /PrivateKey/);
  assert.throws(() => parseWgConf(''), /empty/);
  assert.throws(() => parseWgConf(`${PROTON}\n[Peer]\nPublicKey = ${PUB}\n`), /one \[Peer\]/);
});

test('setconf output carries only wg keys and the resolved endpoint', () => {
  const text = toSetconf(parseWgConf(MULLVAD), '203.0.113.9');
  assert.match(text, /Endpoint = 203\.0\.113\.9:51820/);
  assert.doesNotMatch(text, /Address|DNS/);
  assert.match(text, /PersistentKeepalive = 25/);
  const s = summary(parseWgConf(PROTON));
  assert.equal(JSON.stringify(s).includes(PRIV), false);
});

// ---------- rules ----------
const R = { defaultAction: 'tor', rules: [{ pattern: 'openrouter.ai', action: 'vpn' }, { pattern: '*.ads.example', action: 'block' }, { pattern: 'lan.example', action: 'direct' }] };

test('first matching rule wins, then the default', () => {
  assert.equal(decide(R, 'OpenRouter.AI.', { killSwitch: false }).action, 'vpn');
  assert.equal(decide(R, 'x.ads.example', { killSwitch: false }).action, 'block');
  assert.equal(decide(R, 'ads.example', { killSwitch: false }).action, 'block');
  assert.equal(decide(R, 'news.example', { killSwitch: false }).action, 'tor');
});

test('the kill switch turns direct into block, and .onion always uses Tor', () => {
  assert.equal(decide(R, 'lan.example', { killSwitch: false }).action, 'direct');
  assert.equal(decide(R, 'lan.example', { killSwitch: true }).action, 'block');
  const onion = { defaultAction: 'vpn', rules: [] };
  assert.equal(decide(onion, 'abcdefghijklmnop.onion', { killSwitch: true }).action, 'tor');
  assert.equal(decide(R, 'bad host!', { killSwitch: true }).action, 'block');
});

test('validateRules refuses direct while the kill switch is on', () => {
  assert.throws(() => validateRules(R, { killSwitch: true }), /kill switch/);
  assert.equal(validateRules(R, { killSwitch: false }).rules.length, 3);
  assert.throws(() => validateRules({ defaultAction: 'vpn', rules: [{ pattern: 'a b', action: 'vpn' }] }, { killSwitch: true }), RuleError);
  assert.equal(normalizeHost('[::1]'), '::1');
});

test('per-provider actions, failover and the old vpn/tor actions', () => {
  const both = { healthy: () => true, failover: true };
  assert.deepEqual(routeFor('proton+tor', both), { provider: 'proton', tor: true, failedOver: false });
  assert.deepEqual(routeFor('mullvad', { healthy: (p) => p === 'proton', failover: true }), { provider: 'proton', tor: false, failedOver: true });
  assert.match(routeFor('mullvad', { healthy: (p) => p === 'proton', failover: false }).error, /failover is off/);
  assert.deepEqual(routeFor('tor', { healthy: (p) => p === 'proton', failover: false }), { provider: 'proton', tor: true, failedOver: false });
  assert.deepEqual(routeFor('vpn', both), { provider: 'mullvad', tor: false, failedOver: false });
  assert.match(routeFor('vpn', { healthy: () => false, failover: true }).error, /no VPN/);
  assert.deepEqual(routeFor('block', both), { block: true });
  assert.equal(decide({ defaultAction: 'proton', rules: [] }, 'x.onion', { killSwitch: true }).action, 'proton+tor');
  assert.equal(validateRules({ defaultAction: 'mullvad+tor', rules: [{ pattern: 'a.example', action: 'proton' }] }, { killSwitch: true }).rules[0].action, 'proton');
});

// ---------- netplan ----------
test('kill switch ruleset: policy drop, tunnels, replies, endpoints and the provider API set', () => {
  const on = nftRuleset({ killSwitch: true, endpoints: [{ ip: '198.51.100.7', port: 51820 }, { ip: '203.0.113.9', port: 51820 }] });
  assert.match(on, /policy drop/);
  assert.match(on, /oifname "hmt-\*" accept/);
  assert.match(on, /ct state established,related accept/);
  assert.match(on, /ip daddr 198\.51\.100\.7 udp dport 51820 accept/);
  assert.match(on, /ip daddr 203\.0\.113\.9 udp dport 51820 accept/);
  assert.match(on, /ip daddr @api4 tcp dport 443 accept/);
  assert.doesNotMatch(nftRuleset({ killSwitch: true }), /udp dport/);
  const off = nftRuleset({ killSwitch: false });
  assert.doesNotMatch(off, /policy drop/);
  assert.match(off, /set api4/);
  assert.throws(() => nftRuleset({ killSwitch: true, endpoints: [{ ip: 'x; flush ruleset', port: 1 }] }));
  assert.equal(nftAllowApi(['1.2.3.4', '::1'], 60), 'add element inet hidemytraffic api4 { 1.2.3.4 timeout 60s }\n');
  assert.equal(nftAllowApi(['::1']), null);
});

test('torrc binds Tor to the tunnel', () => {
  const rc = torrc({ bindAddress: '10.2.0.2', dataDir: '/data/tor', socksPort: 9050 });
  assert.match(rc, /OutboundBindAddress 10\.2\.0\.2/);
  assert.match(rc, /SocksPort 127\.0\.0\.1:9050/);
  assert.throws(() => torrc({ bindAddress: 'nope', dataDir: '/d', socksPort: 9050 }));
});

// ---------- routes ----------
test('named routes only', () => {
  const routes = validateRoutes([{ name: 'OpenRouter', upstream: 'https://openrouter.ai/api/v1/' }]);
  assert.deepEqual(routes, [{ name: 'openrouter', upstream: 'https://openrouter.ai/api/v1' }]);
  const r = resolveRoute(routes, '/r/openrouter/v1/chat/completions?x=1');
  assert.equal(r.url.href, 'https://openrouter.ai/api/v1/v1/chat/completions?x=1');
  assert.equal(resolveRoute(routes, '/r/openrouter/chat/completions').url.href, 'https://openrouter.ai/api/v1/chat/completions');
  assert.deepEqual(resolveRoute(routes, '/r/other/x'), { route: null });
  assert.equal(resolveRoute(routes, '/api/state'), null);
  assert.equal(resolveRoute(routes, '/r/openrouter/../../x').route, null);
  assert.throws(() => validateRoutes([{ name: 'a', upstream: 'ftp://x' }]), RouteError);
  assert.throws(() => validateRoutes([{ name: 'a', upstream: 'https://u:p@x' }]), /credentials/);
  assert.throws(() => validateRoutes([{ name: 'a', upstream: 'https://x' }, { name: 'a', upstream: 'https://y' }]), /twice/);
});

test('router drops cookies and forwarding headers, keeps Authorization', () => {
  const h = upstreamRequestHeaders(
    { host: 'harbor.local', cookie: 'hmt_session=x', authorization: 'Bearer k', 'x-forwarded-for': '1.2.3.4', origin: 'https://harbor.local', 'content-type': 'application/json' },
    new URL('https://openrouter.ai/api/v1'),
  );
  assert.deepEqual(h, { authorization: 'Bearer k', 'content-type': 'application/json', host: 'openrouter.ai' });
});

// ---------- socks ----------
test('SOCKS5 request encodes names and IPv4', () => {
  assert.deepEqual([...socksRequest('1.2.3.4', 443)], [5, 1, 0, 1, 1, 2, 3, 4, 1, 187]);
  const n = socksRequest('ab.onion', 80);
  assert.deepEqual([...n.subarray(0, 5)], [5, 1, 0, 3, 8]);
  assert.equal(socksReplyLength(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0])), 0);
  assert.equal(socksReplyLength(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0])), 10);
});

function fakeSocks(replyCode = 0) {
  return new Promise((resolve) => {
    const srv = net.createServer((s) => {
      let stage = 0;
      s.on('data', () => {
        if (stage === 0) {
          s.write(Buffer.from([5, 0]));
          stage = 1;
        } else if (stage === 1) {
          s.write(Buffer.from([5, replyCode, 0, 1, 0, 0, 0, 0, 0, 0]));
          if (replyCode === 0) s.write('hello');
          stage = 2;
        }
      });
    });
    srv.listen(0, '127.0.0.1', () => resolve(srv));
  });
}

test('SOCKS5 handshake passes early data through and maps errors', async () => {
  const ok = await fakeSocks(0);
  const sock = net.connect(ok.address().port, '127.0.0.1');
  await new Promise((r) => sock.once('connect', r));
  await socksHandshake(sock, 'example.onion', 80, 2000);
  const data = await new Promise((r) => sock.once('data', r));
  assert.equal(data.toString(), 'hello');
  sock.destroy();
  ok.close();
  const bad = await fakeSocks(4);
  const s2 = net.connect(bad.address().port, '127.0.0.1');
  await new Promise((r) => s2.once('connect', r));
  await assert.rejects(socksHandshake(s2, 'x.example', 80, 2000), /host unreachable/);
  bad.close();
});

test('dialer refuses a tunnel that is down, and routing errors', async () => {
  const down = { tunnelAddress: () => null, torReady: () => false, resolve4: async () => [], socksPort: () => 9050 };
  const dial = createDialer(down);
  await assert.rejects(dial({ provider: 'mullvad', tor: false }, 'example.com', 443), (e) => e instanceof DialError && e.status === 503);
  await assert.rejects(dial({ provider: 'proton', tor: true }, 'example.com', 443), /Proton VPN is not connected/);
  await assert.rejects(dial({ block: true }, 'example.com', 443), (e) => e.status === 403);
  await assert.rejects(dial({ error: 'no VPN is connected' }, 'example.com', 443), (e) => e.status === 503);
  const up = { tunnelAddress: () => '127.0.0.1', torReady: () => false, resolve4: async () => [], socksPort: () => 9050 };
  await assert.rejects(createDialer(up)({ provider: 'mullvad', tor: true }, 'example.com', 443), /Tor over Mullvad is still starting/);
});

// ---------- network supervisor (fake exec) ----------
function fakeNetwork(calls, dir) {
  return new Network({
    killSwitch: true,
    dataDir: dir,
    runDir: path.join(dir, 'run'),
    torEnabled: false,
    log: () => {},
    lookup: async () => ({ address: '198.51.100.99' }),
    exec: async (cmd, args, opts) => {
      calls.push([cmd, ...args].join(' ') + (opts?.input ? ` <<${opts.input.includes('policy drop') ? 'drop' : opts.input.startsWith('add element') ? 'api' : 'open'}` : ''));
      return '';
    },
  });
}

test('Network: kill switch first, then two tunnels side by side, without wg-quick', async () => {
  const calls = [];
  const dir = mkdtempSync(path.join(tmpdir(), 'hmt-'));
  const n = fakeNetwork(calls, dir);
  await n.init();
  assert.equal(calls[0], 'nft -f - <<drop');
  await n.up('proton', PROTON);
  await n.up('mullvad', MULLVAD.replace('se-got-wg-001.relays.example', '203.0.113.9'));
  assert.equal(n.healthy('proton'), true);
  assert.equal(n.tunnelAddress('proton'), '10.2.0.2');
  assert.equal(n.tunnelAddress('mullvad'), '10.64.1.2');
  assert.ok(calls.includes('ip link add dev hmt-proton type wireguard'));
  assert.ok(calls.includes('ip link add dev hmt-mullvad type wireguard'));
  assert.ok(calls.includes('ip -4 rule add from 10.2.0.2 lookup 51821 priority 101'));
  assert.ok(calls.includes('ip -4 rule add from 10.64.1.2 lookup 51820 priority 100'));
  assert.ok(calls.includes('ip -4 route replace default dev hmt-mullvad table 51820'));
  assert.equal(calls.some((c) => c.includes('wg-quick')), false);
  await assert.rejects(n.up('mullvad', PROTON), /already used by the proton tunnel/);
  calls.length = 0;
  await n.down('proton');
  assert.equal(n.healthy('proton'), false);
  assert.ok(calls.includes('ip -4 rule del from 10.2.0.2 lookup 51821'));
  assert.ok(calls.includes('nft -f - <<drop'), 'the kill switch stays on');
  await n.connectApi('127.0.0.1', 9).catch(() => {});
  assert.ok(calls.includes('nft -f - <<api'), 'provider API addresses are let out for the sign-in');
  await n.shutdown();
  rmSync(dir, { recursive: true, force: true });
});

test('a bad config leaves the tunnel down and reports why', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'hmt-'));
  const n = fakeNetwork([], dir);
  await assert.rejects(n.up('mullvad', '[Interface]\n'), ConfError);
  assert.equal((await n.status()).tunnels.mullvad.state, 'error');
  await n.shutdown();
  rmSync(dir, { recursive: true, force: true });
});

// ---------- provider sign-in pieces ----------
test('bcrypt matches a published test vector', () => {
  assert.equal(bcryptHash('', '$2a$06$DCq7YPn5Rq63x1Lad4cll.'), '$2a$06$DCq7YPn5Rq63x1Lad4cll.TV4S6ytwfsfvkgY8jIucDrjc8deX1s.');
});

test('SRP: a simulated Proton server accepts our proof and we check its proof', () => {
  // a 2048-bit safe-prime-like modulus is slow to find; use a known 2048-bit prime (RFC 3526 group 14)
  const hex = 'FFFFFFFFFFFFFFFFC90FDAA22168C234C4C6628B80DC1CD129024E088A67CC74020BBEA63B139B22514A08798E3404DDEF9519B3CD3A431B302B0A6DF25F14374FE1356D6D51C245E485B576625E7EC6F44C42E9A637ED6B0BFF5CB6F406B7EDEE386BFB5A899FA5AE9F24117C4B1FE649286651ECE45B3DC2007CB8A163BF0598DA48361C55D39A69163FA8FD24CF5F83655D23DCA3AD961C62F356208552BB9ED529077096966D670C354E4ABC9804F1746C08CA18217C32905E462E36CE3BE39E772C180E86039B2783A2EC07A28FB5C55DF06F4C52C9DE2BCBF6955817183995497CEA956AE515D2261898FA051015728E5A8AACAA68FFFFFFFFFFFFFFFF';
  const N = BigInt(`0x${hex}`);
  const mod = fromBigLE(N);
  const signed = `-----BEGIN PGP SIGNED MESSAGE-----\nHash: SHA256\n\n${mod.toString('base64')}\n-----BEGIN PGP SIGNATURE-----\nx\n-----END PGP SIGNATURE-----\n`;
  assert.deepEqual(modulusFromSigned(signed), mod);
  const salt = Buffer.from('0123456789').toString('base64');
  const x = toBigLE(hashPassword('pw', salt, mod, 4));
  const g = 2n;
  const k = toBigLE(expandHash(Buffer.concat([fromBigLE(g), mod]))) % N;
  const v = modPow(g, x, N);
  const b = 987654321987654321n;
  const B = (k * v + modPow(g, b, N)) % N;
  const r = srpProofs('pw', { Modulus: signed, ServerEphemeral: fromBigLE(B).toString('base64'), Salt: salt, Version: 4 });
  const A = toBigLE(Buffer.from(r.clientEphemeral, 'base64'));
  const u = toBigLE(expandHash(Buffer.concat([fromBigLE(A), fromBigLE(B)])));
  const K = fromBigLE(modPow((A * modPow(v, u, N)) % N, b, N));
  const M = expandHash(Buffer.concat([fromBigLE(A), fromBigLE(B), K]));
  assert.equal(r.clientProof, M.toString('base64'));
  assert.equal(r.expectedServerProof, expandHash(Buffer.concat([fromBigLE(A), M, K])).toString('base64'));
  assert.throws(() => srpProofs('pw', { Modulus: signed, ServerEphemeral: fromBigLE(0n).toString('base64'), Salt: salt, Version: 4 }), /server ephemeral/);
  assert.throws(() => hashPassword('pw', salt, mod, 2), /not supported/);
});

test('keys: WireGuard pairs and Proton Ed25519 → X25519', () => {
  const k = wgKeypair();
  assert.equal(Buffer.from(k.privateKey, 'base64').length, 32);
  assert.equal(x25519FromPrivate(Buffer.from(k.privateKey, 'base64')), k.publicKey);
  const p = protonKeys();
  assert.match(p.edPublicPem, /BEGIN PUBLIC KEY/);
  assert.equal(x25519FromPrivate(Buffer.from(p.wgPrivateKey, 'base64')), p.wgPublicKey);
});

test('server lists: Mullvad relays and Proton logicals become one shape', () => {
  const m = normalizeMullvadRelays({
    locations: { 'se-sto': { country: 'Sweden', city: 'Stockholm' } },
    wireguard: { relays: [
      { hostname: 'se-sto-wg-001', location: 'se-sto', active: true, owned: true, stboot: true, public_key: PUB, ipv4_addr_in: '198.51.100.1', weight: 100 },
      { hostname: 'se-sto-wg-002', location: 'se-sto', active: false, public_key: PUB, ipv4_addr_in: '198.51.100.2' },
    ] },
  });
  assert.equal(m.length, 1);
  assert.deepEqual([m[0].country, m[0].city, m[0].tags], ['SE', 'Stockholm', ['owned', 'ram']]);
  const p = normalizeProtonLogicals({ LogicalServers: [
    { Name: 'CH#1', ExitCountry: 'CH', EntryCountry: 'CH', City: 'Zurich', Tier: 2, Features: 4, Load: 40, Score: 1.2, Status: 1, Servers: [{ Status: 1, EntryIP: '198.51.100.3', X25519PublicKey: PUB }] },
    { Name: 'IS-CH#1', ExitCountry: 'CH', EntryCountry: 'IS', City: 'Zurich', Tier: 2, Features: 1, Load: 10, Score: 0.5, Status: 1, Servers: [{ Status: 1, EntryIP: '198.51.100.4', X25519PublicKey: PUB }] },
    { Name: 'NL-FREE#1', ExitCountry: 'NL', City: 'Amsterdam', Tier: 0, Features: 0, Load: 90, Score: 3, Status: 1, Servers: [{ Status: 1, EntryIP: '198.51.100.5', X25519PublicKey: PUB }] },
    { Name: 'DOWN#1', ExitCountry: 'NL', Tier: 0, Status: 0, Servers: [] },
  ] }, 0);
  assert.equal(p.length, 3);
  assert.deepEqual(p[0].tags, ['p2p']);
  assert.equal(p[0].locked, true, 'a free account cannot use tier 2');
  assert.deepEqual(p[1].tags, ['secure']);
  assert.deepEqual(p[2].tags, ['free']);
  assert.equal(pickAuto('proton', p).id, 'NL-FREE#1', 'auto skips locked and Secure Core servers');
  assert.equal(pickAuto('mullvad', m, { country: 'SE' }).id, 'se-sto-wg-001');
  assert.equal(normalizeAccount('1234 5678-9012 3456'), '1234567890123456');
  assert.throws(() => normalizeAccount('123'), ProviderError);
});

test('state 0.1.0 → 0.2.0: pasted files become side-by-side providers', () => {
  const s = migrate({ format: 1, vpn: { active: 'proton', configs: { proton: PROTON } }, rules: { defaultAction: 'tor', rules: [] } });
  assert.equal(s.format, 2);
  assert.deepEqual(s.vpn.providers.proton, { mode: 'file', conf: PROTON });
  assert.equal(s.vpn.providers.mullvad, null);
  assert.equal(s.vpn.failover, true);
});

function fakeProviderApi(calls) {
  return async (method, url, opts = {}) => {
    calls.push(`${method} ${new URL(url).pathname}`);
    const u = new URL(url);
    if (u.pathname === '/auth/v1/token') {
      if (opts.json.account_number !== '1234567890123456') throw Object.assign(new Error('HTTP 400'), { status: 400, body: { code: 'INVALID_ACCOUNT' } });
      return { access_token: 'token-FIXTURE' };
    }
    if (u.pathname === '/accounts/v1/devices' && method === 'POST') return { id: 'dev-1', name: 'quiet fox', ipv4_address: '10.64.9.9/32' };
    if (u.pathname.startsWith('/accounts/v1/devices/') && method === 'DELETE') return null;
    if (u.pathname === '/app/v1/relays') {
      return { locations: { 'se-sto': { country: 'Sweden', city: 'Stockholm' } }, wireguard: { relays: [{ hostname: 'se-sto-wg-001', location: 'se-sto', active: true, owned: true, public_key: PUB, ipv4_addr_in: '198.51.100.1', weight: 1 }] } };
    }
    throw new Error(`unexpected ${method} ${url}`);
  };
}

test('Vpns: Mullvad sign-in registers a device, picks a server and brings the tunnel up', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'hmt-'));
  const store = new Store(dir);
  const ups = [];
  const network = { up: async (p, conf, server) => ups.push([p, conf, server]), down: async () => {} };
  const calls = [];
  const v = new Vpns({ store, network, request: fakeProviderApi(calls), log: () => {} });
  await assert.rejects(v.linkMullvad('0000 0000 0000 0000'), /does not know that account/);
  await v.linkMullvad('1234 5678 9012 3456');
  assert.deepEqual(calls.slice(-3), ['POST /auth/v1/token', 'POST /accounts/v1/devices', 'GET /app/v1/relays']);
  const [p, conf, server] = ups.at(-1);
  assert.equal(p, 'mullvad');
  assert.equal(conf.ipv4, '10.64.9.9');
  assert.deepEqual(conf.dns, ['10.64.0.1']);
  assert.equal(conf.peer.endpoint.host, '198.51.100.1');
  assert.equal(server.city, 'Stockholm');
  const view = v.publicView().mullvad;
  assert.equal(view.account, '···· 3456');
  assert.equal(JSON.stringify(v.publicView()).includes(store.state.vpn.providers.mullvad.privateKey), false);
  assert.equal(JSON.stringify(v.publicView()).includes('1234567890123456'), false);
  const cat = await v.catalog('mullvad');
  assert.equal(cat.countries[0].name, 'Sweden');
  const out = await v.unlink('mullvad');
  assert.deepEqual(out, {});
  assert.ok(calls.includes('DELETE /accounts/v1/devices/dev-1'));
  assert.equal(store.state.vpn.providers.mullvad, null);
  rmSync(dir, { recursive: true, force: true });
});

// ---------- server ----------
test('helpers', () => {
  assert.equal(envFlag('off', true), false);
  assert.equal(envFlag(undefined, true), true);
  assert.deepEqual(splitHostPort('example.com:443', 0), { host: 'example.com', port: 443 });
  assert.deepEqual(splitHostPort('[::1]:8080', 0), { host: '::1', port: 8080 });
  assert.equal(splitHostPort('example.com', 0), null);
  const creds = { username: 'hmt', password: 'pw' };
  assert.equal(proxyAuthOk(`Basic ${Buffer.from('hmt:pw').toString('base64')}`, creds), true);
  assert.equal(proxyAuthOk(`Basic ${Buffer.from('hmt:no').toString('base64')}`, creds), false);
  assert.equal(proxyAuthOk(undefined, creds), false);
});

async function harness({ killSwitch = true } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'hmt-'));
  const store = new Store(dir);
  const network = {
    healthy: () => true,
    anyUp: () => true,
    tunnelAddress: () => '127.0.0.1',
    torReady: () => false,
    socksPort: () => 9050,
    resolve4: async () => ['127.0.0.1'],
    up: async () => {},
    down: async () => {},
    status: async () => ({ killSwitch, tunnels: {} }),
  };
  const vpns = new Vpns({ store, network, request: async () => { throw new Error('no network in tests'); }, log: () => {} });
  const dialed = [];
  const real = createDialer(network);
  const dial = (route, host, port) => {
    dialed.push(`${route.block ? 'block' : route.provider + (route.tor ? '+tor' : '')} ${host}:${port}`);
    return real(route, host === 'upstream.test' ? '127.0.0.1' : host, port);
  };
  const upstream = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json', 'set-cookie': 'up=1' });
      res.end(JSON.stringify({ url: req.url, method: req.method, headers: req.headers, body }));
    });
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  const upPort = upstream.address().port;
  store.update((s) => {
    s.routes = [{ name: 'up', upstream: `http://upstream.test:${upPort}/api/v1` }];
    s.rules = { defaultAction: 'proton', rules: [{ pattern: 'blocked.test', action: 'block' }] };
  });
  const app = createApp({ store, network, killSwitch, vpns, dial, log: () => {} });
  await new Promise((r) => app.listen(0, '127.0.0.1', r));
  const port = app.address().port;
  const close = () => {
    app.closeAllConnections();
    app.close();
    upstream.closeAllConnections();
    upstream.close();
    rmSync(dir, { recursive: true, force: true });
  };
  return { store, port, upPort, dialed, close };
}

function request(port, opts, body) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, ...opts }, (res) => {
      let data = '';
      res.on('data', (c) => (data += c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

test('router forwards named routes through the chosen path', async () => {
  const h = await harness();
  try {
    const res = await request(h.port, {
      method: 'POST',
      path: '/r/up/chat/completions?stream=1',
      headers: { authorization: 'Bearer sk-FIXTURE', cookie: 'hmt_session=secret', 'content-type': 'application/json' },
    }, '{"model":"x"}');
    assert.equal(res.status, 200);
    const echo = JSON.parse(res.body);
    assert.equal(echo.url, '/api/v1/chat/completions?stream=1');
    assert.equal(echo.headers.authorization, 'Bearer sk-FIXTURE');
    assert.equal(echo.headers.cookie, undefined);
    assert.equal(echo.body, '{"model":"x"}');
    assert.equal(res.headers['set-cookie'], undefined);
    assert.deepEqual(h.dialed, [`proton upstream.test:${h.upPort}`]);
    assert.equal((await request(h.port, { path: '/r/nope/x' })).status, 404);
  } finally {
    h.close();
  }
});

test('proxy needs credentials, tunnels CONNECT and honours block rules', async () => {
  const h = await harness();
  try {
    const auth = `Basic ${Buffer.from(`hmt:${h.store.state.proxy.password}`).toString('base64')}`;
    assert.equal((await request(h.port, { path: `http://upstream.test:${h.upPort}/x` })).status, 407);
    const plain = await request(h.port, { path: `http://upstream.test:${h.upPort}/x?y=1`, headers: { 'proxy-authorization': auth, cookie: 'keep=1' } });
    assert.equal(plain.status, 200);
    const echo = JSON.parse(plain.body);
    assert.equal(echo.url, '/x?y=1');
    assert.equal(echo.headers.cookie, 'keep=1', 'the proxy is transparent');
    assert.equal(echo.headers['proxy-authorization'], undefined);

    const tunnel = await new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: h.port, method: 'CONNECT', path: `upstream.test:${h.upPort}`, headers: { 'proxy-authorization': auth } });
      req.on('connect', (res, sock) => resolve({ res, sock }));
      req.on('error', reject);
      req.end();
    });
    assert.equal(tunnel.res.statusCode, 200);
    tunnel.sock.write('GET /through HTTP/1.1\r\nHost: upstream.test\r\nConnection: close\r\n\r\n');
    const raw = await new Promise((r) => {
      let d = '';
      tunnel.sock.on('data', (c) => (d += c));
      tunnel.sock.on('end', () => r(d));
    });
    assert.match(raw, /"url":"\/through"/);

    const blocked = await new Promise((resolve) => {
      const req = http.request({ host: '127.0.0.1', port: h.port, method: 'CONNECT', path: 'blocked.test:443', headers: { 'proxy-authorization': auth } });
      req.on('connect', (res, sock) => {
        sock.destroy();
        resolve(res.statusCode);
      });
      req.end();
    });
    assert.equal(blocked, 403);
  } finally {
    h.close();
  }
});

test('console: setup once, CSRF header, login, no keys in state', async () => {
  const h = await harness();
  try {
    const j = { 'content-type': 'application/json', 'x-hmt': '1' };
    assert.equal((await request(h.port, { path: '/healthz' })).status, 200);
    assert.equal(JSON.parse((await request(h.port, { path: '/api/session' })).body).setup, true);
    assert.equal((await request(h.port, { method: 'POST', path: '/api/setup', headers: { 'content-type': 'application/json' } }, '{"password":"long enough pw"}')).status, 403);
    assert.equal((await request(h.port, { method: 'POST', path: '/api/setup', headers: j }, '{"password":"short"}')).status, 400);
    const setup = await request(h.port, { method: 'POST', path: '/api/setup', headers: j }, '{"password":"long enough pw"}');
    assert.equal(setup.status, 200);
    const cookie = setup.headers['set-cookie'][0].split(';')[0];
    assert.equal((await request(h.port, { method: 'POST', path: '/api/setup', headers: j }, '{"password":"another one!"}')).status, 409);
    assert.equal((await request(h.port, { path: '/api/state' })).status, 401);
    const put = await request(h.port, { method: 'PUT', path: '/api/vpn/proton/file', headers: { ...j, cookie } }, JSON.stringify({ conf: PROTON }));
    assert.equal(put.status, 200);
    const bad = await request(h.port, { method: 'PUT', path: '/api/vpn/mullvad/file', headers: { ...j, cookie } }, JSON.stringify({ conf: 'nope' }));
    assert.equal(bad.status, 400);
    const state = await request(h.port, { path: '/api/state', headers: { cookie } });
    assert.equal(state.status, 200);
    assert.equal(state.body.includes(PRIV), false, 'the private key never leaves the container');
    assert.equal(JSON.parse(state.body).providers.proton.file.address, '10.2.0.2');
    assert.equal((await request(h.port, { method: 'POST', path: '/api/mullvad/link', headers: { ...j, cookie } }, '{"account":"12"}')).status, 400);
    const badRules = await request(h.port, { method: 'PUT', path: '/api/rules', headers: { ...j, cookie } }, JSON.stringify({ defaultAction: 'direct', rules: [] }));
    assert.equal(badRules.status, 400);
    assert.equal((await request(h.port, { method: 'POST', path: '/api/login', headers: j }, '{"password":"wrong"}')).status, 401);
    assert.equal((await request(h.port, { method: 'POST', path: '/api/login', headers: j }, '{"password":"long enough pw"}')).status, 200);
    const pw = h.store.state.proxy.password;
    const check = await request(h.port, { path: '/proxy-check', headers: { authorization: `Basic ${Buffer.from(`hmt:${pw}`).toString('base64')}` } });
    assert.equal(JSON.parse(check.body).ok, true);
    assert.equal((await request(h.port, { path: '/proxy-check' })).status, 401);
  } finally {
    h.close();
  }
});

// ---------- browser extension ----------
import { zip, buildEntries, iconPng } from './extension/build.mjs';
import { inflateRawSync } from 'node:zlib';
await import('./extension/core.js'); // a classic script: it sets globalThis.HMT
const { HMT } = globalThis;
const EXT = { proxy: 'http://harbor.local:18080', username: 'hmt', password: 'pw' };

test('Firefox: only private-window requests use the proxy, with no direct fallback', () => {
  assert.deepEqual(HMT.firefoxProxyFor({ incognito: false }, EXT), { type: 'direct' });
  const p = HMT.firefoxProxyFor({ incognito: true }, EXT);
  assert.equal(p.type, 'http');
  assert.equal(p.host, 'harbor.local');
  assert.equal(p.port, 18080);
  assert.equal(p.proxyAuthorizationHeader, `Basic ${Buffer.from('hmt:pw').toString('base64')}`);
  assert.deepEqual(HMT.firefoxProxyFor({ incognito: true }, { proxy: '' }), { type: 'direct' });
});

test('Chrome proxy value and address parsing', () => {
  assert.deepEqual(HMT.chromeProxyValue(EXT).rules.singleProxy, { scheme: 'http', host: 'harbor.local', port: 18080 });
  assert.equal(HMT.parseProxy('harbor.local:18080').origin, 'http://harbor.local:18080');
  assert.equal(HMT.parseProxy('https://harbor.local:38080'), null, 'Harbor\'s secure port does not carry proxy traffic');
  assert.equal(HMT.parseProxy('http://u:p@h:1'), null);
});

test('banner: red in normal windows only when private windows are not allowed; red in private ones when unsafe', () => {
  const ok = { allowedIncognito: true, configured: true, conflict: false, health: { ok: true } };
  assert.equal(HMT.bannerFor(true, ok), null);
  assert.equal(HMT.bannerFor(false, ok), null);
  assert.equal(HMT.bannerFor(false, { ...ok, allowedIncognito: false }).text, 'Unprotected');
  assert.equal(HMT.bannerFor(false, { ...ok, health: { ok: false } }), null);
  assert.match(HMT.bannerFor(true, { ...ok, health: { ok: false, error: 'unreachable' } }).detail, /unreachable/);
  assert.equal(HMT.bannerFor(true, { ...ok, configured: false }).reason, 'not-configured');
  assert.equal(HMT.bannerFor(true, { ...ok, conflict: true }).reason, 'conflict');
  assert.deepEqual(HMT.badgeFor(ok), { text: 'ON', color: '#1d7a46' });
  assert.equal(HMT.badgeFor({ ...ok, allowedIncognito: false }).text, 'OFF');
});

test('extension packages: valid zips with a versioned manifest and a PNG icon', () => {
  for (const browser of ['chrome', 'firefox']) {
    const entries = buildEntries(browser, '1.2.3');
    const buf = zip(entries);
    assert.equal(buf.readUInt32LE(0), 0x04034b50);
    const eocd = buf.subarray(buf.length - 22);
    assert.equal(eocd.readUInt32LE(0), 0x06054b50);
    assert.equal(eocd.readUInt16LE(10), entries.length);
    // first entry is the manifest; inflate it back
    const nameLen = buf.readUInt16LE(26);
    const csize = buf.readUInt32LE(18);
    const data = inflateRawSync(buf.subarray(30 + nameLen, 30 + nameLen + csize));
    const manifest = JSON.parse(data.toString());
    assert.equal(manifest.version, '1.2.3');
    assert.equal(manifest.incognito, 'spanning');
    assert.ok(entries.some(([n]) => n === 'banner.js'));
  }
  const png = iconPng(32);
  assert.deepEqual([...png.subarray(1, 4)], [0x50, 0x4e, 0x47]);
});
