# Harbor — build progress

Generated during the autonomous build. Authoritative requirements: [TDD.md](../spec/TDD.md); order: [plan.md](../spec/plan.md).
Decisions: [docs/DECISIONS.md](../DECISIONS.md). Live evidence: [docs/VERIFICATION.md](../VERIFICATION.md) (written in Phase 5).

## Environment facts (recorded 2026-09-14)

| Item | Value |
|---|---|
| Build host | macOS 26.2, Apple Silicon (arm64), Node v24.12.0, pnpm 10.16.1, TypeScript 5.9.3, Docker Desktop 29.2.1 / Compose v5.1.0 (dev-loop only) |
| Designated live test VM | DigitalOcean droplet `harbor-test` (tag `harbor-test`), `s-4vcpu-8gb`, image `ubuntu-24-04-x64`, region sfo3, **Ubuntu 24.04.4 LTS x86_64, systemd 255, no Docker/Node/npm preinstalled**. Controlled by `scripts/vm/do-vm.mjs` (create/rebuild/reboot/destroy). Authorized by the user on 2026-09-14. |
| Why not Vagrant on the build host | No hypervisor for x86-64 guests on Apple Silicon (only slow QEMU emulation). The required `Vagrantfile` is still generated for x86-64 hosts; `pnpm test:vm` accepts either target. |
| Secrets handling | DO token only in `.env.vm.local` (git-ignored, 0600). Never in logs/docs. Droplet costs ~$0.07/h while it exists; destroy with `node scripts/vm/do-vm.mjs destroy --yes`. |

## Phase checklist

### Phase 0 — buildable skeleton ✅ (2026-09-14)
- [x] Node 24 / pnpm pinned (`packageManager`, `engines`), strict TS ESM, lockfile, ESLint, Vitest (unit + integration projects), typecheck, build scripts
- [x] Strict contracts: manifest JSON Schema 2020-12, Compose source subset schema, release inventory, catalog index
- [x] Restricted YAML parser (256 KiB, depth 32, one document, no aliases/anchors/tags/merge keys, unique keys, plain decimals only, string keys)
- [x] Excalidraw package with **real digest** `excalidraw/excalidraw@sha256:f7ee194a…` (tag `latest` at 2026-09-14; upstream publishes no version tags) — qualification `pending` until live VM run
- [x] SQLite state (WAL, synchronous=FULL, FK, schema v1), explicit `init`, corrupt/missing state = error, singleton lock
- [x] scrypt (N=131072,r=8,p=1, maxmem 256 MiB, serialized), bearer sessions (sha256 hashes, 12 h), login rate limit
- [x] `/healthz`, sessions, system, catalog; Host/Origin/Sec-Fetch-Site/content-type guards, 256 KiB body limit
- [x] CLI `login/logout/catalog/doctor/init/enroll` (hidden prompts, `--password-stdin`, token 0600)
- [x] `Vagrantfile` (bento/ubuntu-24.04 202510.26.0, 2 CPU/4 GiB, loopback forwards 18000, 18080-18085)
- Exit: build/typecheck/unit pass; CLI connects, authenticates and lists bundled packages. Nothing pretends to be installed.

### Phase 1 — one real app end-to-end ✅ engine (fake adapter) / ⏳ live checkpoint
- [x] Package loader + hash verification before plan and apply; release snapshot per instance
- [x] Stable UUID identity, `hb_<uuid>` project, lowest-free loopback ports (stored claims + Docker bindings + real bind probe), name proposal
- [x] Immutable plans (15 min), atomic submission with name/port claims, idempotency key semantics (same→same op, different→409, consumed plan→409 with operationId)
- [x] Serial daemon queue, phases `preparing→pulling→starting→checking`, events, recorded owned container/network IDs, labels `io.harbor.preview/*`
- [x] Readiness: verifies the container publishes 127.0.0.1:<port>→containerPort before probing; 2 s retry until manifest deadline; failure keeps resources (`READINESS_TIMEOUT`, Remove offered)
- [x] CLI `plan/apply/install/list/inspect/operation/start/stop/remove/reinstall/tools`
- [x] Tests: expired plan, stale port claim, occupied external port untouched, readiness timeout, client disconnect, idempotency (tests/integration/install.test.ts)
- [ ] **Live checkpoint on the VM** (install Excalidraw, draw, export) — after Phase 4 bootstrap exists (needs Docker on the VM, which bootstrap installs)

### Phase 2 — two apps + minimal UI ✅ (2026-09-14)
- [x] BentoPDF package with real digest `ghcr.io/alam00000/bentopdf-simple@sha256:3d62b8f8…` (v2.8.8)
- [x] start/stop/remove/reinstall generic; coexistence, second instance, sentinel non-interference, restart→needs_action, Docker-down tests (tests/integration/lifecycle.test.ts)
- [x] Auth/request-control tests (tests/integration/auth.test.ts)
- [x] React UI (login, Installed, Available, System, Platform tools; in-memory token; strict CSP) + 7 Playwright e2e tests
- [x] OpenAPI generated from route schemas (docs/openapi.json) and tested
- [x] Live checkpoint (dev loop, authorized Docker Desktop): real install/stop/start/remove/reinstall of Excalidraw + BentoPDF coexistence (tests/integration/live-docker.test.ts)

### Phase 3 — n8n + PostgreSQL ✅ (2026-09-14)
- [x] Package with real digests: n8n 2.38.7 (= `stable` tag) `sha256:a8c95f75…`, postgres 16.15 `sha256:f1c3376c…`; telemetry disabled
- [x] Generic volumes/secrets/configuration engine proven with a synthetic stateful package (same values across bindings, different across instances, no leakage, DATA_MISSING/SECRET_MISSING block without replacement, retention across stop/start/remove/reinstall)
- [x] Live on the VM: n8n installed, readiness via /healthz/readiness, owner created in the browser, credential + workflow via REST, credentialed execution succeeded against a fixture endpoint

### Phase 4 — bootstrap + tools ✅ (2026-09-14)
- [x] Release archive (`pnpm package`): bundled Node 24.12.0 (checksum-verified), hoisted prod deps, shipped better-sqlite3 linux-x64 prebuild, launchers, SHA256SUMS
- [x] Root bootstrap: host checks, approved Docker install, /opt /etc /var/lib layout, `harbor` user in docker group, explicit state init, hidden/stdin enrollment, hardened systemd unit, idempotent re-run, conflict detection
- [x] Cockpit (loopback socket drop-in or bind existing) and Portainer CE 2.39.7 (loopback HTTPS, retained volume) recipes; tools bind/unbind API + CLI; Portainer admin check
- [x] Live on the VM: bootstrap from the archive on a fresh Ubuntu 24.04 x86-64 host installed Docker 29.8.0 / Compose 5.5.1, Harbor, Cockpit (127.0.0.1:9090) and Portainer (127.0.0.1:9443); all listeners loopback-only

### Phase 5 — full demo + report ✅ (2026-09-14)
- [x] `pnpm test:vm` runner (scripts/vm/run-vm-tests.mjs): A01–A16 with evidence directory, DigitalOcean or Vagrant target, fresh rebuild, reboot via cloud API, browser steps (Excalidraw export, BentoPDF merge, n8n owner/workflow, Cockpit login, Portainer onboarding)
- [x] Full `--fresh` run **vm-2026-09-14T18-40-00: 16/16 passed** — recorded in docs/VERIFICATION.md and docs/evidence/vm-2026-09-14T18-40-00/
- [x] Package qualification set to `passed` (Docker 29.8.0, Compose 5.5.1, Node v24.12.0, Ubuntu 24.04.4 x86_64); archive rebuilt with the qualified inventories
- [x] Context-only architecture check (plan §11) documented in docs/FUTURE.md; no code change needed
- Bugs found only by the live suite and fixed: bootstrap re-run over existing release (EEXIST on symlinks); `harbor.service` `Requires=docker` stopped Harbor with Docker (now `Wants=`); CLI `--json` printed two documents on failed operations; Portainer 2.39 setup-token onboarding documented and automated

## Phase 6 — exposure (branch `exposure`, 2026-09-14) ✅
- [x] Design addendum docs/design/EXPOSURE.md (tailnet via Tailscale serve, public via Caddy; no package hooks)
- [x] Schema v2 + migration; `expose`/`unexpose`/`reconfigure` plan kinds through the same queue; primary address per instance re-renders `configuration` bindings
- [x] Providers: Tailscale CLI + Caddy admin API clients with fakes; HTTPS verifier; observer re-checks exposures
- [x] Bootstrap `--with-tailscale [--tailscale-authkey-stdin]`, `--with-public-proxy`; tool cards for both
- [x] CLI `expose/unexpose/exposures/primary`, `expose --ui --via tailnet`; console Publishing page and publish wizard
- [x] Tests: 9 exposure integration tests, unit tests (renderer, URLs, migration), Playwright publish flow
- [x] Live B-matrix: run vm-2026-09-14T23-19-02 (fresh, `--exposure`): A01–A16 all passed again; B01, B05, B07 passed; B04/B09/B10 failed for runner reasons (a stray placeholder call, a cascaded state, an SSH banner timeout). Run vm-2026-09-14T23-36-24 (`--only B04,B05,B07,B10,B09` after the fixes): B04 public n8n as primary over Let's Encrypt, B05 basic-auth BentoPDF, B07 provider outage/recovery, B09 back to loopback and route withdrawal all **passed**; B10 fixed afterwards (it must use instances that are not yet published) and re-runs with the final fresh run
- [x] Tailnet enrollment live with Carlos's auth key (run vm-2026-09-15T03-57-13, B01 passed; two bootstrap bugs fixed on the way, decision 45)
- [x] B02/B03 (tailnet exposure) **passed live** (run vm-2026-09-15T04-20-57) after Carlos enabled MagicDNS + HTTPS: Excalidraw and the Harbor console reachable over the tailnet name with tailnet certificates

## Phase 7 — console (2026-09-14) ✅
- [x] docs/design/UI.md: Umbrel/HexOS-inspired information architecture
- [x] Package `presentation` metadata (tagline, category, icon, gallery, developer, website, release notes) with hashed assets; `GET /v1/catalog/{id}/asset/{name}` (open, sandboxed SVG CSP); `GET /v1/system/metrics`
- [x] New console: Home (system strip, app tiles, attention list), App Store (cards, categories, search, app page), Publishing, Platform, Settings; app drawer; install/publish wizards over the same plan → approve → operation flow; operation tray with one-time credentials; phone layout (bottom tabs); dark by default
- [x] Playwright suite rewritten (10 tests incl. phone viewport and own-folder flow); VM runner selectors updated
- [x] Polish pass for humans (decision 44): greeting + status line, popular picks on first run, app names on tiles, pressure-coloured meters, human-first plan review with collapsed steps, tray with Open + next step, theme choice

## Phase 8 — one-click catalog + bring your own folder (2026-09-14/15) ✅
- [x] docs/design/CATALOG.md; decisions 39–43
- [x] External storage: manifest `storage[].external`, install request `storage`, plan-time validation (denylist, existence, overlap), bind-mount rendering, `bind` resources, reinstall/start verification, schema v3 migration, CLI `--storage claim=/path`, console choice per claim; 6 integration + 8 unit tests
- [x] `configuration[].format` (url/origin/authority/host/scheme); mixed-case env keys
- [x] 14 new packages pinned by digest with `scripts/catalog-pin.mjs` (Open WebUI+Ollama, AnythingLLM, Jellyfin, Immich, Nextcloud, Vaultwarden, Uptime Kuma, Forgejo, FreshRSS, Actual, Audiobookshelf, Navidrome, Memos, Mealie); all 17 load and validate (`pnpm tsx scripts/catalog-verify.ts`)
- [x] Live qualification of all 17 on a fresh droplet (`scripts/vm/qualify-catalog.mjs --fresh`): runs catalog-2026-09-15T00-13-13 (15/17 + all folder variants), 00-40-44 and 00-42-58 (Jellyfin and Uptime Kuma after fixes: Uptime Kuma redirects to /setup on first run; the script needed probe retries and per-run folder names) → **17/17 passed**, recorded in every release.json and docs/VERIFICATION.md
- [x] Final fresh acceptance run with the console and the enlarged catalog: **vm-2026-09-15T01-01-08 — A01–A16 all passed, exposure B-matrix passed (public path), B02/B03 blocked without a Tailscale key**
- [x] Merged `exposure` → `main` via pull request #1 (2026-09-14); tagged `v0.2.0`

## Phase 9 — settings for humans, launcher, folder picker (2026-09-15) ✅
- [x] API: change password, host storage (disks, data folder, folders in use), folder listing/creation, Tailscale login (browser URL or key) and logout; CLI `account set-password`, `tailscale login|logout`, `storage`
- [x] Bootstrap creates the Harbor data folder `/srv/harbor` (service account); config `userDataDir`
- [x] Console: Home is a launcher (icons, status dots, "⋯"), Settings with Account / Remote access / Public addresses / Storage / Appearance (theme + wallpaper) / Advanced access / About, folder picker in the install page
- [x] Tests: unit (mounts parsing, folder listing/creation), integration (password change + session revocation, storage endpoints + picker-created folder used by an install, Tailscale login/logout with the fake), Playwright (picker flow, settings flows)
- [x] Live: droplet re-bootstrapped with the new build (`v0.3.0`); `harbor storage` shows the data folder ready and one system disk; Settings shows the enrolled tailnet node (a systemd `ReadWritePaths` gap for `/srv/harbor` was found and fixed on the way)

## Phase 10 — full uninstall, domains wizard, palette, wallpapers (2026-09-15) ✅
- [x] `purge` plan kind (schema v4: `instances.purged_at`), volume ownership verified before deletion, folders untouched, name/ports freed, audit rows kept; console typed confirmation; CLI `harbor purge`
- [x] Domains: `/v1/domains` (public IP detection, DNS judgement, used-by), publish wizard offers registered domains, plan warnings reflect DNS state; Settings → Public addresses is a 3-step wizard; CLI `harbor domains`
- [x] Tailscale card: tailnet IPs, key expiry, admin console link; auth key explained as single-use
- [x] Wallpaper upload (`/v1/appearance/wallpaper`), presets, 'My picture'; Spotlight palette (⌘K, `/`); Launchpad-style Home; Settings sections addressable (`#/settings/<section>`)
- [x] Tests: unit (DNS judgement, migration to v4), integration (purge incl. foreign volume guard, domains lifecycle, wallpaper), Playwright (uninstall flow, domains wizard + publish dropdown, palette)

