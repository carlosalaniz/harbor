# Design addendum: portable app homes (Mac-app-like bundles)

**Status:** stages 1–3 built (2026-09-20, decisions 91–92): the full
install-to-drive → adopt-on-any-machine flow works end to end (engine, console,
CLI, tests). Stage 4 (kernel sealing with fscrypt) is built too (0.17.0-beta.2, decision 103).

## 1. Problem

Managed volumes live under Docker's data-root on the system disk. On a machine
with tiny onboard storage the operator is stuck: databases cannot use the
per-claim folder picker (wrong tool — binds weld one path to whatever
filesystem happens to be there, and Harbor never chowns operator folders), and
there is no way to move an app to another disk or another Harbor machine.

## 2. Answer: one folder per app, self-describing, kernel-sealed

An app home is a single folder — `<drive>/harbor-apps/<package>/<name>/` — that carries
everything needed to adopt the app on any Harbor machine:

```
<name>/
  manifest.json   plaintext descriptor (identity, package, encryption envelopes)
  vault/          encrypted payload (file bytes AND names are ciphertext)
  volumes/        the app's data, one subdir per storage claim — an fscrypt
                  (v2) directory sealed under the same master key: ciphertext
                  names + ENOKEY for every reader while locked
```

One master key per app, wrapped once per way in (decision 105). Any of them
opens it, and a wrong secret always reports the same error so nothing leaks
about which envelopes a home carries:

| Envelope | Who holds it | Scope |
|---|---|---|
| `passphrase` | the operator's own passphrase, or a Harbor-generated secret for default-key homes | this app; changeable |
| `recovery` | the app's own 12 words, shown once — only for homes given a custom passphrase | this app; what you hand over with a drive |
| `installation` | the Harbor recovery key, 12 words issued once per installation | every app this Harbor encrypted; re-stamped on adopt |
| machine wrapping (in Harbor state, not on the drive) | the machine key, sealed under the login password | silent unlock on this machine |

The manifest is **deliberately plaintext**: a locked app still shows its name,
package id and revision in the console (the "locked" tile with a padlock). The
actual encrypted folder sits *inside* so the UI can display the app without
unlocking it. Secrets never live in the manifest.

## 3. Key model (two wrappings, one master key)

Per app, one random 256-bit master key, wrapped twice:

1. **Machine wrapping** — AES-256-GCM with a per-installation key, stored in
   Harbor state (`<stateDir>/keys/`, never on the drive). Powers silent
   auto-adopt at launch: Harbor walks mounted drives, finds app homes, tries
   its own wrapping, unlocks, starts (subject to the auto-start policy).
2. **Passphrase wrapping** — scrypt (same N/r/p profile as operator passwords)
   → AES-256-GCM KEK, stored **in the app home manifest**. The portability
   path: new machine → adopt → password prompt → unwrap → the new machine adds
   its own machine wrapping so future launches are silent.

At install-to-drive time the operator chooses a passphrase (or a generated
recovery key, shown once — the existing shown-once credential pattern). Machine
dies + passphrase forgotten = data gone; the recovery key is the honest
mitigation.

## 4. Lifecycle

- **Launch / insert**: the observer finds app homes → own machine key works →
  unlock, adopt/start silently. Own key absent or fails → tile appears
  **locked** with the drive name; click → passphrase prompt → adopt plan.
- **Name collision**: display-name suffix ` (2)`, ` (3)` — display only;
  identity stays the instance UUID from the manifest, ports re-allocate locally.
- **Release** (unplug ceremony): stop app, mark the home cleanly stopped. The
  machine wrapping is kept so re-plugging into the same machine stays silent.
  Adopting a home that is not marked released requires an explicit override
  ("machine A is dead") — the split-brain rule.
- **Locked is a quiet state**, not an alarm: a padlock tile, not `needs_action`.

## 5. Machine key sealed by the login password (BFU/AFU, like phones)

The per-installation machine key never sits on disk in the clear. It is sealed
with a KEK derived from the administrator's login password (scrypt, same
profile) and only the sealed blob is stored — in the settings table
(`security.machineKey`, JSON), so no migration is needed.
`src/auth/machine-key.ts` holds the pure key handling; callers own persistence
and memory lifetime.

- **BFU (before first unlock):** daemon starts, the blob is on disk, the key is
  NOT in memory. App homes show as locked; nothing auto-unlocks. The first
  successful login derives the KEK, unseals the key, and holds it in memory
  only.
- **AFU (after first unlock):** the key lives in memory. Logins verify against
  the stored password hash as usual; app homes auto-adopt silently. A daemon
  restart returns to BFU.
