import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { oneTimeValues, refuseExistingFile, saveOneTimeValues } from '../../src/cli/one-time.js';
import type { OperationDto } from '../../src/contracts/api.js';
import { ONE_TIME_RESULT_KEYS } from '../../src/state/one-time.js';
import { tempDir } from './helpers.js';

const HARBOR = 'harbor words fixture';
const APP = 'app words fixture';
const op = (result: Record<string, unknown> | null): OperationDto => ({ id: 'op-1', kind: 'install', state: 'succeeded', result, events: [] }) as unknown as OperationDto;

describe('one-time values in the CLI (#44)', () => {
  it('prints both kinds of recovery words and says which is which', () => {
    const lines = oneTimeValues(op({ installationRecoveryKey: HARBOR, recoveryKey: APP }));
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(/^Your Harbor recovery key .*: harbor words fixture$/);
    expect(lines[1]).toMatch(/of this app only .*: app words fixture$/);
  });

  it('knows every value the engine shows only once', () => {
    for (const k of ONE_TIME_RESULT_KEYS) expect(oneTimeValues(op({ [k]: `value of ${k}` })).join(), k).toContain(`value of ${k}`);
  });

  it('puts them in a 0600 file and takes them out of the JSON', () => {
    const file = path.join(tempDir('harbor-one-time-'), 'values.txt');
    const { saved, shown } = saveOneTimeValues(op({ name: 'memos', installationRecoveryKey: HARBOR, recoveryKey: APP, credentials: { username: 'admin', password: 'pw-FIXTURE' }, shownOnce: [{ id: 'x', label: 'Token', value: 'tok-FIXTURE' }] }), file, 'install of memos');
    expect(saved).toBe(true);
    expect(shown.result).toEqual({ name: 'memos', oneTimeValuesFile: file });
    const text = readFileSync(file, 'utf8');
    for (const v of [HARBOR, APP, 'pw-FIXTURE', 'tok-FIXTURE']) expect(text).toContain(v);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(() => refuseExistingFile(file)).toThrow(/already exists/);
  });

  it('names no file when there was nothing to save', () => {
    const file = path.join(tempDir('harbor-one-time-'), 'values.txt');
    const { saved, shown } = saveOneTimeValues(op({ name: 'memos' }), file, 'install of memos');
    expect(saved).toBe(false);
    expect(shown.result).toEqual({ name: 'memos' });
    expect(existsSync(file)).toBe(false);
  });
});
