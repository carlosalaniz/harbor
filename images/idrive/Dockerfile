# IDrive backups for Harbor (decision 227): Harbor's encrypted backups arrive over restic's REST protocol and go on
# to the operator's IDrive account through IDrive's own transfer tool; nothing is kept twice on this machine. The client is NOT in this image (its licence is IDrive's):
# the app downloads it from IDrive at first start and checks its sha256 (lib/installer.mjs).
# linux/amd64 only: Harbor runs on x86-64, and IDrive's client is glibc-only.
FROM node:24-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202 AS node

FROM ubuntu:24.04@sha256:541f4bc68ba6724c7bbf055e3f8e9fd1be134f690a5521a22e7904249ed82f09
LABEL org.opencontainers.image.title="harbor-idrive" \
      org.opencontainers.image.description="IDrive backups for Harbor: sends Harbor's encrypted backups to IDrive without keeping a second copy" \
      org.opencontainers.image.source="https://github.com/carlosalaniz/harbor" \
      org.opencontainers.image.url="https://github.com/carlosalaniz/harbor/tree/main/images/idrive"
# What IDrive's installer checks for (curl, perl, unzip, procps); util-linux `script` gives its menu a terminal;
# libexpat1 for the client's bundled Python (without it, signing in stops with "Error occurred … LD_LIBRARY_PATH").
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl perl unzip procps cron util-linux libexpat1 tini \
 && rm -rf /var/lib/apt/lists/* && mkdir -p /data /opt/IDriveForLinux
COPY --from=node /usr/local/bin/node /usr/local/bin/node
ENV NODE_ENV=production PORT=8080 VAULT_PORT=8000 DATA_DIR=/data
WORKDIR /app
COPY --chmod=0644 package.json server.mjs /app/
COPY --chmod=0644 lib /app/lib
COPY --chmod=0644 ui /app/ui
RUN chmod 0755 /app/lib /app/ui
# Licence texts and where the source is (licenses/README.md); packages.txt is what is really installed.
COPY --chmod=0644 licenses/ /usr/share/licenses/harbor-image/
COPY --chmod=0644 --from=node /usr/local/LICENSE /usr/share/licenses/harbor-image/node/LICENSE
RUN dpkg-query -W -f='${Package} ${Version} source=${source:Package} ${source:Version}\n' > /usr/share/licenses/harbor-image/packages.txt \
 && chmod 0755 /usr/share/licenses/harbor-image /usr/share/licenses/harbor-image/node
# Root inside the container: IDrive's installer writes /opt and /etc. Nothing here touches the host.
EXPOSE 8080 8000
VOLUME ["/data", "/opt/IDriveForLinux"]
# tini reaps finished processes: IDrive waits for its helpers to exit, and a zombie never does (a job then
# hangs at 100% forever). Harbor's Compose subset has no `init: true`, so the image brings its own.
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "/app/server.mjs"]
