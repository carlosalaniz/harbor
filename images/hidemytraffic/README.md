# harbor-hidemytraffic

The image of the **HideMyTraffic** app (package: carlosalaniz/harbor-apps `apps/hidemytraffic`). Zero npm
dependencies: Node 24 on Alpine with `wg`, `wireguard-go`, `nft`, `ip` and `tor`.

## What runs

| Piece | File | Job |
|---|---|---|
| Server | `server.mjs` | console + JSON API, router `/r/<name>/…`, HTTP proxy (CONNECT and absolute URIs), `/healthz`, `/proxy-check` |
| Network | `lib/net.mjs` | kill switch (`nft`), WireGuard `wg0` (kernel, else wireguard-go), policy route, Tor process |
| Pure parts | `lib/wgconf.mjs`, `lib/rules.mjs`, `lib/netplan.mjs`, `lib/routes.mjs`, `lib/dial.mjs` | config parsing, rules, nft/torrc text, routes, SOCKS5 |
| Console | `ui/` | static HTML/JS/CSS, strict CSP, no framework |
| Extension | `extension/` | Chrome MV3 + Firefox MV2, built into `dist/` by `extension/build.mjs` during the image build |

## Routing without touching the default route

- `wg-quick` never runs. The app sets up the WireGuard file with `wg setconf`, its addresses with `ip`, and
  `ip rule from <tunnel address> lookup 51820` → `default dev wg0`.
- Everything the app sends on purpose is bound to the tunnel address:
  - the dialer (`localAddress`);
  - the DNS resolver (`setLocalAddress`, servers from the WireGuard file);
  - Tor (`OutboundBindAddress`).
- Replies to clients keep using `eth0`, so the console, the router and the proxy stay reachable.
- **Kill switch** (`KILL_SWITCH`, default on):
  - It is an `inet hidemytraffic` table with output `policy drop`. Only these are allowed: `lo`, `wg0`,
    established/related traffic, and UDP to the one WireGuard endpoint.
  - It loads before the server listens.
  - If it cannot load, the process exits rather than run open.

## Develop

```sh
node --test images/hidemytraffic/test.mjs
node images/hidemytraffic/extension/build.mjs          # dist/hidemytraffic-{chrome.zip,firefox.xpi}
HMT_DEV_NETWORK=1 DATA_DIR=/tmp/hmt node images/hidemytraffic/server.mjs   # no root: no firewall, no tunnel
docker build -t hmt-local images/hidemytraffic
docker run --cap-add NET_ADMIN --device /dev/net/tun -p 127.0.0.1:18555:8080 hmt-local
```

## Release

1. Raise `version` in `package.json`.
2. Push to `main`. `.github/workflows/hidemytraffic-image.yml` tests and pushes
   `ghcr.io/carlosalaniz/harbor-hidemytraffic:<version>` for amd64 and arm64.
3. In harbor-apps, pin the digest with `scripts/catalog-pin.mjs hidemytraffic`.
