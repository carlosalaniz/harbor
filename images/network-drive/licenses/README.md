# Licences of the software in this image

- **Harbor's own code** (the app itself): AGPL-3.0-or-later. Text and source: https://github.com/carlosalaniz/harbor
- **Samba** (`smbd` and its tools): GNU GPL version 3 or later. Its text is in `GPL-3.0.txt`.
- **BusyBox and apk-tools**: GNU GPL version 2. Its text is in `GPL-2.0.txt`.
- **Every Alpine Linux package** in the image: `packages.txt` lists it with its version, its source package and its licence.
- **Their source code**: Alpine builds them, unchanged by this image, from the recipes in
  https://gitlab.alpinelinux.org/alpine/aports (folders `main/` and `community/`, the branch of the Alpine release named
  in `/etc/alpine-release`). The original source archives are kept at https://distfiles.alpinelinux.org.
- **Node.js** (MIT) with the libraries built into it: `node/LICENSE`.
