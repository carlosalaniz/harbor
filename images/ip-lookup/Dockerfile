# Harbor IP Lookup: one Node process, zero npm dependencies.
# node:24-alpine, multi-arch index (linux/amd64 + linux/arm64), pinned 2026-11-20.
# Node's licence text: the arm64 variant of this image does not carry it (it is built from source), the amd64 one does.
FROM --platform=linux/amd64 node:24-alpine@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5 AS licence

FROM node:24-alpine@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5

LABEL org.opencontainers.image.title="harbor-ip-lookup" \
      org.opencontainers.image.description="Looks up an IP address with ipinfo and AbuseIPDB for Harbor's Access Guard" \
      org.opencontainers.image.source="https://github.com/carlosalaniz/harbor" \
      org.opencontainers.image.url="https://github.com/carlosalaniz/harbor/tree/main/images/ip-lookup"

ENV NODE_ENV=production PORT=8080
WORKDIR /app
COPY --chown=root:root --chmod=0644 package.json server.mjs app.js /app/
# Licence texts and where the source is (licenses/README.md); packages.txt is what is really installed.
COPY --chown=root:root --chmod=0644 licenses/ /usr/share/licenses/harbor-image/
COPY --chown=root:root --chmod=0644 --from=licence /usr/local/LICENSE /usr/share/licenses/harbor-image/node/LICENSE
RUN apk list --installed 2>/dev/null | sort > /usr/share/licenses/harbor-image/packages.txt \
 && chmod 0755 /usr/share/licenses/harbor-image /usr/share/licenses/harbor-image/node
USER node
EXPOSE 8080
CMD ["node", "/app/server.mjs"]
