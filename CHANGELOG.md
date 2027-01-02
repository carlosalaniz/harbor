# Changelog

What changed in Harbor, for the people who use it. The newest release is first. To update: Settings → Machine and updates →
*Update* (before 0.59: Settings → Overview; [how](docs/OPERATOR_GUIDE.md#4e-updating-harbor-itself)). Apps have their own versions and update separately.

## 0.60.2 (2027-01-01)

- An update of Harbor waits its turn: press it while an app is being changed or backed up, and it starts by itself when that
  is done. It says what it waits for, and *Do not update* forgets it. Before, Harbor refused and you had to come back.
  In the terminal: `harbor self-update start` waits too, and `harbor self-update cancel` forgets it.

## 0.60.1 (2027-01-01)

- The App Store has *Update all* too: choose *With an update* under **Show**. It updates the apps on that list, so a search or
  a type narrows it. An app that already updates or waits its turn says so on its tile.
- *Harbor x is available* in Notifications says *Installing…* while that update runs, instead of a second *Install now*. The
  notification leaves once that version runs, or when a newer one is out. Before, it stayed until you removed it.

## 0.60.0 (2027-01-01)

- Harbor can install a file server: an app may now open a fixed TCP port, such as the one of network folders (SMB). The
  review names the port and says to keep it off your router. First app that uses it: **Network Drive**, with folders,
  people, passwords and size limits, for Finder, File Explorer and the Files app of a phone.

## 0.59.6 (2027-01-01)

- Space settings has a new row, *Addresses*, when the apps of a space talk to each other: every app with the address the
  others use to reach it, and a copy button. Before, each address was only in the settings of its own app.

## 0.59.5 (2026-12-31)

- Update several apps in one go: tick them in Notifications or in the list of updates on Home, then *Update selected*. The
  page says which apps were skipped and why. In the terminal: `harbor updates only <apps…>`.
- Updates are quicker one after another: while one app is updated, Harbor already downloads the next three.
- An app keeps running while its new version is downloaded. If the download fails, the app is not touched.
- Notifications and the list of updates on Home no longer offer *Update* for an app that already updates or waits its turn.
  They say *Updating…*, *Update waiting*, *Backing up first…* or *Up to date* instead.

## 0.59.3 (2026-12-30)

- Home shows the free space of every disk, inside the machine or connected to it, with a bar that changes colour when a disk
  fills up. With many disks, Home shows the fullest and a link to the others.
- With a picture as background, everything you read on Home stands on a plate: the greeting, the numbers, the names of the apps.
- On a phone, the arrow beside the greeting folds the numbers away until the next reload.

## 0.59.2 (2026-12-30)

- Fixed: dark icons had a white glow around their edge.

## 0.59.1 (2026-12-29)

- With a picture as background, the words on the App Store, Settings and the other pages were hard to read. The picture is
  sharp on Home now, and blurred and faint behind every other page.
- Fixed: after changing where new pictures come from, the new picture showed only after a reload.

## 0.59.0 (2026-12-29)

**Menu and Settings**

- The menu has five entries: Home, App Store, Who can open my apps, Notifications, Settings. Notifications is there once,
  with the number of new ones. The search is on top.
- Settings is one list. Each row opens its own page, and *‹ Settings* goes back. The grey words say how it is now: the last
  backup, the free space, the version.
- *Platform* is now part of Settings → Machine and updates, next to updates, *Restart* and *Shut down*.
- Everything about reaching your apps is under *Who can open my apps*: At home, Tailscale and Internet.
- New names: *Disks* (was Storage), *Look* (Appearance), *Logs* (Troubleshoot), *Terminal and commands* (Advanced access),
  *Messages to your phone* (Notifications in Settings). *Recovery key*, *Scripts and AI agents* and *Developer mode* have
  their own row. The search finds the old names, and old addresses lead to the new pages.
- Calmer colours, dark and light, also on a phone.
- Every page of Settings is a list of rows now. Click a row to change it.
- *Account* shows where you are logged in. *Log out everywhere else* keeps this browser logged in.
- *Recovery key*: *Check my paper* says if your twelve words are right, *Make a new key* is for a lost paper.
- *Machine and updates* shows processor, memory, storage and temperature at the top. A high value says so in a word.
- *Backups*: where they go, when, and which apps, on one page. *Restore an app from here* is on the page of the place.
- Backup places have plain names: *Cloud storage (S3)* and *Another computer (SFTP)*.
- A token is ended with *Take back* (was *Revoke*).
- *Backups* and *Disks* show an app by its name on Home, also when you renamed it.
- Fixed: *Copy* inside a window did nothing when Harbor was opened over plain http.

**Home**

- Home is icons now, like a phone. Each space is a folder: click it to see its apps, drag an app onto it to put it in, drag
  an app out of the open folder to take it out.
- The big cards are gone. *3 apps need you* and *2 updates* are small buttons under your name, and only when there is
  something. Each opens a list that says what is wrong or new, with a button to the right place.
- An app that runs well shows only its name. A state is written only when you should know it.
- One line shows the processor, the memory and the free space. Click it for more.
- *New space* and *Arrange* are under **⋯** at the top right.
- Fixed: a click on a space right after moving an app could do nothing, because another icon was sliding over it.

**Login, first setup, search and notifications**

- New look for the login page and the four steps of the first setup.
- Search shows your apps, the App Store and the pages of Harbor in groups.
- *What Harbor is doing* is a window: what runs now, what waits, what finished, each with its log. The small card at the foot
  of the menu opens it.
- Notifications are split into *New* and *Earlier*. Each has a button to the right place.
- Fixed: "(undefined)" behind the address of an app after its install.
- Fixed: a notification you had opened could show as new again.

**The settings of an app**

- One window instead of five tabs. It is a list, like Settings: who can open the app, its data, the app itself, how it looks
  on Home. The grey words say how it is now; click a row to change it. The window keeps its size on every page.
- Right click an app on Home, or press and hold it on a phone: *Open*, *Stop*, *Restart*, *Move to a space*, *Hide from
  Home*, *App settings*. On a phone the round buttons on the icons are gone.
- To arrange icons on a phone, press and hold, then move your finger.
- *Remove* is a page that says what goes, how much data that is, and that backups stay.
- A backup of an app shows its last backups and the days you can go back to, newest first.

**Who can open my apps**

- One page answers it now, in one table: every app, whether it opens at home, on Tailscale and on the internet, and what
  it asks for. It replaces *Publishing* and *Settings → Who can reach my apps*; old links lead to it.
- A search box finds an app by its name, its domain or any other address.
- Problems come first, in plain words (*The domain does not point here*). **Fix** opens the app's page, which says what to do.
- *Every app on Tailscale*, *Apps on Tailscale* and Harbor's own Tailscale address are together in Who can open my apps → Tailscale.
- To add a domain: **Change** → *Add an address…*. The words are now *Add an address* and *Remove the address*, everywhere.
- The pages *At home*, *Tailscale*, *Internet* and *Who may come in* (was *Allowed addresses*) are new. Click a domain to see
  if it works, which DNS record it needs and which app it opens.
- Harbor asks before it disconnects from Tailscale, because you may be using it at that moment.

**App Store**

- Choose a type of app: *Photos*, *Money*, *Notes* and 14 more, each with its number of apps.
- Three more filters: installed or not, with or without a login, and the size of the download.
- Click an app to read about it. Its page says if it has a login, how it starts, what it asks to be allowed and how much room
  it needs. The small *Install* buttons in the list are gone.
- *Install* opens a short list that is right as it is. Change only what you want: where the app lives, who can open it, a
  password in front, its way out to the internet.
- The same window then shows how the install goes. When the app is ready you see its address, the password Harbor made and
  the first steps. When it failed, you see why, what to do next, and *Try again*.
- The review of an update says what is new. It can back up first, and turn on automatic updates for that app.
- *Backup places* moved out: they are in Settings → Backups.
- *Your own apps* is a page of its own, for apps from a repository or a zip file.

**Your repositories** (App Store → *Your own apps*)

- One row per app, with its state in plain words, one choice for new commits (*Ask me* or *Install by itself*) and one
  **⋯** menu for everything else. A search box appears when the list is long.
- Apps that still use a pasted token can be switched to your GitHub sign-in, all at once. An app that GitHub refuses keeps
  its token and is named. Tokens still work, also for other git hosts.
- *Stop following…* (it was *Forget*) now asks first. The app and its data stay.
- *Add an app* opens on GitHub.

**Spaces**

- *Space settings*, a button in the open folder: the name, the apps, one connection for all of them, and *Delete this
  space*. **−** takes an app out, *Add apps* puts more in.
- A space can decide how all its apps reach the internet (direct, through the VPN, or not at all) and whether they open with
  Tailscale. Apps you add later follow too. *Each app chooses* stays the default.
- Harbor says first which apps change and which ones restart, and asks before an app gets more open.
- Each app keeps its own choice underneath. It comes back when the space no longer decides.
- New commands: `harbor spaces internet` and `harbor spaces tailscale`.

**Also**

- Taking down or changing the main address of a stopped app no longer starts that app.
- **New space** asks for the name first, then the apps. A search box finds apps when you have many, the apps you chose
  stay on top, and the shared network is under *Advanced*.

## 0.58.0 (2026-12-29)

**Look at these before you update**

- You open Harbor itself over Tailscale? Turn on *Harbor on your tailnet* (Settings → Remote access) first. While it is
  off, Harbor now refuses Tailscale devices in LAN mode too. Your apps are not affected.
- An app that goes through the VPN, or has no internet, can no longer send raw network packets. A `ping` inside such an app
  may stop working.
- You have scripts? Some exit codes changed, and an install through the API is encrypted unless it says otherwise. See
  *The command line* and *Also* below.

**Installing and removing Harbor**

- The installer checks the machine before it changes anything, and says what to do when something is in the way.
- The setup code is printed as soon as Harbor runs. If Tailscale or Caddy cannot be installed, Harbor still works.
- A Caddy you already use is left alone.
- On a first install, LAN mode turns on only when the machine is clearly on a home network.
- `harbor uninstall` names your apps, says what is deleted and asks you to type a word. `--keep-data` keeps the data of
  your apps.

**When something goes wrong**

- A failed install has a **Try again** button, and the reason is one plain sentence.
- After going back to an older copy of the database, an encrypted app that is newer than the copy can be adopted again.
- An adopted app without a passphrase of its own opens at your login. Before, Harbor asked for a passphrase that did not
  exist after every restart.
- A drive you mounted yourself that Harbor may not write to: Harbor now gives the command that allows it. Before, the
  install page offered to format the drive, which erases it.
- A folder of your own (books, photos) that Harbor may not write to: Harbor gives the command that allows it, too.
- `harbor install`, `move` and `backup restore-app` take the drive itself: `--location /mnt/usb`. `harbor storage` lists
  the places that can hold apps.
- After an update of Harbor that was taken back, Settings says so. Before, it said *Updating…* for ever.
- An app that needs a secure address (https) shows the two ways to get one, right on its install page.
- A power cut during an update of Harbor, or while an app is updated, restored, encrypted or moved, leaves nothing half
  done: Harbor says what happened and offers one button to finish or to go back. An app that was stopped for its backup
  starts again by itself.
- After a power cut Harbor always starts again. Before, it could refuse to (*state directory is locked*) for as long as
  an app ran that happened to get the old process number.
- Harbor does not restart, shut down or update itself in the middle of a change to an app, unless you insist.
- Harbor copies its own database once a day. If the database breaks, the browser says so and names the command that
  goes back to a copy.
- Encrypted apps that run as a user of their own (Gitea) can enter their data folder. Before, their install failed.
- Harbor restarted while it installs an app: the app says *cut short* and *Try again*. Before, it showed Docker's raw text.
- When the disk is full, Harbor says so, and you can still log in to make room.
- If Harbor meets an unexpected error, it writes the reason in the journal, closes and starts again by itself.
- Before an app with its data on a drive starts, Harbor checks that the drive and the folder are the right ones.
- When a drive with a whole app on it is pulled out, Harbor stops that app and starts it again when the drive is back.
- When one part of an app keeps failing, Harbor names the part and says what to do.
- Harbor warns for every disk it uses, not only the system disk.
- An uninstall says when it could not delete the data because the drive was not connected.
- Automatic updates no longer start an app that you stopped.
- The log of an app can no longer fill the disk, and an app that goes wrong cannot use up every process of the machine.
  Apps you already have get this with their next update or Restart.

**Finding things and getting help**

- Search finds every page and setting, also by common words such as *wifi* or *password*, and works on a phone.
- Settings → Help opens the guide for your version, has it as plain text without internet, and says where to ask.
- Settings → *Who can reach my apps* shows every app and every way in on one page.
- When Harbor does not answer, the console says so, keeps what it shows and comes back by itself.
- The queue takes one line on a phone and its own column on a wide screen, so you can reach every app under it.

**Passwords and recovery**

- After a password reset, the 12 recovery words connect your encrypted apps and backups again.
- The 12 words can be shown again until you confirm that you have them. Home reminds you.
- The recovery file now also holds each app's own settings, and you can import it on a new machine.
- Harbor refuses the passwords that everybody tries first. It asks for your password again before actions that can
  change the whole machine, such as the terminal or a restart.

**Backups**

- *Back up first* in the review of an app update makes a backup before the update.
- Harbor says when a backup is not complete, and names your own folders that are not in it.
- For a backup to another disk, you pick the disk and the folder from a list.
- An update that adds new storage to an encrypted app now keeps it encrypted and in the backup. For an app where an older
  Harbor did not, the app's page names that part and *Encrypt the rest…* moves it in. Harbor 0.57 and older lose that part
  when they move the app to another place, so update Harbor before you use *Move to…*.

**Apps and the App Store**

- An app that does not always ask for its own login gets a password from Harbor by default. Some apps cannot be put on
  the internet, because they are not safe there.
- An app's page shows its notes. Search finds more words, and there is a *Recommended* row.
- *Install tested* now says when, and that it does not cover the features of the app.

**Your own apps**

- `harbor packages init <folder>` writes a small app that works, to change into your own.
- `harbor packages try <folder>` runs an app on the Docker of your own computer, as Harbor would, and removes it again.
- `harbor packages add` also takes a folder, not only a zip file.
- An error in a package names the file, the line and the column, and says what to write instead.
- Editors can check `manifest.yaml` and `compose.yaml` while you type: the schemas are in `docs/schemas/`.
- An app from a git repository now gets its updates also when the `revision` line has a comment behind it.
- An app you tested on Harbor 0.58.0 (`minHarbor`) runs with *no new privileges*. `harbor packages validate` says so, and
  `hardening` in the manifest switches it off for an image that needs `sudo`.

**Scripts and AI agents**

- A token lets a script or an AI agent use Harbor without your password: Settings → Account → *Scripts and AI agents*. You
  choose what it may do and when it ends.
- With *plan*, a token can only suggest a change; it waits on Home until you approve it. Deleting data, opening an app to
  the internet or lowering a protection always waits for you.
- [A page for scripts and AI agents](docs/AUTOMATION.md) shows how, with a script that installs an app.
- [A page](docs/STABILITY.md) says what stays the same from Harbor 1.0, and what can change.

**The command line**

- New: `harbor updates` (all apps at once, and automatic updates), `harbor notifications` and where they are sent,
  `harbor drives`, `harbor recovery replace-key`, `harbor backup edit`, `harbor account sessions`, `harbor access edit`, and
  folders under `harbor storage`.
- For scripts: a wrong command or a missing file now ends with exit code 2 (it was 1), and with `--json` every error is
  JSON. A command that asks a question and gets no answer ends with 2 (it was 0).
- `harbor --help` lists the commands in groups. `harbor tools bind` takes `--address`.

**Privacy**

- A new Harbor downloads no wallpaper until you choose one.
- [PRIVACY.md](docs/PRIVACY.md) lists every service that Harbor calls. getharbor.app has a privacy page.
- `harbor diagnostics` hides names, addresses and folders, so that you can paste it into a problem report.

**Also**

- The console works better with the keyboard, a screen reader and a tablet.
- The API describes itself (`GET /v1/openapi.json`). An install through the API is encrypted unless the request says
  otherwise, as in the console.
- Harbor has a licence: the GNU AGPL, version 3 or later ([in plain words](README.md#licence)).
- Harbor runs on Node 24.24, and `/opt/harbor/THIRD_PARTY_NOTICES` lists the licences of the software inside it.
- Security improvements.

## 0.57.0 (2026-12-24)

- **Your own app from GitHub.** Sign in, pick a repository and a branch, and let Harbor install each new commit. The
  sign-in goes through getharbor.app; a code that you type at GitHub works without it.

## 0.56.1 (2026-12-24)

- Fixed: publishing an address no longer switches off the secure addresses on your home network.

## 0.56.0 (2026-12-24)

- Check if your recovery words or an app's passphrase still work, without changing anything.
- A time picker with AM and PM for the backup hour.

## 0.55.1 (2026-12-23)

- Backup times are in your own time zone.

## 0.55.0 (2026-12-23)

- Settings → Backups is simpler: one line that says how things are, and one switch per app.

## 0.54.0 to 0.54.2 (2026-12-23)

- An app can be a backup place. The first one is IDrive. The two small releases fixed it.

## 0.53.0 (2026-12-22)

- Run virtual machines: a new permission for apps that need the processor's virtualization.
- Fixed: adding a WireGuard file failed on a machine that runs the Android app.

## 0.52.0 (2026-12-08)

- Change the branch of your own app's repository without typing its token again.

## 0.51.0 (2026-11-29)

- A failed update of Harbor puts back its database too, not only the program.
- When Docker stops answering, Harbor gives up after a time and goes on with the next item.

## 0.50.0 (2026-11-25)

- Your own apps from private Git repositories, with an access token.

## 0.49.0 (2026-11-22)

- Drag apps between spaces on Home.

## 0.48.0 (2026-11-20)

- **Allowed addresses:** choose who can reach the apps you publish on the internet.
- Apps that go online only through your VPN. IP Lookup is the first one.

## 0.47.1 (2026-11-20)

- Fixed: logging in failed in some apps on a public address.

## 0.47.0 (2026-11-16)

- Limits for processor and memory, per app.

## 0.46.0 to 0.46.2 (2026-11-15 and 2026-11-16)

- **Spaces:** group apps on Home. Apps of one space can share a network, if you want that.
- An app's page shows which networks it is in.
- Fixed: locking an app right after you stop it.
- 0.45.0 was not released on its own. Its change is in here: a permission that lets browser apps keep their own sandbox.

## 0.44.0 to 0.44.2 (2026-11-11)

- Apps can announce themselves on your home network, so that other devices find them.
- Fixed: apps from Git with Harbor's password in front can be installed again.

## 0.43.0 (2026-11-08)

- A password that Harbor made for an app can stay viewable on the app's page, behind your Harbor password.

## 0.42.0 (2026-11-08)

- Simpler app and install pages, and one password per app.
- A new Harbor gives every app a Tailscale address after you log in to Tailscale.

## Older releases

| Release | Date | What was new |
|---|---|---|
| 0.41.0, 0.41.1 | 2026-11-01, 2026-11-02 | Harbor can put a login page in front of an app |
| 0.40.0, 0.40.1 | 2026-11-01 | Full-control permission for official apps, developer mode, the Android app |
| 0.39.0, 0.39.1 | 2026-11-01 | Harbor picks its own network ranges, so installs no longer fail when Docker runs out |
| 0.38.0 | 2026-10-31 | A lock screen after a restart that asks only for your password |
| 0.37.0 to 0.37.2 | 2026-10-20 to 2026-10-31 | Tailscale addresses for many apps at once; Ubuntu 26.04; a clearer Publishing page |
| 0.36.0 | 2026-10-20 | Send apps through a VPN, or keep them offline |
| 0.35.0, 0.35.1 | 2026-10-15, 2026-10-20 | A queue: ask for the next change while one is running |
| 0.34.0, 0.34.1 | 2026-10-14 | Graphics cards for apps, and settings you can change per app |
| 0.33.0 to 0.33.2 | 2026-10-13 | App versions in the Store; official apps follow their projects' releases; a backup before automatic updates |
| 0.32.0, 0.32.1 | 2026-10-13 | Signed releases and a signed catalog; apps keep their logins apart; *HTTPS only* |
| 0.31.0 | not released on its own | Security improvements, released with 0.32.0 |
| 0.30.0 to 0.30.2 | 2026-10-12 | A tidier console; live connections (WebSockets) work over https |
| 0.29.0 | 2026-10-12 | VPN server apps such as WireGuard |
| 0.28.0 to 0.28.4 | 2026-10-12 | Apps live in their own repository and update without a Harbor release; `ufw` rules for LAN mode |
| 0.27.0, 0.27.1 | 2026-10-11 | A new install page |
| 0.26.0 | 2026-10-10 | Encrypted backups of your apps |
| 0.25.0 to 0.25.2 | 2026-10-06 to 2026-10-09 | Move an app to another place; USB disks; a fix for a proxy that stopped answering |
| 0.24.0 | 2026-10-06 | Encrypt an app that is already installed; change its passphrase |
| 0.23.0 | 2026-10-06 | Installs from the terminal are encrypted too; fixes from use on a real machine |
| 0.22.0, 0.22.1 | 2026-10-06 | Several domains for one app |
| 0.21.0 | 2026-10-06 | Apps can ask you for a value, and use another app |
| 0.20.0, 0.20.1 | 2026-10-05 | More kinds of apps can be packaged |
| 0.19.0, 0.19.1 | 2026-10-04, 2026-10-05 | Home says when a drive needs you |
| 0.18.0 to 0.18.4 | 2026-10-04 | Publish through your own reverse proxy; fixes for fresh installs |
| 0.17.0 to 0.17.8 | 2026-09-24 to 2026-10-03 | The first beta with real encryption; https on the home network; all addresses of an app at once |
| before 0.17.0 | September 2026 | Early previews. **Do not install them:** they said "installed encrypted" and were not ([details](docs/releases/v0.17.0.md)) |

The [releases page](https://github.com/carlosalaniz/harbor/releases) has the files, and
[docs/releases](docs/releases) has longer notes for some versions.
