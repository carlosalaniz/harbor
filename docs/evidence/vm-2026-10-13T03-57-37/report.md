# Live VM run vm-2026-10-13T03-57-37

- Target: digitalocean droplet 605947960 ({"kind":"digitalocean","dropletId":605947960,"size":"s-4vcpu-8gb","image":"ubuntu-24-04-x64","region":"sfo3"})
- Archive: harbor-0.31.0-linux-x64.tar.gz
- Fresh VM: true · reboot test: true
- Versions: {"ubuntu":"Ubuntu 24.04.5 LTS","arch":"x86_64","systemd":"systemd 255 (255.4-1ubuntu8.17)","docker":"29.9.0","compose":"5.6.0","node":"v24.12.0","harbor":"0.31.0"}
- Started 2026-10-13T03:57:37.223Z, finished 2026-10-13T04:15:20.548Z

| ID | Test | Result | Evidence notes |
|---|---|---|---|
| A01 | Clean VM bootstrap without Node/npm; re-run preserves identity/admin/app state | **PASS** | VM rebuilt to a fresh image before this run<br>fixture: Cockpit pre-installed from Ubuntu repos before bootstrap (tests binding an existing tool)<br>app catalog pinned to the archive seed for the run (catalog.url null, downloaded catalogs removed)<br>Docker 29.9.0 / Compose 5.6.0 installed by bootstrap; Node v24.12.0 bundled<br>bootstrap re-run kept installation id and administrator |
| A02 | CLI and UI show the real pinned catalog (incl. the three demo packages); invalid package hash/schema rejected before effects | **PASS** | active catalog: the archive seed (serial 1791837043, origin bundled, updates off)<br>tampered compose.yaml -> catalog unavailable + plan 422 INVALID_PACKAGE, zero Docker effects |
| A03 | Excalidraw + BentoPDF coexist; representative browser actions; installing B does not recreate A | **PASS** | Excalidraw rectangle drawn and exported as PNG (download)<br>BentoPDF merged two PDFs into a 2-page PDF (download)<br>Excalidraw container ids/creation times unchanged by BentoPDF install |
| A04 | Second Excalidraw has distinct project/network/ports; a fourth supported-profile package needs no engine branch | **PASS** | second Excalidraw: distinct UUID, project network and host port<br>fourth package (package files + index only) installed and answered; engine untouched |
| A05 | Occupied port/name or conflicting foreign resource fails safely; no foreign listener/container is stopped | **PASS** | sentinel container occupies 127.0.0.1:18084; planner skipped it<br>duplicate name -> 409 NAME_CONFLICT<br>sentinel still running with the same id |
| A06 | Refresh, logout, CLI disconnect and duplicate submission do not cancel/duplicate an accepted operation | **PASS** | same key -> same operation id; different key on consumed plan -> 409 IDEMPOTENCY_CONFLICT<br>UI reload required login, then showed the single accepted instance |
| A07 | Expired/stale plan and reused key with different request are rejected; same request returns original | **PASS** | stale plan (generation changed) -> 409 STATE_CHANGED<br>reused key with different plan -> 409 IDEMPOTENCY_CONFLICT; same request -> original operation<br>plan expiry (15 min) is covered by tests/integration/install.test.ts with a controlled clock |
| A08 | Stop/start/remove acts on one instance only; retains persistence; tools and sentinel unchanged | **PASS** | stop/start/remove on pdf-b left Excalidraw, Portainer and the sentinel untouched<br>pdf-b retained with its name and port allocation |
| A11 | n8n/PostgreSQL installs; owner setup and credentialed workflow execution; two copies have separate volumes/keys | **PASS** | owner created through the n8n setup form (synthetic credentials)<br>credential + workflow created via n8n REST (as the browser does); manual execution status success; fixture saw credentialed call: true<br>second n8n: separate volumes and different generated keys; no PostgreSQL port published<br>Excalidraw still answers |
| A12 | Remove/reinstall the exact n8n instance preserves workflow and credential; missing volume blocks without replacement | **PASS** | remove retained the database volume (same creation time/token) and keys; reinstall reused the exact port and key<br>same owner login, stored workflow and credential worked after reinstall (execution success, fixture credentialed hit true)<br>deleted volume of the second instance -> reinstall needs_action DATA_MISSING, no replacement volume, instance stays retained |
| A10 | Failed/interrupted install shows needs_action, retains scope, no blind replay; Docker unavailable is not healthy | **FAIL** | timeout waiting for excalidraw healthy again: null |
| A13 | UI login/logout, bearer auth, Host/Origin/content type controls; no secrets in DTOs or browser storage | **PASS** | 401/403/422/400 controls verified over the tunnel<br>no secret values or bearer tokens in DTOs or journal<br>browser: no localStorage/sessionStorage/cookies; logout revokes the token<br>login rate limiting (429) is covered by tests/integration/auth.test.ts to avoid locking this run out |
| A14 | Cockpit and Portainer bootstrapped with approval; onboarding works; real Open links; absent/external tools honest | **PASS** | Cockpit external (pre-installed fixture bound without reconfiguring its listener): login with an OS account succeeded<br>Portainer managed: card showed setup_required before; first-run admin created in its own form with the setup token from the container log; card now installed (admin check HTTP 204)<br>tools absent before --with-tools were shown as not_installed with no fake link (A01 evidence)<br>binding a managed tool is rejected (undefined) |
| B01 | Exposure providers bootstrapped with approval; tool cards honest; re-run idempotent | **PASS** | proxy: installed/reachable<br>tailscale: setup_required/unreachable — Installed but not logged in (state NeedsLogin). Run: sudo tailscale up  (then approve the printed login URL).<br>bootstrap re-run with providers succeeded (idempotent) |
| B04 | Public exposure of n8n as primary: HTTPS via Let's Encrypt, owner login and workflow through the public URL | **FAIL** | harbor expose 6f21d745-b1a8-4eb7-9784-66decbf88d40 --via public --host harbor-n8n-mv661sez.example.net --protect none --primary --yes exited 3:  {
  "error": {
    "code": "INVALID_STATE",
    "message": "exposure changes require an installed app; n8n is needs_action",
    "nextAction": "Withdraw the address that is in the way (harbor unexpose n8n --via <via>), then retry: harbor retry n8n"
  }
}
 |
