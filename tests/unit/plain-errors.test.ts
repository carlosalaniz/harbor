import { describe, expect, it } from 'vitest';
import { ComposeError } from '../../src/docker/adapter.js';
import { HarborError } from '../../src/errors.js';
import { explain, notReady, reasonOf } from '../../src/lifecycle/plain-errors.js';
import { classify } from '../../src/lifecycle/runner.js';

// UX-6: the texts Docker and Compose really print, and the plain sentence a person gets instead.
const compose = (sub: string, text: string, timedOut = false) =>
  new ComposeError(timedOut ? `docker compose ${sub} timed out after 900s` : `docker compose ${sub} failed (exit 1): ${text}`, { command: ['compose', '--project-directory', '/x/pull/up', '--project-name', 'hb_1', '--file', '/x/compose.yaml', sub, '--quiet'], exitCode: timedOut ? null : 1, stderrTail: text, timedOut });

describe('plain sentences for common failures', () => {
  it.each([
    ['pull', 'Error response from daemon: Get "https://registry-1.docker.io/v2/": dial tcp: lookup registry-1.docker.io on 127.0.0.53:53: no such host', /could not reach the internet/],
    ['pull', 'failed to do request: Head "https://ghcr.io/v2/x/manifests/1": dial tcp 1.2.3.4:443: i/o timeout', /could not reach the internet/],
    ['pull', 'net/http: TLS handshake timeout', /could not reach the internet/],
    ['pull', 'toomanyrequests: You have reached your unauthenticated pull rate limit.', /download limit/],
    ['pull', 'failed to register layer: write /usr/lib/x.so: no space left on device', /disk is full/],
    ['pull', 'pull access denied for foo/bar, repository does not exist or may require docker login', /could not be found/],
    ['pull', 'Image ghcr.io/x/y@sha256:20 Error error from registry: denied\ndenied\nError response from daemon: error from registry: denied\ndenied', /could not be found/],
    ['pull', 'no matching manifest for linux/amd64 in the manifest list entries', /this kind of processor/],
    ['up', 'driver failed programming external connectivity on endpoint hb_x-web-1: failed to bind host port 127.0.0.1:8080/tcp: address already in use', /already uses the port/],
    ['up', 'dependency failed to start: container hb_x-db-1 is unhealthy', /does not answer properly/],
    ['up', 'container hb_x-web-1 exited (1)', /stopped right after it started/],
  ])('%s: %s', (sub, text, say) => {
    const c = classify(compose(sub, text), []);
    expect(c.message).toMatch(say);
    expect(c.message).not.toMatch(/docker|compose|daemon|tcp/i);
    expect(c.raw).toContain(text); // for the technical steps
    expect(c).toMatchObject({ code: 'OPERATION_FAILED', state: 'failed', retryable: true });
  });

  it('a step that ran out of time says which one', () => {
    expect(classify(compose('pull', '', true), [])).toMatchObject({ message: expect.stringMatching(/download took too long/), state: 'needs_action' });
    expect(classify(compose('up', '', true), [])).toMatchObject({ message: expect.stringMatching(/too long to start/), state: 'needs_action' });
  });

  it('a text it does not know stays as it is, and secrets are redacted in both', () => {
    expect(classify(compose('up', 'something new s3cret'), ['s3cret'])).toMatchObject({ message: expect.stringContaining('something new [redacted]'), raw: null });
    expect(classify(compose('pull', 'no such host s3cret'), ['s3cret']).raw).toContain('[redacted]');
  });

  it('only a download or start is about the internet or a port; a full disk is a full disk everywhere', () => {
    expect(explain(new Error('connect ECONNREFUSED: network is unreachable'))).toBeNull();
    expect(explain(new Error("ENOSPC: no space left on device, write '/x'"))?.message).toMatch(/disk is full/);
    expect(reasonOf(new HarborError('OPERATION_FAILED', 'copying failed: write: No space left on device'))).toBe('The disk is full');
    expect(reasonOf(new HarborError('OPERATION_FAILED', 'the drive went away'))).toBe('the drive went away');
  });
});

describe('a health check that never passed (SDK-18)', () => {
  const health = { path: '/health', expectedStatus: [200, 204], deadlineSeconds: 90 };
  it('names what came back and what the package expects', () => {
    expect(notReady('Memos', health, { status: 503, error: null })).toBe('Memos started, but did not answer as expected within 90 s: got 503, expected status 200 or 204 at /health');
    expect(notReady('Memos', health, { status: null, error: 'timeout' })).toContain('no answer in time, expected');
    expect(notReady('Memos', health, { status: null, error: 'connect ECONNREFUSED 127.0.0.1:1' })).toContain('no answer (connect ECONNREFUSED');
  });
});