## Phase 11 — personal launcher, rotating wallpapers, the machine (2026-09-15, v0.5.0) ✅
- [x] Schema v5: `settings` table, `instances.display_name` / `icon_json`; in-place migration
- [x] Rotating wallpapers fetched by the daemon (`src/appearance`): Bing (default, keyless), Wikimedia Commons (keyless), Reddit (operator's app key; anonymous JSON is 403 since May 2026), schedule + skip, attribution on Home; served at the open wallpaper route with cache-busting versions
- [x] Per-app look: display name + icon (default / emoji-on-colour / picture), `PUT /v1/instances/{id}/appearance`, `GET /v1/instances/{id}/icon`; launcher order `PUT /v1/appearance/home`
- [x] Drag-to-arrange (mouse, touch hold, Arrange mode with keyboard), FLIP transitions, slot-based hit testing
- [x] Settings → Overview (device card, power, machine facts, vitals, wallpaper picker); Restart/Shut down via logind + polkit rule installed by bootstrap; `GET /v1/system/host`, `POST /v1/system/power`
- [x] Visual pass (macOS cues): translucent materials, tokens, segmented controls, switches, lock-screen clock
- [x] CLI: `harbor wallpaper [set|next]`, `harbor look`, `harbor power restart|shutdown`
- [x] Tests: unit (sources, polkit rule, host facts, migration v5, OpenAPI routes), integration (rotation lifecycle, Reddit credentials, order/look/purge cleanup, power), Playwright (customize, drag + keyboard arrange, rotation + Reddit key, overview + restart confirm)

## Phase 12 — your own apps and updates (2026-09-15, v0.6.0) ✅
- [x] `PackageStore` (bundled + uploaded), strict zip reader, registry resolver (tag → digest at upload), generated release.json, revision rules; `POST/DELETE /v1/packages`; App Store upload dialog with pin report; *Your apps* filter and badge; CLI `harbor packages [add|remove]`
- [x] `update` plan kind: identity kept, new claims created, images swapped, `release-previous/` + automatic rollback; `updateAvailable` on instances; Home updates card, tile ↑ badge, drawer banner, plan review facts; CLI `harbor update`, `harbor list` UPDATE column
- [x] Manifest `release.version`; catalog `origin`/`version`
- [x] Tests: unit (zip incl. zip-slip/CRC, image refs, revisions, store import rules), integration (upload → install → update with kept port/exposure → failed update rolls back → added volume/endpoint → remove; bundled revision bump shows an update), Playwright (upload + update from the console)
- [x] docs/DEVELOPER_PACKAGES.md (template + rules), operator guide 4d, decisions 60–63

## Phase 13 — advanced access, troubleshoot, two-factor, Tailscale self-heal (2026-09-15, v0.7.0) ✅
- [x] Tailscale: `harbor-tailscale-operator.service` oneshot + polkit start grant; daemon restores the operator before login / after logout; clear next action on old installs
- [x] Terminal: `/v1/terminal` WebSocket (first-message auth), Python pty bridge, xterm.js UI, idle timeout, 4 sessions max
- [x] Troubleshoot: `GET /v1/logs/harbor` (journal or memory), `GET /v1/instances/{id}/logs` (docker), unit joins `systemd-journal`
- [x] Two-factor login: TOTP setup/enable/disable, `TOTP_REQUIRED` on login, replay refusal, CLI `login --code`, `account totp …`, local `totp reset`
- [x] Device name: `PUT /v1/system/name`, Overview rename, tab title, `harbor name`
- [x] Advanced access page redesigned (no overflow, copy buttons, per-app ports, CLI list); CLI `harbor logs [app]`
- [x] Tests: unit (RFC 6238 vectors, base32, systemd/polkit text, docker log demux), integration (2FA lifecycle, logs, terminal echo + resize over WebSocket), Playwright (terminal, troubleshoot, rename, 2FA login)

## Phase 14 — one-line install, browser setup wizard, LAN mode, Harbor self-update, default logins (2026-09-15, v0.8.0) ✅
- [x] GitHub Releases published (v0.7.0 first); `install.sh` at the repo root (`curl … | sudo bash`): checks, Docker, checksum-verified download, hostname `harbor`, avahi/mDNS, `bootstrap --setup-in-browser`
- [x] First-run wizard: `GET/POST /v1/setup` guarded by a printed setup code; console shows name → account → look; `harbor setup-code`
- [x] LAN mode (`config.lan`, `bootstrap --lan/--lan-force/--hostname`): second listener on every interface (port 80, ambient cap), app ports on 0.0.0.0, `urls.lan`, LAN-aware Host/Origin checks, console swaps in the host it was opened with; refused on cloud servers without `--lan-force`
- [x] Harbor self-update: GitHub feed (6 h + Check now), `POST /v1/system/update/apply` → `harbor-self-update@<version>.service` (polkit) → root `harbor self-update apply` (download, SHA256SUMS, bootstrap --yes), progress file survives the restart; Overview card with release notes; CLI `harbor self-update [check|start]`
- [x] Manifest `defaultCredentials` → Store page, drawer and plan warning
- [x] Tests: unit (release feed, version order, LAN host rules, setup code, systemd/polkit text), integration (setup flow, LAN mode Host/Origin + 0.0.0.0 render, self-update lifecycle), Playwright (first-run wizard in a second daemon, update card, default login)

## Phase 15 — round 9: notifications, usage, git sources, auto-updates, widgets (2026-09-15, v0.9.0) ✅
- [x] Notifications engine (schema v6 `notifications` + dedupe, ntfy/webhook/email channels, bell + Settings section), per-app usage + storage inventory, git-based app sources with redeploy-on-commit (`build:` trust extension), opt-in auto-updates, Home widgets proxy; decisions 76–82; docs/design/ROUND9.md
- [x] Release automation: push to `main` publishes the GitHub Release via `.github/workflows/release.yml` (no manual `gh release create`)

## Phase 16 — persistent login + console craft pass (2026-09-16, v0.10.0) ✅
- [x] Password-only persistent login: `POST /v1/sessions {remember:true}` → 30-day session, `GET /v1/sessions` + `DELETE /v1/sessions/others`; schema v7; localStorage remember; Umbrel-style login hero; decisions 83–84
- [x] Craft pass: one geometric Harbor mark (`web/src/app/icons.tsx`), palette dots, flat glyphs/monograms/wallpapers, logout only in Settings → Account, `pnpm dev:ui` fixture mode for fast UI iteration
- [x] CI fix: visible Log in button + exact label matches in e2e (eye-toggle aria-label and log-out-others collisions)

## Phase 17 — uninstall, apt resilience, removable media (2026-09-19/20, v0.11.0 → v0.12.0) ✅
- [x] `harbor uninstall` (root, label-only Docker sweep, frees ports), apt-lock retry + keep-existing-admin; decisions 86–87
- [x] Removable media OS-feel (decision 88): lsblk `devices[]` in Places + Settings → Storage, `POST /v1/host/devices/:name/mount|unmount` via `harbor-device-mount@` root oneshot (`/mnt/<label>`, harbor-owned FAT mounts), unmount refused while a `bind` resource lives underneath, observer insert/remove + per-app `storage-missing` notifications (apps keep running, restarts blocked by `DATA_MISSING`), `.harbor-bind.json` marker against wrong-drive-at-same-path, picker 5 s poll + fallback
- [x] Catalog audit: big-data claims already external (Immich library, Nextcloud data, Jellyfin media, Navidrome music, Audiobookshelf audiobooks/podcasts, Open WebUI models); databases stay managed — no manifest changes needed

## Phase 18 — drive guard + auto-mount/auto-start (2026-09-20, v0.12.1 → v0.12.5) ✅
- [x] Drive guard (decisions 89–90): app-generated `driveId` in `.harbor-bind.json` (random at install, kept on restore, fresh on replacement — never a hardware UUID); missing markers refuse; observer verifies folder + marker per tick and submits a `stop` plan through the queue (actor `drive-guard`, one attempt per folder state) with `storage-missing` at error severity; `InstanceSummary.needsDrive {path, purpose, detail}` read-time model (no migration); Start refused with `DATA_MISSING`; `POST /v1/instances/:id/adopt-drive` re-stamps (refused only while containers run); Home "Needs its drive" + drawer banner with "Use this folder instead"
- [x] Auto-mount on insert + auto-start on return (decision 90): one mount attempt per device name (failure notifies once), one start attempt per folder when it verifies clean; `storage.autoMount` / `storage.autoStart` settings (both default true) via `PUT /v1/host/storage/policy` + Settings → Storage toggles; guard stops leave `desired` running (operator stops flip it); resolved notifications delete fully (read rows no longer linger); unit grants `/mnt /media` writes (`ProtectSystem=strict` had silently blocked marker backfills on vfat)
- [x] Fixes along the way: single Removable row (no duplicates), stale-yank hide, picker keeps subfolders, quiet System Volume Information, mount spinner lock, stay-logged-in default, legacy markers verify + backfill, copy trim pass
- [x] Verified live on a physical test machine (Ubuntu 24.04.3, USB stick at `/mnt/usb20fd`, Immich library): 0.12.5 running/healthy, `needsDrive` null, bell clean; see `docs/VERIFICATION.md` §3b

## Phase 19 — install-location + adopt (2026-09-20, v0.13.0) ✅
- [x] Install-location (decision 92): wizard asks where the app lives (system disk vs eligible drive folders from `installCandidates`); drive choice requires an 8+ char passphrase (Generate button) that travels with the submission only (single-use in-memory secret, never in the plan; submit without it fails fast). Runner creates `<dir>/<name>/{manifest.json, vault/}` then roots every managed volume inside as a local-driver bind (`device: <home>/volumes/<claim>`); bare `<mount>/harbor-apps` created on demand, deeper dirs must exist (picker or `mkdir -p`). Plan names the encrypted home + warns about drive/passphrase; review shows a Lives-on row; data folder always eligible (created on first use)
- [x] Adopt-from-drive (decision 92): `GET /v1/found-apps` scans candidates (adopted flagged, not hidden); `POST /v1/found-apps/adopt` unlocks with the passphrase, wraps for this machine, reuses the manifest UUID, allocates ports fresh, starts; display collisions get ` (2)`/` (3)`. Console: Locked tiles/drawer banner, Found-apps section in Settings → Storage. CLI: `install --location --passphrase-stdin`, `plan --location`, `apply --passphrase-stdin`, `found-apps`, `adopt`
- [x] Tests: unit `install-location.test.ts` (4: candidates, non-POSIX refusal, read-only refusal, dedupe/sort) + `openapi.test.ts` route pin (+2 routes); integration `app-homes.test.ts` (10: plan refusals, encrypted plan wording, submit-secret gate, manifest+vault layout, wrong-passphrase refusal, found-apps wiring, adopt conflicts, volume-rooting with fake `device=` log, on-demand apps-folder creation); e2e picker → passphrase → encrypted review → install on the data-folder candidate
- [x] Docs: decision 92, `docs/design/APP_HOMES.md` stages 2–3 marked built, operator guide §4a2, openapi regenerated (70 paths)

## Phase 20 — format a drive as ext4 in place (2026-09-21, v0.14.0) ✅
- [x] Format-as-ext4 (decision 93): `POST /v1/host/devices/:name/format` + `GET …/format-status` reuse the mount oneshot shape (removable-only, `INVALID_STATE` while any app holds the drive — bind folders AND app homes via shared `driveHolders()` — `BUSY` while one runs); template unit now runs `harbor device-dispatch %i` (`TimeoutStartSec=600`) instead of shell `case` text; root step `umount → wipefs -a → mkfs.ext4 -F -L <label≤16> → mkdir + mount at /mnt/<label> → chown harbor`, progress in `format-status.json`. Console: per-drive *Format as ext4…* with erase warning + typed device-name confirm, `Formatting…` spinner lock, `cannot hold apps as-is` row hint, ineligible install-location rows point at Settings → Storage. Fixture mode overlays the format result so e2e proves vfat → ext4 → mounted
- [x] Tests: unit `device-mount.test.ts` (+4: oneshot start, in-use refusal, system-disk refusal, no-systemd hint) + `openapi.test.ts` route pin (+2 routes, 72 paths); e2e typed-confirm → spinner → ext4 + Eject
- [x] Docs: decision 93, operator guide §4a1 format paragraph, FUTURE format half marked built, openapi regenerated (72 paths)

## Phase 21 — default-encrypt + folder-management UX (2026-09-21, v0.15.0) ✅
- [x] Folder management (decision 94): the redundant system-disk `/harbor-apps` candidate is gone (unwritable, polluted `/`); system-disk apps are managed volumes (wizard default, no passphrase) or encrypted in the Harbor data folder. Ineligible install-location rows only suggest Format when the drive is writable; unwritable rows show the reason alone
- [x] Default-encrypt (decision 94): the Harbor data folder seals with Harbor's own key (machine key, already sealed by the login password — no new secrets) — no passphrase to type, silent unlock at login, nothing to remember. Custom passphrase opt-in there (`Use my own passphrase instead…`, portability needs it), required on removable drives. Engine: optional `location.passphrase`, `PlanProposal.location.defaultKey`, `AppHomeDto.defaultKey`, `createAppHome` wraps a Harbor-generated secret when omitted (same envelope, unlock/adopt unchanged), submit pre-seeds `default-key`, runner records it on the home resource, locked default-key drawer says "log in again" (never "type the passphrase"). CLI: passphrase omitted for the data folder
- [x] Inline mount/format where pertinent: install wizard shows unmounted drives (*Mount it*, polled to eligible) + one-click *Format as ext4…* on wrong-filesystem rows (typed confirm); folder picker gains Eject + Format on mounted rows; Found-apps lists unmounted drives with *Mount to see its apps*
- [x] Lock contention (decision 94): exit-18 "Resource temporarily unavailable" / "Device or resource busy" self-retries once in the root step (mount + wipe-after-unmount) and otherwise surfaces a plain-words "wait a few seconds and try again" message instead of a raw exit code
- [x] Tests: unit `install-location.test.ts` (data-folder candidate, no `/harbor-apps`) + `device-mount.test.ts` (+2: busy recognition, friendly message) + `openapi.test.ts` (passphrase optional, 72 paths); integration `app-homes.test.ts` (+1: no-passphrase submit → `defaultKey` unlocked home); e2e silent data-folder install + opt-in passphrase + exact Mount/Eject selectors (25 passed)
- [x] Docs: decision 94, operator guide §4a2 rewritten (default-encrypt, inline mount/format, locked tiles), openapi regenerated (72 paths)

## Phase 22 — format-first on wrong filesystems + FUSE-safe mount unit (2026-09-21, v0.15.1) ✅
- [x] Format-first (decision 95): wrong-filesystem drives (ntfs/vfat/exfat, anything outside the app-capable list) never offer Mount or a passphrase — Settings shows "Mounting won't help" + Format as ext4…, the folder picker shows Format… instead of Mount, the install wizard shows a "needs formatting as ext4" warning with Format + Install disabled until ext4. Mount/format completions auto-select `<mount>/harbor-apps` so the wizard continues straight to the passphrase
- [x] FUSE-safe unit (decision 95): device-mount template unit gains `KillMode=none` — ntfs-3g forks a userspace daemon that the default control-group kill SIGTERMed when the oneshot exited (live on the test machine: "mounted at /mnt/usb20fd" → "Unmounting /dev/sdb1"); kernel mounts (ext4) unaffected. Unit text pinned in `systemd.test.ts`
- [x] Fixture order-independence: simulated unmount clears the format overlay so serial e2e tests always start from the vfat shape; storage/install tests reset via Eject first
- [x] Tests: unit 123, integration 123, e2e 25 (wizard Format-first + Settings Format-first + typed-confirm flows)
- [x] Docs: decision 95, operator guide §4a1/§4a2 format-first wording

## Phase 23 — wizard blocks Install on an unmounted-drive folder pick (2026-09-21, v0.15.2) ✅
- [x] Unmounted-drive guard (decision 96): drive matching falls back to the expected `/mnt/<label>` mountpoint when unmounted (a stale empty dir like `/mnt/usb20fd` is still the NTFS drive, not a usable folder). A folder on an unmounted drive shows "plugged in but not mounted — mount it before installing" with *Mount it* and Install disabled until mounted; the wrong-filesystem Format warning takes precedence when both apply
- [x] Tests: unit 123, integration 123, e2e 25 green
- [x] Docs: decision 96

## Phase 24 — two-choice install location with enforced package nesting (2026-09-21, v0.16.0) ✅
- [x] Two radios only (decision 97): Local (Harbor data folder, silent unlock) vs External drive (passphrase, portable); every store install goes through the wizard (no direct-install bypass). The request dir is the package dir (`<candidate>/<packageId>`); the home (`<dir>/<instanceName>/{manifest.json, vault/}`) is created at apply time from the planned name so the unique `-2` suffix never dead-ends planning. Engine enforces the exact package-dir shape, creates it on demand, scans one package level down in found-apps, deletes the home folder on purge (manifest instanceId proves ownership). macOS dev resolves `/var` → `/private/var` once so the wizard spelling matches the daemon
- [x] Tests: unit 124, integration 123, e2e 25 green (Local default, External Format-first + passphrase-after-format, purge-reinstall, upload flow via wizard)
- [x] Docs: decision 97, operator guide §4a2 rewritten (Local vs External, enforced path)

## Phase 25 — gray-out NTFS drives; backfill blank lsblk fstype (2026-09-21, v0.16.1) ✅
- [x] Wizard gray-out (decision 98): wrong-filesystem drive rows are disabled/unselectable with an inline Format-as-ext4 button (offered whenever the drive is known — writability of the wrong FS is irrelevant); the passphrase + enabled Install only appear for the eligible drive. Any ineligible candidate blocks Install, not just "wrong FS but writable"
- [x] lsblk backfill (decision 98): `parseDevices` fills a blank lsblk FSTYPE from /proc/self/mounts by device node — live, the in-place ext4 format left the partition typed W95 FAT32 so lsblk reports null while the kernel says ext4
- [x] Tests: unit 125 (+1 backfill test), e2e 25 green
- [x] Docs: decision 98

## Phase 26 — plain-words drive state, no "Mounting won't help" (2026-09-21, v0.16.2) ✅
- [x] Wording (decision 99): Disks row `Not mounted · 14.4G · ntfs · needs formatting as ext4 before it can hold apps` + action `This drive is ntfs, which can't hold apps — format it as ext4 first.`; wizard hints `Format it as ext4 to use it for apps.` / `This drive is ntfs — apps need ext4 (…)`. Mount state always stated first, never ambiguous
- [x] Tests: unit 125, e2e 25 green
- [x] Docs: decision 99

## Phase 27 — beta Musts + Shoulds (2026-09-21, v0.17.0-beta.1) ✅
- [x] Encryption truth (BETA_TODO Must): per-app fscrypt sealing (v2 policy, raw_key protector = vault master key via root oneshot `harbor app-seal|app-unlock|app-lock` + `device-dispatch crypto-setup`; format `-O encrypt` + `fscrypt setup` in bootstrap; `FakeCryptoProvider` no-op in tests/dev; unlock before `compose up`, lock on reboot/explicit lock). Dual-key homes (format v2: changeable passphrase + immutable 12-word recovery, shown once with write-it-down gate, server returns once). Custom apps stay locked BFU+AFU until explicit Start/unlock; adopt verifies once then leaves locked; unlock/lock routes + drawer form + CLI retry
- [x] Self-update rollback (BETA_TODO Must): snapshot previous release, poll `/healthz` after restart, restore + re-bootstrap on failure, `rolled-back` state in status + guide §4e manual downgrade
- [x] Recovery story (BETA_TODO Must): `harbor recovery export` (state DB + WAL, secrets, releases, uploaded packages, home envelopes; scrypt → AES-256-GCM, passphrase 8+) + `harbor recovery import` (refuses to overwrite); `enroll --reset` requires `--i-understand-data-loss` and destroys the sealed key loudly; guide §4f "If this machine dies" (managed volumes not backed up, data-folder apps need the bundle, drive apps portable via passphrase/adopt)
- [x] Tester plumbing (BETA_TODO Should): `SECURITY.md` (trust boundary, private report path), `.github/ISSUE_TEMPLATE/bug.md` (diagnostics-first), `harbor diagnostics` + `GET /v1/system/diagnostics` (redacted by design: versions, host facts, app states, disks, log tail; no secrets), guide §7 "Report a problem" line
- [x] Docs accuracy + hardware + headless (BETA_TODO Should): README status → beta + headless line, guide §1 RAM/disk floor + heavy-app notes (Immich, Open WebUI+Ollama, Nextcloud), §4a2/§5 headless-reboot plain words (locked until first login; keyfile/TPM = 1.0), §8 format line fixed, AI_CONTEXT versions/counts/next-103
- [x] Tests: unit 139 (fscrypt builders, recovery round-trip, rollback, openapi 75 paths), integration 127 + 3 skipped (app-homes lock/reboot, recovery round-trip onto fresh DB, diagnostics redaction), e2e 25 green
- [x] Docs: decision 101, BETA_TODO ticked, openapi regenerated (75 paths)

## Phase 28 — true at-rest sealing: per-app fscrypt, root-only, mandatory (2026-09-21, v0.17.0-beta.2) ✅
- [x] Root cause of the beta.1 lie: `RootCryptoProvider` spawned `harbor app-seal` as the harbor user → root refusal → `app-home sealing skipped`, install continued unsealed (live: Immich `volumes/` plaintext, Docker-bypass write/read succeeded)
- [x] Root path: polkit-allowed `harbor-app-crypto@<instanceId>:<setup|seal|unlock|lock|status|migrate>` oneshot → `harbor app-crypto` (`src/bootstrap/app-crypto-apply.ts`); daemon writes `request.json` (never the key), streams the key through `key.fifo`, blocks on `systemctl start`, reads `status.json`; root re-validates path allowlist / no symlinks / manifest instance id
- [x] Filesystem: `tune2fs -O encrypt` (mounted ext4, immediate), `/etc/fscrypt.conf`, `fscrypt setup <mount>`, verified via `tune2fs -l` + `fscrypt status`; bootstrap prepares the data folder's filesystem (`per-app encryption ready on / (ext4, /dev/vda1)` in bootstrap-1.log); ext4/f2fs only
- [x] Engine: `createAppHome` creates an empty `volumes/`; install seals it BEFORE rooting volumes and fails hard (home deleted) otherwise; Start kernel-unlocks (machine key / held key) or migrates never-sealed homes in place (rename → seal → `cp -a -T` → verify → delete; rollback); Lock refuses while running; adopt records root `status`; read model = mkdir probe (ENOKEY ⇒ locked); login kernel-unlocks default-key homes; lock-guard auto-starts sealed apps once their key is back
- [x] UX: `AppHomeDto.sealed`, truthful wizard copy ("sealed here with the kernel's own encryption"), Locked banner says ciphertext, drawer Lock button (stopped apps), *Not sealed yet* hint for legacy homes
- [x] Tests: unit 149 (parsers from real droplet output, unit names, allowlist, kernel probe, fake provider, root provider FIFO handoff + failure surfacing), integration 129 + 3 skipped (seal at install, reboot → locked, login unlocks default-key, lock refused while running, stop → lock → start, hard install failure leaves no home, in-place migration at Start), e2e 25 (wizard copy)
- [x] Live (droplet, run vm-2026-09-22T03-30-37): A01 bootstrap re-run, **C01** memos Local install sealed (fscrypt v2, protector `harbor-sealed-demo-…`); Docker bind of the locked dir: ciphertext names, `cat` → `Required key not available`, write fails; Stop → Lock → Start restores; **A09** reboot → app reads Locked with ciphertext names before login, unlocked + healthy after the CLI login
- [x] Docs: decision 103, guide §4a2/§5, APP_HOMES stage 4 built, README status, BETA_TODO correction, AI_CONTEXT map + gotchas, VERIFICATION §3d

## Phase 29 — same password, no retyping (2026-09-21, v0.17.0-beta.3) ✅
- [x] `service.matchesAdminPassword` (scrypt check against the admin hash); install with a custom passphrase, the unlock endpoint, adopt and every login record a machine wrapping (`machineWrapped` + `loginKey`) when the passphrase is the Harbor password — the drive envelope is untouched
- [x] `MachineKeyHolder.onLogin/announceLogin` (every login, not only BFU → AFU) → `service.onLogin(password)`: kernel-unlock machine-wrapped homes, try the login password on locked custom homes, backfill the wrapping; the password is dropped after the call
- [x] `AppHomeDto.silentUnlock`; drawer copy for same-password homes; Lock button visible but disabled (with reason) while the app runs; plan-time Start check + runner accept a machine wrapping as a reachable key
- [x] Tests: integration 131 (+2: same-password install unlocks at login while the other passphrase stays locked, DB rows never contain the password; backfill on login for a pre-existing same-password home), unit 149, e2e 25
- [x] Docs: decision 104, guide §4a2, AI_CONTEXT

## Phase 30 — two recovery scopes: one card per Harbor, plus per-app words (2026-09-22, v0.17.0-beta.4) ✅
- [x] `encryption.installation`: every app home's master key wrapped a third way under the installation's 12-word card, so ONE paper restores every app on a new machine (`src/storage/installation-recovery.ts`, stored only wrapped under the machine key)
- [x] Per-app words now only for homes given a custom passphrase (the hand-over-one-app card); default-key homes carry none. `unlockAppHome` tries passphrase → per-app → Harbor card with one error shape
- [x] Minted at first-run setup (new wizard step, gated on "I wrote it down") or lazily at the first encrypted install for CLI/bootstrap enrollments, shown once in the operation result
- [x] Adopt re-stamps the envelope with the adopting Harbor's card; `POST /v1/account/recovery-key` (password required) replaces it, re-stamps every reachable home and names the unreachable ones; `SecurityDto.recoveryKey` reports the date only
- [x] Fixed a real race: `login` now AWAITS the machine-key unseal, so an install right after login can no longer be created without its machine wrapping
- [x] Tests: unit 157 (installation-recovery round-trip + refusals, three-envelope unlock, adopt re-stamp), integration 137 (card issued once, default-key home has no per-app words, card opens a never-unlocked app, rotation retires the old card, nothing in the clear in the DB), e2e 25 (wizard step + Settings card)
- [x] Docs: decision 105, guide §4a2, AI_CONTEXT, openapi 76 paths

## Phase 31 — a per-app passphrase is always optional (2026-09-22, v0.17.0-beta.5) ✅
- [x] Plan-time validation drops the data-folder condition: an absent or empty `location.passphrase` yields `defaultKey: true` at ANY location, so a removable drive installs with no secret to invent
- [x] Wizard: the External branch gets the same *Use my own passphrase instead…* opt-in as Local, Install enabled without one, 8-character floor still gating once opted in; copy on both branches names the Harbor recovery key as the portable way in
- [x] Plan changes + warnings branch on drive-versus-data-folder AND passphrase-versus-card, so the review step always states how the app opens
- [x] Tests: integration 139 (+2: passphrase-less plan installs and the card opens the home, 8-character floor still enforced), e2e 25 (External offers the opt-in, Install enabled without a passphrase, disabled at 5 characters once opted in), unit 157
- [x] Docs: decision 106, guide §4a2 rewritten, AI_CONTEXT

## Phase 32 — `harbor.local` must survive Harbor's own Docker bridges; the beta ships as 0.17.0 (2026-09-23, v0.17.0) ✅
- [x] Live fault on the test machine: `http://harbor.local/` stopped resolving from the Mac while `http://<ip>/` served 200; `avahi-resolve -n harbor.local` on the box returned `172.17.0.1` (Docker bridge) — avahi publishes on every up interface
- [x] `src/bootstrap/mdns.ts`: `defaultRouteInterfaces()` + `avahiConfWithAllowInterfaces()` (pure, idempotent, never empty) + `configureAvahiForLan()` run by LAN-mode bootstrap; always restarts `avahi-daemon.socket` + `.service` together (service-only restart left avahi answering legacy unicast but not standard queries)
- [x] Box fixed live (pinned to its LAN interface, full restart): Mac resolves `harbor.local` → 192.168.0.10, HTTP 200
- [x] Tests: unit 163 (+6 mdns: route parsing, rewrite/idempotence/insert/create/empty-list/section-scoped); integration 139, e2e 25 unchanged
- [x] Docs: decision 107, guide §7 troubleshooting row, AI_CONTEXT gotchas (two-ended mDNS diagnosis without Mac sudo)
- [x] Release model (decision 108): version `0.17.0`, no `-beta.N`; the installer and self-update now pick it as newest; `docs/releases/v0.17.0.md` is the release body via `body_path`; pre-0.17.0 and beta.N releases to be withdrawn on Carlos's confirmation

## Phase 33 — LAN HTTPS: `https://harbor.local` with no warning (2026-09-24, v0.17.1) ✅
- [x] Local CA + daemon TLS (decision 109): `src/system/lan-https.ts` (EC P-256 via openssl, CA 10y + server 825d for harbor.local + hostname.local + LAN IPv4, `<stateDir>/tls` 0600, idempotent renew <30d); console on 443 + one reverse proxy per app endpoint on hostPort + 20000 (deterministic, no migration, Docker keeps HTTP binds); plain HTTP :80 kept for the banner; `network.httpsEnabled` setting; observer signature-gated reconcile; routes `GET/PUT /v1/network/https` + open `GET /v1/network/https/ca.crt`; `lanSecure` on every endpoint; `SystemDto.network.https`
- [x] Console: Settings → Network card (toggle, secure address, live trust probe, fingerprint) + trust sheet (Download primary, macOS/iOS/Windows/Android/Linux steps with iOS two-stage, Firefox note) + plain-HTTP banner; app tiles prefer `lanSecure`
- [x] Tests: unit `lan-https.test.ts` (ports/hosts/SAN/endpoint urls) + `openapi.test.ts` route pin (+2 routes, 78 paths); integration `lan-https.test.ts` (off-by-default, LAN-off refusal, mint + open CA + lanSecure + disable); e2e Network card off-by-default + LAN-off note; unit 169, integration 139 + 3 skipped, e2e 26
- [x] Docs: decision 109, operator guide §2a LAN paragraph + §4b Network row, openapi regenerated (78 paths)

## Phase 34 — LAN HTTPS through Caddy when it owns :443 (2026-09-24, v0.17.1) ✅
- [x] Caddy-owns-443 fix (decision 110): `renderCaddyConfig` `lanHttps` option adds the LAN hostnames as a route on the SAME :443 `harbor` server as the public routes (Caddy cannot have two servers on one port), pinned to the Harbor cert (`tls_connection_policies` SNI → `any_tag: harbor-lan` + `apps.tls.certificates.load_files`); ACME coexists with the static cert. `caddyLanHttps` helper + signature in `runner.ts`; observer passes it to the renderer. `reconcileLanHttps` skips the daemon's own 443 console listener when `ctx.caddy.available()` (app proxies on hostPort + 20000 stay daemon-served). Cert access: `tls/` 0750, server cert/key 0640 (group-readable by `harbor`), CA key stays 0600; bootstrap adds the `caddy` user to the `harbor` group (`usermod -aG`) and makes the state dir group-traversable (0710).
- [x] Tests: unit `selfupdate-lan.test.ts` (lanHttps route + cert load_files + public routes intact); integration `lan-https.test.ts` (server cert/key 0640, CA key 0600)
- [x] Docs: decision 110, AI_CONTEXT gotcha + latest-decision, PROGRESS row

## Phase 35 — greeting name, dialog fix, centered wide layout (2026-09-25, v0.17.3) ✅
- [x] Display name (decision 111): optional `account.displayName` setting (settings table, no migration; trim/collapse, 40 chars); `SecurityDto.displayName`, `SetupRequest.displayName`, `PUT /v1/account/name` (set/clear), `harbor account name [name]`; setup wizard asks `What should Home call you?`; Settings → Account card shows greeting vs login name with Set/Change/Clear; Home greets the display name as-is, else the capitalized login name
- [x] Dialog fix: shared `<dialog>` wrapper no longer `close()`s in effect cleanup (StrictMode remount fired it after the second `showModal` and instantly unmounted every dialog); listens for the native `close` event via ref — the Network trust sheet opens again
- [x] Wide layout: `.content` centered (`margin-inline: auto`) with wider caps (1440px ≥1600px, 1600px ≥2000px) instead of pinning left
- [x] Tests: unit `openapi.test.ts` route pin (+1 route, 79 paths); integration `security-terminal.test.ts` (displayName null default, set/clear/validation); unit 170, integration 139 + 3 skipped, e2e 26
- [x] Docs: decision 111, operator guide setup/Account/CLI rows, openapi regenerated (79 paths)

## Phase 36 — supported-distro whitelist + `--force`, tool preflight (2026-09-30, unreleased) ✅
- [x] Distro gate (decision 113): `assertSupportedHost` classifies `/etc/os-release` into supported (Ubuntu 24.04, Debian 12/13) / derived (`ID_LIKE` ubuntu|debian — refuses without `--force`, names it in `nextAction`) / unknown (always refuses); root/x86-64/systemd stay hard, never force-able. `harbor bootstrap --force`; one-line installer `HARBOR_FORCE=1` (mirrors the same whitelist in bash and forwards `--force`)
- [x] Tool preflight (decision 113): `assertRequiredTools` resolves the 15 binaries bootstrap calls that its apt steps do not install (systemctl, useradd/usermod/groupadd, id, getent, chown, dpkg-query, apt-get, hostnamectl, lsb_release, gpg, tar, timeout, cp) via `which()` and fails BEFORE any mutation, naming each missing tool + package
- [x] Bare-name account tools (decision 113): `useradd`/`usermod`/`getent`/`deluser`/`userdel`/`groupdel` resolve through exec's pinned PATH (no shell) — the bin/sbin split stops mattering; bootstrap runs `groupadd --system` before `useradd --gid` so the decision-112 leftover-group reinstall failure cannot recur
- [x] Docker apt repo by distro family (decision 113): `--install-docker` writes `download.docker.com/linux/<ubuntu|debian> <BASE codename>` (`UBUNTU_CODENAME ?? VERSION_CODENAME` — a derivative's own codename has no Docker suite); `HostFacts.docker.aptRepo` carries the computed line into the preview
- [x] Tests: unit `host-gate.test.ts` (distroSupport matrix, force semantics, hard-gate refusals, tool preflight) + `docker-install.test.ts` (family/codename mapping incl. Mint→noble, preview line); unit 187
- [x] Docs: decisions 112 (backfilled) + 113, OPERATOR_GUIDE requirements/bootstrap rows, AI_CONTEXT platform line, install.sh header

## Phase 37 — dismissible notifications (2026-09-30, unreleased) ✅
- [x] Dismiss one / all (decision 114): `DELETE /v1/notifications/:id` and `DELETE /v1/notifications` (both idempotent, both return the fresh `NotificationsDto`); `repo.deleteNotification` + `deleteAllNotifications` DELETE the row (same end state as a resolved condition — a still-true persisting condition re-creates its row on the next observer tick)
- [x] Bell UI (decision 114): each row is body-button + a separate × (fades in on hover/focus, accessible name, focus ring); panel header gains **Dismiss all** next to **Mark all read**; past the 30-row cap a **View all** button opens the full history in the shared StrictMode-safe `<Dialog>`
- [x] Tests: integration `notifications.test.ts` (dismiss one deletes row + drops unread + idempotent; dismiss-all clears + zeroes + idempotent); openapi route pin (`/v1/notifications/{id}`); unit 187, integration 141 + 3 skipped
- [x] Docs: decision 114, OPERATOR_GUIDE "The notification bell" section, openapi regenerated (80 paths)

## Phase 38 — LAN apps know their LAN address (2026-10-03, 0.17.6) ✅
- [x] Found live on a real machine: Nextcloud over LAN never loaded — the setup hint's Open link was `http://localhost:18080` (DTO `setup.browserUrl`), and the rendered `OVERWRITEHOST`/`OVERWRITECLIURL` were `localhost:18080`, so even a hand-typed IP would bounce to `localhost` after the web installer
- [x] Engine (decision 115): `primaryUrlFor(..., lanHost)` falls back to the LAN address before loopback; the runner passes `lanAppHost()` (`<hostname>.local`, shared with the DTO's `urls.lan`) when LAN mode is on
- [x] Console (decision 115): the "Finish setup inside the app → Open" link goes through `openUrl()` like the Open button
- [x] Tests: unit `exposure.test.ts` (LAN fallback, published primary still wins); integration `lan-https.test.ts` (LAN-mode install renders `PUBLIC_URL` = `urls.lan`); e2e memos drawer (setup link and Open button agree); unit 189, integration 142 + 3 skipped, e2e 27
- [x] Docs: decision 115, OPERATOR_GUIDE LAN-mode paragraph (incl. `harbor primary <app> loopback` repair for older installs), Nextcloud package README

## Phase 39 — every address at once (2026-10-03, 0.17.7) ✅
- [x] Prototype first (decision 116): nextcloud:34-apache in Docker Desktop with `occ`-set trusted_domains + trusted_proxies and no overwritehost — correct links per path (secure LAN / tailnet / domain via proxy, LAN direct), forged forwarded headers from a LAN device ignored, unknown Host refused
- [x] Engine: Docker `exec` + network gateways; manifest `hooks.afterStart` (schema, validation) run after readiness and after publish/unpublish/main-address change; "this network" main address = secure LAN when on; plan kind `restart` (`compose up --force-recreate`); install `main` (tailnet/public published as primary in one operation); `httpsRequired` gate; `GET /v1/network/addresses`; HTTPS switch `restartToApply` / `breaksWhenOff`; update provisions a newly required admin credential
- [x] Console/CLI: install-wizard "Main address" (only available choices; HTTPS-only apps blocked with the fix named), drawer **Restart**, Network-card restart note + turn-off confirm; `harbor restart <app>`
- [x] Packages: Nextcloud revision 2 (provisioned admin, occ hook, no OVERWRITE*/TRUSTED_* env; qualification pending); n8n and Vaultwarden `httpsRequired: true` (hash refresh only)
- [x] Tests: unit `exposure` (secure main URL, appAuthorities), `manifest` (hooks, httpsRequired); integration `addresses.test.ts` (hook env, failing hook, publish re-runs hook, HTTPS gate + catalog flag, install with tailnet main, LAN HTTPS + Restart re-render, restart refused when stopped); e2e main-address picker + Restart; unit 194, integration 149 + 3 skipped, e2e 27
- [x] Docs: decision 116, OPERATOR_GUIDE "Every address at once" / Restart, DEVELOPER_PACKAGES hooks + httpsRequired, CATALOG design note, Nextcloud README

## Phase 40 — Nextcloud sets itself up from the hook (2026-10-03, 0.17.8) ✅
- [x] Found live (decision 117): a never-set-up revision-1 instance updated to revision 2 skipped the image's auto-install, the hook exited "not installed yet", the web setup page then kept the `localhost` pin. Revision 3's hook runs `occ maintenance:install` with the provisioned admin first; prototyped on nextcloud:34-apache + postgres:17

## Phase 41 — publish through your own proxy (2026-10-03, 0.18.0) ✅
- [x] Decision 118: `via: proxy` exposures (hostname + `proxyFrom`); schema v8 (exposures rebuild); hook gets the hostname and the proxy's IP as a trusted proxy; never primary; LAN mode required; Publish dialog "Your own proxy", `harbor expose --via proxy --host --proxy-from`
- [x] Tests: migration v8 (proxy row, CHECK), integration proxy path (validation, warning with the forward target, hook env, urls.proxy, unexpose)
- [x] DNS: an A record for the test name

## Phase 42 — fresh Ubuntu installs Docker again (2026-10-04, 0.18.1) ✅
- [x] Decision 119: fresh-droplet one-liner (0.18.0) failed at `apt-get update` — Ubuntu's `ID_LIKE=debian` picked Docker's Debian repo. `ID=ubuntu` now wins; single `dockerAptRepo`; unit test with the real Ubuntu os-release. Regression window 0.17.5–0.18.0 (only machines without Docker)

## Phase 43 — fresh-droplet acceptance findings (2026-10-04, 0.18.2) ✅
- [x] Fresh droplet, public one-liner: 0.18.0 failed (decision 119, fixed in 0.18.1); 0.18.1 installed cleanly
- [x] `pnpm test:vm -- --fresh --exposure` on 0.18.1 (run vm-2026-10-04T00-56-30): 18 passed, 5 failed, 1 blocked (B02/B03: no tailnet key). C01/A09 = real bug (decision 120: BFU default-key seal, fixed); B09 = runner bug (B05 cleanup withdrew n8n, fixed); B05 = one-off (merge reproduced fine over the public basic-auth address)
- [x] Integration test: remembered session after restart cannot seal (app-homes.test.ts)

## Phase 44 — bring-your-own folders must take the marker (2026-10-04, 0.18.3) ✅
- [x] Decision 121: fresh-droplet qualification — every "external storage" variant was stopped by the drive guard right after install (marker write silently failed outside `ReadWritePaths`). Plan probes writability; install/adopt write the marker or fail; qualifier folders under `/mnt`
- [x] Qualify script: log in before polling `doctor` on a fresh host (it hung 30 min on `system: null`)
- [x] Nextcloud data folder: its hint promised "takes ownership on first start"; with Harbor's automatic setup (revision 2+) Nextcloud instead refuses a world-readable or root-owned folder (503). Hint + README now give `sudo chown 33:harbor … && sudo chmod 0770 …` (uid 33 for Nextcloud, group harbor for the identity marker; Harbor never chowns); the qualifier prepares the folder that way. `33:33` was tried live first and refused by decision 121's probe — the harbor user could not write the marker
- [x] Integration: unwritable folder refused at plan (storage.test.ts)

## Phase 45 — drives that need you (2026-10-04, 0.19.0) ✅
- [x] Decision 122: per-drive `mountedBy` / `attention` / `dismissed` on `GET /v1/host/storage`; `POST /v1/host/devices/:name/takeover` and `/dismiss` (openapi 83 paths); observer bell warning `drive-attention` after 60 s, resolved when fixed/dismissed/unplugged; `NotificationDto.link`
- [x] Root oneshot `takeover` (umount → Harbor mount → udev `UDISKS_AUTO=0` rule); every native-fs mount re-owns Harbor's `.harbor-bind.json` files; markers written 0644
- [x] Console: Home "A drive needs attention" card (Let Harbor manage it / Mount it, ×, Manage drives link); Settings → Storage warning + Let Harbor manage it; bell/notifications follow `link`
- [x] Tests: unit `drive-attention`, `drive-takeover` (udev rule, marker re-own, 0644); integration `drives.test.ts` (classification, 60 s grace, dismiss, takeover, eject); e2e desktop-mounted PHOTOS card → dismiss → Storage takeover; unit 203, integration 156 + 3 skipped, e2e 28
- [x] Live on a physical machine (0.19.0, 2026-10-04): ext4 stick plugged in unmounted → "USB20FD is plugged in but not mounted" bell after the 60 s grace; KDE mounted it from Dolphin → Let Harbor manage it → mounted at /mnt/usb20fd (harbor-owned), udev rule `90-harbor-drive-<uuid>.rules` written, warning resolved; re-plugged as sdd1 → KDE left it alone, Harbor auto-mounted it at /mnt/usb20fd

## Phase 46 — beta for testers (2026-10-05, 0.19.1) ✅
- [x] Acceptance on 0.19.0, run vm-2026-10-05T01-36-24: 23 pass, 0 fail, 1 blocked (tailnet)
- [x] `docs/releases/v0.19.1.md`: beta notes for testers (what to expect, verified, what not to trust yet)

## Phase 47 — packages may set `command:` (2026-10-04, 0.20.0) ✅
- [x] Decision 123: `command` in the Compose subset as a literal argument array (1–64 strings, string form refused); dollars escaped at render so only a shell inside the container expands them; `entrypoint` stays forbidden
- [x] Tests: unit `manifest` (accept array + shell text, refuse string/empty/non-string, entrypoint still refused), `planner` (rendered with `$$`); integration `packages` (uploaded package with `command` installs, runtime Compose carries it); unit 205, integration 157 + 3 skipped, e2e 28
- [x] Docs: DEVELOPER_PACKAGES §3, AGENTS.md subset, CATALOG.md criteria, release notes `docs/releases/v0.20.0.md`
- [x] First user: the custom ERPNext (a private repository) installed on the droplet and a real machine, data copied 1:1 — VERIFICATION §3g

## Phase 48 — git build contexts keep git's modes (2026-10-04, 0.20.1) ✅
- [x] Decision 124: the import snapshots a build context with 0644/0755 instead of the daemon's 0077 umask (Docker `COPY` keeps modes; a non-root `USER` could not read copied files)
- [x] Tests: unit `packages-store` (normalisation), integration `git-sources` (fake git now writes owner-only like the daemon; snapshot and instance release are 0644/0755); unit 206, integration 157 + 3 skipped, e2e 28

## Phase 49 — operator-provided secrets + app links (2026-10-05, 0.21.0) ✅ (fake adapter; live run pending)
- [x] Decision 125: `secrets[].source: operator` + `prompt` (`optional`, `minLength`, `maxLength`); plans list what they ask, values ride `POST /v1/operations` `secrets`, checked before the operation exists, held in memory per plan, taken first by the runner; stored/bound/retained like generated secrets; `configure` plan replaces them; CLI `--secret id=@file|id=-` (command-line values refused)
- [x] Decision 126: `links[]` in the consumer manifest; per-link internal network `<project>_link_<id>` created by the runner with Harbor labels (ownership checked), joined only by bound consumer services + the provider's endpoint service (alias `<id>-link`); `links` table (schema v9); provider removal flags the consumer *needs a provider*, consumer removal → dormant → Reinstall revives, Restart re-creates; `configure` plan changes/clears providers; `GET /v1/links`; console picker, review fact, app-page Links, Settings → Internal networks; CLI `--link`, `configure`, `links`
- [x] Tests: unit `links-secrets` (manifest rules, rendering of networks/aliases/env, submission checks, no echo) + `migration` (v9), integration `links-secrets` (value absent from every DTO, plan, event and the SQLite file; reinstall keeps it; configure replaces it; auto-picked provider; only the two services join; restart re-applies; provider removal flags + configure relinks; consumer remove/reinstall/purge; ownership conflict), e2e (link picker, password field, drawer, Internal networks); unit 219, integration 167 + 3 skipped, e2e 29

## Phase 50 — several public hostnames per endpoint (2026-10-05, 0.22.0) ✅ (fake adapter; live run pending)
- [x] Decision 127: `expose --via public` again with another `--host` adds a name (own row, Caddy route, certificate, protection); schema v10 drops `UNIQUE (instance_id, endpoint_id, via)` and adds `instances.primary_host`; `reconfigure {primary, hostname?}` / `harbor primary <app> public --host` picks the main name (default the first published); `unexpose {hostname?}` / `--host` withdraws one, refused without it when there are several; withdrawing the main name hands the main address to the next one; `HARBOR_ADDRESSES` lists all names
- [x] Console: Publish… lists each public name with its own Withdraw / Make primary, **Add another domain**; the drawer lists every name
- [x] Tests: unit `exposure` (main-name selection, urls, authorities, two Caddy routes to one upstream) + `migration` (v9 → v10 keeps rows and order, allows a second public row, keeps addresses unique), integration `multi-domain` (expose twice, both Caddy routes, hook env lists both, refusals, primary `--host`, withdraw one keeps the other, main hand-over, remove withdraws all), e2e publish wizard (Add another domain, withdraw one by name); unit 222, integration 172 + 3 skipped, e2e 29

## Phase 51 — three fixes from a real host (2026-10-05, 0.22.1) ✅ (fake adapter; live run pending)
- [x] Decision 128: the exposure reachability check (publish operation + observer re-check) probes the manifest's `health.path` when the published endpoint is `health.endpoint` (`exposureCheck` in `src/exposure/urls.ts`), accepting the usual statuses plus `health.expectedStatus`; other endpoints keep `/`. An API-only app (404 at `/`) is no longer `degraded`
- [x] Decision 129: `bootstrap --hostname` comments out a pinned `host-name=` in avahi's `[server]` section (pure `avahiConfWithoutPinnedHostName`) and restarts avahi socket+service; runs also when the name already matches
- [x] Nextcloud package revision 4: the after-start hook re-runs `occ richdocuments:activate-config` on every run when the built-in CODE server is in use (empty or `…/richdocumentscode/proxy.php` `wopi_url`), never for an external Collabora, never failing the hook
- [x] Tests: unit `exposure` (check target: health path, tailnet port, fallback, statuses), `mdns` (pinned host-name rewrite), new `nextcloud-hook` (the real hook script against a stub `php occ`); integration `exposure` (API-only app: `/` answers 404 in the fake verifier, the publish and the re-check ask only `/healthz`, address `active`); unit 230, integration 173 + 3 skipped, e2e 29

## Phase 52 — real-host TODOs, batch 1 (2026-10-06, 0.23.0) ✅ (fake adapter; live run pending)
- [x] Decision 130: `harbor install` without `--location` seals in the Harbor data folder like the console's Local (`defaultInstallLocation`); `--unencrypted` opt-out; "Not encrypted" plan warning; ENCRYPTED column in `harbor list`, `encrypted:` line in `harbor inspect`, drawer + plan dialog rows
- [x] Decision 131: Hide from Home (`home.hidden` setting, `PUT …/appearance {hidden}`, `harbor look --hide/--show`, `presentation.hideFromHome`, Home "N hidden apps")
- [x] Decision 132: fresh installs start with Bing's picture of the day (`FRESH_INSTALL_SETTINGS` seeded by `initState` only)
- [x] Decision 133: tailnet addresses get their own port (top of the app range down; app allocation skips them); observer moves pre-0.23 rows once with a notification
- [x] Decision 134: remove remembers addresses (`exposures.retained`), reinstall re-publishes them incl. the main address; `unexpose` on a removed app forgets one; purge forgets all
- [x] Decision 135: `unexpose` in needs_action/failed, Restart = Repair (`harbor repair`/`retry`, drawer Repair), half-created containers removed after a failed up, networkless containers not counted as running
- [x] Decisions 136–141: port-80 owner via Caddy admin API; `<`/`>` in package text; credential labels + `showOnce` + `--credentials-file`; secret `template`/`encode: url` + empty command args; `harbor packages validate`; endpoint `kind: api` (no Open)
- [x] Tests: unit `install-location` (default location), `migration` (fresh-install settings), new `package-text` (angle brackets, templates, showOnce, empty args, folder validation), `manifest`; integration new `repair` (encryption warning, hide, remove/reinstall addresses, forget, needs_action unexpose + Repair, half-created cleanup, port-80 owner), `exposure` (own tailnet port, legacy move), `addresses`, `security-terminal`; e2e Hide from Home round-trip, wallpaper on from the start, basic-auth label; unit 240, integration 180 + 3 skipped, e2e 29

## Phase 53 — seal in place + passphrase change (2026-10-06, 0.24.0) ✅ (verified live on the droplet)
- [x] Decision 142: plan kind `seal` (`harbor seal`, drawer *Encrypt this app…*): sealed home in the data folder, root step `import` copies each Docker volume (own-volume path check, empty sealed+unlocked target, counts/bytes verified, free space), `<old>-sealed` home-backed volumes, start + readiness, plain volumes deleted last; full rollback to the plain volumes; render takes volume names from resources
- [x] Decision 143: `POST /v1/instances/:id/passphrase` (`harbor passphrase`, drawer *Change passphrase…*): re-wrap only (`rewrapAppHome`), own passphrase ↔ Harbor's own key, own words issued once / dropped, machine wrapping kept only for Harbor's key or the Harbor password
- [x] Decision 144: app homes deleted by the root step `destroy` (purge, seal rollback) — found live: purge of any sealed app failed with EACCES
- [x] Tests: unit `fscrypt` (import source check, `import` spec), `app-home` (rewrap both ways); integration new `seal` (failed copy rolls back with nothing deleted, seal in place keeps id/port/address, root import args, `-sealed` volumes in Compose, stop/start + remove/reinstall, passphrase both ways + refusals + Harbor-password silent unlock, purge via `destroyHome`); e2e passphrase round trip in the drawer; live run `docs/evidence/vm-2026-10-06-seal/`; unit 242, integration 188 + 3 skipped, e2e 29

## Phase 54 — move between locations (2026-10-06, 0.25.0) ✅ (verified live on the droplet)
- [x] Decision 145: plan kind `move` (`harbor move --location`, drawer *Move to…*): target home with the same key (manifest + vault copied, empty volumes/ sealed), root step `transfer` between two sealed+unlocked homes (verified, free space), new volumes at the target, old volumes + home deleted (lock, root `destroy`) only after start; full rollback; plain apps refused (seal first), non-ext4/f2fs targets refused, locked apps refused
- [x] Decision 146: unique fscrypt protector name per seal (found live: moving back clashed with the deleted home's protector)
- [x] Tests: unit `fscrypt` (protector names); integration `seal.test.ts` move block (refusals, failed copy rolls back and deletes the target, move to a drive and back with the data, same id/port/key, new volume names); e2e *Move to…* panel; live run `docs/evidence/vm-2026-10-06-move/`; unit 242, integration 192 + 3 skipped, e2e 29

## Phase 55 — USB disks without the removable flag (2026-10-06, 0.25.1) ✅ (fake adapter; real host check after release)
- [x] Decision 147: `TRAN=usb` disks count as external unless they hold a system mount (LVM/LUKS included); unit `host-storage` (a large USB disk listed, USB boot disk and USB LVM root refused, internal SATA still out)

## Phase 56 — LAN HTTPS wedged Caddy (2026-10-09, 0.25.2) ✅ (found + recovered live on a real machine)
- [x] Decision 148: `tls/` chmod 0750 (UMask=0077 masked mkdir), no re-send of a Caddy-rejected config for 10 min, 3 s Caddy probe, console loads platform tools off Home's critical path
- [x] Tests: integration `lan-https` (0700 dir repaired to 0750 on enable; a rejected config is sent once over four ticks)

## Phase 60 — the app catalog moves to harbor-apps (2026-10-11, 0.28.0) ⏳ live
- [x] Decision 158: `catalog/` leaves Harbor for carlosalaniz/harbor-apps (`apps/<id>/`); its CI verifies with Harbor's loader at `.harbor-ref`, bundles (`pnpm catalog:bundle`) and releases `c<serial>` (serial = committer unix time; two jobs, verify + release). No signature: built, then removed before release (trust = HTTPS to GitHub, like the self-update; `catalog.json` is an integrity check)
- [x] Daemon: `CatalogUpdateService` (seed `/opt/harbor/catalog` vs `<stateDir>/catalog/<serial>/` + `current.json`, higher serial wins on every read; check 60 s after start then every 6 h; strictly higher serial, zip/`catalog.json` checksum, index validation; single-flight; prune), `GET /v1/catalog/status` + `POST /v1/catalog/refresh` (direct routes, no Docker), config `catalog {url}` (a leftover `publicKeys` is ignored with a log warning), index `minHarbor`, local id wins on a clash
- [x] Console: Store bottom line "App catalog from …" + *Check for new apps* (or "Catalog updates are off"); CLI `harbor catalog status|refresh`
- [x] Release: `pnpm package` downloads the latest bundle (or `HARBOR_CATALOG_BUNDLE`), checks it and ships it as the seed; `release.json` records `catalog {serial, commit, …}`
- [x] Tests use frozen copies of 9 apps (`tests/fixtures/catalog`); scripts take `--catalog` / `HARBOR_CATALOG_DIR` (default `../harbor-apps/apps`); `catalog:hash --check`; CI verifies the fixtures
- [x] Tests: unit catalog-bundle, catalog-bundle-build, catalog-updates, catalog-config, packages-store-official; integration catalog-updates (swap without restart, update notification vs auto-update); e2e Store catalog line; unit 290, integration 213 + 3 skipped, e2e 30
- [x] Local proof: bundle of all 17 apps, open, refuse a flipped byte, `pnpm package` seed byte-identical to `apps/` (the signing half of that proof, with a throwaway key, no longer applies)
- [x] Signing removed before release: no `catalog.json.sig`, no pinned key, no `publicKeys`; a stored folder counts while its `catalog.json` parses and names its serial; harbor-apps CI down to verify + release
- [x] Decision 159: catalog/engine compatibility. `src/packages/features.ts` (field/value → first Harbor; 0.28.0 = baseline); `catalog:bundle` stamps index `minHarbor` = max(declared, computed); `catalog:verify` prints declared vs computed and fails a too-low declared value; the format only grows (rule in AGENTS.md, DEVELOPER_PACKAGES, CATALOG §10); `scripts/catalog-fetch.mjs` (shared with `pnpm package`) + CI job `official-catalog`
- [x] Tests: unit package-features (schema walk vs baseline, injected table), catalog-bundle-build (stamping, verify failure, unavailable on 0.28.0, fetch + extract, a flipped-byte zip refused); unit 311, integration 214 + 3 skipped
- [x] No-signing merged onto the compat-hardened main: unit 321, integration 214 + 3 skipped, e2e 30; `pnpm package` seed from a local harbor-apps bundle has no `.sig` and no `publicKey`
- [ ] Live: not run yet (no harbor-apps release exists; nothing pushed)

- [x] Decision 157: review matches the install page (plan endpoints carry LAN URLs, `location.onDrive/defaultKey`, new `notes[]` vs `warnings[]`, CLI prints notes); drive default needs more room than this machine; used domains not offered as main address; GB/TB units; "Encrypted, except …"; opaque dialogs + tray; single-place text; plainer drive lines; no empty version
- [x] Live: the test machine 0.26.0 → 0.27.0 (screenshots, real install + purge of `excalidraw-uxtest`), then → 0.27.1 re-check; .192 untouched
- [x] Tests: integration app-homes (location fields, notes vs warnings), addresses (plan LAN URL), purge-domains (used domain left out); e2e review copy, single-place text, drive lines, "Encrypted, except"

## Phase 65 — WebSockets over the LAN HTTPS app ports (2026-10-12, 0.30.2) ⏳ live
- [x] App proxy relays the app's own 101 (Sec-WebSocket-Accept), `head` bytes, refusals and `X-Forwarded-*`; closing a secure port ends its WebSockets
- [x] Tests: `lan-https-ws.test.ts` (fails on 0.30.1)
- [ ] Live: Open WebUI over https on Carlos's box

## Phase 64 — console round from Carlos's 0.29.0 review (2026-10-12, 0.30.0) ⏳ live
- [x] Decision 164 (a): notification `actions[]` derived by kind; console buttons in the bell and on Notifications
- [x] (b) `MACHINE_KEY_LOCKED` + `POST /v1/account/unlock` + `harbor account unlock`; the review dialog asks for the password and retries
- [x] (c) https by itself: open `GET /v1/setup` `https`, open probe image, CSP `img-src` = certificate hosts, `?skiphttps`
- [x] (d) manifest `presentation.source` (first accepted by 0.30.0), install-page links, screenshot strip; `catalog:hash` parses YAML
- [x] (e) Store sections (Apps / Backup places / Your repositories), catalog line + refresh icon on top, hourly checks; Settings columns scroll on their own; phone list → detail, short dock labels, no duplicate bell; surfaces 0.94; Look = Auto/Light/Dark + Picture/Harbor; Overview starts with the version
- [x] harbor-apps PR #3: 48 screenshots for 16 apps, from the projects' own repos/sites (not merged)
- [x] Tests: unit 341, integration 220 + 3 skipped, e2e 35
- [ ] Live: the test machine after the release (https move with a trusting browser, unlock after a restart)

## Phase 63 — the VPN pack: fixed UDP ports and permissions (2026-10-12, 0.29.0)
- [x] Decision 163: manifest `ports:` (fixed UDP, every interface, single-instance) and `permissions:` (net-admin, tun, ip-forwarding); submit `acceptPermissions`, CLI `--accept-permissions`, console checkbox; update-all/auto-update skip new permissions
- [x] Plan-time port checks (Harbor range, other apps' claims, Docker, a real UDP bind); submit claims them
- [x] Console: review lists the port and permissions, Install waits for the box; drawer Ports section
- [x] harbor-apps `wireguard` (wg-easy 15.3.0, minHarbor 0.29.0)
- [x] Live: qualified, and a real WireGuard tunnel from a second droplet (VERIFICATION 3u)
- [ ] OpenVPN package: parked until package config files + `entrypoint` exist (UMBREL_COMPAT §8)

## Phase 62 — porting the Umbrel store (2026-10-12, 0.28.4) ⏳ release
- [x] `docs/design/UMBREL_COMPAT.md`: all 393 Umbrel apps classified; feature ladder to 100%; §7 the first port
- [x] `scripts/umbrel-import.mjs`: deterministic 1:1 converter (refuses anything without an exact equivalent); `catalog-pin --keep-digest`; registry `HARBOR_DOCKERHUB_MIRROR` / `HARBOR_DOCKERHUB_LOGIN`
- [x] Parallel qualification: `qualify-catalog.mjs` SOCKS mode (`HARBOR_QUALIFY_SOCKS_PORT`), `lib.mjs` honours `HARBOR_VM_STATE` / `HARBOR_VM_KNOWN_HOSTS`, `do-vm.mjs` finds its droplet among more than 10
- [x] Decision 162: `healthcheck: {disable: true}` (Umbrel never acts on Docker health; Harbor waits for it)
- [x] Fixes: piped `--json` output cut at 64 KiB (`src/cli/exit.ts`); bind marker `0600` under the service umask (`src/storage/bind-marker.ts`)
- [x] Live: 121 of 124 drafts qualified on 15 droplets (VERIFICATION 3t)
- [ ] Release 0.28.4, then publish the harbor-apps drafts (their `minHarbor: "0.28.4"` needs the release)
- [ ] Features for the last 3: initial volume owner, `ui.path`

## Phase 61 — apps declare their minimum Harbor (2026-10-12, 0.28.2) ⏳ live
- [x] Decision 161: manifest `release.minHarbor` (optional, canonical x.y.z, ≥ 0.28.2 because the published 0.28.1 does not know it; absent = 0.28.0); `pnpm catalog:bundle` copies it into the index entry; an index value must equal the manifest's; `pnpm catalog:plan <dir>` groups apps by it (JSON) for the harbor-apps CI, which proves each declaration with that real release's own `catalog:verify` plus the latest release
- [x] Daemon: the manifest value gates catalog listing/load (peeked before the schema check, `src/packages/min-harbor.ts`) next to the index gate; uploads and git sources refuse "needs Harbor x.y.z or newer" (409 `INVALID_STATE`)
- [x] Removed decision 159's table: `src/packages/features.ts`, `features-constraints.json`, `tests/unit/package-features.test.ts`; `catalog:verify` prints `minHarbor=<v>` instead of declared vs computed
- [x] Tests: unit catalog-bundle-build (copy into index, mismatch, plan groups + CLI), packages-store-official (manifest gate, pre-schema gate, declaration rules, upload refusal); integration packages + git-sources refusals; unit 316, integration 215 + 3 skipped, e2e 30
- [x] `pnpm catalog:bundle --summary <file>` (JSON for the harbor-apps release notes); release job refuses a `v<version>` tag that exists at another commit (`scripts/release-tag-guard.sh`, before the tests and before publishing)
- [x] harbor-apps CI: bundle (read-only) and publish (write, no checkout) split, notes via jq from the summary, toolchain per Harbor checkout (engines + packageManager), plan fails clearly when the latest release has no `catalog:plan`
- [ ] Live: harbor-apps CI on per-version proofs (needs 0.28.2 released and latest); a published app declaring `0.28.2` seen as unavailable on 0.28.0/0.28.1

## Phase 78 — the login page with a health path of / (2026-11-01, 0.41.1) ✅
- [x] Found live on the test machine (Android revision 2, `login: required`, health path `/`): every visit to the app got an empty 200, signed in or not. The gate answered its readiness shortcut before checking the login; now a signed-in request is proxied and a page visit goes to the login first, and only what is left (Harbor's probe) gets the status-only answer
- [x] Tests: unit `gate.test.ts` (+1: a browser on the health path is sent to the login, and signed in it reaches the app; failed without the fix); unit 677 + 2, integration 402 + 3, e2e 47

## Phase 77 — Harbor's app login (2026-11-01, 0.41.0) ✅
- [x] Carlos: Harbor must be able to change the Caddy-served passwords and put one on any app. His choices: per app + packages may require it; one login per app; type or generate, shown again later; packages may rule it out (`never`); a pretty Harbor page
- [x] Decision 194: `gate/gate.mjs` on pinned `node:24-alpine`, one `harbor_gate_<endpoint>` per gated endpoint; configure `login`; `POST /v1/instances/:id/login/reveal`; `harbor app-login`; drawer Login section + review Generate; manifest `endpoints.<id>.login: required|never` (minHarbor 0.41.0)
- [x] Tests and gate (§3ab); live on the test machine with ComfyUI (`docs/evidence/live-app-login-2026-11-01/`)
- [x] harbor-apps PR #26: Android uses `login: required` instead of its own Caddy proxy (minHarbor 0.41.0)

## Phase 76 — reinstall checks the source too (2026-11-01, 0.40.1) ✅
- [x] Found live on the test machine (uploaded redroid, developer mode turned off again): Reinstall after Remove rebuilt the app from its stored release without the decision-193 check. Now refused with `UNTRUSTED_SOURCE`; start, stop, restart and repair still keep an installed app going
- [x] Live on the test machine: the upload refused with developer mode off; on, plan → approve refused without `--accept-permissions` → installed in 15 s on the sealed (fscrypt) Harbor data folder; Android booted on the encrypted volume, privileged, adb connected, 401 without the login; the screen streams through Harbor's own address
- [x] Tests: integration `developer-mode.test.ts` (restart allowed, reinstall refused); unit 667 + 2, integration 394 + 3

## Phase 75 — trusted-only permissions, developer mode, binder (2026-11-01, 0.40.0) ✅
- [x] Carlos asked for a redroid app; his answers: a general `privileged` permission, only from the official catalog (like Android's store), a developer mode that bypasses it with a banner, Harbor's root helper loads binder, browser-only access, own ws-scrcpy image on GHCR
- [x] Decision 193: `privileged` + `binder` permissions (minHarbor 0.40.0); `UNTRUSTED_SOURCE` at upload, plan and approval unless developer mode; `KERNEL_MODULE_MISSING` with the apt line; `harbor-kernel@binder` root oneshot + polkit + boot files; `GET/PUT /v1/system/developer-mode`, `harbor developer-mode`, Settings → Advanced access card, yellow banner
- [x] Tests and gate (§3aa); live root step + redroid stack on the test machine (`docs/evidence/live-redroid-2026-11-01/`)
- [x] harbor-apps PR #26 `redroid` (ws-scrcpy image workflow, the app, binder step in qualify/updates): smoke passed on a GitHub runner (kernel 7.0.0-1017-azure loads `binder_linux` from its base modules; it has no `-extra` package), qualification recorded; v0.40.0 released (the release job's first run hit the known `lan-https` Caddy-reject timing flake, the rerun passed)
- [ ] Merge PR #26 (publishes the first privileged app to every box): Carlos's call
- [ ] Live: install Android through Harbor's console on the test machine (needs `harbor login` there)

## Phase 74 — lock-guard once per unlock (2026-11-01, 0.39.1) ✅
- [x] `ci` on 0.39.0 (as on 0.38.0) failed on `harbor start <locked> --passphrase-stdin`; the release job passed, so 0.39.0 published. Cause: lock-guard kept its one start attempt per app for the whole boot (decision 192: now per unlock, reset when the app is locked)
- [x] Tests: integration `app-homes.test.ts` (+1: two lock/unlock rounds, each followed by lock-guard's start; failed in round 1 without the fix); the decision-190 reboot test waits for lock-guard's start to finish instead of `running` (it failed 1 of 3 local runs); gate below (§3z)

## Phase 73 — Harbor picks network subnets (2026-11-01, 0.39.0) ✅
- [x] Found live: an install on a real machine failed with Docker's `all predefined address pools have been fully subnetted` (about 30 bridge networks, half of them empty leftovers of other Compose stacks). Any new install would have failed there
- [x] Decision 191: new app networks (Compose file `ipam`) and new link networks (`docker network create --subnet`) get a /24 from `10.200.0.0/13`, skipping every Docker network's subnet and every range the machine routes or sits on (`NetProvider.hostRanges`: `/proc/net/route` + interfaces). Existing networks keep their subnet; one Docker picked keeps a file without `ipam` (Compose 5.1 would recreate it otherwise). Full block = `OPERATION_FAILED` with what to remove
- [x] Tests: unit `subnets.test.ts` (+8: picking, overlaps, `/proc/net/route`, block exhaustion, render); integration `subnets.test.ts` (+5: install, restart keeps it, host ranges skipped, a pre-0.39 network untouched, block full) + link network subnet in `links-names.test.ts`; `vpn`/`addresses` expectations follow the new range; gate below (§3z)
- [ ] Live: update a real machine to 0.39.0, then install an app there

## Phase 72 — lock screen after a restart (2026-10-31, 0.38.0) ✅
- [x] PR #4 (0xDonPepe, decision 190): a remembered session opens on a password-only lock screen while the machine key is sealed and something waits on it (`SystemDto.unlockNeeded`; `POST /v1/account/unlock`); update, repair and reinstall refuse a locked app at plan time and the runner opens the data before deleting containers; lock-guard starts a sealed app unless every container runs. Contributor's live run: two reboots of a physical Ubuntu 26.04 machine
- [x] Follow-up: renumbered 189 → 190 (0.37.2 took 189); automatic updates and redeploy-on-commit skip a locked app before marking the revision as tried (it was lost for good before); the update comment back above `updatePlan`
- [x] Tests: integration `app-homes.test.ts` (+3: `unlockNeeded` + update refused while locked, lock-guard with one container already running, auto-update waits for the unlock — fails without the fix); e2e lock screen (+1); gate below (§3y)
- [ ] Live: a reboot of the test machine with an encrypted app and a remembered session

## Phase 71 — Publishing grouped by reach (2026-10-31, 0.37.2) ✅
- [x] Decision 189: Publishing shows *On the internet* (public + proxy names, one row per app, degraded first, quiet healthy rows), *On your tailnet* (compact, hostname header, console toggle, `:port` per app, link to the bulk picker) and *Not published* (running apps without an address). Console only; no route or DTO change
- [x] Mock fixtures: public names (one degraded) and a tailnet port so `pnpm dev:ui` shows every group; checked dark, light and 390 px
- [x] Tests: e2e publish wizard follows the new regions (tailnet link in *On your tailnet*, the app leaves *Not published*, *Manage* opens the same dialog); gate below (§3x)

## Phase 70 — smoke restart baseline (2026-10-23, 0.37.1) ✅
- [x] Decision 188: `catalog:smoke` judges restarts per phase (`scripts/smoke-settle.ts`): base revision = counts when healthy, upgrade = counts before the update, fresh = none; the base's tolerated restarts are named in its message
- [x] Tests: unit `smoke-settle.test.ts` (+7); live: `catalog:smoke` of Homarr (rev 4 → a rev-5 copy) on Docker Desktop, all three phases ok
- [x] Shipped inside 0.37.1 (its first release run failed, nothing was published): see phase 69 for the gate
- [x] harbor-apps (c2baf8e): Ghost, Etherpad, Pastefy revision 3 (database healthcheck + `service_healthy`) qualified by `qualify.yml` with 0.37.1: the base revisions' first-start restarts were tolerated (Ghost 6, Etherpad 1, Pastefy 1) and every fresh install had none. Wallos 5.10.1 found a real first-start race (a probe of `/` creates an empty SQLite file); health path `/health.php`, pending

## Phase 69 — contributor PRs: Ubuntu 26.04 hosts and Node 24.22.1 (2026-10-23, 0.37.1) ✅
- [x] PR #1 (0xDonPepe, decision 187): Ubuntu 26.04 LTS (resolute) joins the supported window; the Tailscale apt suite follows the host (`tailscaleAptRepo` from `dockerAptRepo`; Debian no longer gets Ubuntu noble); out-of-window Ubuntu/Debian releases no longer get a `--force` / `HARBOR_FORCE=1` hint. Contributor's live run: bootstrap of this code on a real Ubuntu 26.04.1 NUC (Docker, Tailscale, fscrypt, avahi, Caddy, daemon healthy)
- [x] PR #3 (0xDonPepe): bundled Node v24.12.0 → v24.22.1 (October 21, 2026 Node.js security release: TLS hostname-check bypasses CVE-2026-106069/105483, dns NUL truncation CVE-2026-105482, eMudhra CA distrust; checked against nodejs.org's own advisory and SHASUMS256); CI and release `setup-node` pinned to it
- [x] The first 0.37.1 release run failed (nothing published): on Node 24.22.1 `auto-update-backup.test.ts` compared two one-second timestamps with a strict `<` and they landed in the same second every time; it now checks that the backup finished no later than the update started. A `lan-https.test.ts` timing flake also showed once in that run (5/5 passes locally on 24.22.1)
- [x] 0.37.1: gate on Node 24.22.1 (as CI): lint, typecheck, unit 646 (+2 skipped; +8 from PR #1, +7 smoke-settle), integration 379 + 3 skipped, e2e 44, catalog verify/hash (fixtures), openapi current
- [ ] Live: an app install and a backup on Ubuntu 26.04 (the contributor said they will report back)

## Phase 68 — Tailscale addresses in bulk and at install (2026-10-20, 0.37.0) ✅
- [x] Found on a real machine: an app's `:18998` "tailnet address" was a Publish review never approved, shown as a link; Harbor and `tailscale serve` agreed (no repair bug)
- [x] Decision 186: Settings → Remote access *Apps on Tailscale* (checkboxes, Select all/none, one review of N plain expose/unexpose plans, Apply queues them, refusals grouped by reason); install page *Also on Tailscale* + request `tailnet`, CLI `--tailnet/--no-tailnet`; policy setting gains `asked`; review shows a planned address as text
- [x] Tests: unit `tailnet-all.test.ts` (+1: asked/coverage, old values); integration `tailnet-all.test.ts` (+4: asked with the policy off, tailnet main address, no with the policy on, schema); e2e `decision 186` (bulk publish + withdraw, install checkbox) and the Publish review text; e2e app port range widened to 80 ports
- [x] 0.37.0: `package.json` bumped, release notes `docs/releases/v0.37.0.md`; gate: lint, typecheck, unit 631 (+2 skipped), integration 379 + 3 skipped, e2e 44, catalog verify/hash (fixtures), openapi current (no route added)
- [ ] Live: on a real machine once updated (publish an app from the list; an install with Also on Tailscale)

## Phase 67 — VPN and offline apps (2026-10-20, 0.36.0) ✅
- [x] Decisions 184–185 (docs/design/VPN.md): one WireGuard tunnel for apps only; per-app internet access `direct | vpn | offline` (operator's choice in `settings.json` `internet`, package default `network.internet`, every-app VPN switch); kill switch; offline = nothing opened at all
- [x] Engine: `src/egress/` (wg-quick parser refusing command keys, nft ruleset + ip rules, effective mode, rendered resolver, fake + root provider, EgressService); root step `bootstrap/egress-apply.ts` (`harbor-egress@<action>`, FIFO for the file, `/etc/harbor/egress` 0700); boot units `harbor-egress.service` (Docker requires it, `nft -f rules.nft`) and `harbor-vpn.service`; runner: `up --no-start` → rules → start, rules before `compose start`, re-create on a stale resolver, drop on remove/purge; configure/install/update plans carry `internet`; `vpn-policy` restarts after the every-app switch
- [x] API/CLI/console: `/v1/vpn` (+ `all-apps`, `check`); `harbor vpn …`, `harbor internet`, `--internet`; Settings → VPN, the install page's *Internet* row, the drawer's *Internet* section, review title *Review internet access*; `vpn-down` notification
- [x] Tests: unit `egress.test.ts` (parser, ruleset, routes, state validation, plans, render, manifest), systemd units, queue actor list; integration `vpn.test.ts` (14); e2e `decision 184` (VPN page, offline package, drawer change, every app, remove)
- [x] Live on the test machine with a WireGuard server on the droplet (`docs/evidence/live-vpn-2026-10-20/`): four defects found and fixed on the spot — `nft -f -` refused from a pipe; Docker's resolver bypassing the subnet mark (now a rendered `dns:`); silent blackhole timeouts (now `unreachable` + port-unreachable for DNS); an offline app reaching other apps through its bridge gateway (now `fib daddr type local`)
- [x] 0.36.0: `package.json` bumped, release notes `docs/releases/v0.36.0.md`; gate: lint, typecheck, unit 630 (+2 skipped), integration 375 + 3 skipped, e2e 43, catalog verify/hash (fixtures), openapi current (3 routes added)

## Phase 66 — the operation queue (2026-10-15, 0.35.0) ✅
- [x] Decision 183 (docs/design/QUEUE.md): no button disabled because another operation runs (the console's global `busy` gone); queued actions without a plan for start/stop/restart/update/remove/reinstall/purge on a busy app, planned at their turn (`REVIEW_NEEDED` when a person must give something), deduped (last waiting item of a person, any unfinished update); other kinds and reviews with typed values keep decision 173's wait
- [x] Engine: schema v13 (`operations`: `cancelled`, nullable `plan_id`, `request_json`, `seq`); `claimHead` (picked = `started_at`), `applying`/`preparing` before a kind's first step; `syncActiveOperation` moves the app's active op along the chain; `cancelNeverRun` for a person's cancel, shutdown and restart (install row/name/ports + follow-ups, adopt revivable, fixed ports, handovers, guard memories); generation guard at execute; tailnet withdrawal exception taken when it runs; Update all queues busy apps; protected actors (`INTERNAL_ACTORS`) not cancellable and refused as new usernames
- [x] API/CLI: `GET /v1/operations`, `POST /v1/operations {action}`, `POST /v1/operations/:id/cancel`; `NOT_CANCELLABLE`, `REVIEW_NEEDED`, `CANCELLED`; `OperationDto` `actor`/`instanceName`/`queuedAction`/`cancellable`, `planId` nullable; `harbor queue [cancel]`, busy-app queue question (`--yes`), handovers wait instead; `harbor start` unlocks a locked app first and follows Harbor's own start
- [x] Console: the tray is the queue (running, waiting with Cancel or the reason, finished by actor/shown-once/failure, Clear finished); queue-mode review, *Already queued* / *Already running*; per-app gates by what the items ahead leave; tiles *Waiting…*/*Updating…*; queue poll 2 s, full refresh 10 s; dev:ui mocks
- [x] Tests: unit `queue.test.ts`, `web-queue.test.ts`, `fake-pull-hold.test.ts`, migration v12→v13; integration `queue.test.ts` (+ app-homes adopt/locked-start, tailnet-all withdrawal); e2e `queue` (held install via `HARBOR_DEV_FAKE_CONTROL`); trayDone waits by operation id
- [x] 0.35.1 (2026-10-20): no engine change; ships the v0.35.0 upgrade-jump fixture and the live queue evidence (release notes `docs/releases/v0.35.1.md`)
- [x] Three adversarial review rounds (4 + 3 + 2 reviewers, a skeptic per finding): 21 + 10 + 3 confirmed defects, all fixed with tests
- [x] 0.35.0: `package.json` bumped, release notes `docs/releases/v0.35.0.md`; gate: lint, typecheck, unit 604 (+2 skipped), integration 351 + 3 skipped, e2e 42, catalog verify/hash (fixtures), openapi current (new routes regenerated)
- [x] After release: `tests/fixtures/state/v0.35.0/` + the tag in `tests/integration/upgrade-jump.test.ts` (driver: fixture catalog for releases without `catalog/`)
- [x] Live on the test machine: self-update 0.34.1 → 0.35.0, the real database migrated to v13 (47 operations, seq 1–47, foreign keys clean)
- [x] Live on the test machine (2026-10-16, `docs/evidence/live-queue-2026-10-16/`): queued installs, a same-app Stop behind its install, cancel (waiting freed; running refused), daemon restart with items waiting (cancelled, apps untouched), five queued purges

## Phase 64 — read-only NVIDIA driver checks (2026-10-14, 0.34.1) ✅
- [x] Decision 181: `src/system/gpu.ts` counts an NVIDIA card on the PCI bus with no driver (`/sys/bus/pci/devices`, vendor 0x10de, class 0x0300/0x0302); reads `driverVersion` (`/proc/driver/nvidia/version`, proprietary and open wording) and `libraryVersion` (highest `libnvidia-ml.so.<v>`); new problems before the toolkit checks: `NVIDIA_DRIVER_MISSING`, `NVIDIA_REBOOT_NEEDED`, `NVIDIA_DRIVER_TOO_OLD` (`NVIDIA_DRIVER_MIN_MAJOR` = 525, `src/planner/gpu.ts`); `HostGpu`/`GpuDto` gain optional `driverVersion`/`libraryVersion`; Harbor never installs drivers (review fixes below)
- [x] Wording: plan lines, `harbor gpu` (+ `--json` versions), `harbor inspect`, console (`gpu-text.ts`): each problem's next step; a working card named "(driver 595.99.02)"; review and plan lines stay short
- [x] `HARBOR_DEV_GPU` + console mock `?gpu=`: `driver-missing`, `reboot-needed`, `driver-too-old` (dev `nvidia` now has driver 595.99.02)
- [x] Tests: unit `gpu.test.ts` (33 → 48: PCI card without driver, a card bound to vfio-pci, a leftover library next to the running one, both version strings, matching versions, mismatch → reboot, 470 → too old, 525 fine, problem order, Intel next to each problem, unknown installed version → no reboot claim, wording for planner, CLI and console), integration `gpu.test.ts` (10 → 13: each blocking driver problem reaches `InstanceDetail.gpu` and `/v1/system/host`, renders no device request, names the step; the version rides a usable card's DTOs), e2e decision 179 asserts the driver version text
- [x] 0.34.1: `package.json` bumped, release notes `docs/releases/v0.34.1.md`; gate: lint, typecheck, unit 568 (+2 skipped), integration 331 + 3 skipped, e2e 41, catalog verify/hash (fixtures), openapi current (no new route)
- [x] Review fixes: the reboot claim needs the running version's library gone (a leftover newer library next to it is not a reboot); a driver older than 525 is a note on a usable card (`kind: nvidia`, device request kept, as on 0.34.0); "installed but not running" names a restart and Secure Boot instead of an install; a card bound to `vfio-pci`/`pci-stub` is not counted; a pending reboot keeps "(in use)" while the runtime file still hands over the card
- [ ] Live on the test machine: the healthy state shows the driver version (`harbor gpu`, app page)

## Phase 63 — local AI stack: gpu permission + app settings (2026-10-13, 0.34.0) ⏳ live
- [x] Decision 179: `permissions: [gpu]` (format grows; `release.minHarbor: "0.34.0"`); `ctx.gpu` GpuObserver (`src/system/gpu.ts`: NVIDIA via /proc + /dev/nvidia0, toolkit via `docker info` runtimes or the hook binary, Intel/AMD via `/dev/dri` + `/sys/class/drm` driver), `DockerAdapter.info()`; renderer writes the NVIDIA device request or `/dev/dri` + `group_add`; plans record `gpu`, `InstanceDetail.gpu` (+ `inUse`), `GET /v1/system/host` `gpu`; review box, drawer *Graphics card*, Settings row; CLI plan line, `harbor inspect`, `harbor gpu`; compose refuses `group_add`, `gpus`, `device_cgroup_rules` too
- [x] Tests: unit `gpu.test.ts` (25), integration `gpu.test.ts` (8), e2e decision 179 (1)
- [x] Decision 180: `settings:` (format grows; integer/number/boolean/string/choice, defaults + limits, env bindings with optional template); only overrides stored in `instances/<id>/settings.json` (no migration; kept by remove/reinstall, deleted by purge, carried by backups and both restores); pure `src/planner/settings.ts` + render; install/update plans `settings` with `ask`, submission `settings` (`SETTING_INVALID` 400), update drops/resets what the new release no longer allows; `configure` gains `settings` ("old -> new" lines); `InstanceSummary.settings`; console Options in the review + app page Settings → Change… (`<dialog>` form); CLI `--set` (install, apply, update, configure) + `harbor settings`; mock Ollama with settings + gpu
- [x] Tests: unit `app-settings.test.ts` (17), integration `app-settings.test.ts` (11) + `backups.test.ts` (settings.json through backup and both restores), e2e decision 180 (1)
- [x] 0.34.0: `package.json` bumped, release notes `docs/releases/v0.34.0.md`; gate: lint, typecheck, unit 552 (+2 skipped), integration 328 + 3 skipped, e2e 41, catalog verify/hash, openapi current (105 paths, no new route)
- [x] Review fixes before release: NVIDIA counts only when dockerd can serve it (`NVIDIA_DOCKER_RESTART_NEEDED` for a hook newer than dockerd); `inUse` = the kind found now; dri hands over the render node + its group only; the device request names `compute, utility`, gpu services refuse the NVIDIA selection variables; adopt takes `acceptPermissions` (and adopt works end to end again: the `__home__` row is recorded with its instance); an override equal to a new default stays the operator's; the console names an NVIDIA card next to Intel graphics everywhere (`gpu-text.ts`, unit-tested), Options never hides a value to fix; harbor-apps-local-ai: open-webui-shared link required, open-webui `OLLAMA_IGPU_ENABLE`, AnythingLLM README warning; gate: lint, typecheck, unit 552 (+2 skipped), integration 328 + 3 skipped, e2e 41, catalog verify/hash, openapi current
- [ ] Live on the test machine (RTX 3090): CPU fallback + toolkit-missing line before the toolkit; after Carlos installs it, Restart → `ollama ps` shows 100% GPU; change a setting on the app page and see it in the container's environment
- [ ] harbor-apps (after 0.34.0 is released): `ollama` revision with `gpu` + settings, `open-webui-shared`, optional ollama links (LOCAL_AI.md part 3)

## Phase 62 — app versions, upstream update bot, safer auto-updates (2026-10-13, 0.33.0)
- [x] Decision 174: Store cards, the app page, update prompts, the plan review and `harbor list` show the app's own version (`src/packages/version.ts`); `InstanceSummary.version`
- [x] Decision 175: `pnpm catalog:upstream check|apply` + `pnpm catalog:smoke` (Harbor's engine on real Docker: install old → update → fresh install, `--record`); harbor-apps `updates.yml` (daily: patch/minor → main + catalog dispatch, majors → PR, failures → issue) and `updates.json`
- [x] Decision 176: automatic updates back the app up first (when its backups are on), remember tried revisions across restarts, notify `app-updated` / `auto-update-held`
- [x] Tests: unit 491 (+2 skipped), integration 288 + 3 skipped, e2e 38; land job run locally against a throwaway clone (stub `gh`)
- [x] Real Docker (Docker Desktop, dev loop): FreshRSS 1.30.0 → 1.30.1 smoke passed (upgrade + fresh); a broken update was caught (rollback, events, logs)
- [x] 0.33.0 released; `updates.yml` dry runs on x86-64 runners: Open WebUI 0.11.3 → 0.12.0 and Immich 3.2.1 → 3.3.1 passed (install, update with data, fresh)
- [ ] First landing run (commit + catalog publish, PR, issue) on GitHub; an automatic update on a box

- [x] Decision 167: cookie firewall in the LAN HTTPS relay (HttpOnly cookies renamed + signed per app, others stripped, cross-app POST/WebSocket refused, `endpoints.<id>.cookies`), HTTPS only switch
- [x] Decision 168: Ed25519 signatures on releases (`SHA256SUMS.sig`) and the catalog (`catalog.json.sig`), install.sh/self-update/catalog refuse unsigned, no downgrades, catalog fetched by tag; harbor-apps branch `signing`
- [x] Decision 169: low-severity round (terminal closes on revoke, SMTP TLS, wallpaper SSRF, GCM tag/nonce, O_NOFOLLOW root writes, SFTP host-key confirmation, quieter `/v1/setup`)
- [x] Decision 170: second copies (Open / Add another copy…, copy notice + name, copy names on Home)
- [x] Decision 171: link networks carry only Harbor's aliases (runner attaches both sides)
- [x] Decision 172: upgrade-jump test from 0.19.1 and 0.22.1 state written by those releases
- [x] Found on the droplet: guards acted on Docker-down ticks; a start/stop that cannot reach Docker kept nothing → fixed; tests run the terminal with HARBOR_DEV_SHELL
- [x] Tests: unit 476 (+2 skipped), integration 285 + 3 skipped, e2e 38
- [x] Live: fresh droplet acceptance 22/25 on 0.31.0 + fixes, B11 public Host check passed; reruns of B04/B05/B10 pass
- [ ] Live on 0.32.0 (after the signing rollout), the test machine and a real machine

## Phase 60 — security round (2026-10-12, 0.31.0)
- [x] Decision 165: LAN names only from local peers (Caddy `remote_ip`, daemon guard, listener filter); drives `nosuid,nodev`, no stacking, system disk never removable; git build contexts checked on disk; recovery words kept out of `harbor.db` (schema v12 strips old ones, `secure_delete`); login attempts reserved before the hash, global window spares local clients, setup-code back-off doubles; BFU password change re-seals; fscrypt key file on `/run`; name-constrained local CA + `POST /v1/network/https/ca`; new fixed ports on update need acceptance (`opensPorts`); stored secrets only for the same destination; relay only for LAN-bound endpoints, real `X-Forwarded-For`
- [x] Tests: unit 351, integration 228 + 3 skipped (new `lan-ca.test.ts`), e2e 35; openapi 103 paths
- [ ] Live: the test machine + droplet (public-IP Host test, `nosuid` mount, CA replacement)

## Phase 59 — LAN firewall (2026-10-12, 0.28.1)
- [x] Decision 160: LAN bootstrap allows console, 443, app range + LAN HTTPS twin and mDNS in ufw from private networks only (comment `harbor`); uninstall deletes them
- [x] Found live on a real machine: ufw dropped every secure app address (`https://<hostname>.local:38xxx`); fixed there by hand first
- [x] Tests: unit `firewall.test.ts` (ports, private sources only, delete args, status parsing)

## Phase 58 — install page redesign (2026-10-11, 0.27.0)
- [x] Decision 156: one Storage summary (place, free space, encrypted, *How?*), one Access summary (who can reach it), *Change* reveals the choices (a single radio group for this machine + drives), *Advanced* holds name, own passphrase, own folders and technical details; footer says what happens next
- [x] Manifest `presentation.sizeHint` (≤ 120 plain text) + hints for the 17 bundled packages (hashes refreshed, no revision bump); data-folder candidate reports its disk's free space
- [x] Media apps default to the roomiest removable drive; Cancel replaces Close on the install page
- [x] Tests: unit install-location (data-folder free space), packages-store (sizeHint); e2e install specs rewritten for summaries/Change/Advanced (30 passed)

## Phase 57 — app backups (2026-10-10, 0.26.0)
- [x] Decision 149: restic 0.19.1 + rclone 1.75.2 pinned by sha256 (bootstrap installs into `/usr/local/lib/harbor/bin`); a restore point = app home + state slice; one repository per place
- [x] Decision 150: backup key (machine-wrapped) + Harbor recovery card as restic keys; card rotation re-keys places on the next run; the app key travels inside the snapshot; state slice via FIFO to tmpfs
- [x] Decision 151: stop-copy with warm passes, the cold pass as a `backup` operation with the downtime cap as deadline, one app at a time, global window + per-app override
- [x] Decision 152: place packages `targets/` (Another disk, S3, SFTP, Proton Drive beta), installed places in settings, uninstall keeps remote backups unless typed confirmation
- [x] Decision 153: root step `harbor-backup@<requestId>`; restore in place (old home kept aside, rollback); restore on another machine = install plan from `POST /v1/backups/restore`
- [x] Decision 154: schema v11 `backup_runs`; weekly prune, monthly 2 % check; notifications link to Settings → Backups
- [x] Console: Settings → Backups, app drawer Backups panel, App Store *Backup places*; CLI `harbor backup …`, `harbor restore`; 13 routes (openapi 98 paths)
- [x] Decision 155 (found live): restic retry limits, missing S3 bucket = empty place, `--no-lock` listing + `--retry-lock`, maintenance in the worker, purged app restored under a fresh identity
- [x] Live: the test machine + droplet, `docs/evidence/live-2026-10-10-backups/` (three places, 2 s pause, ciphertext only, restore in place, cross-machine restore with the recovery key)
- [x] Tests: unit `backups.test.ts` (builders, parsers, target validation, schedule math, root contract, rclone zip, real restic when installed), migration v11; integration `backups.test.ts` (13: places, eligibility, warm+cold, cap, too busy, schedule, restore in place, restore on a second daemon with the card, purge-then-restore, BFU skip, uninstall); e2e backups flow; unit 261, integration 206 + 3 skipped, e2e 30

## Test results (latest local run)

| Command | Result |
|---|---|
| `pnpm typecheck` | pass |
| `pnpm lint` | pass |
| `pnpm test` (unit) | 341 passed (2026-10-12, 0.30.0) |
| `pnpm test:integration` (fake adapter) | 213 passed (0.28.0: official catalog swap without restart, update notification vs auto-update, replayed/older bundle no-op, foreign key refused, minHarbor, updates off; 0.26.0: app backups — places, warm + cold passes, cap, restore in place and on another daemon; 0.25.2: Caddy-rejected config not re-sent, tls/ dir 0750; 0.25.0: move between locations; 0.24.0: seal in place + passphrase change; 0.23.0: repair paths, own tailnet port, exposure check at the health path, several public hostnames per endpoint, links + operator secrets, install, lifecycle, auth incl. remember/sessions, tools, exposure, storage incl. drive guard + auto-start + policy, app-homes install-location + adopt, settings, purge/domains, appearance, packages/updates, git sources, notifications, security/terminal, setup/LAN/self-update, lan-https); 3 live-Docker tests skipped without opt-in |
| `HARBOR_LIVE_DOCKER_SOCKET=… pnpm test:integration` (Docker Desktop, opt-in) | 3 passed (real Compose/Dockerode path) |
| `pnpm test:e2e` (Playwright, fake adapter) | 30 passed (0.28.0: Store catalog line; backups: add a place, back up, restore in place, delete the kept copy; publish wizard incl. Add another domain + withdraw one by name, app links + typed-in secret, console: login, store, install wizard incl. Local default + External Format-first + passphrase-after-format, drawer lifecycle, publish wizard, phone width, own folder, settings incl. storage Format-first + format-as-ext4, network secure-addresses card, uninstall incl. purge-reinstall, domains + palette, customize, arrange, rotating wallpapers, upload + update via wizard, terminal/troubleshoot/rename, two-factor, Harbor update card + default login; first-run wizard against a setup-mode daemon) |
| CLI smoke (`pnpm dev` + CLI, fake adapter) | login, catalog, install, stop, start, remove, reinstall, second instance, logout — exit codes as documented |
| Live VM (manual, 2026-09-14) | bootstrap with Docker install + tools; Excalidraw/BentoPDF/n8n installed; browser demos (draw+export, merge, n8n owner+workflow) — docs/evidence/manual-2026-09-14 |
| `pnpm test:vm -- --fresh` (2026-09-14, run vm-2026-09-14T18-40-00) | **A01–A16: 16 passed, 0 failed** on a freshly rebuilt Ubuntu 24.04.4 x86-64 droplet, including host reboot |
| `pnpm test:vm -- --fresh --exposure` (2026-09-15, run vm-2026-09-15T01-01-08) | **23 checks: 22 passed, 1 blocked (tailnet), 0 failed** with the console and the 17-package catalog |
| `node scripts/vm/qualify-catalog.mjs --fresh` (2026-09-15) | **17/17 packages passed**, incl. 6 bring-your-own-folder variants (23/23 steps) |
| `pnpm test:vm -- --only A01,C01,A09` (2026-09-21, run vm-2026-09-22T03-30-37) | **3 passed**: per-app sealing proven with a Docker bypass (ciphertext + ENOKEY while locked), reboot re-locks, login unlocks |

## Blockers
None. The repository is public since 2026-09-15 (decision 75), after a `git filter-repo` history rewrite purged the credential-looking test fixtures that secret scanning had flagged. Unauthenticated `install.sh` and release downloads verified.

## Status
**Delivered and merged.** MVP tagged `v0.1.0-mvp`; `v0.2.0` adds publishing, the console, external storage and the 17-package catalog; `v0.3.0` adds the launcher, the self-service Settings (password, Tailscale, storage with a folder picker, appearance) and the Harbor data folder; `v0.4.0` adds full uninstall, the public-domains wizard, connected-service details, wallpaper upload and the ⌘K palette; `v0.5.0` adds rotating wallpapers (Bing / Wikimedia / Reddit with the operator's key), per-app names and icons, drag-to-arrange, the Settings Overview with Restart/Shut down, and the macOS-style visual pass; `v0.6.0` adds your own apps (package zip upload with digest pinning) and app updates with automatic rollback (both verified live on the droplet against Docker Hub); `v0.7.0` adds a terminal, troubleshoot logs, two-factor login, the device name and the Tailscale re-login self-heal; `v0.8.x` adds the one-line installer, the browser setup wizard, LAN mode with mDNS, Harbor self-update from GitHub Releases and the default-login field (verified on a brand-new droplet); `v0.9.0` adds notifications, per-app usage, git sources, auto-updates and Home widgets with automatic release publishing on merge; `v0.10.0` adds password-only persistent login (30-day remember), the Umbrel-style login hero and the console craft pass; `v0.11.0` adds `harbor uninstall`, apt-lock retry and keep-existing-admin; `v0.12.0` adds removable-media mount/unmount with insert/remove + storage-missing notifications and the bind marker; `v0.12.1–v0.12.2` fix duplicates, stale mounts, picker subfolders, mount spinner; `v0.12.3–v0.12.5` add the drive guard (app-generated identity, auto-stop, adopt, needs-drive UI), auto-mount/auto-start with policy toggles, and the `/mnt /media` sandbox fix; `v0.13.0` adds install-location + adopt (whole encrypted apps on drives, portable via passphrase); `v0.14.0` adds format-as-ext4 in place (typed confirm, refused while an app uses the drive). Automated suites green (unit 120, integration 122, e2e 25); every catalog package qualified live.

## Exact next step
None pending. The public paths are proven live on `harbor-test-3` (public one-liner install of 0.8.1, wizard, console self-update 0.8.1 → 0.8.2 from the GitHub feed; evidence `docs/evidence/install-2026-09-15-public/`). Droplets (~$0.07/h each): `harbor-test` (Carlos's, Harbor 0.7.0, logged out of the tailnet), `harbor-test-2` (0.8.1, LAN mode, admin `carlos`), `harbor-test-3` (0.8.2, public-path proof, admin `carlos`); destroy the disposable ones with `HARBOR_VM_NAME=<name> HARBOR_VM_STATE=.vmN.local.json node scripts/vm/do-vm.mjs destroy --yes` when done.
| 0.42.0 (2026-11-08) | decisions 195–198: app page tabs, install page, one password per app, Add a domain, Tailscale by default through the cookie firewall relay. Local gate on Node 24.12.0, fakes only |
| 0.43.0 (2026-11-08) | decision 199: revealable generated secrets (Saved passwords on the app page). Local gate on Node 24.12.0, fakes only |
| 0.44.0 (2026-11-10) | decision 200: `endpoints.<id>.advertise` announces an endpoint on the LAN with DNS-SD (avahi-publish children, LAN mode, while running); app page *Found on your network*. Fake adapter now closes every port of a multi-port container. |
| 0.44.1 (2026-11-11) | decision 200 fix: the app page said *Announcing…* forever because avahi-publish confirms on stderr, not stdout. Live check of 0.44.0 on the test machine. |
| 0.44.2 (2026-11-11) | fix: a git-source app with Harbor's app login (decision 194) could not install or take a new commit, because the gate's image pull pulled every service, including the `harbor-src/` image built later in the operation. It pulls only the gate services now. Found installing Panel Browser (`carlosalaniz/panel-browser`, the first app to use `advertise`) on the test machine. |
| 0.45.0 (2026-11-14) | decision 201: the `browser-sandbox` permission renders Harbor's seccomp profile (Docker 29.9.3's default plus `clone`, `unshare`, `setns`, `chroot`; `seccomp/browser-sandbox.json`, shipped in the release folder) so a browser app keeps its own sandbox. Any source may ask; the operator accepts it. Live risk check on the droplet. |
| 0.46.0 (2026-11-15) | decision 202: spaces. Named groups of apps on Home (settings doc, no migration) and an opt-in shared network per space (`hb_space_<id>`, internal, Harbor /24) on which the runner attaches every service as `<app>` / `<app>-<service>` only, live (`space` operations, actor `space-policy`); re-attached after every Compose up; ambiguous names refused. API `/v1/spaces`, CLI `harbor spaces`, console Home sections + Spaces dialog + app page card. Fake-adapter tests only so far. |
| 0.46.1 (2026-11-15) | decision 203: the app page's Network tab (internet, space, linked apps) split from Access (password, one address list with Tailscale and LAN rows, *Add an address…*, ports); the space card shows one main address and folds the other names; sentence-case section headings. |
| 0.46.2 (2026-11-16) | decision 204: readiness probes open a fresh connection each time (Wizarr's gunicorn hung up a reused one); `catalog:smoke` leaves optional typed-in secrets empty (ntfy 2.37); the update bot keeps `-pgNN` tags on their Postgres major and counts `pgvector` as a data store (Khoj); an observer tick no longer writes a stale runtime over one an operation wrote while it sampled (Lock refused a just-stopped app; the release job's app-homes failure). From the open harbor-apps issues #24, #28, #29, #40, #41, #42, #46. |
| 0.47.0 (2026-11-16) | decision 205 (issue #7): CPU priority (normal/low/background), CPU limit and memory limit per app — package keys `cpu_shares` (only lower), `cpus`, `mem_limit`; the operator's choice in `settings.json`; live `docker update` when values are only set or tightened, re-created containers to remove one; app page *Settings → CPU and memory*, `harbor limits`, `harbor configure --priority/--cpus/--memory`. Live check on Docker Desktop 29.2.1 (arm64). |
| 0.47.1 (2026-11-20) | decision 206: public (Caddy) routes send `Referrer-Policy: strict-origin-when-cross-origin` instead of `no-referrer`, which made Chrome send `Origin: null` and broke Django CSRF logins (Plane) on public domains. |
| 0.48.0 (2026-11-20) | decisions 207–209: Access Guard (Settings → Allowed addresses, `harbor access`): one global allowed list, nft table `inet harbor_guard` drops :443 TCP/UDP from anyone else (LAN, tailnet, own public address exempt), root step `harbor-guard@`, boot unit Caddy requires (fail closed), per-source packet counters, tags, DB-IP Lite location (own MMDB reader), busy/expiry notifications. Package format `network.requireVpn` and `provides.ipLookup`; IP Lookup image (`images/ip-lookup/`, GHCR workflow) and harbor-apps package. Ruleset proven in an Ubuntu 24.04 container (nft 1.0.9); no droplet run. |
| 0.49.0 (2026-11-22) | decision 210: drag an app onto a space (or back to the main grid) on Home; a drop into a shared space asks first; apps inside spaces can be arranged; edge auto-scroll while dragging; Home's Edit/New space/Arrange buttons readable over photos; picture-icon tiles can be dragged at all (native image drag cancelled the pointer). e2e 51. |
| 0.50.0 (2026-11-24) | decision 211 (issue #9): git sources from private repositories. Optional access token (console *Access token* field, `harbor sources add --token-stdin`), wrapped under the machine key in setting `sources.tokens`, handed to git as an origin-scoped `http.extraHeader` through `GIT_CONFIG_*` env (never argv/URL/config file); new error code `SOURCE_REFUSED` (*the repository refused the token* / *asked for a sign-in*); replace/remove (`PUT|DELETE /v1/package-sources/:id/token`, `harbor sources token`, *Your repositories → Token*); refusals noted on the source + one notification; private sources wait for the first login after a restart. The Store's *Your repositories* tab now appears right after a repository is added (it waited for a 30 s poll). Unit 760 + 2 skipped, integration 463 + 4 skipped, e2e 53. Checked live against a private GitHub repository from the Mac. |
| 0.51.0 (2026-11-28) | decisions 212–221: fixes from the 2026-11-28 coding-standards audit (issues #10–#22). Self-update restores the state DB with the release and rolls back on a timeout; every Docker Engine call bounded and named (`DockerError`), per-operation watchdog, observer tick deadline; root handoffs stop their unit on timeout and match request ids; the install-location secret is a typed union; `assertNever` + typed lint (`switch-exhaustiveness-check`, import boundaries for planner/packages/api); unknown operation kinds end in needs_action; policies after the engine's try; typed error `reason` in the API error body; Tailscale state mapped once; backup runs always finish; egress put-back retried and notified; unreadable address book / settings file kept aside; real adapters tested on faked transports; review of #33 (221): abandoned runs and replaced ticks fenced, a killed rollback swap repaired before start. Unit 881 + 2 skipped, integration 479 + 4 skipped, e2e 53. Not checked live. |
| 0.52.0 (2026-12-07) | decision 222: a git source follows another branch without being forgotten (`PUT /v1/package-sources/:id/ref`, `harbor sources branch <app> <branch>`, *Branch* form under *Your repositories*); the token and redeploy switch stay; the branch is fetched and imported first, any failure changes nothing. Unit 881 + 2 skipped, integration 480 + 4 skipped, e2e 53. Not checked live. |
| 0.53.0 (2026-12-12) | decision 223: the `kvm` permission renders `/dev/kvm:/dev/kvm` only (after `tun`'s device); any source may ask, the operator accepts it; install/adopt/update plans refuse with `KERNEL_MODULE_MISSING` when `/dev/kvm` is missing (fake: `HARBOR_DEV_KVM=missing`). For the official Virtual Machine app (harbor-apps, Kali Linux first). Decision 224: the VPN step runs `modprobe wireguard` itself (redroid's init.rc empties the host's `kernel.modprobe`, so autoload fails with *Unknown device type*). Unit 883 + 2 skipped, integration 482 + 4 skipped, e2e 53. |
| 0.54.0 (2026-12-22) | decision 227: apps can be backup places. `provides.backupPlace {endpoint, path, username, passwordSecret, delivery?}` offers an installed app once in Settings → Backups as place `app:<instanceId>` (no form); Harbor reaches it with restic's `rest` transport on `http://127.0.0.1:<port><path>` and reads the app's generated password at each call (never stored); a stopped app fails at that place only; the app is never backed up; purging it is refused while a place points at it. First app: IDrive (`images/idrive`, harbor-apps `apps/idrive`): its own restic REST store sends each file to IDrive with IDrive's `idevsutil_dedup`, deletes it here once confirmed, fetches on demand, caps local use at 1 GiB (no second copy). Unit 886 + 1 skipped, integration 488 + 4 skipped, e2e 53. |
| 0.55.2 (2026-12-23) | decision 232: the backup times are picked as hour, minute and *AM/PM* (`TimePicker`, 24-hour where the browser locale is), for the schedule and an app's own start time. Console only. |
| 0.56.0 (2026-12-23) | decision 233: check a recovery key or an app passphrase without changing anything (Settings → Recovery key → *Check it…*, app details → *Check passphrase…*, `harbor recovery check`, `harbor passphrase <app> --check`); typos named by position, 10 wrong answers per 10 minutes. Includes 0.55.2 (never released alone). |
| 0.56.1 (2026-12-24) | decision 234: publishing or withdrawing an address no longer drops `https://harbor.local` from Caddy (the runner's reconcile now includes LAN HTTPS, like the observer's). |
| 0.60.0 (not released yet) | decision 369: a package's fixed `ports:` may be TCP; the image of Network Drive (Samba with a page for folders, people and size limits, `images/network-drive/`). Unit 2,034 + 2 skipped, integration 798 + 4 live-Docker skipped, e2e 124. |
| 0.59.5 (2026-12-31) | decision 368: update the apps you pick (Notifications, the updates of Home, `harbor updates only`); the images of the next three waiting updates come down side by side, and an app stops only once its new images are here; a row whose app already updates says so instead of offering *Update now*. |
| 0.59.4 (2026-12-31) | decision 367: the home-network certificate, the https link, the trust steps and the addresses apps get use this machine's own name, never a fixed `harbor.local`; the certificate renews itself after a new name or address (same CA); the daemon opens its state folder for Caddy, which refused the https config where it was 0700. Unit 2,026 + 2 skipped, integration 792 + 4 live-Docker skipped, e2e 122. |
| 0.59.3 (2026-12-30) | decision 366: a panel on Home with processor, memory and every disk; a plate behind everything that is read on Home over a picture; on a phone the panel folds until the next reload. Unit 2,024 + 2 skipped, integration 789 + 4 live-Docker skipped, e2e 122. |
| 0.59.2 (2026-12-30) | decision 365: the white plate stands only behind see-through logos, so dark icons lose their white glow. Unit 2,020 + 2 skipped, integration 789 + 4 live-Docker skipped, e2e 121. |
| 0.59.1 (2026-12-29) | decision 364: a background picture is sharp on Home only and blurred under a veil on every other page, where it made the lists hard to read. Unit 2,018 + 2 skipped, integration 789 + 4 live-Docker skipped, e2e 120. |
| 0.59.0 (2026-12-29) | decisions 351–363: the whole console in one look, drawn first and approved as a drawing. Home as icons and folders, five menu entries, App Store with types and filters, an app's page and install in one window, one window for an app's settings, *Who can open my apps* instead of Publishing, Settings as one list, a window for the queue, new login, setup, search and Notifications. Spaces decide the internet access and Tailscale of their apps (355). Found on the way and fixed: Copy in a window over plain http, a stopped app started by taking down its address, an opened notification shown as new again. Unit 2,015 + 2 skipped, integration 789 + 4 live-Docker skipped, e2e 120. |
| 0.58.0 (2026-12-28) | decisions 235–350: the work of the v1.0 audit (epic #85). Recovery (file, 12 words, password reset, database copies), cut operations settled by one button, encrypted for an app's whole life, honest backups, a password by default, a clearer installer and uninstall, privacy page, accessible console, API tokens, a described API, CLI groups and exit codes, `packages init` / `try` and the `harbor-app` package, AGPL-3.0-or-later. Inside: one file per operation, plan kind, route and command group; root steps on a fake process boundary; gates in two checkouts at once. A live run on a new server found bugs, some of them also in 0.57, all fixed (VERIFICATION 0.58.0). |
| 0.57.0 (2026-12-24) | decision 226: your own app from GitHub. App Store → *Your own app* → *GitHub*: sign in (several accounts), pick a repository in a combobox that lists only Harbor apps unless asked, pick a branch, Harbor checks its `harbor/` folder, *Redeploy on commit*, *Next* opens the install page. Sign-in goes through the relay at getharbor.app (Cloudflare Worker, `relay/`), a device code is the fallback. `harbor github …`, `harbor sources add --github <login>`. Pasted tokens stay for other git hosts. |
| 0.55.1 (2026-12-23) | decision 230: backup times are the operator's own time. `BackupPolicyDto.timeZone` (IANA); the engine finds windows in that zone (pure, `Intl`, DST keeps the wall clock); the console shows and saves in the browser's zone; an app's own time moves with a zone change; `AppBackupsDto.timeZone`. Found on Carlos's box: *at 02:00* (machine, UTC) next to *first backup 08:00 PM* (browser). Decision 231: `pnpm gate` runs the local gate in parallel groups (~4.5 min, was ~15); integration shards take app ports from their own band (`HARBOR_IT_PORT_BAND`). |
| 0.55.0 (2026-12-23) | Settings → Backups redesigned (decision 228): one status line (check, or the run's total bar by size), places under it, a switch, a bar and *Back up now* per app, *Back up every app*, the schedule in words (how often with the time on one row, how far back as presets with a sentence, the pause limit under Advanced). Console only, no API change. The design-mode mock runs pretend backups. |
| 0.54.2 (2026-12-23) | IDrive app 0.1.2 (image only, decision 227): after the app update to 0.1.1 the box still answered 503 on Carlos's box. The update recreated the container, so its hostname no longer matched the device IDrive's sign-in had named after the old one. The box now reads the location the client chose from its own `CONFIGURATION_FILE` (`BACKUPLOCATION`, unscrambled the way the client does it), and falls back to the hostname only when that file names none. |
| 0.54.1 (2026-12-23) | IDrive app 0.1.1 (image only, decision 227): on a fresh install the box answered 503 forever. It read its IDrive sign-in from `utf8.cmd_getquota`, a file only IDrive's own backup jobs leave behind. It now takes the account options from any command file the client left, else asks IDrive (`--getServerAddress`, `--list-device`, the device IDrive's setup named after the container, wrapped `5c0b…4b5z` as the client does), saves them in `/data/box/idrive.json`, and its page says *Not ready for Harbor yet* until then. |
