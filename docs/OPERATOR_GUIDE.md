# Harbor operator guide

Harbor installs and runs self-hosted apps on one Linux machine at home. This guide is for the person who runs that
machine. You do not need to know Docker. Short answers are in the [FAQ](FAQ.md); what is new is in the
[changelog](../CHANGELOG.md).

Harbor is a beta for **one administrator**. It controls Docker, and that is as much power as root has on the machine
([section 8](#8-trust-boundary-and-limits-read-this)).

## Contents

**Start**
[What you need](#1-requirements) ·
[Install](#2a-the-one-line-installer-recommended) ·
[What the installer changes](#what-the-installer-changes-on-this-machine) ·
[Install by hand](#2b-manual-install-bootstrap) ·
[Open Harbor](#3-access-browser-and-ssh-forwarding) ·
[Forgot your password](#if-you-forgot-your-password)

**Apps**
[Install, stop, remove](#4-application-lifecycle) ·
[The queue](#the-queue-since-0350) ·
[Failed installs and other failures](#failure-states) ·
[Updates and your own apps](#4d-your-own-apps-and-updates) ·
[The official catalog](#where-the-built-in-apps-come-from-the-official-catalog) ·
[Permissions](#apps-that-ask-for-permissions-vpn-servers) ·
[Password in front of an app](#one-password-in-front-of-an-app-since-0410-one-per-app-since-0420) ·
[Full control and developer mode](#apps-with-full-control-of-this-machine-and-developer-mode-since-0400) ·
[Graphics card](#gpu-graphics-cards) ·
[Values and links between apps](#values-an-app-asks-you-for-and-apps-that-talk-to-each-other) ·
[App settings](#app-settings-since-0340) ·
[CPU and memory](#cpu-and-memory-since-0470) ·
[VPN and offline apps](#vpn-and-offline-apps-since-0360)

**Your data**
[Backups](#4g-backups-of-your-apps-encrypted-incremental-to-several-places) ·
[If the machine dies](#4f-if-this-machine-dies-recovery-file) ·
[If only the database breaks](#if-only-harbors-database-breaks-daily-copies) ·
[Encrypted apps and drives](#4a2-install-a-whole-app-on-a-drive-encrypted-portable) ·
[Your own folders](#4a-your-own-folders-for-app-data-bring-your-own-folder) ·
[Removable drives](#4a1-removable-drives-usb-sticks-external-disks) ·
[What remove keeps](#data-retention) ·
[Delete an app and its data](#full-uninstall)

**Who can reach your apps**
[All ways, compared](#6a-publishing-apps-beyond-localhost-exposure) ·
[Tailscale for every app](#every-app-on-tailscale-since-0330-on-by-default-for-a-new-harbor-since-0420) ·
[Tailscale for some apps](#choosing-apps-for-tailscale-in-bulk-and-at-install-since-0370) ·
[On the internet, step by step](#publishing-on-the-internet-step-by-step) ·
[Who may come in](#who-may-come-in-who-can-reach-your-public-apps-since-0480)

**Harbor itself**
[Settings](#4b-settings-in-the-console-for-people-who-do-not-use-a-terminal) ·
[Notifications](#notifications) ·
[Home and wallpaper](#4c-make-it-yours-arrange-and-customise-the-launcher) ·
[Spaces](#spaces-group-apps-optionally-on-one-shared-network-since-0460) ·
[Update Harbor](#4e-updating-harbor-itself) ·
[The service](#5-service-operations) ·
[Cockpit and Portainer](#6-platform-tools) ·
[The API](#scripts-and-agents-the-api-since-0580) ·
[Uninstall Harbor](#9-uninstall)

**Help**
[Troubleshooting](#7-troubleshooting) ·
[Limits and security](#8-trust-boundary-and-limits-read-this) ·
[Who Harbor talks to](PRIVACY.md) ·
[Ask a question or report a problem](https://github.com/carlosalaniz/harbor/issues/new/choose)

## 1. Requirements

| Item | Requirement |
|---|---|
| Machine | A 64-bit Intel or AMD computer (x86-64), or a virtual machine on one. ARM machines such as a Raspberry Pi do not work. A container (LXC, WSL) is refused. |
| System | Ubuntu 24.04 or 26.04 LTS, or Debian 12 or 13, with systemd. Systems made from them (Linux Mint, Pop!_OS, …) are not tested: the installer refuses them unless you set `HARBOR_FORCE=1` (`bootstrap --force`). |
| Memory | Our advice: 4 GiB or more, and 8 GiB for the heavy apps below. The installer only warns when there is less than 2 GB. |
| Disk | Our advice: 20 GiB free, and 50 GiB or more for Immich or Nextcloud. The installer stops when less than 8 GB is free. |
| Docker | Nothing to do: the one-line installer installs Docker Engine and Compose when they are missing, and does not change a Docker that is there. |
| You | Root rights on the machine (`sudo`), and a browser on a computer or phone in the same network. |

Heavy apps (give the machine headroom before installing these): **Immich** (photo library —
needs several GiB for its database + machine-learning models, and a drive of its own for the
library), **Open WebUI + Ollama** (local AI models are GiB each; CPU-only inference is slow —
this is a patience question, not a failure), **Nextcloud** (files + office; grows with what you
put in it). On a 4 GiB box, run one heavy app at a time.

Qualified pair for this release (see `docs/VERIFICATION.md` for the run that produced it): Docker
Engine and Compose versions installed by `--install-docker` on the date of qualification; Node
24.24.0 bundled since 0.58.0 (the December 2026 Node.js security release; the last fresh-host qualification ran
with 24.12.0).

Harbor is free software under the AGPL-3.0-or-later (`/opt/harbor/LICENSE`). The licences of the software inside it are in
`/opt/harbor/THIRD_PARTY_NOTICES`; each app in the App Store has its own licence.

## 2. Install

### 2a. The one-line installer (recommended)

On a machine (or VM) running Ubuntu 24.04/26.04 or Debian 12/13 x86-64, from a terminal on it (SSH or keyboard):

```sh
curl -fsSL https://raw.githubusercontent.com/carlosalaniz/harbor/main/install.sh | sudo bash
```

It checks the machine, installs Docker if needed, downloads the newest release from GitHub and verifies its
signature (0.32.0 and later: `SHA256SUMS.sig`, Harbor's release key is built into the installer; it stops if
the signature is missing or wrong) and its checksum, names the machine `harbor` (so it answers as **http://harbor.local** on your network through mDNS),
installs Tailscale and Caddy (the HTTPS proxy), and prints a **setup code** as soon as Harbor runs, before those two optional
parts. If one of them fails, Harbor still works: the end of the output says what failed and the command that tries it
again. Then open the printed address in a browser (the name, or the IP address next to it) and follow the four steps: give the machine a name, create your account (a login name,
what Home calls you, a password, the code), write down your 12 recovery words, pick a look. Nothing
is typed on the terminal. A new password needs at least 8 characters, and Harbor refuses the ones everybody tries first
(*password*, *12345678*, your login name); the short list is built in, nothing is sent anywhere.

- **Before it changes anything** the installer checks the machine, and stops with the next step when: another program
  uses port 80 and LAN mode needs it (free it, or `HARBOR_LAN_PORT=8080` gives Harbor another port); Docker was
  installed with snap; Docker is there without its Compose plugin (it names the package); or this is a container such as
  LXC or WSL (use a virtual machine; `HARBOR_FORCE=1` tries anyway, untested).
- **Your own Caddy** is never taken over: when Caddy already has sites, Harbor leaves it alone and skips its HTTPS
  proxy. The same happens when another program uses port 443. The output says how to go on.
- The network stopped during the install? Run the same command again.
- `HARBOR_HOSTNAME=mybox` changes the mDNS name (`http://mybox.local`); `HARBOR_HOSTNAME=` keeps the current one.
  Running the installer again keeps the machine's name, unless you set `HARBOR_HOSTNAME` again.
  If avahi's config pinned an old name (`host-name=` in `/etc/avahi/avahi-daemon.conf`), Harbor
  comments that line out so `<name>.local` follows the machine's hostname. Machine already renamed but
  still answering the old `.local` name? `sudo /opt/harbor/bin/harbor bootstrap --yes --hostname <name>` fixes it.
- `HARBOR_LAN=off` keeps LAN mode off (console and apps then answer only on the machine, over Tailscale, or via SSH
  forwarding). By default the first install turns LAN mode on only when the machine is clearly on a home network behind
  a router. It stays off when the machine has a public address, runs at a known cloud provider, or Harbor is not sure:
  there, "every interface" could be the public internet. The installer then says so and prints the command that turns it
  on: `sudo /opt/harbor/bin/harbor bootstrap --yes --lan --lan-force`. Harbor cannot recognize every provider: on a
  rented server, use `HARBOR_LAN=off`.
- Running the installer again never changes LAN mode. If LAN mode is on and the machine is on the public internet, it
  says so. To turn LAN mode off: change `"enabled"` to `false` under `"lan"` in `/etc/harbor/harbor.json`, run
  `sudo systemctl restart harbor`, then restart each app (an app keeps its open port until you restart it).
- `HARBOR_TOOLS=1` also sets up Cockpit and Portainer. `HARBOR_VERSION=<version>` pins a release (e.g. `HARBOR_VERSION=0.12.5`).
  The installer takes the newest release; pinning is for troubleshooting only. Releases older than 0.17.0 said
  "installed encrypted" and were not — do not install them (`docs/releases/v0.17.0.md`).
  Releases older than 0.32.0 are not signed: the installer refuses them unless you add `HARBOR_ALLOW_UNSIGNED=1`
  next to `HARBOR_VERSION` (it then warns loudly). A local `HARBOR_ARCHIVE` needs its `SHA256SUMS.sig` next to
  it; for an archive you built yourself without a signing key, extract it and run
  `sudo ./harbor-<version>-linux-x64/bin/harbor bootstrap --yes` instead. A signature that is there but does not
  match is always refused.
- Lost the setup code? On the machine: `sudo /opt/harbor/bin/harbor setup-code`.
- The setup page's status route (`GET /v1/setup`) needs no login. Once the administrator exists it only says
  that setup is done and whether HTTPS is on, with its addresses (the login page uses them to move you to
  https). The version, machine name, LAN address and remote-access state are shown only after you log in.

**LAN mode** means the console (port 80) and every app port answer to any device on your local network,
like Umbrel. [Section 3](#3-access-browser-and-ssh-forwarding) lists every way to open Harbor. Protect the console with a strong password and two-factor login (Settings → Account); apps
without their own login are open to the LAN when you turn off the password Harbor puts in front of them. It is chosen at install time (`bootstrap --lan`); apps
installed before it was turned on keep answering on the machine only until they are updated.
If the machine runs **ufw** (Ubuntu's firewall), bootstrap allows what LAN mode needs — the console port,
443, the app ports and their secure twins (port + 20000), and mDNS — from private networks only, on every
install and update (`sudo ufw status` lists them with the comment `harbor`; `harbor uninstall` removes them).
Other firewalls (firewalld, your router) are yours to open.

**Every address at once.** An app opens on all the addresses you have set up: LAN (`http://<hostname>.local:<port>`
or the IP), secure LAN, Tailscale and your domains. Its **main address**, picked at install, is only the one it
puts in links it sends out (emails, share links, webhooks). The install page (**Who can open it**) offers only what is set up:
*this network* (secure when secure addresses are on), Tailscale, or a domain that points here; picking
Tailscale or a domain adds that address in the same step. Apps that do not work at all over plain `http://`
(n8n, Vaultwarden) need an HTTPS main address in LAN mode: their page in the App Store says so before you install.

**Found on your network** (Harbor 0.44.0, decision 200). Some apps ask to be announced on the LAN with
Bonjour/mDNS, so devices find them without anyone typing an address (a display panel finds its renderer). Harbor
announces them while the app runs in LAN mode and withdraws them when it stops. The app's settings (**At home**) show
*Announced as <name>* or why it is not. From a Mac: `dns-sd -B <type>`; from Linux: `avahi-browse -rt <type>`.
Anything on a LAN can announce itself under any name, so a device should not trust a service just because it found it.

**Restart after network changes.** Turning secure addresses on or off, or renaming the machine, changes the
addresses apps know about. Open the app and press **Restart** (CLI: `harbor restart <app>`): Harbor rewrites its
settings with today's addresses and recreates its containers — data, secrets and ports stay. The page At home
lists which apps want a restart, and warns before turning secure addresses off if an app would stop working.
Adding or removing a Tailscale or domain address needs no restart. Nextcloud keeps its list of trusted
addresses itself after every start (decision 116).

**Secure addresses** (Who can open my apps → At home, needs LAN mode) turn those same addresses into HTTPS:
Harbor makes its own certificate on the machine (no outside service is asked)
and serves the console on port 443 plus one secure address per app. Each device trusts the one
Harbor certificate once. The page says whether *this* browser already does, and under *So a device shows no warning*
it has the steps for iPhone and iPad (two stages: install the profile, then enable full trust), Android, Mac, Windows
and Linux; Firefox keeps its own store everywhere. Until a device trusts it, the plain-HTTP console shows a
banner pointing at these steps; the browser's own warning page for the HTTPS address cannot be
styled by Harbor.

The certificate carries this machine's own name, `https://<machine name>.local/` (`https://harbor.local/` when the machine
is named `harbor`), so two Harbors on one network do not mix. When the machine gets another name or address, Harbor
renews the certificate by itself, and devices that trust it need nothing new. Every Harbor has its own certificate:
a device that opens two of them trusts each one once.

**Apps keep their logins to themselves (0.32.0, decision 167).** On your network every app lives at
`harbor.local:<port>`, and browsers share cookies between ports of one name. Over the secure addresses,
Harbor's relay renames and signs each app's login cookies (`HttpOnly` ones), so another app on this
Harbor never receives them and cannot fake them, and it refuses a form or WebSocket sent from one app's
page to another's. Cookies an app's own scripts read are left as they are. Limits: plain-http app
addresses do not go through the relay (turn on *HTTPS only* below); a login made before 0.32.0 is
cleared from the browser the next time that app sets its cookie (logging out and in once does it right
away, and also ends the old session on the app's side). Tailscale addresses are covered since 0.42.0. The signing key is `<state dir>/cookie-firewall.key`: stop Harbor, delete it and start
Harbor again to log every browser out of every app once.

**HTTPS only** (Who can open my apps → At home, once secure addresses are on; `harbor network https-only on|off`). Once
every device you use trusts the certificate, this closes the plain-http doors: `http://harbor.local/`
answers every request with a redirect to `https://` (except the certificate download and the probe, so
a new device can still fetch the certificate), and each app answers only on its secure address. Apps
switch when they restart: the page and the CLI name the ones that still need it, every time you open them. It can only be turned
on from a page opened over https (or on the machine itself), so you cannot lock yourself out from a
browser that never reached the https console; turning it off always works, and turning secure
addresses off turns it off too (apps it moved then need a restart to get their plain address back).

### What the installer changes on this machine

The installer prints each step. Use a machine that you can give to Harbor; a machine that already runs other services
can work, but read this list first.

| What | Change |
|---|---|
| Name | The machine is renamed to `harbor` (`HARBOR_HOSTNAME=` keeps its name). `/etc/hosts` gets the new name too. |
| Programs | Docker Engine and Compose if missing; Tailscale and Caddy; `git`, `fscrypt`, `nftables` and `wireguard-tools`; Avahi with LAN mode (for the `.local` name); restic and rclone for backups, in `/usr/local/lib/harbor/bin`. |
| Package sources | Docker, Tailscale and Caddy come from their own package servers, added in `/etc/apt/sources.list.d`. `apt` keeps asking them for updates. |
| Folders | `/opt/harbor` (the program), `/etc/harbor` (configuration), `/var/lib/harbor` (Harbor's data), `/srv/harbor` (your folders), `/root/harbor-install` (the download), and the command `/usr/local/bin/harbor`. |
| User | A system user `harbor` in the `docker` group. That is as powerful as root. |
| Services | `harbor.service` and small helper services that do the few steps that need root, with a polkit rule that lets Harbor start them. |
| Open ports | With LAN mode: 80 for Harbor and 18080 to 18999 for apps, and after you turn on *Secure addresses* also 443 and 38080 to 38999, on every network interface. Without LAN mode, Harbor and its apps answer only on the machine itself. Caddy listens on 443 in both cases, for the apps you publish. |
| Firewall | If `ufw` is there and LAN mode is on: rules that allow those ports from private networks. The app ports are opened by Docker, and `ufw` does not block ports that Docker opens. |
| Main disk | On ext4: the `encrypt` feature is turned on and `/etc/fscrypt.conf` is written, so that apps can be encrypted. Existing files are not touched. |

[Section 9](#9-uninstall) says how to remove Harbor and what stays afterwards. [PRIVACY.md](PRIVACY.md) lists the
servers the installer downloads from.

### 2b. Manual install (bootstrap)

Running `bootstrap` without `--password-stdin` on a machine that has no administrator yet leaves it in setup mode: it prints the setup code and the wizard creates the account in the browser.

```sh
# on your workstation
scp release/harbor-<version>-linux-x64.tar.gz release/SHA256SUMS release/SHA256SUMS.sig user@host:
# on the host: the signature first (0.32.0 and later; harbor-release-key.pem = the public key in install.sh
# or src/release-keys.ts), then the checksum
openssl base64 -d -A -in SHA256SUMS.sig -out SHA256SUMS.sig.bin
openssl pkeyutl -verify -pubin -inkey harbor-release-key.pem -rawin -in SHA256SUMS -sigfile SHA256SUMS.sig.bin
sha256sum -c SHA256SUMS
tar -xzf harbor-<version>-linux-x64.tar.gz
sudo ./harbor-<version>-linux-x64/bin/harbor bootstrap [--install-docker] [--with-tools] [--port 18000]
```

Bootstrap previews every step and asks for approval (or `--yes`). It:

1. verifies the distro (Ubuntu 24.04/26.04 / Debian 12/13, or a derivative with `--force`) / x86-64 / systemd / root, checks that every system tool it will call is present, and detects existing Harbor, Docker, Cockpit, Portainer;
2. validates Docker, or installs it only with `--install-docker` (separately approved; never touches an existing setup);
3. copies the release to `/opt/harbor`, creates the `harbor` system user (in the `docker` group), `/etc/harbor` and `/var/lib/harbor`;
4. prepares Harbor's data; the administrator is created later in the browser with the setup code, or now with `--password-stdin` (automation);
5. installs and starts `harbor.service`, waits for `/healthz`;
6. with `--with-tools`, offers Cockpit and Portainer (section 6) after separate approval.

Re-running bootstrap is safe: it updates the release files and unit, and keeps state, keys,
administrator and applications. A conflicting unrelated `/opt/harbor` or `harbor.service` is an
error, never overwritten.

#### If you forgot your password

Reset the administrator on the machine. Harbor must be stopped, and every session and every token ends.
Your old password also protected the key that opens your encrypted apps and your backups. A reset
cannot keep that key, so have your **12 recovery words** ready. Export a recovery file first
(section 4f), then:

```sh
sudo systemctl stop harbor
sudo /opt/harbor/bin/harbor recovery export --config /etc/harbor/harbor.json --file /root/harbor-recovery.harbor-recovery
sudo /opt/harbor/bin/harbor enroll --config /etc/harbor/harbor.json --reset --username admin --i-understand-data-loss
sudo systemctl start harbor
```

Then log in with the new password and type the 12 words once: Settings → Recovery key (or
`harbor recovery reconnect`). After that:

- **Encrypted apps** open by themselves at login again. An app with its own passphrase still needs that passphrase.
- **Backups** go on at every place that answers. A place that is offline gets the new key on the next backup.
- **GitHub sign-ins and access tokens** of private repositories are gone: sign in or type the token again.

Before you type the words you can already install apps, encrypted ones too. Backups wait.

**Lost the 12 words too?** Make new ones in the same place (*I lost them*). New encrypted apps and new
backups work with the new words. Apps encrypted with the old words stay locked, except those with
their own passphrase, and the old backups stay where they are but open only with the old words. Keep the
locked apps: if you find the paper later, type the old words in the app's settings to open it.

## 3. Access: browser and SSH forwarding

- **On your home network** (LAN mode): `http://harbor.local/`, or the machine's IP address when a device does not find
  the name ([section 7](#7-troubleshooting)). Section 2a has the secure address, `https://harbor.local/`.
- **From anywhere, over Tailscale:** log in under Who can open my apps → Tailscale and turn on *Open Harbor itself with
  Tailscale*
  ([section 6a](#6a-publishing-apps-beyond-localhost-exposure)).
- **On the machine itself:** `http://localhost:18000/` (or the port you chose).
- **Over SSH**, when LAN mode is off: forward the **same** port numbers from your computer, then open
  `http://localhost:18000/`:

```sh
ssh -L 18000:127.0.0.1:18000 \
    -L 18080:127.0.0.1:18080 -L 18081:127.0.0.1:18081 -L 18082:127.0.0.1:18082 \
    -L 9090:127.0.0.1:9090 -L 9443:127.0.0.1:9443 \
    user@host
```

Add one `-L` per installed app port (see `harbor list`) and per tool. If a port is busy on your computer, free it, or
pick another local port for an app (`-L 28080:127.0.0.1:18080`) and open http://localhost:28080/. The console itself
needs the same number on both sides.

Apps like BentoPDF and n8n rely on a secure browser context or secure cookies; `http://localhost`
qualifies, a LAN IP over plain HTTP does not. Do not disable app security settings to work around this.

## 4. Application lifecycle

The main menu (on the left, at the bottom on a phone) has five pages: **Home** (your apps and spaces as icons, like
a phone; see *Reading Home* below; right click or press and hold an icon for its menu), **App Store** (search, the types
of apps and three filters, see *Finding an app* below; an app page with Install and the storage choices), **Who can open my
apps** (called *Publishing* until 0.59: every app in one table, section 6a), **Notifications** (what happened, with a
number when something is new) and **Settings** (section 4b). *Platform* was a page of its own until 0.59: its tools are in
Settings → Machine and updates now. Every change goes through the same plan review; a card at the foot of the menu shows what runs and how
much waits, and a panel at the bottom right what just finished, with, once, any generated credentials (see *The queue* below).

CLI (`harbor`; bootstrap links `/usr/local/bin/harbor` to `/opt/harbor/bin/harbor` since 0.28.2, and never replaces a file of yours there):

```sh
harbor login                      # prompts without echo; token stored 0600 in ~/.config/harbor
harbor catalog
harbor catalog status             # which app catalog is in use, when Harbor last looked for a newer one
harbor catalog refresh            # look now (same as App Store → Check for new apps)
harbor install excalidraw         # shows the plan (ports, storage, images) and asks to apply; sealed like the console's "Local"
harbor install excalidraw --name whiteboard-2 --yes --no-wait
harbor install excalidraw --unencrypted              # plain Docker volumes (says "Encrypted: no" in the plan)
harbor install nextcloud --credentials-file ~/nextcloud-login.txt   # one-time values to a new 0600 file, not the terminal
harbor list / inspect <name-or-id> / operation <id> --follow
harbor stop <name> / start <name>
harbor remove <name>              # deletes containers + private network; RETAINS volumes, secrets, name, ports, addresses
harbor reinstall <name>           # exact same release into the retained instance; publishes its addresses again
harbor seal <name>                # encrypt an app that runs on plain Docker volumes, in place
harbor passphrase <name>          # change an encrypted app's passphrase (or --harbor-key)
harbor move <name> --location /mnt/photos   # an encrypted app to another place, same key
harbor repair <name>              # an app whose last change failed or was cut short: try its install again, or run its stored release again (alias: retry)
harbor repair <name> --again      # after a cut encryption or move: delete the unfinished copy and start it over
                                  # (after a cut restore or update, `harbor repair <name>` says which data and release the app runs on)
harbor plan install n8n && harbor apply <plan-id> --idempotency-key <key>
harbor queue                      # what runs now, what waits (in order) and what finished lately
harbor queue cancel <operation>   # take a waiting item out of the queue (nothing is changed)
harbor updates                    # which apps have an update, and which update themselves
harbor updates all                # update them all (backs up first where it can); --yes does not ask
harbor updates only memos immich  # update only these
harbor updates app <name> on      # let this app update itself; `updates new-apps on` for apps you install from now on
harbor updates cancel <name>      # do not update after the backup that is being made first (the backup goes on)
harbor notifications              # what Harbor has to tell you; `notifications read all`, `notifications dismiss <id>`
harbor drives                     # removable drives; `drives mount|unmount|take-over|format <drive>`
harbor storage folders /mnt       # folders on this machine; `storage create-folder <path>`
harbor recovery show              # your 12 recovery words, until you confirmed them; `recovery replace-key` makes new ones
harbor tools                      # Cockpit, Portainer, Tailscale and the public proxy: their state
harbor tools bind cockpit --address https://localhost:9090/   # use a Cockpit or Portainer you already have
harbor doctor
```

`harbor --help` lists every command in groups; `harbor <command> --help` says more about one. `--url` is always the
address of Harbor itself (`harbor tools bind … --url` still works and tells you to use `--address`).

**A second copy of an app** (decision 170). Once an app is installed its Store card and its page say
**Open** (the copy you have; when it is not running, Open shows its page in Harbor instead). An app that
allows copies also offers **Add another copy**: the install page then says *You already have Immich. This
installs a separate copy with its own data, address and login. The first one is not touched.* and asks for
the copy's name, prefilled with the next free one (`immich-2`). Home names each copy under its icon, so the
copies stay apart. An app that runs one copy per machine (a VPN server with a fixed port, for example) has no
second Install at all; when its only copy was removed with its data kept, its card and its page offer
**Reinstall…** (restoring a backup of it says the same: reinstall or fully uninstall that copy first).
The install review repeats the line, and `harbor install` prints it too; `harbor install immich --name photos-2`
names the copy from the terminal, and `harbor catalog` shows `one` or `many` under COPIES.

**Exit codes**, for scripts:

| Code | Meaning | Examples |
|---|---|---|
| 0 | Done | |
| 1 | Harbor tried and it failed, or a check said no | an install whose app never answered; `recovery check` with the wrong words; `backup test` of a place that cannot be reached; `updates all` when an app was not updated |
| 2 | The command is wrong, or you did not say yes; nothing was changed | an unknown command or option, a missing file, an app or place that does not exist, no `--yes` and nobody to answer |
| 3 | Harbor cannot do it now, or it needs you | the app is busy, a name is taken, a permission was not accepted, a drive is missing; `updates all` when it skipped an app that asks for something new |
| 4 | Something Harbor needs does not answer | Harbor itself, Docker, its configuration or its database |
| 5 | Log in | not logged in, a wrong password at login, too many tries |

With `--json`, stdout is one JSON document and nothing else, also when the command stops with an error:
`{"error": {"code", "message", "nextAction"}}`, in the form of the API's errors. An operation that failed prints the operation; its `error` says why.
Progress and questions go to stderr. A command that asks a question and gets no answer (a script, cron) changes
nothing and ends with 2.

States: **install** installing/installed/failed/needs_action/retained · **desired**
running/stopped/retained · **runtime** running/stopped/starting/unavailable/unknown ·
**readiness** healthy/unhealthy/checking/unknown. `installed`+`healthy` means the app answers its
readiness URL. It does **not** mean the app's own onboarding is done: n8n shows separate setup guidance.

### Scripts and agents: the API (since 0.58.0)

A script or an AI agent needs only one page: [AUTOMATION.md](AUTOMATION.md), with a script that installs an app. In short:

Everything the console and the CLI do is also in Harbor's API, and Harbor describes it itself:
`GET /v1/openapi.json` (log in first) lists every call with its answers, for this exact version. Code generators
for OpenAPI 3.1 can make a typed client from it. The same file is `docs/openapi.json` in the repository.

- **Log in**: send a token you made (next section) as `Authorization: Bearer <token>`. `POST /v1/sessions` with `username`
  and `password` gives a session token with every right: do not hand that one to a script.
- **Change something**: `POST /v1/plans` says what would happen. `POST /v1/operations` with that `planId` and an
  `Idempotency-Key` header of your choice does it. `GET /v1/operations/<id>` says when it is finished.
- **Install**: without `location` the app is encrypted in the Harbor data folder, as in the console and the CLI.
  `"location": null` means no encryption. The finished operation's `result.url` is the app's address.
- **Errors** always have the same form: `error.code`, `error.message` and `error.nextAction`.

### Tokens: let a script or an AI agent use Harbor (since 0.58.0)

A token is a long password for one program, with only the rights you choose and an end date (1 to 365 days). Make one in
Settings → *Scripts and AI agents*, or with `harbor tokens create <name> --can read,plan --days 90`.
Harbor shows it once.

| Right | The program can |
|---|---|
| `read` | see your apps, the store, backups, storage and notifications; no passwords, no logs |
| `plan` | suggest a change. It waits up to 24 hours on Home, where you review it and say yes or no |
| `operate` | make changes on its own. Give it together with `plan` |

- **Always yours, even with `operate`:** deleting an app's data, restoring a backup, opening an app to the internet, giving it
  more access to the machine, to a folder of yours or to the internet, installing without encryption, and changing
  whether it asks for a password. These wait for your yes.
- **Never for a token:** the terminal, passwords and keys, two-factor login, tokens, restarting the machine, updating Harbor and
  most settings. Each call in `GET /v1/openapi.json` says which right it needs.
- **Use it:** set `HARBOR_TOKEN`, or `HARBOR_TOKEN_FILE` with the path of a file that holds it, and run `harbor` as usual.
- **End it:** *Take back* in the same place, or `harbor tokens revoke <name>`. It stops at once, and what it left waiting is dropped.
  A new Harbor password ends every token. So does restoring Harbor's database or a recovery file.
- **From the terminal:** `harbor tokens list`, `harbor tokens waiting`, `harbor tokens approve <plan>`, `harbor tokens decline <plan>`.

### The queue (since 0.35.0)

Harbor does one thing at a time, but you never have to wait to ask for the next one. No button is greyed out
because something else is running: what you approve joins the **queue** and runs in turn.

- **Another app is busy.** Review and approve as usual; the item waits in the queue and runs when its turn comes.
- **The same app is busy** (installing, updating, …). *Start*, *Stop*, *Restart*, *Update*, *Remove*, *Reinstall*
  and *Uninstall completely* stay on its page and ask once (*Queue: Update Immich*, "Harbor is installing Immich right
  now. Harbor will update it as soon as that finishes, planning it then."), then join the queue without a plan. When
  its turn comes Harbor makes the plan against the app as it is then and runs it, the way automatic updates do. If
  that plan needs something only you can give (a new permission to accept, a value to type, a passphrase), the item
  stops as **Needs your review** and nothing changes: open the app and choose the action again to review it. The same
  action already last in line is not queued twice (*Already queued: Update Immich*, with its Cancel; *Already running*
  for an update in progress), and the page offers what fits after what is queued (after a waiting Stop: Start, not
  Restart). Other changes
  (publishing, settings, moving, restoring), and any review where you already typed a value or ticked a permission,
  wait for the app in their review, then show the plan again.
- **The queue** is a card at the foot of the menu while something runs or waits (on a phone a line above the tabs). It
  opens **What Harbor is doing**: what runs now, what waits in the order it will run, and what finished lately. A
  running or finished item opens its own page with its log and, when it failed, why and what to do next. The search finds
  this window too, also when nothing runs.
- **What finished** shows in a panel at the bottom right (on a phone or a small window one line, once all went well; tap
  it to open): what you started here (whatever happened), anything that shows a password or recovery words once, and
  anything that failed. Background work that went fine (a nightly backup, an automatic update) leaves by itself. Fold the
  panel to one line, close an item with ×, or **Clear finished** (a password or recovery words stay until you acknowledge
  them; only this panel shows them).
- **Cancel** takes a waiting item out before it starts; nothing is changed. A cancelled install frees its name and
  ports and cancels what you queued behind it for that app; a cancelled adopt leaves the app on the drive ready to
  adopt again. A running item cannot be stopped halfway. Items Harbor queued itself to protect an app (a stop because
  its drive disappeared, a link repair, a lock, a backup's last pass) cannot be cancelled; the queue says why.
- **If Harbor restarts or stops**, items that had not started yet are cancelled (nothing was changed; queue them
  again); the one that was running stops as *Needs attention* as before.

`harbor queue` shows the same list (`--json` for scripts) and `harbor queue cancel <operation>` cancels a waiting item.
On a busy app, `harbor start|stop|restart|update|remove|reinstall|purge` offers to queue the action (`--yes` accepts);
with `--accept-permissions`, `--passphrase-stdin` or values (`--set`, `--secret`, `--link`, storage) it waits for the
app instead, then plans and asks as before. `harbor start` on a locked app asks for its passphrase (or reads
`--passphrase-stdin`), unlocks it for this boot and starts it, busy or not. New accounts cannot be called like one of
Harbor's own actors (`scheduler`, `auto-update`, `drive-guard`, …); an existing one should be renamed, because its
queued items would read as Harbor's own and could not be cancelled.

### Full uninstall

`remove` keeps data so `reinstall` can bring an app back. When you want an app **gone**, use the full
uninstall: in the console open the app's details, expand *Uninstall completely…*, type the app's name,
confirm; or `harbor purge <instance>` (asks you to type the name unless `--yes`). It deletes the
containers, the data volumes Harbor created for that app (after checking they really are Harbor's),
  its secrets and stored release, and frees the name and ports. The copy a restore kept aside goes too.
  Folders of yours are never touched. There is no undo. If the app or that copy lives on a drive that is not
  connected, Harbor cannot delete it: the review and the result say **NOT deleted** and where the data is.
  Connect the drive first if you want it gone too; afterwards you delete that folder yourself.

### Data retention

- `remove` never deletes data volumes or generated secrets. `reinstall` verifies both (ownership
  token, creation time, key files) and refuses with `DATA_MISSING` / `SECRET_MISSING` rather than
  initializing replacements. `purge` (full uninstall) deletes Harbor-created volumes after an
  ownership check; deleting anything else is a manual `docker volume rm` decision by you.
- Secrets live in `/var/lib/harbor/instances/<uuid>/secrets/` (0600) and appear in plaintext in the
  private generated Compose file, also for encrypted apps. Root and the `harbor` user can read them; there is no
  encrypted vault.
- Harbor's own state (`/var/lib/harbor`) goes into the recovery file (4f); the data of encrypted apps goes
  into app backups (4g). Data on plain Docker volumes and in your own folders is yours to back up.

## 4f. If this machine dies (recovery file)

You need two things, and only one of them is the recovery file:

- **The recovery file** brings back Harbor itself: which apps exist, their settings, passwords, internet
  mode and limits, addresses, your uploaded packages, backup places, VPN, Access Guard, wallpaper and
  icons, and Harbor's own certificate for https on your network (so your devices keep trusting it).
- **App backups** (4g) bring back the data inside the apps: photos, documents, databases. The recovery
  file never holds these.

**Make the file** regularly, and keep it and its passphrase somewhere that is not this machine. Without the
passphrase nobody can read it, you included. Harbor opens the file again before it says it was written.

```sh
sudo systemctl stop harbor
sudo /opt/harbor/bin/harbor recovery export --config /etc/harbor/harbor.json --file /root/harbor-recovery.harbor-recovery
sudo systemctl start harbor
```

**Restore it on a new machine.** Install Harbor (section 2) and stop there: do not create an account in
the browser. Copy the file to the machine, then:

```sh
sudo systemctl stop harbor
sudo /opt/harbor/bin/harbor recovery import --config /etc/harbor/harbor.json --file /root/harbor-recovery.harbor-recovery
sudo systemctl start harbor
```

Log in with the username and password of the old machine; the setup code is not needed. Import works
only while this Harbor has no administrator and no apps, and refuses otherwise without changing anything.
The empty state it replaces is kept in `/var/lib/harbor/before-recovery-<time>/`; delete it when all is well.

A file made by Harbor 0.57 or older does not hold each app's own settings. The import names the apps: check
their internet mode, password and limits before you start them.

Then bring back each app. Their containers were on the old machine, so *Start* cannot find them:

- **Encrypted apps with a backup** (4g): open the app's settings → Backups → *Restore*. The data, settings and version
  of that day come back. This works even when the old disks are gone.
- **Encrypted apps whose drive you still have:** connect the drive at the same path as before, then
  *Remove* the app and *Reinstall* it. Remove keeps the data.
- **Apps that keep no data, or only use your own folders:** put the folders back at the same path, then
  *Remove* and *Reinstall*.
- **Apps on plain Docker volumes** (not encrypted): their data was on the old machine and Harbor has no
  copy. *Reinstall* refuses, so that it never starts them empty. Uninstall them completely and install
  them again.

### If only Harbor's database breaks (daily copies)

Harbor keeps what it knows about your apps in one file, `/var/lib/harbor/harbor.db`. Once a day it makes a copy in
`/var/lib/harbor/db-copies/` and keeps the newest 7. Each copy is checked before an older one goes, so a damaged
database never replaces the good copies; a notification tells you when a check fails. While less than about 1 GiB would stay
free, Harbor makes no copy. The copies are on the same disk: they do not replace the recovery file above.

When the database is damaged, Harbor does not start and your apps keep running. The browser (over `http://`; the
`https://` address does not answer then) and `sudo journalctl -u harbor -n 50` say so. Harbor never goes back to a copy
on its own, because a copy is older than your apps. You do it, on the machine:

```sh
sudo /opt/harbor/bin/harbor recovery restore-copy
```

It lists the copies with their apps, lets you choose, says what you lose, and asks. Harbor then starts by itself; if
the page does not change after a minute: `sudo systemctl restart harbor`. The damaged file is kept in
`/var/lib/harbor/before-recovery-<time>/`. (`harbor recovery copies` only lists. When Harbor still runs, stop it first:
`sudo systemctl stop harbor`.)

The data in your apps stays as it is. **You lose what you changed in Harbor after that copy:**

- **Password:** log in with the password and the two-factor app of that day; the recovery words of that day count.
  If you changed the password later, the old one opens Harbor and your encrypted apps. Everyone is logged out, and every token for a script or AI agent ends.
- **An app you updated later** shows *unknown*: choose **Update** again. Do not remove it first, because Harbor then
  refuses to reinstall it.
- **An app you removed later, or whose settings you changed later:** choose **Remove**, then **Reinstall**. This keeps
  its data. Data you deleted with a full uninstall does not come back.
- **An app you installed later** is not in Harbor any more. It keeps running with its data, but Harbor cannot manage it,
  and its internet limits and the password in front of it may stop working.
  - Is it encrypted, or is the whole app on a drive? You get it back: Settings → Disks → *Use it here…*, or
    `sudo /opt/harbor/bin/harbor adopt <folder of the app>`, with its passphrase or the 12 recovery words. An app without
    a passphrase of its own opens by itself at your next login, like before.
- **An app you encrypted or moved later:** its old entry in Harbor knows only the place where the data was before. First
  choose **Uninstall completely** for that entry; the encrypted folder stays, because the entry does not know it. Then
  use the folder as above. Harbor itself tells you when this is the case; do not uninstall an app before it says so.
- **Settings, addresses, backup places and history** go back to that day.

### Failure states

- An **install that failed or was cut short**: choose **Try again** (in the panel of what finished, in the app's settings, or `harbor repair
  <app>`). It is reviewed like an install and goes on with the same app: the choices you made, its name, ports, data,
  and the passwords already typed or made are kept. Harbor asks only for what is missing, and takes a free port if
  something else took the first one. A half-made encrypted home is deleted first; the review says so. If the version
  you started with is gone, or it keeps failing, **Uninstall completely** frees its name, ports and folder.
- What went wrong is said in one sentence (no internet, disk full, download limit, slow start, a port in use). A health
  check that fails says what came back and what the app's package expects. What Docker itself answered is under
  **Technical steps** in the panel of what finished, and in *What Harbor is doing*.
- `needs_action`: an operation was interrupted (daemon restart), an ownership/data check failed, or an
  update failed and its rollback failed too. Nothing is replayed automatically. The way out (decision 135):
  if the error names a port or an address, withdraw that address first (`harbor unexpose <app> --via
  <via>` works in this state), then **Repair** (button in the app's settings, or `harbor repair <app>`): it renders the
  stored release again, recreates the containers and checks the app answers. `stop`/`remove`/`reinstall`
  stay available. A failed start removes the containers it half-created (never started, or left with no
  network), and a container with no network is never shown as running.
- A power cut while an app is **encrypted or moved**: the app is called encrypted (or moved) only once the copy is
  complete and checked. **Repair** then does one of two things and its review says which: the cut came before that, and
  the app runs on its original data again while the unfinished copy is deleted; or it came after, and the app runs on
  the new copy and the old one is deleted once the app answers. When the cut came before, **Clean up and try again**
  deletes the unfinished copy and starts the encryption or move over (`harbor repair <app> --again`).
- A power cut while an app is **restored**: press **Put it back** (`harbor repair <app>`). The review says which of the
  two it does: the cut came before the restored data was complete, and the app gets its data, secrets and settings from
  before the restore back; or it came after, and the app starts on the restored data (when that does not start, the data
  from before is put back). Harbor never deletes the data from before the restore here.
- A power cut while an app is **updated**: **Repair** finishes the update when the new release was ready, downloading
  the images that are missing, and goes back to the old release when it was not, or when the new one does not start. The
  finished item says which of the two happened.
- A power cut while an app is **stopped for its backup**: nothing to do. Harbor starts the app again by itself; an
  encrypted app that is still locked starts once you log in. An app you had stopped yourself stays stopped.
- Every change a power cut stopped sends one notification that names the app and the button to press. It goes away when
  the app is settled.
- Docker unavailable: instances show `unavailable`/`unknown`, never a stale `healthy`.
- Docker not answering (a wedged `dockerd`): every call Harbor makes to Docker gives up after a bound
  (30 s for most, a stop's own grace period plus 30 s, 5 min for volume sizes and deletes). An operation
  that stops waiting on Docker this way ends in `needs_action` (Docker may have done it anyway). As a last
  resort an operation that runs far past what its kind needs (about 36 min for a start or stop, about 96 min
  for an install or update, 24 h for a backup, restore, move or encryption) also ends in `needs_action`
  (a backup just fails, and its app is started again) and the queue moves on to the next item; background checks that hang longer than 10 min start over on
  the next pass. Check `systemctl status docker`, then inspect the app.

## 4g. Backups of your apps (encrypted, incremental, to several places)

Since 0.26 Harbor backs up whole apps: their data, and the secrets and release they need to come back
(design: `docs/design/BACKUPS.md`). The recovery bundle above stays the way to rebuild Harbor itself;
backups are how the **apps' data** survives a dead machine, a dead disk or a bad day.

**What gets backed up.** Every app installed encrypted (the default since 0.17: the Harbor data folder
or an ext4 drive). An app on plain Docker volumes says *Not encrypted* in its Backups panel: encrypt it
first (*Encrypt* in its window, or `harbor seal <app>`). Folders of your own (bring your own folder) are
not included: Harbor never owns them, back them up with your own tool. Such an app never shows a plain *Up to
date*: Settings → Backups, its own window, `harbor backup` and the install review name each folder that is
not in the backup. The same goes for a part of an app that is not encrypted yet (see *An encrypted app with a part
that is not* below).

**Privacy.** Everything is encrypted on this machine before it leaves (restic: AES-256). The place only
stores pieces it cannot read. It does see sizes and times, the IP address of your connection, and the names of this
machine and its system account (in the key file). Two keys open a place: Harbor's
own backup key (so the nightly runs need no one; it works after the first login after a reboot), and
**your Harbor recovery key** (the 12 words from setup). The 12 words alone open every backup this
Harbor made, on any machine, even with plain `restic` (the words, lowercase, single spaces, are the
password).

**1. Add a place** (Settings → Backups → *Add a place…*):

| Place | You fill in | Notes |
|---|---|---|
| Another disk | pick a mounted drive from the list (its folder is then `harbor-backups`), *Choose a folder…*, or type a folder under `/mnt/…` or `/media/…` | fast; same house as the original. A drive your desktop opened must first be handed to Harbor in Settings → Disks |
| Cloud storage (S3) | endpoint, bucket, folder, access key ID + secret | Backblaze B2, Cloudflare R2, Wasabi, AWS, MinIO; a bucket with object lock keeps backups even a hacked machine cannot delete |
| Another computer (SFTP) | server, port, user, folder, a private key (no passphrase) | put the key's public half in the server's `authorized_keys`; Harbor shows the server key's fingerprint and pins it only after you click **Trust this key** (compare it first: `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub` on the server). CLI: `harbor backup add sftp NAS … --host-key SHA256:…`, or answer *yes* at the prompt |
| Proton Drive (beta) | Proton email, password, the current 2FA code | through rclone's unofficial Proton backend: it can break when Proton changes things, pair it with another place |
| An app that holds backups (since 0.54, e.g. IDrive) | nothing: install the app from the App Store, sign in on its own page, then *Add a place…* → the app → *Test and add* | the app keeps the encrypted backups on this machine and sends them to its cloud; they are off this machine once it has (its page says when). The app itself is not backed up: after a dead disk, install it again and sign in, and it fetches them. Delete its data only after removing the place |

Harbor tests a place before it saves it. An empty place is set up there and then; a place that already
holds this Harbor's backups is simply ready; a place holding **another Harbor's** backups says so
(see 4 below). Add as many places as you like ("B2", "USB disk", "Mom's NAS").

**At a glance** (Settings → Backups): the line under the title says how many apps are backed up, when the last
backup was and when the next one starts, or what did not back up. *Back up now* starts every app that is on, and one
bar shows the whole run (by size: each app weighs what its last backup held). *Where they go* lists the places, each
with its state (*Works*, *Does not answer*, *Another Harbor's backups*). Click a place to test it, change it, restore
an app from it, or remove it. *What ran lately* (under *When*) lists the last runs.

**2. Turn backups on.** Settings → Backups → *Apps* → *Back up every app* turns on every app you have now (each goes
to every place that is ready, or to the places it already had). An app you install later starts without backups.
Turning the switch off asks first; the backups you have stay. Under it is one row per app: when its last backup was,
*Not backed up*, or why it cannot be backed up (an app that is not encrypted). Click an app to open its own window at
*Backups* (also Home → the app → *Backups*). There you turn on that one app, pick its places, give it its own start
time, back it up now, or go back to an earlier day.

**3. When** (Settings → Backups → *When*):

- *How often*: *Every night*, *Once a week* with its day, or *Only when I ask* (nothing starts by itself). The start
  time (default 02:00) is picked as hour, minute and *AM/PM*, or on a 24-hour clock where your browser reads time that
  way. It is in **your own time**: the time zone of the browser you save it from, whatever zone the machine runs in. A
  schedule saved before 0.55.1 is shown at the same moment in your time until you save it. Under *Advanced* is the
  **longest pause per app** (default 5 min).
- *How far back you can go*: *1 week* = 7 nightly points, *1 month* = 7 nightly + 4 weekly, *6 months* = 7 + 4 + 6
  monthly (the default), or *My own numbers*. A sentence says what that means.

Press *Save* on each page. Apps go **one at a time**. Each one is first copied while it keeps
running (the slow part), then paused only to send what changed in the last minutes, then started
again. The pause depends on how much changed, not on how big the app is: a 100 GB database usually
pauses for seconds. If the last pass would take longer than your limit, the app keeps running, the
run is marked *Skipped* or *Failed*, and a notification tells you; raise the limit or pick another time.
A locked app (before the first login after a reboot, or a custom passphrase not typed since) is
skipped, never forced open.

**When something is not right**, Harbor says so instead of staying quiet:

- **Files missing**: a backup finished, but some files could not be read. There is a restore point, without
  those files; a notification says so, and the notice goes away with the next complete backup.
- **A place left locked** by a run that was cut off (a power cut, a crash): the next run clears the lock by
  itself once every lock there is more than half an hour old. For a lock another machine left, this machine's clock
  must also be synchronized. Settings → Backups → the place → *Unlock* does the same without waiting for the next run. A lock that
  may belong to a running backup is left alone.
- **A notification** also tells you when old backups could not be removed, when the weekly cleanup of a place failed,
  and when *Only when I ask* is on and nothing was backed up for two weeks.
- **Home** shows one line under the icons, *Nothing is backed up*, until an app is switched on with a place to go to
  (*Hide* puts it away in that browser).

**Restore in place** (the app's *Backups* → a restore point → *Restore…*): Harbor stops the app,
moves its current data aside to `<home>.before-restore-<time>`, puts back the data, secrets and
release of that moment, and starts it. Anything that fails puts it back exactly as it was; after a power
cut in the middle, press **Put it back** (see *Failure states* above). The copy
kept aside stays until you press *Delete it* (or `harbor backup forget-previous <app>`) or uninstall the app
completely, so a wrong
restore point costs nothing. Everything the app saved after the restore point is only in that copy.

**4. Restore on a new machine.** Install Harbor, then Settings → Backups → *Add a place…* with the same
details. It shows *Another Harbor's backups*: open that place, type the old Harbor's 12 words, then *Restore an app from
here…* → pick the app and where it should live → review → *Restore here*. It comes back with the same
data and secrets on fresh ports (addresses differ). The app's package must be on this Harbor (bundled
ones are; re-upload your own apps first). From then on this Harbor can back it up to the same place.

**Removing a place** keeps the backups stored there. Tick *Also delete every backup this Harbor stored
there* and type the place's name to delete them too.

CLI: `harbor backup` (overview), `harbor backup add s3 B2 --set endpoint=… --set bucket=… --set
accessKeyId=… --secret secretAccessKey=@key.txt`, `harbor backup edit B2 --name "Backblaze"` (`--set` and `--secret`
change an answer; a place that has a secret wants it again when another answer changes), `harbor backup enable immich --to B2 --to "USB disk"`,
`harbor backup now immich`, `harbor backup points immich`, `harbor restore immich <run-id>`,
`harbor backup policy --window 03:30 --max-downtime 10`, `echo "<12 words>" | harbor backup open "Old
USB"`, `harbor backup found "Old USB"`, `harbor backup restore-app "Old USB" <instance-id> <run-id>`.

## 4a. Your own folders for app data ("bring your own folder")

Apps keep their data in retained Docker volumes by default. Where the big data lives (photos, media,
files) a package may offer an **external** storage claim: at install time you can point it at a folder
on this machine instead. Harbor validates the folder, mounts it into the app and never creates,
changes or deletes it.

```sh
harbor catalog                                              # lists claims that accept a folder
sudo mkdir -p /mnt/photos                                   # the folder must already exist
sudo chgrp harbor /mnt/photos && sudo chmod g+rwx /mnt/photos   # and let Harbor write one small file in it
harbor install immich --storage library=/mnt/photos         # claim=path, repeatable
harbor install jellyfin --storage media=/mnt/media          # Jellyfin sees it at /media
harbor inspect immich                                       # `bind` resources show the folder and whether it is present
```

In the console, switch on *Keep … in a folder of my own* (not encrypted), then choose the folder. On the install
page, media and file apps have it behind the row **Where are your files?**; the others keep it under **More
options**. A folder the app cannot do without stands on the install page itself, under *It needs this from you*. Without that, the data lives inside the app's encrypted home like everything else.

Rules and behaviour:

- **Where:** under `/mnt`, `/media` or `/srv/harbor`. Harbor writes one small identity file
  (`.harbor-bind.json`) into the folder so a swapped or missing drive is never mistaken for the app's
  data, and its service may write only there. A folder elsewhere (or a read-only mount) is refused at
  plan time with that reason (decision 121); `/home` is not visible to the service at all. A folder that belongs to
  you or to root: Harbor shows the command from the example above. It changes only the folder itself, not its owner and
  not what is in it.

- In the console you pick the folder in a browser: disks, the Harbor data folder (`/srv/harbor`) and
  subfolders; *Create folder here* works wherever the `harbor` account may write (the data folder
  always). Typing a path is still possible under *Type a path instead*.
- Absolute path, must exist and be a directory; system locations (`/etc`, `/usr`, `/var/lib/docker`,
  `/var/lib/harbor`, …) and the root are refused, also when a symlink points there. So is any folder that
  holds one of them, Harbor's data folder itself (`/srv/harbor`; a folder inside it is fine) and a folder or
  drive that holds encrypted apps (`harbor-apps`). Choose a folder with only this app's files. This is checked
  when you choose the folder: an app that already uses one keeps it.
- Two instances cannot share or nest their folders; the plan says which instance uses a folder.
- Remove leaves the folder untouched. Reinstall and start check that it still exists; a missing
  folder blocks with `DATA_MISSING` (mount or restore it at the same path, then retry).
- Harbor does not change permissions. The packaged apps run as root inside their containers or take
  ownership on first start (Nextcloud); keep the folder for one app only.
- Read-only claims (Navidrome's music) are mounted read-only.
- When you claim a folder, Harbor writes a small `.harbor-bind.json` marker inside it: which app
  and claim, plus a random drive id the app generated. A backup restored onto a new drive keeps
  working (copy the folder with its marker); a different or empty drive at the same path makes
  start and reinstall refuse with `DATA_MISSING` — mount the right drive back, restore the
  folder, or accept the new folder in the app's settings (*Use this folder instead*).

## 4a1. Removable drives (USB sticks, external disks)

Plug in a drive and it appears in **Settings → Disks**, beside the machine's own disk, and in the folder
picker's *Removable* section — mounted drives open like any disk, unmounted ones show *Mount*.
Mounting puts the drive at `/mnt/<label>` (the label, lowercased and sanitized, or the device
name); unmounting is the *Eject* button. Harbor only ever mounts removable media — system disks
are never touched (a disk that holds anything the system runs from is never listed as removable,
whatever the hardware reports). Drives are mounted `nosuid,nodev`: a program or device file on a
drive never gains extra rights from it. A drive is never mounted on top of another one: if
`/mnt/<label>` already holds a drive, Mount says so — eject that one or give the new drive another label.

- Insert and removal also raise a notification (one row per drive, resolved when it leaves).
  A freshly inserted drive is mounted automatically (Settings → Disks → *When you plug in a drive* →
  *Make it ready to use*, on by default).
- If a drive holding an app folder or a whole app is removed, Harbor stops the app to protect its data and the
  notification says which app lost its drive. Home shows *Needs its drive*; starting is refused
  (`DATA_MISSING`) until the drive (or a restored folder with its marker) is back at the same
  path. A replacement drive can be accepted in the app's settings (*Use this folder instead* —
  available once the app is stopped; not for a whole app, which needs its own drive or a restore
  from a backup); nothing is ever started against the wrong folder.
  When the right folder is back, Harbor starts the app again by itself
  (*Start its apps again*, on by default) and the
  notification disappears. A whole app comes back locked: if nobody has logged in since the machine
  started, it starts after the next login (an app with its own passphrase, after you type it). An app you
  stopped yourself stays stopped.
- An encrypted app starts only when its folders on the drive are the ones Harbor made (real folders, not
  links to another place) and its data is encrypted and unlocked. Otherwise the start is refused with
  `DATA_MISSING`. If Harbor finds this while the app runs, it stops the app and a notification says why. Put the
  right drive or folder back, or restore the app from a backup.
- A drive on the wrong filesystem (exFAT, NTFS, vfat — *Harbor must format it before
  apps can use it*) can be converted in place: **Format…** next to the drive
  erases everything on it and formats it as ext4, then remounts it at the usual
  place so it qualifies for whole-app installs. Mounting such a drive would only
  dead-end (an app database on exFAT/NTFS is corruption, not portability), so
  Harbor does not offer Mount there — only Format. On a drive that can already hold
  apps, Format is behind **More…**. Formatting is refused while an app uses the drive,
  and asks you to type the drive's label (its device name, e.g. `sdb1`, when it has
  none) as confirmation. System disks are never offered.
- **A drive that needs you** (decision 122) gets a line on Home and, after a minute, a warning in Notifications
  that opens Settings → Disks:
  - *Mounted by your desktop* — a desktop (KDE, GNOME) grabbed it at `/media/<you>/<label>`, where
    Harbor cannot write, so apps cannot use it. **Let Harbor manage …** unmounts it there (refused
    while a program has files open on it — close it and retry), mounts it the Harbor way at
    `/mnt/<label>`, and tells the desktop not to automount that drive again (a udev rule,
    `/etc/udev/rules.d/90-harbor-drive-<uuid>.rules`; delete it to give the drive back for good).
  - *Plugged in but not mounted* (a Linux filesystem that could hold apps) — **Mount**. A drive you
    ejected in Harbor never nags.
  The × on the card hides it (and its row in Notifications) until something changes — the drive is fixed,
  unplugged, or has a different problem.
- CLI: `harbor drives` lists them and says which need you; `harbor drives mount|unmount|take-over|format|dismiss <drive>`
  (the name in the list, e.g. `sdb1`; format asks you to type it), `harbor drives settings --auto-mount off --auto-start
  off`. `harbor storage accept-folder <app>` is *Use this folder instead*.
- **Moving a drive between machines** (decision 122): Harbor's identity files (`.harbor-bind.json`)
  are readable by any user, and every Harbor mount re-owns just those files to this machine's
  `harbor` user (each machine's `harbor` has a different number), so a folder an app used on another
  Harbor still verifies here. Your own files are never re-owned.
## 4a2. Install a whole app on a drive (encrypted, portable)

An app in the App Store opens on **its own page**: what it is, pictures, *Good to know* (does it have a login, how it
starts, which permissions it asks for, how much room it needs, was its install tested), the notes from its package,
and *About* (website, source code, version). **Install** opens the install page in the same window. Its rows are right
as they are, so you can press **Install** at once:

- **Where it lives**: this machine or a drive.
- **Who can open it**: right after the install, for example *Only you, on this machine* or *Your home network and
  Tailscale*. The page behind it picks the main address (Tailscale or a domain also publishes it there; a domain another
  app already uses is not offered).
- **Ask for a Harbor password first** ([one password in front of an app](#one-password-in-front-of-an-app-since-0410-one-per-app-since-0420)).
- **Way out to the internet**: direct, through your VPN, or none.
- **More options**: its name in Harbor, links to other apps, folders of your own, your own passphrase, the exact path.

What the app cannot do without (a folder, a key or a password you have, another app, a permission) stands on top, under
*It needs this from you*. While something is missing, **Install** is off and a line says what. The review that follows
repeats where it lives and who can open it, and keeps the exact path and every step under *Exactly what Harbor will do*.
**Cancel** in the review comes back to the install page with your choices as they were. Then a window shows how the
install goes; you can close it, and the queue panel goes on. When the app is ready, that window has its address, the
password Harbor made (behind dots: *Show* or *Copy*) and the first steps. When the install failed, it says why, what to
do next, and offers **Try again**.

Some apps keep everything in a database that cannot live in one of your own
folders — and on a machine with tiny onboard storage even the database needs to
move. The row **Where it lives** on the install page lists this machine and every drive, with the free space (a drive
that is not mounted, or not ext4, offers *Mount* or *Format…* right there). Apps
that keep a media library (Immich, Jellyfin, Nextcloud, …) start out on the
plugged-in drive with the most free space, when it has more room than this
machine; everything else starts on this machine. Either way the app is sealed, this machine unlocks it when you log in,
and your Harbor recovery key opens it on any other machine. Neither choice asks
you to invent a passphrase.

*Use my own passphrase* (under More options) opts into one, for either location. Give an app
its own passphrase for one of two reasons: you want to open that one app on a
machine that does not have your Harbor recovery key, or you want to hand that
one app over along with its drive without giving away everything else. A
passphrase must be 8 characters or more, and the *Generate* button makes one for
you. Write it down; an app whose passphrase and Harbor recovery key are both
lost is gone. The review step names the sealed home and says exactly how it will
open.

The whole app — database included — then lives **sealed** in one folder on the
drive (`<candidate>/<package>/<instance>/{manifest.json, vault/, volumes/}`, for
example `/mnt/photos/harbor-apps/immich/immich`). *Sealed* means the kernel's
own directory encryption (fscrypt, v2 policy, one key per app): the app's data
under `volumes/` is ciphertext on the disk — file names included — and stays
that way for every reader, root and Docker included, until Harbor adds the
app's key to the kernel. Not sealed: the passwords Harbor generates for the app, its generated
Compose file and its container logs, which stay on the system disk (swap can hold copies of what an app
has in memory). Unplug the drive and the app stops; plug it into
another Harbor machine and it appears under **Settings → Disks → Found
on a drive**, where *Use it here…* (with the passphrase) installs it there with fresh
ports. Only ext4 drives qualify for sealing (Harbor turns on the ext4 `encrypt`
feature and sets fscrypt up by itself, at format time and again at install; a
database on exFAT/NTFS is corruption, not portability — those show a *needs
formatting as ext4* warning with a Format button instead of Mount or a
passphrase, and Install stays disabled until the drive is ext4; a plugged-in
but unmounted drive on an eligible filesystem offers *Mount* right in the
wizard, and a folder picked on an unmounted drive blocks Install with a mount
prompt until the drive is mounted). A machine that cannot seal (no ext4, no
`fscrypt`) refuses the install with the exact fix — Harbor never installs an
app it would later call encrypted on plaintext.

**Your Harbor recovery key.** Setting Harbor up shows you twelve words. They open everything this Harbor
encrypts: together with a backup you open your apps on another machine, even if this one is stolen,
wiped or dead. **The words are not a backup.** Without a backup (section 4g) or the app's own drive there
is nothing for them to open. Write them on paper and keep them away from the machine, the way you would
a spare house key.

- **Until you confirm** that you wrote them down, Harbor can show them again: *Show my words* on Home or in
  Settings → Recovery key, or `harbor recovery show`. It asks for your password. If you closed or
  reloaded the browser during setup, your next login shows that step again.
- **After you confirm** (tick *I wrote them down*, then *Continue*, or type them right once with `harbor recovery check`),
  Harbor does not show them again.
- **Home reminds you** until the words are confirmed. A second line reminds you while no app is backed up (section 4g): the
  words open a backup, they are not one.

When an install issues words (the Harbor key the first time, or an app's own words), the panel at the bottom right and the CLI show
them (`--credentials-file` saves them to a file instead). Harbor keeps an app's own words in memory for a day and
never writes them to its database, so a restart before you have copied them loses them: then use
*Change passphrase…* on that app. Settings → Recovery key tells you when the Harbor key was made and
lets you *Make a new key* if the paper is lost or
someone saw it (`harbor recovery replace-key`; it asks for your password). Replacing re-stamps every app Harbor can reach at that moment
and names any it could not, for example an app on an unplugged drive: those
keep opening with the old words until you plug the drive in and replace again,
so keep the old paper until the list comes back empty. If you set Harbor up
from the command line rather than the browser, the card is issued the first
time you install an encrypted app and shown once in that install's result.

An app you gave **its own passphrase** also gets its own twelve words at
install. Those open that one app and nothing else, which is what you hand over
along with a drive when you give somebody a single app. An app installed
without a passphrase has none, because there is no passphrase to forget: your
Harbor recovery key is its way back.

A locked app (this machine holds no key for it — after a reboot, before the
first login) shows a quiet *Locked* tile; the app's settings say so and, for a
custom-passphrase app, offers the unlock form. Data-folder apps unlock at the
next login. Drive apps whose passphrase **is your Harbor password** unlock at
login too (this machine keeps a wrapping of their key behind your login, like
data-folder apps — the passphrase still travels with the drive, so another
Harbor machine adopts it the same way). Drive apps with **any other
passphrase** ask for it every time they are locked: type it in the app's settings
(or the 12-word recovery key). Typing the passphrase once on a same-password
app that predates this behaviour records the wrapping for next time. **Lock** (in the app's settings while the app is stopped, or
`harbor lock <app>`) evicts the key again: Harbor refuses to lock a running
app because its files are open. To see for yourself, on the machine:
`sudo fscrypt status <home>/volumes` (shows `Unlocked: No` while locked) and
`ls <home>/volumes` (ciphertext names; reading a file answers *Required key
not available*).

Apps installed by a Harbor older than 0.17.0-beta.2 have plaintext data under
`volumes/` (the app's settings say *Not sealed yet*). Their next **Start** seals the
data in place: Harbor moves the folder aside, seals a fresh one under the same
path, copies everything back as root, verifies entry counts and bytes, and only
then deletes the plaintext copy (any failure puts the original back and the
Start reports why; after a power cut the next Start goes on from the original). This needs free space for one extra copy, and it cannot
scrub the old blocks from the device — a drive that already held plaintext may
keep recoverable remnants until they are overwritten. Apps installed from
0.17.0-beta.2 on are sealed before any data exists.

**Headless reboot, in plain words:** after a power cut or reboot, every sealed app stays
locked — and therefore down — until the first console login unlocks it. On a headless box
that means Immich is down until someone logs in (any login unlocks every data-folder app at
once and Harbor starts them again; drive apps with a custom passphrase each need theirs typed
once). This is deliberate: the unlock key lives behind your login, not on the disk, and while
locked the data is ciphertext — Docker cannot even find the app's folder. Automatic unlock
without a login does not exist: log in once after a reboot.
Harbor sends one notification, *Log in to start your apps*, naming the apps that wait; with a phone
channel set up (Settings → Messages to your phone) it reaches you when the machine restarted while you were away.
It goes away by itself after the login.

A browser that stayed logged in (*Stay logged in for 30 days*) does not skip this step: after a
reboot, or any restart of Harbor itself (a Harbor update included), it opens on a **lock screen** that
asks only for your password, like a phone after a restart. The password unlocks every data-folder app
and lets the nightly backups run again; your session is kept, so nothing else is logged out. From the
CLI: `harbor account unlock`. While an app is still locked, Harbor refuses to update, repair or
reinstall it (it asks for the password first), because those steps would delete its containers and
then find no readable data to start them on. An app set to update automatically waits the same way: its
update runs once the password is back.

**Apps that are not encrypted start on their own.** An app installed on plain Docker volumes (the
CLI's `--unencrypted`, or anything installed from the CLI before 0.23.0 without `--location`) keeps
its data readable on disk and starts right after a reboot, before anyone logs in. To tell which is
which: `harbor list` has an **ENCRYPTED** column (`yes`, `yes (locked)`, `no`), `harbor inspect <app>`
prints `encrypted: yes — sealed at …` or `encrypted: no — plain Docker volumes`, and the app's details
in the console say the same under its name.

**Encrypt an app that is not encrypted** (decision 142): app details → *Encrypt this app…*, or
`harbor seal <app>`. It is the same app afterwards — same name, ports, addresses, links and secrets —
with its data moved into a sealed home in the Harbor data folder (Harbor's own key, unlocks when you log
in). The app is down while the data is copied (as root, verified per volume), it needs free space for
one extra copy, and the plain volumes are deleted only after the sealed app has started; any failure
before that leaves it running unencrypted as before. Old blocks of the plain volumes cannot be scrubbed
and may stay recoverable on the disk until overwritten. Folders of your own are never moved.

**An encrypted app with a part that is not.** Before 0.58, an update that added a new data volume to an encrypted
app put it in a plain Docker volume: readable on disk, and in no backup. Harbor names such a part in the app's settings
(*Data*), in its backups and in `harbor inspect <app>`. *Encrypt the rest…* there, or `harbor seal <app>`, copies it
into the encrypted folder the app already has, with the same steps as above. *Move to…* takes it along too.

**Move an app** (decision 145): app details → *Move to…*, or `harbor move <app> --location
/mnt/photos/harbor-apps` — between the Harbor data folder and an ext4 drive, or drive to drive. It is the
same app with the same key: its passphrase, its own 12 words and your Harbor recovery key keep working.
It is down during the copy; the data is decrypted only inside the kernel and written sealed at the new
place (never plaintext on a disk); the old copy is deleted only after the app has started from the new
place, and any failure before that leaves it where it was. An app on plain Docker volumes is encrypted
first (`harbor seal`). A drive that is not ext4 is refused (Settings → Disks can format it).

**Change an app's passphrase** (decision 143): app details → *Change passphrase…*, or
`harbor passphrase <app>` (prompts; `--stdin` reads the current one on line 1 and the new one on line 2;
`--harbor-key` switches to Harbor's own key). The current passphrase, the app's own 12 words or your
Harbor recovery key all work as "current"; an app that opens with Harbor's own key needs none while you
are logged in. Choosing your own passphrase issues the app's own 12 words once (if it had none); a
passphrase equal to your Harbor password unlocks at login, any other one must be typed after each
reboot. Switching back to Harbor's own key removes the app's own words. The data is never re-encrypted —
only the key that opens it is wrapped anew, so it takes a second.

**Check a passphrase or your recovery key** (decision 233). No key changes; Harbor only answers. (Typing your
Harbor recovery key right also stops the reminder on Home.)
- App details → *Check passphrase…*, or `harbor passphrase <app> --check`: does this passphrase, the app's own
  12 words or your Harbor recovery key open the app? It works while the app is locked, too.
- Settings → Recovery key → *Check my paper*, or `harbor recovery check`: are these 12 words your current
  Harbor recovery key, and which encrypted apps do they open? Case and spacing do not matter; a word that is
  not on the list is named by its position, so a misspelling is easy to find.
- After ten wrong answers in ten minutes Harbor waits before checking again.
- An app with its own passphrase keeps running across Harbor restarts but locks at every reboot: check its
  paper before you need it.

**A drive you mounted yourself** (in `/etc/fstab`, not with Harbor) may belong to somebody else. Harbor then says *Harbor
may not write to this drive*. Give Harbor its own folder there; nothing else on the drive changes:

```sh
sudo install -d -o harbor -g harbor /mnt/photos/harbor-apps
```

CLI: `harbor install <package>` installs sealed in the Harbor data folder with Harbor's own key, exactly
like the console's **Local** (decision 130; `--unencrypted` for plain Docker volumes), and
`harbor install <package> --location /mnt/photos --passphrase-stdin < passphrase.txt`
puts it on a drive (`harbor storage` lists the places; omit the passphrase for no custom passphrase), `harbor lock <app>` / `harbor unlock <app>`, `harbor found-apps`,
`harbor adopt <home-folder>`.
## 4b. Settings in the console (for people who do not use a terminal)

**Settings** is one list (since 0.59.0). Click a row to open its page; *‹ Settings* on top goes back. The grey words on the
right say how it is now, for example the time of the last backup or the free space.

| Row | What you can do |
|---|---|
| You: **Account** | change the administrator password (every other logged-in browser or CLI is signed out, and every token ends); *Remember this browser* (30-day session), *Where you are logged in*, *Log out*, *Log out everywhere else*; *Name on Home* sets the greeting name Home shows ("Good evening, Carlos") — the login name stays the credential, clearing it falls back to the login name |
| Account: two-factor login | turn on a 6-digit authenticator code at login (QR code or typed key; asks for your password first); turn off with the password; lost the app? on the machine: `sudo /opt/harbor/bin/harbor account totp reset --local --config /etc/harbor/harbor.json` |
| Account: password again | Harbor asks for your password again (and the two-factor code, if it is on) before anything that can change the whole machine: opening the terminal, *Restart* / *Shut down*, adding your own package or repository, *Uninstall completely*, turning on two-factor login. One answer lasts ten minutes in that browser. The `harbor` command on the machine itself is not asked, except to turn on two-factor login |
| You: **Recovery key** | the 12 words that open your encrypted apps and backups when this machine dies: *Check my paper* says if yours are right, *Make a new key* replaces them; *Show my words* is there until you confirm that you wrote them down |
| You: **Look** | Harbor in *Auto* (follows the device), *Light* or *Dark*; the picture behind it: *Plain Harbor* (none), *A new one every day*, or *Your own picture* (PNG/JPEG/WebP up to 6 MB); where new pictures come from and how often: Harbor itself fetches them from Wikimedia Commons or Bing (no account) or from your favourite subreddits (needs a free Reddit "script" app key; the page walks you through it). The picture and its credit show on Home; the other pages show it blurred and faint, so their words stay readable. *Get new pictures* off: Harbor asks nobody. *Easier to read over pictures* sets how solid the windows are, per browser. Harbor downloads pictures over https only and never from an address on this machine or your home network, not even when a site redirects there. |
| Your data: **Backups** | which apps are copied, when and to where; add a place for the copies; restore (section 4g) |
| Your data: **Disks** | every disk with its free space; mount, eject or format a removable drive; what happens *When you plug in a drive*; apps *Found on a drive*; the space each app uses; *Folders of your own* that apps use, the Harbor data folder (`/srv/harbor`, where Harbor may create folders for you), and a folder browser with *Create folder here* |
| Help: **Help and guide** | this guide, for the version you run (it opens on GitHub), the same guide as plain text from your own machine for when there is no internet, and where to ask a question or report a problem |
| Help: **About Harbor** | the version, the licence, the source code, the installation ID, and what Harbor protects and what it does not (also at the end of *Help and guide*) |
| This machine: **Machine and updates** | how busy the machine is, *Update Harbor to x.y.z* when a release is out, *Update new apps by itself* (the default for apps you install later), the machine's name (shown in the browser tab too) and what it runs on, the tools behind Harbor (section 6), *Restart* and *Shut down* (each asks first) |
| This machine: **Messages to your phone** | where Harbor sends its notifications: email, ntfy or a webhook, up to five places. A click on a place changes or removes it; *Send a test* tries them all (see *Notifications* below) |
| This machine: **VPN and private links** | send apps through a VPN or keep them offline, and see which apps talk to each other |
| For experts: **Scripts and AI agents** | tokens for programs that use Harbor: *Make a token*, see what each may do and when it was last used, *Take back* (section 4) |
| For experts: **Terminal and commands** | a **terminal** on the machine (shell of the Harbor service account: `docker`, `harbor …`), the SSH forwarding lines with copy buttons, and the CLI equivalents. An open terminal closes when its session ends: logging out, *Log out everywhere else* in another browser, a password change (every other session) or the session expiring |
| For experts: **Logs** | Harbor's own log (systemd journal) and each app's container logs: choose *From* and *How many lines*, then *Refresh* or *Copy* |
| For experts: **Developer mode** | a switch: lets your own packages ask for full control of this machine. Harbor asks for your password first |

How people reach your apps is not in Settings any more: it is all under **Who can open my apps**. Click the name of a card
to open its page.

| Page | What you can do |
|---|---|
| **At home** | **secure addresses** on your home network: whether other devices at home can open Harbor and the apps (and the one command that turns it on), and the switch *Secure addresses (https)* for Harbor and every app (`https://harbor.local/` with no warning once each device trusts the one Harbor certificate). The page says whether *this* browser already trusts it, and each device (iPhone and iPad, Android, Mac, Windows, Linux) has a row with its steps. Once a browser trusts the certificate, opening `http://harbor.local/` moves to `https://harbor.local/` by itself (Harbor checks the browser really trusts it first, so an untrusted device stays on http with no warning page). To stay on plain http in one tab anyway, add `?skiphttps` to the address (`http://harbor.local/?skiphttps`); `?skiphttps=false` undoes it. Apps open with the same scheme as the console: from an http console their plain http address, from https their secure one. The certificate can only vouch for this machine's `.local` names, its own name and private addresses — never another website. A certificate from Harbor 0.30 or older could vouch for any site: the page then says so and offers *Replace certificate…* (`harbor network replace-ca`); trust the new one once per device afterwards. Harbor answers its console names only to devices on your own network, even when a public domain is published |
| **Tailscale** | connect this machine to your Tailscale tailnet by clicking *Log in with Tailscale* (opens the approval page) or by pasting an auth key; see the name of this machine; *Open Harbor itself with Tailscale*; *Every app, new ones too* (see §6a); one switch per app (*Select all* / *Select none*, then review and apply in one go); *Disconnect from Tailscale…*. *Technical details* shows the tailnet addresses and when the key of this machine expires; a notification warns two weeks before (after that date the machine leaves the tailnet until you log in again). The auth key you used is single-use and is not stored |
| **Internet** | *Add a domain*; your domains, each with its app and how it stands (*Works*, *Does not point here*, …); the address they must point to; and *Who may come in*. A domain opens its own window: where it points, its certificate, the DNS record to make, *Check now*, the app that opens there, and *Remove the address…* or *Remove the domain* |
| **Internet → Who may come in** | who may come in from the internet: everybody, or only the addresses on your list (section 6a) |

Old addresses still work: bookmarks and links in old messages lead to the new page.

The same actions exist as commands: `harbor account set-password`, `harbor account name [name]` (show or set the Home greeting name; empty clears it), `harbor account sessions` (where you are logged in) and `harbor account logout-others`, `harbor tokens create|list|revoke`, `harbor tailscale login [--authkey-stdin]`, `harbor tailscale logout`, `harbor tailscale every-app [on|off]`, `harbor network https` / `harbor network https on|off` / `harbor network ca`, `harbor storage`, `harbor domains [add|check|forget]`, `harbor purge`.

Search everything with **⌘K / Ctrl+K** (or `/`), or the search field on top of the page on a phone. The results come in
three groups: your apps (Enter opens them), the App Store (Enter shows the app's page) and the pages, with those of Settings
and of *Who can open my apps*. The best result is on top. Common words work too: *wifi*, *password*,
*disk* or *restore* find the right page, the old names (*Platform*, *Storage*, *Remote access*) too, and a small typing mistake still finds
what is close.

When Harbor does not answer, the console says *Harbor is not answering. Trying again…* and keeps what it shows. The line
goes away by itself when Harbor is back. After a restart or an update you started there, it says that instead.

### Notifications

Email (Settings → Messages to your phone → *Add email…*): when you give the mail server a user and password,
Harbor sends them only inside TLS, either *secure* (implicit TLS, usually port 465) or STARTTLS that the
server offers on 587. A server that offers neither gets no password and the test says so. The from and to
addresses are one line each.

CLI: `harbor notifications channels` lists where Harbor sends them. `harbor notifications channels add ntfy <topic>`,
`add webhook <address>` or `add email <to> --smtp <host:port> --from <address>` adds one; the token, signing secret or mail password
comes from `--secret-stdin` or `--secret-file`, never from the command line. `… channels test` tries them all.

**Notifications** in the main menu (*Alerts* on a phone) collects updates, warnings and failures. The number on it is
what you have not read. What is new stands first, the rest under *Earlier*. A row says when it happened and has a button
for what helps; its name marks it read and opens the app or the page it is about. Each row has a **×** to
dismiss it, and **Clear all** clears the list; **Mark all read** takes the number away without deleting anything.
**Also on my phone** leads to Settings → Messages to your phone. Dismissing deletes the row outright — a one-shot event (a failed
install) is gone for good, while a row for a problem that still exists (a missing drive) comes back
on the next check, because the condition is still true.

Two warnings to know. *A part of … is not working*: an app can be several programs (its page, a
database, a cache), and one of them has been down or restarting for five minutes; the message names it
and says what to do. *… is 90% full*: one row for each disk that fills up, for the system disk and for every
disk that holds an app, a folder you gave an app or a backup place, with the name it has in
Settings → Disks and what is on it.

Each notification brings its own button: *Harbor x.y.z is available* → **Install now** (opens Machine
and updates with the update's confirm; it says *Installing…* while that update runs), an app update → **Update now** (the usual review), a failed backup →
**Back up now** and **Open Backups**, a drive or full disk → **Open Disks**, an app that stopped
answering → **Open app**, a channel that failed → **Check channels**.

### 4c. Make it yours: arrange and customise the launcher

**Reading Home** (since 0.59.0):

- **Under your name**: how busy the processor and the memory are, and the free space of every disk: the system disk, other
  disks in the machine, connected drives and network shares. Yellow is *Filling up* (over 75%), red is *Almost full* (over
  90%). With many disks you see the fullest ones and a link to the others. Click a number for more. When Docker is offline,
  it says so here. On a phone, the arrow beside your name folds the numbers away; they are back when you reload the page.
- **_3 apps need you_** shows only when something is wrong: an app that failed or does not answer, a missing drive, an
  address that does not work. It opens a list that says what is wrong, with a button to the right place. **_2 updates_**
  opens the list of updates, with *Update*, checkboxes to pick several (*Update selected*) and *Update all*.
- **A question gets one line** above the icons: a program that asks for a change, a drive, your recovery words.
- **The icons**: your spaces first (a folder with small icons), then your other apps, then *Add app*. An app that runs
  well shows only its name. Any other state is written under it, and a stopped app is grey. A red dot on a folder: an app
  inside needs you.
- **⋯** at the top right has *New space* and *Arrange*.

- **The menu of an app** (since 0.59.0): right click its icon, or press and hold it on a phone or tablet. It has *Open*, *Start*,
  *Stop*, *Restart*, *Move to a space*, *Hide from Home* and *App settings*. With the mouse, a small **⋯** on the icon opens it too.
  On the keyboard, use the menu key or that **⋯**.
- **App settings**: see [the settings of an app](#the-settings-of-an-app-since-0590) below.
- **Arrange**: drag an icon with the mouse, or press and hold it on a phone and then move your finger, and drop it where you want it. *⋯ → Arrange* (top right of Home) turns on a jiggle mode where the arrow keys also move the focused app; *Done* or Esc leaves it. The order is saved on the machine, so every device sees the same home screen.
- **Name and icon** (in the app's settings): give the app the name you use for it ("Photos" instead of "Immich") and pick an icon: the app's own, an emoji or two letters on a colour, or a picture of yours (≤ 1 MB). Also shown in search and in progress messages.
- **Hide from Home** (in the app's menu, or *Show on Home* in its settings): helpers without a page of their own (an MCP gateway, a
  document server) leave the launcher; Home shows a quiet *N hidden apps* to reach them, and they stay in
  the App Store, *Who can open my apps*, `harbor list` and notifications. A package can suggest it
  (`presentation.hideFromHome`); your choice wins. API-only apps have no *Open* button, only addresses.
- **Wallpaper**: a new Harbor starts with the flat *Harbor* look and downloads no picture. Choose *A new picture every
  day* in the setup wizard, or *A new one every day* in Settings → Look, and Harbor gets a new picture every day (Wikimedia Commons
  unless you pick another source; credit on Home); offline it keeps the last picture or flat Harbor. The other backgrounds are *Plain Harbor* (light or dark,
  with the theme) and your own picture; the old Dusk/Forest/Plain presets are gone (a browser that had one
  shows the picture).
- CLI: `harbor look <app> --name Photos --glyph 📷 --color #3366ff`, `harbor look <app> --hide` / `--show`, `harbor look <app> --reset`; `harbor wallpaper`, `harbor wallpaper set --on --source wikimedia|bing|reddit [--subreddits a,b] [--every 24] [--reddit-client-id ID --reddit-secret-stdin]`, `harbor wallpaper next`; `harbor power restart|shutdown`.
- **Restart / Shut down** work because bootstrap installs a small polkit rule that lets the Harbor service account ask the system for exactly those two actions. On an installation bootstrapped before v0.5.0, run `sudo /opt/harbor/bin/harbor bootstrap --yes` once to add it; Settings tells you when it is missing. While an app is being changed (an install, an update, a backup), both are refused with the app's name: wait until it is done, or choose **Restart anyway** / **Shut down anyway** (`--anyway`) when it looks stuck.

### The settings of an app (since 0.59.0)

*App settings* in the app's menu opens one window. It keeps its size, and each row opens a page in it; *‹* or Esc goes back. A
row says how things are now, so often you need no click. A row that means nothing for this app is not there.

| Group | Rows |
|---|---|
| **Who can open it** | *At home*, *Tailscale*, *Internet*, *Harbor password* and open ports. They open one page: every address, *Add an address…*, *Manage…*, and the switch for Tailscale |
| **Its data** | *Backups* (on or off, the time, the places, *Back up now*, going back to an earlier day), *Encrypted* (encrypt, lock, the passphrase, moving to another disk), *Space used* |
| **The app** | *Options* (what the app itself lets you set), *Saved passwords*, *Updates*, *CPU and memory*, *Graphics card*, *Way out to the internet*, *Works with* (linked apps) |
| **On Home** | *Name and icon*, *Space*, *Show on Home* |
| **More** | *Technical details*, *Remove this app…* |

*Open*, *Start*, *Restart* and *Stop* are at the top. What blocks the app (a missing drive, a lock, a failed change) stands
above the rows, with the button that settles it. Amber words ask for your attention. Every change to the app still shows its review first.

### Spaces: group apps, optionally on one shared network (since 0.46.0)

- **Home → ⋯ → New space** asks two things: the name of the space ("Media"), then its apps. With many apps, a search box
  finds them. You can also make the space without apps and add them later. Home then shows each space as a
  folder before your other apps. Click the folder to see its apps; Esc or a click outside closes it. *Add app* in the
  folder puts more apps in. An app is in at most one space: picking it for another space moves it.
- **Space settings** (since 0.59.0), a button in the open folder: the name, the apps (**−** takes one out, *Add apps* puts
  more in), the connection for all apps of the space (below), and *Delete this space* (its apps stay installed). When a
  change restarts an app, or opens one up, the page says which one before you press the button.
- **Drag and drop** (since 0.49.0): drag an app's icon onto a folder to move it there. To take it out, open the
  folder and drag the app out of its window (or use **Space settings**). The app's menu does the same: *Move to a space*. The folder under the pointer lights up; near the top or
  bottom of the window the page scrolls by itself. Esc puts a lifted icon back. On a phone, press and hold an icon, then move your finger: the menu goes away and the icon follows. When the space
  has a shared network, or decides the connection of its apps, Harbor first says what the move does and asks. Inside a folder, icons
  can be arranged like on Home.
- A space is **grouping only** unless you turn on **Talk to each other** in its settings (for a new space: *Share a network*, under *Advanced*). Then every service of every app in the space
  joins one private network (no internet route, nothing published) and the apps reach each other by name:
  `<app>` for the app's main page and `<app>-<service>` for each of its services, e.g. `http://erpnext:8080`,
  `erpnext-db`. **Space settings → Addresses** lists every app of the space with its address and a copy button (other
  names fold under *Other names*), ready to paste into the other app (Open WebUI → its MCP server URL). The app's own
  settings (*Space*) show the same address. Ports are the app's own ports inside its container, not the ones on
  this machine.
- **Sharing is not isolated, on purpose.** Every service, databases included, can reach every other one, and
  Harbor's app login does not apply between them (each app's own login still does). Harbor shows this
  warning before it turns it on. Use it only for apps you trust with each other's data. An offline app in a
  shared space still reaches its peers there (like a link), so a peer with internet access could act for it.
- Harbor refuses a shared space where two apps would answer to one name, or where an app's name equals a service
  name inside another app (e.g. an app called `db`): put that app in another space or keep the space unshared.
- Turning sharing on or off, or moving an app, attaches or detaches the running containers live (nothing restarts).
- **One connection setting for the whole space** (since 0.59.0). A space can decide two more things for all its apps, and
  for every app you add later:

  | Setting | Each app chooses (the default) | The space decides |
  |---|---|---|
  | **Way out to the internet** | what you set on each app | *Direct*, *Through the VPN* or *Offline* |
  | **Open with Tailscale** | what you set on each app | *On*: every app gets a Tailscale address. *Off*: none has one |

  - Harbor first says which apps change, which ones restart for a few seconds, and which ones cannot follow and why. It
    asks for a yes when an app would reach more of the internet than now (from *Offline* to the VPN, or to
    direct), or when your Tailscale devices could open an app they cannot open now.
  - While the space decides, the app's settings say so, and the setting cannot be changed there (`SPACE_DECIDES`). Your own
    choice for the app is kept. It comes back when you set the space to *Each app chooses*, take the app out, or delete the
    space.
  - The stricter setting wins. *Send every app through the VPN* also covers a space that says *Direct*. An app that only
    works through the VPN is never direct. An app that comes without internet access stays without it. To change that, take
    it out of the space, choose in its settings, and put it back.
  - *Open with Tailscale: Off* also takes down a Tailscale address that is the app's main address. It comes back as the main
    address later, but its port number can be a new one.
  - Domains stay a choice per app. Whether apps open at home is one switch for the whole Harbor.
- CLI: `harbor spaces`, `harbor spaces create Productivity --app erpnext --app open-webui`,
  `harbor spaces add|remove <space> <app…>`, `harbor spaces share <space>` (asks; `--yes` skips the question),
  `harbor spaces unshare <space>`, `harbor spaces rename <space> <name>`, `harbor spaces delete <space>`,
  `harbor spaces internet <space> each|direct|vpn|offline`, `harbor spaces tailscale <space> each|on|off`. They say what
  changes and ask when an app restarts or opens up; `--yes` skips the question.

Two things still need root on the machine, once: installing Tailscale (`bootstrap --with-tailscale`) and the public proxy (`bootstrap --with-public-proxy`). Settings shows the exact command when they are missing.

### If "Log in with Tailscale" says Harbor is not allowed to operate Tailscale

Disconnecting from the tailnet (`tailscale logout`) used to wipe the permission bootstrap gave the Harbor service account. Since v0.7.0 Harbor restores it by itself (a small root oneshot unit it may start). On an installation bootstrapped before that, run once: `sudo /opt/harbor/bin/harbor bootstrap --yes --with-tailscale`.

## 4d. Your own apps and updates

**Finding an app** (since 0.59.0): the App Store has one search box and, beside the apps, the **types** (*Photos*, *Money*,
*Notes*…), each with its number of apps. Three filters go with it: **Show** (*Not installed*, *Installed*, *With an update*, and
*Your own apps* when you added any), **Login** and **Download** (how much it downloads). On a phone, the types are a row and the rest is
behind *Filter*. Click an app to read about it and install it. `harbor catalog` lists the same apps in a terminal.

- **Your own apps** (App Store → *Your own apps*, top right; its own page since 0.59.0): the apps that follow a repository, the apps you added from a zip file, and the button *Add an app*.
- **Upload a package**: *Your own apps* → *Add an app* → the zip file (or `harbor packages add my-app.zip`; the command also takes the folder itself). A package is a zip with `manifest.yaml`, `compose.yaml`, optionally `README.md`, an icon and screenshots; see [DEVELOPER_PACKAGES.md](DEVELOPER_PACKAGES.md) for the template. Harbor validates it, pins the images by digest, and lists it under *From a zip file* (and in the App Store, where *Show → Your own apps* finds it). Install it like any other app. Start a new one with `harbor packages init <folder>` (a small app that works, to change into yours). Check a folder before you zip or push it with `harbor packages validate <folder>`: an error names the file, the line and the column. Both work offline, without a login. `harbor packages try <folder>` runs the app on the Docker of the computer you are on, without Harbor, and removes it at Ctrl+C.
- **Add an app from GitHub**: *Your own apps* → *Add an app*, which opens on *GitHub* → *Sign in with GitHub*. Approve *Harbor App Manager* on GitHub, check that the next page shows the same code as your Harbor, and press *Connect* (a different code, or none: close the page, somebody else started that sign-in); the browser comes back to Harbor (on a public address, press *Back to Harbor*). Then pick the repository (type to find it; the list shows only those with a `harbor/` folder at the top of the default branch, untick *Only Harbor apps* for an app in a subfolder or on another branch), the branch and *Redeploy on commit*, and press *Next* to install. Repository missing? *Choose repositories on GitHub*. You can add several accounts. If getharbor.app cannot be reached, Harbor shows a code to type on GitHub instead. getharbor.app receives your Harbor's address and passes your sign-in on sealed, so only your Harbor can open it. From the terminal: `harbor github sign-in [--code]`, `harbor github repos|branches|check`, `harbor sources add <url> --github <login>`.
- **Add an app from another git host**: *Your own apps* → *Add an app* → *Other git host* (or `harbor sources add https://github.com/you/your-app [--branch main] [--path apps/x] [--auto-redeploy]`). The repository keeps the package in a `harbor/` folder and may build its services from its own Dockerfile ([DEVELOPER_PACKAGES.md §7](DEVELOPER_PACKAGES.md)). Harbor checks the branch every 15 minutes; a new commit becomes an update, deployed by itself if *Redeploy on commit* is on.
- **From a repository** (the list on *Your own apps*, or `harbor sources`; new look in 0.59.0): one row per app, with what it follows, how Harbor signs in, and its state in words: *Up to date*, *A new commit* (press **Update**), *The new commit does not work* or *Harbor cannot read it*, with the reason. With many rows a search box appears.
  - **New commits**: *Ask me* (a new commit waits as an update) or *Install by itself* (`harbor sources redeploy <app> on`). If the new version does not start, Harbor goes back to the old one. An app you stopped is left alone.
  - The **⋯** menu: *Check for a new commit* (`harbor sources check <app>`), *Change the branch…*, *Change the sign-in…*, and *Stop following…* (`harbor sources remove <app>`), which asks first. The app and its data stay; only the link to the repository and its stored token go.
  - **From a token to your GitHub sign-in**: when apps from GitHub still use a pasted token, a line above the list offers to switch them all (sign in to GitHub first, if you have not). Harbor tries each repository with your account. One that GitHub refuses keeps its token and is named with the reason: usually the Harbor App Manager has no access to it yet. For one app: *Change the sign-in…* (`harbor sources account <app> <login>`). Tokens stay possible, for GitHub and for every other git host: *Keep the tokens* hides the line in this browser.
- **Private repositories** (0.50.0): give an access token when you add it, in the *Access token* field (or `harbor sources add <url> --token-stdin < token.txt`; never on the command line). For GitHub make a *fine-grained personal access token* limited to that one repository with **Contents: read-only**. Harbor keeps it encrypted with this machine's key and never shows it again: the list only says *Pasted token* (SIGN-IN column *token*). When the token expires or is revoked, checks fail with *the repository refused the token*: the source shows it and Notifications says so once. Replace it under *Your own apps* → **⋯** → *Change the sign-in…* (`harbor sources token <app> --token-stdin`; Harbor tries it on the branch first and keeps a refused one out), or choose *No sign-in* there (`--clear`). *Stop following…* deletes the token too. To follow another branch (say, `main` after you merged the branch you tested), use *Your repositories* → **⋯** → *Change the branch…* (`harbor sources branch <app> <branch>`, 0.52.0): the sign-in and the *New commits* choice stay, Harbor fetches the branch first and changes nothing if it cannot read it, and a newer commit shows as an update. A branch whose newest commit is older than the one installed is refused (Harbor never moves an app back). After Harbor restarts, private repositories are checked again once you log in (the token is locked with the machine key until then, like backups).
- **Versions** (0.33.0): App Store cards and the app's page show the app's own version (*v0.12.0*), next to Harbor's package revision (*rev 3*, which only counts Harbor's releases of the package). `harbor list` has a VERSION column, `harbor catalog` too.
- **Update an app**: when a newer revision of its package exists (you uploaded one, or a newer official catalog arrived — see below), Home shows a small button (*2 updates*) and the app's tile gets a blue ↑, with the versions it moves between (*v0.11.3 → v0.12.0*); its App Store card and Store page say *Update available* and lead with an **Update** button (0.33.1). Press **Update**: the review says from which version to which, what is new, and what the update adds or asks for. Press **Update** there to go on. Ports and addresses stay. If the new version fails to start, Harbor starts the old one again and tells you. It cannot undo what the new version already changed in the app's data; only a backup made before the update can.
  - **Update this app by itself from now on**, in the review, turns on automatic updates for this app. It is saved when you press **Update**.
  - The review shows **Last backup** and offers **Back up first**. It is on by itself when the app can be backed up and has a backup place (*Backups* in its settings). Harbor then makes a backup and starts the update when that backup succeeded; Home and the app's page show it meanwhile, with *Do not update* to stop it.
  - If the backup fails, is skipped or is not complete, nothing is updated: Notifications says *… was not updated* and why. Press **Update** again to retry, or untick *Back up first* to go on without one. A restart of Harbor during that backup stops the update too.
  - **Several at once** (0.59.5): tick the apps in Notifications or in the list behind *2 updates* on Home and press **Update selected**, or press **Update all**. The App Store has **Update all** too (0.60.1), under **Show** → *With an update*: it updates the apps on that list. They join the queue in one go. An app that asks for something new (a permission, a value) is not updated, and the page says which and why: update that one on its own.
  - **Downloads run side by side** (0.59.5): while one app is updated, Harbor downloads the new versions of the next three. Apps still change one at a time. An app keeps running until its new version is on this machine; if the download fails, the app is not touched.
  - *Update selected* and *Update all* back up first every app that has a backup place. An update that waits in the queue behind other work of the same app is not backed up first; the dialog says so.
  - CLI: `harbor updates` (or the UPDATE column of `harbor list`), `harbor updates all`, `harbor updates only <name> <name>…`, `harbor update <name>` (backs up first when it can; `--no-backup` skips it; it ends with an error when the backup did not succeed), `harbor updates cancel <name>` (*Do not update*).
- **Automatic updates** (the app's settings → *Updates* → *Update by itself*; off by default; Settings → Machine and updates sets the default for new installs): Harbor updates the app by itself when a new version arrives. An app you stopped is left alone: it stays stopped and updates after you start it again. If the app backs up somewhere (*Backups* in its settings), Harbor makes a fresh backup first and only then updates, so a new version that changes the app's data can still be undone by restoring that backup. If the backup fails, the update waits (notification *… was not updated automatically*, with the reason) and Harbor tries again a few hours later; *Update now* opens the review, where you choose whether to back up first. A finished automatic update says so in Notifications (*… was updated automatically*); after a failed one Harbor starts the old version again and reports it, and Harbor does not try that version again (even after a restart) until a newer one arrives.
- **Remove an uploaded package**: from its App Store page once no app installed from it exists (`harbor packages remove <id>`).

### Where the built-in apps come from (the official catalog)

- The built-in apps live in their own repository, [harbor-apps](https://github.com/carlosalaniz/harbor-apps).
  Each change there is published as a new catalog on that repository's GitHub releases. Harbor downloads
  it over HTTPS from GitHub, the same way it downloads its own updates. Since 0.32.0 (decision 168) it only
  uses a catalog signed with Harbor's release key (`catalog.json.sig`, the same key that signs Harbor
  releases): an unsigned or badly signed one is refused ("refusing the app catalog …" under *App catalog
  from …* and in `harbor catalog status`) and the box keeps the catalog it has. It only
  uses a catalog that arrived complete (its archive matches the checksum in its `catalog.json`), whose
  apps all validate, that is newer than the one it has, and that is not dated more than a day ahead of
  the machine's clock. Anything else is ignored and the current catalog stays. If a downloaded catalog
  on disk is damaged later, Harbor sets it aside and uses the catalog it shipped with until a good one
  arrives.
- **The official apps follow their projects' releases** (0.33.0): every day the catalog repository looks for newer
  releases of each app, moves the app to the newest one and tests the install first (it installs the
  current version, updates it, checks it stays healthy and that its page opens without errors, then installs the new
  version from nothing). A release is taken after two days, or after seven for an app with extra permissions. Small updates
  (patch and minor) are published on their own; bigger ones (a new major version, or 0.x minor ones such as
  Open WebUI 0.11 → 0.12) wait for a person to review the project's upgrade notes. Databases inside an app stay on
  their major version. The app's page says *install tested*, with the date and the Harbor version when known. That means it installs and
  starts. Its features are not checked.
- **New apps and app updates arrive on their own.** Harbor looks a minute after it starts and then every
  hour (0.30.0; it was 6 hours), and an open App Store picks a new catalog up within minutes. To look now:
  the refresh icon next to *App catalog from …* under the App Store title, or `harbor catalog refresh`.
  No restart is needed, and running apps are not touched.
- **What happens to installed apps**: a newer version shows up like any update (the *updates available*
  card and the blue ↑). If an app has *Update this app automatically* on, Harbor updates it by itself,
  with the usual automatic rollback. Before 0.28.0 that only happened after a Harbor upgrade; now it can
  happen any day a new catalog arrives. Leave it off for apps you want to update by hand.
- **"needs Harbor x.y.z or newer"**: an app that needs a newer Harbor is listed but cannot be installed,
  restored from a backup, or updated, until you update Harbor (§4e). Copies you already run keep working
  and keep their icon. It means the app's author says this version of the app needs Harbor x.y.z or
  newer (each app states it in its own package, and the catalog's checks prove it against that real
  Harbor release before publishing). Your Harbor would not understand the app yet.
- **Uploading your own app** (or adding a git source) that states a newer Harbor than yours is refused
  with the same "needs Harbor x.y.z or newer" message (Harbor 0.28.2 and newer; 0.28.0 and 0.28.1 refuse
  such a package as invalid instead, because they do not know the field). Update Harbor, then add it again.
- **An update or install you reviewed just before a new catalog arrived** fails with `PLAN_STALE`
  ("The app catalog changed since this plan was made"): nothing was changed. Review it again (§7).
- **Offline machines**: every Harbor release ships the latest catalog, so a machine without internet
  keeps the apps it came with. Updating Harbor brings a newer catalog too.
- **"Catalog updates are off"** (in the App Store, with no button) means this Harbor never downloads a
  catalog: the daemon config has `"catalog": { "url": null }`. To turn downloads off on purpose, add that
  to `/etc/harbor/harbor.json` and restart Harbor (`sudo systemctl restart harbor`); remove it to turn
  them back on. Upgrades keep your config file.
- **Your own app with the same id**: if you uploaded an app and the official catalog later adds one with
  the same id, yours stays in charge of that id. Remove your package to get the official one.
- `harbor catalog status` prints the catalog's date, where it came from (*downloaded* or *bundled with
  this Harbor*), and the last check with its error, if any. The last check is forgotten when Harbor
  restarts ("Not checked since the daemon started"). The App Store line shows the same thing: when the
  last check (automatic or yours) failed it says **Last check failed: …**, plus *· checked 5 min ago*.
- Exit codes: `harbor catalog status` exits 0. `harbor catalog refresh` exits 0 for *Up to date*,
  *New apps and updates loaded*, and when catalog updates are off (it prints the off line once; nothing
  was checked — `--json` shows `"source": null`); it exits 1 when the check failed.

### Apps that ask for permissions (VPN servers)

A few apps need more than a normal app: a VPN server such as **WireGuard** creates network tunnels and opens a
UDP port on your machine. Harbor lets an app ask for only a short, fixed list (decision 163):

| The review says | What it lets the app do |
|---|---|
| Change network settings inside the app (NET_ADMIN) | create tunnels, routes and firewall rules in its own network |
| Use this machine's tunnel device | open `/dev/net/tun` (OpenVPN-style servers) |
| Pass traffic between networks inside the app | IP forwarding, so VPN clients reach your home network |
| Port: UDP 51820 on every network | the tunnel port, open on every network of this machine (not only this one) |
| Port: TCP 445 on every network | the port of a file server, for Network Drive (since 0.60.0). Your home network and Tailscale reach it. Do not forward it on your router |
| Use this machine's graphics card (GPU) | use the graphics card, for local AI apps such as Ollama (since 0.34.0; see *GPU (graphics cards)* below) |
| Run a web browser's own sandbox | create isolated namespaces inside the app's container, so a browser app (Crossbar, for example) can keep its sandbox on. Docker's default protection stays in place apart from four calls (`clone`, `unshare`, `setns`, `chroot`); the app's processes can then create user namespaces, which reach a little more of the kernel. Since 0.45.0. |
| Run virtual machines with this machine's hardware virtualization | open `/dev/kvm`, so a virtual machine app (Kali Linux, for example) runs at full speed. Nothing else on this machine. If `/dev/kvm` is missing, the review says so: turn on virtualization (Intel VT-x or AMD-V/SVM) in the machine's firmware settings. Since 0.53.0. |

The **Install** button stays off until you tick **Allow … to do this**. On the command line, add
`--accept-permissions` (`harbor --accept-permissions install wireguard`); `--yes` alone never accepts them.
An update that asks for a new permission, or opens a port the app did not have before, waits for you:
*Update all* and automatic updates skip it, and the review lists the new port next to the permissions.

**Reaching the VPN from outside.** Forward the UDP port on your router to this machine (the app's settings show
which), and tell the app your public IP or a domain when it asks for its host. Inside your home network it works
without that. Only one VPN server can use a port: Harbor refuses a second app, or anything else on the machine,
that wants the same one.

### One password in front of an app (since 0.41.0, one per app since 0.42.0)

Many apps have no login of their own: anyone who can reach their address can use them. Harbor can put its own login
page in front of any of them (decisions 194–195).

Since 0.58.0 a **new install** does this on its own when the app has no login, when its login is off at first, or when
its package does not say. The install page tells you why, and Harbor shows the password once when the install finishes.
Switch off **Ask for a Harbor password first** on the install page to leave the app open. Apps you already have are not changed.

To turn it on for an app you already have:

1. Open the app's settings → **Harbor password** → **Turn on…**.
2. Type a password, or press **Generate**, then **Apply** in the review.

You can also tick **Ask for a password first** when you add a domain. Harbor then makes the password and shows it once.

It is one password for the whole app. Every page of the app and every address (this machine, your network, Tailscale,
the internet) first shows a Harbor page that asks for it. A browser stays signed in for 30 days. Scripts can send it as
a basic-auth password (`curl -u any:<password> …`).

- **Show…** shows it again after you type your Harbor password.
- **Change…** sets a new one; every browser has to sign in again.
- **Turn off** opens the app again; Harbor keeps the password for next time.
- Some apps always have it (the package requires it, like Android); their password is made at install and shown
  once, and the app's settings show it again later. Some apps cannot have it, or keep one page open, because their own
  phone or desktop apps would stop syncing; the app's settings say so.
- **An app that had a different password per page before 0.42.0** keeps its main page's password. The others stop
  working at its next restart.
- Command line: `harbor app-login <app>` (status), `on` / `off`, `--generate` or `--password-stdin` for a new password,
  `--show` to print it. `harbor install <app> --app-password` turns it on at install, `--no-app-password` leaves the app open.

**Saved passwords** (Harbor 0.43.0, decision 199). Some apps keep a password Harbor generated viewable: the app's settings list it under *Saved passwords*, and **Show…** shows it after you type your Harbor password. Packages choose which values; any other generated value is still shown only once.

### Apps with full control of this machine, and developer mode (since 0.40.0)

A few apps cannot run without full control of this machine. **Android** (redroid) is one: it runs as a
*privileged* container and needs Android's binder driver in the kernel. Harbor gives these two permissions only to
apps from its own catalog, the way a phone only trusts its store (decision 193):

| The review says | What it lets the app do |
|---|---|
| Full control of this machine | everything: it could read, change or erase anything on this machine |
| Load Android's binder driver into this machine's kernel | Harbor loads `binder_linux` before the app starts, and again at every boot |

If the kernel has no binder driver, the review refuses with the command to add it (Ubuntu:
`sudo apt install linux-modules-extra-$(uname -r)`). Harbor never installs system packages itself.

**Developer mode** (Settings → Developer mode, or `harbor developer-mode on`) lets apps you upload or add from
git ask for these permissions too, for testing a package before it goes into the catalog. It asks for your
password, and a yellow banner stays on every page while it is on. Turning it off stops nothing: apps already
installed keep running, the Developer mode card lists the ones with full control that are not from the catalog,
and Harbor refuses to update or reinstall them until you turn it on again or remove them.

### GPU (graphics cards)

Local AI apps (Ollama, Open WebUI with its bundled Ollama, and ComfyUI for images) run much faster on a graphics card. Such an app
asks for the **gpu** permission (decision 179, Harbor 0.34.0 and later). Harbor checks the machine and the review
says what the app gets:

| This machine has | The app gets | The review / the app's settings say |
|---|---|---|
| An NVIDIA card **and** the NVIDIA container toolkit | the card (all NVIDIA cards, for computing: CUDA and `nvidia-smi`) | "Use the NVIDIA GeForce RTX 3090 (GPU)…", *Graphics card: … (driver 595.99.02, in use)* |
| An NVIDIA card with **no driver** running | nothing yet: it runs on the CPU | "…the NVIDIA driver is not running…" (since 0.34.1) |
| An NVIDIA driver **updated but not rebooted** | nothing new: an app already on the card keeps it until it restarts, others run on the CPU | "…the machine has not restarted since the NVIDIA driver update (… installed, … running)…" (since 0.34.1) |
| An NVIDIA driver **older than 525**, with the toolkit | the card, with a note: apps built on CUDA 12 or newer (like Ollama) cannot use it | "…the NVIDIA driver is older than 525…" (since 0.34.1) |
| Intel or AMD graphics | its render device only (`/dev/dri/renderD…`), not the display | "Use Intel graphics…" |
| An NVIDIA card **without** the toolkit | nothing yet: it runs on the CPU | "…the NVIDIA container toolkit is not installed…" |
| An NVIDIA card, the toolkit installed, Docker **not restarted** since | nothing yet: it runs on the CPU | "…Docker has not restarted since the NVIDIA container toolkit was installed…" |
| No graphics card | nothing: it runs on the CPU | "No usable graphics card found…" |

When Intel or AMD graphics sit next to an NVIDIA card Harbor cannot use yet, the app uses the Intel/AMD graphics
and every screen also names the NVIDIA card and what to do for it. You allow the permission even on a machine
without a card: a card added later is then used without a new question. *Settings → Machine and updates → Graphics card*,
`harbor inspect <app>` and `harbor gpu` show what Harbor found. Using such an app from a drive asks the same
question (*Settings → Disks → Use it here…*: tick *Allow … to do this*; CLI: `harbor adopt <home> --accept-permissions`;
`harbor found-apps` lists the permissions).

**Drivers: Harbor checks, you install** (decision 181). Harbor never installs, updates or removes the NVIDIA
driver: it is part of the operating system (kernel modules rebuilt for every kernel, Secure Boot keys, a reboot), and
the card may also drive this machine's screen. It only reads what is there and says what to do, in this order:

- *the NVIDIA driver is not running*: the card is in the machine but no driver is loaded. Install Ubuntu's
  recommended one with `sudo ubuntu-drivers install`, then restart the machine. With Secure Boot on, Ubuntu asks
  you to set a password for the driver's key during the install and to enroll it (*Enroll MOK*) on the blue screen
  at the next boot; skip that and the driver stays blocked.
- *the NVIDIA driver is installed but not running*: its files are there, its kernel module is not loaded. Restart
  the machine. If it still says so, Secure Boot is likely refusing the module: enroll its key (`sudo
  update-secureboot-policy --enroll-key`, then *Enroll MOK* at the next boot) or switch to Ubuntu's signed prebuilt
  modules (`sudo ubuntu-drivers install` picks them where they exist).
- A card handed to a virtual machine (bound to `vfio-pci` or `pci-stub`) is not this machine's: Harbor does not
  count it and gives no driver advice for it.
- *the machine has not restarted since the NVIDIA driver update*: apt installed a newer driver while the old one
  still runs (`nvidia-smi` says "Driver/library version mismatch"). Restart the machine. Until then an app already
  on the card keeps it (its page says *in use*); restarting that app first moves it to the CPU until the reboot.
- *the NVIDIA driver is older than 525*: a note, not a block. Apps still get the card (CUDA 11 images and video
  transcoding work on older drivers), but apps built on CUDA 12 or newer, like Ollama, cannot use it. If the card
  supports it, run `sudo ubuntu-drivers install` (or install a newer `nvidia-driver-<version>` package), then
  restart the machine. Some older cards (Kepler) stop at driver 470.

Check the driver with `nvidia-smi`: it names the card and the driver version. *Settings → Machine and updates → Graphics card*
and `harbor gpu` show the version Harbor found (`harbor gpu --json` also has the installed one, `libraryVersion`).
After the machine restarts, Docker restarts every app with the containers it had; restart an app that should use
the card (Restart in the app's menu) once its page says *found · restart the app to use it*.

**NVIDIA: install the container toolkit once** (Ubuntu 24.04; the driver must already work, see above). Harbor does
not do this for you: it adds NVIDIA's package repository and restarts Docker, which restarts every app.

```sh
curl -fsSL https://nvidia.github.io/libnvidia-container/gpgkey | sudo gpg --dearmor -o /usr/share/keyrings/nvidia-container-toolkit-keyring.gpg
curl -s -L https://nvidia.github.io/libnvidia-container/stable/deb/nvidia-container-toolkit.list | sed 's#deb https://#deb [signed-by=/usr/share/keyrings/nvidia-container-toolkit-keyring.gpg] https://#g' | sudo tee /etc/apt/sources.list.d/nvidia-container-toolkit.list
sudo apt-get update
sudo apt-get install -y nvidia-container-toolkit
sudo nvidia-ctk runtime configure --runtime=docker
sudo systemctl restart docker
```

Do not skip `systemctl restart docker`: Docker only notices the toolkit when it starts. Until then Harbor reports
*Docker has not restarted since the NVIDIA container toolkit was installed* and keeps the app on the CPU (an app
asking Docker for the card before that would fail to start). Then **restart the app** (the app's settings → Restart, or
`harbor restart <app>`): Harbor checks the machine again each time it prepares an app's containers (install,
Restart, update, changing its values), so the next Restart hands the card over. The app's settings say *found · restart
the app to use it* whenever the card found now differs from the one the app's containers have. Stop and Start reuse the same containers and do not. The app's settings then say
*Graphics card: NVIDIA … (in use)*. In Ollama, `ollama ps` shows `100% GPU` while a model answers.

Not yet: AMD ROCm (Ollama's `:rocm` image), choosing one card when there are several (an app gets all NVIDIA cards),
and limits on how much of a card an app uses.

### Values an app asks you for, and apps that talk to each other

- **A value only you have** (decision 125): some apps need something you already own — another
  service's access token, an SMTP password. The install page asks for each one the app needs (the ones it can do without are under *More options*); the
  value is kept like the secrets Harbor generates (a private file of that app, kept when you remove and
  reinstall it, deleted by *Uninstall completely*) and is never shown again — not in the console, the
  API, plans, logs or the queue. Change it later in the app's settings (*Saved passwords → Change…*).
  CLI: `harbor install <app> --secret <id>=@file` (or `<id>=-` to read stdin; on a terminal Harbor
  asks without echo), `harbor configure <app> --secret <id>=@file`. A value typed on the command line
  itself is refused (shell history).
- **Apps that talk to each other** (decision 126): apps are isolated from each other. An app that
  needs another one (an assistant that reads your documents app) declares a *link*; the install
  wizard asks which installed app provides it (*Talks privately to*; picked for you when there is only
  one). Harbor creates a private network for just these two — only the app that asked and the one
  service of the other app join it, never its database — with no route to the internet, and hands the
  app an address like `http://docs-link:3010`. The other app is not restarted. On that network the
  app's own services answer to no name and the other app only to that address, so neither can pose as
  the other's database or services (decision 171). Links made before 0.32.0 switch over by themselves
  when Harbor first starts after the upgrade: a short *link check* operation per app (actor
  `link-guard` in the daemon log) attaches both sides again with no restart and no new container, and
  each link drops for a moment. Should that check fail, the next Start, Restart, update, reinstall or
  link change of either app does the same. Data, ports and the address stay. The next time such an
  app is restarted or updated, Harbor may recreate its linked service once (like a Restart). The app's
  page shows
  its links (*Change*, *Link*, *Unlink* for optional ones) and, on the other app, who reaches it;
  **Settings → VPN and private links** lists every link on the machine. If you remove the providing app,
  the link is dropped and the app that used it shows *needs a provider* (Notifications, Home, its page) until
  you pick another one. Removing the app that asked drops the link too; Reinstall brings it back.
  CLI: `harbor install <app> --link <id>=<other-app>`, `harbor configure <app> --link <id>=<other-app>`
  (or `--unlink <id>`), `harbor links`.

### App settings (since 0.34.0)

Some apps have settings you can change without editing any file (decision 180), for example Ollama's
*Context length*, *Keep models loaded* or *Flash attention*. Each one has a default from the app's package.

- **At install**: the review has a collapsed **Options** section with every setting at its default. Open it,
  change what you want (a number shows its allowed range; a value outside it keeps *Install* greyed out) and
  install. Nothing to change? Leave it closed.
- **Later**: the app's settings → **Options** has every setting (*Reset to default* next to each one you changed);
  **Review** shows the plan ("Context length (tokens): 8192 → 16384") and **Apply** recreates the app with the new
  values. Data, ports and addresses stay.
- **What Harbor keeps**: only the values you changed. A setting you left at its default follows the package, so an
  update that changes a default changes it for you too. Your values are kept when you remove and reinstall the app,
  go with its backups (a restore puts back the values it had then) and are deleted by *Uninstall completely*. An
  app adopted from a drive on another machine starts at the defaults.
- **Updates**: a setting the new release adds starts at its default (the update review lets you pick another in
  *Options*); one it removes is dropped; a value it no longer allows goes back to the default. The review says
  which. Automatic updates do the same without asking.
- Settings are **not secrets**: they appear in plans, the app's events and logs. Passwords and tokens are asked as
  *values only you have* (above), never as settings.
- **CLI**: `harbor settings <app>` lists them (id, value, default, what is allowed; `--json` too);
  `harbor configure <app> --set context-length=16384` changes one (a default value removes your override);
  `harbor install <app> --set context-length=16384 --set flash-attention=on` chooses at install;
  `harbor update <app> --set parallel=2` for a setting the update adds; `harbor apply <plan> --set …` for a plan
  made with `harbor plan`. On/off settings take `on`/`off` (or `true`/`false`). A value that is not allowed is
  refused with `SETTING_INVALID` and what the setting accepts.

### CPU and memory (since 0.47.0)

One busy app (a document reader indexing a pile of PDFs, a photo library scanning faces) can take every CPU core and
slow everything else down. In the app's settings, **CPU and memory** says what the app may take; the page behind
it shows what it uses right now and sets, for each of its services:

- **CPU priority**: *Normal*, *Low* (gives way when other apps need the CPU) or *Background* (only the CPU others leave
  free). A low-priority app still runs at full speed while the machine is idle, so this is usually the right choice for
  an app that does heavy work in the background.
- **CPU limit**: none, or at most N cores, always (the app is slower even when nothing else runs).
- **Memory limit**: none, or at most so much memory. A service that needs more is stopped by the kernel and restarted,
  so leave room above what it uses.

Each one can also follow *the app's default* (some apps ship one). The review says how it applies: setting or
tightening a value applies at once to the running app with no restart; removing a limit or going back to normal
priority restarts the app once. A stopped app gets the new values when it next starts. The choice is kept across
Restart, updates, backups and restores.

From a terminal: `harbor limits <app>` shows them; `harbor limits <app> --priority background --cpus 2 --memory 4g`
changes them (`none` removes a limit, `default` follows the app again). `harbor configure <app>` takes the same three
flags.

**What every app gets** (since 0.58.0), with nothing to set:

- **Logs**: Harbor keeps the last 30 MB of the log of each part of an app; older lines go away. Before, a noisy app could
  fill the disk. If you told Docker to log somewhere else (the system journal, for example), that stays as it is.
- **Processes**: each part of an app may run 8192 processes and threads at once, far more than a normal app uses, so an app
  that goes wrong cannot take the whole machine down. An app with full control of the machine has no such limit.
- **Rights**: programs inside a newer app cannot get more rights than they started with. The author of the app decides
  when the app is ready for this.

An app you installed before 0.58.0 gets the first two when Harbor makes its containers again: with its next update, a
Restart, a Repair, or a changed setting that restarts it. Stop and Start, or restarting the machine, does not do it. To get
them now: `harbor restart <app>`.

### VPN and offline apps (since 0.36.0)

Every app has an **Internet access** choice (decision 184):

| Choice | What the app may open | Reached by people |
|---|---|---|
| **Direct** (the default) | anything, straight from this machine | as usual |
| **Through the VPN** | only through the VPN in Settings → VPN and private links; nothing while it is down | as usual |
| **Offline** | nothing: not the internet, not your network, not this machine, not other apps | as usual |

- **Settings → VPN and private links → Add VPN…**: paste (or choose) the WireGuard configuration file your VPN provider gives you
  (Mullvad, Proton VPN, IVPN, AirVPN and most others; pick one server and "all traffic"). Harbor shows whether it
  is connected; a click on the VPN shows its last handshake, server, tunnel address and DNS. There *Replace…* swaps the file and *Remove…* drops it.
  The private key stays on this machine, readable by root only (`/etc/harbor/egress/tunnel.conf`); Harbor never
  shows it again. A file with `PostUp`/`PreUp`/`PostDown`/`PreDown`, `Table`, `FwMark` or `SaveConfig` lines is
  refused (Harbor never runs commands from it): delete those lines.
- **One app**: its page → **Internet** → **Change…** → pick → **Review** → **Apply**. A running app restarts for
  a few seconds (its DNS setting is part of its containers); a stopped one changes when it next starts. *The app's default* follows what the package asks for again. At install, the install page's
  row **Way out to the internet** has the same choice.
- **Send every app through the VPN** (Settings → VPN and private links): every app set to Direct goes through the VPN too;
  offline apps stay offline. There are no exceptions while it is on.
- **All apps of a space**: a [space](#spaces-group-apps-optionally-on-one-shared-network-since-0460) can decide for its apps
  (since 0.59.0).
- **Kill switch**: an app that goes through the VPN never falls back to direct. While the VPN is not connected (or
  none is set up) it has no internet, and a notification says so after 5 minutes. Its DNS lookups go to the VPN's DNS
  server, through the tunnel, whatever resolver the app uses. Your own network (a NAS, a printer, the router) stays
  reachable from a VPN app; tailnet addresses do not (they would go into the tunnel).
- **A damaged file never opens an app up**: when Harbor cannot read your choice for an app, or its own copy of the app's
  package, the app keeps the access Harbor last knew (offline when it knew none), and a notification says so. For a lost
  choice: open the app's settings → **Way out to the internet** and choose again (the same one is fine).
- **A failed change put back**: when a change of internet access fails, Harbor puts the old choice back and reloads
  the rules. If that reload fails too, a notification says *The internet rules of your apps could not be reloaded* and
  Harbor retries on its own (after 30 seconds, then less often, at most every 15 minutes) until they load; the
  notification then goes away. Settings → VPN and private links shows the rules' state meanwhile.
- **What stays direct**: Harbor itself (updates, the catalog, Tailscale, Let's Encrypt) and image downloads for
  updates (Docker pulls them on the host), so offline and VPN apps still update.
- **Raw network access**: an app that is offline or goes through the VPN cannot build its own network packets, so
  some `ping` and network-scan tools inside it do not work. An app that already ran in one of these modes gets this
  the next time Harbor re-creates its containers (an update, a repair, a restart).
- **Apps that only go through the VPN** (since 0.48.0, decision 208; e.g. IP Lookup): the package says so, Direct is
  not offered (Offline is), and installing one waits until a VPN is set up.
- **Packages** may ask for a default (`network.internet`, e.g. *offline* for an app that never needs the internet);
  the install page says *This is what X asks for*. Your choice wins and is kept across updates; an update that changes the
  package's default moves only apps that follow it, and its review says so.
- The choice lives next to the app's settings: kept by remove/reinstall, carried by backups and restores, deleted by
  *Uninstall completely*.
- **CLI**: `harbor vpn` (status; `harbor vpn status --check` asks the tunnel now), `harbor vpn set provider.conf
  --name "Mullvad Stockholm"` (`-` reads stdin), `harbor vpn every-app on|off`, `harbor vpn remove`;
  `harbor internet <app>` shows an app's choice, `harbor internet <app> offline|vpn|direct|default` changes it;
  `harbor install <app> --internet offline`; `harbor configure <app> --internet vpn`.
- **How it is enforced** (docs/design/VPN.md): an nftables table of Harbor's own (`inet harbor_egress`) marks what
  each app opens from its network, routes VPN apps into the WireGuard interface `hb-vpn0`, rewrites their DNS into the
  tunnel and refuses anything else. At boot Docker waits for that table (`harbor-egress.service`); the tunnel follows
  once the network is up (`harbor-vpn.service`). To look: `sudo nft list table inet harbor_egress`,
  `sudo wg show hb-vpn0`, `ip rule` (5160–5180).

## 4e. Updating Harbor itself

Settings → Machine and updates shows the installed version and, when GitHub has a newer release, an **Update to
x.y.z** button (release notes underneath; *Check now* asks GitHub immediately, otherwise every 6 hours).
Harbor downloads the release, checks that Harbor's release key signed it (`SHA256SUMS.sig`, 0.32.0 and later)
and its checksum, installs it in place and restarts; your apps keep
running, the console is away for about a minute and reconnects by itself. While an app is being changed or
backed up, the update waits and says for what; it starts by itself when nothing runs or waits any more (0.60.2). **Do not update**
forgets it, and so does a restart of Harbor. **Update anyway** (`--anyway`) starts it now and cuts that work short: only for
something that looks stuck. The same from the terminal: `harbor self-update`, `harbor self-update check`,
`harbor self-update start`, `harbor self-update cancel`. Manual path, still supported:
download the archive, check it (section 2b), extract, `sudo ./harbor-<version>-linux-x64/bin/harbor bootstrap --yes`.

**Only signed, only forward** (0.32.0, decision 168). An update from the console or `harbor self-update start`
only ever goes to a newer release, and only to one that carries a valid signature; anything else is refused
before a byte is installed ("is not signed", "does not match its SHA256SUMS.sig", "self-update never
downgrades"). Going back on purpose is a root command on the machine:
`sudo /opt/harbor/bin/harbor self-update apply --to <version> --allow-downgrade` (add `--allow-unsigned` for a
release older than 0.32.0, which was published before signing existed). `--allow-unsigned` also lets
`--archive <file>` install an archive you built yourself without `SHA256SUMS.sig`; a GitHub release from 0.32.0 on
always needs its signature, and a signature that is there but wrong is always refused. Neither flag works in the
update the console starts. While a new release is still being uploaded (its signature comes last), Settings
says "Harbor x.y.z is still being published" and offers the update a few minutes later.

If the new release fails to install or start, Harbor puts the previous one back by itself: before the
update it snapshots the running release (`/root/harbor-updates/previous/`), stops the daemon and copies
the state database (`harbor.db` with its `-wal`/`-shm`, to `/root/harbor-updates/previous-state/`); the
console is polled after the restart, and on any failure (an install step that fails or runs out of
time, a console that never answers) both are restored and the console comes back on the previous
version with the database as it was just before the update. The database copy matters because a new
release may upgrade the database, and an older release refuses a database newer than itself. Your apps
keep running throughout (they belong to Docker, not to the daemon). Settings → Machine and updates then says the
update was rolled back. A successful update deletes the database copy. The update needs free space for
two copies of `harbor.db` (it says so and changes nothing when there is not), and the whole run,
rollback included, is bounded to stay inside its unit's time limit. Manual downgrade, if you ever need it:
`sudo /opt/harbor/bin/harbor self-update apply --to <previous-version> --allow-downgrade` (plus `--allow-unsigned` below 0.32.0;
state is kept as long as the older release has the same database version; an older release that cannot read
your data is refused before anything is changed, here and in the installer with `HARBOR_VERSION`).

**If the power goes out during an update**, Harbor comes back with a whole program: the old release or the
new one, never half of each. The new files are written beside the old ones first and then swapped in. Settings → Machine and
updates then says that the update was cut off, and the update button is there again. If the new release was already
in place, press it once more: that finishes the setup steps that did not run.

## 5. Service operations

```sh
systemctl status harbor          # daemon (user harbor, KillMode=mixed)
journalctl -u harbor -f          # JSON lines; no secrets or tokens are logged
systemctl restart harbor         # apps keep running; UI recovers after login
```

Restarting Harbor never stops application containers (they belong to Docker with
`restart: unless-stopped`). After a host reboot, desired-running apps come back through Docker;
intentionally stopped instances stay stopped. Harbor re-observes and reports actual readiness.
Sealed apps are the exception: they stay locked (and down) until the first login after the
reboot, and come back on their own once it happened — see §4a2 above.

If Harbor itself meets an error it did not expect, it writes one line to the journal (`unexpected error: …`), closes and
starts again within seconds. Your apps keep running. A change to an app that was not finished then waits for you in the
console, like after a power cut.

## 6. Platform tools

In the console: Settings → Machine and updates → *Tools behind Harbor*. *Tailscale* and *Internet addresses* open their
pages; *Cockpit and Portainer* have a page of their own, behind *Show them*. Versions and the other facts are in *Technical details*.

- **Cockpit** (OS console): installed from Ubuntu repositories; `cockpit.socket` restricted to
  `127.0.0.1:9090`; log in with an OS account (not the Harbor administrator); self-signed certificate,
  so your browser will ask you to trust it once. Existing installations are bound as-is and not reconfigured.
- **Portainer CE** (Docker console): Compose project `hb_platform_portainer`, HTTPS on
  `127.0.0.1:9443` only, data volume `hb_platform_portainer_data` (retained), Docker socket mounted
  (full Docker authority: disclosed, not hidden). Create the Portainer admin in its first-run form
  within 5 minutes of start. Portainer 2.39 asks for a one-time **setup token** that it prints to its
  container log: `sudo docker logs hb_platform_portainer-portainer-1 2>&1 | grep setup_token`. If the
  5-minute window expires the instance locks itself; `sudo docker restart hb_platform_portainer-portainer-1`
  re-opens it and prints a new token. The tools card says *One more step* until the admin exists.
- Each card says in plain words whether the tool works; *Technical details* has the rest: what Harbor
  found, who set it up and when Harbor last looked. *Ready* means the login page answers, nothing more.
- A Cockpit or Portainer you already have: run bootstrap again with `--bind-cockpit https://localhost:9090/` or
  `--bind-portainer https://localhost:9443/` (addresses on this machine only).
- One-click install: when Cockpit or Portainer is absent, its card shows **Set up** — one
  click starts `harbor-tools-install@<tool>.service` as root (polkit-allowed, same recipe as
  `--with-tools`) and the card reports requested → installing → installed/failed. Root equivalent
  on the terminal: `sudo /opt/harbor/bin/harbor tools-install cockpit|portainer`.
- Ordinary `harbor remove` cannot touch platform resources; they are not application instances.

## 6a. Publishing apps beyond localhost (exposure)

Without LAN mode, apps answer only on the machine itself (127.0.0.1); with it, also on your home network. Publishing adds an HTTPS address in front of the same port (the app keeps answering on its other addresses; see "Every address at once" above):

| Path | Address | Provider | Set up with |
|---|---|---|---|
| tailnet (private) | `https://<node>.<tailnet>.ts.net:<its own port>/` (taken from the top of the app range, never the app's own port: in LAN mode that port already answers plain HTTP on every interface, decision 133) | Tailscale (`tailscale serve`) | `sudo ... bootstrap --with-tailscale`, then `sudo tailscale up` and approve the login URL; enable **MagicDNS + HTTPS certificates** in the Tailscale admin console (DNS settings) |
| your own proxy | `https://<your hostname>/` | your reverse proxy (Nginx Proxy Manager, Traefik…) keeps the certificate | ports 80/443 already go to another machine: point the hostname's DNS at your home IP, forward it in your proxy to `http://<this machine's LAN IP>:<app port>` with WebSockets on, then the app's settings → **Internet** → **Add an address…** → **Through my own proxy…** with the hostname and the proxy machine's LAN IP (`harbor expose <app> --via proxy --host <fqdn> --proxy-from <ip>`). Harbor only tells the app about the name and trusts forwarded headers from that IP |
| public | `https://<your hostname>/` | Caddy (Let's Encrypt) | `sudo ... bootstrap --with-public-proxy`; create an A/AAAA record for each hostname pointing at this host; ports 80 and 443 must be reachable from the internet |

```sh
harbor tools                                        # Tailscale / Public proxy cards say what is missing
harbor expose n8n --via tailnet                     # https://<node>.ts.net:18999/ (its own port)
harbor expose n8n --via public --host n8n.example.com --primary
harbor expose bentopdf --via public --host pdf.example.com          # basic auth by default (credentials shown once)
harbor expose bentopdf --via public --host pdf.example.com --protect none
harbor exposures                                    # all published addresses with state
harbor primary n8n loopback                         # main address back to "this network" (secure LAN when on)
harbor restart nextcloud                            # after turning secure addresses on/off: pick up today's addresses
harbor unexpose n8n --via public
harbor expose erp --via public --host erp.example.com --primary
harbor expose erp --via public --host customers.example.org        # a second domain for the same app
harbor primary erp public --host customers.example.org              # which domain is the main address
harbor unexpose erp --via public --host erp.example.com             # withdraw one domain, keep the other
harbor expose --ui --via tailnet                    # Harbor itself on your tailnet (never public)
```

**In the console: Who can open my apps** (in the menu; *Access* at the bottom of a phone; called *Publishing* until 0.59)

- **Three cards** say how each way in stands: your home network, Tailscale, the internet. Their links open the settings.
- **One table** has a row for every app: *Home*, *Tailscale* and *Internet*, and what the app **asks for**. A tick opens
  the app at that address; a dash means no. Problems come first.
- **Asks for** says only what Harbor knows: *Harbor password*, *Its own login*, *Nothing*, or *No Harbor password* when the
  app's package does not say whether it has a login. It is amber when such an app is on the internet.
- **Find an app or an address** filters the table: part of a name, a domain, a port, or a pasted address.
- **Change** opens the app's settings on *Who can open it*. There you turn its password and Tailscale on or off, add a domain or your
  own proxy (**Add an address…**), and choose the main address or remove one (**Manage…**).
- **Fix** stands there instead when something is wrong. That page then says what, and what to do.

Harbor's own address on Tailscale, and which apps are on Tailscale, are in **Who can open my apps → Tailscale**.

Notes:

- Apps that embed their base URL (n8n's editor and webhook URLs) follow the **primary** address.
  Changing it recreates their containers with the same volumes, secrets and ports; data is untouched.
- Apps without their own login (Excalidraw, BentoPDF), and apps whose package does not say, get **basic-auth** protection
  on public addresses unless you opt out or Harbor's password is already in front; the credentials are shown once and retained as an instance secret
  (`/var/lib/harbor/instances/<uuid>/secrets/exposure-basic-<endpoint>`).
- **Some apps stay off the internet** (since 0.58.0): when a package says it is not safe there, Harbor refuses a domain
  and an address on your own proxy. Your network and Tailscale still work.
- **Create your account first** in an app where the first visitor becomes the owner, then add the domain. The review
  reminds you.
- **One app, several domains** (decision 127): `harbor expose` the same app again with another `--host`
  (console: **Add an address…** again). Each domain gets its own Caddy route, its own
  Let's Encrypt certificate and its own protection; a domain is used by one app only. The app's hook
  (Nextcloud's trusted domains, `HARBOR_ADDRESSES`) gets all of them; the base URL apps embed is the
  **main** one — the first domain published, or the one you pick with `harbor primary <app> public
  --host <fqdn>` (console: **Manage…** → *Make main* on that row). With several domains, `harbor unexpose`
  needs `--host` (Harbor never guesses which to withdraw); withdrawing the main domain makes the next
  remaining one main. Basic-auth domains of one app share its one generated password.
- An address shows `degraded` until DNS resolves and the certificate is issued; Harbor keeps
  re-checking and does not mark it `active` before it answers over HTTPS. The check asks for the
  app's own health page (e.g. `https://<host>/healthz` for an API-only app whose `/` answers 404)
  when you publish the endpoint that page lives on, and `/` otherwise.
- `remove <instance>` withdraws its addresses first and remembers them; the remove plan lists each one,
  and `reinstall` publishes them again with the same main address (a tailnet address gets a fresh port;
  a name another app took meanwhile is reported and skipped). `harbor unexpose` on a removed app forgets
  a remembered address; `purge` forgets all of them. Tailscale and Caddy entries Harbor did not create
  are never touched.
- Tailnet addresses published before 0.23.0 used the app's own port number. Harbor moves each one to its
  own port once after the upgrade (new entry first, old one removed after) and leaves a notification with
  the new address; an app whose main address is the tailnet one should be restarted so its links follow.
- The Harbor UI answers on this machine, in LAN mode on your home network, and on your tailnet when you turn on
  *Open Harbor itself with Tailscale* (Who can open my apps → Tailscale); the API refuses any public exposure of it. While that switch
  is off, the console also refuses devices that reach it over Tailscale in LAN mode, on this machine's Tailscale
  address or any other. Turn the switch on from your home network or on the machine itself. App ports in LAN mode are
  not covered by it: they answer on every interface.

### Every app on Tailscale (since 0.33.0; on by default for a new Harbor since 0.42.0)

An address on your tailnet can be reached from every device on it, including people you share the tailnet with.
**A new Harbor** gives every app its own tailnet address as soon as Tailscale is connected. **A Harbor that already has
apps** asks once in **Who can open my apps → Tailscale**; *Not now* leaves them as they are. The switch is **Who can open my apps → Tailscale →
Every app, new ones too** (decisions 177, 197):

- **Turning it on** shows the apps that will get an address and asks first ("any device on your tailnet
  can reach it"). It is refused, with the step to take, while Tailscale is not ready (not installed, not
  logged in, offline, or HTTPS certificates off in the Tailscale admin console).
- **Cookies stay apart** (since 0.42.0): every address uses this machine's one tailnet name (one port each), so Harbor
  sends them through the same cookie firewall as secure home addresses, and one app cannot read another's login cookies.
- Harbor then publishes each app without a tailnet address, **one at a time**, each through its own
  ordinary operation (you see them in the queue; the actor is `tailnet-policy`). Only an app that
  is running and answering gets one; a stopped, busy, installing or broken app gets its address once it
  runs again. Nothing is planned while another operation runs, and an app is left alone while one of its
  plans is open for review (so approving it still works). The main address of an app does not change.
- **New installs**: the install review says the app also gets a Tailscale address once it runs. For an
  app whose first visitor creates the owner account (or that ships a default login), the review warns
  that this page is reachable from your tailnet as soon as it runs: create the account right after
  install, or switch it off in the app's settings while it installs.
- **Keep one app off**: open the app's settings → **Tailscale** → switch **On Tailscale** off. If it has an address, the review
  removes it, and Harbor keeps the app off from then on. Switch it back on to let Harbor add it again.
- **A space can decide** (since 0.59.0) that its apps open with Tailscale, or never do, whatever this switch says. See
  [Spaces](#spaces-group-apps-optionally-on-one-shared-network-since-0460). When Harbor cannot take an address down, a
  notification says that the app still opens, and Harbor tries again every 5 minutes.
- **If one fails** (no free port, Tailscale refused it), Harbor tries **once per start** of Harbor, shows
  it as *failed* on the Tailscale page with the reason, and leaves one notification for that app. *Try again*
  there lets Harbor try once more at its next check (within seconds, once no other operation
  runs). A refusal that only meant "not now" (the app got busy at that moment) is not a failure: Harbor
  simply tries later.
- **Turning it off** never removes an address: every app keeps the one it has. Switch the apps off in the list below it.
- Every kind of app counts, API-only ones too (a script on your laptop can use the address as well).
- Uninstalled apps leave the list of apps kept off; a removed app you may reinstall keeps its choice.

### Choosing apps for Tailscale in bulk, and at install (since 0.37.0)

- **Who can open my apps → Tailscale → Apps** lists every app with a switch: on = it has a
  tailnet address. Switch apps on or off (or use **Select all** / **Select none**), then **Review N changes**:
  the dialog lists the apps that get an address (with the address each will have) and the ones that lose
  theirs, plus any app that cannot change and why (for example *no free port left*). **Apply** sends them
  all to the queue; each is its own operation. Switching an app off also keeps it off while *Every
  app, new ones too* is on; switching one on that was kept off includes it again. **Undo** forgets the changes you did not review.
- **Install page → Who can open it → Also on Tailscale**: the new app also gets a tailnet address once it
  runs (not its *Main address*, in the same place). It is on by default only while *Every app,
  new ones too* is on; switch it off there to keep this one app off. CLI: `harbor install <app> --tailnet`
  (or `--no-tailnet`).
- **An address in a review is not live yet.** The review shows the address it will create as
  plain text, "(once you approve)". Nothing answers there until you approve and the operation has run;
  the address then appears in the app's settings, on *Who can open my apps* and in the panel of what finished.

```sh
harbor tailscale every-app                          # on/off, waiting reason, where each app stands
harbor tailscale every-app on                       # lists the apps that get one, asks, then turns it on (--yes skips the question)
harbor tailscale every-app --app nextcloud off      # keep this app off the tailnet (its current address stays)
harbor tailscale every-app --app nextcloud on       # let Harbor publish it again
harbor tailscale every-app off                      # stop; nothing is withdrawn
```

### Publishing on the internet, step by step

1. **Who can open my apps → Internet → Your domains must point to** shows this machine's public address. Behind a home
   router, forward ports 80 and 443 to this machine.
2. **Add a domain** on the same page. Harbor looks where it points and opens the domain's window. While it says *Does not
   point here*, that window shows the record to make where you bought the domain (type, name, value). Then **Check now**; a
   change can take some minutes.
3. Choose **The app that opens here** in that window and press **Add an address…**. The other way works too: the app's
   settings → **Internet** → **Add an address…** (*Who can open my apps* → **Change** leads there); type the domain, and the
   page shows the same record and check. **Add the address…** opens the review. Caddy requests the Let's Encrypt
   certificate as soon as the address is added and renews it; the domain says *Being set up* for a minute and
   then *Works*. Apps without their own login get a password unless you opt out.
4. To take it away: **Remove the address…** in the domain's window, or the app's settings → **Internet** → **Manage…**. The
   domain stays in your list, free for another app, until you press **Remove the domain**.

`harbor domains` prints the same table from the terminal.

### Who may come in: who can reach your public apps (since 0.48.0)

**Who can open my apps → Internet → Who may come in** (Access Guard, decision 207; called *Allowed addresses* until 0.59)
decides who reaches your apps on the internet:

| Setting | Who reaches your public apps |
|---|---|
| **Everybody** (the default) | anyone, as before; each app's own login (or Harbor's password) protects it |
| **Only the addresses on my list** | only the addresses on the list, plus your own network, the tailnet and this machine; every other connection is **dropped** before it opens: no page, no certificate, no answer |

- **My list → Add an address…**: one address (`203.0.113.7`, `2001:db8::7`) or a range (`203.0.113.0/24`; a home IPv6
  connection usually needs its `/64`), with an optional name, tags and an expiry (24 hours, 7 days, 30 days). Ranges
  wider than /8 (IPv4) or /16 (IPv6) are refused. Addresses on your own network or the tailnet need no entry and are
  refused with that reason.
- **Only the addresses on my list** asks first and says how many entries will get in. An empty list is allowed: then nobody on the
  internet gets in. The switch only moves once the firewall loaded the list; if it cannot, the previous setting stays
  and the page says why.
- **Never dropped**: `127/8`, `10/8`, `172.16/12`, `192.168/16`, `169.254/16`, `100.64/10` (Tailscale), IPv6
  `::1`, `fc00::/7`, `fe80::/10`, the `tailscale0` interface, and this machine's own public addresses (what your public
  names point to: some routers send home traffic back in through them). A wrong list never locks you out of the
  console, which is never on the internet anyway.
- **On a phone**: reach your apps through the tailnet. Mobile carriers change your address too often to allow.
- **Turned away → See all**: every address that was dropped, with a packet count (a client resends its first packet when nobody
  answers, so one try counts about 2–3), when it was last seen, its tags, and **Look up**: country and network from a
  database on this machine (DB-IP Lite, downloaded from db-ip.com the first time you look one up and refreshed monthly;
  the address itself never leaves the machine). **Tag** works on any address ("scanner", "me on mobile?"); a tagged
  address is kept past the 30 days and never notified about. **Allow…** fills in the add window. Harbor reads the
  counts every 10 minutes (**Check now** reads them at once).
- **Ask online** appears once **IP Lookup** (App Store) is installed and running: it asks ipinfo and, with a key,
  AbuseIPDB (abuse score, reports, hosting/VPN/Tor flags). IP Lookup only goes on the internet through your VPN
  (Settings → VPN and private links first), so those services never see this machine's address; they do see the address you ask about.
- **Notifications**: one when an untagged address sends 300 or more packets between two checks, and one a day before
  an entry expires. An expired entry leaves the list at the next check. If the record of dropped addresses is ever
  damaged, Harbor keeps it as `addresses.json.corrupt-<time>` beside a new one (your tags are in it) and a notification says
  so; blocking is not affected.
- **What it covers**: port 443 (TCP and HTTP/3), where Caddy serves every public app. Port 80 stays open because
  Let's Encrypt checks your domains from addresses it does not publish; Caddy only redirects to https or answers
  certificate checks there. Fixed ports of VPN-server apps and SSH are not covered.
- **CLI**: `harbor access` (status and list), `harbor access mode list|everyone`, `harbor access add 203.0.113.7
  --label home --tag family --hours 24`, `harbor access edit <address> --label office --no-expiry` (also `--tag`, `--no-tags`,
  `--hours`; what you do not name stays), `harbor access remove <address>`, `harbor access tag <address> scanner`,
  `harbor access attempts [--check]`, `harbor access lookup <address> [--online]`.
- **How it is enforced** (docs/design/ACCESS_GUARD.md): an nftables table of Harbor's own (`inet harbor_guard`) in the
  input path, before ufw. At boot Caddy waits for it (`harbor-guard.service`, skipped while the guard is off), so a
  list that cannot load keeps the public apps down rather than open. To look: `sudo nft list table inet harbor_guard`.

## 7. Troubleshooting

| Symptom | What to do |
|---|---|
| `PORT_CONFLICT` at plan/submit | Another listener or a retained instance holds the port. `ss -ltnp`, or remove/reinstall retained instances. Harbor never stops the other listener. |
| `NAME_CONFLICT` | Pick another `--name`. |
| `SPACE_DECIDES` | The app's space decides this setting. Change it on the space, set the space to *Each app chooses*, or take the app out of it. |
| `PLAN_EXPIRED` (410) | Plans live 15 minutes. Create a new one. |
| `PLAN_STALE` (409) | A newer app catalog (or a new upload of the package) arrived between the review and the moment Harbor started the change. Nothing was changed: the app runs as before (an install leaves nothing behind). Review the plan again; it now shows the new version. |
| `IDEMPOTENCY_CONFLICT` | The key was used for another request, or the plan was already submitted; poll the returned operation id. |
| `READINESS_TIMEOUT` | App did not answer within its manifest deadline. `harbor inspect`, `docker logs <container>`. Resources kept; `remove` to clean up. |
| *Type your password to continue* while installing, restoring or encrypting an app (CLI: "Harbor restarted since your last login, so its key for encrypted apps is locked", exit 3) | After Harbor restarts (an update, a reboot) your remembered browser session still works, but the key that lets this machine reopen encrypted apps is unlocked only by your password. Type it in the dialog and Harbor carries on with the same install; from a terminal run `harbor account unlock`. Harbor refuses rather than sealing an app that only your recovery key could reopen. |
| `DATA_MISSING` / `SECRET_MISSING` | Retained volume or key gone/replaced. Restore from your backup; Harbor will not create replacements. For an app folder on a removable drive, see §4a1 (re-insert, restore with marker, or adopt the replacement). |
| `OWNERSHIP_CONFLICT` | A same-named resource exists that Harbor did not create for this instance. Inspect manually. |
| `DOCKER_UNAVAILABLE` (503) | `systemctl status docker`. |
| The browser says *Harbor cannot start: its database is damaged* | Your apps keep running. Go back to a daily copy: `sudo /opt/harbor/bin/harbor recovery restore-copy` (section 4f says what you lose). |
| *a disk of this machine is full, so Harbor could not save this*, or *Harbor cannot start: the disk is full* | Harbor keeps a 32 MiB file (`/var/lib/harbor/disk-reserve`) and deletes it when the disk is full, so that you can log in. Uninstall an app you do not need, or delete large files on the machine. If something else fills the disk at once, free some space on the machine first. Harbor makes the file again when 1 GiB is free. |
| An install fails with Docker's `all predefined address pools have been fully subnetted` (Harbor before 0.39.0) | Docker ran out of address ranges for new networks (about 30, often taken by empty networks of Compose stacks you no longer run). Update Harbor: from 0.39.0 it gives each new app network a range from its own block (`10.200.0.0/13`, 2048 networks) and no longer depends on Docker's. Apps already installed keep their networks. To see leftovers: `docker network ls`; `docker network rm <name>` removes one that nothing uses (Harbor never removes networks it did not create). |
| `no free address range for network …` | Every range in Harbor's block `10.200.0.0/13` is used by a Docker network or overlaps a network this machine is on (a VPN that routes all of `10.0.0.0/8`, for example). Remove Docker networks nothing uses (`docker network ls`, `docker network rm <name>`), or narrow that VPN's routes, then try again. |
| `http://harbor.local` does not open on one device (often Windows or Android), or on none | Not every device and router can find `.local` names. Use the IP address the installer printed, for example `http://192.168.1.20/`. To see it again, run `hostname -I` on the machine and take the address that starts with `192.168.`, `10.` or `172.16.` to `172.31.` (not the `172.17.` one: that is Docker). Reserve that address for the machine in your router, so it does not change. The device must be on the same network: a guest Wi-Fi usually cannot reach other devices. |
| `http://harbor.local` stops resolving but `http://<ip>/` works | On the machine: `sudo systemctl restart avahi-daemon.socket avahi-daemon.service` (both — a service-only restart can leave avahi answering some queries and not others), then `avahi-resolve -n harbor.local` must print only the machine's LAN address; if it prints a `172.x` Docker address, re-run the installer (it pins avahi to the LAN interface). On a Mac that still fails: toggle Wi-Fi off/on, or `sudo launchctl kickstart -k system/com.apple.mDNSResponder`. `dig @224.0.0.251 -p 5353 harbor.local +short` from the client shows whether the box answers on the wire at all. |
| Home stays on "Loading your apps…" and public sites time out | Caddy stopped answering (seen once after turning secure addresses on, before 0.25.2). On the machine: `curl --max-time 5 http://127.0.0.1:2019/config/` hangs → `sudo systemctl restart caddy` (it comes back with its last good configuration). |
| *Check for new apps* shows an error, the App Store says "Last check failed: …", or `harbor catalog refresh` says "Could not update the catalog: …" (exit 1) | Nothing was changed: Harbor keeps the catalog it has. The message says why (no internet, the server answered an error, "the app catalog archive does not match its catalog.json checksum" — an incomplete download, "dated in the future" — check the machine's clock). When a new catalog is published during a check, Harbor checks again once by itself. Try again later, or check that the machine can reach `github.com`. |
| Login 429 | Rate limited after repeated failures; wait ten minutes. Harbor counts wrong passwords per visitor, and a browser that logged in here before has tries of its own, so other people's failures do not lock you out (changing the password starts this over). |
| "too many wrong passwords" while logged in | Five wrong passwords in a row in one of the boxes that ask for it again; wait ten minutes. You stay logged in. |
| UI says "session ended" after reload | Expected unless you ticked *Stay logged in for 30 days*: short sessions live in memory only. Log in again; running operations continue. |
| Public address stays `degraded` | Check `dig +short <hostname>` resolves to this host and that 80/443 are open in your cloud firewall; `journalctl -u caddy` shows certificate attempts. |
| Tailnet address stays `degraded` | `tailscale status` must show the node online; enable HTTPS certificates in the admin console; `tailscale serve status` lists Harbor's entries. |
| Portainer login page loads but no admin form, or the form refuses to submit | The 5-minute window expired (restart its container, above) or the setup token is missing (read it from the container log). |

**Report a problem:** run `harbor diagnostics` on the machine and paste the whole block into the
[bug form](https://github.com/carlosalaniz/harbor/issues/new?template=bug.yml). User names, machine and app names,
domains, IP and email addresses, repositories, your own folders and secrets are replaced by labels such as `[app-1]`;
the first lines of the output say what it still contains. Harbor cannot recognise every private word in a log line, so
read the block before you paste it. A security problem does not go there: see `SECURITY.md`.

## 8. Trust boundary and limits (read this)

- Harbor has no telemetry. `docs/PRIVACY.md` lists every service it calls, what is sent and how to turn each one off.
  The history of operations is kept for 12 months.
- The `harbor` service user is in the `docker` group and is therefore root-equivalent. The API is
  not a sandbox against anyone with Docker or root access.
- Who can reach Harbor: this machine always; your home network when LAN mode is on (the first install turns it on by
  itself on a clear home network, section 2a); your tailnet when you turn that on. The console is never on the internet.
- Who can reach an app: the same networks, and the internet only for apps you publish (section 6a).
- Over plain `http://` on your home network, another device there could read or imitate what you see. Turn on *Secure
  addresses* and then *HTTPS only* (section 2a).
- The secrets Harbor makes for apps are readable by root and the `harbor` user, also while an encrypted app is locked.
- Apps share one host name in LAN mode (`harbor.local:<port>`). The secure relay keeps their login
  cookies apart (decision 167), and so do Tailscale addresses since 0.42.0; plain-http addresses and cookies an app's
  scripts read are not isolated. *HTTPS only* closes the plain-http addresses.
- Apps from the official catalog may get full control of this machine (`privileged`, decision 193); apps you
  upload or add from git only while developer mode is on (§4d).
- Not included: multi-user roles/SSO, community catalogs (there is one official catalog, §4d; your own apps come as uploads or git sources).

## 9. Uninstall

```sh
sudo harbor uninstall              # removes Harbor and its apps, and deletes the data of the apps
sudo harbor uninstall --keep-data  # removes Harbor and its apps, and keeps their data
```

Both name your apps, say what is deleted and what stays, and then ask you to type `harbor`. Any other answer stops
and changes nothing. `--yes` does not ask (for scripts); without `--keep-data` it deletes the data of your apps.

- **Deleted without `--keep-data`:** everything your apps stored in Docker volumes, Harbor's settings and keys, and the
  `harbor` user. If an app's folder is encrypted, only the app's passphrase or your recovery key opens it afterwards.
- **Kept with `--keep-data`:** the volumes of your apps, `/var/lib/harbor`, `/etc/harbor`, the logins of your backup
  places and the `harbor` user. To get the apps back, install Harbor again, log in, open each app and choose *Repair*.
- **Always kept:** the folders of apps that have their own folder, your own folders (`/srv/harbor` is removed only when
  empty), your backups, and everything in Docker that is not Harbor's.
- **Still installed afterwards:** Docker, Cockpit, Tailscale and Caddy. The command ends with a list of what Harbor
  changed on the machine and left there, with the command to undo it where there is one.

## 10. The catalog

The App Store shows the apps of [harbor-apps](https://github.com/carlosalaniz/harbor-apps), more than 150 of them.
The list changes between Harbor releases (section 4d). Each app's page has its notes: the first login, folders it can
use, and what it needs.

*Install tested* on an app's page means: Harbor installed this version on a test machine and it started. Nobody checked
all its features. *Not install tested yet* means nobody ran that test; you can still install the app. In
`harbor catalog` the QUALIFICATION column says `passed`, `pending` or `blocked` (the test failed).
