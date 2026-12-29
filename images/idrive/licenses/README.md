# Licences of the software in this image

- **Harbor's own code** (the app itself): AGPL-3.0-or-later. Text and source: https://github.com/carlosalaniz/harbor
- **Ubuntu packages**: the licence of each one is in `/usr/share/doc/<package>/copyright`, and the full texts of the GPL
  and the other common licences are in `/usr/share/common-licenses`. `packages.txt` lists the packages, their versions
  and their source packages.
- **Their source code**: Ubuntu publishes it, for the exact versions in `packages.txt`, at
  https://launchpad.net/ubuntu/+source/<source package>. This image does not change them.
- **Node.js** (MIT) with the libraries built into it: `node/LICENSE`.

IDrive's own client is **not** in this image. The app downloads it from IDrive when it starts for the first time, under
IDrive's terms.