- **Password change** re-seals the live key under the new password (the change
  flow already requires the current password). A password *reset* without the
  old password destroys the sealed blob. The next login makes a new key, and
  the 12 words of the Harbor recovery key, typed once, wrap the app keys and
  the backup key under it again (`src/lifecycle/recovery-words.ts`).
- Stealing the disk gets ciphertext twice over (sealed machine key + sealed
  app vaults). Stealing a live machine gets what root always gets — consistent
  with the trust model.

## 6. Hard constraints

- **Removable media used for app installs must be ext4** (with the `encrypt`
  feature for the later fscrypt stage). The picker only offers POSIX
  filesystems; exFAT/NTFS are greyed out with a one-line reason. A Postgres on
  exFAT is corruption, not portability.
- **ext4-only means Linux-only drives.** The drive is unreadable on macOS /
  Windows — acceptable, since the payload is ciphertext anyway. The UI says so.
- Root on a live machine can always read keys — consistent with the trust model
  (the `harbor` service user is root-equivalent; the API is not a sandbox
  against root).

## 7. Stages

1. **Foundation (built, decision 91):** `src/storage/app-home.ts` — manifest
   format v1, scrypt+AES-256-GCM envelope, machine wrapping, payload seal/open
   helpers, `scanAppHomes` for drive walks. Pure module: no Docker, no DB.
   Plus `src/auth/machine-key.ts` — the sealed machine keystore (BFU/AFU).
2. **Install-location (built, decision 92):** the install wizard asks where
   the app should live (system disk, or any eligible drive folder); a drive
   choice asks for an encryption passphrase (8+, shown once). The plan names
   the encrypted home and warns about the drive and the passphrase; the
   passphrase travels with the submission only (single-use in-memory secret,
   never in the plan). The runner creates `<dir>/<name>/{manifest.json,
   vault/}` then roots every managed volume inside it as a local-driver bind
   (`type: none, o: bind, device: <home>/volumes/<claim>`), so the whole app —
   including its database — lives on the drive. The bare `<mount>/harbor-apps`
   candidate dir is Harbor-owned infrastructure (created on demand); anything
   deeper must already exist (folder picker or `mkdir -p`).
3. **Adopt-from-drive (built, decision 92):** Settings → Storage lists found
   apps (plaintext manifest read while locked); adopt prompts for the
   passphrase, unlocks, wraps for this machine (silent future launches),
   reuses the manifest UUID as the instance id, allocates ports fresh, roots
   volumes at the existing home, and starts. Display-name collisions get
   ` (2)`/` (3)` suffixes (display only). `harbor found-apps` / `harbor adopt`
   mirror the console.
4. **Kernel sealing (built, decision 103; the 0.17.0-beta.1 attempt only logged
   `sealing skipped`):** `<home>/volumes` is an fscrypt v2 directory whose
   raw_key protector IS the app's master key. Root-only work runs in the
   polkit-allowed `harbor-app-crypto@<instanceId>:<setup|seal|unlock|lock|status|migrate>`
   oneshot (`src/bootstrap/app-crypto-apply.ts`): the daemon writes
   `<stateDir>/instances/<id>/crypto/request.json` (never the key), streams the
   key through `key.fifo`, blocks on `systemctl start`, reads `status.json`.
   When its own per-action timeout runs out it stops the unit and waits until
   systemd reports it inactive; a unit it cannot confirm stopped fails the step
   and blocks every later step of that app (the rollback's destroy included)
   until the unit has ended.
   The root step re-validates the path (allowlisted `harbor-apps/<pkg>/<inst>`
   under `/mnt`, `/media`, `/srv/harbor`; no symlinks; manifest instance id =
   unit's) and readies the filesystem (`tune2fs -O encrypt`, `/etc/fscrypt.conf`,
   `fscrypt setup <mount>`). Install seals the EMPTY dir before any volume is
   rooted and fails hard otherwise; Start unlocks (machine key / held key) or
   migrates a never-sealed home in place (seal-empty + `cp -a -T` + verify,
   rollback on failure); Lock refuses while running. The read model is a
   kernel probe (mkdir → ENOKEY ⇒ locked). The manifest + key model above did
   not change: the same 32-byte master key opens the vault envelope and the
   kernel policy.

## 8. Format reference (v1)

`manifest.json` (0644): `{ format: 1, instanceId (uuid), packageId,
packageRevision, displayName, createdAt (RFC3339), harborVersion, driveId
(app-generated, travels with restores), vault: "vault", encryption:
{ algorithm: "aes-256-gcm", passphrase: { N, r, p, keylen, salt, nonce,
wrappedKey, tag (all hex) } } }`. Unknown `format` refuses with "update Harbor".
`vault/` (0700): sealed blobs (`nonce || ciphertext || tag` per payload).