| B05 | Public exposure of BentoPDF with basic protection: 401 without credentials, merge works with them | **FAIL** | harbor expose 7784f346-eb85-452f-9e73-07da5842422d --via public --host harbor-pdf-mv661xf1.example.net --yes exited 3:  {
  "error": {
    "code": "INVALID_STATE",
    "message": "exposure changes require an installed app; bentopdf is needs_action",
    "nextAction": "Withdraw the address that is in the way (harbor unexpose bentopdf --via <via>), then retry: harbor retry bentopdf"
  }
}
 |
| B07 | Provider down: exposures degrade, apps stay fine on loopback; recovery | **FAIL** | harbor expose 7784f346-eb85-452f-9e73-07da5842422d --via public --host harbor-b07-mv6622kr.example.net --protect none --yes exited 3:  {
  "error": {
    "code": "INVALID_STATE",
    "message": "exposure changes require an installed app; bentopdf is needs_action",
    "nextAction": "Withdraw the address that is in the way (harbor unexpose bentopdf --via <via>), then retry: harbor retry bentopdf"
  }
}
 |
| B10 | Negative: invalid hostname, duplicate hostname, unknown provider state → clear errors, no partial config | **FAIL** | Cannot read properties of undefined (reading 'routes') |
| B02 | Tailnet exposure of Excalidraw (same port) and B03 Harbor UI on the tailnet | **BLOCKED** | BLOCKED: Tailscale node not enrolled/HTTPS-enabled on the VM (setup_required: Installed but not logged in (state NeedsLogin). Run: sudo tailscale up  (then approve the printed login URL).). Provide HARBOR_TS_AUTHKEY (a tailnet auth key) and enable MagicDNS+HTTPS in the admin console to run B02/B03 live. Engine behaviour is covered by tests/integration/exposure.test.ts. |
| C01 | Per-app kernel sealing: Local install is fscrypt-sealed; Lock = ciphertext + ENOKEY even via a Docker bypass; Start unlocks; reboot re-locks (A09) | **PASS** | memos installed sealed at /srv/harbor/harbor-apps/memos/sealed-demo (fscrypt v2 raw_key protector, sealed before volumes were rooted)<br>Docker bind of the sealed dir: plaintext while unlocked; ciphertext names + "Required key not available" + failed write while locked<br>Lock refused while running; Stop → Lock → Start restored access with the machine key |
| A09 | Daemon restart leaves apps running; host reboot returns desired-running apps; intentional stop stays stopped | **FAIL** | excalidraw-2 expected stopped from A07 |
| B09 | Reconfigure primary back to loopback; n8n works locally again; unexpose withdraws routes | **FAIL** | Cannot read properties of undefined (reading 'routes') |
| A15 | Package traversal/aliases/duplicate keys/interpolation/undeclared mounts/privileges rejected; malformed API bodies never execute | **PASS** | malformed/oversized/invalid API bodies -> 4xx with zero Docker effects<br>package with privileged/alias/interpolation/bind mount -> unavailable in catalog, plan rejected<br>full parser/schema negative matrix: tests/unit/yaml.test.ts, manifest.test.ts |
| A16 | Build artifact installs and reproduces the full section-1 demo with recorded results | **FAIL** | run started from a rebuilt VM<br>failed: A09, A10 |

Files in this directory: report.json (full details), bootstrap logs, screenshots, exported PNG/PDF fixtures.
