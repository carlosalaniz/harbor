# Security policy

Harbor is a **trusted local preview**: one administrator, one Ubuntu machine, one daemon with
Docker (root-equivalent) authority. This policy describes what that means for reporting problems.

## Trust boundary (read this first)

- The `harbor` service user is in the `docker` group and is therefore **root-equivalent**.
  The API is not a sandbox against anyone with Docker or root access on the machine.
- Loopback by default; LAN mode, tailnet and public HTTPS are opt-in providers.
  The console itself is loopback, LAN and tailnet only, never public: its LAN names are only answered to peers on
  a local network (loopback, RFC 1918, link-local, CGNAT, IPv6 ULA, or one of the machine's own subnets), whatever
  `Host` a request sends (decision 165).
- Apps in LAN mode share one host name (`harbor.local:<port>`), and browsers scope cookies by host, not port. Since
  0.32.0 (decision 167) Harbor's HTTPS relay renames and signs every `HttpOnly` cookie per app and strips other
  apps' cookies, and refuses cross-app form posts; **HTTPS only** (Settings → Network) closes the plain-http path.
  Not covered: cookies an app's own JavaScript reads (not `HttpOnly`), plain-http addresses while HTTPS only is
  off, and tailnet addresses.
- The plain-http console (`http://harbor.local/`) stays reachable after LAN HTTPS is on (the move to https is done
  by the page itself); a hostile device on your network can imitate it. Use the https address once it is trusted.
- The local certificate authority (LAN HTTPS) is name-constrained to `.local`, the machine's own name and private
  addresses; one minted before 0.31.0 is not, and Settings → Network offers to replace it.
- Releases (`SHA256SUMS.sig`) and the app catalog (`catalog.json.sig`) are signed with one Ed25519 key whose public
  half is pinned in Harbor (decision 168); installs, self-updates and catalog downloads refuse anything else, and
  self-update never downgrades on its own. Key custody and rotation: `docs/design/SIGNING.md`.
- Application secrets live in `/var/lib/harbor/instances/<uuid>/secrets/` (0600) and appear in
  plaintext in the private generated Compose file. That is deliberate for the trusted local
  preview; there is no encrypted vault for them.
- Whole-app encryption (install locations) protects data **at rest on the drive**: a locked app
  is ciphertext (fscrypt v2 in the kernel, one key per app) until the passphrase, recovery key or
  this machine's login-sealed key unlocks it — while locked, root and Docker read ciphertext too.
  Once unlocked, it does not protect against root or Docker admins on the running machine.

## How to report a security issue

**Do not open a public issue for anything that could be a vulnerability.** Use GitHub's
[private report form](https://github.com/carlosalaniz/harbor/security/advisories/new): only the maintainer reads it. If the
form does not open for you, open an issue that says only that you have a security report, with no details. Tell us:

1. What you did, step by step, and what you expected vs what happened.
2. The output of `harbor diagnostics` (versions, host facts, app states, disks, log tail). Names, addresses,
   repositories, your own folders and secrets are masked; its first lines say what it still contains.
3. Whether the machine is a fresh install or an upgrade, and the Harbor version (`harbor doctor`).

You will get a reply, not an automated ticket. If the report is confirmed, the fix ships in the
next release and the release notes say what happened — no silent patches.

## What counts as in scope

- Bypassing authentication (logging in without the password / setup code / second factor).
- Reading another origin's data through the console (Host/Origin/CSP bypass).
- Harbor touching Docker objects, files or drives it does not own (ownership violations).
- Unlocking an encrypted app without its passphrase or recovery key.

Out of scope: anything requiring root or Docker access on the machine (that is already full
control by design), social engineering, and vulnerabilities in the apps themselves (report those
upstream; Harbor pins their images but does not audit them).

## Bug reports

Run `harbor diagnostics` and paste the whole block into the [bug form](https://github.com/carlosalaniz/harbor/issues/new?template=bug.yml).
It masks names, addresses, repositories, your own folders and secrets, but it cannot recognise every private word in a
log line: read it before you paste it. If a password, key or token gets through, that is a security bug: report it
privately, as above.
