import { linkSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { HarborError } from '../../src/errors.js';
import {
  APP_HOME_FORMAT,
  changeAppHomePassphrase,
  createAppHome,
  describeAppHome,
  openPayload,
  opensAppHome,
  opensWithInstallationCard,
  parseRecoveryWords,
  rotateAppHomeRecoveryKey,
  scanAppHomes,
  sealPayload,
  unlockAppHome,
  stampInstallationRecovery,
  unwrapMasterKeyForMachine,
  verifyPassphrase,
  wrapMasterKeyForMachine,
  zeroKey,
} from '../../src/storage/app-home.js';
import { tempDir } from './helpers.js';

const INSTANCE = '11111111-1111-4111-8111-111111111111';

async function makeHome(passphrase = 'correct horse passphrase') {
  const parent = tempDir('harbor-apphome-');
  const { descriptor, masterKey, recoveryKey } = await createAppHome({
    parentDir: parent,
    name: 'immich',
    instanceId: INSTANCE,
    packageId: 'immich',
    packageRevision: '3',
    displayName: 'Immich',
    passphrase,
    harborVersion: '0.13.0',
  });
  // makeHome always elects a passphrase, so the per-app card always exists.
  return { parent, descriptor, masterKey, recoveryKey: recoveryKey! };
}

describe('app homes', () => {
  it('creates a home with a plaintext manifest and an encrypted vault dir', async () => {
    const { descriptor, masterKey, recoveryKey } = await makeHome();
    try {
      expect(descriptor.manifest.format).toBe(APP_HOME_FORMAT);
      expect(descriptor.manifest.instanceId).toBe(INSTANCE);
      expect(descriptor.manifest.packageId).toBe('immich');
      expect(descriptor.manifest.vault).toBe('vault');
      expect(descriptor.manifest.encryption.algorithm).toBe('aes-256-gcm');
      expect(descriptor.manifest.encryption.recovery).toBeDefined();
      expect(recoveryKey.split(' ')).toHaveLength(12);
      // The manifest is plaintext: name, package and revision read while locked.
      const raw = JSON.parse(readFileSync(path.join(descriptor.home, 'manifest.json'), 'utf8'));
      expect(raw.displayName).toBe('Immich');
      expect(raw.packageRevision).toBe('3');
      expect(JSON.stringify(raw)).not.toContain(masterKey.toString('hex'));
      // …but the recovery key itself is never in the manifest (only its envelope).
      expect(JSON.stringify(raw)).not.toContain(recoveryKey);
    } finally {
      zeroKey(masterKey);
    }
  });

  it('describes only a real folder with a plain manifest.json of a sane size', async () => {
    const { parent, descriptor, masterKey } = await makeHome();
    const file = path.join(descriptor.home, 'manifest.json');
    const text = readFileSync(file, 'utf8');
    const moved = path.join(tempDir('harbor-apphome-'), 'other.json');
    renameSync(file, moved);
    symlinkSync(moved, file);
    expect(() => describeAppHome(descriptor.home)).toThrowError(/not a plain file/);
    await expect(stampInstallationRecovery(descriptor.home, masterKey, 'a b c')).rejects.toThrowError(/not a plain file/);
    expect(readFileSync(moved, 'utf8')).toBe(text);
    rmSync(file);
    writeFileSync(file, text + ' '.repeat(70_000));
    expect(() => describeAppHome(descriptor.home)).toThrowError(/exceeds/);
    rmSync(file);
    mkdirSync(file);
    expect(() => describeAppHome(descriptor.home)).toThrowError(/not a plain file/);
    rmSync(file, { recursive: true });
    writeFileSync(file, text);
    // the vault, and the home itself, are real folders too
    const vault = path.join(descriptor.home, 'vault');
    const vaultMoved = path.join(tempDir('harbor-apphome-'), 'vault');
    renameSync(vault, vaultMoved);
    symlinkSync(vaultMoved, vault);
    expect(() => describeAppHome(descriptor.home)).toThrowError(/missing its encrypted folder/);
    unlinkSync(vault);
    renameSync(vaultMoved, vault);
    symlinkSync(descriptor.home, path.join(parent, 'alias'));
    expect(() => describeAppHome(path.join(parent, 'alias'))).toThrowError(/symbolic link/);
    expect(scanAppHomes(parent).map((e) => e.name)).toEqual(['immich']);
    zeroKey(masterKey);
  });

  it('describe works while locked; unlock needs the right passphrase', async () => {
    const { descriptor, masterKey } = await makeHome();
    zeroKey(masterKey);
    const described = describeAppHome(descriptor.home);
    expect(described.manifest.displayName).toBe('Immich');
    const key = await unlockAppHome(descriptor.home, 'correct horse passphrase');
    try {
      expect(key.length).toBe(32);
    } finally {
      zeroKey(key);
    }
    await expect(unlockAppHome(descriptor.home, 'wrong passphrase here')).rejects.toThrowError(/wrong passphrase/);
    expect(await verifyPassphrase(descriptor.home, 'correct horse passphrase')).toBe(true);
    expect(await verifyPassphrase(descriptor.home, 'wrong passphrase here')).toBe(false);
  });

  it('changing the passphrase re-wraps the same master key (recovery key keeps working)', async () => {
    const { descriptor, masterKey, recoveryKey } = await makeHome();
    const before = Buffer.from(masterKey);
    zeroKey(masterKey);
    expect(recoveryKey.split(' ')).toHaveLength(12);
    // The recovery key unwraps from day one…
    const viaRecovery = await unlockAppHome(descriptor.home, recoveryKey);
    try {
      expect(viaRecovery.equals(before)).toBe(true);
    } finally {
      zeroKey(viaRecovery);
    }
    await changeAppHomePassphrase(descriptor.home, 'correct horse passphrase', 'a brand new passphrase');
    expect(await verifyPassphrase(descriptor.home, 'correct horse passphrase')).toBe(false);
    expect(await verifyPassphrase(descriptor.home, 'a brand new passphrase')).toBe(true);
    // …and still unwraps after the passphrase changes (immutable envelope).
    expect(await verifyPassphrase(descriptor.home, recoveryKey)).toBe(true);
    const after = await unlockAppHome(descriptor.home, 'a brand new passphrase');
    try {
      expect(after.equals(before)).toBe(true);
    } finally {
      zeroKey(after);
    }
    const afterRecovery = await unlockAppHome(descriptor.home, recoveryKey);
    try {
      expect(afterRecovery.equals(before)).toBe(true);
    } finally {
      zeroKey(afterRecovery);
    }
  });

  it('rotation needs the old key and retires it; the passphrase survives', async () => {
    const { descriptor, masterKey, recoveryKey } = await makeHome();
    zeroKey(masterKey);
    // Two homes never share a key.
    const other = await makeHome();
    zeroKey(other.masterKey);
    expect(other.recoveryKey).not.toBe(recoveryKey);
    const next = await rotateAppHomeRecoveryKey(descriptor.home, recoveryKey);
    expect(next.split(' ')).toHaveLength(12);
    expect(next).not.toBe(recoveryKey);
    expect(await verifyPassphrase(descriptor.home, next)).toBe(true);
    expect(await verifyPassphrase(descriptor.home, recoveryKey)).toBe(false);
    // The passphrase still unwraps after rotation.
    expect(await verifyPassphrase(descriptor.home, 'correct horse passphrase')).toBe(true);
  });

  it('format 1 homes read fine and gain recovery on first password change', async () => {
    const { descriptor, masterKey } = await makeHome();
    zeroKey(masterKey);
    // Downgrade the manifest to format 1 (no recovery envelope): old homes
    // written by Harbor ≤0.16 keep working.
    const manifestPath = path.join(descriptor.home, 'manifest.json');
    const doc = JSON.parse(readFileSync(manifestPath, 'utf8'));
    doc.format = 1;
    delete doc.encryption.recovery;
    writeFileSync(manifestPath, JSON.stringify(doc));
    const described = describeAppHome(descriptor.home);
    expect(described.manifest.format).toBe(1);
    expect(await verifyPassphrase(descriptor.home, 'correct horse passphrase')).toBe(true);
    const { recoveryKey } = await changeAppHomePassphrase(descriptor.home, 'correct horse passphrase', 'a brand new passphrase');
    expect(recoveryKey?.split(' ')).toHaveLength(12);
    expect(await verifyPassphrase(descriptor.home, recoveryKey!)).toBe(true);
    expect(describeAppHome(descriptor.home).manifest.format).toBe(APP_HOME_FORMAT);
  });

  it('seals and opens payload bytes; tampering fails authentication', async () => {
    const { masterKey } = await makeHome();
    try {
      const sealed = sealPayload(masterKey, Buffer.from('hello vault'));
      const opened = openPayload(masterKey, sealed);
      expect(opened.toString('utf8')).toBe('hello vault');
      const tampered = Buffer.from(sealed);
      tampered[tampered.length - 1]! ^= 0xff;
      expect(() => openPayload(masterKey, tampered)).toThrowError(/failed authentication/);
      const other = Buffer.alloc(32, 7);
      expect(() => openPayload(other, sealed)).toThrowError(/failed authentication/);
    } finally {
      zeroKey(masterKey);
    }
  });

  it('machine wrapping round-trips; a foreign machine key fails', async () => {
    const { masterKey } = await makeHome();
    const machineKey = Buffer.alloc(32, 1);
    const foreignKey = Buffer.alloc(32, 2);
    try {
      const wrapped = wrapMasterKeyForMachine(masterKey, machineKey);
      const unwrapped = unwrapMasterKeyForMachine(wrapped, machineKey);
      try {
        expect(unwrapped.equals(masterKey)).toBe(true);
      } finally {
        zeroKey(unwrapped);
      }
      expect(() => unwrapMasterKeyForMachine(wrapped, foreignKey)).toThrowError(/failed authentication/);
    } finally {
      zeroKey(masterKey);
    }
  });

  it('refuses weak passphrases, duplicate names and non-homes', async () => {
    const parent = tempDir('harbor-apphome-');
    await expect(
      createAppHome({ parentDir: parent, name: 'x', instanceId: INSTANCE, packageId: 'immich', packageRevision: '1', displayName: 'X', passphrase: 'short', harborVersion: '0.13.0' }),
    ).rejects.toThrowError(/at least 8 characters/);
    await makeHomeIn(parent);
    await expect(
      createAppHome({ parentDir: parent, name: 'immich', instanceId: INSTANCE, packageId: 'immich', packageRevision: '1', displayName: 'X', passphrase: 'another good passphrase', harborVersion: '0.13.0' }),
    ).rejects.toThrowError(/already exists/);
    expect(() => describeAppHome(path.join(parent, 'missing'))).toThrowError(/does not exist/);
    mkdirSync(path.join(parent, 'plain'));
    expect(() => describeAppHome(path.join(parent, 'plain'))).toThrowError(/no Harbor manifest/);
  });

  it('a missing vault or a newer format refuses with a next action', async () => {
    const { descriptor, masterKey } = await makeHome();
    zeroKey(masterKey);
    rmSync(path.join(descriptor.home, 'vault'), { recursive: true });
    expect(() => describeAppHome(descriptor.home)).toThrowError(/missing its encrypted folder/);
    const { parent, descriptor: d2, masterKey: k2 } = await makeHome2();
    zeroKey(k2);
    const manifestPath = path.join(d2.home, 'manifest.json');
    const doc = JSON.parse(readFileSync(manifestPath, 'utf8'));
    doc.format = APP_HOME_FORMAT + 1;
    writeFileSync(manifestPath, JSON.stringify(doc));
    expect(() => describeAppHome(d2.home)).toThrowError(/not supported/);
    expect(parent).toBeTypeOf('string');
  });

  it('scan finds homes, skips plain folders, reports corrupt manifests', async () => {
    const parent = tempDir('harbor-apphome-');
    await makeHomeIn(parent);
    mkdirSync(path.join(parent, 'not-an-app'));
    mkdirSync(path.join(parent, 'broken'));
    writeFileSync(path.join(parent, 'broken', 'manifest.json'), 'not json');
    const found = scanAppHomes(parent);
    expect(found.map((e) => e.name)).toEqual(['broken', 'immich', 'not-an-app'].filter((n) => n !== 'not-an-app'));
    const good = found.find((e) => e.name === 'immich')!;
    expect(good.descriptor?.manifest.packageId).toBe('immich');
    expect(good.error).toBeUndefined();
    const bad = found.find((e) => e.name === 'broken')!;
    expect(bad.descriptor).toBeUndefined();
    expect(bad.error).toMatch(/not valid JSON/);
  });
});

async function makeHomeIn(parent: string) {
  const { masterKey } = await createAppHome({
    parentDir: parent,
    name: 'immich',
    instanceId: INSTANCE,
    packageId: 'immich',
    packageRevision: '3',
    displayName: 'Immich',
    passphrase: 'correct horse passphrase',
    harborVersion: '0.13.0',
  });
  zeroKey(masterKey);
}

async function makeHome2() {
  const parent = tempDir('harbor-apphome-');
  const { descriptor, masterKey } = await createAppHome({
    parentDir: parent,
    name: 'memos',
    instanceId: '22222222-2222-4222-8222-222222222222',
    packageId: 'memos',
    packageRevision: '1',
    displayName: 'Memos',
    passphrase: 'correct horse passphrase',
    harborVersion: '0.13.0',
  });
  return { parent, descriptor, masterKey };
}

describe('app home error mapping', () => {
  it('wrong-passphrase errors carry INVALID_REQUEST', async () => {
    const { descriptor, masterKey } = await makeHome();
    zeroKey(masterKey);
    try {
      await unlockAppHome(descriptor.home, 'wrong passphrase here');
      expect.unreachable();
    } catch (e) {
      expect(HarborError.is(e, 'INVALID_REQUEST')).toBe(true);
    }
  });
});

describe('cross-machine portability (non-negotiable)', () => {
  it('a foreign machine unlocks with just the passphrase: machine key never leaves home', async () => {
    // Machine A installs the app: master key + machine-A wrapping in state.
    const { descriptor, masterKey } = await makeHome();
    const machineKeyA = Buffer.alloc(32, 0xa1);
    const wrappedForA = wrapMasterKeyForMachine(masterKey, machineKeyA);
    const sealed = sealPayload(masterKey, Buffer.from('precious app data'));
    zeroKey(masterKey);

    // The drive moves to machine B: different machine key, no shared state.
    // Only the folder travels (manifest.json + vault/).
    const machineKeyB = Buffer.alloc(32, 0xb2);
    // Machine B's key cannot open machine A's wrapping…
    expect(() => unwrapMasterKeyForMachine(wrappedForA, machineKeyB)).toThrowError(/failed authentication/);
    // …but the passphrase alone recovers the SAME master key, and the vault opens.
    const recovered = await unlockAppHome(descriptor.home, 'correct horse passphrase');
    try {
      expect(openPayload(recovered, sealed).toString('utf8')).toBe('precious app data');
      // Machine B now wraps for itself so future launches are silent.
      const wrappedForB = wrapMasterKeyForMachine(recovered, machineKeyB);
      const liveB = unwrapMasterKeyForMachine(wrappedForB, machineKeyB);
      try {
        expect(openPayload(liveB, sealed).toString('utf8')).toBe('precious app data');
      } finally {
        zeroKey(liveB);
      }
    } finally {
      zeroKey(recovered);
    }
  });

  it('passphrase envelope is self-contained: no machine state needed to parse it', async () => {
    const { descriptor, masterKey } = await makeHome();
    zeroKey(masterKey);
    // A stranger's machine reads only the folder: manifest parses, vault exists.
    const foreign = describeAppHome(descriptor.home);
    expect(foreign.manifest.encryption.passphrase.salt).toMatch(/^[a-f0-9]+$/);
    expect(foreign.manifest.encryption.passphrase.wrappedKey).toMatch(/^[a-f0-9]+$/);
    // Wrong passphrase fails closed; right passphrase opens — nothing else involved.
    await expect(unlockAppHome(descriptor.home, 'wrong passphrase here')).rejects.toThrowError(/wrong passphrase/);
    const key = await unlockAppHome(descriptor.home, 'correct horse passphrase');
    zeroKey(key);
  });
});

// The Harbor recovery key (decision 105): one card per installation, added as
// a third envelope on every home this Harbor creates. Per-app words exist only
// where the operator elected their own passphrase.
describe('Harbor recovery key (installation-wide envelope)', () => {
  const HARBOR_CARD = 'abandon ability able about above absent absorb abstract absurd abuse access accident';
  const OTHER_CARD = 'zebra zone zoo zero youth yellow year wrong write worth world work';

  async function make(parent: string, opts: { passphrase?: string; card?: string } = {}) {
    return createAppHome({
      parentDir: parent,
      name: 'app',
      instanceId: INSTANCE,
      packageId: 'immich',
      packageRevision: '3',
      displayName: 'Immich',
      ...(opts.passphrase === undefined ? {} : { passphrase: opts.passphrase }),
      ...(opts.card === undefined ? {} : { installationRecoveryKey: opts.card }),
      harborVersion: '0.17.0',
    });
  }

  it('a default-key home gets the Harbor card and NO per-app words', async () => {
    const { descriptor, masterKey, recoveryKey } = await make(tempDir('harbor-inst-'), { card: HARBOR_CARD });
    try {
      expect(recoveryKey).toBeNull();
      expect(descriptor.manifest.encryption.recovery).toBeUndefined();
      expect(descriptor.manifest.encryption.installation).toBeDefined();
      const viaCard = await unlockAppHome(descriptor.home, HARBOR_CARD);
      try {
        expect(viaCard.equals(masterKey)).toBe(true);
      } finally {
        zeroKey(viaCard);
      }
      // The card itself never lands in the manifest, only its envelope.
      expect(readFileSync(path.join(descriptor.home, 'manifest.json'), 'utf8')).not.toContain(HARBOR_CARD);
    } finally {
      zeroKey(masterKey);
    }
  });

  it('a custom-passphrase home carries all three ways in, and each opens it alone', async () => {
    const { descriptor, masterKey, recoveryKey } = await make(tempDir('harbor-inst-'), { passphrase: 'correct horse passphrase', card: HARBOR_CARD });
    const expected = Buffer.from(masterKey);
    zeroKey(masterKey);
    expect(recoveryKey).not.toBeNull();
    expect(descriptor.manifest.encryption.recovery).toBeDefined();
    expect(descriptor.manifest.encryption.installation).toBeDefined();
    for (const secret of ['correct horse passphrase', recoveryKey!, HARBOR_CARD]) {
      const key = await unlockAppHome(descriptor.home, secret);
      try {
        expect(key.equals(expected)).toBe(true);
      } finally {
        zeroKey(key);
      }
    }
    // Another Harbor's card does not open it, and the error names the passphrase.
    await expect(unlockAppHome(descriptor.home, OTHER_CARD)).rejects.toThrowError(/wrong passphrase/);
  });

  it('adopt re-stamps the envelope: the new Harbor card opens it, the old one stops', async () => {
    const { descriptor, masterKey } = await make(tempDir('harbor-inst-'), { passphrase: 'correct horse passphrase', card: HARBOR_CARD });
    const expected = Buffer.from(masterKey);
    try {
      await stampInstallationRecovery(descriptor.home, masterKey, OTHER_CARD);
    } finally {
      zeroKey(masterKey);
    }
    const viaNew = await unlockAppHome(descriptor.home, OTHER_CARD);
    try {
      expect(viaNew.equals(expected)).toBe(true);
    } finally {
      zeroKey(viaNew);
    }
    await expect(unlockAppHome(descriptor.home, HARBOR_CARD)).rejects.toThrowError(/wrong passphrase/);
    // The app's own passphrase is untouched by the re-stamp.
    expect(await verifyPassphrase(descriptor.home, 'correct horse passphrase')).toBe(true);
  });

  it('a home written without a card reads fine (older Harbor, and older Harbors read ours)', async () => {
    const { descriptor, masterKey } = await make(tempDir('harbor-inst-'), { passphrase: 'correct horse passphrase' });
    zeroKey(masterKey);
    expect(descriptor.manifest.encryption.installation).toBeUndefined();
    expect(await verifyPassphrase(descriptor.home, 'correct horse passphrase')).toBe(true);
  });
});


// Decision 143: a new way in for the same key; data untouched.
describe('rewrapAppHome', () => {
  it('own passphrase gains own words once; Harbor key drops them; the master key never changes', async () => {
    const { mkdtempSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { rewrapAppHome, unlockAppHome } = await import('../../src/storage/app-home.js');
    const parent = mkdtempSync(path.join(tmpdir(), 'harbor-rewrap-'));
    const made = await createAppHome({ parentDir: parent, name: 'app', instanceId: '11111111-2222-4333-8444-555555555555', packageId: 'demo', packageRevision: '1', displayName: 'Demo', harborVersion: 'test' });
    const key = Buffer.from(made.masterKey);
    const first = await rewrapAppHome(made.descriptor.home, key, 'my own passphrase');
    expect(first.recoveryKey?.split(' ')).toHaveLength(12);
    expect((await unlockAppHome(made.descriptor.home, 'my own passphrase')).equals(key)).toBe(true);
    expect((await unlockAppHome(made.descriptor.home, first.recoveryKey!)).equals(key)).toBe(true);
    expect((await rewrapAppHome(made.descriptor.home, key, 'second passphrase')).recoveryKey).toBeNull();
    await expect(unlockAppHome(made.descriptor.home, 'my own passphrase')).rejects.toThrow();
    await rewrapAppHome(made.descriptor.home, key, null);
    await expect(unlockAppHome(made.descriptor.home, 'second passphrase')).rejects.toThrow();
    await expect(unlockAppHome(made.descriptor.home, first.recoveryKey!)).rejects.toThrow();
    expect(describeAppHome(made.descriptor.home).manifest.encryption.recovery).toBeUndefined();
  }, 30_000);
});

// Decision 233: read-only checks.
describe('checking a recovery key or a passphrase', () => {
  const CARD = 'abandon ability able about above absent absorb abstract absurd abuse access accident';
  it('tidies spacing and case, and points at words not on the list', () => {
    expect(parseRecoveryWords(`  ${CARD.toUpperCase().replace(/ /g, '\n\t ')} `)).toEqual({ words: CARD, count: 12, unknown: [] });
    expect(parseRecoveryWords('abandon abilty able')).toEqual({ words: 'abandon abilty able', count: 3, unknown: [2] });
    expect(parseRecoveryWords('   ').count).toBe(0);
  });
  it('the card opens the installation envelope; the passphrase, the own words and the card open the home', async () => {
    const parent = tempDir('harbor-check-');
    const { descriptor, masterKey, recoveryKey } = await createAppHome({ parentDir: parent, name: 'app', instanceId: INSTANCE, packageId: 'immich', packageRevision: '1', displayName: 'Immich', passphrase: 'a good long passphrase', installationRecoveryKey: CARD, harborVersion: 'test' });
    zeroKey(masterKey);
    const before = readFileSync(path.join(descriptor.home, 'manifest.json'), 'utf8');
    expect(await opensWithInstallationCard(descriptor.home, CARD)).toBe(true);
    expect(await opensWithInstallationCard(descriptor.home, recoveryKey!)).toBe(false);
    expect(await opensAppHome(descriptor.home, 'a good long passphrase')).toBe(true);
    expect(await opensAppHome(descriptor.home, recoveryKey!.toUpperCase().replace(/ /g, '  '))).toBe(true);
    expect(await opensAppHome(descriptor.home, CARD)).toBe(true);
    expect(await opensAppHome(descriptor.home, 'not it at all')).toBe(false);
    expect(readFileSync(path.join(descriptor.home, 'manifest.json'), 'utf8')).toBe(before);
    rmSync(path.join(descriptor.home, 'manifest.json'));
    await expect(opensWithInstallationCard(descriptor.home, CARD)).rejects.toBeInstanceOf(HarborError);
  });
});

describe('the key file is replaced, never rewritten in place (S6)', () => {
  it('a passphrase change writes a new file and renames it: the old bytes stay whole until then', async () => {
    const { descriptor } = await makeHome();
    const file = path.join(descriptor.home, 'manifest.json');
    // a second name for the old file: whatever happens to manifest.json, these bytes must not change
    const kept = path.join(path.dirname(descriptor.home), 'old-bytes');
    linkSync(file, kept);
    const before = readFileSync(file, 'utf8');
    await changeAppHomePassphrase(descriptor.home, 'correct horse passphrase', 'a new passphrase');
    expect(readFileSync(kept, 'utf8')).toBe(before);
    expect(statSync(file).ino).not.toBe(statSync(kept).ino);
    expect(readdirSync(descriptor.home).sort()).toEqual(['manifest.json', 'vault', 'volumes']); // no leftover
    expect(await verifyPassphrase(descriptor.home, 'a new passphrase')).toBe(true);
  });

  it('the manifest is always a file of the home itself', async () => {
    const { descriptor, masterKey } = await makeHome();
    const file = path.join(descriptor.home, 'manifest.json');
    const elsewhere = path.join(path.dirname(descriptor.home), 'elsewhere.json');
    renameSync(file, elsewhere);
    symlinkSync(elsewhere, file);
    const before = readFileSync(elsewhere, 'utf8');
    await expect(stampInstallationRecovery(descriptor.home, masterKey, Array.from({ length: 12 }, () => 'abandon').join(' '))).rejects.toThrow('not a plain file');
    expect(readFileSync(elsewhere, 'utf8')).toBe(before);
  });
});
