# IDrive backups for Harbor (decision 227): restic's rest-server holds Harbor's encrypted backups, and IDrive's own
# Linux client copies them to the operator's IDrive account. The client is NOT in this image (its licence is IDrive's):
# the app downloads it from IDrive at first start and checks its sha256 (lib/installer.mjs).
# linux/amd64 only: Harbor runs on x86-64, and IDrive's client is glibc-only.
FROM node:24-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202 AS node

FROM ubuntu:24.04@sha256:541f4bc68ba6724c7bbf055e3f8e9fd1be134f690a5521a22e7904249ed82f09 AS rest
ARG REST_SERVER_VERSION=0.15.0
ARG REST_SERVER_SHA256=822e3d7211077305ec358a8c6548ef46307ae53f71bc6a4a6da72ac53e35e007
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl && rm -rf /var/lib/apt/lists/* \
 && curl -fsSL -o /tmp/rs.tgz "https://github.com/restic/rest-server/releases/download/v${REST_SERVER_VERSION}/rest-server_${REST_SERVER_VERSION}_linux_amd64.tar.gz" \
 && echo "${REST_SERVER_SHA256}  /tmp/rs.tgz" | sha256sum -c - \
 && tar -xzf /tmp/rs.tgz -C /tmp && install -m 0755 /tmp/rest-server_${REST_SERVER_VERSION}_linux_amd64/rest-server /usr/local/bin/rest-server

FROM ubuntu:24.04@sha256:541f4bc68ba6724c7bbf055e3f8e9fd1be134f690a5521a22e7904249ed82f09
LABEL org.opencontainers.image.title="harbor-idrive" \
      org.opencontainers.image.description="IDrive backups for Harbor: holds Harbor's encrypted backups and copies them to IDrive" \
      org.opencontainers.image.source="https://github.com/carlosalaniz/harbor" \
      org.opencontainers.image.url="https://github.com/carlosalaniz/harbor/tree/main/images/idrive"
# What IDrive's installer checks for (curl, perl, unzip, procps); util-linux `script` gives its menu a terminal;
# libexpat1 for the client's bundled Python (without it, signing in stops with "Error occurred … LD_LIBRARY_PATH").
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl perl unzip procps cron util-linux libexpat1 tini \
 && rm -rf /var/lib/apt/lists/* && mkdir -p /data /opt/IDriveForLinux
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=rest /usr/local/bin/rest-server /usr/local/bin/rest-server
ENV NODE_ENV=production PORT=8080 VAULT_PORT=8000 DATA_DIR=/data
WORKDIR /app
COPY --chmod=0644 package.json server.mjs /app/
COPY --chmod=0644 lib /app/lib
COPY --chmod=0644 ui /app/ui
COPY --chmod=0755 harbor-editor /usr/local/bin/harbor-editor
RUN chmod 0755 /app/lib /app/ui
# Root inside the container: IDrive's installer writes /opt and /etc. Nothing here touches the host.
EXPOSE 8080 8000
VOLUME ["/data", "/opt/IDriveForLinux"]
# tini reaps finished processes: IDrive waits for its helpers to exit, and a zombie never does (a job then
# hangs at 100% forever). Harbor's Compose subset has no `init: true`, so the image brings its own.
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "/app/server.mjs"]
