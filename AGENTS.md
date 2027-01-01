# AGENTS.md — rules of engagement for working on Harbor

Read this before writing code, packages, or docs. It tells you **what** Harbor is,
**where** things live, **why** the rules exist, and **how** to ship without breaking CI.
New here? Start with [CONTRIBUTING.md](CONTRIBUTING.md): setup, the dev loops, which tests to run.
**[Maintainer]** marks what a contributor does not do: explain it in the pull request instead.

## 1. What Harbor is

A self-hosted application manager ("a private cloud for humans", Umbrel/HexOS-like but simpler):
one Ubuntu 24.04 x86-64 machine, one administrator, apps installed from a catalog of **data-only
packages** (manifest + Compose subset pinned by image digest), a React console (launcher home screen,
App Store, Who can open my apps, Notifications, Settings), and a `harbor` CLI against the same local API.
The official apps live in their own repo, **carlosalaniz/harbor-apps** (decision 158): its CI publishes
a catalog bundle as a GitHub release; the daemon downloads it over HTTPS, checks its signature (`catalog.json.sig`,
Harbor's release key, decision 168) and its integrity, and swaps it in at runtime, and every Harbor release tarball
ships the latest one as an offline seed.

- Trust model: the `harbor` service user is in the `docker` group and is therefore
  **root-equivalent**. The API is not a sandbox against root/Docker admins. Loopback by default;
  LAN mode (a first install turns it on by itself on a clear home network, decision 236), tailnet (Tailscale) and
  public HTTPS (Caddy + Let's Encrypt) open more.
- Product truth: `docs/spec/TDD.md` (original spec) + `docs/DECISIONS.md` (every scope lift since, numbered —
  next number is **370**). `docs/spec/plan.md` is the historical build order; `docs/dev/PROGRESS.md` is the changelog.
- Conventions and gotchas: `docs/AI_CONTEXT.md`.

## 2. Where things live

```
src/            daemon (TypeScript strict ESM, Node 24.24, pnpm 10.16)
  contracts/    JSON Schemas + DTO types — the API's source of truth
  packages/     restricted YAML parser, manifest/compose validators, catalog loader, zip import,
                min-harbor.ts (an app's declared `release.minHarbor` gate, decision 161)
  planner/      identity, port allocation, Compose rendering, gpu facts → Docker keys, app settings (PURE functions, no I/O)
  state/        SQLite (better-sqlite3, SCHEMA_VERSION 14, migrations v1→v14; v9 = `links`, v10 = several public names per endpoint, v11 = `backup_runs`, v12 = recovery words stripped from operation results, v13 = the operation queue: `cancelled`, nullable `plan_id`, `request_json`, `seq`, v14 = `api_tokens`), repositories
  docker/       adapter interface, Dockerode adapter, Compose CLI runner, FAKE adapter, port probe
  lifecycle/operations/  what an operation does (issue #79): install, update, start-stop, remove, configure, addresses,
              app-home, seal-move, restore, backup, swap-repair, and the steps they share (volumes, secrets, render,
              containers, ready). Functions on `OpRun` (lifecycle/op-run.ts); beside them link-networks.ts,
              link-changes.ts, space-networks.ts. runner.ts keeps the queue, the watchdog, the fence and `execute`
  lifecycle/    plans/operations service, serial runner, readiness, observer (drive-guard stop,
              auto-mount on insert, auto-start on return, lock-guard start once a sealed app's
              key is back), DTO mapping; service.ts hands over to package-sources.ts (git sources),
              app-keys.ts (keys of encrypted apps, unlock and lock), recovery-key.ts (the 12 words and their checks)
              and plans/ (issue #79): one file per plan kind (`installPlan`, `updatePlan`, …; basic.ts = start, stop,
              restart, remove, purge, reinstall), and what several kinds need (ports, links, location, storage,
              login, address); `createPlan` only checks and dispatches
  auth/ api/    scrypt + bearer sessions (+TOTP) + API tokens (`tokens.ts`, decision 327), Fastify routes with Host/Origin/JSON guards
                (api/routes/<resource>.ts = the routes; api/guards.ts = who may call them; api/server.ts puts them together)
  exposure/     Tailscale + Caddy providers, URL rendering
  appearance/   wallpapers + rotation fetcher        system/  metrics, storage (lsblk devices,
              mounts, folders), device-mount service, power, terminal, logs, LAN, self-update
  storage/      bring-your-own-folder validation + `.harbor-bind.json` drive identity; app-home.ts
              (portable homes: plaintext manifest + dual-key envelope + machine wrapping),
              fscrypt.ts (PURE builders/parsers) + crypto-provider.ts (root oneshot handoff:
              request.json + key FIFO + blocking `systemctl start harbor-app-crypto@<id>:<action>`;
              kernel mkdir probe = read model; fake provider for tests)
  bootstrap/    root-only installer/upgrader (units + polkit; harbor.service grants
              ReadWritePaths `/var/lib/harbor /srv/harbor /mnt /media` so markers backfill);
              app-crypto-apply.ts = root half of sealing (tune2fs/fscrypt readiness, seal,
              unlock, lock, status, migrate-in-place) — the daemon NEVER runs fscrypt itself
  backups/      app backups (decisions 149–154): restic.ts + step.ts + schedule.ts + targets.ts are PURE;
              engine.ts = root handoff (`harbor-backup@<requestId>`, bootstrap/backup-apply.ts runs restic)
              + FAKE engine; service.ts = places, policy, sequential worker, restore points
  egress/       VPN and offline apps (decisions 184–185): wireguard.ts + rules.ts are PURE (wg-quick parser, nft
              ruleset, ip rules, effective mode); provider.ts = root handoff (`harbor-egress@<action>`,
              bootstrap/egress-apply.ts loads nft/routes/WireGuard) + FAKE provider; service.ts = desired state from
              every app, the VPN page, the `vpn-down` notification
  guard/        Access Guard (decision 207): rules.ts + mmdb.ts + online.ts are PURE (addresses, nft ruleset, counters,
              MaxMind DB reader, lookup answers); provider.ts = root handoff (`harbor-guard@<action>`,
              bootstrap/guard-apply.ts loads nft) + FAKE provider; geo.ts = DB-IP Lite; service.ts = list, counters, tags
  github/       GitHub accounts (decision 226): client.ts = GitHub's API + FAKE; accounts.ts = sign-in, repositories, check;
              seal.ts + relay-handler.ts are PURE (the getharbor.app Worker in relay/ runs relay-handler.ts)
  try/          `harbor packages try` on an author's own Docker: plan.ts is PURE (what it refuses, renderCompose with its own
                labels); run.ts = the steps; docker.ts = the `docker` program; cleanup.ts + alive.ts = remove it all, crashed tries too
  cli/          commander CLI (mirrors every console action): main.ts builds the program, commands/<group>.ts = one file
                per command group, flow.ts = plan → approve → operation, args.ts + text.ts = shared options and wording
  notify/       notifications engine + channels (ntfy/webhook/email; resolved rows delete fully)
web/src/        React 19 + Vite, plain CSS tokens, strict CSP; App.tsx, app/pages/*, app/icons.tsx,
                app/install/ (an app in the store: AppPage.tsx, InstallPage.tsx + pages.tsx = its rows and what is behind them,
                InstallWizard.tsx = its state, InstallResult.tsx = how it goes), app/pages/settings/ (one file per page of Settings),
                styles/ (CSS per area; styles.css keeps what all share),
                mock/ fixtures for `pnpm dev:ui`
                (the app catalog is NOT here: carlosalaniz/harbor-apps, checked out beside this repo as
                ../harbor-apps; apps/<id>/ = manifest.yaml + compose.yaml + README.md + release.json (+ icon))
images/network-drive/ the Network Drive app's image (decision 369; Samba + a zero-dependency Node page; `node --test` and
                `test-live.sh` = a real Samba in a throwaway container); its package lives in harbor-apps apps/network-drive
images/ip-lookup/ the IP Lookup app's image (decision 209; zero-dependency Node server + node --test), published to GHCR
                by .github/workflows/ip-lookup-image.yml; its package lives in harbor-apps apps/ip-lookup
targets/<id>/   one backup place package = manifest.yaml (kind BackupTarget: a form + a transport) + README.md
tests/          unit/ integration/ (fake adapter) e2e/ (Playwright) vm/ (live suite, opt-in);
                fixtures/catalog/ = FROZEN copies of 9 apps for tests, e2e and `pnpm dev` (not the store);
                fixtures/state/<tag>/ = FROZEN state dirs written by old releases (upgrade-jump test, decision 172)
scripts/        catalog-pin/hash/verify/bundle (take --catalog <dir> or HARBOR_CATALOG_DIR, default
                ../harbor-apps/apps), catalog-upstream.ts + upstream-tags.ts (the harbor-apps update bot: newer
                upstream tags, apply them; decision 175), catalog-smoke.ts (one app on a real Docker engine:
                install old → update → fresh install), catalog-fetch.mjs (downloads the latest catalog over HTTPS, checks its signature +
                the zip against its catalog.json), openapi.ts, package.mjs (ships that catalog as the seed),
                author-package.mjs (`pnpm package:author`: the npm package `harbor-app`, bundled from src/cli/author-commands.ts;
                publishing it is by hand), vm/ controllers
docs/           OPERATOR_GUIDE.md (user manual), DEVELOPER_PACKAGES.md (package authoring),
                VERIFICATION.md (evidence log), FUTURE.md (deliberately not built), TODO.md (wanted, not built yet),
                design/ (UI, CATALOG, EXPOSURE, ROUND9, APP_HOMES, BACKUPS, VPN), openapi.json + schemas/ (GENERATED — never hand-edit)
```

Key separations (do not blur them):

- `src/planner/*` and `src/packages/*` are **pure**: no Docker, no DB, no network. I/O lives in
  `src/docker/*`, `src/lifecycle/runner.ts` and the steps it runs (`src/lifecycle/operations/*`), providers, and `src/state/*`. Enforced by `pnpm lint`
  (`eslint.config.js`, direct imports only; type-only imports are allowed): these folders may not import
  `node:fs`, `child_process`, `net`, `http(s)`, `http2`, `dgram`, `dns`, `tls`, `worker_threads`, `better-sqlite3`,
  `dockerode` or a value from `src/docker|state|lifecycle|system|bootstrap`, nor call `fetch`. Five
  `src/packages/` files do I/O on purpose and are listed as exceptions: `store.ts` (writes packages),
  `git.ts` (clones), `registry.ts` (asks registries), `catalog.ts` and `validate-folder.ts` (read folders).
  A new exception is a decision, not a lint suppression.
- Routes never touch Docker: `src/api/**` may not import a value from `src/docker/**` (lint-enforced);
  they go through plan → operation.
- Programs are started through a function the unit tests replace (`exec`/`RootExec`, a `spawnFn`): a new import of
  `node:child_process` in `src/` is a lint error; the files that have one are listed in `eslint.config.js` (#16).
- A `switch` over a union lists every member and ends with `default: assertNever(x, '…')`
  (`src/assert-never.ts`, imported by `web/` too); `switch-exhaustiveness-check` (typed lint) does not
  count a catch-all `default` as handling the union.
- The console is a **client** of the API, never a second engine. Every console action goes through
  plan → review → approve → operation → tray. The CLI mirrors the same endpoints.
- Packages are **data**: no per-app code paths in the engine. If a feature needs an engine branch
  for one app, the package model is wrong — fix the model.

## 3. Why the rules exist (read before cutting corners)

1. **Fake adapter proves contracts, never real behavior.** Unit/integration/e2e run against an
   in-memory Docker with real loopback HTTP listeners. Real evidence comes only from
   `HARBOR_LIVE_DOCKER_SOCKET=… pnpm test:integration` (opt-in) and `pnpm test:vm` on a disposable
   droplet. Never claim a live result you did not run.
2. **CI is the release gate.** Push to `main` runs `ci` (jobs `verify`, `integration` in 4 shards, `e2e` in 2 halves,
   `audit` (no High advisory in what ships), `official-catalog`); once all pass, `release` packages and publishes the GitHub Release automatically
   (decision 229; a push that did not bump the version releases nothing). A red `main` blocks releases. Keep it green.
3. **Secrets never touch the repo.** Tokens/keys live in git-ignored `.env.vm.local` (0600).
   Test fixtures must look scanner-safe (`*-FIXTURE-*`, `tskey-fixture-*`) — a past incident
   required rewriting the entire history with `git filter-repo` (decision 75).
4. **Ownership is sacred.** Harbor only mutates Docker resources carrying its labels, only deletes
   volumes after an ownership check, never touches operator folders (`bind` resources), never
   chowns. When in doubt: refuse with a clear error code + next action, never guess.
   Encryption is never best-effort: an app home that cannot be kernel-sealed fails its install
   (decision 103); never log "skipped" and continue with plaintext the UI calls encrypted.
5. **Every mutation is a plan → operation** through the serial queue with idempotency keys,
   15-minute plan expiry, persisted phases, and no replay after interruption (`needs_action`).
   No direct Docker writes from routes.
6. **The package format only grows** (decisions 159, 161). Published apps are read by Harbors of every
   age, so never remove, rename or narrow a field or value an official package may use; add new fields
   and values as optional. A breaking change needs a migration in the engine (Harbor adapts old
   packages, like Umbrel). An app that uses something new declares `release.minHarbor` in its manifest
   (the first Harbor release that accepts it); the harbor-apps CI proves the claim against that real
   release and the latest one, which is only sound because the format only grows. CI job
   `official-catalog` loads the latest published catalog with your commit.

## 4. HOW to work here

### 4.1 Every change (features, fixes, UI, packages)

1. **Check the map first**: `docs/AI_CONTEXT.md` §7 (conventions) + §8 (gotchas — do not
   rediscover them), the relevant `docs/design/*.md`, and `docs/DECISIONS.md` for prior art.
2. **Tests first, then the smallest implementation**:
   - New engine behavior → `tests/unit/` (pure) + `tests/integration/` (daemon in-process, fake
     adapter). Integration files run **serially** (`fileParallelism: false`) — never rely on
     parallel ports/state.
   - New route → its answer type in `src/contracts/api.ts` and one line in `src/contracts/api-routes.ts` (name,
     tag, summary, status, `route<AnswerDto>()`), then `pnpm openapi`: it generates the answer schemas from the
     types (`src/contracts/api-schemas.generated.ts`) and `docs/openapi.json`. Never write a `response:` schema.
   - What an API token may do with the new route → its line in `ROUTE_ACCESS` (same file); typecheck asks for it.
   - Any change to a DTO, an answer or an operation result → `pnpm openapi`. The integration harness checks every
     answer against these schemas and refuses a field its type does not name.
   - New console flow → extend `tests/e2e/ui.spec.ts` (Home, Store, installs, drives, settings, backups),
     `ui-manage.spec.ts` (permissions, options, queue, Tailscale, VPN, passwords, spaces, limits, your repositories)
     or `setup.spec.ts` (first run). Each half has its own daemons; a new spec file needs a line in `tests/e2e/halves.ts`
     and takes `test` from `./fixtures.js`, never from Playwright (it removes `page.route` handlers when a test ends).
     Playwright selectors: prefer `{ exact: true }` on labels/buttons — the eye-toggle
     `aria-label="Show password"` and "Log out of other sessions" both caused strict-mode
     violations before. Buttons must stay **visible and clickable** (a clipped 1px submit broke
     CI); Enter-to-submit still works with a real button.
   - Schema change → bump `SCHEMA_VERSION`, add `migrateVNtoVN+1` in `src/state/db.ts`, extend
     `tests/unit/migration.test.ts`; after that release ships, add `node scripts/make-state-fixture.mjs v<that
     release>` + the tag in `tests/integration/upgrade-jump.test.ts` (never edit an existing fixture). Prefer the `settings` table (JSON docs, no migration) for
     new preferences.
   - New DTO field → `src/contracts/api.ts` → `src/lifecycle/dto.ts` → consumers (web imports
     the same contract types — never duplicate shapes).
3. **Fast iteration**: `pnpm dev:ui` renders the console from `web/src/mock/` fixtures (no daemon);
   append `?screen=login` to preview the login hero. `pnpm dev` runs the daemon with fakes;
   `pnpm dev:web` is the proxying Vite server.
4. **Gate before commit** (ALL must pass — this is exactly what CI runs):
   ```sh
   pnpm gate    # 5 to 9 min: the CI commands in parallel groups, like CI's jobs (decision 231)
   ```
   It runs, side by side: lint, typecheck, unit (2,034 + 2 skipped), `catalog:verify` + `catalog:hash --check` on
   `tests/fixtures/catalog`, `openapi -- --check`; integration (798 + 4 live-Docker skipped) in 4 shards, files
   serial inside each; `build`, then e2e (124 Playwright) in 2 halves, each on its own daemons (`tests/e2e/halves.ts`,
   ports 18500 to 18959). Each group
   logs to a temp file; a failed one prints its tail. `--shards 2` on a smaller machine; `--slot 1` or `2` moves every
   port, so gates in other checkouts can run together (decision 235). A single step still
   runs alone (`pnpm test:integration tests/integration/x.test.ts`);
   run the whole file, because some tests need the ones before them.
   Never `pnpm package | head` (SIGPIPE leaves a stale archive — always `| tail`).
5. **Docs are part of done.** Update together with the code:
   - **[Maintainer]** Non-obvious choice → new row in `docs/DECISIONS.md` (next number **370**).
   - User-visible behavior → `docs/OPERATOR_GUIDE.md` (and `README.md` catalog/layout/scope if
     it changed).
   - Package format change → a sentence per new field in `scripts/package-schemas.ts`, then `pnpm openapi` (writes
     `docs/schemas/`); `docs/DEVELOPER_PACKAGES.md` (its §1 template = `src/packages/scaffold.ts`) and the relevant
     `docs/design/*.md`.
   - **[Maintainer]** New version behavior → `docs/VERIFICATION.md` section + `docs/dev/PROGRESS.md` phase row + counts.
     Live-run folders (`docs/evidence/vm-<ts>/`) are git-ignored by default (most are iteration
     scratch): commit ONLY the run VERIFICATION cites, with `git add -f docs/evidence/vm-<ts>`
     and a README.md inside saying what it proves.
   - What a script does (tokens, plans, operations, errors, `--json`) → `docs/AUTOMATION.md`; its shell blocks run as printed in
     `tests/integration/automation-doc.test.ts`. A new page for users → `llms.txt` too.
   - New routes → `docs/openapi.json` via `pnpm openapi` (never hand-edit).
   - `tests/unit/stability.test.ts` fails → the change breaks a promise of `docs/STABILITY.md` (API for tokens, commands, exit
     codes, error codes, files): keep the old form too. **[Maintainer]** Before a release, `UPDATE_STABLE=1` on that test takes in what is new.
   - A new address Harbor calls → `docs/PRIVACY.md` (a unit test compares it with the code).
6. **Contributors**: a branch and a pull request, with the reasons in its text. Leave the version and the logs alone.
   **[Maintainer] Commit + ship**: commit on `main`, push — CI publishes the release, signed with the `HARBOR_SIGNING_KEY`
   Actions secret (decision 168, `docs/design/SIGNING.md`; the release job fails without it). Bump `package.json`
   `version` when the change deserves a release (CI tags `v<version>` from it) and run `pnpm openapi` (the document
   carries the version). Never run
   `gh release create` manually; never push with a red local suite.

### 4.2 Writing apps for Harbor (package authoring)

The full template and rules live in `docs/DEVELOPER_PACKAGES.md` — follow it, not this summary.
The non-negotiable subset:

- **Layout**: `manifest.yaml` + `compose.yaml` (+ optional `README.md`, `icon.svg` ≤ 256 KiB,
  screenshots ≤ 1 MiB) as a zip (`harbor packages add`) or a git repo with a `harbor/` folder
  (`harbor sources add`).
- **Compose subset ONLY**: `image`, `command` (argument array, decision 123), `environment`
  (literals), `depends_on`, `healthcheck`, `volumes: type: volume`, `cpu_shares` (≤ 1024, only lower) / `cpus` /
  `mem_limit` (decision 205, `minHarbor: "0.47.0"`). NO `ports` (Harbor publishes
  endpoints itself), NO `entrypoint`, `privileged`, `cap_add`, `devices`, host networking, bind mounts. (`build:` allowed for
  git sources only.) A VPN server declares manifest `ports:` (fixed UDP) and `permissions:` (net-admin, tun,
  ip-forwarding) instead; Harbor renders them and the operator accepts them (decision 163).
- **Official apps live in carlosalaniz/harbor-apps** (`apps/<id>/`), not here. Edit them there, run
  this repo's scripts against that checkout, and open a PR there; its CI verifies, bundles and
  publishes (decision 158). `tests/fixtures/catalog/` is frozen test data — do not "update" it to match.
- **Icon**: every official app ships one (`presentation.icon`, a square .svg/.png ≤ 256 KiB that reads on light and dark;
  harbor-apps CI refuses an app without it). Take it from the project itself or dashboard-icons, never Umbrel's gallery.
- **Identity**: `metadata.id` lowercase/dashes, must not collide with bundled ids;
  `release.revision` must rise on every upload (that is what triggers Updates).
- **Secrets the operator types** (`source: operator` + `prompt`) and **links to another app**
  (`links:`) are data like everything else (decisions 125–126): values never enter plans, DTOs or
  logs; link networks join only the bound services and the provider's endpoint service.
- **Settings the operator can change** (`settings:`, decision 180, `minHarbor: "0.34.0"`) are visible values, not
  secrets: typed, with a default, bound to environment variables the compose file does not set itself. Only
  overrides are stored (`instances/<id>/settings.json`); never put a password in a setting.
- **Endpoints + health**: every service declared, every named volume claimed by exactly one
  `storage[]` entry, a health path that answers **before** any account exists, first run
  finishable in the browser (no CLI-only admin creation).
- **After editing an official package** (in harbor-apps; the scripts find `../harbor-apps/apps` on their
  own, or take `--catalog <dir>` / `HARBOR_CATALOG_DIR`): raise the revision in the manifest AND in
  `apps/index.json` → `node scripts/catalog-pin.mjs <id>` for new image pins → `pnpm catalog:hash <id>`
  (refresh `release.json` hashes) → `pnpm catalog:verify` (validates as the daemon does). An app that
  needs a Harbor newer than 0.28.0 declares `release.minHarbor: "x.y.z"` in its manifest (decision 161;
  at least 0.28.2, a published Harbor release); `pnpm catalog:bundle` copies it into the index entry, and
  `pnpm catalog:plan` groups apps by it for the harbor-apps CI. Qualification (`passed`) only comes from
  `scripts/vm/qualify-catalog.mjs --catalog <dir>` on a droplet, or from `pnpm catalog:smoke --record` (Harbor's
  engine on a real Docker host; the harbor-apps update bot runs it on GitHub's x86-64 runners, decision 175) —
  never stamp it by hand.
- **Upstream updates are automatic** (decision 175): harbor-apps `updates.yml` runs `catalog:upstream` +
  `catalog:smoke` daily; patch/minor moves land on main, majors (0.x minor included) open a PR, failures an
  issue. Steer it with harbor-apps `updates.json` (`hold` services, `skip` apps, `match` tags), not by editing
  the workflow. It uses the LATEST Harbor release's scripts, so a change to `catalog-upstream`/`catalog-smoke`
  reaches it only after a Harbor release.
- **Forbidden**: secrets in the package, interpolation/`$` tricks, symlinks/`..` paths,
  remote images in presentation, rendering package text as HTML (served sandboxed).
- **Changing the format itself** (a schema in `src/contracts/manifest.schema.ts`, `compose.schema.ts` or
  `release.schema.ts`): it only grows (§3.6): new fields and enum values are optional additions, limits
  and patterns only widen. Say in the release notes which version first accepts the change, so app
  authors know what to put in `release.minHarbor`. index.json entry fields need a new index
  schemaVersion instead. Unknown keys stay refused (they are a security boundary for the Compose subset).

### 4.3 UI/UX rules (the craft pass is the bar)

- One geometric Harbor mark (`web/src/app/icons.tsx` `Mark`) — no emoji as icons, no gradients
  or glows on glyphs/monograms. Palette entries use the neutral dot. Flat wallpaper tints.
- Umbrel is the reference: lowercase hero greetings, one quiet line, one primary action, quiet
  surfaces, 8pt spacing. No AI-looking glow, no placeholder copy, no dead buttons.
- Every action has an accessible name; dialogs are `<dialog>`; focus visible; color never the
  only signal. Phone width must work (bottom tabs, two-column tiles, full-screen dialogs).
- Auth: bearer token in memory; `localStorage` holds ONLY the 30-day remember token (when the
  user ticks the box), the device mark of the last login (opens nothing; keeps others' failed logins from locking
  this browser out), theme/wallpaper prefs, and UI state. No secrets in DTOs, logs, or URLs.
- Logout lives in Settings → Account (with the session list + log-out-others). Do not add
  logout buttons elsewhere.

### 4.4 Safety boundaries (stop and ask)

- Host bootstrap, Docker mutation, OS packages, reboots: **only** on the designated disposable
  VM (`pnpm test:vm`, `scripts/vm/`), never on the dev machine, never on an unrelated Docker
  socket. `pnpm test:vm` refuses without an explicit target — keep it that way.
- Confirm before outward-facing/irreversible acts: repo visibility, destroying droplets,
  DNS changes, publishing releases by hand.
- Never commit: real tokens/keys/passwords, VM IPs, LAN addresses or SSH users of physical
  boxes, setup codes, `.env.vm.local`, `release/stage/`, `test-results/`, `playwright-report/`.
- macOS dev loop: no `timeout` (use `curl --max-time`), Node `fetch()` drops custom `Host`
  headers (use `node:http` in tests), plain-http LAN origins lack secure-context APIs
  (`crypto.randomUUID`, `clipboard` need fallbacks).

## 5. Definition of done (checklist)

- [ ] Tests added first; `lint`, `typecheck`, unit, integration, `build` + e2e,
      `catalog:verify`, `openapi --check` all green locally (= CI green)
- [ ] No new engine branch per app; no direct Docker writes outside the runner; no secrets
      in DTOs/logs/storage; observer never touches Docker (drive-guard stops go through
      plan → operation with actor `drive-guard`)
- [ ] Drive-guard semantics kept: guard stops leave `desired` running (operator stops flip it);
      `adopt-drive` refuses only while containers run (`runtime`), not on `desired`;
      `needsDrive` stays a read-time model (no migration); resolved notifications delete fully
- [ ] The reason is written down: in the pull request (contributors), as a `docs/DECISIONS.md` row (maintainer)
- [ ] Operator/dev docs updated, READMEs updated
      (package README for catalog changes), `docs/openapi.json` regenerated (if routes changed)
- [ ] **[Maintainer]** Committed on `main` + pushed (CI releases); version bumped if release-worthy
