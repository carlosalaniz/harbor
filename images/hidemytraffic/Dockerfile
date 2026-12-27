# HideMyTraffic: WireGuard (Proton VPN or Mullvad) as hop 1, Tor as hop 2, a kill switch, a router and a proxy.
# node:24-alpine, multi-arch index (linux/amd64 + linux/arm64), pinned 2026-11-20 (same base as harbor-ip-lookup).
FROM node:24-alpine@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5 AS extension
WORKDIR /src
COPY package.json /src/
COPY extension /src/extension
RUN node extension/build.mjs /src/dist

# Node's licence text: the arm64 variant of this image does not carry it (it is built from source), the amd64 one does.
FROM --platform=linux/amd64 node:24-alpine@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5 AS licence

FROM node:24-alpine@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5

LABEL org.opencontainers.image.title="harbor-hidemytraffic" \
      org.opencontainers.image.description="VPN and VPN + Tor egress with a kill switch, an OpenAI-compatible router and an HTTP proxy, for Harbor" \
      org.opencontainers.image.source="https://github.com/carlosalaniz/harbor" \
      org.opencontainers.image.url="https://github.com/carlosalaniz/harbor/tree/main/images/hidemytraffic"

# wg (not wg-quick: the app configures addresses and routes itself), wireguard-go for hosts without the
# kernel module, nft for the kill switch, ip for the tunnel route, tor for hop 2 (runs as the tor user).
RUN apk add --no-cache wireguard-tools-wg wireguard-go nftables iproute2 tor \
 && mkdir -p /data /run/hidemytraffic

ENV NODE_ENV=production PORT=8080 DATA_DIR=/data RUN_DIR=/run/hidemytraffic
WORKDIR /app
COPY --chown=root:root --chmod=0644 package.json server.mjs /app/
COPY --chown=root:root --chmod=0644 lib /app/lib
COPY --chown=root:root --chmod=0644 ui /app/ui
COPY --from=extension --chown=root:root --chmod=0644 /src/dist /app/dist
RUN chmod 0755 /app/lib /app/ui /app/dist
# Licence texts and where the source is (licenses/README.md); packages.txt is what is really installed.
COPY --chown=root:root --chmod=0644 licenses/ /usr/share/licenses/harbor-image/
COPY --chown=root:root --chmod=0644 --from=licence /usr/local/LICENSE /usr/share/licenses/harbor-image/node/LICENSE
RUN apk list --installed 2>/dev/null | sort > /usr/share/licenses/harbor-image/packages.txt \
 && chmod 0755 /usr/share/licenses/harbor-image /usr/share/licenses/harbor-image/node
# Root inside the app's own network namespace: nft, ip and wg need CAP_NET_ADMIN (the manifest's net-admin
# permission). Nothing here touches the host; Tor drops to its own user.
EXPOSE 8080
VOLUME /data
CMD ["node", "/app/server.mjs"]
