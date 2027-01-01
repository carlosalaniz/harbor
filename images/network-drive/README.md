# Network Drive

The image of Harbor's **Network Drive** app (decision 369): Samba, and a page to make folders, people, passwords and size
limits. The package is `apps/network-drive` in [harbor-apps](https://github.com/carlosalaniz/harbor-apps).

- `server.mjs`: the page and its API on port 8080, Samba's settings, the accounts, and how much each folder holds.
- `lib/`: everything that decides. `model.mjs`, `conf.mjs` and `usage.mjs` are pure.
- `ui/`: the page, no framework. `#folder-<id>` in the address is the page of a folder.
- `/config`: `state.json` and Samba's password hashes. `/files/<folder>`: the files, as plain directories.

**No login of its own**: put Harbor's login in front of port 8080. Port 445 asks every person for a password, and Samba
answers only to private networks and Tailscale (`lib/conf.mjs`, `ALLOWED`).

Tests: `node --test images/network-drive/test.mjs`, and `sh images/network-drive/test-live.sh` with a real Samba in a
throwaway container (Docker, about half a minute).
