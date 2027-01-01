# Verification report

Harbor local preview, now at 0.30.0; each section names the version it checked. This report lists what actually ran, where, with which versions,
and the outcome. Nothing here is asserted without a recorded run. Live runs are stored under
`docs/evidence/<run-id>/` (report.md, report.json, bootstrap logs, screenshots, exported files).

## 1. Environments

| Role | Details |
|---|---|
| Build/dev host | macOS 26.2, Apple Silicon (arm64), Node v24.12.0, pnpm 10.16.1, TypeScript 5.9.3, Playwright 1.63 (Chromium headless shell 153), Docker Desktop 29.2.1 / Compose v5.1.0 (dev loop only) |
| Designated live VM | DigitalOcean droplet `harbor-test`, `s-4vcpu-8gb` (4 vCPU, 8 GB, 160 GB), image `ubuntu-24-04-x64` = Ubuntu 24.04.4 LTS x86_64, systemd 255. Rebuilt to a fresh image before each recorded `--fresh` run (`node scripts/vm/do-vm.mjs rebuild`). No Docker/Node/npm preinstalled (verified by the suite). |
| Why not Vagrant | The build host cannot run x86-64 guests with hardware acceleration. The `Vagrantfile` is delivered as required and `pnpm test:vm` supports `HARBOR_VM_TARGET=vagrant`; that path is implemented but was **not exercised** in this build. |

## 2. Automated suites (developer host)

| Command | Scope | Result |
|---|---|---|
| `pnpm typecheck` | server + web strict TS | pass |
| `pnpm lint` | ESLint (ts, tsx, mjs) | pass |
| `pnpm test` | unit: YAML restrictions, manifest/Compose schemas and cross-references, catalog/hash verification (incl. presentation assets), planner and renderer (bind mounts, configuration formats), host-path rules, exposure config/URLs, schema migrations v1→v7, OpenAPI (79 paths), systemd/release files (incl. `/mnt /media` writes), device mount/format + bind marker (round-trip, restore keeps id, replacement fresh, legacy verifies; format oneshot start, in-use/system-disk refusals, no-systemd hint), install candidates (eligibility, non-POSIX/read-only refusal), app homes (manifest+vault, passphrase unlock, cross-machine portability), LAN HTTPS pure surface (secure ports, host coverage, SAN rendering, lanSecure urls) | 170 passed |
| `pnpm test:integration` | daemon in-process with the fake Docker adapter: install flow, idempotency, port claims, readiness timeout, coexistence, sentinel non-interference, restart→needs_action, Docker-down, volumes/secrets retention (synthetic stateful package), auth controls (incl. 30-day remember sessions, session list, revoke-others), tool binding, exposure (tailnet/public/primary/degraded/withdraw, UI exposure), external storage (validation, bind mounts, overlap, reinstall verification, DATA_MISSING, drive guard: swap→stop+refuse+adopt, restore→auto-start, policy toggles), app homes (install-location plan wording, submit-secret gate, manifest+vault layout, wrong-passphrase refusal, found-apps wiring, adopt conflicts, volume-rooting with `device=` log, on-demand apps-folder creation), purge/domains, appearance/rotation, packages/updates, git sources, notifications (resolved rows delete), security/terminal, setup/LAN/self-update, LAN HTTPS (off by default, LAN-off refusal, CA mint + open download + lanSecure + disable) | 139 passed (+3 live-Docker skipped without opt-in) |
| `HARBOR_LIVE_DOCKER_SOCKET=~/.docker/run/docker.sock pnpm test:integration` | real Dockerode + `docker compose` against the authorized Docker Desktop engine: Excalidraw install/stop/start/remove/reinstall, BentoPDF coexistence, COOP/COEP headers | 3 passed (plus the 49 above) |
| `pnpm build && pnpm test:e2e` | Playwright against the built console with the fake adapter: Umbrel-style login hero (incl. bad-credentials, reload→re-login→resume, logout revokes), Home/App Store/Platform/Publishing pages (icons served with sandboxed CSP, category filter, search), app page + plan review + double-click safety, drawer stop/start/remove/reinstall, coexistence + owned resources, publish wizard (tailnet, public with one-time credentials, withdraw), phone width, install-location picker + passphrase + encrypted review (BentoPDF to the data-folder candidate), bring-your-own-folder validation and mount, settings (password, Tailscale, storage incl. mount spinner + format-as-ext4 + auto-mount/auto-start toggles + found-apps, network secure-addresses card, appearance, opacity slider, rotation, terminal, logs, rename, 2FA), first-run wizard, Harbor update card | 26 passed |

Fake-adapter results prove the engine, API and UI contracts. They are not evidence for A03/A09/A11/A14/A16; those come from section 3.

## 3a. Removable media on physical hardware (2026-09-19, Harbor 0.11.0 → 0.12.0 via console self-update)

Physical Ubuntu 24.04.3 x86_64 machine, USB stick `sdb1` 14.4 GB vfat label `USB20FD`, unmounted. All calls loopback `http://127.0.0.1:18000` over SSH with the administrator password.

| Step | Result |
|---|---|
| `GET /v1/host/storage` on 0.12.0 | `devices: [(sdb1, USB20FD, 14.4G, unmounted)]`, `mounts: [(/, System disk)]` — the stick is visible before any mount |
| `POST /v1/host/devices/sdb1/mount` → `GET …/status` | `requested` → `mounted at /mnt/usb20fd` (< 10 s); `lsblk` confirms `sdb1 → /mnt/usb20fd`; mountpoint owned `harbor:harbor`, stick contents listed |
| `GET /v1/host/storage` while mounted | `devices: [(sdb1, mounted, /mnt/usb20fd)]`, `mounts` gains `(/mnt/usb20fd, Drive "usb20fd")`; `GET /v1/host/folders?path=/mnt/usb20fd` lists entries, `writable: true` |
| `POST /v1/host/devices/sdb1/unmount` → `GET …/status` | `requested` → `unmounted`; `lsblk` shows `sdb1` with no mountpoint — clean round-trip |
| Self-update 0.11.0 → 0.12.0 | `POST /v1/system/update/check` finds 0.12.0, `POST …/apply` → `succeeded` in ~8 s; console back on 0.12.0 |

Unit/integration cover the rest: unmount refused while a `bind` resource lives underneath (names the apps), insert/remove + per-app `storage-missing` notifications, `.harbor-bind.json` marker round-trip and wrong-drive refusal.

## 3b. Drive guard + auto-mount/auto-start on physical hardware (2026-09-20, Harbor 0.12.3 → 0.12.5 via local archive self-update)

Same box and stick as §3a, now with Immich installed and its `library` claim at `/mnt/usb20fd/immich`. Deployed with `pnpm package` → `scp` tarball + `SHA256SUMS` to `/tmp/` → `sudo /opt/harbor/bin/harbor self-update apply --to <ver> --archive /tmp/harbor-<ver>-linux-x64.tar.gz` (the `--archive` path reads `SHA256SUMS` from the archive's directory — it must be copied next to the tarball).

| Step | Result |
|---|---|
| Yank with 0.12.3 guard | observer stops Immich through the queue (actor `drive-guard`, `desired` stays running), `storage-missing` error row, `needsDrive {path, purpose, detail}` set, Start refused `DATA_MISSING` |
| Legacy marker gap | pre-guard marker had no `driveId`; resource backfilled one, but the daemon could not write it back — `ProtectSystem=strict` made `/mnt` read-only for the service. Fixed in 0.12.5 (`ReadWritePaths` + `/mnt /media`); marker on disk now carries the same `driveId` as the resource |
| Ghost mounts | `/proc` outlived the pull: four stacked mounts (`sdb1`–`sde1` on `/mnt/usb20fd`) hid the yank with an empty top layer. Marker check (not mount presence) is what catches this |
| 0.12.5 steady state | Immich `desired`/`runtime` running, `readiness` healthy, `needsDrive` null; `storage-missing` row deleted on resolve (read rows no longer linger); `storagePolicy {autoMount: true, autoStart: true}` |
| Auto paths | covered by integration tests (swap→stop+refuse+adopt, restore→auto-start, policy toggles persist); live reinsert exercises the same observer code (auto-mount one attempt per device, auto-start one attempt per folder) |

## 3c. Format-first + FUSE-safe mount unit on physical hardware (2026-09-21, Harbor 0.15.0 → 0.15.1 via local archive self-update)

Same machine as §3a (Ubuntu 24.04.3 x86_64), USB stick `sdb1` 14.4 GB **ntfs** label `USB20FD`, unmounted, no apps installed. Deployed with `pnpm package` → `scp` tarball + `SHA256SUMS` to `/tmp/` → `sudo /opt/harbor/bin/harbor self-update apply --to 0.15.1` (checksum verified, bootstrap re-run, daemon back `ok`).

| Step | Result |
|---|---|
| FUSE root cause (0.15.0) | UI Mount wrote `mounted at /mnt/usb20fd` but `mount \| grep usb20fd` empty; journal showed ntfs-3g `Mounted /dev/sdb1` then `Unmounting /dev/sdb1` ~1 s later with `mnt-usb20fd.mount Deactivated`. Manual `mount -t ntfs3` and direct `harbor device-dispatch sdb1:mount` both persisted — the template unit's default `KillMode=control-group` SIGTERMed the forked FUSE daemon when the oneshot exited |
| Fix (0.15.1) | template unit gains `KillMode=none` (kernel mounts unaffected); live unit file confirms `KillMode=none` after self-update |
| Format-first UI (0.15.1, live browser) | Settings → Storage row: `Not mounted · 14.4G · ntfs · cannot hold apps as-is — format it first` + `Mounting won't help — this filesystem can't hold apps.` + `Format as ext4…` (no Mount button). Found-apps row: `needs formatting as ext4 before it can hold apps — see Disks above` (no Mount prompt). Immich install wizard: `USB20FD (14.4G, ntfs) is plugged in but not mounted. It needs formatting as ext4 before it can hold apps.` + `Format as ext4…`, no Mount, no passphrase |
| Suites | unit 123, integration 123 (+3 live-Docker skipped), e2e 25, `catalog:verify` 17 ok, `openapi --check` current |

## 3d. True at-rest sealing on the droplet (2026-09-21, Harbor 0.17.0-beta.2, run `vm-2026-09-22T03-30-37`)

Existing `harbor-test` droplet (Ubuntu 24.04 x86-64, root ext4 on `/dev/vda1` — the cloud image
ships WITHOUT the `encrypt` feature; bootstrap enabled it online with `tune2fs -O encrypt`, no
reboot). `pnpm test:vm -- --only A01,C01,A09` with the 0.17.0-beta.2 archive; evidence in
`docs/evidence/vm-2026-09-22T03-30-37/` (report.json holds the raw `fscrypt status`, `ls` and
Docker-bypass output).

| Step | Result |
|---|---|
| A01 bootstrap re-run | identity/admin kept; bootstrap-1.log: `per-app encryption ready on / (ext4, /dev/vda1)`; unit `harbor-app-crypto@.service` + polkit prefix installed |
| C01 install | `harbor install memos --name sealed-demo --location /srv/harbor/harbor-apps/memos` → operation events `kernel-sealed …/volumes (fscrypt v2, per-app key)` BEFORE `created retained volume … (…/volumes/data)`; `fscrypt status` = `policy_version:2`, `Unlocked: Yes`, `raw key protector "harbor-sealed-demo-3ea499e1"`; DTO `home.sealed=true, state=unlocked, defaultKey=true` |
| C01 bypass while unlocked | `docker run --rm -v <home>/volumes/data:/d alpine sh -c 'echo … > /d/.harbor-probe && cat …'` → plaintext round-trip |
| C01 lock | `harbor lock` while running → refused (*is running; its files are open — Stop the app first*); after `harbor stop`: `harbor lock` → `home.state=locked`, `fscrypt status` → `Unlocked: No`; `ls <home>/volumes` → `FAo3Rb73Ja_z429busZAm8pR1f1cwEDVDagJJltBS6PXon1iLJ09KA` (no `data`) |
| C01 bypass while locked | `docker run --rm -v <home>/volumes:/d alpine …` → ciphertext names only; `cat` → `Required key not available` (×2); `echo > /d/write-probe` → `can't create /d/write-probe: Required key not available` |
| C01 unlock | `harbor start` (default-key home, machine key AFU after the CLI login) → `home.state=unlocked`, healthy; the probe file read back through Docker |
| A09 reboot | after `reboot`, BEFORE any login: `sealed-demo` reads `home.state=locked`, `ls <home>/volumes` shows the ciphertext name; after `harbor login`: `unlocked`, `running/healthy` (lock-guard auto-start); excalidraw-2 stayed stopped, sentinel untouched |
| Suites | unit 149, integration 129 (+3 live-Docker skipped), e2e 25, `catalog:verify` 17 ok, `openapi --check` current |

## 3e. Fresh-machine beta check (2026-10-04, Harbor 0.18.1 → 0.18.3, new droplets)

- **Public one-liner on a brand-new Ubuntu 24.04.5 droplet:** 0.18.0 failed at `apt-get update`
  (Docker's Debian repo chosen for Ubuntu — decision 119); **0.18.1 installed cleanly** (Docker, Caddy,
  Tailscale awaiting login, setup code printed).
- **Acceptance suite on 0.19.0** (the beta build), run `vm-2026-10-05T01-36-24`: **24 checks — 23 pass,
  0 fail, 1 blocked** (tailnet, no auth key), after decisions 121–122.
- **Acceptance suite** `pnpm test:vm -- --fresh --exposure`, run `vm-2026-10-04T01-32-52` on 0.18.2:
  **24 checks — 23 pass, 0 fail, 1 blocked** (B02/B03 tailnet: no auth key). The 0.18.1 run before it
  (`vm-2026-10-04T00-56-30`, not kept) found decision 120 (sealing without the machine key) and two
  runner bugs.
- **Catalog qualification**, full pass on 0.18.2 (stopped before the last three packages, not kept): every
  plain install passed (15/15, Nextcloud revision 3 included); every bring-your-own-folder variant failed —
  decision 121. **Small-app pass on 0.18.3**, run `catalog-2026-10-04T03-29-24` on a new droplet:
  Audiobookshelf + Navidrome (plain and own folder), Excalidraw, Memos — **6/6 pass in under 7 minutes**
  including droplet creation. Large packages (Immich, Open WebUI, Nextcloud with its own folder) still need
  a re-run on 0.18.3.
- **Nextcloud with its own folder, by hand on the same droplet (0.18.3):** a folder outside the writable
  paths (`/opt/…`) is refused at plan time with the fix named, nothing created; `/mnt/nextcloud-data`
  prepared `33:33 0770` (the first hint) is refused too — the `harbor` user cannot write the identity file —
  so the hint became `33:harbor 0770` (0.18.4); with it Nextcloud installed in about 2 minutes, the hook set
  it up (`installed: true`, admin + data in the folder) and four minutes later it still ran healthy with
  zero drive-guard stops.

## 3f. Drives that need you on physical hardware (2026-10-04, Harbor 0.19.0, a physical machine)

- ext4 USB stick plugged in but not mounted: Home card + bell "USB20FD is plugged in but not mounted" after the
  60 s grace.
- KDE mounted it from Dolphin at `/media/<user>/USB20FD` → card turned into "mounted by your desktop";
  **Let Harbor manage it** remounted it at `/mnt/usb20fd` (harbor:harbor), wrote
  `/etc/udev/rules.d/90-harbor-drive-<uuid>.rules` (`UDISKS_AUTO=0`), and the warning resolved.
- Re-plugged (came back as `sdd1`): KDE no longer automounted it; Harbor auto-mounted it at `/mnt/usb20fd`.


## 3g. A real app moved into Harbor: custom ERPNext from a git source (2026-10-04, Harbor 0.20.0 → 0.20.1)

A custom ERPNext (an existing Compose stack: custom image, 10 services)
packaged as a git source using `command:` (decision 123).

- Disposable droplet (0.20.0): the first install failed in 11 s — `Permission denied` on a file the
  Dockerfile `COPY`s for `USER frappe` → **decision 124** (build contexts keep git's modes, 0.20.1).
  Package fixes found the same way: the base image's `sites/` is a `VOLUME` (the classic builder drops
  writes to it between steps), nginx must wait for both upstreams, and workers/websocket wait for the
  backend's config instead of crash-looping (a restarted websocket came back on a new IP that nginx had
  already resolved → socket.io 502).
- Final commit on the droplet: fresh install **206 s** (build cached; first build ~4 min), Administrator
  login with the provisioned password, scheduler active, socket.io 200, zero container restarts;
  `harbor update` to a new commit 131 s with data kept.
- A real machine (LAN mode, its other apps untouched): self-update 0.19.0 → 0.20.0 → 0.20.1,
  git source added, install **204 s**, stopped; the old stack stopped for **2 min 41 s** while its four
  volumes streamed in with numeric owners (`tar --numeric-owner` through `alpine`; under 1 GB in all); old stack started again (rollback intact).
- Start on the copied data: **12 s**, readiness 200 on the third attempt, hook set `host_name` to the main
  address, assets refreshed from the image, the existing site kept (no new site, theme left as the site
  had it). Same record and file counts on both, same timestamp on the newest record. LAN address and `harbor.local:<port>` answer; socket.io 200; 6 workers online; no restarts.
- MariaDB root moved to Harbor's generated secret (`ALTER USER`, the old password piped box-to-box through
  an environment variable, never printed).

## 3h. Operator-provided secrets and app links (2026-10-05, Harbor 0.21.0, decisions 125–126)

Fake-adapter evidence (contracts), then a first real-Docker run (below):

- `pnpm test` 219 passed (`tests/unit/links-secrets.test.ts`: manifest rules, rendered networks and
  aliases, submission checks that never echo a value; `migration.test.ts`: schema v9 `links`).
- `pnpm test:integration` 167 passed + 3 live-Docker skipped (`tests/integration/links-secrets.test.ts`:
  the typed-in value is bound into the runtime Compose file and the container env, its file is 0600,
  and it appears in no plan, operation, instance, notification response nor in the SQLite file; a
  link joins exactly the consumer's bound service and the provider's endpoint service on an internal,
  Harbor-labelled network, the provider answers as `docs-link`, Restart re-creates a deleted network,
  provider removal flags the consumer and `configure` relinks it, consumer remove/reinstall/purge,
  an unlabelled network with the planned name is refused with `OWNERSHIP_CONFLICT`).
- `pnpm test:e2e` 29 passed (install wizard link picker, review-dialog password field gating Install,
  app page Links and *Values you provided*, Settings → Internal networks).

**Real Docker, 2026-10-06** (a home-LAN host, Docker 29.3.1, self-updated 0.20.1 → 0.21.0; consumer
`carlosalaniz/harbor-affine-mcp`, provider `carlosalaniz/harbor-affine` already running):
`harbor install affine-mcp --link affine=affine --secret <3 ids>=@file` created
`hb_<consumer>_link_affine` with `Internal=true` and the five Harbor labels (kind `link`, link id,
provider, instance, installation); its only members were the provider's `affine` service and the
consumer's `affine-mcp` service; the running provider got alias `affine-link` without a restart.
From the consumer: `affine-link` resolved and port 3010 answered; the provider's `postgres`, `redis` and
`affine` names did NOT resolve (`EAI_AGAIN`). The gateway's `/readyz` was 200 against the linked
GraphQL, `/mcp` 401 without the operator-provided bearer token and 200 with it, and an MCP
`list_workspaces` call signed in with the operator-provided account and returned the provider's
workspaces. `harbor links` showed the link `active`. Stop of both apps succeeded. Not yet observed live:
a `compose up` of both projects after the rewrite (next start), provider removal flagging the consumer.

## 3i. Several public hostnames per endpoint (2026-10-05, Harbor 0.22.0, decision 127)

