# Network Drive for Harbor (decision 369): Samba with a page to make folders, people and size limits.
# node:24-alpine, multi-arch index (linux/amd64 + linux/arm64), pinned 2026-11-20 (same base as harbor-ip-lookup).
# Node's licence text: the arm64 variant of this image does not carry it (it is built from source), the amd64 one does.
FROM --platform=linux/amd64 node:24-alpine@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5 AS licence

FROM node:24-alpine@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5
LABEL org.opencontainers.image.title="harbor-network-drive" \
      org.opencontainers.image.description="Folders, people and size limits for a network drive (SMB), for Harbor" \
      org.opencontainers.image.source="https://github.com/carlosalaniz/harbor" \
      org.opencontainers.image.url="https://github.com/carlosalaniz/harbor/tree/main/images/network-drive"
# samba-client is there for sharesec (the block at a size limit); tini reaps smbd's finished processes
RUN apk add --no-cache samba-server samba-common-tools samba-client tini \
 && for t in smbd smbpasswd smbcontrol smbstatus testparm sharesec; do command -v $t || exit 1; done \
 && deluser node && rm -rf /var/cache/apk/* \
 && cp /etc/passwd /etc/passwd.image && cp /etc/group /etc/group.image && mkdir -p /config /files
ENV NODE_ENV=production PORT=8080 CONFIG_DIR=/config FILES_DIR=/files
WORKDIR /app
COPY --chown=root:root --chmod=0644 package.json server.mjs /app/
COPY --chown=root:root --chmod=0755 dfree.sh /app/
COPY --chown=root:root --chmod=0644 lib /app/lib
COPY --chown=root:root --chmod=0644 ui /app/ui
RUN chmod 0755 /app/lib /app/ui
# Licence texts and where the source is (licenses/README.md); packages.txt is what is really installed.
COPY --chown=root:root --chmod=0644 licenses/ /usr/share/licenses/harbor-image/
COPY --chown=root:root --chmod=0644 --from=licence /usr/local/LICENSE /usr/share/licenses/harbor-image/node/LICENSE
RUN apk list --installed 2>/dev/null | sort > /usr/share/licenses/harbor-image/packages.txt \
 && chmod 0755 /usr/share/licenses/harbor-image /usr/share/licenses/harbor-image/node
# Root inside the container: Samba starts as root and works as the owner of each folder. Nothing touches the host.
EXPOSE 8080 445
VOLUME ["/config", "/files"]
ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "/app/server.mjs"]
