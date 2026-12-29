# Licences of the software in this image

- **Harbor's own code** (the app itself): AGPL-3.0-or-later. Text and source: https://github.com/carlosalaniz/harbor
- **Alpine Linux packages** (BusyBox, musl and what they need): `packages.txt` lists every installed package with its
  version, its source package and its licence.
- **GPL programs**: BusyBox and apk-tools are under the GNU GPL version 2. Its text is in `GPL-2.0.txt`.
- **Their source code**: Alpine builds them, unchanged by this image, from the recipes in
  https://gitlab.alpinelinux.org/alpine/aports (folder `main/`, the branch of the Alpine release named in
  `/etc/alpine-release`). The original source archives are kept at https://distfiles.alpinelinux.org.
- **Node.js** (MIT) with the libraries built into it: `node/LICENSE`.
