# Design: Spaces (decision 202)

**Status:** approved direction (Carlos, 2026-11-15): "a 'spaces' concept where I can group apps in spaces that share
(or not) a network, also for easier access. […] 'AI tooling' […] 'Productivity' […] I could add an instance of Open
WebUI to productivity so it can connect and use the ERP MCP." Choices made with him: isolated stays the **default**;
a shared network is an **explicit, insecure opt-in** for operators who know what they do; peers reach each other by
**stable names** (`erpnext:8080`), not by IP. First shipped in 0.46.0.

## 1. What the operator sees

- **Home → ⋯ → New space** makes a space in two steps (since 0.59.0): its name, then its apps, with a search box from 7 apps
  on. The name box and the search box are never on screen together: people took the name for a search. *Edit* opens on
  the apps; *Rename* leads to the name. An app is in at most one space.
  Home shows each space as a folder before the apps that are in none (since 0.59.0; a section under them before). The
  folder's tile has up to nine small icons and a red dot when an app inside needs the operator. It opens as a window with
  the apps, *Edit*, and the *Shared network* mark. Folders stand in the order the spaces were made.
- **Moving apps**: drag one onto a folder, or open the folder and drag it out of the window; on the keyboard, *Edit*. A
  shared space asks before it takes an app (decision 210).
- A space is **grouping only** by default: nothing about the apps' networks changes.
- **Share a network** (under *Advanced*, off by default) puts every app of the space on one private network.
  Turning it on asks for a confirmation that says what it costs, in these words:
  *Every service of these apps, databases included, can reach every other one. Harbor's app login does not apply
  between them; only each app's own login does. Turn it on only for apps you trust with each other's data.*
