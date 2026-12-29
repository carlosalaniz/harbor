# Harbor

**Your own apps, on your own machine at home.** Harbor turns one Ubuntu or Debian computer into a home server: photos,
files, notes, media, passwords and more. You install, open, update and back up apps in the browser. You do not need to
know Docker.

![Harbor's Home page: two spaces and eight apps](docs/assets/screenshots/home.png)

Harbor is a **beta** for one administrator. Try it on a machine that you can reinstall, and keep a second copy of
everything you care about.

## What you need

- **A 64-bit Intel or AMD computer** (x86-64), or a virtual machine on one. A Raspberry Pi or another ARM machine does
  not work.
- **Ubuntu 24.04 or 26.04 LTS, or Debian 12 or 13.**
- **4 GB of memory and 20 GB of free disk** is our advice. Photos, media and AI apps need more.
- **`sudo` rights** on that machine, and an internet connection.

More: [requirements](docs/OPERATOR_GUIDE.md#1-requirements).

## What it changes on your machine

The installer:

- renames the machine to `harbor`, so that `http://harbor.local` opens it;
- installs Docker if it is missing, and also Tailscale, Caddy and some smaller tools, with their package sources;
- adds a system user, `harbor`, that is as powerful as root because it controls Docker;
- on a home network, opens Harbor and your apps to the devices in that network (*LAN mode*). On a server with a public
  address it leaves that off.

The [full list](docs/OPERATOR_GUIDE.md#what-the-installer-changes-on-this-machine) has the folders, ports and firewall
rules. [Uninstall](docs/OPERATOR_GUIDE.md#9-uninstall) says what is removed and what stays.

## Install

In a terminal on that machine:

```sh
curl -fsSL https://raw.githubusercontent.com/carlosalaniz/harbor/main/install.sh | sudo bash
```

It checks the machine first, takes the newest release and verifies its signature. At the end it prints an address and a
**setup code**. The [options](docs/OPERATOR_GUIDE.md#2a-the-one-line-installer-recommended) keep the machine's name or
turn LAN mode off.

## First steps

1. **Open the printed address**, usually `http://harbor.local`. If it does not open, use the IP address printed next to
   it ([why](docs/OPERATOR_GUIDE.md#7-troubleshooting)).
2. **Create your account** with the setup code.
3. **Write down the 12 recovery words** on paper. Without them, nobody can open your backups on another machine.
4. **Install an app** from the App Store: read the review, press *Install*, then *Open*.
5. **Add a backup place** in Settings → Backups: another disk, cloud storage (S3), another computer (SFTP) or Proton Drive
   ([backups](docs/OPERATOR_GUIDE.md#4g-backups-of-your-apps-encrypted-incremental-to-several-places)).

After a restart of the machine, log in once: encrypted apps start only then
([why](docs/OPERATOR_GUIDE.md#4a2-install-a-whole-app-on-a-drive-encrypted-portable)).

## What Harbor does

![The App Store page](docs/assets/screenshots/store.png)

- **Apps.** The [official catalog](https://github.com/carlosalaniz/harbor-apps) has more than 150. An app's page says if
  its install was tested; that test checks that the app installs and starts, not its features
  ([catalog](docs/OPERATOR_GUIDE.md#10-the-catalog)). You can also add
  [your own app](docs/OPERATOR_GUIDE.md#4d-your-own-apps-and-updates) from a zip or a Git repository.
- **Updates.** You see what changes before you accept. If the new version does not start, Harbor starts the old one
  again ([updates](docs/OPERATOR_GUIDE.md#4d-your-own-apps-and-updates)).
- **Backups.** Every night, encrypted on your machine before they leave it. Your own folders are not included.
- **Reaching your apps.** On your home network, on your own [Tailscale](https://tailscale.com) network, or on the
  internet with your domain. An app is on the internet
  [only when you publish it](docs/OPERATOR_GUIDE.md#6a-publishing-apps-beyond-localhost-exposure).
- **Internet access of each app.** Direct, through your VPN, or
  [none](docs/OPERATOR_GUIDE.md#vpn-and-offline-apps-since-0360).

![The Backups page in Settings](docs/assets/screenshots/backups.png)

The pictures show example data.

## Privacy and security

- **Harbor has no telemetry today.** It checks GitHub for new versions of Harbor and its apps. Tailscale, Docker images
  and the apps themselves make their own connections. [PRIVACY.md](docs/PRIVACY.md) lists every service Harbor calls and
  how to turn each one off.
- **Plain `http://` on your home network is not private.** Turn on *Secure addresses* in Who can open my apps → At home
  ([how](docs/OPERATOR_GUIDE.md#2a-the-one-line-installer-recommended)).
- **Limits:** [what Harbor protects and what it does not](SECURITY.md). Report a security problem there, never in
  a public issue.

## Get help

- **[FAQ](docs/FAQ.md)**, then [troubleshooting](docs/OPERATOR_GUIDE.md#7-troubleshooting) in the
  [operator guide](docs/OPERATOR_GUIDE.md).
- **A question or a problem with Harbor:** [open an issue](https://github.com/carlosalaniz/harbor/issues/new/choose).
- **A problem with one app:** [the apps repository](https://github.com/carlosalaniz/harbor-apps/issues).
- **What is new:** [CHANGELOG.md](CHANGELOG.md).
- **What stays the same from 1.0:** [STABILITY.md](docs/STABILITY.md).

## Work on it

[CONTRIBUTING.md](CONTRIBUTING.md) takes you from a clone to a running Harbor, without Docker.
[DEVELOPER_PACKAGES.md](docs/DEVELOPER_PACKAGES.md) is for making an app, and
[AUTOMATION.md](docs/AUTOMATION.md) for using Harbor from a script or an AI agent.
[docs/](docs/README.md) lists everything else, and [FUTURE.md](docs/FUTURE.md) what Harbor leaves out on purpose.

## Licence

Harbor is under the GNU Affero General Public License, version 3 or later ([LICENSE](LICENSE)). In plain words:

- You may use, change and share Harbor for free, also in a business.
- If you give a changed Harbor to others, or let them use it over a network, you must offer them its source under the
  same licence.
- The apps in the App Store have their own licences.

This is a summary. The text in `LICENSE` is what counts.
