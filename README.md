# Harbor — your own cloud, on your own machine

**Like the cloud, but you own it.** Harbor turns one Ubuntu machine into a private home for
your apps: photos, files, notes, media, passwords, automations, an AI assistant — installed
with one click, kept running, reachable from anywhere you choose.

```sh
curl -fsSL https://raw.githubusercontent.com/carlosalaniz/harbor/main/install.sh | sudo bash
```

One command. A few minutes. Then open **http://harbor.local**, create your account, and
install your first app. No Docker knowledge, no YAML, no terminal required after setup.
The installer takes the newest release. Do not use releases older than 0.17.0: they said
"installed encrypted" and were not (see [docs/releases/v0.17.0.md](docs/releases/v0.17.0.md)).

![Harbor home screen](docs/assets/screenshots/home.png)

## Why Harbor

- **Easy installs.** Pick an app in the App Store, check the review, press Install, open it. Harbor handles
  ports, volumes, secrets, health checks and updates — and starts the old version again if a new
  one does not start.
- **Your data stays yours.** Everything runs on your machine, under your roof. No accounts
  with a vendor, no subscription meter, no telemetry phoning home.
- **Reach it your way.** Private by default on your machine; opt in to your home network
  (`http://harbor.local`), your private Tailscale tailnet (HTTPS, anywhere), or the public
  internet (automatic Let's Encrypt certificates) — per app, your call.
- **Honest by design.** Every change is previewed as a plan before it runs. Every app shows
  plain-words status with the technical detail one tap away. Nothing is hidden, nothing is magic.

![Harbor App Store](docs/assets/screenshots/store.png)

## What's inside

**17 apps, ready to install** — Excalidraw, BentoPDF, n8n, Open WebUI (with local Ollama models),
AnythingLLM, Jellyfin, Immich, Nextcloud (files + office), Vaultwarden, Uptime Kuma, Forgejo,
FreshRSS, Actual Budget, Audiobookshelf, Navidrome, Memos, Mealie. Every image pinned by digest
and qualified on a real machine. The apps live in their own repository,
[harbor-apps](https://github.com/carlosalaniz/harbor-apps): new apps and app updates reach your
box as a new catalog every few hours (over HTTPS from GitHub, like Harbor's own updates), without
waiting for a Harbor release. Each Harbor release
also ships the latest catalog, so a machine offline keeps working with the apps it came with. Apps with big data (photos, media, files) can live in a folder
of yours instead of a Docker volume — on a removable drive if you like (Harbor mounts it,
notices when it leaves, stops the app to protect its data, and starts it again when it returns).

**Backups that cannot be read where they are kept** — turn on backups per app and Harbor copies it
every night, encrypted on your machine first and sent only as changes, to as many places as you
pick: another disk, any S3-compatible bucket (Backblaze B2, R2, Wasabi…), an SFTP server, or Proton
Drive. Each app pauses only for its last few seconds of changes, one at a time. Your 12-word Harbor
recovery key opens every backup on a new machine. See the [operator guide](docs/OPERATOR_GUIDE.md) §4g.

**A VPN for your apps, and apps that stay offline** — paste your VPN provider's WireGuard file
and choose, per app, *Direct*, *Through the VPN* or *Offline* (or send every app through the VPN).
An app on the VPN never falls back to direct when the tunnel drops; an offline app opens no
connection at all, yet you reach both exactly as before. See the [operator guide](docs/OPERATOR_GUIDE.md) §4d.

**Only the addresses you allow** — publish an app on the internet and still decide who reaches it:
turn on *Allowed list only* and every connection from an address that is not on your list is dropped
before it opens, while your home network and tailnet always get in. See which addresses were dropped,
tag them, look up where they are (on your machine), or ask IP Lookup through your VPN. See the
[operator guide](docs/OPERATOR_GUIDE.md) "Allowed addresses".

**Spaces** — group apps on Home ("Productivity", "AI tooling"). Isolated by default; tick *Share a
network* and the apps of a space reach each other by name (`http://erpnext:8080`), for example Open WebUI
using an ERP's MCP server. Sharing is insecure on purpose (databases included) and Harbor says so before it
turns it on. See the [operator guide](docs/OPERATOR_GUIDE.md) §4c.

**Plus your own apps** — upload a zip or point Harbor at a git repo; every push can redeploy
automatically. Apps can ask you for a value at install (another service's token, an SMTP password)
and talk privately to another app you pick, over a network only those two join. See
[Build your own app](docs/DEVELOPER_PACKAGES.md).

![Harbor settings](docs/assets/screenshots/settings.png)

**A console that respects you** — a launcher home screen that greets you by name, system health
at a glance, per-app usage, notifications (console, ntfy, webhook, email), rotating wallpapers,
a ⌘K palette, a terminal and logs when you want them, and settings a non-technical person can
actually use (password + two-factor, tailnet, domains, storage picker, appearance).

## Get started

- **Install Harbor:** [Operator guide](docs/OPERATOR_GUIDE.md) — requirements, the one-line
  installer, access (LAN / tailnet / public), lifecycle, troubleshooting, trust boundary.
- **Build an app for Harbor:** [Developer guide](docs/DEVELOPER_PACKAGES.md) — package template,
  the Compose subset, uploads, git sources, updates.
- **Add or fix an official app:** [harbor-apps](https://github.com/carlosalaniz/harbor-apps) —
  the official catalog; open a pull request there.
- **Work on Harbor:** [AGENTS.md](AGENTS.md) — rules of engagement for contributors and agents.
- **All docs:** [docs/](docs/README.md) — the full map.

## Status

Harbor is a **beta preview** (v0.28.0): one administrator, one daemon with Docker
authority. It is not a hardened multi-user service. Encrypted apps are sealed in the kernel
(fscrypt, one key per app): while locked their data is ciphertext for every reader, root and
Docker included. After a reboot they stay locked (and down) until the first console login — see
the [operator guide](docs/OPERATOR_GUIDE.md) §4a2. See [what's deliberately not built](docs/FUTURE.md) and the
[evidence log](docs/VERIFICATION.md) for what was actually verified, where, and how.
