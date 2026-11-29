import { describe, expect, it } from 'vitest';
import { FakeTailscale, TailscaleCli, tailnetStateOf, type TailscaleRunner } from '../../src/exposure/tailscale.js';

// Issue #15 (a): Tailscale's raw BackendState is read once, in the adapter, into Harbor's own state; callers branch on
// `ready` (logged in with a MagicDNS name), never on the vendor word.

const statusJson = (over: Record<string, unknown> = {}, self: Record<string, unknown> = {}) =>
  JSON.stringify({
    BackendState: 'Running',
    Self: { DNSName: 'harbor-test.tail1234.ts.net.', Online: true, TailscaleIPs: ['100.64.0.10'], KeyExpiry: '2027-03-01T00:00:00Z', ...self },
    CurrentTailnet: { Name: 'example.ts.net', MagicDNSEnabled: true },
    CertDomains: ['harbor-test.tail1234.ts.net'],
    ...over,
  });

// a fake transport: the real TailscaleCli parsing runs on what it answers
function cliAnswering(answer: Awaited<ReturnType<TailscaleRunner>> | Error): { cli: TailscaleCli; calls: string[][] } {
  const calls: string[][] = [];
  const runner: TailscaleRunner = async (_bin, args) => {
    calls.push(args);
    if (answer instanceof Error) throw answer;
    return answer;
  };
  return { cli: new TailscaleCli('/usr/bin/tailscale', runner), calls };
}

describe('tailnet state mapping', () => {
  it('maps every BackendState Tailscale documents, and anything else to unknown', () => {
    expect(tailnetStateOf('Running')).toBe('running');
    expect(tailnetStateOf('NeedsLogin')).toBe('needs_login');
    expect(tailnetStateOf('NeedsMachineAuth')).toBe('needs_machine_auth');
    expect(tailnetStateOf('Stopped')).toBe('stopped');
    expect(tailnetStateOf('Starting')).toBe('starting');
    expect(tailnetStateOf('NoState')).toBe('no_state');
    // a word a future Tailscale adds, a different case, junk: never ready
    for (const v of ['InUseOtherUser', 'running', '', null, undefined, 42, 'toString', '__proto__']) expect(tailnetStateOf(v)).toBe('unknown');
  });

  it('reads `tailscale status --json` through the injected transport: running with a name is ready', async () => {
    const { cli, calls } = cliAnswering({ code: 0, stdout: statusJson(), stderr: '' });
    const st = await cli.status();
    expect(calls).toEqual([['status', '--json']]);
    expect(st).toMatchObject({ backendState: 'Running', state: 'running', ready: true, dnsName: 'harbor-test.tail1234.ts.net', httpsEnabled: true, online: true, tailnet: 'example.ts.net', magicDnsEnabled: true, tailscaleIps: ['100.64.0.10'], keyExpiry: '2027-03-01T00:00:00Z' });
  });

  it('is not ready when logged out, without a MagicDNS name, or in a state it does not know', async () => {
    const needsLogin = await cliAnswering({ code: 0, stdout: statusJson({ BackendState: 'NeedsLogin' }, { DNSName: '' }), stderr: '' }).cli.status();
    expect(needsLogin).toMatchObject({ backendState: 'NeedsLogin', state: 'needs_login', ready: false, dnsName: null });
    const noName = await cliAnswering({ code: 0, stdout: statusJson({}, { DNSName: undefined }), stderr: '' }).cli.status();
    expect(noName).toMatchObject({ state: 'running', ready: false, dnsName: null });
    const future = await cliAnswering({ code: 0, stdout: statusJson({ BackendState: 'SomethingNew' }), stderr: '' }).cli.status();
    expect(future).toMatchObject({ backendState: 'SomethingNew', state: 'unknown', ready: false });
    const missing = await cliAnswering({ code: 0, stdout: statusJson({ BackendState: undefined }), stderr: '' }).cli.status();
    expect(missing).toMatchObject({ backendState: 'unknown', state: 'unknown', ready: false });
  });

  it('HTTPS certificates stay a separate fact: ready without them, httpsEnabled false', async () => {
    const st = await cliAnswering({ code: 0, stdout: statusJson({ CertDomains: null }), stderr: '' }).cli.status();
    expect(st).toMatchObject({ ready: true, httpsEnabled: false });
  });

  it('no status at all when the CLI cannot run or does not answer JSON', async () => {
    expect(await cliAnswering(new Error('spawn ENOENT')).cli.status()).toBeNull();
    expect(await cliAnswering({ code: 1, stdout: '', stderr: 'failed to connect to local tailscaled' }).cli.status()).toBeNull();
    expect(await cliAnswering({ code: 0, stdout: 'not json', stderr: '' }).cli.status()).toBeNull();
  });

  it('the fake derives the same state from what tests set, so a test that logs it out reads not ready', async () => {
    const ts = new FakeTailscale();
    expect(await ts.status()).toMatchObject({ state: 'running', ready: true });
    ts.statusValue = { ...ts.statusValue!, backendState: 'NeedsLogin', dnsName: null };
    expect(await ts.status()).toMatchObject({ state: 'needs_login', ready: false });
    ts.statusValue = { ...ts.statusValue, backendState: 'Running', dnsName: 'harbor-test.tail1234.ts.net' };
    await ts.logout();
    expect(await ts.status()).toMatchObject({ state: 'needs_login', ready: false });
  });
});
