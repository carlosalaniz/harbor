# Design addendum: the Harbor console

**Status:** approved direction (Carlos, 2026-09-14): "like Umbrel and/or HexOS but better and easier". Implemented 2026-09-14 (web/src/app); Playwright coverage in tests/e2e/ (ui.spec.ts, ui-manage.spec.ts).
**Extends:** TDD.md section 8 (minimal UI). The API stays the single source of truth; the console is
a nicer client of it, not a second engine.

## 1. What we take from each

| From | Pattern | Harbor version |
|---|---|---|
| umbrelOS | Home is a launcher: app icons in a grid, one tap opens the app; app store cards with icon, name, tagline, category and a gallery; app page with description, developer, website, release notes | **Home** = installed apps as icons, spaces as folders; a state under the name only when it is not "Running" (0.59.0); **App Store** = catalog cards from package `presentation` metadata; app **drawer** with details |
| umbrelOS | Command-K palette, right-click menus, "every click feels considered" | Search field that filters both installed and store; keyboard focus everywhere; context actions in a `…` menu per tile |
| HexOS Command Deck | System health cards (processor, memory, network, storage) with drill-down; plain vocabulary ("Apps", "Storage", not "VDEV") | A panel under the greeting on Home (processor, memory, the free space of every disk, and "Docker is offline" when it is) that leads to Settings; states in plain words with the technical code one tap away |
| HexOS | Guided wizards, mobile-optimized dialogs | Install and Publish are step dialogs (choose → review plan → progress → done) that work at phone width |
| Both | Dark, calm palette; large touch targets; wallpaper/tinted background | Dark theme by default, light theme via system preference; soft surfaces, one accent |

