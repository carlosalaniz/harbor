#!/bin/sh
# Samba asks how much room a folder has. It runs this inside the folder and can give it no words of its own, so the folder
# is known by its place: /files/<name>. The app keeps the answer in a file.
at=$(pwd -P)
at=${at#/files/}
exec cat "/run/network-drive/dfree/${at%%/*}"
