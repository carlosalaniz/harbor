# Harbor documentation

Everything about running Harbor, building for it, and working on it.

| Doc | For | What |
|---|---|---|
| [OPERATOR_GUIDE.md](OPERATOR_GUIDE.md) | **Operators** | Install, access, lifecycle, publishing, settings, troubleshooting, trust boundary |
| [FAQ.md](FAQ.md) | **Operators** | Short answers to common questions |
| [CHANGELOG.md](../CHANGELOG.md) | **Operators** | What changed in each release |
| [STABILITY.md](STABILITY.md) | Everyone | What a person or a script can rely on from 1.0, what can change, and which versions get fixes |
| [PRIVACY.md](PRIVACY.md) | **Operators** | Every service Harbor calls: when, what is sent, how to turn it off |
| [AUTOMATION.md](AUTOMATION.md) | **Scripts + AI agents** | Drive Harbor from a program: tokens, plans, operations, errors, a script that installs an app. [llms.txt](../llms.txt) is the short list of pages for an agent |
| [DEVELOPER_PACKAGES.md](DEVELOPER_PACKAGES.md) | **App authors** | A small app to start from, every option, the Compose subset, uploads, git sources, updates |
| [SECURITY.md](../SECURITY.md) | Everyone | The trust boundary and how to report a security problem |
| [CONTRIBUTING.md](../CONTRIBUTING.md) | **Contributors** | Start here: set up, run, test, open a pull request |
| [AGENTS.md](../AGENTS.md) | **Contributors + AI agents** | Rules of engagement: what/where/why/HOW, gates, safety boundaries, definition of done |
| [AI_CONTEXT.md](AI_CONTEXT.md) | Contributors | Conventions and gotchas: traps others already fell into |
| [DECISIONS.md](DECISIONS.md) | Contributors | Numbered decision log (product truth alongside the spec) |
| [VERIFICATION.md](VERIFICATION.md) | Contributors | Evidence log: what ran, where, with what result |
| [FUTURE.md](FUTURE.md) | Everyone | Deliberately not built (and why) |
| [design/](design/) | Contributors | Design documents, one per topic: UI, catalog, exposure, app homes (encryption), backups, signing, VPN, Access Guard and more |
| [spec/](spec/) | Contributors | Original spec (`TDD.md`) + historical build order (`plan.md`) — frozen |
| [dev/](dev/) | Contributors | Build changelog (`PROGRESS.md`), beta checklist (`BETA_TODO.md`) |
| [schemas/](schemas/) | **App authors** | JSON Schemas of `manifest.yaml`, `compose.yaml` and `release.json`, for editors and tools. Generated: never hand-edit (`pnpm openapi`) |
| [openapi.json](openapi.json) | Developers | Generated API description — never hand-edit (`pnpm openapi`) |
| [evidence/](evidence/) | Contributors | Live-run screenshots, logs, reports (VM IPs redacted) |
| [assets/screenshots/](assets/screenshots/) | Everyone | Console pictures for the README (example data, no real machine) |