What we deliberately do **not** copy: a fake desktop (windows, dock), telemetry-driven widgets,
a cloud relay for remote access (Harbor's remote path is the tailnet), hidden "expert modes".

## 2. Information architecture

```
Sidebar (desktop) / bottom tabs (phone)
├── Home        greeting and numbers of the machine in one panel · "3 apps need you" and "2 updates" (windows) · icons: folders, apps, Add app (section 7d)
├── App Store   one search · types with counts, and the filters Show, Login, Download beside the apps (on a phone: a row of types and *Filter*) · tiles that open the app's page (screenshot strip with tap-to-enlarge, description, *Source code on GitHub* / *Website* links from `presentation.source`/`website`, developer, storage/access, Install) · catalog line + refresh under the apps (section 7e)
│   └── Your own apps   (`#/own-apps`) *Add an app* · *From a repository* (a table, one "⋯" menu per row; cards when it is narrow) · *From a zip file*
├── Who can open my apps  three cards (At home, Tailscale, Internet), each leads to its page · search by app or address · one table: app, Home, Tailscale, Internet, Asks for, Change/Fix, problems first (`#/publishing`; replaces the groups of decision 189 and the old Reach section)
│                 └── four pages: At home · Tailscale · Internet · Who may come in (`#/publishing/<id>`; the last one, `allowed`, goes back to Internet)
├── Notifications  one entry with the number of unread rows; no second bell
└── Settings    one list of rows in five groups; each row opens its own page (`#/settings/<id>`, section 6)
Overlay: the queue tray (bottom-right; above the tabs on phones): running item, waiting items with Cancel, finished results (credentials shown once here) — decision 183
```

Every tile shows: icon, name, one status pill in plain words ("Running", "Stopped", "Needs attention",
"Removed, data kept", "Installing…"), the primary address on hover/focus, and actions
(Open · Publish · Stop/Start · Details · Remove). Technical state (`installState/runtime/readiness`,
error codes, next action) lives on the app's page.

**The tray is the queue (decision 183).** One quiet panel, one line on top (*Queue · 1 running, 2 waiting*) that
collapses it. Inside, in run order: the running operation (its sentence, the phase in plain words, a progress
bar); the waiting ones (*Update Immich · waiting*), each with **Cancel** (accessible name *Cancel update Immich*)
or, when Harbor queued it to protect something (drive guard, link guard, lock guard, a backup run), one
quiet line saying why it cannot be cancelled; then the finished operations, each with today's result (Open, next
step, shown-once credentials and recovery cards, error code + next action, *Technical steps*) and its own Dismiss.
The tray keeps every item a person started (by its actor: Update all, adopt, other tabs and reloads included),
anything that shows a value once, and failures of any actor; successes of Harbor's own actors (a nightly backup, an
auto-update) leave on their own.
**Clear finished** clears everything except a password or recovery words, which stay until acknowledged. No button
anywhere is disabled because another operation runs: a Start/Stop/Restart/Update/Remove/Reinstall/Uninstall on a
busy app (installing included) opens the review in *queue mode* (no plan; "Harbor is installing Immich right now.
Harbor will update it as soon as that finishes, planning it then." or "Immich is waiting to restart first. …", and
**Queue update**); the same action already waiting shows *Already queued: Update Immich* with its Cancel and
*Keep it*. A review where you typed values, accepted permissions or changed settings never drops them into queue
mode: it waits for the app and shows the review again (decision 173), as do the other kinds. Home tiles show the
app's own operation (*Updating…*, *Waiting…*, the installing pulse) and the app page adds one quiet line
(*Installing… · Update waiting*).

## 3. Package presentation metadata (small, optional schema extension)

`manifest.yaml` gains an optional `presentation` block; packages without it render from
`metadata` alone (name, description) with a generated monogram icon.

```yaml
presentation:
  tagline: Whiteboard for quick sketches          # ≤ 80 chars, plain text
  category: productivity                          # one of: productivity, media, files, automation, network, developer, ai, security, finance, home, other
  icon: icon.svg                                  # file inside the package dir, svg or png, ≤ 256 KiB
  gallery: [shot-1.png, shot-2.png]               # files inside the package dir, ≤ 1 MiB each, ≤ 6
  developer: Excalidraw contributors
  website: https://excalidraw.com
  releaseNotes: Pinned image digest …             # plain text
  sizeHint: About 50 MB                           # plain text ≤ 120, shown as "Needs about 50 MB" (decision 156)
```

Rules: files are read only from the package directory (contained paths, bounded sizes, hashed in
`release.json` so tampering is detected like the other files); served by the daemon at
`GET /v1/catalog/{id}/asset/{name}` with `Content-Type` fixed by extension, `X-Content-Type-Options:
nosniff` and, for SVG, `Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'`. No
remote images. The UI never renders package text as HTML.

## 4. The numbers of this machine (Home's panel, Settings → Machine and updates)

`GET /v1/system/metrics`: CPU load (1/5/15 min, cores), memory (total/used), root filesystem
(total/used), Docker (available, version, containers running/total from Harbor's own records), uptime.
Read from `/proc` and `statfs` on Linux; `os` fallbacks elsewhere. Sampled by the observer every tick;
no history stored in this iteration (a sparkline needs a ring buffer; later).

## 5. Implementation notes

- Same stack (React + Vite, plain CSS with design tokens, no UI framework, strict CSP, in-memory
  token). Components split into files; routes handled by a tiny hash router (no router dependency).
- Accessibility: every action has an accessible name; dialogs are `<dialog>`; focus visible; color
  never the only signal (words + icons).
- Phone width: tiles collapse to a two-column grid; sidebar becomes a bottom bar; dialogs go full-screen.
- Playwright coverage: navigation, install wizard, publish wizard, drawer, attention list, phone viewport.

## 6. Settings for self-service (added 2026-09-15)

Umbrel's settings are the reference. Since 0.59 (decision 357) Settings is one list: name, a small line only where the
name does not say enough, the value of now in grey, ›. The groups: You, Your data, Help on the left; This machine, For
experts on the right; one column when it is narrow. A click opens a page of its own with *‹ Settings* on top
(`SubPage.tsx`), the same on every screen size; the focus goes to its name and comes back to the row. Names, groups and
search words are one table (`places.ts`), the grey values are pure (`settings-values.ts`), and `routes.ts` has the
addresses, the old ones included (`MOVED`: never remove a line). Platform is gone from the menu: its cards are in
Machine and updates. Everything about reaching apps is under Who can open my apps (`WaysIn.tsx`).

What the pages call: Account (`PUT /v1/account/password`), Tailscale
(`POST /v1/platform-tools/tailscale/login` with an auth key or none → login URL; `…/logout`;
`PUT/DELETE /v1/ui-exposure`), Internet (tool state), Disks (`GET /v1/host/storage`,
`GET/POST /v1/host/folders`, device mount/unmount + status, `PUT /v1/host/storage/policy` for the
auto-mount/auto-start toggles), Look (theme + wallpaper, per browser), Terminal and commands (SSH line, CLI),
About. Home is a launcher: icon grid with labels, "⋯" for the drawer, retained apps folded (section 7d).
The install page (decision 156) is summaries, not forms: *Storage* (where the whole app lives, free space, "Encrypted") and *Access* (who can reach it) each show the current choice in plain words with a *Change* button; name, own passphrase, own folders and technical details sit under *Advanced*; the footer says what happens after Install. Own folders use a folder picker (places = disks + removable drives + Harbor data folder; navigate; create folder) with a
"type a path" fallback. An app whose drive left shows "Needs its drive" on Home and a banner with
"Use this folder instead" (adopt) in its drawer.

## 7. Personal launcher, rotating wallpapers, the machine (added 2026-09-15, v0.5.0)

macOS is the visual reference for this pass (Apple HIG: clarity, deference, depth): content sits on the
wallpaper, surfaces are translucent (`backdrop-filter`), one accent colour, 8pt spacing, icon corners at
22.5%, spring-like easing kept under 250 ms, a lock-screen clock over the login card.

- **Launcher**: hold and move (touch) or drag (mouse) an icon to move it; *⋯ → Arrange* turns on a jiggle mode with keyboard
  moves (arrow keys) and *Done*. Order is saved on the daemon (`PUT /v1/appearance/home`).
- **Name and icon** in the app window: display name and icon (app's own, emoji/letters on a colour, or a
  picture). Saved per installation (`PUT /v1/instances/{id}/appearance`), shown everywhere (tiles, app window,
  search, tray).
- **A picture is sharp on Home only** (decision 364): every other page shows it blurred, under a veil of the page's colour
  (`--veil`), because lists stand on the bare page. A text colour changed? `tests/unit/web-contrast.test.ts` checks it over any picture.
- **What is read on Home stands on a plate** (`--plate`, decision 366): the panel, and a small plate behind each name and state. New text on
  Home needs one too; the same test holds how solid it is.
- **On a phone the panel folds** to the greeting, until the next reload. Not saved on purpose: a disk that fills up comes back into sight.
- **Wallpapers**: presets, your own picture, or rotating pictures fetched by the daemon from Bing,
  Wikimedia Commons or Reddit (with the operator's Reddit app key). Attribution is shown bottom-left on Home.
- **Settings → Machine and updates**: how busy it is, updates of Harbor and of the apps, name and facts, the tools behind
  Harbor, Restart / Shut down (confirmation dialogs; logind via a polkit rule).

## 7a. Readability and phones (decision 164, v0.30.0)

- Surfaces are nearly solid by default (0.94); on the plain background (no picture) they let its soft blue
  through (`--ground`, `--card`). Look = theme *Auto / Light / Dark* + background
  *Picture of the day* (or your own) / flat *Harbor*.
- On phones the dock uses short labels (Home, Store, Access, Alerts, Settings) and carries the unread number.
- Notifications carry their own buttons (`actions[]`, derived from the kind); the first is primary.
- A locked machine key (daemon restarted) asks for the password inside the review dialog and carries on.

## 7b. Installed apps in the Store, and second copies (decision 170, v0.32.0)

| Where | Not installed | Installed, copies allowed | Installed, one copy only |
|---|---|---|---|
| Store card / app page | **Install** | **Open** (primary) + **Add another copy…** (outline, its own row) | **Open** only |
| Install page | as before | notice on top (*You already have X. This installs a separate copy with its own data, address and login; the first one is not touched.*) + required name, prefilled from the catalog's `proposedName` | not reachable |
| Home tiles / drawer title | — | the package name, and the instance name on a second line (drawer: `X · name`) when the operator has not renamed it | — |

- Open opens the first copy's address when it runs, else its drawer (Start, Unlock, Repair live there).
- A removed copy (data kept): a copyable app keeps **Install** with a note and *Show the removed copy*; a
  one-copy app offers **Reinstall…** (its drawer) on the card and on its page, never a plan the daemon would refuse.
- A name typed on the install page (the copy notice, or Advanced on a first install) that is taken or malformed
  says why under the field; Install stays greyed out only with that reason on screen (pure checks in
  `web/src/app/copies.ts`, unit-tested).
- No toggle and no extra confirmation: the install page is the confirmation, the label and button style differ
  (never color alone), and the required name is what keeps the copies apart on Home.

## 7c. Find, help, and a Harbor that does not answer (#62)

- **One table** (`web/src/app/places.ts`) holds every page and Settings section with its common words. The Settings list,
  search and the tests read it; a new section goes there or a test fails.
- **Search** (`search.ts`): names first, then common words, then descriptions; near matches only when nothing matches. On a phone
  a search field sits on top of the main pages. An empty Store search offers near apps, *Clear the search* and *Add an app from GitHub…*.
- **Help**: one quiet guide link under a section where people get stuck, never two. `guide.ts` names the headings of
  `OPERATOR_GUIDE.md`; a test checks that they exist. `/guide.txt` is the same guide, built into the console, as plain text.
- **Harbor not answering**: one line on top, nothing disabled, gone by itself (`DownBanner.tsx`). A restart or update that was asked
  for here is named instead.
- **The tray never covers apps**: from 1200 px Home and the Store leave it a column; below that it is one line once
  everything went well, and the page always scrolls past it. A failure or a value shown once stays open.
- **Plain status first**: what a tool is good for now; addresses, modes and commands behind *Technical details*.
- **Loaded when opened**: Settings and the terminal are separate files (`lazy-page.tsx`).

## 7d. Home with many apps (0.59.0)

With 26 apps and three spaces, the old Home was cards first and icons below the fold. The order now:

| Part | What it is | Where |
|---|---|---|
| Header | a panel with the greeting, processor, memory and every mounted disk (decision 366; the disks from `GET /v1/host/storage`), small buttons only when there is something | `home/MachinePanel.tsx`, words in `home-text.ts` (pure) |
| *n apps need you* | broken apps and addresses, each app once, in plain words → *Details* or *Addresses* | `home/HomeLists.tsx` |
| *n updates* | the old updates card, in a window | `home/HomeLists.tsx` |
| One line each | a program asks, a drive, the recovery words; more than one of a kind → *Show them* | `HomeNotice.tsx` |
| Icons | one list: folders (spaces), apps in the saved order, *Add app* | `home/AppIconTile.tsx`, `home/Folder.tsx` |
| Under the icons | hidden and removed apps, *Nothing is backed up* | |

- **What waits for a decision stays in sight** (a line), what can wait is a button. *Nothing is backed up* stays under the
  icons: the server answers late, and a line above them would push the icons away from the pointer.
- **Quiet when all is well**: an app that runs shows its name only. Colour is never alone: a folder's red dot is also in its
  spoken name (*Work, 6 apps, 1 needs you*).
- **Docker offline** is one sentence for the machine, not one problem per app.
- **An open folder** is a `<dialog>` as large as the window, with a panel in it: the dialog scrolls, so an app can be
  dragged out of the panel without being cut off. Outside the panel means "out of the space" (`OpenPanel` in `reorder.ts`).
  Esc puts a lifted icon back, then leaves Arrange, then closes the folder.
- **The windows of Home close when something starts**, because the queue panel shows its progress behind them.
- **Columns** come from the width: about six on a laptop, eight from 1800 px, four on a phone. Names take two lines.
- **Icons stand on white** on Home: many are drawn for a light page (a black mark on a dark tile disappears).

## 7e. App Store with many apps (0.59.0, decision 356)

- **Types, not categories.** Seventeen types in plain words, each with its number of apps (`src/packages/app-type.ts`). The numbers
  follow the search and the other filters, so a type that would show nothing says so before the click.
- **Three more questions:** Show (every app, not installed, installed, with an update, and *Your own apps* when there are any), Login, Download size. Each has one answer.
- **A tile has no button.** The whole tile opens the app's page, where installing starts. On the right it says only what
  matters: installed, an update (or that it updates or waits now), a problem.
- **Update all** stands above the list of *With an update* only, and updates the apps on that list: a search or a type narrows it.
- **Recommended** shows four apps, and only while nothing is searched or filtered.
- **A search that finds nothing** says why (a filter is on, or no such app) and offers the way out.
- **Your own apps** is a page of its own: people who only want an app from the store never meet Git or zip files.

## 8. Advanced access, troubleshoot, security (added 2026-09-15, v0.7.0)

*Terminal and commands* hosts a real terminal (xterm.js over a WebSocket, shell of the service account), the SSH
forwarding lines (copyable, per app) and the CLI cheat sheet. *Logs* shows Harbor's journal and app
container logs. Account gains two-factor login (QR + live code; password to turn off). *Machine and updates* lets the
operator name the machine; the name is the tab title and the TOTP issuer. Login shows the code field only
after the password was accepted.

## 9. Out of scope now

Multi-user, factory reset, a files app. (Shipped since: notifications + their Settings page,
app updates UI with rollback, git-source flow, Home widgets, persistent login with a 30-day
remember session, Umbrel-style login hero, one geometric Harbor mark replacing emoji.)

## App page and install page (decision 198)

- **App window** (decision 358, `web/src/app/app-window/`): one window of one size, a full page on a phone. Its list has the groups *Who can open it*, *Its data*, *The app*, *On Home* and *More*; each row shows the value of now in grey (amber when a person should look) and opens a page inside the same window. What each row says is in `app-rows.ts` (pure, unit-tested); a row without meaning for this app is left out. Above the list: name, state, Open, Start, Restart, Stop, and what blocks the app. Esc or *‹* goes one step back, with the focus on the row; a click outside closes only the list, never a page with something typed. A `Dialog` drawn inside the window becomes a page of it (`InPage` in `components.tsx`); a question on top (a password, a review) stays a window of its own. Red is for deletion only.
- **Icon menu** (decision 358, `web/src/app/home/IconMenu.tsx`): right click, press and hold (`HOLD_MS`), the menu key, or the *⋯* that shows on hover. Hold and then move lifts the icon to arrange it. It stands in the browser's top layer, so an open folder does not cut it. It repeats the common actions; everything else is in *App settings*.
- **Settings pages** (decision 361): a page that needs a line under its name or a button beside it draws its own `SubPage` from `head`. `RowGroup level={2}` on a page, 3 in a window. Every copy goes through `copyText` or `Copy`: on plain http the selection must be inside the open dialog. Give `Copy` a `what` when the text is secret or long. The words of these rows are in `settings-text.ts` (pure). What a row opens is a small `PageWindow`. A choice shows at once, while the daemon still works on it. A meter that is high says so in a word, not only in colour. On a phone the buttons of a row go under its words.
- **Rows with a picture** (decision 362): two lines and buttons beside a picture use `ItemList` and `ItemRow` (`item-list.tsx`): needs, updates, queue, Notifications. Fields before login use `TextField` and `PasswordField` (`auth.tsx`).
- **Queue** (decision 362, `web/src/app/QueueWindow.tsx`): a card in the menu opens *What Harbor is doing*. The panel at the bottom right shows only finished work: values shown once, and failures.
- **Space window** (decision 359, `web/src/app/SpaceWindow.tsx`): the same kind of window (`window.tsx`: a list, pages behind it, Esc one step back), smaller. Each page asks the server what a change does (`Decide`, words in `space-effect.ts`, pure) and shows it above the button that makes it. The cross closes the folder under it too; the way back leads to the folder.
- **App in the store** (decision 363, `web/src/app/install/`): one window (`StoreWindow`), first the app's page (`AppPage.tsx`; facts in `app-facts.ts`, pure), then the install page (`InstallPage.tsx`; each row's form in `pages.tsx`), then the review, then how it goes (`InstallResult.tsx`). What the app cannot do without stands on top under *It needs this from you*. Cancel in the review comes back with every choice kept.
- **Add an address** (decision 360): the domain, the DNS record to create, a live check, the password box, Make main. It is a page of the app's window (*Who can open it* → *Add an address…*), or of the domain's own window when it starts on *Internet*.
- **One pair of words** for a domain on an app: *Add an address* and *Remove the address*. The CLI and the API keep `expose` and `unexpose`.
- **Who can open my apps** (`web/src/app/pages/WhoCanOpen.tsx`; words, order and search in `reach-text.ts`, pure): the one list of every app's reach. It changes nothing itself: **Change** (**Fix** when something is wrong) opens the app window on its page *Who can open it*. *Asks for* repeats what Harbor or the package says and never guesses a login. Rows become cards when the page, not the screen, is narrower than 700 px (container query); the table keeps its roles there. The old address of that section leads here. Harbor on the tailnet, *Every app on Tailscale* and *Apps on Tailscale* live in Who can open my apps → Tailscale. Design mode: `?apps=many`.
- **Words**: in visible text it is "the app's settings", never "the drawer"; "the app's page" is its page in the App Store.