- With sharing on, *Space settings → Addresses* (0.59.6) lists every app of the space, and the app's settings (*Space*) its own: both show the main address and fold the other names under *Other names*; they list the addresses other apps of the space use: a URL with the
  container port for a service that serves an endpoint (`http://erpnext:8080`), the bare name for any other service
  (`erpnext-db`; Harbor does not know a database's port). Paste one into the other app (Open WebUI → MCP server URL).
  The overview tab shows the space's name.
- **Connection for all apps in the space** (0.59.0, decision 355, §4): the shared network, the way out to the internet and
  Tailscale. The last two say *Each app chooses* by default.
- CLI: `harbor spaces`, `harbor spaces create <name> [--app <app>…]`, `add|remove <space> <app…>`,
  `rename <space> <name>`, `share <space> --yes`, `unshare <space>`, `delete <space>`,
  `internet <space> each|direct|vpn|offline`, `tailscale <space> each|on|off`.

## 2. Names on the shared network

Every container of a member app joins `hb_space_<spaceId>` with only the names Harbor gives (the decision 171 rule
for links: attached by the runner, never by Compose, so no app's service name is ever an alias there):

| Name | Container |
|---|---|
| `<app>` | the service of the app's first endpoint (the one its tile opens) |
| `<app>-<service>` | every service of the app (`erpnext-db`, `erpnext-backend`, …) |

`<app>` is the instance name (`[a-z][a-z0-9-]{0,62}`), so names are unique per machine except for one case:
`erp` + service `next` and an app called `erp-next`. Harbor refuses to add an app (or to turn sharing on) when two
members would answer to one name, when a name is longer than 63 characters, or when a name equals a service name of
a member (Docker resolves a name on any network a container is on, so `db` there would shadow an app's own `db`).
Ports are the containers' own ports; an alias cannot change a port.

Harbor's login gate (decision 194) containers do not join: peers reach the service itself, as links do.

## 3. How it works

- **State:** the settings doc `spaces` (`{items: [{id, name, shared, apps: [instanceId], internet?, tailnet?}]}`), no migration. Removed
  or uninstalled apps drop out on read and on the next write.
- **Routes:** `GET/POST /v1/spaces`, `POST /v1/spaces/preview`, `PATCH/DELETE /v1/spaces/:id`. Turning sharing on needs `confirmShared: true`
  in the same request (409 `PERMISSION_REQUIRED` without it), like accepting a permission.
- **Docker changes go through the queue.** A route only writes the desired state. Each installed app whose network
  membership changes gets a `space` operation (plan → operation, internal actor `space-policy`, like `vpn-policy`):
  the runner attaches or detaches its containers live (nothing is recreated, no restart), creates the network when
  missing (internal: no route out, nothing published; a Harbor /24, decision 191) and deletes Harbor's space
  networks that no shared space wants and no container uses.
- **Every start re-attaches.** `upAndRecord` attaches the app's containers right after Compose creates them (a
  Restart, update or repair recreates containers, which drops a live attachment). Remove/uninstall prunes networks
  left empty.
- **Ownership:** the network carries the installation label, kind `space` and the space id; Harbor never uses or
  deletes a network it did not label.
- **VPN/offline (decisions 184–185):** the network is internal, so it gives no app a route out. Traffic on it comes
  from the space's subnet, so an offline app can still talk to its peers, the same as a link. Said in the warning.

## 4. Connection settings (decision 355, 0.59.0)

`internet`: null (each app chooses) | `direct` | `vpn` | `offline`. `tailnet`: null | `on` | `off`. Both are in the `spaces`
doc, and null is not written, so a space without them looks as before. They count for every app in the space, now and later.
Nothing is copied onto the apps: the operator's choice stays where it was and counts again when no space decides.

**Internet: who wins.** `offline` is stricter than `vpn`, `vpn` than `direct`. The app gets the strictest of these three:

| | Counts as |
|---|---|
| The space | what it says |
| The package's own default | only while the operator chose nothing on the app itself |
| Every app through the VPN; a package that requires the VPN | `vpn` |

| Space says | App chose | Package | Every app through the VPN | The app gets |
|---|---|---|---|---|
| `direct` | anything | `direct` | off | `direct` |
| `direct` | anything | requires the VPN | any | `vpn`, cannot follow |
| `direct` | anything | `direct` | on | `vpn`, cannot follow |
| `direct` / `vpn` | nothing | default `offline` | any | `offline`, cannot follow |
| `direct` | nothing | default `vpn` | any | `vpn`, cannot follow |
| `vpn` | `direct` or `offline` | any | any | `vpn` |
| `offline` | anything | any | any | `offline` |

An app that is itself a VPN server gets no exception, as with *every app through the VPN*: answers to the people who
connect to it are not moved. When Harbor cannot read an app's choice or package, a space never loosens the last access it knew.

**Tailscale: who wins.** The space, both ways, over *Every app on Tailscale* and its exceptions (they stay stored). `on` needs
an address to open, and waits, like the policy, until the app runs and answers. `off` takes down every tailnet address of
the app, the main one included. When a space starts to decide, the addresses the app had by itself are written down
(`own` in `exposure.tailnetAll`, once). When none decides any more, addresses that only came from the space are withdrawn,
the app's own ones are published again (the main one as the main one; the port can be new), and the entry goes.

**A change.** `POST /v1/spaces/preview` takes the body of the change plus `id` (or `remove: true`) and answers a
`SpaceEffectDto`: the apps that change, which restart, which cannot follow and why, warnings, and the confirmations needed.
The answer of the change carries the same as `effect`. Moving an app in or out by drag (`PATCH` with `apps`) is the same
change. `confirmInternet` is needed when an app reaches more of the internet than now (offline to VPN, VPN or offline to direct), `confirmTailnet` when an app gets a
tailnet address; `DELETE` takes both as query parameters. Without them: 409 `PERMISSION_REQUIRED`, naming the apps.

**The order.** One change at a time: store the space, load the firewall rules, then queue one restart per running app that
moved (actor `space-policy`). When the rules cannot be loaded, the space goes back and nothing restarts. Tailscale
follows at the observer's next check, addresses that must go first.

**On the app.** `internet.space` and `internet.reason` name the space (`apps[].space` and `note` for Tailscale). Changing it
there is 409 `SPACE_DECIDES`.

**An older Harbor** ignores the two fields: after going back to 0.58, every app has its own choice again. An app that only the
space kept on the VPN or offline then goes direct. A value this Harbor does not know reads as `offline` / `off`.

## 5. Not built (yet)

- Endpoint-only sharing (only endpoint services join, databases stay private). The link model already covers one
  app reaching one endpoint; a space-wide version can come later.
- Per-space backup/start/stop actions, per-space access for other users.
- Dragging an app from one open folder straight into another (drag it out first, or use *Edit*), and arranging the folders
  themselves.
