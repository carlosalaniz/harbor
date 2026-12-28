# Security policy

Harbor is a beta for **one administrator on one Ubuntu or Debian machine**. Its service controls Docker, which is as
powerful as root. This page says what that means, and how to report a problem.

## Trust boundary (read this first)

- The `harbor` service user is in the `docker` group and is therefore **root-equivalent**.
  The API is not a sandbox against anyone with Docker or root access on the machine.
- Without LAN mode, Harbor and its apps answer only on the machine itself. The first install turns LAN mode on by
  itself when the machine is clearly on a home network, and then the console and every app answer to any device there.
  After you log in to Tailscale, a new Harbor also gives every app an address on your tailnet (you can turn that off).
  An app is on the internet only when you publish it there.
- The console itself is never public: its LAN names are only answered to peers on
  a local network (loopback, RFC 1918, link-local, CGNAT, IPv6 ULA, or one of the machine's own subnets), whatever
  `Host` a request sends (decision 165).
- Apps in LAN mode share one host name (`harbor.local:<port>`), and browsers scope cookies by host, not port. Since
  0.32.0 (decision 167) Harbor's HTTPS relay renames and signs every `HttpOnly` cookie per app and strips other
  apps' cookies, and refuses cross-app form posts; **HTTPS only** (Settings → Network) closes the plain-http path.
  Tailnet addresses go through the same filter since 0.42.0 (decision 196).
  Not covered: cookies an app's own JavaScript reads (not `HttpOnly`), and plain-http addresses while HTTPS only is
  off.
- **Plain http on your home network is not private.** Until you turn on *Secure addresses*, another device on the same
  network can read what you send to `http://harbor.local/`, your password too, or imitate the page. The plain-http
  console stays reachable afterwards (the move to https is done by the page itself) until you turn on *HTTPS only*.
  Use the https address once your device trusts it.
- The local certificate authority (LAN HTTPS) is name-constrained to `.local`, the machine's own name and private
  addresses; one minted before 0.31.0 is not, and Settings → Network offers to replace it.
- Releases (`SHA256SUMS.sig`) and the app catalog (`catalog.json.sig`) are signed with one Ed25519 key whose public
  half is pinned in Harbor (decision 168); installs, self-updates and catalog downloads refuse anything else, and
  self-update never downgrades on its own. Key custody and rotation: `docs/design/SIGNING.md`.
- Application secrets live in `/var/lib/harbor/instances/<uuid>/secrets/` (0600) and appear in
  plaintext in the private generated Compose file, also while an encrypted app is locked. Root and the `harbor` user
  can read them; there is no encrypted vault for them.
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
- An app that reads or changes another app's data beyond the limits named above, or gets rights on the machine that you
  did not accept.

Out of scope: anything requiring root or Docker access on the machine (that is already full
control by design), an app you installed that uses up the machine (processor, memory, disk or network; you can set
limits per app), social engineering, and vulnerabilities in the apps themselves (report those
upstream; Harbor pins their images but does not audit them).

## Bug reports

Run `harbor diagnostics` and paste the whole block into the [bug form](https://github.com/carlosalaniz/harbor/issues/new?template=bug.yml).
It masks names, addresses, repositories, your own folders and secrets, but it cannot recognise every private word in a
log line: read it before you paste it. If a password, key or token gets through, that is a security bug: report it
privately, as above.
