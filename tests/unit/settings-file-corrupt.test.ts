import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { readInternetChoice, readSettingOverrides, settingsFile, writeInternetChoice, writeSettingOverrides } from '../../src/lifecycle/instance-dir.js';

const ID = '11111111-2222-4333-8444-555555555555';
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

function stateWithCorruptSettings(): { stateDir: string; file: string } {
  const stateDir = mkdtempSync(path.join(tmpdir(), 'harbor-settings-'));
  dirs.push(stateDir);
  const file = settingsFile(stateDir, ID);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, '{"format":1,"values":{"PORT_MODE":"lan"},"internet":"offl'); // torn by a bad disk or a hand edit
  return { stateDir, file };
}

const asides = (file: string) => readdirSync(path.dirname(file)).filter((n) => n.startsWith('settings.json.corrupt-'));

describe('an unreadable settings.json is kept aside, never overwritten (audit #21 follow-up)', () => {
  it('a later write keeps the unreadable file next to the new one', () => {
    const { stateDir, file } = stateWithCorruptSettings();
    expect(readSettingOverrides(stateDir, ID)).toEqual({}); // reads still mean "every setting at its default"
    writeSettingOverrides(stateDir, ID, { THEME: 'dark' });
    const kept = asides(file);
    expect(kept).toHaveLength(1);
    expect(readFileSync(path.join(path.dirname(file), kept[0]!), 'utf8')).toContain('"internet":"offl');
    expect(readSettingOverrides(stateDir, ID)).toEqual({ THEME: 'dark' });
  });

  it('clearing every override does not delete the unreadable file either', () => {
    const { stateDir, file } = stateWithCorruptSettings();
    writeInternetChoice(stateDir, ID, null); // nothing left to store: the file would be removed
    expect(asides(file)).toHaveLength(1);
  });

  it('the internet choice in it is unknown, not "none", until the operator chooses again', () => {
    const { stateDir, file } = stateWithCorruptSettings();
    expect(readInternetChoice(stateDir, ID)).toBe('unknown');
    writeSettingOverrides(stateDir, ID, { THEME: 'dark' }); // another setting does not settle it
    expect(readInternetChoice(stateDir, ID)).toBe('unknown');
    writeSettingOverrides(stateDir, ID, {});
    expect(readInternetChoice(stateDir, ID)).toBe('unknown');
    writeInternetChoice(stateDir, ID, null); // the app's default, chosen
    expect(readInternetChoice(stateDir, ID)).toBeNull();
    writeFileSync(file, '{"format":1,"values":{},"internet":"sideways"}');
    expect(readInternetChoice(stateDir, ID)).toBe('unknown');
    rmSync(file);
    expect(readInternetChoice(stateDir, ID)).toBeNull(); // no file: nothing was ever chosen
  });

  it('a readable file is replaced in place with nothing kept aside', () => {
    const { stateDir, file } = stateWithCorruptSettings();
    writeSettingOverrides(stateDir, ID, { A: 'x' });
    writeSettingOverrides(stateDir, ID, { A: 'y' });
    expect(asides(file)).toHaveLength(1); // only the first, corrupt one
    expect(readSettingOverrides(stateDir, ID)).toEqual({ A: 'y' });
  });
});
