# Contributing to Harbor

You need no server and no Docker: Harbor runs on your computer with a pretend Docker.
Open a pull request against `main`; you do not need to raise the version or write a changelog.

- **A bug:** use the [bug form](https://github.com/carlosalaniz/harbor/issues/new/choose).
- **A security problem:** never in public. See [SECURITY.md](SECURITY.md).
- **An app for the App Store:** that is another repository, [harbor-apps](https://github.com/carlosalaniz/harbor-apps).
- **A larger change:** open an issue first, so nobody works for nothing. [docs/FUTURE.md](docs/FUTURE.md) lists what Harbor leaves out on purpose.

## Set up (once)

You need macOS or Linux, Git, Node 24.12 or newer in the 24 line (`.nvmrc` names the one CI uses) and pnpm 10.16.
On Windows, use WSL; nobody has tested that yet.

```sh
git clone https://github.com/carlosalaniz/harbor.git
cd harbor
nvm install                              # or get Node 24 another way
npm install --global pnpm@10.16.1
pnpm install
pnpm build:web                           # the console; without it http://localhost:18000 answers 404
```

`pnpm install` warns about *ignored build scripts*. That is expected: nothing is missing.

## Run it

```sh
pnpm dev
```

Open `http://localhost:18000`. The user name is `admin`; the password is printed once, on the first start. To choose your own,
start with `HARBOR_DEV_PASSWORD=a-good-password-123 pnpm dev`.

It restarts by itself when you save a file it uses in `src/`, and you stay logged in. A restart can cut off an install
or backup that is running.

Installing an app works, but it is pretend: no container starts and the app's own page is a placeholder. Installed apps
keep running across restarts. Pretend backup places do not keep what was stored in them. Everything is stored in
`.harbor-dev`. Forgot the password, or want an empty Harbor? Stop Harbor, delete `.harbor-dev` and start again.

| You change | Run |
|---|---|
| The daemon (`src/`) | `pnpm dev`; it restarts after each change |
| The console (`web/src/`) with a real daemon | `pnpm dev` and, in a second terminal, `pnpm dev:web`; open `http://localhost:5173` |
| Only how the console looks | `pnpm dev:ui`; open `http://localhost:5173`. Example data, no daemon |
| The first-run wizard | `HARBOR_DEV_ROOT=.harbor-dev/setup HARBOR_DEV_SETUP=1 pnpm dev`; the setup code is `123456` |

## Test it

Write a test that fails first, then the smallest change that makes it pass.

| You change | Run |
|---|---|
| Anything | `pnpm lint`, `pnpm typecheck` and `pnpm test` (the unit tests) |
| The daemon, the API or the CLI | `pnpm test:integration tests/integration/<file>.test.ts`. Run the whole file: some tests need the ones before them. `automation-doc.test.ts` also needs `curl` and `jq` |
| An API route or its types | also `pnpm openapi`, which writes `docs/openapi.json` |
| The console | `pnpm build`, then `pnpm test:e2e -g "<name of the test>"`. Once before that: `pnpm exec playwright install chromium`. Some tests need the ones before them: `HARBOR_E2E_HALF=1` (or `2`) `pnpm test:e2e` runs one half of the suite (`tests/e2e/halves.ts` lists what is in each) |
| Before the pull request, if your computer is fast enough | `pnpm gate` runs what CI runs, about 5 minutes on a fast laptop. `pnpm gate --shards 2` is lighter |

The tests use a pretend Docker too. They show that Harbor asks for the right things, not that a real machine does them.
Say in the pull request if you also tried a real one. Never point Harbor at a Docker you care about.

## The pull request

- **One subject** per pull request, with a test.
- **Explain it there:** what changes for the user, and why you chose this way. The maintainer writes the decision log,
  the verification log and the progress log, and picks the version. Please leave those files alone.
- **Keep the manuals true:** if your change makes a line in `docs/OPERATOR_GUIDE.md` or `docs/DEVELOPER_PACKAGES.md`
  false, change that line. A new address that Harbor calls goes into `docs/PRIVACY.md`.
- **No secrets, private addresses or machine names**, also not in tests. Invented keys look like `tskey-fixture-…`.
- **The licence:** Harbor is under the [AGPL-3.0-or-later](LICENSE). By opening a pull request you say that you wrote the
  change or may pass it on, and that it goes in under that same licence. You keep the copyright on what you wrote.
- **AI tools are welcome.** Read what they wrote before you send it: you answer for it.

[AGENTS.md](AGENTS.md) has the rules of the code (section 3 says why they exist), and
[docs/AI_CONTEXT.md](docs/AI_CONTEXT.md) lists traps others already fell into.

## Settings for development

Environment variables; none is needed. The first group is read by `pnpm dev`.

| Setting | Default | What it does |
|---|---|---|
| `HARBOR_DEV_PASSWORD` | random, printed | Password of `admin`, used when it is created |
| `HARBOR_DEV_ROOT` | `.harbor-dev` | Where this Harbor keeps its data |
| `HARBOR_DEV_PORT` | `18000` | Port of the console and the API |
| `HARBOR_DEV_PORT_FROM`, `HARBOR_DEV_PORT_TO` | `18080`, `18999` | Ports for apps |
| `HARBOR_DEV_SETUP=1` | off | No administrator: start with the first-run wizard |
| `HARBOR_DEV_SETUP_CODE` | `123456` | The wizard's code |
| `HARBOR_DEV_LOG_LEVEL` | `info` | `debug`, `info`, `warn` or `error` |
| `HARBOR_DEV_CATALOG` | `tests/fixtures/catalog` | Folder with the apps; `../harbor-apps/apps` shows the real ones |
| `HARBOR_DEV_CATALOG_URL` | none | Turns on the check for new apps |
| `HARBOR_DEV_GPU` | none | Pretend graphics card: `nvidia`, `dri`, or one of the problems in `devGpu` (`src/system/gpu.ts`) |
| `HARBOR_DEV_BINDER`, `HARBOR_DEV_KVM` | available | Pretend kernel features: `missing` (binder also `loaded`) |
| `HARBOR_DEV_SHELL` | your shell | The shell behind Settings → Terminal. It is a real shell on your computer |
| `HARBOR_DEVICES_JSON` | none | Pretend drives: the JSON that `lsblk` prints (example in `tests/e2e/playwright.config.ts`) |
| `HARBOR_DEV_FAKE_CONTROL` | none | A file that makes pretend downloads slow (`src/dev.ts`) |
| `HARBOR_DEV_DOCKER_SOCKET` | none | Uses a **real** Docker. Harbor then creates and deletes containers there |
| `HARBOR_DEV_URL` | `http://localhost:18000` | For `pnpm dev:web`: the daemon to talk to |

To run tests in two checkouts at once, give them different ports: `HARBOR_E2E_PORT` (default `18500`, and the
tests use the 459 ports above it), `HARBOR_IT_FIXED_BASE` and `HARBOR_IT_PORT_BAND` (such as `9400-9799`), or `pnpm gate --slot 1`.

Each test run keeps its temporary files in one folder of its own (`hbr-…` in your temporary folder) and deletes it when it
ends. `HARBOR_KEEP_TEST_TMP=1` keeps the folder and prints where it is.