Fake-adapter evidence only (contracts; no live Caddy/Let's Encrypt run yet):

- `pnpm test` 222 passed (`tests/unit/exposure.test.ts`: the main public name is `primaryHost`, else
  the first published; a withdrawn main name falls back; `urls.public`, `primaryUrlFor` and
  `appAuthorities` follow; two names of one endpoint render as two Caddy routes to the same upstream,
  each with its own basic-auth handler or none. `migration.test.ts`: v9 → v10 keeps every exposure
  in publication order, accepts a second public row for an endpoint, still refuses the same address twice).
- `pnpm test:integration` 172 passed + 3 live-Docker skipped (`tests/integration/multi-domain.test.ts`:
  expose `erp.example.com` (main) then `customers.example.org` (basic auth, credentials once) → two
  rows, two Caddy routes to the same port, one authentication handler, the after-start hook's
  `HARBOR_ADDRESSES` lists both and `HARBOR_URL`/`BASE_URL` stay on the main one; the same name twice
  and another app's name are refused; a bare `unexpose` with two names is refused with both names and
  the `--host` command; the tailnet stays one per endpoint; `reconfigure public --host
  customers.example.org` moves the base URL, hook URL and `isPrimary`; withdrawing the main name hands
  the main address to the remaining one; withdrawing a non-main name leaves the base URL alone;
  `remove` withdraws every name).
- `pnpm test:e2e` 29 passed (publish wizard: **Add another domain** with protection none, both names on
  the Publishing page and in the drawer, *Withdraw draw.example.com* keeps `draw.example.org`, then
  withdraw that one too).

**Real host, 2026-10-06** (a physical machine, self-updated 0.21.0 → 0.22.0, schema v9 → v10 with the live
state DB): a second `harbor expose <app> --via public --host <second domain>` on an
endpoint already public succeeded; `harbor exposures` listed both names `active`, the first still main.
From the internet both answered `/api/method/ping` 200, each with its own Let's Encrypt certificate
(CN = each name; issuers YE2 and YE1), and the other apps' public names stayed 200.

## 3j. Three fixes from a real host (2026-10-05, Harbor 0.22.1, decisions 128–129)

Fake-adapter and unit evidence only (no live run of these fixes yet):

- `pnpm test` 230 passed. `tests/unit/exposure.test.ts`: `exposureCheck` returns
  `https://<host>/healthz` (tailnet keeps its port, a query string survives) when the exposed endpoint is
  `health.endpoint`, `/` for any other endpoint or without a manifest, and the expected statuses are the
  usual list (incl. 401) plus the manifest's. `tests/unit/mdns.test.ts`: an uncommented `host-name=` in
  `[server]` is commented out (spacing kept), the stock file and other sections are untouched, the rewrite
  is idempotent. `tests/unit/nextcloud-hook.test.ts`: the bundled Nextcloud hook, run by `sh` against a
  stub `php occ`, calls `richdocuments:activate-config` after `overwrite.cli.url` when `wopi_url` is empty
  or the CODE proxy, never for `https://office.example.com` or with CODE disabled, and exits 0 with one
  line when activation fails.
- `pnpm test:integration` 173 passed + 3 live-Docker skipped (`tests/integration/exposure.test.ts`: an
  API-only package with health `/healthz`, the fake verifier answering 404 at `/`; publishing
  `mcp.example.com` succeeds `active`, the operation result URL stays `https://mcp.example.com/`, the
  verifier was asked only for `/healthz` with 200/204/401 accepted, and the observer's re-check asks the
  same path).
- `pnpm test:e2e` 29 passed (unchanged console).
- `pnpm catalog:verify`: nextcloud revision 4 (hashes refreshed, qualification `pending` until a
  droplet run).

## 3w. WebSockets over the LAN HTTPS app ports (2026-10-12, Harbor 0.30.2)

**Local gate only** (fake adapter):

- **Found live (Carlos's box):** Open WebUI worked on `http://…:<port>` but its WebSocket failed on
  `https://…:<port + 20000>`. The daemon's app proxy answered every upgrade with a hand-written
  `101 Switching Protocols` without `Sec-WebSocket-Accept`, so browsers dropped the handshake; it also lost bytes sent
  with the handshake, never relayed a refusal (the browser hung), and left out `X-Forwarded-Proto/Host`.
- **Fix:** the proxy relays the app's own 101 (all its headers, incl. the accept key and subprotocol), forwards the
  `head` bytes both ways, passes a non-101 answer back as is, adds the forwarded headers, and uses no connection pool
  for upgrades. Closing a secure port (HTTPS off, shutdown) now also ends its open WebSockets — `server.close()`
  otherwise waited on them forever.
- **Gate:** new `tests/integration/lan-https-ws.test.ts` (real TLS listener with a minted cert + a raw upgrade
  stub): 101 with the app's `Sec-WebSocket-Accept` and `Sec-WebSocket-Protocol`, `X-Forwarded-*` seen by the app,
  frames echo both ways, a 403 reaches the browser. Against 0.30.1's proxy both tests fail (accept header missing;
  the refusal hangs). `pnpm lint`, `pnpm typecheck` pass; `pnpm test` 341 passed; `pnpm test:integration` 222 passed + 3 live-Docker skipped; `pnpm build && pnpm test:e2e` 35 passed; `pnpm openapi -- --check` current.
- **Not yet live:** Open WebUI over https on a real box after the release.

## 3v. Console round: notification buttons, unlock in place, https by itself, Store/Settings layout (2026-10-12, Harbor 0.30.0, decision 164)

**Local gate only** (fake adapter; no live run yet — see the last bullet):

- **Gate:** `pnpm lint`, `pnpm typecheck` pass; `pnpm test` 341 passed (new: `notification-actions.test.ts` —
  harbor-update → *Install now*, app actions only with an instance, backup failures retry then link, drives and
  disks → Storage, unknown kinds → none; `ui-csp.test.ts` — CSP unchanged with LAN HTTPS off, `img-src` gains
  exactly the certificate hosts incl. an IPv6 literal, a name with `;` is dropped; `https-redirect.test.ts` — the
  target keeps path/query/route and drops `skiphttps`, never moves a host the certificate does not cover or a page
  already on https, `?skiphttps` sticks per tab and `=false` clears it); `pnpm test:integration` 220 passed + 3
  live-Docker skipped (`app-homes.test.ts`: after a restart the plan answers 409 `MACHINE_KEY_LOCKED`, a wrong
  password on `POST /v1/account/unlock` is 422, the right one returns `{unlocked: true}` and the same plan then
  succeeds with `defaultKey`; `lan-https.test.ts`: the open `GET /v1/setup` names the https hosts while HTTPS is on
  and `{enabled: false, hosts: []}` after, the open probe answers `image/png`, `no-store`); `pnpm build && pnpm
  test:e2e` 35 passed (new: the review dialog asks for the password on `MACHINE_KEY_LOCKED`, says *password is
  wrong*, then carries on to *Review install*; Store sections + catalog line with refresh icon under the title +
  Backup places tab; desktop Settings columns `overflow-y: auto`; phone Settings list → section → *‹ Settings*,
  no bell in the dock, no horizontal scroll; a harbor-update row's *Install now* lands on `#/settings/overview`
  with the update confirm open; the install page's *Source code on GitHub* link from `presentation.source`);
  `catalog:verify` fixtures 9 ok; `catalog:hash --check` ok (fixtures, and all 139 apps of the harbor-apps
  screenshots branch); `pnpm openapi -- --check` current (102 paths).
- Screenshots in design mode (`pnpm dev:ui`, 1370 px and 390 px) checked by eye: Settings, Store, install page,
  Notifications, Appearance, phone list and section.
- The probe PNG decodes (1x1, IHDR/IDAT/IEND CRCs valid).
- **Live-found on 0.30.0 (Carlos's box, read-only checks from the Mac):** `http://harbor.local/` did not move.
  Server side was right (0.30.0, `/v1/setup` `https.enabled`, CSP listing the cert hosts, bundle with the probe
  code, `curl https://harbor.local/v1/network/https/probe` → 200 `image/png`), but headless Chromium showed
  `ERR_BLOCKED_BY_ORB` on the probe: with the browser's `Sec-Fetch-Site: same-site` the request guard answered 403
  `FORBIDDEN_ORIGIN` JSON, which ORB blocks as an image. **0.30.1** exempts exactly `GET /v1/network/https/probe`
  from the Sec-Fetch-Site check; `lan-https.test.ts` now sends the browser's headers (probe 200, `/v1/setup` and
  another path still 403).
- **Not yet live:** the unlock prompt after a real daemon restart.

## 3u. Fixed UDP ports and permissions: the VPN pack (2026-10-12, Harbor 0.29.0, decision 163)

**Local gate + live droplets** (two disposable DigitalOcean droplets, Ubuntu 24.04, archive 0.29.0 with the
WireGuard package in its seed):

- **Gate:** `pnpm lint`, `pnpm typecheck` pass; `pnpm test` 331 passed (new: `manifest.test.ts` — a fixed UDP port +
  the three permissions accepted on a single-instance app; refused on `multiInstance: true`, for an unknown service,
  protocol `sctp`, permission `privileged`, a permission for an unknown service, the same host port twice;
  `links-secrets.test.ts` — render publishes `0.0.0.0:<port>/udp` beside the loopback TCP endpoint and renders exactly
  `cap_add: [NET_ADMIN]`, `devices: [/dev/net/tun:/dev/net/tun]` and the five `net.*` sysctls); `pnpm
  test:integration` 220 passed + 3 live-Docker skipped (new `tests/integration/permissions.test.ts`: the install plan
  lists the port and permissions in plain words; submit without `acceptPermissions` → 409 `PERMISSION_REQUIRED` and
  no instance; with it the app runs with `NET_ADMIN` and the UDP port; a second app wanting the same port and a port
  bound on the host are refused `PORT_CONFLICT` naming it; an update adding `tun` asks only for `tun`, update-all
  skips it with a reason, the accepted update renders the device; an update with nothing new needs no acceptance);
  `pnpm build && pnpm test:e2e` 31 passed (new: the review shows `UDP <port> on every network` and the permission
  group, Install stays disabled until "Allow Tunnel E2E to do this" is ticked, the drawer's Ports section says which
  port to forward); `catalog:verify` fixtures 9 ok; `catalog:hash --check` ok; `pnpm openapi -- --check` current
  (`acceptPermissions` on `POST /v1/operations`).
- **Live:** `qualify-catalog.mjs --only wireguard` passed (healthy after 93 s, page title "WireGuard", health 302).
  `harbor install wireguard --yes` refused with `PERMISSION_REQUIRED`; `harbor --accept-permissions install
  wireguard --yes` succeeded, Docker published `0.0.0.0:51820->51820/udp` and `127.0.0.1:18080->51821/tcp`. wg-easy
  set up through its API (admin, host = the droplet's public IP), one client created; on a second droplet
  `wg-quick up` with that config (AllowedIPs narrowed to 10.8.0.0/24 so SSH stayed up) → `ping 10.8.0.1` 3/3, both
  ends showed a handshake seconds old and bytes both ways. Kernel WireGuard loaded on demand without `SYS_MODULE`.
  With IPv6 left on (as Umbrel ships wg-easy) `wg-quick up` failed: `modprobe: FATAL: Module ip6_tables not found`,
  `can't initialize ip6tables table 'nat'` — hence the package's `DISABLE_IPV6: "true"`. UDP 51820 was opened on the
  test firewall for the run only (`do-vm.mjs firewall-udp`), both droplets destroyed after.

## 3t. Fixes from porting the Umbrel store (2026-10-12, Harbor 0.28.4, decision 162)

**Local gate + live droplets** (not yet a published release; harbor-apps branch `umbrel-import` is local):

- **Gate:** `pnpm lint`, `pnpm typecheck` pass; `pnpm test` 327 passed (new: `tests/unit/cli-exit.test.ts` — a child
  writes 300,000 bytes into a pipe and exits through `exitAfterFlush`, all arrive; plain `process.exit` delivered
  65,536 on the same host; `bind-marker.test.ts` — under `umask 077` the marker is `0644`; `manifest.test.ts` —
  `healthcheck: {disable: true}` accepted alone, refused with `test`, timings or `false`, a `test`-less check
  refused, `service_healthy` on a disabled service refused; `links-secrets.test.ts` — render keeps
  `{disable: true}`); `pnpm test:integration` 215 passed + 3 live-Docker skipped; `pnpm build && pnpm test:e2e`
  30 passed; `pnpm catalog:verify tests/fixtures/catalog --quiet` 9 ok; `catalog:hash --check` ok; `pnpm openapi
  -- --check` current.
- **Live (15 disposable DigitalOcean droplets in parallel, Ubuntu 24.04, archive 0.28.4 with the drafts as its
  seed, `qualify-catalog.mjs` in SOCKS mode):** 121 of 124 Umbrel-converted apps qualified `passed` (install,
  readiness, Chromium page load, removal; external-storage variant where a claim exists); blocked: bitboard and
  trilium-notes (`EACCES mkdir /data`, need an initial volume owner), kokoro (UI at `/web/`, needs a UI path).
  Before the fixes: `harbor --json catalog` over SSH returned exactly 65,536 bytes (qualify crashed on the drift
  check); metube with a bound folder was stopped by the drive guard 10 s after start ("carries no Harbor identity":
  the image chowns `/downloads` incl. the `0600` marker); after the fix both metube variants passed. Evidence:
  `docs/evidence/catalog-2026-10-12T18-2*` (not committed: iteration runs).

## 3s. Apps declare their minimum Harbor (2026-10-12, Harbor 0.28.2, decision 161)

**Local only** (developer host, fake adapter). No published app declares `release.minHarbor` yet, and the
harbor-apps CI that proves declarations against real releases needs 0.28.2 to be released first (the
published 0.28.1, 598c7f2, is the ufw change of decision 160 and has neither the field nor `catalog:plan`).

- **Gate (re-run after the 0.28.2 renumbering):** `pnpm lint`, `pnpm typecheck` pass; `pnpm test` 316 passed (43 files; `package-features` and its
  table removed, new cases in `catalog-bundle-build` and `packages-store-official`); `pnpm test:integration`
  215 passed + 3 live-Docker skipped (new: an upload declaring `minHarbor: "99.0.0"` plus an unknown field is
  refused 409 `INVALID_STATE` "needs Harbor 99.0.0 or newer" and is not listed; a git source declaring it is
  refused the same way and not recorded); `pnpm build && pnpm test:e2e` 30 passed; `pnpm catalog:verify
  tests/fixtures/catalog --quiet` 9 ok; `pnpm catalog:hash --catalog tests/fixtures/catalog --check` ok;
  `pnpm openapi -- --check` current (no route change).
- **Unit proofs:** a manifest `release.minHarbor` must be canonical `x.y.z` and ≥ 0.28.2 (`0.28.1` refused
  with "Harbor 0.28.0 and 0.28.1 do not know the field", also `0.28.0`, `0.9.99`, `0.29`, `v0.29.0`, and
  leading zeros `0.028.2`, `00.28.2`, `0.28.02`, `1.0.00`, `01.0.0`; `0.100.0` accepted); the manifest value gates listing/load on its own (index without it) and before the
  schema check (a manifest with an unknown field says "needs Harbor 0.29.0 or newer" on 0.28.2, the schema
  error on 0.29.0); the bundle copies the manifest value into the index entry (sorted keys, deterministic) and a
  0.28.0-style index-only read lists the app as unavailable; an index value that differs from the manifest's
  (or names one the manifest lacks) fails bundle, verify and plan; `planCatalog` groups by version in numeric
  order (`0.100.0` after `0.30.0`) with sorted ids; the plan CLI prints JSON on stdout and exits 1 with the
  reason on stderr.
- **Real catalog checkout:** `pnpm catalog:verify ../harbor-apps/apps` 17 packages ok, every line
  `minHarbor=0.28.0(default)`; `pnpm -s catalog:plan ../harbor-apps/apps` →
  `{"groups":[{"minHarbor":"0.28.0","ids":[<the 17 apps>]}]}`, exit 0. Plain `pnpm catalog:plan` also prints
  pnpm's `> harbor@0.28.2 catalog:plan` header on stdout: CI must use `pnpm -s` (the JSON is the last line).
- **`catalog:bundle --summary`:** unit test writes `{serial, commit, packages}` sorted by id with
  `version`/`minHarbor` as string or null; an app whose free-text version is `1) minHarbor=0.30.0 (x` comes out
  as that exact string with `minHarbor: null` (the human log line, unchanged, would mislead a parser);
  `--sumary` (typo) or a valueless `--summary` exit 2. On `../harbor-apps/apps`: 17 entries, all
  `version: null, minHarbor: null`.
- **Release guard (`scripts/release-tag-guard.sh`, read-only `git ls-remote` against the real origin):**
  `v0.28.1` with 598c7f2 → exit 0 (a re-run); `v0.28.1` with any other commit → exit 1 "already released from
  598c7f2…: bump the version"; `v0.28.2` → "is new", exit 0. Annotated tag in a scratch repo: the `^{}` commit
  is compared (match 0, other commit 1, missing argument 1).
- **harbor-apps CI (local only, not run on GitHub):** YAML parses (4 jobs: plan, check, bundle with
  `contents: read`, publish with `contents: write` + concurrency, GH_TOKEN only on Decide and Publish);
  `bash -n` on all 15 run blocks; the plan step refuses 598c7f2's `package.json` with "the latest Harbor
  release (v0.28.1) has no catalog:plan; release Harbor 0.28.2 or newer first" and passes this one; the plan
  shape check refuses `0.028.2`; publish's artifact check refuses a wrong commit, serial, id, an empty or
  missing summary, a leading-zero minHarbor; the jq notes on a sample with a hostile version
  (`1) minHarbor=0.30.0 (x` → no "needs Harbor") and shell metacharacters print them literally; the same on a
  real bundle of the 17 apps.

**Live, GitHub + the test machine (2026-10-12), 0.28.2 / 0.28.3:**
- GitHub: Harbor v0.28.2 released (release + CI green, `official-catalog` job green). harbor-apps' new
  CI ran for the first time: plan → *check with Harbor 0.28.0 (17 apps)* + *check with Harbor 0.28.2
  (all 17 apps)* → bundle → publish, release `c1791820303`. Two throwaway PRs (closed, branches deleted):
  memos declaring `minHarbor: "9.9.9"` failed plan with "memos declares release.minHarbor 9.9.9, but
  Harbor 9.9.9 is newer than the latest Harbor release (0.28.2)…" on `apps/memos/manifest.yaml`;
  memos declaring `"0.28.2"` passed (*check with Harbor 0.28.0 (16 apps)*, *check with Harbor 0.28.2
  (all 17 apps)*; bundle/publish skipped on a PR).
- The test machine: `sudo harbor self-update apply --to 0.28.2`; the 12 containers stayed up. 60 s after start
  the daemon itself downloaded `c1791820303` (published after the 0.28.2 tarball was built) and switched
  to it (`harbor catalog status`: downloaded, serial 1791820303); `harbor catalog refresh` → "Up to date".
- Update through a catalog, end to end: Excalidraw installed as `catalogtest` (unencrypted; an encrypted
  install is refused until the operator logs in after a restart, as designed) at revision 1; a test
  catalog (Excalidraw revision 1.9, serial newer than the official one) served on the box's
  `127.0.0.1:8099` with `catalog.url` pointed at it; `harbor catalog refresh` → "New apps and updates
  loaded"; `harbor list` → `-> 1.9`; an `update-available` notification "Revision 1 → 1.9" appeared 17 s
  after the swap; `harbor update catalogtest --yes` → "catalogtest now runs revision 1.9", healthy, HTTP
  200; the notification was gone afterwards. Cleanup: `harbor purge catalogtest`, the config restored
  byte for byte, `/var/lib/harbor/catalog` removed; the next check downloaded `c1791820303` again; the
  owner's three apps and 12 containers untouched, no error lines.
- Found live: 0.28.2's `/usr/local/bin/harbor` link failed ("exec: /usr/local/node/bin/node: not found"):
  the launchers resolved their runtime next to the link. Fixed in 0.28.3 (both launchers follow the link;
  `tests/unit/launcher.test.ts` runs them through a symlink and fails on the old launcher).
- 0.28.3 on the test machine (self-update from the GitHub release): plain `harbor --version` → 0.28.3 and
  `harbor catalog status` work through `/usr/local/bin/harbor`; the archive's seed is `c1791820303`; the 12
  containers stayed up.
- Not exercised live: the Store's *Check for new apps* button in a browser (the same route the CLI
  refresh uses), and the 6-hour timer.

## 3r. LAN mode opens its ports in ufw (2026-10-12, Harbor 0.28.1, decision 160)

- **Found live on a real machine (0.27.1):** an app's secure LAN address (`https://<hostname>.local:38085`)
  timed out from another device while its plain LAN address (`:18085`) answered 200. On the box the daemon
  was listening on 38080–38087 and a loopback `curl` to 38085 returned 200; ufw was active with default deny
  incoming. Docker-published ports skip ufw's INPUT chain, the daemon's LAN HTTPS listeners do not.
- Fixed there by hand with a ufw allow rule for the home subnet on 38000:38999; the secure addresses then
  answered 200 from the LAN.
- **Code:** `src/bootstrap/firewall.ts` + the LAN step of bootstrap; `harbor uninstall` deletes the rules.
- **Tests:** unit `firewall.test.ts` (port list incl. custom LAN port/range, private sources only, delete
  args, `ufw status` parsing). **Not yet run live:** the bootstrap step itself on a box with ufw.

## 3q. The app catalog moves to harbor-apps (2026-10-11, Harbor 0.28.0, decision 158)

**No live run yet.** Nothing is pushed, no harbor-apps release exists, and no box has downloaded a
catalog. Everything below ran on the developer host.

**Signing was removed before release** (decision 158). The signing proofs below no longer apply, because
that code is gone: wrong key, bad signature and edited metadata refused by the signature, `sign.mjs`,
`check-bundle.mjs`, the four-job CI with its `catalog-signing` Environment, the re-verification of stored
folders against the configured keys, and the `HARBOR_CATALOG_PUBLIC_KEY` override of `pnpm package`. The
integrity proofs still hold and were re-run (see *Signing removed* at the end of this section): zip
checksum and size against `catalog.json`, no index.json, serial ordering (no rollback), the 24 h future
refusal, the retry on a mixed release, the 240 s deadline, `PLAN_STALE`, `minHarbor`, `url: null`.

Local, fake adapter:
- `pnpm lint`, `pnpm typecheck` pass. `pnpm test` 290 passed (new: bundle open/refuse — wrong key,
  bad signature, tampered metadata, checksum or size mismatch, no index.json; the update service — swap
  without restart, equal or older serial never downloads the zip, prune, a newer seed wins, a corrupt
  pointer falls back to the seed, failures leave the active catalog alone, single-flight, off, timer;
  config validation; `minHarbor`; an uploaded id keeps winning; the bundle builder and
  `catalog:hash --check`).
- `pnpm test:integration` 213 passed + 3 live-Docker skipped (new `catalog-updates`: an installed app
  gets the update-available notification and an auto-update app updates itself after a newer
  catalog swaps in, without a restart; a replay is a no-op and the download survives a daemon restart;
  a foreign key is refused; `minHarbor` lists as unavailable; `url: null` never fetches).
- `pnpm test:e2e` 30 passed (the Store shows the catalog line and "Catalog updates are off", no button).
- `pnpm catalog:verify tests/fixtures/catalog --quiet` (9 ok), `pnpm catalog:hash --catalog
  tests/fixtures/catalog --check`, `pnpm openapi -- --check`.
- Store catalog line viewed in `pnpm dev:ui` at 1280 and 400 px (no horizontal scroll), including the
  off state.

Bundle, sign and verify end to end, with a **throwaway** ed25519 key made outside both repositories and
deleted afterwards (not the official key):
- `pnpm catalog:bundle` on harbor-apps `apps/` (17 apps loaded; 85 files in the zip).
- `scripts/sign.mjs`: with the throwaway key against the pinned `keys/harbor-apps.pub` it exits 1 and
  leaves no signature; an empty or garbage secret exits 1; with `CATALOG_PUBLIC_KEY_FILE` set to the
  throwaway public key it signs and verifies.
- `openBundle` accepts the bundle with the throwaway key and refuses it with the official key, with one
  flipped zip byte (checksum) and with edited metadata.
- `pnpm package --skip-build` with `HARBOR_CATALOG_BUNDLE` + `HARBOR_CATALOG_PUBLIC_KEY=<throwaway>`
  built an archive whose `catalog/` is byte-identical to harbor-apps `apps/` plus `catalog.json` and
  `.sig`; `catalog:verify` on it: 17 ok. Without the key override it refuses ("the app catalog
  signature does not verify; no release archive was built"); with no bundle it tries the official URL
  and fails with HTTP 404 (no catalog release published yet).

harbor-apps CI hardening (review fixes; local only): the workflow is split into verify → bundle → sign
→ publish. The YAML parses; every `run:` block passes `bash -n` and none interpolates `${{ }}`. The
publish job's decision script, run against a stubbed `gh`, publishes when no release exists or the
latest is older; skips a re-run of a released commit and an older commit after `main` moved on; and fails
on a different commit with an existing serial, an incomplete release, clock skew, and a `catalog.json`
that is not the signed one. `scripts/check-bundle.mjs` on a real bundle of `apps/` passes, and refuses a
wrong serial, a wrong commit, a short sha, one appended zip byte, a mismatched `build.txt` and a missing
`catalog.json`. `scripts/sign.mjs` on a missing `catalog.json` exits 1 with "did the bundle step fail?".
actionlint was not available.

Review fixes (daemon), local, fake adapter (`pnpm lint`, `pnpm typecheck` pass; `pnpm test` 296 passed;
`pnpm test:integration` 214 passed + 3 live-Docker skipped; e2e not re-run):
- catalog-updates unit (16): a folder signed by a key no longer configured falls back to the
  seed (warned once) and a new-key bundle with a lower serial replaces it; a folder whose `catalog.json`
  names another serial, a tampered stored `catalog.json` and a missing signature all fall back to the
  seed; a serial two days ahead of the clock is refused without fetching the zip (an hour ahead is
  fine); mixed releases (old `catalog.json` + new signature, signed meta + another archive) are checked
  again once and succeed, a bundle that stays wrong is fetched twice then reported; one 240 s deadline
  caps each step's timeout and stops before `catalog.zip` when it runs out.
- integration `catalog-updates` + `backups`: an update planned for revision 3 and approved
  after the catalog moved to 4 fails `PLAN_STALE`, the app stays installed/running/healthy, no
  operation-failed notification; a stale install leaves no instance row or port claim (re-planning gets
  the same name and port); with a `minHarbor: 99.0.0` catalog the installed app's icon is still served;
  restore of a package gated by `minHarbor` answers 409 `INVALID_STATE` "needs Harbor 99.0.0 or newer".

Review fixes (surface + tooling), local:
- `pnpm test` 292 passed (new: release-tag helpers — `releases/latest` Location → `c<serial>`, refusing
  another repo, a `v` tag, extra path segments; `pnpm package` now fetches both files from
  `releases/download/c<serial>/` and requires the serial in `catalog.json` to match the tag).
- `pnpm test:e2e` 30 passed: the main e2e daemon now has catalog checks on (`HARBOR_DEV_CATALOG_URL`,
  closed loopback port; fake mode answers 404). *Check for new apps* is visible and clickable, shows
  *Checking…*, then the error in role=status; after a reload the line says "Last check failed: …" and
  "· checked just now". The setup daemon (url null) covers "Catalog updates are off".
- `pnpm dev:ui` `?catalog=error|new|off` viewed in Chromium: each state renders as described.
- `scripts/vm/run-vm-tests.mjs`, `qualify-catalog.mjs`, `lib.mjs`: `node --check` only (they pin the
  box to the seed and assert it; not run — they need the droplet).

Signing removed (local, fake adapter):
- `pnpm lint`, `pnpm typecheck` pass. `pnpm test` 299 passed: bundle tests now cover a zip that does not
  match `catalog.json` (another zip, one flipped byte, one byte short, the `catalog.json` of another
  release) and metadata that is not JSON or breaks the schema; catalog-updates (16) — a stored
  `catalog.json` that no longer parses falls back to the seed (warned once as "damaged") and a bundle
  with a lower serial than that folder replaces it; truncated, another serial, a broken schema or a
  missing `catalog.json` all fall back to the seed and the original bytes back make the folder count
  again; an edit that keeps it valid and naming the same serial still counts (integrity, not trust); a
  bundle whose zip stays wrong is fetched twice and reported as "the app catalog archive does not match
  its catalog.json checksum"; the deadline test now has two steps (`catalog.json` 30 s, `catalog.zip`
  the rest); config — a leftover `catalog.publicKeys` loads and is ignored with a notice.
- `pnpm test:integration` 214 passed + 3 live-Docker skipped (`catalog-updates` starts the daemon with
  a leftover `publicKeys` in its config; a zip with one flipped byte is refused with the checksum
  message, the catalog stays and no folder is written).
- `pnpm catalog:verify tests/fixtures/catalog --quiet` (9 ok), `pnpm catalog:hash --catalog
  tests/fixtures/catalog --check`. `pnpm package` was not re-run here: `scripts/package.mjs` (it still
  fetched and verified the `.sig`) is changed in the same release by a separate edit.
- `pnpm build && pnpm test:e2e` 30 passed. `pnpm openapi -- --check` current (two route descriptions
  regenerated: "newer signed" → "newer").
- harbor-apps (branch `nosign`): `scripts/sign.mjs`, `scripts/check-bundle.mjs` and `keys/` deleted;
  `.github/workflows/ci.yml` is two jobs (verify, release) and parses as YAML; not run on GitHub Actions.

Not verified at that point: the harbor-apps workflow on GitHub Actions, a download from GitHub on a
real box, and an upgrade from 0.27.x picking up the seed — all done live afterwards (see "Live, GitHub +
the test machine (2026-10-12)" below); the 6-hour timer is still unexercised.

Catalog compatibility (decision 159), local only (no UI, route or schema change; e2e not re-run):
- `pnpm lint`, `pnpm typecheck` pass; `pnpm test` 311 passed (new `package-features`: the walk finds 189
  schema paths and values, all baseline; an unrecorded or removed one fails with the "add it to FEATURES"
  / "the format only grows" message; field, `value` and `when` entries and max-over-used; with an injected
  table where `command` arrived in 0.29.0 the bundle stamps `minHarbor: 0.29.0` on that app only, a higher
  declared value wins, `verifyCatalog` fails a declared 0.28.0, and the stamped bundle extracted as a box
  catalog lists the app for Harbor 0.28.0 as unavailable "needs Harbor 0.29.0 or newer" and available for
  0.29.0; `catalog-fetch` extracts a local bundle; that test then used a test key and refused another key, and since
  signing was removed it refuses a zip with one flipped byte with the `catalog.json` checksum message instead);
  `pnpm test:integration` 214 passed + 3 live-Docker skipped; `pnpm openapi -- --check` current.
- `pnpm catalog:verify` on `tests/fixtures/catalog` (9 ok) and on harbor-apps `apps/` (17 ok), every app
  `minHarbor declared=none computed=none`. `pnpm catalog:bundle` on harbor-apps `apps/` (17 apps,
  into a scratch dir): the bundled index.json equals `apps/index.json` as JSON.
- `pnpm catalog:fetch --out <dir>` against GitHub: fails with "could not resolve the latest catalog
  release … (is there a published catalog release on carlosalaniz/harbor-apps?)" — no release exists yet.
  With `HARBOR_CATALOG_BUNDLE` (then with a throwaway key; signing is gone now): 17 packages extracted, `catalog:verify` on them 17 ok, a
  non-empty `--out` refused. `pnpm package --skip-build` the same way (now through `catalog-fetch.mjs`)
  built an archive with the 17-app seed; the archive was deleted afterwards.

The `official-catalog` CI job ran on GitHub Actions after the first harbor-apps release (passed; see the live entry below).

No-signing merged onto the compat-hardened main (decisions 158 + 159), local, fake adapter:
- `pnpm lint`, `pnpm typecheck` pass; `pnpm test` 321 passed (43 files; `catalog-fetch` extracts a local
  bundle without any key, writes no `.sig`, and refuses a zip with one flipped byte: "does not match its
  catalog.json checksum"); `pnpm test:integration` 214 passed + 3 live-Docker skipped; `pnpm build &&
  pnpm test:e2e` 30 passed; `pnpm catalog:verify tests/fixtures/catalog --quiet` (9 ok), `pnpm
  catalog:hash --catalog tests/fixtures/catalog --check`, `pnpm openapi -- --check` current.
- harbor-apps `apps/` (main with the no-signing CI): `catalog:verify` 17 ok; `catalog:bundle` 17 apps
  (no `.sig` written); `HARBOR_CATALOG_BUNDLE=<that dir> pnpm package --skip-build` built the archive with
  `catalog/index.json` (equal to `apps/index.json`) + `catalog.json` (byte-identical to the bundle's), no
  `.sig` anywhere, and `release.json` `catalog` = `{serial, commit, createdAt, source, official: false}`
  (no `publicKey`); the archive was deleted afterwards.
- harbor-apps release notes: the awk that reads `bundle.log` takes the version only from a field that
  starts with `(` and prints "needs Harbor x.y.z+" for `minHarbor=`; checked on sample lines with and
  without version/minHarbor (BSD awk; POSIX only) and on the real bundle log.


Console + presentation only; no engine, route or schema change. Local, fake adapter:
- `pnpm test:e2e` 30 passed: the Excalidraw spec checks the Storage/Access summaries, *How?*, the
  Advanced details (path, website) and the Main address behind *Change* with full URLs; the BentoPDF
  spec formats the vfat stick from the single *Where to keep* list and sees the summary switch to the
  drive; the Jellyfin spec binds its own folder from Advanced and the summary marks it "(not encrypted)".
- `pnpm test` 262 passed (data-folder free space, `sizeHint` through import); `pnpm catalog:verify`
  with 17 `sizeHint`s (hashes refreshed; qualification unchanged — presentation only).
- Viewed in `pnpm dev:ui` at 1280 and 390 px wide.
**Live, GitHub + the test machine (2026-10-12), 0.28.0:** harbor-apps CI ran on GitHub Actions for the first
time (verify 18 s, release 22 s) and published `c1791783123` (17 apps, `catalog.zip` 151844 bytes +
`catalog.json`, no signature). Harbor's own release job then built v0.28.0 with that catalog as the seed
(the `official-catalog` CI job failed once before the first catalog existed, as expected, and passed on
re-run). `pnpm catalog:fetch` on a laptop resolved the tag, checked the zip against `catalog.json`, and
`catalog:verify` loaded all 17. On the test machine: `sudo harbor self-update apply --to 0.28.0` from the
GitHub release; the same 12 containers stayed up throughout ("Up 37 hours" before and after); the seed
in `/opt/harbor/catalog` is `c1791783123` (17 apps + `index.json` + `catalog.json`, no `.sig`) and
`release.json` records it as official. 61 s after start the daemon asked GitHub and logged "app catalog
is up to date" (serial 1791783123). Real download path: the seed's serial was set to 1 by hand and the
daemon restarted; 61 s later it logged "app catalog updated … from 1", wrote
`/var/lib/harbor/catalog/1791783123/` (byte-identical to the seed apart from that serial) and
`current.json`, without a restart. The seed was restored and the download removed; the next check said
up to date again; no error lines; console `/healthz` 200. Not exercised live: the Store's *Check for new
apps* button and `harbor catalog status|refresh` (the box's CLI session had expired and the admin
password is the owner's), an app update arriving through a downloaded catalog (covered by the
integration test), and the 6-hour timer.

**Live, the test machine (2026-10-11):** self-update 0.26.0 → 0.27.0 → 0.27.1 from the GitHub releases,
the same 12 containers running throughout. Driven with Playwright at 1280 and 390 px: with the ext4
USB stick mounted from the page, 0.27.0 made the 14 GB stick Immich's default; 0.27.1 keeps *This
machine* (234 GB free) and lists the stick as a choice. A real Excalidraw install from the page (review
→ operation → ready; HTTP 200; `volumes/` fscrypt v2 AES-256) and a full uninstall, once per version.
0.27.1's review reads "Devices on your home network · http://test-machine.local:18083/" and "This
machine" (0.27.0 said "localhost … this machine only, until you publish"); Immich is no longer
offered the domain Nextcloud uses. Three independent review passes over the 0.27.0 screenshots
produced the nine fixes of decision 157. Not kept in the repo (screenshots show a private LAN).
Left over: Immich's long storage purpose doubles the brackets in "Encrypted, except … (your folder)".

## 3p. Install page fixes (2026-10-11, Harbor 0.27.1, decision 157)

Local: `pnpm test` 262, `pnpm test:integration` 206 (+3 live skipped; new: plan `location.onDrive/
defaultKey` + `notes` vs `warnings`, LAN URL in plans, used domain left out of address options),
`pnpm test:e2e` 30 (review copy, single-place text, drive lines, "Encrypted, except"), catalog and
openapi checks. Live: see 3o.

## 3n. App backups (2026-10-10, Harbor 0.26.0, decisions 149–154)

**Live, the physical test machine + droplet `harbor-test`** ([evidence](evidence/live-2026-10-10-backups/README.md)):
0.20.1 → 0.26.0 and 0.25.0 → 0.26.0 self-updates (existing apps untouched, restic 0.19.1 + rclone 1.75.2
installed by bootstrap). Places Another disk, S3 (SeaweedFS, bucket created at init) and SFTP all ready; a
backup to all three paused the app **2 s**, the next one sent 156 kB; no plaintext marker anywhere at the
places; restore in place brought the marker back and kept the previous copy until deleted. **Cross-machine:**
an app backed up on the droplet was restored on the test machine from the same SFTP place after opening it with the
droplet's recovery key — same SHA-256 of a 3 MB random blob, healthy, kernel-sealed; after a purge it restored
again under a fresh identity. Six defects were found live and fixed before release (evidence README).
**Not verified live:** Proton Drive (needs a real account and a 2FA code), a real cloud S3 provider (SeaweedFS
stood in), the nightly window firing on its own (the schedule math is unit-tested; manual runs exercised the
same worker).

Fake adapter: unit `backups.test.ts` (17, incl. a real-restic round trip when restic is installed), migration v11;
integration `backups.test.ts` (13); e2e 30 (Settings → Backups → place, drawer → back up → restore → delete kept
copy). Counts in PROGRESS.

## 3m. Move between locations (2026-10-06, Harbor 0.25.0, decisions 145–146)

**Live, droplet `harbor-test`** ([evidence](evidence/vm-2026-10-06-move/README.md)): 0.24.0 → 0.25.0
self-update; a CLI install landed sealed by default (decision 130, live); data folder → loop ext4 drive →
back → drive with the same SHA-256 each time, ciphertext names on the drive while locked, old homes
deleted, purge clean. The first build's move back failed on an fscrypt protector name clash and rolled
back correctly (decision 146 fixed it).

Fake adapter: integration `seal.test.ts` (12 tests incl. 4 for move), unit `fscrypt`, e2e 29. Counts in PROGRESS.

## 3m. LAN HTTPS wedged Caddy on a real machine (2026-10-09, Harbor 0.25.1, decision 148)

What was seen and measured on the box (loopback, logged in):

| Check | Before | After `systemctl restart caddy` |
|---|---|---|
| `GET /v1/platform-tools` | 15.04 s | 0.04 s |
| `GET /v1/network/addresses` | 15.02 s | 0.02 s |
| `GET /v1/instances` | 0.05 s | 0.04 s |
| Caddy admin `GET /config/` | no answer in 20 s | 200 in 1 ms |
| A public site through Caddy (`--resolve …:443:127.0.0.1`) | no answer in 10 s | 302 in 0.06 s |

Cause chain from the journals: turning secure addresses on minted the cert into a `tls/` dir that came out
0700 (service `UMask=0077`), Caddy rejected the config (`open …/server.crt: permission denied`), Harbor re-sent it
every minute, and after the fifth reject Caddy's certificate maintenance panicked and the admin endpoint hung.
Fixes (0.25.2) are proved by the fake adapter only (`tests/integration/lan-https.test.ts`); turning secure
addresses on again with Caddy on the real box is still to do after the update.

## 3l. Seal in place, passphrase change, sealed purge (2026-10-06, Harbor 0.24.0, decisions 142–144)

**Live, droplet `harbor-test`** ([evidence](evidence/vm-2026-10-06-seal/README.md)): self-update
0.20.1 → 0.24.0 from a local archive; `harbor install memos --unencrypted`, a 5 MB random marker file,
`harbor seal` → same SHA-256 inside the container, only `…_data-sealed` left, `fscrypt status` sealed +
unlocked, after Stop + Lock the home lists only ciphertext names, Start reopens it; `harbor passphrase`
to an own passphrase (own words once), Lock, unlock with it, back to Harbor's key; remove + reinstall keep
the data; purge failed with EACCES on the first build (container-owned files) and succeeded after
decision 144.

Fake adapter: `pnpm test` (unit) incl. `fscrypt` import-source checks and `rewrapAppHome`;
`pnpm test:integration` incl. `tests/integration/seal.test.ts` (8 tests); `pnpm test:e2e` 29 (drawer
*Change passphrase…* round trip). Counts in PROGRESS.

## 3k. Real-host TODOs, batch 1 (2026-10-06, Harbor 0.23.0, decisions 130–141)

Fake-adapter and unit evidence (live droplet run of the tailnet port and remove/reinstall paths: pending,
see the 0.24.0 section once it exists):

- `pnpm test` 240 passed. `install-location`: `defaultInstallLocation` is `<data>/harbor-apps/<pkg>` only
  for an eligible data-folder candidate, never a drive. `migration`: `initializeState` with
  `FRESH_INSTALL_SETTINGS` writes `appearance.rotation {enabled: true, source: bing, everyHours: 24}`;
  without it the settings table stays empty. `package-text`: `<token>` accepted, control characters
  refused; a `template` renders `postgres://app:<value>@db…`, `encode: url` percent-encodes, the
  prospective model keeps `<<secret:id>>`; zero/two slots, `$`, or `encode` without a template refused;
  `showOnce` refused on operator secrets; `[redis-server, --save, "", …]` accepted (`[""]` still
  refused); `validatePackageFolder` passes `catalog/excalidraw`, finds a repo's `harbor/`, checks the
  Dockerfile in a build context, refuses `build:` in a flat folder and `ports:`.
- `pnpm test:integration` 180 passed + 3 live-Docker skipped. `repair.test.ts`: an install without a
  location carries the "Not encrypted" warning and `home: null`; `presentation.hideFromHome` is the
  default and the operator's `hidden` wins both ways; remove lists "Withdraw … Reinstall publishes it
  again", leaves no rows/Caddy routes/serve entries, reinstall re-publishes the public name (main again)
  and the tailnet one on a fresh port; on the removed app `unexpose --via tailnet` forgets it (a second
  one is NOT_FOUND) and the next reinstall publishes only the domain; an update with `failUp` leaves
  `needs_action` with the "harbor repair" next action, `unexpose` of the domain succeeds in that state,
  `expose` is still refused, Restart plans "Repair …" and brings revision 1 back `installed/running`;
  a container with no network flips runtime away from running and back; a failed restart removes it
  ("removed half-created container … (no network)"); port 80 taken: warn "another program" with Caddy
  down, info "Harbor's public proxy (Caddy)" with it up. `exposure.test.ts`: the tailnet port is in
  range and ≠ the app port, serve targets the app port, a later install never gets that port; a
  pre-0.23 row on the app port is moved by the observer with a `tailnet-moved` notification.
- `pnpm test:e2e` 29 passed (Hide from Home → "1 hidden app" → Show; wallpaper switch on at first start;
  "Basic-auth login for https://draw.example.com/, shown once").
- `pnpm catalog:verify`, `pnpm openapi -- --check` (84 paths, no new route): pass.

## 3l. Security round (2026-10-12, Harbor 0.31.0, decision 165)

A read-only audit by five reviewers (auth/guards, root boundary, packages, secrets/crypto, console/proxies); every
high and medium finding was confirmed against the code before it was fixed. **Developer host only — no live run yet.**

| Fix | Evidence |
|---|---|
| LAN names only from local peers | unit `selfupdate-lan.test.ts` (`isLanPeer`, Caddy `remote_ip` on both LAN routes, `refuseNonLanPeers` drops a public peer) |
| Drives `nosuid,nodev`, no stacking, system disk never removable | unit `device-mount.test.ts` (`mountArgsFor`, `mountedAt`), `host-storage.test.ts` (hotplug SATA system disk, USB swap disk) |
| Git build context on disk | unit `packages-store.test.ts`: a `loot -> <state>` link is refused and the target's 0700/0600 modes stay; inner links out (relative and absolute) refused; integration `git-sources.test.ts` unchanged |
| Recovery words never in `harbor.db` | integration `app-homes.test.ts` reads `operations.result_json` after the install (words absent, API still shows them); unit `migration.test.ts` v11→v12 strips them, `secure_delete` on |
| Login limits | integration `auth.test.ts`: 12 parallel guesses → exactly 5 evaluated; a full global window refuses a fifth stranger while a local client still logs in |
| Password change after a restart | integration `app-homes.test.ts`: the sealed blob opens with the new password, not the old one, and the change unlocks the machine |
| Local CA | integration `lan-ca.test.ts` (real openssl): critical name constraints + pathlen:0, a public address dropped from the leaf, a `bank.example.com` cert signed with the CA's own key fails `openssl verify` (*permitted subtree violation*); an older CA reads `caLimited: false` and replacing it changes fingerprint and key |
| New fixed port on update | integration `permissions.test.ts`: `opensPorts`, Update all skips it, submit without acceptance 409 `PERMISSION_REQUIRED` |
| Stored secrets keep their destination | integration `notifications.test.ts` (ntfy server / webhook url moved → 422), unit `backups.test.ts` (S3 endpoint moved → refused) |
| Relay scope and headers | unit `lan-https.test.ts` (`lanBoundPorts`, `forwardHeaders`); integration `lan-https-ws.test.ts` unchanged |

Gate: lint, typecheck, unit 351, integration 228 + 3 skipped, e2e 35, catalog verify/hash, openapi (103 paths) — all green.
**Not verified live yet:** Caddy's `remote_ip` match from a real public address, a real `nosuid` mount, the CA
replacement with a trusting browser, the fscrypt key file on `/run`.

## 3m. Fresh droplet acceptance + the 0.32.0 round (2026-10-13, Harbor 0.31.0 → 0.32.0, decisions 165–172)

**Live, fresh droplet** (`pnpm test:vm -- --fresh --exposure`, Ubuntu 24.04, archive 0.31.0 built from main):

| Run | Result |
|---|---|
| `vm-2026-10-13T03-57-37` | 16 pass / 8 fail / 1 blocked. **Found a real bug:** while A10 restarted Docker, the observer saw no containers and the lock-guard planned starts for every running sealed app; each failed on the dead socket and left the apps `needs_action` for good (readiness never probed), so B04/B05/B07/B09/B10 refused every exposure. Fixed in `d7dcedc` (guards only act on a tick that sees Docker; a start/stop/restart failing with `DOCKER_UNAVAILABLE` keeps the install state) with tests that fail without it. |
| `vm-2026-10-13T04-22-12` | **22 pass / 2 fail / 1 blocked** (B02/B03 tailnet: no auth key). New **B11 passed**: with LAN mode + Caddy on, a request from this Mac (a public client) with `Host: harbor.local` never reached the console, the box itself still did, and Caddy accepted the `remote_ip` matcher (decision 165). B10/B09 failed on stale runner expectations (decision 127 allows a second public name), fixed in the runner. |
| `vm-2026-10-13T04-44-26` (`--only B04,B05,B10,B09`) | B04, B05 (Let's Encrypt, basic auth) and B10 pass; B09's only complaint was the LAN-mode base URL left by B11 (runner now accepts it). |

**0.32.0 round (developer host, fake adapter):** six items built in separate worktrees, each reviewed by two
adversarial reviewers (correctness, security/regressions) and fixed: 50 review findings, all addressed or rejected
with reasons (details in decisions 167–172). Merged gate: lint, typecheck, unit 476 (+2 skipped), integration 285 +
3 skipped, e2e 38, catalog verify/hash, openapi current. Real-Docker evidence for decision 171 (Docker Desktop
29.2.1, throwaway `hbtest-linkalias-*` resources): a provider resolving `db` reached the consumer's `db` on the link
network while its own was stopped; after re-attaching without the alias, nothing answered. Signing: the real key
signed a local package, and OpenSSL 3 verified it with install.sh's own command. Upgrade jump: state written by
v0.19.1 (schema 8) and v0.22.1 (schema 10) with those releases' own code opens, migrates and works.

**Not verified live yet:** anything of 0.32.0 on a box (it needs the signing rollout first), cookie firewall with
real browsers, HTTPS only through Caddy, SFTP/SMTP against real servers, an old link switching over.

## 3n. App versions, the upstream update bot, safer automatic updates (2026-10-13, Harbor 0.33.0, decisions 174–176)

| What | Evidence |
|---|---|
| Version shown (174) | unit `package-version.test.ts` (manifest wins, main image's appVersion, variant dropped, prerelease kept, null when nothing says); integration `packages.test.ts` (`InstanceSummary.version` before/after an update); e2e: BentoPDF card shows `v2.8.8`, an uploaded app's card `v1.1`, its update review "from v1.1 to v1.2" |
| Tag choice (175) | unit `upstream-tags.test.ts`: same shape only, numeric compare, 0.x levels, databases keep their major, version→date switch refused, lockstep groups, text rewrite, strict `updates.json` |
| Registry reads (175) | `pnpm catalog:upstream check` against the real registries for all 139 harbor-apps packages (read-only, ~100 s): 40 moves, among them **immich 3.2.1 → 3.3.1 (minor, server + machine-learning together, database held)** and **open-webui 0.11.3 → 0.12.0 (major; ollama 0.34.0 → 0.34.4, kept within 0.34)**. A first pass without the guards proposed old date tags (heimdall 2.8.3 → 2021.11.28, tautulli, overseerr) and a Postgres major (librephotos 17 → 18); the guards removed them |
| Smoke on real Docker (175) | Docker Desktop 29.2.1 arm64 (dev loop, not an x86 box): `catalog:upstream apply` FreshRSS 1.30.0 → 1.30.1 on a copy, then `catalog:smoke --base`: install rev 1 healthy, update to rev 2 healthy, fresh install healthy (85 s, nothing left behind). With a broken health path the update rolled back and the result carried Harbor's events and the container log |
| land job (175) | its script, extracted from `updates.yml`, run against a throwaway clone with a stub `gh`: a patch touching another app refused; a patch update committed to main with index.json's revision raised (the result verifies and hashes clean); a major went to `updates/memos`, the refused PR fell back to an issue; a failed smoke opened an issue; ci.yml dispatched on main and on the branch |
| Auto-update gate (176) | integration `auto-update-backup.test.ts`: a failed backup holds the update (notice, not marked tried, no "update available" row); with a working place: backup first, then the update, `app-updated` notice, `updates.autoTried` stored; `auto-updates.test.ts` keeps rollback-not-retried and gains the notices |

Gate: lint, typecheck, unit 491 (+2 skipped), integration 288 + 3 skipped, e2e 38, catalog verify/hash, openapi current.
**On GitHub, after the 0.33.0 release** (harbor-apps `updates.yml`, dry runs: find + try, nothing landed), on
`ubuntu-24.04` runners (Ubuntu 24.04.5 LTS x86_64, Docker 28.0.4):

| Run | App | Result |
|---|---|---|
| 38426325250 | Open WebUI 0.11.3 → 0.12.0 (major; ollama 0.34.0 → 0.34.4) | **passed**: install rev 2 healthy after 102 s; update healthy after 101 s, no rollback; fresh install healthy after 32 s; each still healthy 60 s later |
| 38426325250 | Immich 3.2.1 → 3.3.1 (minor) | failed before Immich ran: ghcr.io answered `toomanyrequests` to Harbor's pull of four images → the try job now pulls each image by digest with retries (logged in to ghcr.io with the job's read-only token) |
| 38427932336 | Immich 3.2.1 → 3.3.1 (minor; database held) | **passed**: install healthy after 37 s; update healthy after 38 s, no rollback; fresh install healthy after 37 s; each still healthy 60 s later |

The first dispatch (38426002364) found a jq scope bug in the find job; fixed in harbor-apps before these runs.
**Not verified yet:** a non-dry run (land: commit, PR, issue, catalog dispatch on GitHub), an automatic update on a box.

## 3o. Local AI: the gpu permission (2026-10-13, Harbor 0.34.0, decision 179)

| What | Evidence |
|---|---|
| Format | unit `gpu.test.ts`: `gpu` accepted with all three decision-163 permissions, unknown values refused; package compose refuses `devices`, `deploy`, `runtime`, `group_add` |
| Render (pure) | unit: NVIDIA device request only; `/dev/dri` + render/video groups (merged after `/dev/net/tun`, deduplicated); nothing for none / toolkit missing / no facts / a service without the grant; a no-restart re-render reproduces the running file |
| Detection | unit, fake host roots: NVIDIA + `nvidia` runtime; NVIDIA + executable hook only (a non-executable one does not count); NVIDIA without toolkit + an nvidia-drm render node (the test machine's layout) = none + `NVIDIA_TOOLKIT_MISSING`; `docker info` failing falls back to the hook; i915 → dri with gids; AMD next to NVIDIA-without-toolkit; nothing; unreadable root; 30 s cache |
| Plans, runtime, DTOs | integration `gpu.test.ts` (fake engine + injected FakeGpu): review lists gpu, `PERMISSION_REQUIRED` until accepted, CPU line; toolkit problem in `InstanceDetail.gpu` and `/v1/system/host`; NVIDIA after the toolkit: Restart writes the device request, `inUse` flips; update adding gpu skipped by update-all and refused without acceptance; dri render |
| Console | e2e decision 179 (fake NVIDIA machine): the review names the card, Install waits for the box, the drawer shows *Graphics card … (in use)*, Settings → Overview shows the card |

Review fixes (2026-10-14, before the release):

| What | Evidence |
|---|---|
| Hook newer than dockerd | unit: a hook installed after dockerd started (ctime vs `/run/docker.pid` + `/proc/<pid>/stat` + btime) is `NVIDIA_DOCKER_RESTART_NEEDED`, also with an unknown start time; one installed before is `nvidia`; the registered runtime wins; with Intel graphics too = dri + the problem. Integration: that problem renders no device request, the event names "Restart Docker" |
| `inUse` = the kind found now | integration: Intel graphics in use, then NVIDIA found → `inUse: false` until Restart switches the file; the toolkit removed again → `inUse: false` |
| Render node only | unit + integration: dri renders `/dev/dri/renderD128:/dev/dri/renderD128` + the node's gid (no `video`, no `card<N>`); the node name survives a no-restart re-render; no node, nothing |
| NVIDIA capabilities and variables | unit: the device request names `compute, utility`; a gpu service refuses `NVIDIA_VISIBLE_DEVICES` / `NVIDIA_DRIVER_CAPABILITIES` / `NVIDIA_MIG_CONFIG_DEVICES` literals and a setting bound to one; other services and `NVIDIA_DISABLE_REQUIRE` stay accepted (all 140 harbor-apps-local-ai packages verify) |
| Adopt with gpu | integration `app-homes.test.ts`: a second harness refuses the adopt with `PERMISSION_REQUIRED` and the home's files, its `resources` and `plans` stay untouched; with `acceptPermissions` it adopts and the install operation succeeds (first end-to-end adopt test: it found the `__home__` row hitting the foreign key before its instance existed; submit now records it with the instance) |
| Wording | unit: `gpuStatusLine` (harbor inspect) and `gpuFact` name the NVIDIA card next to Intel graphics; the console's `gpu-text.ts` for nvidia, dri, dri + toolkit missing, toolkit missing, restart needed, none and a failed check, asking and not |

**Verified live on the test machine** (2026-10-14, RTX 3090, driver 595.99.02, Docker 29.8.1, Harbor 0.34.0 from the signed
release; [docs/evidence/live-gpu-2026-10-14](evidence/live-gpu-2026-10-14/README.md)). Each machine state
gave the expected result:

| Machine state | Result |
|---|---|
| No toolkit | `NVIDIA_TOOLKIT_MISSING`; the CPU install has no device request. The NVIDIA-owned `/dev/dri` node is ignored. |
| Toolkit installed, Docker not restarted | `NVIDIA_DOCKER_RESTART_NEEDED` (the dockerd start-time check works for the service user). |
| Docker restarted | The app showed *found; restart the app*. Restart gave a device request `nvidia` / all / `gpu,compute,utility`, `nvidia-smi` worked in the container, and Ollama ran on `library=CUDA`. |
| Linked Open WebUI | Ollama kept the GPU after the link re-render. A prompt over `http://ollama-link:11434` ran **100% GPU**, 29/29 layers, 255 tokens/s. |

Not covered live: the Intel/AMD path (no such host).

## 3p. App settings (2026-10-14, Harbor 0.34.0, decision 180)

| What | Evidence |
|---|---|
| Format | unit `app-settings.test.ts`: every type accepted; unknown keys, bad types, empty bindings, multi-line strings, bad ids and `$` templates refused by the schema; the validator refuses a default that does not fit (range, integer, type, choice), rules of another type (`min` on boolean, `maxLength` on integer, `choices` on string, `onValue` on string), equal on/off values, duplicate ids, unknown services, a template without `{{value}}`, and a variable already set by compose (with "move that value into the setting's default"), a secret, a link or another setting |
| Render (pure) | unit: defaults when nothing is stored; overrides win; a disallowed override falls back to the default; boolean onValue/offValue and true/false; templates; `$HOME${X}` rendered as `$$HOME$${X}` |
| Plans and submissions | unit: install plan asks every setting + one change line; submissions checked (range, type, choice, one line, ids the plan does not ask about) with `SETTING_INVALID`; configure lines "old -> new" and "(back to the default)", unchanged values skipped; update plan: reset (no longer allowed), new (asked), dropped, default change line; merge/prune for the runner; CLI `--set` parsing; console form helpers |
| End to end (fake engine) | integration `app-settings.test.ts`: install with defaults (no file, defaults in env, DTO); 400 `SETTING_INVALID` for out of range / unknown id / wrong type before any instance exists; install with chosen values (event lines, `settings.json` 0644 with overrides only, env, DTO); configure one value (re-render, change line, file); back to the default removes the override; same value = nothing to change; bad / unknown value refused; Restart keeps values; remove + reinstall keeps them; update resets the narrowed value, drops the removed setting, asks only for the new one and stores it; an unattended update gives the new one its default; purge deletes the file; a package without settings carries none. `backups.test.ts`: `settings.json` is in the cold stage, restore in place puts the backed-up file back, restore on another machine brings it along |
| Override equal to a new default | unit: an update whose default moves onto the operator's value keeps the override (no plan line), the next default change leaves the app at that value; choosing the default on the app page then follows it ("stays 8192, now as the default") |
| Console | e2e decision 180: the review's Options (collapsed, defaults, out-of-range blocks Install with "1 to fix" in the summary, an alert next to the buttons and the section kept open, "2 changed"); the app page lists values with *(default)*; Change… → form (Review disabled until a change, Reset to default) → *Review new settings* shows "Full → Half" and "16384 → 8192 (default)" → Apply → the page shows the new values |

Gate: lint, typecheck, unit 552 (+2 skipped), integration 328 + 3 skipped, e2e 41, `catalog:verify` (fixtures and the
140 harbor-apps-local-ai packages), `catalog:hash --check` (fixtures and harbor-apps-local-ai), `openapi --check`.
**Verified live on the test machine** (same run): six Ollama settings reached the container env at install; `configure --set context-length=16384 --set keep-alive=30m` stored overrides only, re-rendered with the GPU and the link alias kept, `ollama ps` showed context 16384 / 29 min; out-of-choice and out-of-range values refused with `SETTING_INVALID`. Not covered live: the console forms (e2e only).


## 3q. Read-only NVIDIA driver checks (2026-10-14, Harbor 0.34.1, decision 181)

| What | Evidence |
|---|---|
| Card without a driver | unit `gpu.test.ts`, fake host roots: an NVIDIA VGA controller (class 0x030000) or 3D controller (0x030200) under `/sys/bus/pci/devices` with no `/proc/driver/nvidia/version` = none + `NVIDIA_DRIVER_MISSING`, "NVIDIA graphics card", also with the toolkit registered, bound to nouveau, and with the libraries installed (never "reboot"; worded "installed but not running" with the restart / Secure Boot step, never the install advice); a card bound to `vfio-pci` or `pci-stub` (handed to a VM) = no card, a second unbound one still counts; the HDMI audio function (0x0403) and other vendors alone = no card |
| Versions | unit: `parseNvidiaDriverVersion` reads the proprietary ("Kernel Module  550.163.01"), open x86_64 ("Open Kernel Module for x86_64  595.99.02") and aarch64 wording; every installed `libnvidia-ml.so.<v>` is read (numeric order: 595.100.1 > 595.99.02), also from /usr/lib64; `libraryVersion` = the running one's when installed, else the newest |
| Reboot / too old | unit: running 550 with only 595 installed = `NVIDIA_REBOOT_NEEDED`; running 595.99.02 with its library next to 610.1.1 or 550 = usable, no reboot claim; installed version unknown = no reboot claim (usable with the toolkit); 470 with the toolkit = `kind: nvidia` + the `NVIDIA_DRIVER_TOO_OLD` note (still handed over); 525.60.13 usable with no note |
| Order | unit: no driver before reboot; reboot before too old (470 running, 595 installed); too old without the toolkit = `NVIDIA_TOOLKIT_MISSING`; a working driver then `NVIDIA_TOOLKIT_MISSING` with both versions; Intel graphics next to a blocking driver problem = dri + that problem, next to a too-old usable card = nvidia + the note |
| Wording | unit: plan lines, `harbor gpu`/plan GPU fact ("(driver 595.99.02, ready for apps)"), `harbor inspect` ("(driver 595.99.02, in use)"), console machine/app/review text for each new problem and with unknown versions; no version next to a working card, the reboot problem names both versions; a pending reboot with the device request still rendered = "(in use), but the machine has not restarted…" |
| End to end (fake engine) | integration `gpu.test.ts`: each blocking driver problem (missing, installed but not loaded, reboot) reaches `InstanceDetail.gpu` and `GET /v1/system/host` with its versions, a Restart renders no device request and its event names the step; a usable card with a driver version renders the NVIDIA device request, `inUse: true`, and the install plan's `gpu` carries the versions; a reboot pending after the card was handed over = `inUse: true` until a Restart re-renders without it; a 470 driver keeps the device request, with the note in the Restart event |
| Console | e2e decision 179 (fake NVIDIA machine, driver 595.99.02): the drawer shows *NVIDIA GeForce RTX 3090 (driver 595.99.02, in use)*, Settings → Overview *… (driver 595.99.02)*; the review still reads *This machine has an NVIDIA GeForce RTX 3090: the app uses it.* |

Gate: lint, typecheck, unit 568 (+2 skipped), integration 331 + 3 skipped, e2e 41, catalog verify/hash (fixtures), openapi current (no new route).
**Live on the test machine** (2026-10-14, self-updated 0.34.0 → 0.34.1 from the signed release, RTX 3090, driver 595.99.02
open, toolkit 1.20.1). The `harbor` service user reads `/sys/bus/pci/devices/*` (it found `0000:0a:00.0` class
0x030000 and ignored the audio function 0x040300), `libnvidia-ml.so.595.99.02` and `/proc/driver/nvidia/version`.

| Check | Output |
|---|---|
| `harbor gpu` | *NVIDIA GeForce RTX 3090 (driver 595.99.02, ready for apps)* |
| `harbor gpu --json` | `driverVersion` = `libraryVersion` = `595.99.02`, no problem |
| `harbor inspect ollama-gpu` | *NVIDIA GeForce RTX 3090 (driver 595.99.02, in use)*; the running app was not re-rendered by the update |

The three problem states are not reproduced live. They need a driver removed, an unrebooted update or a pre-525 driver.

## 3r. ComfyUI: image generation on the graphics card, linked from Open WebUI (2026-10-14, harbor-apps, decision 182)

No Harbor change: the harbor-apps packages `comfyui` revision 1, `open-webui` revision 5 and `open-webui-shared`
revision 2 (branch `comfyui`). `pnpm catalog:verify` passes on all 141 packages, and `catalog:hash --check` and
`catalog:plan` (comfyui and open-webui at 0.34.0, open-webui-shared at the 0.28.0 default, which already accepts
optional links) also pass.

**Verified live on the test machine** (RTX 3090, driver 595.99.02, Harbor 0.34.1; uploaded under test ids;
[docs/evidence/live-comfyui-2026-10-14](evidence/live-comfyui-2026-10-14/README.md)):

| What | Result |
|---|---|
| Install with gpu | device request for the RTX 3090; `Device: cuda:0 NVIDIA GeForce RTX 3090`, ComfyUI 0.40.0, healthy at `/system_stats` after 10 attempts |
| No card (same image, no `--gpus`) | the image's own start exits (`Found no NVIDIA driver`); the package's command starts it on `Device: cpu`, healthy in about 20 s |
| Model download | the Manager's install queue put SDXL base (6.94 GB) in `models/checkpoints/SDXL` |
| Link added later | `configure --link comfyui=…` on an Open WebUI that already ran: the network was created and ComfyUI was attached live (not restarted); the address answers from Open WebUI |
| Link at install | a fresh Open WebUI starts with the ComfyUI address, the node map, 1024x1024 and 25 steps; after the three README steps, `POST /api/v1/images/generations` returned a 1024 x 1024 PNG in 16.2 s (14.2 s warm) at 100 % GPU |
| Update | revision 1 → 2 kept models and outputs, re-attached both link networks, ran the new image's ComfyUI |

Not covered live: the chat's Image button in a browser (it calls the same route), FLUX workflows.

### Run vm-2026-09-14T17-27-18 (fresh VM) — FAILED at A01, fixed

Bootstrap #1 on the fresh VM passed (Docker 29.8.0 / Compose 5.5.1 installed, all listeners loopback-only, CLI login).
Bootstrap #2 (re-run with `--with-tools`) failed: `EEXIST /opt/harbor/node_modules/.bin` because Node's `cpSync`
cannot overwrite existing symlinks. Fixed in `replaceReleaseFiles` (remove each release entry before copying;
unit test `tests/unit/bootstrap-files.test.ts`). Evidence: `docs/evidence/vm-2026-09-14T17-27-18/`.

Run **vm-2026-09-14T18-40-00** (2026-09-14T18:40:00.762Z → 2026-09-14T18:54:00.303Z). Full table with notes: `docs/evidence/vm-2026-09-14T18-40-00/report.md`; details: `report.json`.
Result counts: 16 pass.

| ID | Test | Result | Evidence notes |
|---|---|---|---|
| A01 | Clean VM bootstrap without Node/npm; re-run preserves identity/admin/app state | **PASS** | VM rebuilt to a fresh image before this run<br>fixture: Cockpit pre-installed from Ubuntu repos before bootstrap (tests binding an existing tool)<br>Docker 29.8.0 / Compose 5.5.1 installed by bootstrap; Node v24.12.0 bundled<br>bootstrap re-run kept installation id and administrator |
| A02 | CLI and UI show three real pinned packages; invalid package hash/schema rejected before effects | **PASS** | tampered compose.yaml -> catalog unavailable + plan 422 INVALID_PACKAGE, zero Docker effects |
| A03 | Excalidraw + BentoPDF coexist; representative browser actions; installing B does not recreate A | **PASS** | Excalidraw rectangle drawn and exported as PNG (download)<br>BentoPDF merged two PDFs into a 2-page PDF (download)<br>Excalidraw container ids/creation times unchanged by BentoPDF install |
| A04 | Second Excalidraw has distinct project/network/ports; a fourth supported-profile package needs no engine branch | **PASS** | second Excalidraw: distinct UUID, project network and host port<br>fourth package (package files + index only) installed and answered; engine untouched |
| A05 | Occupied port/name or conflicting foreign resource fails safely; no foreign listener/container is stopped | **PASS** | sentinel container occupies 127.0.0.1:18084; planner skipped it<br>duplicate name -> 409 NAME_CONFLICT<br>sentinel still running with the same id |
| A06 | Refresh, logout, CLI disconnect and duplicate submission do not cancel/duplicate an accepted operation | **PASS** | same key -> same operation id; different key on consumed plan -> 409 IDEMPOTENCY_CONFLICT<br>UI reload required login, then showed the single accepted instance |
| A07 | Expired/stale plan and reused key with different request are rejected; same request returns original | **PASS** | stale plan (generation changed) -> 409 STATE_CHANGED<br>reused key with different plan -> 409 IDEMPOTENCY_CONFLICT; same request -> original operation<br>plan expiry (15 min) is covered by tests/integration/install.test.ts with a controlled clock |
| A08 | Stop/start/remove acts on one instance only; retains persistence; tools and sentinel unchanged | **PASS** | stop/start/remove on pdf-b left Excalidraw, Portainer and the sentinel untouched<br>pdf-b retained with its name and port allocation |
| A11 | n8n/PostgreSQL installs; owner setup and credentialed workflow execution; two copies have separate volumes/keys | **PASS** | owner created through the n8n setup form (synthetic credentials)<br>credential + workflow created via n8n REST (as the browser does); manual execution status success; fixture saw credentialed call: true<br>second n8n: separate volumes and different generated keys; no PostgreSQL port published<br>Excalidraw still answers |
| A12 | Remove/reinstall the exact n8n instance preserves workflow and credential; missing volume blocks without replacement | **PASS** | remove retained the database volume (same creation time/token) and keys; reinstall reused the exact port and key<br>same owner login, stored workflow and credential worked after reinstall (execution success, fixture credentialed hit true)<br>deleted volume of the second instance -> reinstall needs_action DATA_MISSING, no replacement volume, instance stays retained |
| A10 | Failed/interrupted install shows needs_action, retains scope, no blind replay; Docker unavailable is not healthy | **PASS** | install completed (failed) before the restart took effect; interruption semantics are covered by tests/integration/lifecycle.test.ts<br>Docker stopped -> Harbor stayed active, system docker.available=false, instances unavailable/unknown (none healthy), plan -> 503 DOCKER_UNAVAILABLE; Docker started -> healthy again |
| A13 | UI login/logout, bearer auth, Host/Origin/content type controls; no secrets in DTOs | **PASS** | 401/403/422/400 controls verified over the tunnel<br>no secret values or bearer tokens in DTOs or journal<br>browser: short sessions live in memory only; a remembered browser keeps its 30-day token in localStorage (revoked on logout); logout revokes the token<br>login rate limiting (429) is covered by tests/integration/auth.test.ts to avoid locking this run out |
| A14 | Cockpit and Portainer bootstrapped with approval; onboarding works; real Open links; absent/external tools honest | **PASS** | Cockpit external (pre-installed fixture bound without reconfiguring its listener): login with an OS account succeeded<br>Portainer managed: card showed setup_required before; first-run admin created in its own form with the setup token from the container log; card now installed (admin check HTTP 204)<br>tools absent before --with-tools were shown as not_installed with no fake link (A01 evidence)<br>binding a managed tool is rejected (undefined) |
| A09 | Daemon restart leaves apps running; host reboot returns desired-running apps; intentional stop stays stopped | **PASS** | daemon restart: container ids/creation unchanged; UI recovered after login<br>host reboot (2026-09-14 18:40:29 -> 2026-09-14 18:53:02): desired-running apps healthy again, excalidraw-2 stayed stopped |
| A15 | Package traversal/aliases/duplicate keys/interpolation/undeclared mounts/privileges rejected; malformed API bodies never execute | **PASS** | malformed/oversized/invalid API bodies -> 4xx with zero Docker effects<br>package with privileged/alias/interpolation/bind mount -> unavailable in catalog, plan rejected<br>full parser/schema negative matrix: tests/unit/yaml.test.ts, manifest.test.ts |
| A16 | Build artifact installs and reproduces the full section-1 demo with recorded results | **PASS** | run started from a rebuilt VM |

Evidence files: `A02-ui-catalog.png`, `A03-bentopdf-merge.png`, `A03-bentopdf-merged.pdf`, `A03-excalidraw-drawing.png`, `A03-excalidraw-export.png`, `A06-ui-after-relogin.png`, `A09-ui-after-daemon-restart.png`, `A11-n8n-after-owner-setup.png`, `A12-n8n-after-reinstall.png`, `A14-cockpit-after-login.png`, `A14-harbor-tools-cards.png`, `A14-portainer-after-onboarding.png`, `bootstrap-1.log`, `bootstrap-2.log`, `fixture-a.pdf`, `fixture-b.pdf`.

### Exposure runs (branch `exposure`)

Run **vm-2026-09-14T23-19-02** (fresh VM, `--fresh --exposure`): 23 checks, A01–A16 all passed again (with the console groundwork), B01/B05/B07 passed; B04, B09 and B10 failed for runner reasons only (a leftover placeholder call before the real `expose`, a state cascade from B04, an SSH banner-exchange timeout). B02/B03 (tailnet) blocked: no Tailscale auth key available. Report: `docs/evidence/vm-2026-09-14T23-19-02/report.md`.

| ID | Test | Result | Evidence notes |
|---|---|---|---|
| A01 | Clean VM bootstrap without Node/npm; re-run preserves identity/admin/app state | **PASS** | VM rebuilt to a fresh image before this run<br>fixture: Cockpit pre-installed from Ubuntu repos before bootstrap (tests binding an existing tool)<br>Docker 29.8.0 / Compose 5.5.1 installed by bootstrap; Node v24.12.0 bundled<br>bootstrap re-run kept installation id and administrator |
| A02 | CLI and UI show three real pinned packages; invalid package hash/schema rejected before effects | **PASS** | tampered compose.yaml -> catalog unavailable + plan 422 INVALID_PACKAGE, zero Docker effects |
| A03 | Excalidraw + BentoPDF coexist; representative browser actions; installing B does not recreate A | **PASS** | Excalidraw rectangle drawn and exported as PNG (download)<br>BentoPDF merged two PDFs into a 2-page PDF (download)<br>Excalidraw container ids/creation times unchanged by BentoPDF install |
| A04 | Second Excalidraw has distinct project/network/ports; a fourth supported-profile package needs no engine branch | **PASS** | second Excalidraw: distinct UUID, project network and host port<br>fourth package (package files + index only) installed and answered; engine untouched |
| A05 | Occupied port/name or conflicting foreign resource fails safely; no foreign listener/container is stopped | **PASS** | sentinel container occupies 127.0.0.1:18084; planner skipped it<br>duplicate name -> 409 NAME_CONFLICT<br>sentinel still running with the same id |
| A06 | Refresh, logout, CLI disconnect and duplicate submission do not cancel/duplicate an accepted operation | **PASS** | same key -> same operation id; different key on consumed plan -> 409 IDEMPOTENCY_CONFLICT<br>UI reload required login, then showed the single accepted instance |
| A07 | Expired/stale plan and reused key with different request are rejected; same request returns original | **PASS** | stale plan (generation changed) -> 409 STATE_CHANGED<br>reused key with different plan -> 409 IDEMPOTENCY_CONFLICT; same request -> original operation<br>plan expiry (15 min) is covered by tests/integration/install.test.ts with a controlled clock |
| A08 | Stop/start/remove acts on one instance only; retains persistence; tools and sentinel unchanged | **PASS** | stop/start/remove on pdf-b left Excalidraw, Portainer and the sentinel untouched<br>pdf-b retained with its name and port allocation |
| A11 | n8n/PostgreSQL installs; owner setup and credentialed workflow execution; two copies have separate volumes/keys | **PASS** | owner created through the n8n setup form (synthetic credentials)<br>credential + workflow created via n8n REST (as the browser does); manual execution status success; fixture saw credentialed call: true<br>second n8n: separate volumes and different generated keys; no PostgreSQL port published<br>Excalidraw still answers |
| A12 | Remove/reinstall the exact n8n instance preserves workflow and credential; missing volume blocks without replacement | **PASS** | remove retained the database volume (same creation time/token) and keys; reinstall reused the exact port and key<br>same owner login, stored workflow and credential worked after reinstall (execution success, fixture credentialed hit true)<br>deleted volume of the second instance -> reinstall needs_action DATA_MISSING, no replacement volume, instance stays retained |
| A10 | Failed/interrupted install shows needs_action, retains scope, no blind replay; Docker unavailable is not healthy | **PASS** | install completed (failed) before the restart took effect; interruption semantics are covered by tests/integration/lifecycle.test.ts<br>Docker stopped -> Harbor stayed active, system docker.available=false, instances unavailable/unknown (none healthy), plan -> 503 DOCKER_UNAVAILABLE; Docker started -> healthy again |
| A13 | UI login/logout, bearer auth, Host/Origin/content type controls; no secrets in DTOs | **PASS** | 401/403/422/400 controls verified over the tunnel<br>no secret values or bearer tokens in DTOs or journal<br>browser: short sessions live in memory only; a remembered browser keeps its 30-day token in localStorage (revoked on logout); logout revokes the token<br>login rate limiting (429) is covered by tests/integration/auth.test.ts to avoid locking this run out |
| A14 | Cockpit and Portainer bootstrapped with approval; onboarding works; real Open links; absent/external tools honest | **PASS** | Cockpit external (pre-installed fixture bound without reconfiguring its listener): login with an OS account succeeded<br>Portainer managed: card showed setup_required before; first-run admin created in its own form with the setup token from the container log; card now installed (admin check HTTP 204)<br>tools absent before --with-tools were shown as not_installed with no fake link (A01 evidence)<br>binding a managed tool is rejected (undefined) |
| B01 | Exposure providers bootstrapped with approval; tool cards honest; re-run idempotent | **PASS** | proxy: installed/reachable<br>tailscale: setup_required/unreachable — Installed but not logged in (state NeedsLogin). Run: sudo tailscale up  (then approve the printed login URL).<br>bootstrap re-run with providers succeeded (idempotent) |
| B04 | Public exposure of n8n as primary: HTTPS via Let's Encrypt, owner login and workflow through the public URL | **FAIL** | harbor plan expose 2ebfc7c8-21c1-4973-9170-6fc33b4b9e8b exited 2:  {
| B05 | Public exposure of BentoPDF with basic protection: 401 without credentials, merge works with them | **PASS** | https://harbor-pdf-mu1vmmc3.example.net/: 401 without credentials, 200 with; merge in the browser produced a 2-page PDF<br>credentials appeared once in the operation result and not in later DTOs |
| B07 | Provider down: exposures degrade, apps stay fine on loopback; recovery | **PASS** | caddy stopped -> public addresses degraded with a reason, loopback app still 200; caddy started -> active again |
| B10 | Negative: invalid hostname, duplicate hostname, unknown provider state → clear errors, no partial config | **FAIL** | harbor list exited 255: Connection timed out during banner exchange
| B02 | Tailnet exposure of Excalidraw (same port) and B03 Harbor UI on the tailnet | **BLOCKED** | BLOCKED: Tailscale node not enrolled/HTTPS-enabled on the VM (setup_required: Installed but not logged in (state NeedsLogin). Run: sudo tailscale up  (then approve the printed login URL).). Provide HARBOR_TS_AUTHKEY (a tailnet auth key) and enable MagicDNS+HTTPS in the admin console to run B02/B03 live. Engine behaviour is covered by tests/integration/exposure.test.ts. |
| A09 | Daemon restart leaves apps running; host reboot returns desired-running apps; intentional stop stays stopped | **PASS** | daemon restart: container ids/creation unchanged; UI recovered after login<br>host reboot (2026-09-14 23:19:26 -> 2026-09-14 23:32:53): desired-running apps healthy again, excalidraw-2 stayed stopped |
| B09 | Reconfigure primary back to loopback; n8n works locally again; unexpose withdraws routes | **FAIL** | harbor primary 2ebfc7c8-21c1-4973-9170-6fc33b4b9e8b loopback --yes exited 3:  {
| A15 | Package traversal/aliases/duplicate keys/interpolation/undeclared mounts/privileges rejected; malformed API bodies never execute | **PASS** | malformed/oversized/invalid API bodies -> 4xx with zero Docker effects<br>package with privileged/alias/interpolation/bind mount -> unavailable in catalog, plan rejected<br>full parser/schema negative matrix: tests/unit/yaml.test.ts, manifest.test.ts |
| A16 | Build artifact installs and reproduces the full section-1 demo with recorded results | **PASS** | run started from a rebuilt VM |

Run **vm-2026-09-14T23-36-24** (`--only B04,B05,B07,B10,B09` on the same host after the runner fixes): B04 (public n8n as primary over a real Let's Encrypt certificate, owner login and workflow through the public URL), B05 (BentoPDF behind basic auth), B07 (Caddy stopped → degraded, loopback fine → recovered) and B09 (primary back to loopback, routes withdrawn) **passed**. B10 failed because BentoPDF was still published from B05; the step now uses unpublished instances and re-runs with the final fresh run. Report: `docs/evidence/vm-2026-09-14T23-36-24/report.md`.

| ID | Test | Result | Evidence notes |
|---|---|---|---|
| B04 | Public exposure of n8n as primary: HTTPS via Let's Encrypt, owner login and workflow through the public URL | **PASS** | n8n published at https://harbor-n8n-mu1vtjer.example.net/ (active); certificate: issuer=C = US, O = Let's Encrypt, CN = YE2<br>primary switched to public: N8N_EDITOR_BASE_URL: "https://harbor-n8n-mu1vtjer.example.net/" \|       WEBHOOK_URL: "https://harbor-n8n-mu1vtjer.example.net/"<br>owner login + credentialed workflow through the public URL: success |
| B05 | Public exposure of BentoPDF with basic protection: 401 without credentials, merge works with them | **PASS** | https://harbor-pdf-mu1vu790.example.net/: 401 without credentials, 200 with; merge in the browser produced a 2-page PDF<br>credentials appeared once in the operation result and not in later DTOs |
| B07 | Provider down: exposures degrade, apps stay fine on loopback; recovery | **PASS** | caddy stopped -> public addresses degraded with a reason, loopback app still 200; caddy started -> active again |
| B10 | Negative: invalid hostname, duplicate hostname, unknown provider state → clear errors, no partial config | **FAIL** | harbor expose 546ed117-61b5-47fc-8d22-d6d517e042d5 --via public --host harbor-dup-mu1vv2c4.example.net --protect none --yes exited 3:  {
| B09 | Reconfigure primary back to loopback; n8n works locally again; unexpose withdraws routes | **PASS** | primary back to loopback: base URL env re-rendered, workflow ran locally<br>unexpose removed Caddy routes (2 -> 0) |

### Final run vm-2026-09-15T01-01-08 (fresh VM, console + 17-package catalog + exposure) — 22 pass, 1 blocked, 0 fail

`pnpm test:vm -- --fresh --exposure` on a freshly rebuilt Ubuntu 24.04.4 x86-64 droplet with the delivered archive: **A01–A16 all passed**, B01/B04/B05/B07/B09/B10 passed (public path over real DNS and Let's Encrypt, provider outage and recovery, primary switching, negative cases), B02/B03 blocked (tailnet: no Tailscale auth key). Report: `docs/evidence/vm-2026-09-15T01-01-08/report.md`; details: `report.json`.

| ID | Test | Result | Evidence notes |
|---|---|---|---|
| A01 | Clean VM bootstrap without Node/npm; re-run preserves identity/admin/app state | **PASS** | VM rebuilt to a fresh image before this run<br>fixture: Cockpit pre-installed from Ubuntu repos before bootstrap (tests binding an existing tool)<br>Docker 29.8.0 / Compose 5.5.1 installed by bootstrap; Node v24.12.0 bundled<br>bootstrap re-run kept installation id and administrator |
| A02 | CLI and UI show the real pinned catalog (incl. the three demo packages); invalid package hash/schema rejected before effects | **PASS** | tampered compose.yaml -> catalog unavailable + plan 422 INVALID_PACKAGE, zero Docker effects |
| A03 | Excalidraw + BentoPDF coexist; representative browser actions; installing B does not recreate A | **PASS** | Excalidraw rectangle drawn and exported as PNG (download)<br>BentoPDF merged two PDFs into a 2-page PDF (download)<br>Excalidraw container ids/creation times unchanged by BentoPDF install |
| A04 | Second Excalidraw has distinct project/network/ports; a fourth supported-profile package needs no engine branch | **PASS** | second Excalidraw: distinct UUID, project network and host port<br>fourth package (package files + index only) installed and answered; engine untouched |
| A05 | Occupied port/name or conflicting foreign resource fails safely; no foreign listener/container is stopped | **PASS** | sentinel container occupies 127.0.0.1:18084; planner skipped it<br>duplicate name -> 409 NAME_CONFLICT<br>sentinel still running with the same id |
| A06 | Refresh, logout, CLI disconnect and duplicate submission do not cancel/duplicate an accepted operation | **PASS** | same key -> same operation id; different key on consumed plan -> 409 IDEMPOTENCY_CONFLICT<br>UI reload required login, then showed the single accepted instance |
| A07 | Expired/stale plan and reused key with different request are rejected; same request returns original | **PASS** | stale plan (generation changed) -> 409 STATE_CHANGED<br>reused key with different plan -> 409 IDEMPOTENCY_CONFLICT; same request -> original operation<br>plan expiry (15 min) is covered by tests/integration/install.test.ts with a controlled clock |
| A08 | Stop/start/remove acts on one instance only; retains persistence; tools and sentinel unchanged | **PASS** | stop/start/remove on pdf-b left Excalidraw, Portainer and the sentinel untouched<br>pdf-b retained with its name and port allocation |
| A11 | n8n/PostgreSQL installs; owner setup and credentialed workflow execution; two copies have separate volumes/keys | **PASS** | owner created through the n8n setup form (synthetic credentials)<br>credential + workflow created via n8n REST (as the browser does); manual execution status success; fixture saw credentialed call: true<br>second n8n: separate volumes and different generated keys; no PostgreSQL port published<br>Excalidraw still answers |
| A12 | Remove/reinstall the exact n8n instance preserves workflow and credential; missing volume blocks without replacement | **PASS** | remove retained the database volume (same creation time/token) and keys; reinstall reused the exact port and key<br>same owner login, stored workflow and credential worked after reinstall (execution success, fixture credentialed hit true)<br>deleted volume of the second instance -> reinstall needs_action DATA_MISSING, no replacement volume, instance stays retained |
| A10 | Failed/interrupted install shows needs_action, retains scope, no blind replay; Docker unavailable is not healthy | **PASS** | install completed (failed) before the restart took effect; interruption semantics are covered by tests/integration/lifecycle.test.ts<br>Docker stopped -> Harbor stayed active, system docker.available=false, instances unavailable/unknown (none healthy), plan -> 503 DOCKER_UNAVAILABLE; Docker started -> healthy again |
| A13 | UI login/logout, bearer auth, Host/Origin/content type controls; no secrets in DTOs | **PASS** | 401/403/422/400 controls verified over the tunnel<br>no secret values or bearer tokens in DTOs or journal<br>browser: short sessions live in memory only; a remembered browser keeps its 30-day token in localStorage (revoked on logout); logout revokes the token<br>login rate limiting (429) is covered by tests/integration/auth.test.ts to avoid locking this run out |
| A14 | Cockpit and Portainer bootstrapped with approval; onboarding works; real Open links; absent/external tools honest | **PASS** | Cockpit external (pre-installed fixture bound without reconfiguring its listener): login with an OS account succeeded<br>Portainer managed: card showed setup_required before; first-run admin created in its own form with the setup token from the container log; card now installed (admin check HTTP 204)<br>tools absent before --with-tools were shown as not_installed with no fake link (A01 evidence)<br>binding a managed tool is rejected (undefined) |
| B01 | Exposure providers bootstrapped with approval; tool cards honest; re-run idempotent | **PASS** | proxy: installed/reachable<br>tailscale: setup_required/unreachable — Installed but not logged in (state NeedsLogin). Run: sudo tailscale up  (then approve the printed login URL).<br>bootstrap re-run with providers succeeded (idempotent) |
| B04 | Public exposure of n8n as primary: HTTPS via Let's Encrypt, owner login and workflow through the public URL | **PASS** | n8n published at https://harbor-n8n-mu1zalzb.example.net/ (active); certificate: issuer=C = US, O = Let's Encrypt, CN = YE1<br>primary switched to public: N8N_EDITOR_BASE_URL: "https://harbor-n8n-mu1zalzb.example.net/" \|       WEBHOOK_URL: "https://harbor-n8n-mu1zalzb.example.net/"<br>owner login + credentialed workflow through the public URL: success |
| B05 | Public exposure of BentoPDF with basic protection: 401 without credentials, merge works with them | **PASS** | https://harbor-pdf-mu1zbf9a.example.net/: 401 without credentials, 200 with; merge in the browser produced a 2-page PDF<br>credentials appeared once in the operation result and not in later DTOs |
| B07 | Provider down: exposures degrade, apps stay fine on loopback; recovery | **PASS** | caddy stopped -> public addresses degraded with a reason, loopback app still 200; caddy started -> active again |
| B10 | Negative: invalid hostname, duplicate hostname, unknown provider state → clear errors, no partial config | **PASS** | invalid hostname -> INVALID_REQUEST; duplicate hostname -> NAME_CONFLICT; second public exposure of the same endpoint -> INVALID_STATE; exactly one route was added |
| B02 | Tailnet exposure of Excalidraw (same port) and B03 Harbor UI on the tailnet | **BLOCKED** | BLOCKED: Tailscale node not enrolled/HTTPS-enabled on the VM (setup_required: Installed but not logged in (state NeedsLogin). Run: sudo tailscale up  (then approve the printed login URL).). Provide HARBOR_TS_AUTHKEY (a tailnet auth key) and enable MagicDNS+HTTPS in the admin console to run B02/B03 live. Engine behaviour is covered by tests/integration/exposure.test.ts. |
| A09 | Daemon restart leaves apps running; host reboot returns desired-running apps; intentional stop stays stopped | **PASS** | daemon restart: container ids/creation unchanged; UI recovered after login<br>host reboot (2026-09-15 01:01:38 -> 2026-09-15 01:16:29): desired-running apps healthy again, excalidraw-2 stayed stopped |
| B09 | Reconfigure primary back to loopback; n8n works locally again; unexpose withdraws routes | **PASS** | primary back to loopback: base URL env re-rendered, workflow ran locally<br>unexpose removed Caddy routes (2 -> 0) |
| A15 | Package traversal/aliases/duplicate keys/interpolation/undeclared mounts/privileges rejected; malformed API bodies never execute | **PASS** | malformed/oversized/invalid API bodies -> 4xx with zero Docker effects<br>package with privileged/alias/interpolation/bind mount -> unavailable in catalog, plan rejected<br>full parser/schema negative matrix: tests/unit/yaml.test.ts, manifest.test.ts |
| A16 | Build artifact installs and reproduces the full section-1 demo with recorded results | **PASS** | run started from a rebuilt VM |

Evidence files: `A02-ui-catalog.png`, `A03-bentopdf-merge.png`, `A03-bentopdf-merged.pdf`, `A03-excalidraw-drawing.png`, `A03-excalidraw-export.png`, `A06-ui-after-relogin.png`, `A09-ui-after-daemon-restart.png`, `A11-n8n-after-owner-setup.png`, `A12-n8n-after-reinstall.png`, `A14-cockpit-after-login.png`, `A14-harbor-tools-cards.png`, `A14-portainer-after-onboarding.png`, `B04-n8n-public.png`, `B05-merged-public.pdf`, `bootstrap-1.log`, `bootstrap-2.log`, `bootstrap-3-exposure-rerun.log`, `fixture-a.pdf`, `fixture-b.pdf`.

### Tailnet enrollment with a real auth key (runs vm-2026-09-15T03-53-52 and vm-2026-09-15T03-57-13)

Carlos provided a tailnet auth key on 2026-09-15 (kept only in the git-ignored `.env.vm.local`, fed to bootstrap over stdin). Run 12 found two bootstrap bugs (decision 45): the key was handed to the Tailscale CLI as `--auth-key=env:TS_AUTHKEY`, which the CLI took literally ("invalid key: unable to validate API key"), and the failed tool step left the daemon stopped after the release update. Both fixed; run 13 (`--only B01,B02` on the same host): **B01 passed** and the node is enrolled as `harbor-test.<tailnet>.ts.net`; B02/B03 were still BLOCKED then with the exact reason from the tool card: HTTPS certificates not enabled for the tailnet. After Carlos enabled MagicDNS + HTTPS, run **vm-2026-09-15T04-20-57** (`--only B02`): **B02/B03 PASSED** — Excalidraw published at `https://harbor-test.<tailnet>.ts.net:18080/` (same port as loopback) answered HTTP 200 over the tailnet name with a tailnet certificate, and the Harbor console was published at `https://harbor-test.<tailnet>.ts.net/`; both withdrawn again by the step. Reachability was verified from the node itself (no second tailnet device in the run). Reports: `docs/evidence/vm-2026-09-15T03-57-13/report.md`, `docs/evidence/vm-2026-09-15T04-20-57/report.md`.

### Settings for humans (v0.3.0, 2026-09-15)

Password change, Tailscale login/logout, host storage and the folder picker are covered by `tests/integration/settings.test.ts` (fake Tailscale, real filesystem under a temporary data folder) and two Playwright tests (picker-driven install, settings flows). Live on the droplet after re-bootstrap from the `v0.3.0` archive: `harbor storage` reports the data folder `/srv/harbor` as ready and one system disk; the Tailscale card reports the enrolled node with MagicDNS and HTTPS enabled; the console's Remote access, Storage and Home pages were opened through an SSH tunnel (screenshots kept out of the repo). Found and fixed live: the systemd unit's `ProtectSystem=strict` made `/srv/harbor` read-only for the daemon until `ReadWritePaths` included it, and the service's private `/tmp` and bind mounts appeared as extra "disks" until mounts were deduplicated by device.

### v0.4.0: full uninstall, domains wizard, palette (2026-09-15)

Covered by `tests/integration/purge-domains.test.ts` (purge deletes only Harbor-created volumes, keeps the operator's folders, frees name and ports, skips a foreign volume; domains lifecycle with a fake resolver; wallpaper upload/serve/remove) and Playwright (typed-confirmation uninstall, domains wizard feeding the publish dropdown, ⌘K palette). Live on the droplet: the in-place upgrade to schema v4 first failed in bootstrap (decision 53) and passed after the fix with the daemon back up; `harbor purge interrupted --yes` removed the acceptance suite's failed test instance; `harbor domains add harbor-demo.example.net` (a real A record created for the check) reported *points here* against the detected public address; the console stayed published on the tailnet.

### v0.5.0: rotating wallpapers, personal launcher, the machine (2026-09-15)

Automated: `tests/unit/wallpaper-sources.test.ts` (Reddit OAuth + listing filters, Bing credit parsing, Wikimedia 1920px rendition, polkit rule scope, host facts), migration v1→v5, OpenAPI route list; `tests/integration/appearance.test.ts` (rotation on/off/next/schedule/failure with the fake fetcher, Reddit credentials never returned, launcher order, display name + glyph/picture icon served openly, purge cleanup, power control); Playwright `tests/e2e/ui.spec.ts` (customize name/emoji/picture icon, mouse drag + keyboard arrange persisted across reload, rotation switch + Reddit key flow + credit line, Settings overview + restart confirmation). Local run: unit 65 passed, integration 64 passed + 3 live-Docker skipped, e2e 16 passed.

Live on the droplet (in-place upgrade 0.4.0 → 0.5.0 by `bootstrap --yes --with-tools --with-tailscale --with-public-proxy`; schema migrated to v5; polkit rule `/etc/polkit-1/rules.d/49-harbor-power.rules` installed):

| Check | Result |
|---|---|
| Reddit anonymous listing (`www.reddit.com/r/EarthPorn/top.json`, `api.reddit.com`, `old.reddit.com`) from laptop and droplet | HTTP 403 / "Blocked" everywhere → Reddit source requires the operator's own app credentials (decision 55) |
| `PUT /v1/appearance/rotation {enabled:true, source:bing}` | picture fetched at once: *Field of kochia plants, China* (lingqi xie/Getty Images), 3.7 MB JPEG stored 0600 under `/var/lib/harbor`, `nextAt` +24 h |
| `GET /v1/appearance/wallpaper` (no token) | 200 `image/jpeg`, `content-security-policy: default-src 'none'; sandbox`, `nosniff` |
| `POST /v1/appearance/rotation/next` | a different Bing picture each time (Gabit Keni Beach; Flight 93 Memorial) |
| `source: wikimedia` | first attempt failed (HTTP 400: Wikimedia only serves standard thumbnail widths) → fixed to the 1920px rendition; redeployed; *Breil-Brigels reservoir* (Agnes Monkelbaan) 596 KB and *Oregon Trail reenactment* (BLM) fetched fine |
| `GET /v1/system/host` | `harbor-test`, Ubuntu 24.04.4 LTS, x64, DO-Regular, `power.available: true` |
| `GET /v1/system/metrics` | host facts present; `temperatureC: null` (VM exposes no thermal zone; UI says "Not reported by this machine") |
| `harbor wallpaper` (CLI on the droplet) | prints the current picture, source, interval and next change |
| `POST /v1/system/power {action:"reboot"}` from the console's session (harbor user, no root) | 202; boot id changed; ~20 s later Harbor `healthz` 200, Caddy and Tailscale active, all 11 containers running again |
| Console screenshots (12) | `docs/evidence/ui-2026-09-15-v0.5.0/` (login clock, launcher with credit, drawer, customize, arrange, overview, restart dialog, appearance, palette, phone, light) |

Not verified live: a real Reddit fetch (needs Reddit app credentials I do not have; the OAuth flow and listing parsing are covered by unit and integration tests against Reddit's documented shapes, and a bad key surfaces as "Reddit refused the app credentials" in Settings). Shut down was not exercised on the droplet (same code path as restart with `poweroff`; the user is testing on it).

### v0.6.0: your own apps and updates (2026-09-15)

Automated: `tests/unit/packages-store.test.ts` (zip reader incl. top-folder strip, path tricks, CRC, limits; image reference parsing; numeric-aware revision ordering; store import: pin by digest, generated release.json, built-in id refusal, unknown image, older/conflicting/identical revisions, higher revision replaces, remove), `tests/integration/packages.test.ts` (upload → local catalog item with served icon → install → higher revision marks `updateAvailable` → update keeps port and tailnet address, swaps the container image, keeps `release-previous/`, generates the new secret → a failing update rolls back and the app stays installed and running on the old revision → an update adding a volume and an endpoint creates both → package removal refused while installed, allowed after purge → a newer *bundled* revision surfaces as an update), Playwright (upload dialog with pin report, *Your apps* filter and badge, install, second upload offers the update, Home card, tile badge, drawer banner, review and tray, same address after the update). Local run: unit 70 passed, integration 69 passed + 3 live-Docker skipped, e2e 17 passed.

Live on the droplet (in-place upgrade 0.5.0 → 0.6.0; real Docker Hub registry; nothing mocked):

| Check | Result |
|---|---|
| `harbor packages add hello-nginx-1.zip` (compose says `nginx:1.27-alpine`) | 1.5 s; pinned `web: nginx:1.27-alpine -> nginx@sha256:65645c7b…` from Docker Hub; listed as *yours*, qualification `pending` |
| `harbor install hello-nginx --yes` | installed on 127.0.0.1:18087, readiness 200 on first probe; container image `65645c7bb6a0` |
| `harbor packages add hello-nginx-2.zip` (`nginx:1.28-alpine`) | pinned `nginx@sha256:a8b39bd9…`; "replaces revision 1"; `harbor list` UPDATE column shows `-> 2 (1.28)`; Home shows *1 update available*, tile badge, drawer banner, review plan with the image change (screenshots) |
| `harbor packages add hello-nginx-3-broken.zip` (`nginx:1.99-does-not-exist`) | refused at upload: `INVALID_PACKAGE … GET library/nginx/manifests/1.99-does-not-exist answered HTTP 404 (no such image or tag)` |
| `harbor update hello-nginx --yes` | succeeded; container now `a8b39bd9cf0f`; same port 18087, app answers 200; instance dir has `release/` (revision 2) and `release-previous/` (revision 1) |
| upload revision 3 with a health path that 404s, then `harbor update` | operation **failed with rollback**: events "restoring revision 2 … hello-nginx is back on revision 2; your data was not changed by Harbor"; `harbor list` shows `hello-nginx@2 installed running healthy` with `-> 3` still offered; container `a8b39bd9cf0f Up`, app answers 200 |
| cleanup | `harbor purge`, `harbor packages remove hello-nginx`, re-upload revision 2 and install: left running for Carlos to look at |
| Console screenshots (6) | `docs/evidence/ui-2026-09-15-v0.6.0/` |

### v0.7.0: terminal, troubleshoot, two-factor, device name, Tailscale self-heal (2026-09-15)

Automated: `tests/unit/totp.test.ts` (RFC 6238 SHA-1 vectors, base32 round trip, drift window, otpauth URL, systemd unit/polkit text, Docker log demux), `tests/integration/security-terminal.test.ts` (two-factor: setup → enable with a live code → login needs the code → wrong/replayed codes refused → password disables; device name; Harbor and app logs; terminal over WebSocket: refused without a session, echoes a command, honours the requested size, exits cleanly), Playwright (terminal typing and exit, Troubleshoot Harbor and app logs, rename with tab title, two-factor setup + login with the code field appearing only after the password). Local run: unit 74 passed, integration 72 passed + 3 skipped, e2e 19 passed.

Live on the droplet (in-place upgrade 0.6.0 → 0.7.0):

| Check | Result |
|---|---|
| Tailscale operator grant | root wiped it (`tailscale set --operator=""`); `sudo -u harbor systemctl start harbor-tailscale-operator.service` restored `OperatorUser: harbor` through the polkit rule |
| *Log in with Tailscale* after a disconnect (the bug Carlos hit) | grant wiped again, then `harbor tailscale login` (same path as the console button): Harbor restored the grant and returned a `https://login.tailscale.com/a/…` link; a second click while the first login was still pending returned the link again (from `status --json` `AuthURL`) |
| Terminal (console, through an SSH tunnel) | `whoami` → `harbor`, `hostname` → `harbor-test`, `docker ps` lists the app containers; screenshot `02-terminal.png` |
| `harbor logs` | systemd journal lines of `harbor.service` (source `journal`), read by the daemon as the harbor user (unit joins `systemd-journal`) |
| `harbor logs hello-nginx` | nginx access log lines from the container (readiness probes) |
| `harbor name "Lab box"` / `harbor name ""` | name shown, then reset to the hostname |
| Two-factor (API, code computed locally) | setup 200 → enable 204 → login without code `401 TOTP_REQUIRED` → wrong code `401 UNAUTHENTICATED` → login with the next code 201 → disable 204 |
| Console screenshots (6) | `docs/evidence/ui-2026-09-15-v0.7.0/` |

### v0.8.x: one-line install, setup wizard, LAN mode, self-update (2026-09-15)

Automated: `tests/unit/selfupdate-lan.test.ts` (GitHub feed parsing incl. drafts/prereleases, version order, systemd template unit + polkit start grant, LAN unit capability, LAN Host rules, private-address test, Caddy LAN server, setup code), `tests/integration/setup-selfupdate.test.ts` (setup needed → login refused → wrong/invalid codes → one-shot claim with device name and session → door closed; LAN mode: `host_ip 0.0.0.0`, `urls.lan`, LAN Host/Origin accepted and strangers refused with raw HTTP, Caddy LAN route reconciled at startup; self-update: status, check, not-available refusal, feed failure keeps the last answer, apply starts `harbor-self-update@<v>.service`, BUSY while running, failed/start errors surfaced), Playwright (`setup.spec.ts` against a second daemon in setup mode: wizard end to end, wrong code, then normal login; `ui.spec.ts`: update card with notes and confirmation, default-login card on Store page, plan warning and drawer). Local run: unit 80 passed, integration 76 passed + 3 skipped, e2e 21 passed.

Live on a **brand-new droplet** (`harbor-test-2`, Ubuntu 24.04 x86-64, created for this; the designated `harbor-test` untouched):

| Check | Result |
|---|---|
| `install.sh` from a bare machine (local archive: the GitHub repo is private, see below) | 1 min 52 s: checks, Docker Engine installed, `avahi-daemon` installed, hostname set to `harbor`, Tailscale + Caddy installed, daemon healthy, **no terminal prompt**; printed `Finish setup in a browser: http://harbor.local/` and `Setup code: 036404` |
| mDNS | `getent hosts harbor.local` resolves on the machine (nss-mdns, avahi publishing); cross-host resolution from the other droplet timed out: DigitalOcean droplets do not share a broadcast domain, so LAN discovery cannot be exercised in the cloud (it is the same mechanism Umbrel and printers use) |
| LAN mode with the public proxy installed | direct listener reports "port 80 is taken (Caddy)"; the observer reconciled Caddy: `harbor_lan` server on :80 with hosts `*.local, harbor, harbor.local, <addresses>` → console; `Host: harbor.local` → 200, `harbor-2.local` → 200, stranger → Caddy 308 (never reaches Harbor); console and the installed app answer on the machine's private address (`http://<private-ip>/` 200, `http://<private-ip>:18080/` 200, container publishes `0.0.0.0:18080`) |
| Setup wizard from another computer over the machine's address | wrong code refused with a message; correct code created `carlos`, named the machine *Lab Harbor*, logged the browser in; reload shows the normal login; `GET /v1/setup` → `needed: false`; screenshots `docs/evidence/install-2026-09-15-v0.8/` |
| App install from the LAN console | Excalidraw installed; the tile's Open link is `http://<ip>:18080/` (the host the page was opened with) |
| Self-update mechanics (root apply from an archive: the GitHub download needs a public repo) | `harbor self-update apply --to 0.8.1 --archive …`: checksum verified, `bootstrap --yes` in place, `status.json` `succeeded`, unit rewritten, setup code preserved across the upgrade of an unclaimed machine (after the fix in decision 72) |
| Self-update through polkit as the harbor user | `sudo -u harbor systemctl start harbor-self-update@0.8.2.service` ran the root step; it failed cleanly at the download (HTTP 404, private repo) and the console's update card shows the failure and the GitHub error |
| Live findings fixed during the round | `--version` option shadowed by the CLI's global flag (renamed `--to`); plain-http LAN origin is not a secure context (`crypto.randomUUID`, `navigator.clipboard` fallbacks); bootstrap of an unclaimed machine used to fail without a password (now keeps the setup code); Caddy's stock config held port 80 (observer now reconciles Caddy at startup) |

**Repository public since 2026-09-15 (decision 75).** Before flipping the visibility, the history was rewritten with `git filter-repo --replace-text` to purge credential-looking **test fixtures** that secret scanning flagged (the VM-suite admin password literal, e2e form-fill passwords, `tskey-auth-*` fake keys — all fixtures, no real credentials; tags force-moved, release assets unaffected). Verified unauthenticated afterwards: `curl -sI https://raw.githubusercontent.com/carlosalaniz/harbor/main/install.sh` → **200**; `GET /repos/carlosalaniz/harbor/releases` → release list; `releases/download/v0.8.1/SHA256SUMS` downloads.

**Public paths proven live (2026-09-15, fresh droplet `harbor-test-3`, evidence `docs/evidence/install-2026-09-15-public/`):** the real `curl … | sudo bash` one-liner installed 0.8.1 from GitHub Releases on a bare machine (checksum verified, no terminal prompt, setup code printed); the wizard ran through an SSH tunnel; after publishing v0.8.2 the console detected it ("Version 0.8.2 is available") and *Update now* ran the polkit-started root unit: downloaded the archive from GitHub, checksum verified (`f932e40f…`), in-place bootstrap, daemon restart — `status.json` `succeeded`, console reconnected on 0.8.2 in ~13 s.

### v0.9.0: round 9 — notifications, usage, git sources, auto-updates, widgets (2026-09-15/16)

Automated: unit 81 passed (incl. migration v1→v7, OpenAPI route list with 63 paths);
integration 109 passed + 3 live-Docker skipped (notifications engine, per-app usage, git sources
with redeploy-on-commit, auto-updates, widgets proxy, remember sessions + session list +
revoke-others); e2e 21 passed (incl. opacity slider, notifications bell, TOTP, update card).
Live re-qualification of the round-9 paths on a droplet is pending; the fake-adapter suites above
are the current evidence.

### v0.10.0: password-only persistent login + console craft pass (2026-09-16)

`POST /v1/sessions {remember:true}` → 30-day `remember` session (default 12 h);
`GET /v1/sessions` (current marked) + `DELETE /v1/sessions/others`; schema v7
`sessions.kind/last_seen_at`. The browser keeps the long token in localStorage only when
*Remember this browser* is ticked; otherwise the token lives in memory. Login is an Umbrel-style
hero (Harbor mark, lowercase greeting, one quiet line, visible Log in button). One geometric
Harbor mark replaces emoji everywhere; palette entries use a neutral dot; glyphs/monograms flat.
Logout lives only in Settings → Account. Covered by `tests/integration/auth.test.ts` (remember
TTL, session list, revoke-others) and the e2e login/logout/TOTP flows. No live-VM pass yet for
this round; CI (`ci / verify` + `release / release`) runs lint, typecheck, unit, integration,
build, catalog:verify, openapi check and the full e2e suite.

### Live catalog qualification (`node scripts/vm/qualify-catalog.mjs --fresh`)

Every bundled package is installed with the CLI on the designated droplet (fresh Ubuntu 24.04.4 x86-64; Docker 29.8.0, Compose 5.5.1, Node v24.12.0), waited for until Harbor reports it healthy, opened in headless Chromium (title, screenshot, health probe through the SSH tunnel), inspected (containers, mounts, resources) and removed. Packages with external storage claims are installed a second time with host folders under `/srv/harbor-test-storage` and the bind mounts are verified. 23 of 23 steps passed; reports and screenshots: `docs/evidence/catalog-2026-09-15T00-13-13/`, `docs/evidence/catalog-2026-09-15T00-40-44/`, `docs/evidence/catalog-2026-09-15T00-42-58/`.

| Step | Result | Run | Notes |
|---|---|---|---|
| actual | **PASS** | catalog-2026-09-15T00-13-13 | healthy after 24s; page title "Actual"; health 200<br>removed after the check; volumes and folders retained |
| anythingllm | **PASS** | catalog-2026-09-15T00-13-13 | healthy after 41s; page title "AnythingLLM / Your personal LLM trained on anything"; health 200<br>removed after the check; volumes and folders retained |
| audiobookshelf | **PASS** | catalog-2026-09-15T00-13-13 | healthy after 31s; page title "Audiobookshelf"; health 200<br>removed after the check; volumes and folders retained |
| audiobookshelf (external storage) | **PASS** | catalog-2026-09-15T00-13-13 | healthy after 20s; page title "Audiobookshelf"; health 200<br>external storage: --storage audiobooks=/srv/harbor-test-storage/audiobookshelf-audiobooks --storage podcasts=/srv/harbor-test-storage/audiobookshelf-podcasts mounted as bind<br>removed after the check; volumes and folders retained |
| bentopdf | **PASS** | catalog-2026-09-15T00-13-13 | healthy after 30s; page title "BentoPDF - PDF Tools"; health 200<br>removed after the check; volumes and folders retained |
| excalidraw | **PASS** | catalog-2026-09-15T00-13-13 | healthy after 52s; page title "Excalidraw Whiteboard"; health 200<br>removed after the check; volumes and folders retained |
| forgejo | **PASS** | catalog-2026-09-15T00-13-13 | healthy after 28s; page title "Installation - Forgejo: Beyond coding. We forge."; health 200<br>removed after the check; volumes and folders retained |
| freshrss | **PASS** | catalog-2026-09-15T00-13-13 | healthy after 25s; page title "Installation · FreshRSS: step 1"; health 200<br>removed after the check; volumes and folders retained |
| immich | **PASS** | catalog-2026-09-15T00-13-13 | healthy after 131s; page title "Welcome 🎉 - Immich"; health 200<br>removed after the check; volumes and folders retained |
| immich (external storage) | **PASS** | catalog-2026-09-15T00-13-13 | healthy after 55s; page title "Welcome 🎉 - Immich"; health 200<br>external storage: --storage library=/srv/harbor-test-storage/immich-library mounted as bind<br>removed after the check; volumes and folders retained |
| jellyfin | **PASS** | catalog-2026-09-15T00-42-58 | healthy after 31s; page title "ddcb45c82584"; health 200<br>removed after the check; volumes and folders retained |
| jellyfin (external storage) | **PASS** | catalog-2026-09-15T00-42-58 | healthy after 32s; page title "6aad5ee64d56"; health 200<br>external storage: --storage media=/srv/harbor-test-storage/jellyfin-media-q0042 mounted as bind<br>removed after the check; volumes and folders retained |
| mealie | **PASS** | catalog-2026-09-15T00-13-13 | healthy after 81s; page title "Login"; health 200<br>removed after the check; volumes and folders retained |
| memos | **PASS** | catalog-2026-09-15T00-13-13 | healthy after 19s; page title "Memos"; health 200<br>removed after the check; volumes and folders retained |
| n8n | **PASS** | catalog-2026-09-15T00-13-13 | healthy after 104s; page title "n8n.io - Workflow Automation"; health 200<br>removed after the check; volumes and folders retained |
| navidrome | **PASS** | catalog-2026-09-15T00-13-13 | healthy after 25s; page title "Navidrome"; health 200<br>removed after the check; volumes and folders retained |
| navidrome (external storage) | **PASS** | catalog-2026-09-15T00-13-13 | healthy after 20s; page title "Navidrome"; health 200<br>external storage: --storage music=/srv/harbor-test-storage/navidrome-music mounted as bind<br>removed after the check; volumes and folders retained |
| nextcloud | **PASS** | catalog-2026-09-15T00-13-13 | healthy after 65s; page title "Nextcloud"; health 200<br>removed after the check; volumes and folders retained |
| nextcloud (external storage) | **PASS** | catalog-2026-09-15T00-13-13 | healthy after 32s; page title "Nextcloud"; health 200<br>external storage: --storage data=/srv/harbor-test-storage/nextcloud-data mounted as bind<br>removed after the check; volumes and folders retained |
| open-webui | **PASS** | catalog-2026-09-15T00-13-13 | healthy after 211s; page title "Open WebUI"; health 200<br>removed after the check; volumes and folders retained |
| open-webui (external storage) | **PASS** | catalog-2026-09-15T00-13-13 | healthy after 84s; page title "Open WebUI"; health 200<br>external storage: --storage models=/srv/harbor-test-storage/open-webui-models mounted as bind<br>removed after the check; volumes and folders retained |
| uptime-kuma | **PASS** | catalog-2026-09-15T00-40-44 | healthy after 23s; page title "Uptime Kuma"; health 302<br>removed after the check; volumes and folders retained |
| vaultwarden | **PASS** | catalog-2026-09-15T00-13-13 | healthy after 85s; page title "Vaultwarden Web"; health 200<br>removed after the check; volumes and folders retained |

## 3s. The operation queue (2026-10-15, Harbor 0.35.0, decision 183)

**Local only: fake Docker adapter, no live run yet.** What this proves is the contract, not real Docker behavior
(AGENTS.md §3.1).

| Gate (macOS dev loop, branch `queue` merged to `main`) | Result |
|---|---|
| `pnpm lint`, `pnpm typecheck` | clean |
| `pnpm test` (unit) | 604 passed, 2 skipped (+36 since 0.34.1: `queue.test.ts`, `web-queue.test.ts`, `fake-pull-hold.test.ts`, migration v12→v13) |
| `pnpm test:integration` | 351 passed, 3 live-Docker skipped (`queue.test.ts`: different-app approval while busy, same-app action planned at its turn, `REVIEW_NEEDED`, cancel of a waiting install frees name/ports/follow-ups, running → `NOT_CANCELLABLE`, guard items protected, restart and shutdown cancel never-run items and leave apps alone, fixed-port release, dedupe rule, generation guard, Update all, a waiting backup cold pass across a restart; `app-homes.test.ts`: cancelled adopt adopts again, `harbor start` on a locked app free/busy/meant-to-run; `tailnet-all.test.ts`: a cancelled withdrawal leaves the policy) |
| `pnpm build && pnpm test:e2e` | 42 passed (`queue`: a held install, buttons stay enabled, *Uninstall completely* queued behind the install and cancelled, a second install and a same-app Stop in run order, *Already queued*, Cancel, release, results, Clear finished) |
| `catalog:verify` / `catalog:hash --check` (fixtures), `openapi -- --check` | ok / ok / current (3 routes added) |

Integration runs while two other suites ran on the same machine timed out in unrelated long tests (6–16 min per test
under load); the same suite passed in full on a quiet machine. Recorded so a red run under load is not misread.

**Live, the test machine (2026-10-15):** `sudo harbor self-update apply --to 0.35.0` from 0.34.1: signature
(`harbor-2026-10`) and checksum verified, bootstrap done, `harbor.service` active, console `GET /` 200. The real state
database migrated to v13 at the first start: `user_version` 13, `operations` with `cancelled`, nullable `plan_id`,
`request_json` and `seq NOT NULL UNIQUE`; its 47 operations (all `succeeded`) numbered `seq` 1–47 with no duplicate,
`PRAGMA foreign_key_check` empty. `GET /v1/operations` answers 401 without a session (the route exists).

**Live queue run, the test machine (2026-10-16), evidence `docs/evidence/live-queue-2026-10-16/`:** installs queued in run
order behind a running install; a Stop of an app queued while its own install ran, planned at its turn and applied
after it; cancelling a waiting install freed its name (installed again at once) while cancelling a running or finished
item was refused `NOT_CANCELLABLE`; a daemon restart with items waiting ended the waiting reviewed Restart `cancelled`
(*Harbor restarted before this ran*) with its app still healthy and no app `needs_action`; five full uninstalls
queued at once ran in order. The box's own apps stayed healthy throughout.

**Upgrade-jump fixture:** `tests/fixtures/state/v0.35.0/` (written by the 0.35.0 daemon in fake mode, schema 13);
`upgrade-jump.test.ts` jumps v0.35.0, v0.22.1 and v0.19.1 to the current code (30 tests). The fixture driver now uses
`tests/fixtures/catalog` for releases that no longer ship `catalog/` (0.28.0 and later).

## 3t. VPN and offline apps (2026-10-20, Harbor 0.36.0, decisions 184–185)

| Gate (macOS dev loop) | Result |
|---|---|
| `pnpm lint`, `pnpm typecheck` | clean |
| `pnpm test` (unit) | 630 passed, 2 skipped (+26: `egress.test.ts` — wg-quick parser and refusals, ruleset, routes, state validation, plans, rendered resolver, `network.internet`; systemd units; actor list) |
| `pnpm test:integration` | 375 passed, 3 live-Docker skipped (`vpn.test.ts`, 14: no root step on an untouched machine, package default, rules between create and start, re-render on a mode change and on a stale start, VPN routes never return or store the key, every-app restarts as `vpn-policy`, `vpn-down` and its resolution, fail closed (install and configure), restart re-apply, update moving the default, remove/purge) |
| `pnpm build && pnpm test:e2e` | 43 passed (`decision 184`: VPN page with a refused and an accepted file, an offline package on the install page and review, the drawer's change, every app through the VPN, remove) |
| `catalog:verify` / `catalog:hash --check` (fixtures), `openapi -- --check` | ok / ok / current (3 routes added) |

**Live, the test machine with a WireGuard server on the droplet, evidence `docs/evidence/live-vpn-2026-10-20/`** (its README
maps each log): a VPN app leaves with the droplet's address while a direct app keeps the home one; from inside the VPN
app its lookups appear only on `hb-vpn0` and inside the droplet's tunnel; with the server down, or the VPN removed, it
has no internet (no packet on the physical interfaces; fails in 5 ms) while its LAN stays reachable; `vpn-down` rings
after 5 minutes and clears by itself; offline refuses the internet, the LAN, this machine and other apps (also through
its bridge gateway) in milliseconds while the app answers on loopback and over the LAN and stays healthy; every app
through the VPN restarts the moved apps and puts them back; with Harbor's kernel state wiped, starting Docker loads the
firewall and routing first and a VPN app has no internet until the tunnel unit runs. **The live run found four defects
the fake engine could not:** nft refusing `-f -` from a pipe, Docker's resolver forwarding host-inherited servers from
the host namespace (a DNS leak; fixed with a rendered resolver per mode), silent `blackhole` timeouts, and an offline
app reaching other apps through its bridge gateway. All four were fixed and re-checked live on the same box.
Not covered live: a real reboot (the test machine's disk is encrypted; the boot test replays the same unit ordering).

## 3u. Tailscale addresses in bulk and at install (2026-10-20, Harbor 0.37.0, decision 186)

**What started it (a real machine, read-only checks):** an app's `https://harbor.<tailnet>.ts.net:18998/` refused
connections. `tailscale serve status --json` held only the console (443) and one other app (18999), and Harbor's
`exposures` table agreed: the app had no tailnet address. Its only expose plan (17:28 that day) was never submitted,
and the review had shown its future address as a link. Harbor's journal had no tailnet or observer warnings.

| Gate (macOS dev loop) | Result |
|---|---|
| `pnpm lint`, `pnpm typecheck` | clean |
| `pnpm test` (unit) | 631 passed, 2 skipped (+1: `asked` read defensively, the policy covers asked apps only while off) |
| `pnpm test:integration` | 379 passed, 3 live-Docker skipped (`tailnet-all.test.ts` +4: an install that asks gets exactly one address with the policy off and leaves `asked`, one that does not ask gets none, not the main address; a tailnet main address records no extra choice; no with the policy on joins the exceptions; the schema takes only a boolean) |
| `pnpm build && pnpm test:e2e` | 44 passed (`decision 186`: Select all → review lists addresses as text → Apply → every app published; Select none → every address withdrawn; Also on Tailscale at install → the review says so → the app gets its address. The Publish review shows "(once you approve)" and no link) |
| `catalog:verify` / `catalog:hash --check` (fixtures), `openapi -- --check` | ok / ok / current |

The first e2e run of the bulk list hit the suite's 20 app ports (every app plus a tailnet port each): the e2e daemon
now has 80, and the dialog groups refusals by reason (one line naming the apps, not one per app).
Not covered live yet: a real machine runs 0.36.0.

## 3v. Ubuntu 26.04 hosts and Node 24.22.1 (2026-10-23, Harbor 0.37.1, decision 187)

Two contributor pull requests (carlosalaniz/harbor#1, #3), reviewed and merged together.

| Check | Result |
|---|---|
| Node 24.22.1 exists and is the security release | `nodejs.org/dist/v24.22.1/SHASUMS256.txt` lists `node-v24.22.1-linux-x64.tar.xz`; the October 2026 advisory names 24.22.1 for CVE-2026-105482/105483/106069 (high) and the CA/OpenSSL/Undici updates. `scripts/package.mjs` still checks the tarball against those SHASUMS at packaging |
| Ubuntu 26.04 bootstrap | **contributor's run, not ours**: 0.35.0 archive with this branch's `host`/`tools`/`bootstrap` swapped in, on a real Ubuntu 26.04.1 (Intel NUC10i3): Docker from `linux/ubuntu resolute`, Tailscale from `stable/ubuntu/resolute`, fscrypt ready, daemon healthy. App installs and backups on 26.04 not covered yet |
| `pnpm lint`, `pnpm typecheck` | clean |
| `pnpm test` (unit) | 646 passed, 2 skipped (+8: `tailscale-repo.test.ts`, 26.04 / out-of-window cases in `host-gate.test.ts`, a real 26.04 os-release in `docker-install.test.ts`; +7 `smoke-settle.test.ts`, §3w) |
| `pnpm test:integration` | 379 passed, 3 live-Docker skipped |
| `pnpm build && pnpm test:e2e` | 44 passed |
| `catalog:verify` / `catalog:hash --check` (fixtures), `openapi -- --check` | ok / ok / current |

The first release run failed on Node 24.22.1 (nothing was published): `auto-update-backup.test.ts` compared two one-second timestamps with a strict `<` (backup `startedAt` < update `createdAt`), and on 24.22.1 both landed in the same second every time, in CI and locally. It now checks that the backup finished no later than the update started. A `lan-https.test.ts` timing flake also showed once in that run (passed in the parallel `ci` run and 5/5 locally on 24.22.1). The gate above ran locally on Node 24.22.1 (darwin-arm64, SHA256 checked against nodejs.org), as CI does.

## 3w. Smoke restart baseline (2026-10-23, Harbor 0.37.1, decision 188)

| Check | Result |
|---|---|
| `pnpm test` (unit) | 646 passed, 2 skipped (+7: `smoke-settle.test.ts`: stopped container, any restart refused with no baseline, restarts up to the baseline allowed and one more refused, re-created container starts from zero, message helpers) |
| `pnpm lint`, `pnpm typecheck`, `pnpm build` | clean |
| `pnpm catalog:smoke` on Docker Desktop (arm64, dev loop) | Homarr revision 4 (harbor-apps main) → a copy raised to revision 5: upgrade-install ok (healthy after 20 s), upgrade ok, fresh ok, settle 20 s each — the snapshot/baseline wiring on a real engine. The tolerated-restart path itself is covered by the unit test (no app restarted here) |

The full gate for both (§3v, §3w) is the one in §3v.

## 3x. Publishing grouped by reach (2026-10-31, Harbor 0.37.2, decision 189)

| Check | Result |
|---|---|
| `pnpm lint`, `pnpm typecheck`, `pnpm build` | clean |
| `pnpm test` (unit) | 646 passed, 2 skipped (no change) |
| `pnpm test:integration` | 379 passed, 3 live-Docker skipped |
| `pnpm test:e2e` | 44 passed (the publish wizard test now checks the *On the internet* / *On your tailnet* / *Not published* regions) |
| `pnpm dev:ui` screenshots | dark, light and 390 px phone: groups render, the degraded name shows its reason on its own line, tailnet rows stay on one line |

Local gate ran on Node 24.12.0 (dev machine); CI runs 24.22.1. Console-only change: no daemon, route or schema change.

## 3y. Lock screen after a restart (2026-10-31, Harbor 0.38.0, decision 190)

Contributor pull request carlosalaniz/harbor#4 (0xDonPepe), merged with one follow-up commit.

| Check | Result |
|---|---|
| Contributor's live run | **theirs, not ours**: two reboots of a physical Ubuntu 26.04 machine with several sealed apps; found the update that deleted a locked app's containers and the lock-guard skip (a Redis already running) |
| `pnpm lint`, `pnpm typecheck`, `pnpm build` | clean |
| `pnpm test` (unit) | 646 passed, 2 skipped (no change) |
| `pnpm test:integration` | 382 passed, 3 live-Docker skipped (+3 in `app-homes.test.ts`: `unlockNeeded` and the update refusal while locked; lock-guard with one container already running; the automatic update waits for the unlock, which fails without the follow-up fix with `expected '2' to be undefined`) |
| `pnpm test:e2e` | 45 passed (+1: a remembered session lands on the lock screen and the password unlocks in place) |
| `catalog:verify` / `catalog:hash --check` (fixtures), `openapi -- --check` | ok / ok / current |

Gate ran locally on Node 24.22.1 (darwin-arm64), as CI does. Not covered live by us yet: a reboot of the test machine.

## 3z. Harbor picks network subnets (2026-11-01, Harbor 0.39.0, decision 191)

Found live on a real machine: an install failed at `compose up` with `all predefined address pools have been fully
subnetted` (about 30 bridge networks, half of them empty leftovers of other Compose stacks).

| Check | Result |
|---|---|
| Compose behaviour, by hand | Compose 2.29.2 (the test machine) and 5.1.0 (Docker Desktop): a file naming a subnet makes the network with it and `up` again keeps it; a file without one leaves a Docker-picked network alone; `docker network create --internal --subnet` works. Adding a subnet to an existing network without one: 2.29 ignores it, **5.1 recreates the network and its containers**, so Harbor never does that |
| `pnpm lint`, `pnpm typecheck`, `pnpm build` | clean |
| `pnpm test` (unit) | 654 passed, 2 skipped (+8 in `subnets.test.ts`) |
| `pnpm test:integration` | 387 passed, 3 live-Docker skipped (+5 in `subnets.test.ts`: install, restart keeps it, host ranges skipped, a pre-0.39 network keeps a file without `ipam`, block full; link network subnet in `links-names.test.ts`; `vpn`/`addresses` follow the new range) |
| `HARBOR_LIVE_DOCKER_SOCKET=… live-docker.test.ts` (Docker Desktop, Engine 29.2.1, Compose 5.1.0) | 3 passed: Excalidraw's real network is a Harbor /24, unchanged across stop/start, chosen again after remove + reinstall (dev loop, not host evidence) |
| `pnpm test:e2e` | 45 passed |
| `catalog:verify` / `catalog:hash --check` (fixtures), `openapi -- --check` | ok / ok / current |

Gate ran locally on Node 24.12.0 (darwin-arm64); CI runs 24.22.1. Not covered live yet: a real machine after its update.

**0.39.1 (decision 192, lock-guard once per unlock):** `ci` on 0.39.0 failed on `harbor start <locked> --passphrase-stdin`
(the release job passed). Integration 388 passed, 3 skipped (+1: two lock/unlock rounds in one boot, each followed by
lock-guard's start; it failed in round 1 without the fix). `app-homes.test.ts` 4/4 clean runs after the decision-190 reboot
test waits for lock-guard's start instead of `running` (it had failed 1 of 3). Unit 654 + 2 skipped, e2e 45, lint and
typecheck clean.

## 3aa. Trusted-only permissions, developer mode, binder (2026-11-01, Harbor 0.40.0, decision 193)

Asked for: a Harbor app running redroid (Android in a container), which needs a privileged container and the binder
driver. Live evidence: `docs/evidence/live-redroid-2026-11-01/` (the test machine, kernel 6.8.0-147, the 0.40.0 build).

| Check | Result |
|---|---|
| Root step on the test machine, started as the `harbor` user through polkit | `binder_linux` loaded in 0.4 s, binderfs registered, both `/etc` boot files written, status `ok`; an unknown module refused |
| redroid 15.0.0-250627 + ws-scrcpy (own GHCR build) + Caddy login, by hand with the package's compose | Android healthy after 16 s; health 200 without login, 401 without/with a wrong login, 200 with it; adb connected; the home screen streams in a browser and takes input |
| `pnpm lint`, `pnpm typecheck`, `pnpm build` | clean |
| `pnpm test` (unit) | 667 passed, 2 skipped (+13 `trusted-permissions.test.ts`; `manifest.test.ts` now refuses `sys-admin` instead of `privileged`) |
| `pnpm test:integration` | 394 passed, 3 live-Docker skipped (+6 `developer-mode.test.ts`: upload refused, password to turn on, install with privileged rendered and binder loaded first, refused again when off, stale plan refused at approval, official app allowed and a kernel without binder refused) |
| `pnpm test:e2e` | 46 passed (+1: developer mode on with the password, banner on every page, off) |
| `catalog:verify` / `catalog:hash --check` (fixtures), `openapi -- --check` | ok / ok / current; harbor-apps with `redroid`: 152 packages ok |

Gate ran locally on Node 24.12.0 (darwin-arm64); CI runs 24.22.1. Not covered live yet: the install through Harbor's
own plan/approve flow on a real box (the test machine's CLI session had expired). The harbor-apps smoke run of `redroid` (Harbor
0.40.0's engine on a GitHub runner, Ubuntu 24.04.5, Docker 28.0.4, kernel 7.0.0-1017-azure with `binder_linux` in its base
modules) passed: install, healthy, settled (PR #26).

## 3ab. Harbor's app login (2026-11-01, Harbor 0.41.0, decision 194)

Live evidence: `docs/evidence/live-app-login-2026-11-01/` (the test machine: turned on and off on ComfyUI, browser login with
its WebSocket UI through the gate).

| Check | Result |
|---|---|
| `pnpm lint`, `pnpm typecheck`, `pnpm build` | clean |
| `pnpm test` (unit) | 676 passed, 2 skipped (+9 `gate.test.ts`: login page, script vs browser 401, cookie, basic auth, status-only health, WebSockets, sessions, next paths, limiter) |
| `pnpm test:integration` | 402 passed, 3 live-Docker skipped (+8 `app-login.test.ts`: on with a password, gate renders and publishes, restart keeps it, reveal needs the Harbor password, new password new key, off keeps the password, required/never, api refused) |
| `pnpm test:e2e` | 47 passed (+1: drawer → Login → Turn on… → Generate → Apply → Show password… → Turn off) |
| `catalog:verify` / `catalog:hash --check` (fixtures), `openapi -- --check` | ok / ok / current |

Gate ran locally on Node 24.12.0 (darwin-arm64); CI runs 24.22.1.

## 4. Qualified versions

| Component | Version | Source |
|---|---|---|
| Host OS | Ubuntu 24.04.4 LTS (x86_64), systemd 255 (255.4-1ubuntu8.16) | fresh DigitalOcean image `ubuntu-24-04-x64` |
| Docker Engine | 29.8.0 | installed by bootstrap `--install-docker` from download.docker.com (noble stable) |
| Docker Compose plugin | 5.5.1 | same repository |
| Node.js (bundled) | v24.12.0 | nodejs.org linux-x64 tarball, SHA256 verified at packaging |
| Harbor | 0.10.0 | release archive `harbor-0.10.0-linux-x64.tar.gz` |
| Excalidraw | `excalidraw/excalidraw@sha256:f7ee194a…` (tag latest, 2026-05-06) | catalog/excalidraw/release.json |
| BentoPDF | `ghcr.io/alam00000/bentopdf-simple@sha256:3d62b8f8…` (v2.8.8) | catalog/bentopdf/release.json |
| n8n | `n8nio/n8n@sha256:a8c95f75…` (2.38.7) | catalog/n8n/release.json |
| PostgreSQL | `postgres@sha256:f1c3376c…` (16.15) | catalog/n8n/release.json |
| Portainer CE | `portainer/portainer-ce@sha256:0e3c8bc8…` (2.39.7) | src/bootstrap/tools.ts |
| Cockpit | Ubuntu 24.04 `cockpit` package (universe) at run time | apt |

### Catalog images and qualification (from `catalog/*/release.json`)

| Package | Images (tag → index digest) | Qualification |
|---|---|---|
| actual | web: `actualbudget/actual-server:26.9.0` → `sha256:552beab3dec8…` | passed (2026-09-15) |
| anythingllm | web: `mintplexlabs/anythingllm:1.16.1` → `sha256:05617e7bece7…` | passed (2026-09-15) |
| audiobookshelf | web: `ghcr.io/advplyr/audiobookshelf:2.36.0` → `sha256:180acad33d69…` | passed (2026-09-15) |
| bentopdf | web: `ghcr.io/alam00000/bentopdf-simple:v2.8.8` → `sha256:3d62b8f8eece…` | passed (2026-09-15) |
| excalidraw | web: `excalidraw/excalidraw:latest` → `sha256:f7ee194addd6…` | passed (2026-09-15) |
| forgejo | web: `codeberg.org/forgejo/forgejo:16.0.4` → `sha256:a3e33d03e771…` | passed (2026-09-15) |
| freshrss | web: `freshrss/freshrss:1.30.0` → `sha256:258b8edfc8a7…` | passed (2026-09-15) |
| immich | database: `ghcr.io/immich-app/postgres:14-vectorchord0.4.3-pgvectors0.2.0` → `sha256:bcf63357191b…`<br>redis: `valkey/valkey:8.1.3-bookworm` → `sha256:fea8b3e67b15…`<br>machine-learning: `ghcr.io/immich-app/immich-machine-learning:v3.2.1` → `sha256:4f879e40da49…`<br>server: `ghcr.io/immich-app/immich-server:v3.2.1` → `sha256:2ab6a6273755…` | passed (2026-09-15) |
| jellyfin | web: `jellyfin/jellyfin:10.11.11` → `sha256:aefb67e6a7ff…` | passed (2026-09-15) |
| mealie | web: `ghcr.io/mealie-recipes/mealie:v3.26.0` → `sha256:a4d12ab3a009…` | passed (2026-09-15) |
| memos | web: `neosmemo/memos:0.30.0` → `sha256:71a5b4738d1b…` | passed (2026-09-15) |
| n8n | web: `n8nio/n8n:2.38.7` → `sha256:a8c95f75c6fd…`<br>postgres: `postgres:16.15` → `sha256:f1c3376c26f2…` | passed (2026-09-15) |
| navidrome | web: `deluan/navidrome:0.64.0` → `sha256:a384948b81bd…` | passed (2026-09-15) |
| nextcloud | db: `postgres:17.11` → `sha256:67f41722b7a8…`<br>redis: `redis:8.10.1-alpine` → `sha256:becdda6c7f4b…`<br>app: `nextcloud:34.0.4-apache` → `sha256:de4ad9389386…` | passed (2026-09-15) |
| open-webui | ollama: `ollama/ollama:0.34.0` → `sha256:684d8674b431…`<br>web: `ghcr.io/open-webui/open-webui:v0.11.3` → `sha256:41daa0cf2561…` | passed (2026-09-15) |
| uptime-kuma | web: `louislam/uptime-kuma:2.5.4` → `sha256:917318f9d7be…` | passed (2026-09-15) |
| vaultwarden | web: `vaultwarden/server:1.37.3-alpine` → `sha256:9a905c5cf5df…` | passed (2026-09-15) |

## 5. Limitations and honest notes

- Plan expiry (15 minutes) and login rate limiting (429) are verified by integration tests with a controlled clock/sequence, not live (the live run would have to wait 15 minutes or lock itself out).
- The interruption test (A10) restarts the daemon during a real install; whether the restart lands inside the operation depends on timing. The run report says which case occurred; the deterministic version is in `tests/integration/lifecycle.test.ts`.
- Cockpit is exercised in two ways: the recorded `--fresh` run binds a **pre-installed** Cockpit (fixture) without reconfiguring it; the managed install path (apt install + loopback socket drop-in) ran in the manual checkpoint (`docs/evidence/manual-2026-09-14/bootstrap-1.log`).
- The archive is reproducible modulo file modification times.
- No real personal accounts or production credentials were used: all logins are synthetic fixtures created for the run.
- Tailnet exposure (B02/B03) was verified from the node itself over its tailnet name (run vm-2026-09-15T04-20-57); a second tailnet device was not part of the automated run. Every check in the matrix now has live evidence. The provider client and the engine path are covered by `tests/integration/exposure.test.ts` with a fake Tailscale CLI; the public path (Caddy, Let's Encrypt, real DNS) has live evidence.
- Catalog qualification is an install → healthy → browser → remove pass per package on a fresh host, plus a second pass with host folders where a package offers them. It proves the package installs, answers and mounts what it promised; it does not exercise each app's full feature set (the MVP demos in A03/A11 do that for three apps). First-run pages that need an account were left at the account form.
- Retained (removed) instances keep their names and ports until purged; `harbor purge` frees both.
  The qualification script uses per-run instance names and folders.
- External folders: Harbor validates and mounts them but does not manage permissions. The packaged apps either run as root in their container or take ownership on first start; a folder shared with other software is the operator's responsibility.

## 6. Archive provenance

The final acceptance run (vm-2026-09-15T01-01-08) and the catalog qualification re-runs executed the archive
`release/harbor-0.1.0-linux-x64.tar.gz` built from commit `04c19bd` (sha256 `f145f257c5d072c907db701e765cd2a607d69361840262fcf324e09e5b25123f`); it contains the
console, the 17-package catalog with recorded qualifications and the exposure engine. Commits after `04c19bd`
on the `exposure` branch change only documentation and the live-suite runner scripts (`scripts/vm/*`), which
are not part of the archive. Rebuild it at any time with `pnpm package`; `pnpm tsx scripts/catalog-verify.ts`
confirms the package file hashes. The first catalog pass (catalog-2026-09-15T00-13-13) ran an earlier build of
the same sources that differed only in Uptime Kuma's health expectation and the qualification stamps.

## 0.42.0 (decisions 195–198)

Run on macOS with Node 24.12.0 (CI pins 24.22). Fake Docker and fake Tailscale only: **no live run yet**. Not proven: `tailscale serve` pointing at the loopback relay with a real binary (WebSockets and Host handling included), replacing an existing serve entry in place, and the gate recreate on a real Docker engine.

| Check | Result |
|---|---|
| `pnpm lint`, `pnpm typecheck`, `pnpm openapi -- --check`, `catalog:verify`, `catalog:hash --check` | pass |
| `pnpm test` | 681 passed, 2 skipped |
| `pnpm test:integration` | 410 passed, 3 live-Docker skipped (4 tests that hard-coded the old serve target were updated and rerun in their files) |
| `pnpm build && pnpm test:e2e` | 47 passed |
| `tests/unit/tailnet-relay.test.ts` | real loopback listeners: cookies tagged and returned only to their app, cross-app POST refused, Host and X-Forwarded-For preserved, HSTS dropped |
| `tests/integration/app-login.test.ts` | one password across pages, adoption of 0.41 per-page passwords, `never` stays open, password at install, password from Add a domain |
| `tests/integration/tailnet-all.test.ts` | relay target, move of an older address, one-time question, silence without Tailscale |
| `pnpm test:e2e` | app-page tabs, Remove dialog, Add a domain, Publishing list |
| Screenshots from `pnpm dev:ui` at 1100 and 390 px | no horizontal scroll on any tab |

## 0.43.0 (decision 199)

GitHub CI on `d32c980` (run 42522472755, Ubuntu runner, fake Docker): lint, typecheck, unit, integration, build, e2e and `official-catalog` all pass. **No live run yet.**

| Check | Result |
|---|---|
| `tests/integration/revealable-secrets.test.ts` | lists only the marked secret, returns the stored value after the Harbor password, refuses a wrong one, an unmarked `showOnce` secret stays hidden |
| `tests/e2e/ui.spec.ts` (decision 199) | Settings tab, Saved passwords, Show after the Harbor password |
| Local suite on macOS, Node 24.12.0, under heavy load | not green: `exposure.test.ts` "unreachable published address" fails here, and also fails on unmodified 0.42.0 (`4a9b5e5`) on the same machine; other timeouts varied from run to run |

## 0.44.0 (decision 200)

| Check | Result |
|---|---|
| Live risk check, the test machine (Ubuntu 24.04, avahi 0.8, Harbor 0.41.1), 2026-11-10 | `avahi-publish -s -f` as user `harbor` under a `systemd-run` with harbor.service's sandbox (`ProtectSystem=strict`, `NoNewPrivileges`, …) publishes; macOS `dns-sd -L` resolves it with its TXT records; it survives `systemctl restart avahi-daemon.socket avahi-daemon.service`; stopping it withdraws it from the Mac's browse in about a second; a second local service with the same name and type exits with "Local name collision" (hence Harbor's own ` #2`); `--` keeps `-dash` names and TXT entries as arguments; UTF-8 names and values with spaces or `=` pass. |
| `tests/unit/advertise.test.ts` | format (types, names, TXT limits, reserved keys), what is announced per binding (lan, lan + HTTPS, relay, loopback, LAN mode off, stopped), unique names within 63 bytes, the child-process publisher (start once, restart on change, stop, failure logged once and retried after 30 s, close) |
| `tests/integration/advertise.test.ts` | install announces on the plain LAN port, a second copy gets ` #2`, stop withdraws and the DTO says why, start announces again, remove withdraws |
| Live, the test machine self-updated 0.41.1 → 0.44.0, 2026-11-11 | a test package (`_harbor-probe._tcp`, Excalidraw image, installed `--unencrypted --no-tailnet`): after install the Mac's `dns-sd -L` resolves it at `test-machine.local:18086` with TXT `path=/ app=announce-test harbor=1 scheme=http`, the child runs as `harbor`; stop removes it (no avahi-publish left); start shows *Add* and remove shows *Rmv* on the Mac's `dns-sd -B` within a second. **Found:** avahi-publish writes "Established under name …" to stderr, so 0.44.0's app page stayed on *Announcing…*; fixed in 0.44.1 (the unit test now writes to stderr and fails on 0.44.0's code). |
| Live, the test machine self-updated 0.44.0 → 0.44.1, 2026-11-11 | the same package: `harbor list --json` shows `announce: [{state: announced, name: Announce test}]`, the daemon logs `announced _harbor-probe._tcp …`, the Mac resolves it with the same TXT records; purge leaves no avahi-publish child. Every other app on the test machine came back running and healthy after both updates. |

## 0.60.0 (decision 369)

| Check | Result |
|---|---|
| `tests/unit/fixed-ports.test.ts` | who listens on a TCP port is read from the kernel's list (IPv4 and IPv6, listeners only); a port something holds and a free one; the wording of a UDP and of a TCP port |
| `tests/integration/permissions.test.ts` | an app with a fixed TCP port: a port in use is refused, the plan names the port and says not to forward it, the installed app publishes it on every interface, and it is not counted as a web page open at home |
| `images/network-drive/test.mjs` | names, people, access, limits and the Samba configuration, without Samba |
| `images/network-drive/test-live.sh`, Docker Desktop on macOS, and an x86-64 Linux server; on macOS also with the `no-new-privileges` Harbor sets | a real Samba 4.23.15 in the image as shipped, 45 checks: a person writes, one who may only open does not, a wrong password and no name are refused; the limit is the size of the disk; past it no new data, while read, rename and delete work; room again after deleting; rename and delete of a folder; a person switched off, on and removed; a folder that was on the disk keeps its files and its owner; a new folder with the name of a full one that was deleted takes files; the same after a restart |
| By hand, macOS 26, Finder and `mount_smbfs` | the app's pages made the person and a folder of 200 MB. Finder copied 60 and 120 MB; a third file of 120 MB was refused in one run (error -43, which does not name the reason) and went in when copied right behind the others in the next. Past the margin the Mac ejected the drive; connected again, writing was refused and deleting worked, and 12 s after making room files went in |
| Local gate, macOS, Node 24.12.0 | lint, typecheck, unit 2,034 + 2 skipped, integration 798 + 4 live-Docker skipped, build + e2e 124, catalog verify/hash and `openapi --check` all pass |
| Live, a physical x86-64 test server, 2027-01-01 | updated to this build from a local archive; the daemon answers and the 17 running containers are the same as before |
| Not run | installing Network Drive through Harbor on a real server; Windows, phones, Time Machine |

## 0.59.5 (decision 368)

| Check | Result |
|---|---|
| `pnpm gate` on macOS (Apple Silicon, Node 24.12.0), 2026-12-31 | unit 2,028 + 2 skipped, integration 797 + 4 live-Docker skipped, e2e 124 |
| `tests/integration/update-selected.test.ts` (fake Docker) | only the picked apps update; one app updates while the images of the next three come down, and all five keep the containers they had until then; a failed download leaves the app as it was |
| `tests/integration/power-cut-swap.test.ts` (fake Docker) | a cut during the download leaves the app installed on its old revision, with nothing to repair |
| Docker Compose 5.1.0, `config` | accepts the file that names only images |

Not checked live: updates on a real server, how much time the downloads side by side save, and Compose 2.29 with that file.

## 0.59.4 (decision 367)

| Check | Result |
|---|---|
| `pnpm gate` on macOS (Apple Silicon, Node 24.12.0), 2026-12-31 | unit 2,026 + 2 skipped, integration 792 + 4 live-Docker skipped, e2e 122 |
| `tests/integration/lan-ca.test.ts`, `lan-https.test.ts` | another name or LAN address makes the certificate outdated, a Docker bridge that went away does not; the observer renews it with the same CA and makes a 0700 state dir 0710; an open listener serves the new certificate |
| Live, the test machine (not named `harbor`, Caddy on :443) before, 0.59.3, 2026-12-31 | https on :443 fails with a TLS internal error; Caddy's log: `open /var/lib/harbor/tls/server.crt: permission denied`; the certificate lists `harbor.local` first |
| Live, the same machine self-updated 0.59.3 → 0.59.4 (unsigned local archive), nothing done by hand | five seconds after the start the log says *LAN HTTPS certificate renewed*, then *caddy config reconciled* with `lanHttps: true`; the state dir is 0710; the console on :443 and an app on :38080 serve `CN=<machine>.local` without `harbor.local`, verified against the CA; the CA is the one from October; all 15 containers still run |

Not checked live: renaming a machine while Harbor runs, and the new CA name (a CA that exists keeps its name).

## 0.59.3 (decision 366)

Console only. **Not run on a real server, a real phone, Safari or Firefox before the release.**

| Check | Result |
|---|---|
| `pnpm gate` on macOS (Apple Silicon, Node 24.12.0), 2026-12-30 | unit 2,024 + 2 skipped, integration 789 + 4 live-Docker skipped, e2e 122 |
| `tests/unit/web-contrast.test.ts` | every text colour on Home has 4.5:1 on its plate over a pure white and a pure black picture, dark and light |
| Home looked at in Chromium over a busy test picture and without one, dark and light, laptop and phone, with two extra disks (made up in the browser) | everything is easy to read; folded, the panel is one line |

## 0.59.2 (decision 365)

Console only. **Not run on a real server, a real phone, Safari or Firefox before the release.**

| Check | Result |
|---|---|
| `pnpm gate` on macOS (Apple Silicon, Node 24.12.0), 2026-12-30 | unit 2,020 + 2 skipped, integration 789 + 4 live-Docker skipped, e2e 121 |
| The rule on the 163 icons of the store, looked at in one picture | 145 bring their own tile, 18 are see-through logos and keep the plate; none in the wrong group |
| A dark icon with round corners on Home over a busy picture, before and after | the white edge is there before and gone after |

## 0.59.1 (decision 364)

Console only. **Not run on a real server, a real phone, Safari or Firefox before the release.**

| Check | Result |
|---|---|
| The groups of `pnpm gate` on macOS (Apple Silicon, Node 24.12.0), 2026-12-29 | unit 2,018 + 2 skipped, integration 789 + 4 live-Docker skipped, e2e 120. The browser tests ran twice: in the first run one found that a new picture showed only after a reload (fixed), and the Mac went to sleep during another |
| `tests/unit/web-contrast.test.ts` | every text colour has 4.5:1 on the bare page over a pure white picture (dark) and a pure black one (light) |
| App Store, Settings and Home looked at in Chromium over a busy test picture, dark and light, laptop and phone | the words are easy to read; Home is as before |

## 0.59.0 (decisions 351–363)

A release of the console, plus the connection settings of a space. **Nothing of it ran on a real server, a real phone, Safari,
Firefox or with a screen reader before the release.** The space connection (decision 355) is proven with fakes only.

| Check | Result |
|---|---|
| `pnpm gate` on macOS (Apple Silicon, Node 24.12.0), 2026-12-29 | all groups green in 331 s: unit 2,015 + 2 skipped, integration 789 + 4 live-Docker skipped, e2e 120 |
| `tests/integration/upgrade-jump.test.ts` with the new frozen state of 0.58.0 | a database written by 0.58.0 opens in 0.59.0; the schema stays at 14 |
| `tests/unit/space-connection.test.ts`, `tests/integration/space-connection.test.ts` | what a space decides, what an app keeps, who restarts, and that a change which opens an app further is refused without its confirmation |
| `tests/e2e/a11y.spec.ts` (axe, dark and light, and at phone width) | no serious finding on Home, App Store, app window, space window, Who can open my apps, every page of Settings, login and setup |
| Pages looked at in Chromium at 1440 and 390 px, dark and light, next to the approved drawing; many at 320 px too | same layout; where the drawing said more than Harbor knows, the console says less (decision 361) |

**Known limit:** Harbor 0.58 does not know the connection settings of a space. After going back to 0.58 each app follows its own setting again.

## 0.58.0 (decisions 235–350)

Live on one new cloud server (Ubuntu 24.04, x86-64, 4 processors, 8 GB), 2026-12-28 and 29, real Docker. "Cut" means: the power went off
(`sysrq b`, no shutdown) while the queue showed that phase. The data was compared by checksum or by a marker file.

| Check | Result |
|---|---|
| The acceptance suite, server wiped first (`run-vm-tests.mjs --fresh`, archive of commit 0bd4539) | 17 of 17 passed: [evidence/vm-2026-12-29T00-31-57](evidence/vm-2026-12-29T00-31-57/report.md). Not run: addresses on the internet (`--exposure`) |
| Update from 0.57.0 (installed with the public one-liner) with three apps | the app containers were not touched, all healthy, data there |
| Restart of the machine with encrypted apps | they stay locked until the first login, then all start |
| Password reset, then `recovery reconnect` with the 12 words | encrypted apps and backups work again; installs work before and after |
| Encrypt an app with 3 GB, cut while copying | *not encrypted, its original data was not changed*; Repair starts it, same checksum; the second *Encrypt* works, same checksum |
| Restore, cut while restoring | *Put it back* (`harbor repair`) brings back the data from before the restore, same checksum; no folder left over |
| Update of an app, cut while the image downloads | **found a bug:** Harbor did not start again. `harbor.lock` named a process number that an app's container had after the restart. Fixed (`tests/unit/process-lock.test.ts`); with the fix Harbor started on the same stuck machine, and Repair finished the update with the data |
| Backup, cut while it writes | the app starts again by itself after the login, the bell says so, the next backup works |
| Update of Harbor to a build that does not start | back on the old version after 94 s; the app containers were not touched. **Found:** Settings said *Updating* for ever. Fixed (`tests/unit/web-self-update-text.test.ts`) |
| A drive with a whole app on it is pulled out, then comes back | the app stops within 5 s, the bell says why; 10 s after the drive is back the app runs with its data. **Found:** an ext4 drive owned by root led to *Format*. Fixed (`tests/unit/install-location.test.ts`) |
| The disk is full (0 bytes free) | login, a restart of Harbor and the apps work; the bell says it, and stops saying it when there is room |
| The database is damaged | the page and `harbor` say so in plain words, the apps keep running; after `recovery restore-copy` Harbor was up in 10 s |
| Encrypted apps newer than that copy | **Found:** no way back into Harbor. Fixed (`tests/integration/database-recovery.test.ts`); on the same machine `harbor adopt` then took back an app installed later and an app encrypted later, with their data |
| `harbor uninstall --keep-data`, then a new install | all apps healthy after `harbor repair`, data there |
| Harbor is gone, only the recovery file, the disk and a backup are left | new install, `recovery import`, login with the old password: 7 apps back with *Remove* and *Reinstall*, one whose folder was deleted back with *Restore* from the backup; all 8 healthy, data there |
| `systemctl restart docker` | all 8 apps healthy after 7 s |
| Install of an app with a database, cut while the images download | the bell says so; `harbor repair` goes on from there, the app answers |
| Update of Harbor, cut right after the new program was in place | Harbor starts on the new version and says its last setup steps did not finish; the same update again finishes them |
| An app adopted with the 12 words | **Found:** after every restart Harbor asked for a passphrase the app never had. Fixed (`tests/integration/database-recovery.test.ts`); after a reboot the login opens it, data there |
| A new app: `packages init`, `validate`, `add`, `install` | runs, without touching the files that `init` wrote |
| API tokens | *read, plan*: the install waits for a person (exit code 3), `tokens approve` runs it; *operate* stops an app but cannot see the sessions; a revoked token gets nothing |
| `systemctl restart harbor` during an install (Excalidraw, Nextcloud) | **Found:** *failed*, with Docker's raw text. Fixed (decision 349): *cut short*, and `harbor repair` finishes the install |
| Password in front of an app | a browser is sent to the login page, a program gets 401 |
| An app without internet | no way out, no `CAP_NET_RAW`, still answers on the network |
| Every app of the store (163, catalog of 2026-12-28), one after the other: install encrypted, wait until it answers, uninstall completely | 162 healthy; the slowest was ComfyUI with 264 s. "Healthy" is the package's own check, not a test of the app's features. IP Lookup refuses without a VPN, as it should, and was tried without internet. **Zeronote cannot be installed any more:** its source and its image are gone |
| Gitea, Forgejo, encrypted | **Found:** an app that runs as a user of its own could not enter its data folder (in 0.57 too). Fixed (decision 350, `tests/unit/home-layout.test.ts`); both healthy |
| Home Assistant, first start | **Found:** its package restarted it before it could take the signal, which stopped the container. Fixed in the package (harbor-apps, revision 9); tried by hand on the same image: no restart of the container |
| An image that was taken down (Zeronote) | **Found:** *esent locally*, the end of a cut line. Fixed (`tests/unit/plain-errors.test.ts`, `compose-cli.test.ts`): *A part of this app could not be found where it is published* |
| Kavita with a folder of books that belongs to root | **Found:** refused without saying how to fix it. Fixed (`tests/unit/bind-marker.test.ts`); with the command it now shows, the install worked and the books kept their owner |
| `pnpm gate`, macOS arm64, 2026-12-28 | all groups green in 472 s: unit 1,826 + 2 skipped, integration 757 + 4 live-Docker skipped, e2e 96. Two gates side by side on one Mac, a few commits earlier: both green in 526 s |
| Not checked | addresses on the public internet with a real domain; a graphics card; a real VPN provider; IDrive |

## 0.57.0 (decision 226)

| Check | Result |
|---|---|
| Live sign-in, 2026-12-24 | the operator signed in to GitHub through getharbor.app from a local Harbor on macOS (real GitHub, relay and git; fake Docker), saw their repositories and installed one |
| Live repository list, same Harbor | 116 repositories, 12 with `harbor/manifest.yaml`, none unknown, in 3.0 s. One question for 100 repositories took 4-6 s, 25 at a time side by side 1.5 s |
| Unit, integration, e2e | relay handler and sealing (`github-relay.test.ts`), client (`github-client.test.ts`), accounts and sources (`github-accounts.test.ts`), the console flow with the combobox (`ui.spec.ts`) |
| `pnpm gate`, macOS arm64, 2026-12-24 | all 6 groups green in 252 s: unit 920 + 2 skipped, integration 507 + 4 skipped, e2e 54 |
| Not checked | the flow on an Ubuntu Harbor with real Docker; the device code against real GitHub; whether GitHub's install page brings the way back to `/success` |

## 0.56.1 (decision 234)

| Check | Result |
|---|---|
| Found on .192, 2026-12-24 | after `harbor expose immich-new …` Caddy's `apps.tls` was `{}` and `harbor.local` failed the TLS handshake (alert 80); the observer's next reconcile at 04:54:06 brought it back |
| Integration (`https-only.test.ts`) | new test fails without the fix (`lan-https-console` missing from the runner's load) and passes with it: every Caddy config loaded during a public expose and unexpose keeps the LAN HTTPS route and `server.crt` |
| `pnpm gate`, macOS arm64, 2026-12-24 | all 6 groups green in 248 s: unit 906 + 2 skipped, integration 491 + 4 skipped, e2e 53 |
| Not checked | the fixed release on .192 (update, then move an address and check `https://harbor.local/`) |

## 0.56.0 (decision 233)

| Check | Result |
|---|---|
| `pnpm gate`, macOS arm64, 2026-12-23 | all 6 groups green in 252 s: unit 906 + 2 skipped, integration 490 + 4 skipped, e2e 53 |
| Unit (`app-home.test.ts`, `recovery-check-text.test.ts`) | words tidied (case, spacing), unknown words named by position; the card opens only the `installation` envelope; passphrase, own words (any case) and card open the home; the manifest is byte-identical after the checks; an unreadable home throws |
| Integration (`app-homes.test.ts`) | the current card checks as `current: true` and opens the drive app; a typo answers `unknownWords: [3]` without scrypt; another card is `current: false`; the passphrase check answers yes/no; 10 wrong answers, then 429 RATE_LIMITED on both routes; nothing in the manifest changes |
| e2e (`setup.spec.ts`, `ui.spec.ts`) | Settings → Recovery key → *Check it…* with the wizard's words: a typo names word 12, the right words in capitals say *Yes: this is your current Harbor recovery key.*; memos → *Check passphrase…* answers No, then Yes |
| Not checked | a real fscrypt box (the checks read only manifest.json, no kernel step) |

## 0.55.2 (decision 232)

| Check | Result |
|---|---|
| `pnpm gate`, macOS arm64, 2026-12-23 | all 6 groups green in 245 s |
| Unit (`web-time.test.ts`) | en-US 12-hour, en-GB and de-DE 24-hour; HH:MM to hour/minute/AM-PM and back (midnight, noon, 20:00); minutes every 5 plus an odd one |
| e2e (`ui.spec.ts`, locale fixed to en-US) | the schedule reads 2 : 00 AM; PM changes the sentence to *Every night at 2:00 PM, your time.* |
| `pnpm dev:ui`, Playwright screenshots 1280 and 390 wide, dark | hour, minute and AM/PM on one row; on the phone they wrap together under the *How often* buttons |
| Not checked | Carlos's box in his browser |

## 0.55.1 (decisions 230–231)

| Check | Result |
|---|---|
| Local gate, serial, macOS arm64, Node 24.12.0, 2026-12-23 | lint, typecheck; unit 899 passed + 2 skipped; integration 489 passed + 4 skipped (490 s); build + e2e 53 passed (3.8 min); catalog verify + hash; openapi --check |
| `pnpm gate`, same machine, twice | 250 s and 257 s, all 6 groups green (quick 42 s, shards 115–153 s, e2e ~255 s). Before the port bands: 7 failures in 3 shards (EADDRINUSE on overlapping app ranges) |
| Unit (`backups.test.ts`, `web-backups.test.ts`) | windows in America/Mexico_City and UTC from the same instant, the weekday in the zone, New York's spring-forward gap and fall-back, moving a window between zones with its day, zone names refused; the console's `policyIn` / `windowIn` |
| Integration (`backups.test.ts`) | a policy saved in UTC then in America/Mexico_City: an app's own 03:30 becomes 21:30; a bad zone is 422 |
| Not checked | the page in a browser against Carlos's box (UTC machine, UTC-6 browser): after the update the form should read 20:00 and *Every night at 8:00 PM, your time.* until saved |

## 0.55.0 (decision 228)

| Check | Result |
|---|---|
| Local gate, macOS arm64, Node 24.12.0, 2026-12-23 | lint, typecheck, openapi --check; unit 890 passed + 2 skipped (`web-backups.test.ts`: presets, the restore sentence, a run's total by size); integration 488 passed + 4 skipped; build + e2e 53 passed (the backups test now checks the schedule in words, a preset saved, the per-app switch); catalog verify/hash pass |
| `pnpm dev:ui`, Playwright screenshots at 1280 and 390 wide, dark | status line with the check; *Back up now* with two apps switched on: total bar by size, one app copying with its own bar, two *Waiting its turn*; weekly with its day and the time on one row; Custom shows the three numbers; phone width stacks without overflow |
| Not checked | against a real daemon with a real backup run (the console reads the same `activity` and `lastRun` it did before) |

## 0.54.2 (IDrive app 0.1.2)

| Check | Result |
|---|---|
| Found on a real machine, 2026-12-23 | after updating the IDrive app to 0.1.1, *Test and add* still answered 503: the update recreated the container under a new hostname, and no IDrive device carried it |
| `images/idrive/test.mjs` (22) | a made-up `CONFIGURATION_FILE`, scrambled as the client's `encryptString` does: read back, `BACKUPLOCATION`'s device id unwrapped; none when the field is empty or missing |
| Live, Docker Desktop, the IDrive test account, 2026-12-23 | a copy of the signed-in client volume, every `utf8.cmd*` deleted, a fresh `/data`, a new container hostname that matches no device: the box read the device from `CONFIGURATION_FILE`, was ready, restic `init` + `backup` + `check --read-data`: no errors, 5 files on IDrive. Test folder removed |

## 0.54.1 (IDrive app 0.1.1)

| Check | Result |
|---|---|
| Found on a real machine, 2026-12-23 | IDrive app installed from the catalog and signed in, page *Up to date*, but Settings → Backups *Test and add*: `unexpected HTTP response (503)`. The client writes `utf8.cmd_getquota` only during its own backup jobs, which the new app never runs |
| `images/idrive/test.mjs` (21) | command files: account options only, none without a target or a device; the device list parsed; IDrive's `5c0b`/`4b5z` wrapper |
| Live, Docker Desktop, the IDrive test account, 2026-12-23 | every `utf8.cmd*` deleted and the box wiped, container hostname = the device IDrive's setup created: the box asked IDrive for its server and devices, saved the same device id the client had used, and was ready; restic `init` + `backup` through it, 6 files on IDrive, `check --read-data` with an empty cache: no errors. Test folder removed |

## 0.54.0 (decision 227)

| Check | Result |
|---|---|
| CI on `backup-providers`, 2026-12-22 | lint, typecheck; unit 886 passed + 1 skipped; integration 488 passed + 4 skipped (`lan-https` failed once, as in earlier runs; `auto-updates` failed twice: the test read notifications before the observer tick that saw the manual app's new revision, it now waits for that row); e2e: *public addresses wizard* raced with the Domain field's suggestion (`memos.example.comphotos.example.com`), test now waits for the suggestion |
| `tests/integration/backup-place-app.test.ts` (6) | format refuses an unknown endpoint or an operator-typed secret; offered once after install; added with a loopback URL, the app's password not stored; never backs itself up; purge refused while the place exists, allowed after removing it; a stopped app tests as unreachable |
| `images/idrive/test.mjs` (19, node --test) | prompt parsing, the vault's auth and path; the box against a fake IDrive: packs first then index/keys/config then restore points; nothing kept but config and keys; reads fetched and checked against their SHA-256 names; parallel writes and reads never pass the cap; a delete reaches IDrive, locks never leave; a wiped box rebuilds its manifest from IDrive; a restart keeps the manifest and the files still waiting |
| Live, Docker Desktop (Apple silicon, amd64 under Rosetta), Carlos's IDrive personal account, 2026-12-22 | `idevsutil_dedup` direct: upload, `--items-status`, download (same SHA-256), `--delete-items` (quota back). The app with a 64 MiB cap and restic 0.18.0 as a separate container: 192 MiB backup peaked at 65 MB here, idle box 604 bytes, IDrive held all 17 files; second backup added 19 MiB; `check --read-data` with an empty cache: no errors (peak 53 MB); full restore with an empty cache identical (525 files); `forget --prune` deleted 3 files on IDrive; a wiped box rebuilt its manifest (19 files) and restic found the restore point. Test folders removed from the account afterwards |
| Not checked | a Harbor backup run into the app on a real Linux host (macOS uses the fake backup engine); the console's app place in e2e |

## 0.53.0 (decision 223)

| Check | Result |
|---|---|
| Local gate on `rc/0.52.0` work (moved to `rc/0.53.0`), macOS arm64, Node 24.12.0, 2026-12-12 | lint, typecheck, openapi --check; unit 883 passed + 2 skipped; integration 482 passed + 4 skipped; build + e2e 53 passed; catalog verify/hash pass |
| `tests/unit/trusted-permissions.test.ts` + `tests/integration/permissions.test.ts` | `kvm` validates, is not trusted-only, orders after `browser-sandbox`; `RootKernelProvider.kvm()` follows `/dev/kvm` under its root; a plan while `/dev/kvm` is missing → 409 `KERNEL_MODULE_MISSING` naming VT-x; accepted install renders `devices: [/dev/net/tun:/dev/net/tun, /dev/kvm:/dev/kvm]`, `cap_add: [NET_ADMIN]`, no `privileged` |
| Live, the test machine (x86-64, Ubuntu 24.04, kernel 6.8), 2026-12-12, plain `docker run` with the flags Harbor renders (not through Harbor) | `qemux/qemu@sha256:e7f6fda5…` with only `--device /dev/kvm:/dev/kvm` and `NETWORK=user`: the viewer answers 200 within 5 s (during the download); `BOOT=kali` (installer ISO) boots with `accel=kvm` and its installer gets an address over DHCP. With `net-admin` + `tun` QEMU's NAT setup fails on this host (iptables comment match missing) and falls back to passt, so the app asks for `kvm` alone. Kali's ready-made `kali-linux-2026.3-qemu-amd64.7z` needs `BOOT_INDEX=1` (else the empty extra disk boots first: *No bootable device*); then the login screen shows about 30 s after start, the qcow2 on the volume is opened read-write and changes, and a restart reuses it without a download. Test containers and volumes removed |
| Live through Harbor, the test machine self-updated 0.52.0 → 0.53.0 (local unsigned archive, `--allow-unsigned` as root), 2026-12-12 | the Virtual Machine app (harbor-apps branch `virtual-machine`, uploaded as a zip, installed `--unencrypted` because the machine key was locked after the restart): the plan lists *vm: Run virtual machines … /dev/kvm*; install succeeded, readiness 200 on the first probe; the container has `Devices: [/dev/kvm]`, no `CapAdd`, not privileged; QEMU runs with `accel=kvm` and boots Kali 2026.3 from its disk; a browser at `test-machine.local:18088` gets 303 to `/.harbor-gate/login` (app login on, required). Every other app came back running |
| Decision 224, the test machine 2026-12-12 | Carlos's *Add WireGuard file* failed: `harbor-egress@tunnel-set` → `ip link add dev hb-vpn0 type wireguard … Unknown device type`; `wireguard.ko.zst` present for 6.8.0-147, not loaded; `/proc/sys/kernel/modprobe` empty, no sysctl file sets it; the privileged redroid container's `/system/etc/init/hw/init.rc:22` writes it. Fix: `loadWireguard` (`modprobe wireguard`) before `ip link add`; `tests/unit/egress-apply.test.ts` (modprobe called; missing module → `KERNEL_MODULE_MISSING`), `tests/integration/vpn.test.ts` 15/15. Fixed build reinstalled on the test machine |
| Decision 224 (nft), the test machine 2026-12-12 | Carlos's retry then failed in `nft -f` (`reject`, `masquerade`). Check mode on the test machine's kernel with `kernel.modprobe` empty: the rendered egress ruleset (a VPN app + an offline app, with and without a tunnel) is refused at every `ct`, `fib`, `dnat`, `redirect`, `reject`, `masquerade`; after `modprobe` of `EGRESS_NFT_MODULES` (all seven present for 6.8.0-147) `nft -c -f` accepts both. Unit: egress/guard root-step argv now start each load with the modprobes; unit 885 + 2 skipped. Fixed build reinstalled; the end-to-end retry with a real WireGuard file is Carlos's |

## 0.52.0 (decision 222)

| Check | Result |
|---|---|
| Local gate on `rc/0.52.0`, macOS arm64, Node 24.12.0, 2026-12-07 | lint, typecheck; unit 881 passed + 2 skipped; integration 480 passed + 4 skipped (one full-suite run timed out `lifecycle.test.ts` *Docker unavailable…*; the file alone passed 15/15); build + e2e 53 passed; catalog verify/hash and openapi --check pass |
| `tests/integration/git-private-sources.test.ts` (fake git, now several branches per repository) | missing branch → 404, nothing changed; a branch declaring another `metadata.id` → `INVALID_PACKAGE`, source unchanged; a good branch is fetched with the stored token, imported, keeps id/token/redeploy switch; the same branch again fetches nothing; a branch whose head is older than the imported revision is refused and the source stays; later checks follow the new branch; log line *git source branch changed*; CLI `harbor sources branch` |
| e2e `ui.spec.ts` (private sources test) | *Branch* form: a missing branch shows the error, `next` is followed, the row shows the branch and commit and still *private (token stored)* |
| Not checked | live: no Harbor runs 0.52.0 yet |

## 0.51.0 (decisions 212–221, coding-standards audit 2026-11-28 and the review of #33)

| Check | Result |
|---|---|
| Local gate on `rc/0.51.0`, macOS arm64, Node 24.12.0, 2026-11-28 | lint (now typed, with `switch-exhaustiveness-check` and the import boundaries), typecheck; unit 873 passed + 2 skipped; integration 476 passed + 4 skipped (one expectation in `queue.test.ts` updated: the stopping backup worker now names its own run, decision 218); build + e2e 53 passed; catalog verify/hash and openapi --check pass |
| Self-update (`tests/unit/selfupdate-rollback.test.ts`, injected fs/exec/health) | a fake new-release bootstrap pushes the DB one schema version ahead and leaves a WAL; `openState` refuses it, and after rollback it opens again: rolled back after a failing exit, a timeout, and a daemon that never answers; failed keeps the DB copy and names `--allow-downgrade`; success deletes the copy; missing `harbor.db` refused with the daemon restarted; tree restore over leftovers of a killed run; the time budget stays under `TimeoutStartSec` |
| Docker (`tests/unit/dockerode-adapter.test.ts`, `tests/integration/docker-hang.test.ts`) | the real adapter + dockerode + docker-modem against a fake engine on a unix socket: no answer → `timeout`; headers then a never-ending body → `timeout`; ping on a hung engine → unavailable; 404/409/500/304, ECONNRESET, ENOENT mapped. A stop hung on Docker ends in needs_action and the next install succeeds; a hung observer tick is abandoned |
| Root handoffs (`tests/unit/root-handoff.test.ts`) | bounded start → stop → is-active; an unconfirmed stop fails closed and gates the next step; transfer then destroy blocked until inactive; a status with another request id is no verdict; daemon waits exceed the unit timeouts; polkit allows `stop` on exactly four templates |
| Real adapters on faked transports (58 new unit tests) | compose argv (`--pull never`, `--no-build`, no `--remove-orphans`, `--wait-timeout` math), timeout/exit mapping; Caddy admin against a loopback server; app-crypto readiness order and key file never in argv; egress nft before ip rules; guard boot copy only after a successful load; restic SIGINT on give-up |
| Exhaustiveness and boundaries (`tests/unit/exhaustive.test.ts`, `tests/integration/runner-guards.test.ts`) | an unknown operation kind ends in needs_action without touching the app; a throwing notifier after a succeeded auto-update leaves it succeeded; lint rules checked with throwaway violating files (since deleted) |
| Backups, egress, guard, settings (`backup-run-finishes`, `vpn`, `access-guard` integration; `settings-file-corrupt` unit) | a missing home manifest ends the run failed with the notification and the next auto-update is held with that reason; a failed egress put-back is logged, notified, retried with backoff and recovers; a corrupt address book and settings file are kept aside, never overwritten |
| Review of #33 (decision 221: `fence.test.ts`, `tree-swap-recovery.test.ts`, `docker-hang` + `links-secrets` integration) | the fake's hung calls can now be released late. A configure abandoned on a hung `ping` with a new operator secret: after the release the secret file still holds the old value (on the code before the fix it held the late value: test seen failing). A stop abandoned on `stopContainer` resumes while the next install runs and adds no event and no app change. A replaced observer tick whose `ping` answers "available" late does not overwrite the newer "unavailable" (seen failing before the fix). The recovery shell step run with `/bin/sh` on temp trees: missing target → `.rollback` back, else `.failed`; an existing target or a half copy is untouched; both units carry it |
| Local gate after the review fixes, 2026-11-29 | lint, typecheck; unit 881 passed + 2 skipped; integration 479 passed + 4 skipped; build + e2e 53 passed; catalog verify/hash and openapi --check pass |
| Not checked | anything live: the DB rollback as root with real systemd, Docker timeouts against a wedged engine, the root-step `systemctl stop` under polkit (the new rule reaches a machine only with this release's bootstrap). An update FROM 0.50.0 still runs 0.50.0's apply step |

## 0.50.0 (decision 211)

| Check | Result |
|---|---|
| Local gate, macOS arm64, Node 24.12.0, git 2.39.5, 2026-11-24 | lint, typecheck; unit 760 passed + 2 skipped; integration 463 passed + 4 skipped; build + e2e 53 passed; catalog verify/hash and openapi --check pass. After the gate, the notify-on-transition fix and the version bump: lint, typecheck, the two git-source integration files, and unit (760 + 2 skipped, `--maxWorkers=4`) re-run green. Full-parallel unit runs during that hour stalled every in-flight test for 200–900 s while another session ran a different project's tests on the same Mac; unmodified `main` in a clean worktree stalled the same way |
| `tests/unit/git-auth.test.ts` | env: no token → prompts off, `credential.helper` emptied, no header; token → `http.https://github.com/.extraHeader` = `Authorization: Basic base64(x-access-token:…)`, the clear token in no env key or value; redaction of the token, header, base64 payload and `user:secret@`; refusals classified (sign-in wanted, token refused, GitHub's *Repository not found* with a token); a credentialed URL refused without echo; tokens with spaces/CR/LF refused. **Real git** against a local HTTP server: the right token lists the branch and the server saw the exact Basic header; a wrong one is *the repository refused the token* with no form of it in the error; no token sends no header |
| `tests/integration/git-private-sources.test.ts` (fake git) | no token → `SOURCE_REFUSED` and nothing added; wrong token refused, not stored, not echoed; add with the token (`hasToken`), install, redeploy on commit with every ls-remote/clone carrying the token; expired token → named error, note on the source, one notification that stays dismissed; replace (wrong refused, right accepted, note and bell cleared, next check uses it); restart without login → poller skips (logged once), manual check `MACHINE_KEY_LOCKED`, works after `account/unlock`; no form of any token in sources, instances, operations, events, notifications, Harbor's log, diagnostics or **any file under the state folder**; remove token, remove source deletes `sources.tokens`; CLI: refused without a token (exit 5), `--token-stdin`, TOKEN column, `sources token --token-stdin` (wrong exit 5), `--clear`, remove, no token in any output |
| e2e `ui.spec.ts` (new test) | *+ Your own app → Git repository*: sign-in refusal, *Access token* is a password field, wrong token refused with the recommended scope, right token adds *Private Notes*; *Your repositories* shows *private (token stored)* and never the token; *Token* form: wrong refused, right accepted, *Remove token*, *Forget* |
| Live, real GitHub (macOS, `GitCli` directly, 2026-11-24) | private `carlosalaniz/dritmo` with the `gh` CLI's OAuth token as the token: no token → *asked for a sign-in*; a made-up token → *the repository refused the token*; the real one → `ls-remote` head `ea44b8b3f823`, shallow clone at the same commit, `harbor/` read (README.md, compose.yaml, icon.png, manifest.yaml); the token in no error text. Script not kept (it only called `GitCli`) |
| Not checked | a fine-grained personal access token specifically (the OAuth token uses the same Basic mechanism); GitLab/Gitea; the whole flow (add → build → install → redeploy) on an Ubuntu host with the real daemon; `harbor.service`'s sandbox with the env-config header |

## 0.49.0 (decision 210)

| Check | Result |
|---|---|
| e2e `ui.spec.ts` (new test) | on a Home with 21 apps: create an empty space, drag the first app (a picture icon) onto it with the mouse; the page scrolls itself to the space below the fold; the app lands in the space and stays there after a reload; drag it back to the main grid; share the space, drag again: the confirmation shows the *databases included* warning, Cancel leaves the app out, *Move into Dragged* puts it in; delete the space |
| e2e `ui.spec.ts` (existing) | arrange, spaces (decision 202) and the rest unchanged: 51 passed with `setup.spec.ts` |
| Console preview (`pnpm dev:ui`, dark and light, 1280 wide, the photo wallpaper from Carlos's screenshot) | Edit, New space and Arrange read over the picture; the space under a lifted tile shows a dashed accent outline and *Drop to move here* |
| Not checked | a real touch device (hold to lift, then drag across groups); a live Harbor (the change is console-only: the same `PATCH /v1/spaces/:id` the Edit dialog sends) |

## 0.48.0 (decisions 207–209)

| Check | Result |
|---|---|
| Local gate, macOS arm64, Node 24.12.0, 2026-11-20 | lint, typecheck; unit 749 passed + 2 skipped; integration 452 passed + 4 skipped; build + e2e 51 passed; catalog verify/hash and openapi --check pass |
| `tests/unit/access-guard.test.ts` | address parsing (host bits zeroed, RFC 5952 IPv6, refusals), root's re-validation (injection text, too-wide ranges, 1024 cap), ruleset order (exempt → allow → count → drop on 443), parsing a real `nft -j` answer from nft 1.0.9, the MMDB reader on a database written by the test, a lookup app's answer cut to known fields, units and polkit |
| `tests/integration/access-guard.test.ts` (fake provider) | off by default and nothing asked of root; on with an empty list; entries normalised and refusals (bad, duplicate, too wide, LAN, tailnet, bad tag, past expiry); counters folded across a reload (40 + 5 read before the reload + 2 after = 47); allowed-later addresses; tags, local location, online refusal without an app; busy notification once, never for tagged; expiry notification and removal; label change asks nothing of root; fail closed (failed apply keeps list and switch); `requireVpn` refused without a VPN, never direct, offline allowed; `provides.ipLookup` asked on `127.0.0.1:<hostPort>/v1/lookup` with unknown fields dropped |
| e2e `ui.spec.ts` (decision 207) | Settings → Allowed addresses: a LAN address refused with the reason, an IPv6 /64 added and normalised, the question before *Allowed list only*, edit with an expiry, remove, back to Everyone |
| Kernel, Ubuntu 24.04 container on Docker Desktop (nft 1.0.9), 2026-11-20 | Harbor's generated ruleset (`allow 198.18.9.20`, own `198.18.9.40`) loaded and reloaded; HTTP to :443 from .20 and .40 → 200, from .50 (twice) and .51 → dropped (curl timeout); `nft -j list set … seen4` parsed to .50 = 4 packets, .51 = 2 |
| `systemctl enable harbor-guard.service` without Caddy (Ubuntu 24.04 container) | exit 0; symlinks in `multi-user.target.wants` and `caddy.service.requires` (systemd notes the missing caddy.service) |
| DB-IP Lite 2026-11 (country + ASN) with Harbor's reader | 8.8.8.8 → US / AS15169, 1.1.1.1 → AU / AS13335, IPv6 and `::ffff:` addresses answer, 192.168.1.1 → none |
| IP Lookup image (`images/ip-lookup`) | `node --test` 12 passed; built and run on Docker Desktop: /healthz 200, bad ip 400, a real unauthenticated ipinfo answer, cached on the second call, runs as uid 1000 |
| Live | **Not run yet.** A droplet with Caddy and a public name: turn the list on, reach the app from an allowed address, see another dropped and counted, reboot and see Caddy wait for `harbor-guard.service` |

## 0.47.1 (decision 206)

| Check | Result |
|---|---|
| Live, a real machine, Plane 1.4.3 published at its public domain, 2026-11-20 | Chrome login → *CSRF Verification Failed* (the API logs `POST /auth/sign-in/ 200`, Plane's failure view). Response headers carried `referrer-policy: no-referrer` from Harbor's Caddy route. With curl: the same POST with `Origin: https://<domain>` passes CSRF (`USER_DOES_NOT_EXIST` redirect), with `Origin: null` it shows *CSRF Verification Failed* |
| `tests/unit/exposure.test.ts` (decision 206 test) | a public route sets `Referrer-Policy: strict-origin-when-cross-origin` and `nosniff`, never `no-referrer`; fails on 0.47.0 |

## 0.47.0 (decision 205)

| Check | Result |
|---|---|
| cgroup v2 on Docker Desktop 29.2.1 (arm64), 2026-11-16 | `docker run --cpu-shares N`: unset → cpu.weight 100, 2 → 1, 128 → 20, 512 → 59, 1024 → 100, 262144 → 10000 (runc's newer conversion; older runc maps 1024 → 39, hence "normal" renders nothing). `docker update` on a running container sets shares, `--cpus` and `--memory/--memory-swap`, but `--cpus 0` leaves 1.5 in place and `--memory -1` is refused: removing a limit needs a new container |
| `tests/unit/resources.test.ts` | package bounds (cpu_shares 2–1024, cpus > 0, mem_limit 32m–1024g and its syntax), other resource keys still refused (`cpuset`, `cpu_quota`, `memswap_limit`, `mem_reservation`, `pids_limit`, `deploy`), sizes (`512m`, `2g`, `1.5G`), normal renders nothing, host clamp, operator over package (null removes, absent follows), live vs re-create, request bounds against the host, stored choice read defensively, review lines, render unchanged for an app with no limits |
| `tests/integration/resources.test.ts` (fake adapter) | an uploaded package with a background worker (`cpu_shares: 128`, `mem_limit: 256m`): rendered per service; priority low + 1 core + 512 MiB applied with two `docker update`s and no re-creation, stored in settings.json and in the rendered file; kept across Restart; removing the CPU limit re-creates; a stopped app gets the package values back at its next start (event *CPU or memory limits changed while it was stopped*); limits beyond the machine and a no-op change refused; `harbor limits` changes and shows them |
| Live, `HARBOR_LIVE_DOCKER_SOCKET` on Docker Desktop 29.2.1 (arm64), 2026-11-16 | BentoPDF: background + 0.5 cores + 256 MiB → same container id and start time, HostConfig CpuShares 128 / NanoCpus 5e8 / Memory = MemorySwap = 256 MiB, the container's `cpu.max` reads `50000 100000` and `memory.max` 268435456; Restart keeps them; priority default + CPU none re-creates (CpuShares 0, NanoCpus 0, `cpu.max` `max 100000`, memory kept). **Not run yet:** an x86-64 Ubuntu host (older runc conversion) |
| e2e `ui.spec.ts` (decision 205 test) | FreshRSS: Settings → *CPU and memory* shows *Normal priority · no CPU limit · no memory limit*; Background + at most 1 core → the review says *Applied to the running containers at once (no restart)*; after Apply the section shows *Background priority · at most 1 core · no memory limit* |

## 0.46.2 (decision 204)

| Check | Result |
|---|---|
| `tests/unit/readiness-probe.test.ts` | two probes arrive on two different client ports, each with `Connection: close`; fails on 0.46.1's probe (one reused socket) |
| Keep-alive race, Docker Desktop 29.2.1 (arm64), 2026-11-16 | Wizarr v2026.9.1 published on 18690, 50 probes 1.9–2.1 s apart: Node's default agent 48 × 302 + 2 × "socket hang up", `agent: false` 50 × 302. The same run of `catalog:smoke wizarr` failed 3 of 4 times on 0.46.1 code; Harbor's observer logged `socket hang up` about 6 s after healthy |
| `tests/integration/usage.test.ts` (stale tick) | a stop's `stopped` written while the tick samples stats survives that tick; the next tick writes `running` again (the containers run). Fails on 0.46.1's observer. The first 0.46.2 release run failed `app-homes` › lock-guard second lock on this race (409 *is running; its files are open*) |
| `tests/unit/smoke-secrets.test.ts` | a required typed-in secret gets a `Smoke-…` value at least `minLength` long; optional ones and generated ones get none |
| `tests/unit/upstream-tags.test.ts` (Postgres major) | `0.8.7-pg15` offers only `0.8.8-pg15` among `0.8.7-pg18`, `0.8.8-pg18`, `0.9.0-pg16`; TimescaleDB `2.17.2-pg16` stays on 16; `jpg3` is still a number; `pgvector/pgvector` is a data store. `catalog:upstream check --only khoj,immich` against harbor-apps main: 0 updates (0.46.1 offered `db 0.8.7-pg15 -> 0.8.7-pg18`) |
| `catalog:smoke` on Docker Desktop (arm64), harbor-apps main + the moves, 2026-11-16 | ntfy 2.30.0 → 2.37.2: on 0.46.1 code the update fails (`if set, upstream-base-url must start with http:// or https://` in the container log); with optional secrets empty, upgrade + fresh pass. qBittorrent 5.2.4 → 5.3.0 (hook writes the new `[WebUI]` section), Wizarr 2026.9.1 → 2026.10.1, Bark Wallet 0.8.0 → 0.11.0: upgrade + fresh pass. Qualification itself comes from harbor-apps CI on x86-64 after this release |

## 0.46.1 (decision 203)

| Check | Result |
|---|---|
| e2e `ui.spec.ts` | the VPN/offline test finds *Internet* on the Network tab; the links test finds *Linked apps* there; the spaces test lands on Network from the overview's *Space* line and sees the *not isolated* line; the publishing test still finds every domain in the Access address list and *Manage…* beside it |
| Console preview (`pnpm dev:ui`, dark, 1280 and 390 wide) | Access: password, one address list with Tailscale as a row; Network: Internet, the space card (member chips, one address with copy, *Other names (1)* folded), the tab row scrolls at phone width |

## 0.46.0 (decision 202)

| Check | Result |
|---|---|
| `tests/unit/spaces.test.ts` | network name and labels; `<app>` on the first endpoint's service and `<app>-<service>` on every service; refusals for two apps on one name, a name equal to another member's service name (an app's own main service name is allowed) and a name over 63 characters; conflicting names left out, the rest kept; gone apps and double memberships dropped on read |
| `tests/integration/spaces.test.ts` (fake adapter) | grouping changes nothing in Docker; sharing without `confirmShared` is `PERMISSION_REQUIRED`; with it, one `space` operation per app (actor `space-policy`) attaches every container live (same ids) to an internal network on a Harbor /24 with only Harbor's names (`db`/`web` never appear); Restart creates, attaches, then starts; Stop/Start keep it; an app called `db` is refused in the shared space and accepted in an unshared one; moving an app detaches it live; sharing off deletes the network; removing the last member deletes it; deleting a space keeps its apps; the API takes no `space` plan or queued action |
| e2e `ui.spec.ts` (decision 202 test) | New space with two apps; *Create* stays disabled until *I understand* is ticked; Home shows the section with *Shared network* and the main grid loses the two apps; the app page's overview names the space and *Network → Space* shows an `http://<app>:<port>` address; deleting puts the apps back |
| Live | **Not run yet.** Needs a droplet or the test machine on 0.46.0: share a space between two apps and resolve `<app>` / `<app>-<service>` from inside one container (`getent hosts`), check that a bare service name of the other app does not resolve, Restart one app and resolve again. |

## 0.45.0 (decision 201)

| Check | Result |
|---|---|
| Live risk check, test droplet (Ubuntu 24.04.5, kernel 6.8.0-142, Docker 29.9.0, Compose v5.6.0, `kernel.apparmor_restrict_unprivileged_userns=1`), 2026-11-14 | `unshare -Urpn` in `debian:trixie-slim` as uid 1000 with `--cap-drop ALL --security-opt no-new-privileges`: refused under Docker's default profile (`unshare failed`), works under the browser-sandbox profile (AppArmor `docker-default (enforce)`), and fails again with `apparmor=unconfined` (`write /proc/self/uid_map: Operation not permitted`; the kernel log shows the move to `unprivileged_userns` and a `sys_admin` denial). Debian's Chromium (`--headless=new --dump-dom`): "No usable sandbox!" under the default profile, the page's DOM under the browser-sandbox profile. |
| Live, the same droplet, 2026-11-14 | a Compose file shaped like Harbor's render (`security_opt: [seccomp=/opt/harbor/seccomp/browser-sandbox.json]`, the file copied there): `docker compose up` starts Chromium sandboxed, `docker inspect` shows the profile's JSON in `SecurityOpt` and AppArmor `docker-default`; the same file without the line prints "No usable sandbox!". Test files removed afterwards. Not yet run: a full install of a package asking for the permission on a droplet self-updated to 0.45.0. |
| `tests/unit/seccomp.test.ts` | the value is accepted next to every permission and ordered last, any source may ask for it, a new one on update needs acceptance, `security_opt` stays refused in `compose.yaml`, the render is exactly one `security_opt` with no capability, privilege or AppArmor change, and the shipped profile is Docker 29.9.3's default (hash) plus exactly one unconditional rule for the four calls |
| `tests/integration/permissions.test.ts` | an uploaded package with `browser-sandbox`: the plan lists it in plain words, approval without acceptance is `PERMISSION_REQUIRED`, with it the install succeeds and the runtime Compose file points at the shipped profile |

## 0.44.2

| Check | Result |
|---|---|
| `tests/integration/git-sources.test.ts` | a git-source app with `login: required` installs (only the gate image is pulled, before the build; the fake refuses to pull a `harbor-src/` image it has not built) and updates to a new commit |
| Local gate, macOS, Node 24.12.0 | lint, typecheck, unit, integration, build + e2e, catalog verify/hash and `openapi --check` all pass; GitHub CI published v0.44.2 |
| Live, the test machine self-updated 0.44.1 → 0.44.2, 2026-11-11 | the git source `carlosalaniz/panel-browser` (a `build:` service, `login: required` on one endpoint, `advertise: _desk-panel._tcp` on the other): on 0.44.1 the install failed with "pull access denied for harbor-src/panel-browser-browser"; on 0.44.2 it builds the image from the commit, starts it and passes readiness. The gate answers 401 without the app password and 200 with it; the Mac's `dns-sd -B` lists the announcement and avahi-publish runs with TXT `path=/panel proto=1 app=panel-browser harbor=1 scheme=http`. A Raspberry Pi panel client finds it with mDNS, connects to the announced port and shows the page. A failed install cannot be retried, updated or reinstalled (`INVALID_STATE`); only `purge` clears it. |
