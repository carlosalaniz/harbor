import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { RealFetcher, ResponseTooLarge } from '../../src/appearance/fetcher.js';
import { ApiClient } from '../../src/cli/client.js';
import { HarborError } from '../../src/errors.js';
import { openBundle } from '../../src/packages/catalog-bundle.js';
import { isNeedsHarbor, needsHarborError } from '../../src/packages/min-harbor.js';
import { writeZip } from '../../src/packages/zip.js';
import { proposeName } from '../../src/planner/identity.js';
import { checkHostDirectory } from '../../src/storage/host-path.js';
import { buildBundle } from './bundle-helpers.js';

// Issue #18: Harbor branches on a typed reason, never on the words of its own messages (which may be reworded).

describe('HarborError reason', () => {
  it('is optional, carried, and sent in the API error body only when set', () => {
    const plain = new HarborError('INVALID_STATE', 'x');
    expect(plain.reason).toBeUndefined();
    expect(plain.toBody().error).not.toHaveProperty('reason');
    const locked = new HarborError('INVALID_STATE', 'immich is locked', { reason: 'home-locked' });
    expect(locked.reason).toBe('home-locked');
    expect(locked.toBody()).toEqual({ error: { code: 'INVALID_STATE', message: 'immich is locked', nextAction: locked.nextAction, reason: 'home-locked' } });
  });

  it('needs-harbor: recognised by its reason, whatever the message says', () => {
    const e = needsHarborError('9.9.9', 'Update Harbor.');
    expect(e).toMatchObject({ code: 'INVALID_STATE', reason: 'needs-harbor' });
    expect(isNeedsHarbor(e)).toBe(true);
    expect(isNeedsHarbor(new HarborError('INVALID_STATE', 'this app wants a newer Harbor (9.9.9)', { reason: 'needs-harbor' }))).toBe(true);
    // the old words without the reason are not the contract any more
    expect(isNeedsHarbor(new HarborError('INVALID_STATE', 'needs Harbor 9.9.9 or newer'))).toBe(false);
    expect(isNeedsHarbor(new HarborError('INVALID_REQUEST', 'x', { reason: 'needs-harbor' }))).toBe(false);
  });

  it('folder-missing: a host folder that does not exist says so with a reason', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'harbor-reason-'));
    try {
      let caught: unknown;
      try {
        checkHostDirectory(path.join(dir, 'nope'));
      } catch (e) {
        caught = e;
      }
      expect(caught).toMatchObject({ code: 'INVALID_REQUEST', reason: 'folder-missing' });
      expect(checkHostDirectory(dir).path).toBe(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a name that is already used is flagged `taken`; a malformed one is not', () => {
    expect(proposeName('excalidraw', new Set(['mine']), 'mine')).toMatchObject({ taken: true });
    expect(proposeName('excalidraw', new Set(['x']), 'Bad_Name')).not.toHaveProperty('taken');
    expect(proposeName('excalidraw', new Set())).toEqual({ name: 'excalidraw' });
  });

  it('checksum-mismatch: a catalog archive that does not match its catalog.json', () => {
    const b = buildBundle({ 'index.json': JSON.stringify({ schemaVersion: 1, packages: {} }) }, { serial: 5 });
    let caught: unknown;
    try {
      openBundle({ ...b, zip: writeZip({ 'index.json': '{}', 'extra.txt': 'x' }) });
    } catch (e) {
      caught = e;
    }
    expect(caught).toMatchObject({ code: 'INVALID_PACKAGE', reason: 'checksum-mismatch' });
  });

  it('the fetcher throws ResponseTooLarge for an answer over its limit (declared or streamed)', async () => {
    const resolve = async () => ['93.184.216.34'];
    const declared = new RealFetcher({ resolve, fetchImpl: (async () => new Response('x'.repeat(10), { status: 200, headers: { 'content-length': '10' } })) as typeof fetch });
    await expect(declared.fetch('https://example.com/a', { maxBytes: 5 })).rejects.toBeInstanceOf(ResponseTooLarge);
    const streamed = new RealFetcher({ resolve, fetchImpl: (async () => new Response('x'.repeat(10), { status: 200 })) as typeof fetch });
    await expect(streamed.fetch('https://example.com/a', { maxBytes: 5 })).rejects.toBeInstanceOf(ResponseTooLarge);
  });
});

describe('the CLI reads the reason off an API error', () => {
  let server: Server;
  let base = '';
  let body: unknown = null;
  beforeAll(async () => {
    server = createServer((_req, res) => {
      res.writeHead(409, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  it('keeps the reason a daemon sends, and leaves it unset for a daemon that sends none', async () => {
    const api = new ApiClient(base, null);
    body = { error: { code: 'INVALID_STATE', message: 'whatever words', nextAction: 'Unlock it.', reason: 'home-locked' } };
    await expect(api.get('/v1/x')).rejects.toMatchObject({ code: 'INVALID_STATE', reason: 'home-locked', message: 'whatever words' });
    body = { error: { code: 'INVALID_STATE', message: 'immich is locked', nextAction: 'Unlock it.' } };
    const old = await api.get('/v1/x').catch((e: unknown) => e);
    expect(old).toBeInstanceOf(HarborError);
    expect((old as HarborError).reason).toBeUndefined();
    // a reason this CLI does not know is dropped, not trusted
    body = { error: { code: 'INVALID_STATE', message: 'x', nextAction: 'y', reason: 'from-the-future' } };
    expect(((await api.get('/v1/x').catch((e: unknown) => e)) as HarborError).reason).toBeUndefined();
  });
});
