import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkSubmittedSecrets } from '../../src/planner/secrets.js';

// SDK-19 (issue #70): the reader of an error may have sent it over HTTP. A hint that names a CLI option for a value
// also names the API field. Options of commands that only run on the machine (bootstrap, enroll) or never
// ask Harbor (packages try) have no field.
const FLAGS = /--(accept-permissions|generate|host|internet|link|location|password-stdin|secret|set|storage|token-stdin|unencrypted|yes)\b/;
const MACHINE_ONLY = /harbor bootstrap|harbor recovery/;
const API_FIELD = /API\b|`\w+`|Pass storage\./;
const SRC = path.resolve(import.meta.dirname, '../../src');
const files = (readdirSync(SRC, { recursive: true }) as string[]).filter((f) => f.endsWith('.ts') && !/^(cli|bootstrap|contracts|try)\//.test(f) && f !== 'maintenance.ts');

describe('API errors speak to both readers', () => {
  it('a hint that names a CLI option also names the API field', () => {
    const hints = files.flatMap((f) => readFileSync(path.join(SRC, f), 'utf8').split('\n').flatMap((line, i) => (/nextAction|case '[A-Z_]+': return|const how = /.test(line) && FLAGS.test(line) && !MACHINE_ONLY.test(line) ? [{ at: `src/${f}:${i + 1}`, line }] : [])));
    expect(hints.length).toBeGreaterThan(10); // the scan still finds them
    expect(hints.filter(({ line }) => !API_FIELD.test(line)).map(({ at, line }) => `${at} ${line.trim().slice(0, 200)}`)).toEqual([]);
  });

  it('a missing value names the field that carries it', () => {
    const planned = [{ id: 'api-token', prompt: 'Access token', ask: 'required' }] as unknown as Parameters<typeof checkSubmittedSecrets>[0];
    expect(() => checkSubmittedSecrets(planned, {})).toThrowError(expect.objectContaining({ nextAction: expect.stringMatching(/--secret api-token=.*secrets\["api-token"\] in POST \/v1\/operations/) }));
  });
});
