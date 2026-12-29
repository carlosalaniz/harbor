# Privacy: who Harbor talks to

Harbor has no telemetry. It sends no usage data, no installation ID and no list of your apps to anyone.
To turn off all calls it makes on its own, set `updates.repo` and `catalog.url` to `null` (see [How to turn a call off](#how-to-turn-a-call-off)).

Every service in this list sees the IP address of your connection, as with any download. Most requests also carry a
program name such as `harbor-wallpapers/0.5`: it is the same on every Harbor and is not your version. "Sent" below is
what Harbor adds to that. The list covers Harbor itself: the installer, the daemon, the console and getharbor.app. **The apps you
install make their own calls**; to stop an app, set it to *Offline* or send it through your VPN (the app's settings → *Way out to the internet*).

## On its own, without a question

| To | When | Sent | How to turn it off |
|---|---|---|---|
| `api.github.com` | At start, then every 6 hours: is there a new Harbor? | Nothing more | `updates.repo: null` |
| `github.com` (carlosalaniz/harbor-apps) | One minute after start, then every hour: is there a new app catalog? | Nothing more | `catalog.url: null` |

GitHub serves the files from its own download hosts (`*.githubusercontent.com`).

## When you install Harbor

| To | When | Sent | How to avoid it |
|---|---|---|---|
| `raw.githubusercontent.com`, `api.github.com`, `github.com` | The one-line installer: the script, the list of releases, the release | Nothing more | Copy a release to the machine and run its `bootstrap` (operator guide, *Install*) |
| Ubuntu's or Debian's package servers | Packages Harbor needs that are missing | What `apt` sends | Install them first |
| `download.docker.com` | Only when Docker is not installed | What `apt` sends | Install Docker first |
| `pkgs.tailscale.com` | The one-line installer installs Tailscale. **The Tailscale program then contacts Tailscale's own servers, also before you log in** | See [Tailscale's privacy policy](https://tailscale.com/privacy-policy) | Use `bootstrap` without `--with-tailscale`, or remove the package: `sudo apt-get remove tailscale` |
| `dl.cloudsmith.io` | The one-line installer installs Caddy, for public and secure addresses | What `apt` sends | Use `bootstrap` without `--with-public-proxy` |
| `github.com` (restic, rclone) | The two backup programs, when they are missing or have another version | Nothing more | Not optional |

`apt` keeps asking the servers of Docker, Tailscale and Caddy for updates later, as for every package on the machine.
Harbor never updates itself without you: when you start an update, it downloads the release from `github.com` and
checks the same packages again.

## Only after you choose it

| To | When | Sent | How to turn it off |
|---|---|---|---|
| **Wallpapers**: Wikimedia (`api.wikimedia.org`, `upload.wikimedia.org`, `thumb.wikimedia.org`), or Bing (`www.bing.com`), or Reddit (`www.reddit.com`, `oauth.reddit.com`, `i.redd.it`, `preview.redd.it`) | After you chose a picture of the day: once a day, or as often as you set. A new Harbor uses its own flat look and asks nobody | Wikimedia, Bing: nothing more. Reddit: your own Reddit app's ID and secret, and the subreddit names | Settings → Look, or `harbor wallpaper set --off` |
| **App images**: the registry each app names (`docker.io`, `ghcr.io` and others) | Installing or updating an app. When you add your own app, Harbor also asks the registry which version a tag means | The image name | Do not install it |
| **Your own app from a repository**: the Git server you gave | When you add it, then every 15 minutes: is there a new commit? | The access token, if you gave one | Remove the repository |
| **GitHub account**: `github.com`, `api.github.com`, and `getharbor.app` for the sign-in | When you sign in, list your repositories or check them. The account's token is also used for the 15-minute check above | GitHub: the token. getharbor.app: see [below](#getharborapp) | Remove the account; `github: null` hides the sign-in |
| **Public address of this machine**: `api4.ipify.org`, `api6.ipify.org` | When you open the page with your domains, check a domain or run `harbor domains` | Nothing more | Do not use public addresses |
| **DNS**: the DNS server of this machine | Looking up any name in this list; your own domains are looked up when you check them and when Access Guard updates its list | The name | |
| **Public address (HTTPS)**: Let's Encrypt, or the certificate authority Caddy falls back to | When you publish an app on your domain, and to renew its certificate | The domain name. **Certificates are public: anyone can find the name in certificate logs** | Remove the public address |
| **Your published addresses** | Every few seconds, to show whether they work. For a public address the request can go through your router | Nothing more | Remove the address |
| **Tailnet**: Tailscale | After you log in to Tailscale | See Tailscale's privacy policy | Who can open my apps → At home, or `sudo tailscale logout` |
| **Notifications**: the ntfy server (`ntfy.sh` or yours), webhook or mail server you set | When something happens that you asked to hear about | The title and text, which can name apps and drives. Webhook and mail: also this machine's name | Settings → Messages to your phone |
| **Backups**: the place you added | At every backup, check and restore | Your data, encrypted on this machine before it leaves. Visible to the place: sizes, times, and in the key file the names of the machine and its system account | Remove the place |
| **VPN**: the server in your WireGuard file | While the VPN is on | The traffic of the apps you send through it. If the file names no DNS server, those apps ask Quad9 (`9.9.9.9`) through the VPN | Settings → VPN and private links |
| **Access Guard, country of an address**: `download.db-ip.com` | The first look-up downloads a list of countries and networks; a look-up downloads it again when it is older than 35 days | Nothing: the address is looked up on this machine | Do not use look-up |
| **Access Guard, *Ask online***: `ipinfo.io`, `api.abuseipdb.com` | Only when you press it, and only with the IP Lookup app installed | The address you look up, and your key if you set one | Remove the IP Lookup app |

On your own network, Harbor announces its name and the names of your apps (`harbor.local`, mDNS) so that other
devices find them. These announcements do not leave the network.

## The console

The page in your browser talks only to your Harbor; the browser is told to refuse anything else (Content Security
Policy). Links to GitHub, app websites or Tailscale open only when you click them. A link to the guide names your Harbor
version, so that GitHub shows the guide for it. *Settings → Help and guide* also has the guide as plain text from your own machine.

## getharbor.app

This small service, run by Harbor's maintainer on Cloudflare, brings you back to your Harbor after you sign in at
GitHub. Harbor uses it only for that.

- **Harbor sends it** a random session number, a public key made for this one sign-in, and the address you opened your
  Harbor at (such as `http://harbor.local`). While you sign in, it asks every few seconds whether the result is there.
- **GitHub sends it** a one-time code. The service exchanges the code for the access token, seals the token with that
  public key, and keeps only the sealed copy, which only your Harbor can open. For that moment it handles the token
  unsealed.
- **It keeps** the session until your Harbor collects the result, and at most about 16 minutes. Cloudflare's storage can
  bring deleted data back for up to 30 days; the service never does that, and the token in it stays sealed.
- **Cloudflare** carries the requests and sees the IP addresses of your Harbor and your browser. The service counts
  sign-ins per IP address to limit how many can start in a minute, and its settings turn Cloudflare's request logs off.

The service has its own privacy page, linked from the page where you confirm the sign-in: `https://getharbor.app/privacy`.

To sign in without it, you type a short code at `github.com/login/device` instead. Put this in the settings file (below):

```json
"github": { "clientId": "Iv23liMOvswbWxiayVy2", "appSlug": "harbor-app-manager", "relayUrl": null }
```

You can also use an access token for one repository and no GitHub account.

## What stays on this machine

Everything else is in `/var/lib/harbor` and in your apps' folders, and is not sent anywhere.

- **History of operations** (who installed, updated or removed what, and when): removed after 12 months. Harbor keeps an older
  entry only while something still points to it: an app's last operation, or a backup in the list.
- **Daily copies of Harbor's database**: the newest 7, on this machine only. What you delete or change in Harbor, an old
  password included, is still in the copies until seven newer ones replaced them.
- **Addresses seen by Access Guard**: 30 days, at most 5,000; an address you tagged stays until you remove the tag.
- **Log lines**: in the system journal, for as long as the machine keeps its journal.
- **`harbor diagnostics`** prints a report and sends it nowhere. It masks names, addresses, repositories, your own folders
  and secrets, and says what is left in it. Read it before you paste it in public.

## How to turn a call off

`/etc/harbor/harbor.json` on the machine holds these settings. Edit it with `sudo`, then run `sudo systemctl restart harbor`.

```json
{
  "updates": { "repo": null },
  "catalog": { "url": null },
  "github": null
}
```

Add only the lines you want and leave the rest of the file as it is. Without the first line Harbor does not tell you
about new versions, including security fixes: update it by running the installer again. Without the second, the App
Store stays at the catalog that came with your Harbor version.

Something missing or wrong here? That is a bug: [tell us](https://github.com/carlosalaniz/harbor/issues/new/choose).
